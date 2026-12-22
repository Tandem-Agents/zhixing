import { describe, expect, it, vi } from "vitest";
import { markResponseStreamInterrupted } from "@zhixing-ai/core/resilience";
import { computeSourceOriginKey } from "@zhixing-ai/providers";
import { EventBus } from "../../../../core/src/events/event-bus.js";
import type { AgentEventMap } from "../../../../core/src/types/agent-events.js";
import type { LLMProvider, TokenUsage } from "../../../../core/src/types/llm.js";
import type { ToolDefinition } from "../../../../core/src/types/tools.js";
import { userMessage } from "../../../../core/src/types/messages.js";
import { exerciseSession, gate, openSession } from "./engine-probe.js";
import { TerminalOutputProjection } from "../../terminal/output.js";
import { MockLLMProvider, mockTextProvider } from "@zhixing-ai/core/test-support/mock-provider";
import { COMMITMENT_SIGNAL } from "@zhixing-ai/core/types";
import type { Probe } from "./engine-probe.js";
import type { AgentYield } from "@zhixing-ai/core/types";

// ─── 测试辅助 ───

function makeTool(
  name: string,
  handler?: (input: Record<string, unknown>) => Promise<{ content: string; isError?: boolean }>,
): ToolDefinition {
  return {
    name,
    description: `Test tool: ${name}`,
    inputSchema: { type: "object" as const },
    isReadOnly: true,
    effectClass: "pure_read",
    isParallelSafe: true,
    needsPermission: false,
    call: handler ?? (async () => ({ content: `${name} result` })),
  };
}

function baseParams(provider: LLMProvider, overrides?: Partial<Probe>): Probe {
  return {
    provider,
    model: "mock-model",
    messages: [userMessage("Hello")],
    ...overrides,
  };
}

function filterYields<T extends AgentYield["type"]>(yields: AgentYield[], type: T) {
  return yields.filter((y): y is Extract<AgentYield, { type: T }> => y.type === type);
}

function receivedToolResult(provider: MockLLMProvider) {
  const result = provider.calls[1]?.messages.at(-1)?.content[0];
  if (result?.type !== "tool_result") throw Error("missing tool result on second request");
  return result;
}

// ─── 测试 ───

describe("引擎", () => {
  describe("Turn 边界追加输入", () => {
    it("纯文本后接收输入并继续同一 Run，累计额度且不修改旧消息", async () => {
      const provider = new MockLLMProvider([{ text: "first" }, { text: "second" }]);
      const incoming = {
        ...userMessage("follow-up"),
        inputIdentity: { id: "message-2", source: { kind: "conversation" as const, conversationId: "a" } },
      };
      const receive = vi.fn(async ({ boundary }: { boundary: number; closing: boolean }) =>
        boundary === 1 ? [incoming] : [],
      );
      const close = vi.fn(async () => {});
      const { result, yields } = await exerciseSession(baseParams(provider, { inputPort: { receive, close } }));
      expect(yields.map(event => event.type === "text_delta" ? event.text : event.type))
        .toEqual(["first", "assistant_message", "second", "assistant_message"]);
      expect(result.reason).toBe("completed");
      expect(result.usage).toMatchObject({ inputTokens: 200, outputTokens: 100 });
      expect(provider.calls[0]!.messages).toEqual([userMessage("Hello")]);
      // The owner keeps the identity. The adapter projects only its source label on the wire.
      expect(provider.calls[1]!.messages.at(-1)).toEqual({
        role: "user",
        content: [{ type: "text", text: '<input-source kind="conversation" id="a" />\nfollow-up' }],
      });
      expect(incoming.content).toEqual([{ type: "text", text: "follow-up" }]);
      expect(receive.mock.calls.map(([{ boundary, closing }]) => ({ boundary, closing }))).toEqual([
        { boundary: 1, closing: true },
        { boundary: 2, closing: true },
      ]);
      expect(close).toHaveBeenCalledOnce();
    });

    it("工具全部结束才接收输入，原工具结果在新输入之前", async () => {
      let toolFinished = false;
      const provider = new MockLLMProvider([
        { toolCalls: [{ id: "call-1", name: "test", input: {} }] },
        { text: "done" },
      ]);
      const { result } = await exerciseSession(
        baseParams(provider, {
          tools: [
            makeTool("test", async () => {
              toolFinished = true;
              return { content: "tool-result" };
            }),
          ],
          inputPort: {
            receive: async ({ boundary }) => {
              expect(toolFinished).toBe(true);
              return boundary === 1 ? [userMessage("incoming")] : [];
            },
            close: async () => {},
          },
        }),
      );
      expect(result.reason).toBe("completed");
      const messages = provider.calls[1]!.messages;
      expect(messages.at(-2)?.content[0]?.type).toBe("tool_result");
      expect(messages.at(-1)).toEqual(userMessage("incoming"));
    });

    it.each(["limit", "abort"])("%s 不为来信重置或越过终止规则", async (mode) => {
      const controller = new AbortController();
      const provider = new MockLLMProvider([
        { toolCalls: [{ id: "call-1", name: "test", input: {} }] },
        { text: "stop" },
      ]);
      const receive = vi.fn(async () => [userMessage("incoming")]);
      const close = vi.fn(async () => {});
      const { result } = await exerciseSession(
        baseParams(provider, {
          maxTurns: mode === "limit" ? 1 : 10,
          abortSignal: controller.signal,
          tools: [
            makeTool("test", async () => {
              if (mode === "abort") controller.abort();
              return { content: "result" };
            }),
          ],
          inputPort: { receive, close },
        }),
      );
      expect(result.reason).toBe(mode === "limit" ? "max_turns" : "aborted");
      expect(receive).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledOnce();
      expect(provider.callCount).toBe(mode === "limit" ? 2 : 1);
      if (mode === "limit") expect(provider.calls[1]?.toolChoice).toBe("none");
    });
  });
  // ──────────────────────────────────────
  // 核心流程
  // ──────────────────────────────────────

  describe("核心流程", () => {
    it("无工具场景：LLM 纯文本回复 → completed", async () => {
      const provider = mockTextProvider("你好，世界！");
      const { yields, result } = await exerciseSession(baseParams(provider));

      expect(result.reason).toBe("completed");
      expect(result.reason === "completed" && result.message.role).toBe("assistant");

      const textDeltas = filterYields(yields, "text_delta");
      expect(textDeltas).toHaveLength(1);
      expect(textDeltas[0]!.text).toBe("你好，世界！");

      const assistantMsgs = filterYields(yields, "assistant_message");
      expect(assistantMsgs).toHaveLength(1);

      // 不应有 turn_complete（没有工具调用就不算一个"轮次"）
      expect(filterYields(yields, "turn_complete")).toHaveLength(0);
    });

    it("pure-text turn 无任何 turn-end 依赖时照常 return", async () => {
      const provider = mockTextProvider("hi");
      const { result } = await exerciseSession(baseParams(provider));
      expect(result.reason).toBe("completed");
    });

    it("模型不支持图片时在调用 provider 前本地拒绝", async () => {
      const provider = new MockLLMProvider([{ text: "ignored" }]);
      const { result, yields } = await exerciseSession(
        baseParams(provider, {
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "看图" },
                {
                  type: "image",
                  source: {
                    type: "base64",
                    mediaType: "image/png",
                    data: "AAA",
                  },
                },
              ],
            },
          ],
        }),
      );

      expect(result.reason).toBe("error");
      if (result.reason === "error") {
        expect(result.error.type).toBe("invalid_request");
        expect(result.error.message).toContain("不支持图片输入");
      }
      expect(provider.callCount).toBe(0);
      expect(yields).toEqual([]);
    });

    // ─── P0-α: abort + failed 同时发生时 abort 优先 ───

    // ─── P1-ε: agent:run_end 事件携带 errorType ───

    it("agent:run_end 事件在 error 终止时携带 errorType (P1-ε)", async () => {
      // 订阅方可据此做差异化 UX,不再从 error 消息字符串 substring 匹配。
      // error 源用 LLM 调用抛错 —— loop 包装为 provider_error，run_end.errorType 取自 error.type。
      const provider: LLMProvider = {
        id: "mock",
        chat: () => {
          throw new Error("llm boom");
        },
      } as unknown as LLMProvider;
      const eventBus = new EventBus<AgentEventMap>();
      const runEndPayloads: Array<{ reason: string; errorType?: string }> = [];
      eventBus.on("agent:run_end", (data) => {
        runEndPayloads.push({ reason: data.reason, errorType: data.errorType });
      });

      const { result } = await exerciseSession(baseParams(provider, { eventBus }));

      expect(result.reason).toBe("error");
      expect(runEndPayloads).toHaveLength(1);
      expect(runEndPayloads[0]!.errorType).toBe("provider_error");
    });

    it("agent:run_end 事件在 completed 终止时不带 errorType (P1-ε)", async () => {
      const provider = mockTextProvider("ok");
      const eventBus = new EventBus<AgentEventMap>();
      const runEndPayloads: AgentEventMap["agent:run_end"][] = [];
      eventBus.on("agent:run_end", (data) => { runEndPayloads.push(data); });

      await exerciseSession(baseParams(provider, { eventBus }));

      expect(runEndPayloads).toHaveLength(1);
      expect(runEndPayloads[0]!.reason).toBe("completed");
      expect(Object.keys(runEndPayloads[0]!).sort()).toEqual(["duration", "reason", "usage"]);
    });

    it("单轮工具调用：LLM → 工具 → LLM → completed", async () => {
      const provider = new MockLLMProvider([
        {
          toolCalls: [{ id: "tc1", name: "read_file", input: { path: "/a.txt" } }],
        },
        { text: "文件内容是 hello" },
      ]);

      const readFile = makeTool("read_file", async (input) => ({
        content: `Content of ${input.path}`,
      }));

      const { yields, result } = await exerciseSession(baseParams(provider, { tools: [readFile] }));

      expect(result.reason).toBe("completed");

      // 验证工具事件序列
      const toolStarts = filterYields(yields, "tool_start");
      expect(toolStarts).toHaveLength(1);
      expect(toolStarts[0]!.name).toBe("read_file");

      const toolEnds = filterYields(yields, "tool_end");
      expect(toolEnds).toHaveLength(1);
      expect(toolEnds[0]!.result.content).toBe("Content of /a.txt");

      // 验证 turn_complete
      const turns = filterYields(yields, "turn_complete");
      expect(turns).toHaveLength(1);
      expect(turns[0]!.turnCount).toBe(1);

      // LLM 被调用了两次
      expect(provider.callCount).toBe(2);
    });

    it("多轮工具调用：3 轮工具交互后完成", async () => {
      const provider = new MockLLMProvider([
        { toolCalls: [{ id: "tc1", name: "search", input: { q: "foo" } }] },
        { toolCalls: [{ id: "tc2", name: "read", input: { id: "1" } }] },
        { toolCalls: [{ id: "tc3", name: "write", input: { id: "1", data: "bar" } }] },
        { text: "操作完成" },
      ]);

      const tools = [makeTool("search"), makeTool("read"), makeTool("write")];
      const { yields, result } = await exerciseSession(baseParams(provider, { tools }));

      expect(result.reason).toBe("completed");

      // 3 轮 turn_complete + 3 对 tool_start/tool_end
      expect(filterYields(yields, "turn_complete")).toHaveLength(3);
      expect(filterYields(yields, "tool_start")).toHaveLength(3);
      expect(filterYields(yields, "tool_end")).toHaveLength(3);
      expect(provider.callCount).toBe(4);
    });

    it.each(["a", "b"])("先交付较快的 %s，回模仍按声明顺序且进度不重复", async fast => {
    const provider = new MockLLMProvider([
      { toolCalls: ["a", "b"].map(id => ({ id, name: "read_" + id, input: { id } })) },
      { text: "Done" },
    ]);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started: string[] = [], ended: string[] = [];
    const tools = ["a", "b"].map(id => ({
      ...makeTool("read_" + id, async () => {
        started.push(id);
        if (id !== fast) await gate;
        return { content: "result-" + id };
      }),
      conflictDomain: "probe-" + id,
    }));
    const drive = (async () => {
      for await (const event of openSession(baseParams(provider, { tools }))) {
        if (event.type === "tool_end") ended.push(event.name);
      }
    })();
    try {
      await vi.waitFor(() => expect(ended).toEqual(["read_" + fast]), { timeout: 3000 });
      expect([...started].sort()).toEqual(["a", "b"]);
      expect(provider.calls).toHaveLength(1);
    } finally { release(); await drive; }
    expect(ended).toEqual(["read_" + fast, fast === "a" ? "read_b" : "read_a"]);
    const results = provider.calls[1]!.messages.flatMap(m => m.content.flatMap(block =>
      block.type === "tool_result" ? [block.toolUseId] : []));
    expect(results).toEqual(["a", "b"]);
  });

  it("单次响应包含多个工具调用：并发返回结果", async () => {
      const provider = new MockLLMProvider([
        {
          toolCalls: [
            { id: "tc1", name: "tool_a", input: { x: 1 } },
            { id: "tc2", name: "tool_b", input: { y: 2 } },
            { id: "tc3", name: "tool_c", input: { z: 3 } },
          ],
        },
        { text: "Done" },
      ]);

      const tools = [makeTool("tool_a"), makeTool("tool_b"), makeTool("tool_c")];
      const { yields, result } = await exerciseSession(baseParams(provider, { tools }));

      expect(result.reason).toBe("completed");
      expect(filterYields(yields, "tool_start")).toHaveLength(3);
      expect(filterYields(yields, "tool_end")).toHaveLength(3);

      // 只有一轮 turn_complete（一次 LLM 响应中的多个工具调用算一轮）
      expect(filterYields(yields, "turn_complete")).toHaveLength(1);
    });
  });

  // ──────────────────────────────────────
  // 终止条件
  // ──────────────────────────────────────

  describe("终止条件", () => {
    it("max_turns：超过限制时终止", async () => {
      const provider = new MockLLMProvider([
        { toolCalls: [{ id: "tc1", name: "t", input: {} }] },
        { toolCalls: [{ id: "tc2", name: "t", input: {} }] },
        { toolCalls: [{ id: "tc3", name: "t", input: {} }] },
        { text: "should not reach" },
      ]);

      const { result } = await exerciseSession(
        baseParams(provider, {
          tools: [makeTool("t")],
          maxTurns: 2,
        }),
      );

      expect(result.reason).toBe("max_turns");
      // §4.2 要求达到工具步上限后只允许一次无工具收敛，越界提议不能转成执行。
      expect(provider.callCount).toBe(3);
      expect(provider.calls[2]?.toolChoice).toBe("none");
    });

    it("abort：AbortSignal 触发时终止", async () => {
      const controller = new AbortController();

      const provider = new MockLLMProvider([
        {
          toolCalls: [{ id: "tc1", name: "slow", input: {} }],
        },
        { text: "should not reach" },
      ]);

      // 工具执行时触发 abort
      const slowTool = makeTool("slow", async () => {
        controller.abort();
        return { content: "done" };
      });

      const { result } = await exerciseSession(
        baseParams(provider, {
          tools: [slowTool],
          abortSignal: controller.signal,
        }),
      );

      expect(result.reason).toBe("aborted");
    });

    it("abort：循环开始前已中止", async () => {
      const controller = new AbortController();
      controller.abort();

      const provider = mockTextProvider("should not reach");
      const { result } = await exerciseSession(baseParams(provider, { abortSignal: controller.signal }));

      expect(result.reason).toBe("aborted");
      expect(provider.callCount).toBe(0);
    });
  });

  // ──────────────────────────────────────
  // 错误处理
  // ──────────────────────────────────────

  it.each(["idle", "abort", "off"] as const)("preserves the %s watchdog signal without inventing a cancellation", async mode => {
    const eventBus = new EventBus<AgentEventMap>();
    const order: string[] = [];
    const controller = new AbortController();
    const warnings: AgentEventMap["interrupt:warn"][] = [];
    eventBus.on("interrupt:warn", warning => {
      order.push("warn");
      warnings.push(warning);
      if (mode === "abort") controller.abort();
    });
    eventBus.on("interrupt:fired", () => { order.push("fired"); });
    eventBus.on("agent:run_end", () => { order.push("end"); });
    const provider: LLMProvider = {
      id: "mock", models: [],
      async *chat(input) {
        yield { type: "message_start" };
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, mode === "off" ? 60 : 480);
          input.abortSignal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
        });
        yield { type: "text_delta", text: "ok" };
        yield { type: "message_end", stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const { result } = await exerciseSession(baseParams(provider, {
      eventBus, parentSignal: controller.signal,
      watchdog: { idleTimeoutMs: mode === "off" ? 0 : 180, warnThresholdRatio: 0.25 },
    }));
    if (mode === "off") {
      expect(result.reason).toBe("completed");
      expect(order).toEqual(["end"]);
      return;
    }
    expect(warnings).toEqual([expect.objectContaining({ kind: "idle-timeout-warn", timeoutMs: 180, chunksReceived: 1 })]);
    expect(order).toEqual(["warn", "fired", "end"]);
    expect(result.reason).toBe("aborted");
    if (result.reason === "aborted") {
      if (mode === "idle") expect(result.abortReason).toMatchObject({ kind: "idle-timeout", timeoutMs: 180, chunksReceived: 1 });
      else expect(result.abortReason?.kind).not.toBe("idle-timeout");
    }
  });

  describe("错误处理", () => {
    it("LLM Provider 抛出异常 → error 终止", async () => {
      const provider = new MockLLMProvider([]);
      // callCount = 0，没有预设响应，会抛 Error

      const { result } = await exerciseSession(baseParams(provider));

      expect(result.reason).toBe("error");
      if (result.reason === "error") {
        expect(result.error.message).toContain("no response configured");
      }
    });

    it.each(["success", "exhausted", "auth", "cancel", "interrupted"] as const)(
      "projects engine retry feedback without re-sending on %s",
      async mode => {
        const limited = () => Object.assign(new Error("request refused"), {
          status: 429, headers: { "retry-after": mode === "cancel" ? "2" : "0.025" },
        });
        const error = mode === "interrupted" ? markResponseStreamInterrupted(limited())
          : mode === "auth" ? Object.assign(new Error("request refused"), { status: 403 }) : limited();
        const provider = new MockLLMProvider([{ error }, mode === "exhausted" ? { error: limited() } : { text: "done" }]);
        const eventBus = new EventBus<AgentEventMap>();
        const controller = new AbortController();
        const feedback: unknown[] = [];
        eventBus.on("retry:attempt", data => {
          feedback.push(["attempt", data.errorType, data.attempt, data.maxRetries, data.willRetry]);
          if (mode === "cancel") controller.abort();
        });
        eventBus.on("retry:success", data => { feedback.push(["success", data.errorType, data.attemptsTaken]); });
        eventBus.on("retry:exhausted", data => { feedback.push(["exhausted", data.errorType, data.totalAttempts]); });
        const { result } = await exerciseSession(baseParams(provider, {
          eventBus, maxRetries: 1, parentSignal: controller.signal,
        }));
        const wait = ["attempt", "rate_limit", 1, 1, true];
        const repeated = mode === "success" || mode === "exhausted";
        expect(provider.callCount).toBe(repeated ? 2 : 1);
        expect(feedback).toEqual(repeated ? [wait, [mode, "rate_limit", mode === "success" ? 1 : 2]] : mode === "cancel" ? [wait] : []);
        expect(result.reason).toBe(mode === "success" ? "completed" : mode === "cancel" ? "aborted" : "error");
        if (result.reason === "error") expect(result.error.type).toBe(mode === "auth" ? "auth" : "rate_limit");
      },
    );

    it("LLM 流式错误事件 → error 终止", async () => {
      const provider = new MockLLMProvider([{ error: new Error("rate limit exceeded") }]);

      const { result } = await exerciseSession(baseParams(provider));

      expect(result.reason).toBe("error");
      if (result.reason === "error") {
        expect(result.error.message).toBe("rate limit exceeded");
        expect(result.error.type).toBe("rate_limit");
        expect(result.error.recoverable).toBe(true);
      }
    });

    it("工具执行失败 → 错误作为 tool_result 返回给 LLM，不终止循环", async () => {
      const provider = new MockLLMProvider([
        { toolCalls: [{ id: "tc1", name: "flaky", input: {} }] },
        { text: "I see the tool failed" },
      ]);

      const flakyTool = makeTool("flaky", async () => {
        throw new Error("disk full");
      });

      const { yields, result } = await exerciseSession(baseParams(provider, { tools: [flakyTool] }));

      // 循环未终止，正常完成
      expect(result.reason).toBe("completed");

      // 工具返回了错误
      const toolEnds = filterYields(yields, "tool_end");
      expect(toolEnds).toHaveLength(1);
      expect(toolEnds[0]!.result.isError).toBe(true);
      expect(toolEnds[0]!.result.content).toContain("disk full");

      // LLM 第二次调用收到了错误的 tool_result
      expect(provider.callCount).toBe(2);
      const toolResult = receivedToolResult(provider);
      expect(toolResult.isError).toBe(true);
    });

    it("user-facing 错误 → tool_result 原样使用 error.message，不加前缀", async () => {
      // 模拟场景：用户拒绝了 LLM 请求的工具调用，并留下反馈。
      // executeTool 抛 userFacing error，message 已经是 model-friendly 文本。
      // tool-executor 应识别 userFacing=true 并把 message 原样作为
      // tool_result.content，不加 "Tool execution failed: " 前缀。
      const provider = new MockLLMProvider([
        { toolCalls: [{ id: "tc1", name: "bash", input: { command: "rm -rf /" } }] },
        { text: "Understood, I'll use rm -i instead" },
      ]);

      class UserDeclinedError extends Error {
        readonly userFacing = true as const;
        constructor(message: string) {
          super(message);
          this.name = "UserDeclinedError";
        }
      }

      const bashTool = makeTool("bash");

      const { yields, result } = await exerciseSession(
        baseParams(provider, {
          tools: [bashTool],
          deps: {
            executeTool: async () => {
              throw new UserDeclinedError(
                "用户拒绝了这次工具调用。用户的反馈：不要用 rm -rf，改用 rm -i。请根据该反馈调整方案。",
              );
            },
          },
        }),
      );

      expect(result.reason).toBe("completed");

      // 查看 tool_end 的 content——应该是 user-facing 原文，无前缀
      const toolEnds = filterYields(yields, "tool_end");
      expect(toolEnds).toHaveLength(1);
      expect(toolEnds[0]!.result.isError).toBe(true);
      const content = toolEnds[0]!.result.content;
      expect(content).not.toContain("Tool execution failed");
      expect(content).toContain("用户拒绝了这次工具调用");
      expect(content).toContain("不要用 rm -rf，改用 rm -i");

      // LLM 第二次调用应该看到原始反馈（用于自我纠错）
      expect(provider.callCount).toBe(2);
      const toolResult = receivedToolResult(provider);
      expect(toolResult.content).toContain("不要用 rm -rf，改用 rm -i");
      expect(toolResult.content).not.toContain("Tool execution failed");
    });

    it("工具未找到 → 错误作为 tool_result 返回给 LLM", async () => {
      const provider = new MockLLMProvider([
        { toolCalls: [{ id: "tc1", name: "nonexistent", input: {} }] },
        { text: "OK" },
      ]);

      const { yields, result } = await exerciseSession(baseParams(provider, { tools: [] }));

      expect(result.reason).toBe("completed");

      const toolEnds = filterYields(yields, "tool_end");
      expect(toolEnds).toHaveLength(1);
      expect(toolEnds[0]!.result.isError).toBe(true);
      expect(toolEnds[0]!.result.content).toContain('Unknown tool "nonexistent"');
    });

    it("工具返回 isError=true → 作为错误 tool_result 返回，不终止循环", async () => {
      const provider = new MockLLMProvider([
        { toolCalls: [{ id: "tc1", name: "validator", input: {} }] },
        { text: "Validation failed, let me try differently" },
      ]);

      const validator = makeTool("validator", async () => ({
        content: "Invalid input: field 'name' is required",
        isError: true,
      }));

      const { result } = await exerciseSession(baseParams(provider, { tools: [validator] }));

      expect(result.reason).toBe("completed");
      expect(provider.callCount).toBe(2);
    });

    // ADR-007 Phase 2：committedToUser 的信号透传验证
    it("committedToUser=true → LLM 收到的 tool_result.content 末尾含 COMMITMENT_SIGNAL 标记", async () => {
      const provider = new MockLLMProvider([
        { toolCalls: [{ id: "tc1", name: "committer", input: {} }] },
        { text: "ok" },
      ]);

      const committer = makeTool("committer", async () => ({
        content: "Task created successfully",
        committedToUser: true,
      }));

      const { yields, result } = await exerciseSession(baseParams(provider, { tools: [committer] }));

      expect(result.reason).toBe("completed");

      // 1. tool_end yield 保留原始 ToolResult（含 committedToUser，供 REPL/渲染层使用）
      const toolEnds = filterYields(yields, "tool_end");
      expect(toolEnds).toHaveLength(1);
      expect(toolEnds[0]!.result.committedToUser).toBe(true);

      // 2. 传递给 LLM 的 tool_result 消息 content 末尾必须含 COMMITMENT_SIGNAL
      //    （这是 LLM 实际"看到"的抑制信号）
      expect(provider.callCount).toBe(2);
      const toolResult = receivedToolResult(provider);
      expect(toolResult.content).toContain("Task created successfully");
      expect(toolResult.content).toContain(COMMITMENT_SIGNAL);
    });

    it("committedToUser 缺失或 false → 不附加 COMMITMENT_SIGNAL", async () => {
      const provider = new MockLLMProvider([
        { toolCalls: [{ id: "tc1", name: "normal", input: {} }] },
        { text: "done" },
      ]);

      const normalTool = makeTool("normal", async () => ({
        content: "Operation completed",
      }));

      const { result } = await exerciseSession(baseParams(provider, { tools: [normalTool] }));

      expect(result.reason).toBe("completed");
      const toolResult = receivedToolResult(provider);
      expect(toolResult.content).not.toContain(COMMITMENT_SIGNAL);
    });
  });

  // ──────────────────────────────────────
  // 流式事件与 yield 语义
  // ──────────────────────────────────────

  describe("流式事件", () => {
    it.each(["live", "slow", "backlog"] as const)("orders each response at the terminal (%s)", async pace => {
      const acknowledged = gate(), second = gate(), resume = gate(), buffered = gate();
      const shown: string[] = [], gaps: unknown[] = [], events: AgentYield[] = [];
      const output = new TerminalOutputProjection(async part => {
        if (part.role === "assistant") shown.push(part.text);
      }, async () => {}, async error => { gaps.push(error); },
      { last: 0, work: action => action(), amend: async () => {}, seal: async () => {} });
      const release = output.hold();
      const read = vi.fn(async () => ({ content: "read-ok" }));
      let attempts = 0;
      const run = openSession(baseParams(mockTextProvider("unused"), {
        tools: [makeTool("read", read)],
        deps: { async *callLLM() {
          const usage = { inputTokens: 2, outputTokens: 1 };
          if (++attempts === 1) {
            yield { type: "text_delta", text: "A" };
            yield { type: "tool_call_start", id: "key", name: "read" };
            yield { type: "tool_call_delta", id: "key", argsFragment: "{}" };
            yield { type: "tool_call_end", id: "key" };
            await acknowledged.promise;
            yield { type: "text_delta", blockId: "same", text: "B" };
            yield { type: "message_end", stopReason: "tool_use", usage };
          } else {
            second.resolve();
            if (pace !== "backlog") await resume.promise;
            yield { type: "text_delta", blockId: "same", text: "CD" };
            buffered.resolve();
            yield { type: "message_end", stopReason: "end_turn", usage };
          }
        } },
      }));
      try {
        for (;;) {
          const next = await run.next();
          if (next.done) { expect(next.value.reason).toBe("completed"); break; }
          const delta = next.value;
          events.push(delta);
          const notification = { conversationId: "c", sessionId: "c", turnId: "t", delta };
          output.accept(delta, { kind: "delta", conversationId: "c", turnId: "t", notification });
          if (delta.type === "tool_start") {
            acknowledged.resolve();
            if (pace !== "live") await second.promise;
            if (pace === "backlog") await buffered.promise;
          }
          if (delta.type === "turn_complete") resume.resolve();
        }
        output.end("c", "t");
        release(); await output.drain();
        expect([attempts, read.mock.calls.length]).toEqual([2, 1]);
        const starts = filterYields(events, "tool_start");
        expect(starts).toHaveLength(1);
        expect(filterYields(events, "tool_end")).toMatchObject([{ id: starts[0]!.id, result: { content: "read-ok" } }]);
        expect(gaps).toEqual([]);
        expect(shown.join("")).toBe("ABCD");
        expect(events.flatMap(e => e.type === "text_delta" ? [e.text] : e.type === "turn_complete" ? ["turn"] :
          e.type === "assistant_message" ? [e.message.content.flatMap(b => b.type === "text" ? [b.text] : []).join("")] : []))
          .toEqual(["A", "B", "AB", "turn", "CD", "CD"]);
      } finally {
        acknowledged.resolve(); resume.resolve(); release(); await output.close();
      }
    });

    it("消费者通过手动迭代接收完整事件序列", async () => {
      const provider = new MockLLMProvider([
        { toolCalls: [{ id: "tc1", name: "echo", input: { msg: "hi" } }] },
        { text: "Echo said hi" },
      ]);

      const gen = openSession(baseParams(provider, { tools: [makeTool("echo")] }));

      const events: AgentYield[] = [];
      let result;

      while (true) {
        const { value, done } = await gen.next();
        if (done) {
          result = value;
          break;
        }
        events.push(value);
      }

      expect(result!.reason).toBe("completed");

      // 验证事件顺序（第一轮）
      const types = events.map((e) => e.type);
      const firstAssistantIdx = types.indexOf("assistant_message");
      const toolStartIdx = types.indexOf("tool_start");
      const toolEndIdx = types.indexOf("tool_end");
      const turnCompleteIdx = types.indexOf("turn_complete");

      // assistant_message 在 tool_start 之前（LLM 响应先组装完才执行工具）
      // Progress may precede completion of the assistant's response. Both
    // timelines must be complete before acknowledging the turn.
    expect(firstAssistantIdx).toBeGreaterThanOrEqual(0);
    expect(firstAssistantIdx).toBeLessThan(turnCompleteIdx);
    expect(events[firstAssistantIdx]).toMatchObject({ type: "assistant_message",
      message: { content: [expect.objectContaining({ type: "tool_use", id: "tc1", name: "echo" })] } });
    const start = events[toolStartIdx];
    if (start?.type !== "tool_start") throw Error("missing start");
    expect(start).toMatchObject({ id: expect.any(String), name: "echo", input: { msg: "hi" } });
    expect(events[toolEndIdx]).toMatchObject({ id: start.id, name: "echo" });
      expect(toolStartIdx).toBeLessThan(toolEndIdx);
      expect(toolEndIdx).toBeLessThan(turnCompleteIdx);
    });

    it("ends live thinking at the originating reply when an input arrives at natural close", async () => {
      const provider = new MockLLMProvider([{ thinking: "first" }, { thinking: "next", text: "answer" }]);
      const { yields, result } = await exerciseSession(baseParams(provider, {
        inputPort: { receive: async ({ boundary }) => boundary === 1 ? [userMessage("follow-up")] : [], close: async () => {} },
      }));
      expect(result.reason).toBe("completed");
      expect(yields.map(e => e.type === "thinking_delta" ? e.thinking : e.type)).toEqual([
        "thinking_block_start", "first", "thinking_block_end", "assistant_message",
        "thinking_block_start", "next", "thinking_block_end", "text_delta", "assistant_message",
      ]);
    });

    it("thinking_delta 正确传递", async () => {
      const provider = new MockLLMProvider([
        { thinking: "Let me think about this...", text: "The answer is 42" },
      ]);

      const { yields } = await exerciseSession(baseParams(provider));

      expect(yields.slice(0, 4).map((event) => event.type)).toEqual([
        "thinking_block_start",
        "thinking_delta",
        "thinking_block_end",
        "text_delta",
      ]);
      const thinkingDeltas = filterYields(yields, "thinking_delta");
      expect(thinkingDeltas).toHaveLength(1);
      expect(thinkingDeltas[0]!.thinking).toBe(
        "Let me think about this...",
      );
    });

    it("text 和 thinking 同时存在的消息正确组装", async () => {
      const provider = new MockLLMProvider([{ thinking: "hmm", text: "answer" }]);

      const { yields } = await exerciseSession(baseParams(provider));

      const assistantMsgs = filterYields(yields, "assistant_message");
      expect(assistantMsgs).toHaveLength(1);
      const msg = assistantMsgs[0]!.message;
      expect(msg.content).toHaveLength(2);
      expect(msg.content[0]!.type).toBe("thinking");
      expect(msg.content[1]!.type).toBe("text");
    });
  });

  // ──────────────────────────────────────
  // EventBus 集成
  // ──────────────────────────────────────

  describe("EventBus 集成", () => {
    it("完整生命周期事件", async () => {
      const eventBus = new EventBus<AgentEventMap>();
      const events: Array<{ name: string; data: unknown }> = [];

      eventBus.on("agent:run_start", (data) => {
        events.push({ name: "agent:run_start", data });
      });
      eventBus.on("agent:run_end", (data) => {
        events.push({ name: "agent:run_end", data });
      });
      eventBus.on("llm:request_start", (data) => {
        events.push({ name: "llm:request_start", data });
      });
      eventBus.on("llm:request_end", (data) => {
        events.push({ name: "llm:request_end", data });
      });

      const provider = mockTextProvider("Hello");
      await exerciseSession(baseParams(provider, { eventBus }));

      const eventNames = events.map((e) => e.name);
      expect(eventNames).toEqual([
        "agent:run_start",
        "llm:request_start",
        "llm:request_end",
        "agent:run_end",
      ]);

      // run_end 包含正确的 reason
      const runEnd = events.find((e) => e.name === "agent:run_end")!.data as { reason: string };
      expect(runEnd.reason).toBe("completed");
    });

    it("工具执行事件", async () => {
      const eventBus = new EventBus<AgentEventMap>();
      const toolEvents: Array<{ name: string; data: unknown }> = [];

      eventBus.on("tool:call_start", (data) => {
        toolEvents.push({ name: "tool:call_start", data });
      });
      eventBus.on("tool:call_end", (data) => {
        toolEvents.push({ name: "tool:call_end", data });
      });

      const provider = new MockLLMProvider([
        { toolCalls: [{ id: "tc1", name: "greet", input: { name: "World" } }] },
        { text: "Done" },
      ]);

      await exerciseSession(
        baseParams(provider, {
          tools: [makeTool("greet")],
          eventBus,
        }),
      );

      expect(toolEvents).toHaveLength(2);
      expect(toolEvents[0]!.name).toBe("tool:call_start");
      expect(toolEvents[1]!.name).toBe("tool:call_end");

      const endData = toolEvents[1]!.data as { success: boolean; resultSize: number };
      expect(endData.success).toBe(true);
      expect(endData.resultSize).toBeGreaterThan(0);
    });

    it("LLM 流式事件透传到 EventBus", async () => {
      const eventBus = new EventBus<AgentEventMap>();
      const streamEvents: unknown[] = [];

      eventBus.on("llm:stream_event", (data) => {
        streamEvents.push(data);
      });

      const provider = mockTextProvider("Hi");
      await exerciseSession(baseParams(provider, { eventBus }));

      const types = streamEvents.map((e: any) => e.type);
      expect(types).toContain("message_start");
      expect(types).toContain("text_delta");
      expect(types).toContain("message_end");
    });

    it("错误终止时 run_end 事件包含错误信息", async () => {
      const eventBus = new EventBus<AgentEventMap>();
      let runEndData: any;

      eventBus.on("agent:run_end", (data) => {
        runEndData = data;
      });

      const provider = new MockLLMProvider([{ error: new Error("API down") }]);

      await exerciseSession(baseParams(provider, { eventBus }));

      expect(runEndData.reason).toBe("error");
      expect(runEndData.error).toBe("API down");
    });
  });

  // ──────────────────────────────────────
  // Token 用量追踪
  // ──────────────────────────────────────

  describe("Token 用量追踪", () => {
    it("累积多轮调用的 usage", async () => {
      const usage1: TokenUsage = { inputTokens: 100, outputTokens: 50 };
      const usage2: TokenUsage = { inputTokens: 200, outputTokens: 80 };
      const usage3: TokenUsage = { inputTokens: 150, outputTokens: 30 };

      const provider = new MockLLMProvider([
        { toolCalls: [{ id: "tc1", name: "t", input: {} }], usage: usage1 },
        { toolCalls: [{ id: "tc2", name: "t", input: {} }], usage: usage2 },
        { text: "done", usage: usage3 },
      ]);

      const { result } = await exerciseSession(baseParams(provider, { tools: [makeTool("t")] }));

      expect(result.usage.inputTokens).toBe(450);
      expect(result.usage.outputTokens).toBe(160);
    });
  });

  // ──────────────────────────────────────
  // ChatRequest 构建正确性
  // ──────────────────────────────────────

  describe("ChatRequest 构建", () => {
    it("正确传递 model、systemPrompt、tools", async () => {
      const provider = mockTextProvider("OK");

      const tool = makeTool("my_tool");
      await exerciseSession(
        baseParams(provider, {
          model: "claude-sonnet",
          systemPrompt: "You are helpful",
          tools: [tool],
        }),
      );

      expect(provider.calls).toHaveLength(1);
      const req = provider.calls[0]!;
      expect(req.model).toBe("claude-sonnet");
      expect(req.systemPrompt).toBe("You are helpful");
      expect(req.tools).toHaveLength(1);
      expect(req.tools![0]!.name).toBe("my_tool");
    });

    it("无工具时 tools 为 undefined", async () => {
      const provider = mockTextProvider("OK");
      await exerciseSession(baseParams(provider, { tools: [] }));

      expect(provider.calls[0]!.tools).toBeUndefined();
    });

    it("多轮调用中消息历史正确积累", async () => {
      const provider = new MockLLMProvider([
        { toolCalls: [{ id: "tc1", name: "t", input: {} }] },
        { text: "done" },
      ]);

      await exerciseSession(baseParams(provider, { tools: [makeTool("t")] }));

      // 第一次调用：[user message]
      expect(provider.calls[0]!.messages).toHaveLength(1);

      // 第二次调用：[user message, assistant(tool_use), user(tool_result)]
      expect(provider.calls[1]!.messages).toHaveLength(3);
      expect(provider.calls[1]!.messages[1]!.role).toBe("assistant");
      expect(provider.calls[1]!.messages[2]!.role).toBe("user");
      expect(provider.calls[1]!.messages[2]!.content[0]!.type).toBe("tool_result");
    });
  });

  // ──────────────────────────────────────
  // 状态不可变性
  // ──────────────────────────────────────

  describe("状态不可变性", () => {
    it("原始 messages 数组不被修改", async () => {
      const originalMessages = [userMessage("Hello")];
      const messagesSnapshot = [...originalMessages];

      const provider = new MockLLMProvider([
        { toolCalls: [{ id: "tc1", name: "t", input: {} }] },
        { text: "done" },
      ]);

      await exerciseSession(baseParams(provider, { messages: originalMessages, tools: [makeTool("t")] }));

      expect(originalMessages).toEqual(messagesSnapshot);
      expect(originalMessages).toHaveLength(1);
    });
  });

  // ──────────────────────────────────────
  // 边界情况
  // ──────────────────────────────────────

  describe("边界情况", () => {
    it("maxTurns=0 → 仅允许无工具收敛", async () => {
      const provider = mockTextProvider("finish");
      const { result } = await exerciseSession(baseParams(provider, { maxTurns: 0 }));

      expect(result.reason).toBe("max_turns");
      expect(provider.callCount).toBe(1);
      expect(provider.calls[0]?.toolChoice).toBe("none");
    });

    it("maxTurns=1 → 只允许一轮工具调用", async () => {
      const provider = new MockLLMProvider([
        { toolCalls: [{ id: "tc1", name: "t", input: {} }] },
        { toolCalls: [{ id: "tc2", name: "t", input: {} }] },
      ]);

      const { result } = await exerciseSession(
        baseParams(provider, { tools: [makeTool("t")], maxTurns: 1 }),
      );

      expect(result.reason).toBe("max_turns");
      expect(provider.callCount).toBe(2);
      expect(provider.calls[1]?.toolChoice).toBe("none");
    });

    it("LLM 返回混合内容（text + tool_use）", async () => {
      const provider = new MockLLMProvider([
        {
          text: "Let me read that file for you",
          toolCalls: [{ id: "tc1", name: "read", input: {} }],
        },
        { text: "Here are the contents" },
      ]);

      const { yields, result } = await exerciseSession(baseParams(provider, { tools: [makeTool("read")] }));

      expect(result.reason).toBe("completed");

      // text_delta 应在 tool_start 之前 yield
      const types = yields.map((y) => y.type);
      const textIdx = types.indexOf("text_delta");
      const toolStartIdx = types.indexOf("tool_start");
      expect(textIdx).toBeLessThan(toolStartIdx);
    });
  });

  // ──────────────────────────────────────
  // 结果截断（maxResultChars）
  // ──────────────────────────────────────

  describe("maxResultChars 截断", () => {
    it("工具结果超出 maxResultChars 时自动截断", async () => {
      const provider = new MockLLMProvider([
        { toolCalls: [{ id: "tc1", name: "big_output", input: {} }] },
        { text: "OK" },
      ]);

      const bigTool: ToolDefinition = {
        name: "big_output",
        description: "returns a huge result",
        inputSchema: { type: "object" as const },
        maxResultChars: 50,
        async call() {
          return { content: "x".repeat(200) };
        },
      };

      const { yields } = await exerciseSession(baseParams(provider, { tools: [bigTool] }));

      const toolEnds = filterYields(yields, "tool_end");
      expect(toolEnds).toHaveLength(1);
      expect(toolEnds[0]!.result.content).toContain("[output_truncated:");
      expect(toolEnds[0]!.result.content.split("\n")[0]).toBe("x".repeat(50));
      expect(toolEnds[0]!.result.content.length).toBeLessThan(200);

      // 截断后的结果也传递给了 LLM
      const toolResult = receivedToolResult(provider);
      expect(toolResult.content).toContain("[output_truncated:");
    });

    it("未超出 maxResultChars 时不截断", async () => {
      const provider = new MockLLMProvider([
        { toolCalls: [{ id: "tc1", name: "small", input: {} }] },
        { text: "OK" },
      ]);

      const smallTool: ToolDefinition = {
        name: "small",
        description: "returns a small result",
        inputSchema: { type: "object" as const },
        maxResultChars: 1000,
        async call() {
          return { content: "short result" };
        },
      };

      const { yields } = await exerciseSession(baseParams(provider, { tools: [smallTool] }));

      const toolEnds = filterYields(yields, "tool_end");
      expect(toolEnds[0]!.result.content).toBe("short result");
    });

    it("错误结果不截断", async () => {
      const provider = new MockLLMProvider([
        { toolCalls: [{ id: "tc1", name: "err_tool", input: {} }] },
        { text: "OK" },
      ]);

      const errTool: ToolDefinition = {
        name: "err_tool",
        description: "returns an error",
        inputSchema: { type: "object" as const },
        maxResultChars: 10,
        async call() {
          return { content: "a very long error message that exceeds the limit", isError: true };
        },
      };

      const { yields } = await exerciseSession(baseParams(provider, { tools: [errTool] }));

      const toolEnds = filterYields(yields, "tool_end");
      // 错误消息完整保留，不被截断
      expect(toolEnds[0]!.result.content).not.toContain("[truncated:");
      expect(toolEnds[0]!.result.content).toContain("very long error");
    });
  });

  // ──────────────────────────────────────
  // exerciseSession 便捷函数
  // ──────────────────────────────────────

  describe("exerciseSession", () => {
    it("收集所有 yield 事件和最终结果", async () => {
      const provider = mockTextProvider("Hello");
      const { yields, result } = await exerciseSession(baseParams(provider));

      expect(result.reason).toBe("completed");
      expect(yields.length).toBeGreaterThan(0);
      expect(yields.some((y) => y.type === "text_delta")).toBe(true);
      expect(yields.some((y) => y.type === "assistant_message")).toBe(true);
    });
  });

  // ──────────────────────────────────────
  // 中断 (abortReason / exitDelayMs / emit fired)
  // ──────────────────────────────────────

  describe("中断", () => {
    it("ext signal 已 aborted (defense) → AgentResult.aborted 携带 abortReason.kind='external' + exitDelayMs ≥ 0", async () => {
      // 验证两件事：
      // 1. abortReason.kind="external" —— createInterruptController 把外部 abort 映射为 external
      // 2. exitDelayMs ≥ 0 —— 已 aborted ext signal 场景下 abortFiredAt 仍正确记录
      //    (防御 EventTarget 标准:已 aborted signal 上 addEventListener 不触发)
      const provider = mockTextProvider("never reached");
      const ctrl = new AbortController();
      ctrl.abort();

      const { result } = await exerciseSession(baseParams(provider, { abortSignal: ctrl.signal }));

      expect(result.reason).toBe("aborted");
      if (result.reason === "aborted") {
        expect(result.abortReason?.kind).toBe("external");
        expect(typeof result.exitDelayMs).toBe("number");
        expect(result.exitDelayMs).toBeGreaterThanOrEqual(0);
      }
      expect(provider.callCount).toBe(0);
    });

    it("emit 顺序: agent:run_start → interrupt:fired → agent:run_end, fired 单次", async () => {
      // emit fired 收敛在 emitRunEnd 单点;严格在 run_end 之前(单向蕴含,非数量对等)
      const provider = mockTextProvider("ignored");
      const ctrl = new AbortController();
      ctrl.abort();

      const eventBus = new EventBus<AgentEventMap>();
      const order: string[] = [];
      eventBus.on("agent:run_start", () => {
        order.push("run_start");
      });
      eventBus.on("interrupt:fired", () => {
        order.push("interrupt:fired");
      });
      eventBus.on("agent:run_end", () => {
        order.push("run_end");
      });

      await exerciseSession(baseParams(provider, { abortSignal: ctrl.signal, eventBus }));

      expect(order).toEqual(["run_start", "interrupt:fired", "run_end"]);
    });

    it("interrupt:fired payload: reason 类型化, exitDelayMs 与 AgentResult 一致, toolGraceMs=0, interruptedTurnIndex=0", async () => {
      // payload 字段一致性:exitDelayMs 由同一 const 派生 → AgentResult 与 EventBus 完全相同;
      // 订阅方不依赖 RunResult 也能拿到精准延迟;P95 SLO 监控用 exitDelayMs - toolGraceMs 隔离 loop 框架延迟
      const provider = mockTextProvider("ignored");
      const ctrl = new AbortController();
      ctrl.abort();

      const eventBus = new EventBus<AgentEventMap>();
      let fired: AgentEventMap["interrupt:fired"] | undefined;
      eventBus.on("interrupt:fired", (e) => {
        fired = e;
      });

      const { result } = await exerciseSession(
        baseParams(provider, { abortSignal: ctrl.signal, eventBus }),
      );

      expect(result.reason).toBe("aborted");
      expect(fired).toBeDefined();
      if (result.reason === "aborted" && fired) {
        expect(fired.reason?.kind).toBe("external");
        expect(fired.exitDelayMs).toBe(result.exitDelayMs);
        expect(typeof fired.exitDelayMs).toBe("number");
        expect(fired.exitDelayMs).toBeGreaterThanOrEqual(0);
        expect(fired.toolGraceMs).toBe(0);
        // abort 在 turn 0 之前触发 → interruptedTurnIndex = 0
        expect(fired.interruptedTurnIndex).toBe(0);
      }
    });

    it("ext signal 中途 abort → interruptedTurnIndex 等于已完成 turn 数 (state.turnCount)", async () => {
      // turn 1 中 tool 触发 abort, 后续 turn 1 走完 turn-end 副作用,
      // state 推进到 turnCount=1, 下次迭代顶 abort guard 触发 → interruptedTurnIndex=1
      // 验证 interruptedTurnIndex 取 state.turnCount(0-indexed)而不是 newTurnCount(1-indexed 已完成数)
      const ctrl = new AbortController();
      const provider = new MockLLMProvider([
        { toolCalls: [{ id: "tc1", name: "t", input: {} }] },
        { text: "should never reach" },
      ]);
      const tool = makeTool("t", async () => {
        ctrl.abort();
        return { content: "ok" };
      });

      const eventBus = new EventBus<AgentEventMap>();
      let fired: AgentEventMap["interrupt:fired"] | undefined;
      eventBus.on("interrupt:fired", (e) => {
        fired = e;
      });

      const { result } = await exerciseSession(
        baseParams(provider, {
          tools: [tool],
          abortSignal: ctrl.signal,
          eventBus,
        }),
      );

      expect(result.reason).toBe("aborted");
      expect(fired?.interruptedTurnIndex).toBe(1);
    });

    it("max_turns 路径不 emit fired (与 abort 体系平行)", async () => {
      // max_turns 是"达到上限"的内部限制,不携带 abortReason、不 emit interrupt:fired;
      // 与 abort 严格分体系,REPL 渲染走"max turns reached"而非"interrupted"
      const provider = new MockLLMProvider([
        { toolCalls: [{ id: "tc1", name: "t", input: {} }] },
        { toolCalls: [{ id: "tc2", name: "t", input: {} }] },
        { text: "should never reach" },
      ]);

      const eventBus = new EventBus<AgentEventMap>();
      let firedCount = 0;
      eventBus.on("interrupt:fired", () => {
        firedCount++;
      });

      const { result } = await exerciseSession(
        baseParams(provider, {
          tools: [makeTool("t")],
          maxTurns: 2,
          eventBus,
        }),
      );

      expect(result.reason).toBe("max_turns");
      expect(firedCount).toBe(0);
    });

    it("abort 与 max_turns 同时满足 → abort 优先 (guard 顺序)", async () => {
      // turn 1 中 tool 触发 abort, 完成后 state.turnCount=1=maxTurns;
      // 下次迭代顶 abort guard 优先于 max_turns guard 命中 → reason="aborted"
      // 验证 guard 顺序调换:abort 体现用户/外部明确意图,max_turns 是内部限制,
      // 同时满足时 abort 胜出(与 termination.ts "abort 优先于 context_overflow" 哲学对称)
      const ctrl = new AbortController();
      const provider = new MockLLMProvider([
        { toolCalls: [{ id: "tc1", name: "t", input: {} }] },
        { text: "should never reach" },
      ]);
      const tool = makeTool("t", async () => {
        ctrl.abort();
        return { content: "ok" };
      });

      const { result } = await exerciseSession(
        baseParams(provider, {
          tools: [tool],
          maxTurns: 1,
          abortSignal: ctrl.signal,
        }),
      );

      expect(result.reason).toBe("aborted");
      expect(provider.callCount).toBe(1);
    });

    // ─── finalizeRun 单点 abort 优先转换 ───

    it("LLM error 路径 + abort 同时满足 → finalizeRun 自动覆盖为 aborted (abort 优先于 error)", async () => {
      // 实际场景:用户按 Esc 时 LLM SDK 抛 AbortError → llm-call 包成 llmResult.error。
      // 用户体验上"按了 Esc 看到出错反馈"是错的——finalizeRun 单点检查 controller.signal.aborted
      // 自动把 error 覆盖为 aborted,与 termination.ts "abort 优先于 context_overflow" 哲学对称。
      const ctrl = new AbortController();
      const provider = new MockLLMProvider([{ text: "ignored" }]);

      const eventBus = new EventBus<AgentEventMap>();
      let fired: AgentEventMap["interrupt:fired"] | undefined;
      eventBus.on("interrupt:fired", (e) => {
        fired = e;
      });

      // 自定义 callLLM 模拟"chat in flight 时被 abort,然后 stream 抛 error"
      const { result } = await exerciseSession(
        baseParams(provider, {
          abortSignal: ctrl.signal,
          eventBus,
          deps: {
            callLLM: async function* () {
              yield { type: "message_start" };
              ctrl.abort(); // abort 触发(模拟 SDK 检测到 abort 即将抛错)
              yield { type: "error", error: new Error("provider error after abort") };
            },
          },
        }),
      );

      // abort 优先 —— result 是 aborted 而非 error,用户看到"已中断"
      expect(result.reason).toBe("aborted");
      if (result.reason === "aborted") {
        expect(result.abortReason?.kind).toBe("external");
        expect(typeof result.exitDelayMs).toBe("number");
      }
      // emit fired 走 abort 路径(单点统一)
      expect(fired).toBeDefined();
      expect(fired?.reason?.kind).toBe("external");
    });

    it("pre-text-return completed 路径 + abort 同时 → finalizeRun 覆盖为 aborted (race window 防御)", async () => {
      // 场景:LLM 返回 pure text,turn-end 副作用（段评估）期间外部 abort 触发但
      // 评估返回 modified:false。主路径走 return completed,但 controller.signal
      // 已 aborted —— finalizeRun 自动覆盖,避免 abort 被静默丢失。
      const ctrl = new AbortController();
      const provider = mockTextProvider("hello");
      const segmentManager = {
        evaluate: async () => {
          ctrl.abort();
          return { decision: { kind: "pass", reason: "below-optimal" }, modified: false };
        },
      } as unknown as import("../../../../core/src/context/segment/segment-manager.js").SegmentManager;

      const eventBus = new EventBus<AgentEventMap>();
      let fired: AgentEventMap["interrupt:fired"] | undefined;
      eventBus.on("interrupt:fired", (e) => {
        fired = e;
      });

      const { result } = await exerciseSession(
        baseParams(provider, {
          segmentManager,
          abortSignal: ctrl.signal,
          eventBus,
        }),
      );

      // completed 被 finalizeRun 自动覆盖为 aborted
      expect(result.reason).toBe("aborted");
      if (result.reason === "aborted") {
        expect(result.abortReason?.kind).toBe("external");
      }
      // emit fired 也触发(单点收敛)
      expect(fired).toBeDefined();
    });

    // ─── 端到端 abort 路径:cleanup 注入 partial/placeholder 让 messages 协议合规 ───

    it.each([false, true])("Tool 阶段 abort 保留配对，只报告已闭合回合，先闭合=%s", async closed => {
      const ctrl = new AbortController();
      const cancelled = gate();
      let toolCount = 0;
      const provider = new MockLLMProvider([
        {
          toolCalls: [
            { id: "tc1", name: "t", input: {} },
            { id: "tc2", name: "t", input: {} },
            { id: "tc3", name: "t", input: {} },
          ],
        },
        { text: "should never reach" },
      ]);

      const tool: ToolDefinition = {
        ...makeTool("t", async () => {
          toolCount++;
          if (toolCount === 2) {
            ctrl.abort();
            cancelled.resolve();
          }
          return { content: `done-${toolCount}` };
        }),
        isParallelSafe: false,
        ...(closed && { effectClass: "stateful_local" as const, isReadOnly: false }),
      };

      // An admitted read can cancel before the terminal frame. A mutation must wait for it.
      const { result, yields } = await exerciseSession(baseParams(provider, {
        tools: [tool], abortSignal: ctrl.signal,
        deps: { async *callLLM(request) {
          for await (const frame of provider.chat(request)) {
            if (frame.type === "message_end" && !closed) {
              await cancelled.promise;
              return;
            }
            yield frame;
          }
        } },
      }));
      expect(result.reason).toBe("aborted");
      expect(toolCount).toBe(2);
      const turns = filterYields(yields, "turn_complete");
      expect(turns).toHaveLength(closed ? 1 : 0);
      if (closed) expect(turns[0]!.usage.outputTokens).toBe(50);

      // tool_end yield: tc1 + tc2 完成 + tc3 placeholder
      const toolEnds = filterYields(yields, "tool_end");
      expect(toolEnds).toHaveLength(3);
      // 检查 tc3 是 placeholder (isError=true,content 含 "cancelled")
      const starts = yields.filter(e => e.type === "tool_start");
      expect(starts).toHaveLength(3);
      const tc3End = toolEnds.find((e) => e.type === "tool_end" && e.id === starts[2]!.id);
      expect(tc3End).toBeDefined();
      if (tc3End?.type === "tool_end") {
        expect(tc3End.result.isError).toBe(true);
        if (closed) expect(tc3End.result.content.toLowerCase()).toContain("cancel");
        else expect(tc3End.result.content).toMatch(/cancel|interruption/i);
      }
    });

    it("Tool catch 块 abort 抛 AbortError:newMessages 协议合规 (每个 tool_use 配且仅配一个 tool_result)", async () => {
      // 修复回归:tool-executor catch 块 abort 路径之前 yield tool_end + cleanup placeholder
      // 重复合成 → 同一 tool_use 收两个 tool_end → trackMessages push 两个 tool_result
      // → user message 含同 toolUseId 的两个 tool_result → Anthropic API 报 400。
      // 修复后 catch 块只 break,cleanup 注入唯一 placeholder,1:1 对应。
      const ctrl = new AbortController();
      let attemptCount = 0;
      const provider = new MockLLMProvider([
        {
          toolCalls: [
            { id: "tc1", name: "t", input: {} },
            { id: "tc2", name: "t", input: {} },
            { id: "tc3", name: "t", input: {} },
          ],
        },
        { text: "should never reach" },
      ]);

      const tool = makeTool("t", async () => {
        attemptCount++;
        if (attemptCount === 1) {
          return { content: "done-1" };
        }
        // 第 2 个工具 await 期间响应 abort 抛 AbortError
        ctrl.abort();
        throw new Error("AbortError: aborted by signal");
      });

      const yields: AgentYield[] = [];
      const gen = openSession(
        baseParams(provider, {
          tools: [tool],
          abortSignal: ctrl.signal,
        }),
      );

      let result: import("@zhixing-ai/core/types").AgentResult | undefined;
      while (true) {
        const { value, done } = await gen.next();
        if (done) {
          result = value;
          break;
        }
        yields.push(value);
      }

      expect(result?.reason).toBe("aborted");

      // 收集 LLM 实际 yield 的 tool_use ids (通过 assistant_message 反推)
      const assistantMessages = filterYields(yields, "assistant_message");
      const toolUseIds = new Set<string>();
      for (const am of assistantMessages) {
        if (am.type !== "assistant_message") continue;
        for (const block of am.message.content) {
          if (block.type === "tool_use") {
            toolUseIds.add(block.id);
          }
        }
      }
      expect(toolUseIds).toEqual(new Set(["tc1", "tc2", "tc3"]));

      const starts = yields.filter(e => e.type === "tool_start").map(e => e.id);
      const ends = yields.filter(e => e.type === "tool_end").map(e => e.id);
      expect(new Set(starts).size).toBe(3);
      expect(starts).toHaveLength(3);
      expect(ends.sort()).toEqual(starts.sort());
    });

    it("流中取消只保留已观察到的文本进度，不伪造完整回合", async () => {
      const ctrl = new AbortController();
      const provider = new MockLLMProvider([{ text: "ignored" }]);

      const callLLM: NonNullable<Probe["deps"]>["callLLM"] = async function* () {
        yield { type: "message_start" };
        yield { type: "text_delta", text: "Partial response" };
        ctrl.abort();
      };

      const yields: AgentYield[] = [];
      const gen = openSession(
        baseParams(provider, {
          abortSignal: ctrl.signal,
          deps: { callLLM },
        }),
      );

      let result: import("@zhixing-ai/core/types").AgentResult | undefined;
      while (true) {
        const { value, done } = await gen.next();
        if (done) {
          result = value;
          break;
        }
        yields.push(value);
      }

      expect(result?.reason).toBe("aborted");

      expect(filterYields(yields, "text_delta")).toEqual([
        { type: "text_delta", text: "Partial response", reply: 0, offset: 0 },
      ]);
      expect(filterYields(yields, "assistant_message")).toEqual([]);
    });

    it("消费者 generator.return() 中途打断 → finally 兜底补发 aborted (origin='session-runtime-consumer-closed')", async () => {
      // 场景:消费者用 for-await-of 循环中 break,或显式 gen.return() 提前退出。
      // 主路径未走到 finalizeRun → finally 兜底补发,防止订阅方 spinner 永不结束。
      // abortReason.origin="session-runtime-consumer-closed" 让订阅方区分"用户按键中断"vs"消费者主动 cancel"。
      const provider = new MockLLMProvider([{ text: "long response that consumer interrupts" }]);

      const eventBus = new EventBus<AgentEventMap>();
      const events: { name: string; data: unknown }[] = [];
      eventBus.on("agent:run_start", (data) => {
        events.push({ name: "run_start", data });
      });
      eventBus.on("interrupt:fired", (data) => {
        events.push({ name: "fired", data });
      });
      eventBus.on("agent:run_end", (data) => {
        events.push({ name: "run_end", data });
      });

      const gen = openSession(baseParams(provider, { eventBus }));

      // 消费 1 个 yield 让 generator 进入 yield 暂停态
      await gen.next();
      // gen.return() 注入 abrupt return,触发 finally
      const { done } = await gen.return(undefined as never);

      expect(done).toBe(true);

      // finally 补发了 fired 和 run_end
      const firedEvent = events.find((e) => e.name === "fired");
      const runEndEvent = events.find((e) => e.name === "run_end");
      expect(firedEvent).toBeDefined();
      expect(runEndEvent).toBeDefined();

      // fired 的 reason 标记 origin="session-runtime-consumer-closed"(区分用户中断)
      const firedData = firedEvent?.data as AgentEventMap["interrupt:fired"];
      expect(firedData.reason).toEqual({ kind: "external", origin: "session-runtime-consumer-closed" });

      // run_end 的 reason 是 "aborted"(消费者 cancel 也属于 abort 体系)
      const runEndData = runEndEvent?.data as AgentEventMap["agent:run_end"];
      expect(runEndData.reason).toBe("aborted");

      // 顺序:fired 必然在 run_end 之前
      const firedIdx = events.findIndex((e) => e.name === "fired");
      const runEndIdx = events.findIndex((e) => e.name === "run_end");
      expect(firedIdx).toBeLessThan(runEndIdx);
    });
  });

  // ──────────────────────────────────────
  // 父子 abort 传播
  // ──────────────────────────────────────

  describe("父子 abort 传播", () => {
    it("parentSignal 已 aborted → 立即退出 with abortReason.kind='parent-abort' + parentReason 链", async () => {
      // 子 agent 启动时父已 aborted: controller 同步进入 aborted with parent-abort,
      // 顶部 abort guard 不消耗任何 LLM call
      const provider = mockTextProvider("never reached");
      const parent = new AbortController();
      parent.abort({ kind: "user-cancel", source: "esc", pressedAt: 100 });

      const { result } = await exerciseSession(baseParams(provider, { parentSignal: parent.signal }));

      expect(result.reason).toBe("aborted");
      if (result.reason === "aborted") {
        expect(result.abortReason?.kind).toBe("parent-abort");
        if (result.abortReason?.kind === "parent-abort") {
          // parent reason 链路: 子能看到父的 user-cancel 原因
          expect(result.abortReason.parentReason?.kind).toBe("user-cancel");
        }
      }
      expect(provider.callCount).toBe(0);
    });

    it("parentSignal 中途触发 → 子 agent 终止 with parent-abort, 父 reason 透传", async () => {
      // 第一轮工具调用中触发 parent abort, 验证 abort 在 stream 间隙被检测到
      const parent = new AbortController();
      const provider = new MockLLMProvider([
        { toolCalls: [{ id: "tc1", name: "t", input: {} }] },
        { text: "should never reach" },
      ]);
      const tool = makeTool("t", async () => {
        // 工具内部触发 parent abort 模拟"父 agent 决定取消所有子"
        parent.abort({ kind: "user-cancel", source: "ctrl-c", pressedAt: 200 });
        return { content: "tool done" };
      });

      const { result } = await exerciseSession(
        baseParams(provider, { tools: [tool], parentSignal: parent.signal }),
      );

      expect(result.reason).toBe("aborted");
      if (result.reason === "aborted") {
        expect(result.abortReason?.kind).toBe("parent-abort");
        if (result.abortReason?.kind === "parent-abort") {
          expect(result.abortReason.parentReason?.kind).toBe("user-cancel");
        }
      }
    });

    it("parentSignal + abortSignal 同时传, parentSignal 先触发 → kind='parent-abort' (first-wins)", async () => {
      // 两类来源同时存在时, abort 来源 reason 由 first-wins 决定 (abortWithReason 幂等)
      const provider = mockTextProvider("never reached");
      const parent = new AbortController();
      const ext = new AbortController();
      parent.abort({ kind: "user-cancel", source: "esc", pressedAt: 50 });

      const { result } = await exerciseSession(
        baseParams(provider, { parentSignal: parent.signal, abortSignal: ext.signal }),
      );

      expect(result.reason).toBe("aborted");
      if (result.reason === "aborted") {
        // parent 已 aborted → controller 创建时同步进入 parent-abort, ext 后续 abort 不覆盖
        expect(result.abortReason?.kind).toBe("parent-abort");
      }
    });

    it("parentSignal + abortSignal 同时传, abortSignal 先触发 → kind='external' (first-wins)", async () => {
      // 反向 first-wins: ext 先 abort → external reason 胜出, 之后 parent abort 不覆盖
      const provider = mockTextProvider("never reached");
      const parent = new AbortController();
      const ext = new AbortController();
      ext.abort();

      const { result } = await exerciseSession(
        baseParams(provider, { parentSignal: parent.signal, abortSignal: ext.signal }),
      );

      expect(result.reason).toBe("aborted");
      if (result.reason === "aborted") {
        expect(result.abortReason?.kind).toBe("external");
      }
    });

    it("loop 内部 abort 不波及父 signal(对称契约:abort 仅父→子,反向不向上)", async () => {
      // 子内部 abort(abortSignal 工具内触发)→ loop aborted with kind="external",
      // 父 controller 的 signal 不应被反向波及。这是 forkController 设计契约 ——
      // child.abort 不向上冒泡 —— 在 引擎 集成层面的锁。
      // 没有这条断言,未来若有人误把"子 abort 反向触发父"的捷径加进来,
      // 父 turn 会被无辜杀掉,产品级承诺崩塌
      const parent = new AbortController();
      const ext = new AbortController();
      const provider = new MockLLMProvider([
        { toolCalls: [{ id: "tc1", name: "t", input: {} }] },
        { text: "should never reach" },
      ]);
      const tool = makeTool("t", async () => {
        ext.abort();
        return { content: "tool done" };
      });

      const { result } = await exerciseSession(
        baseParams(provider, {
          tools: [tool],
          parentSignal: parent.signal,
          abortSignal: ext.signal,
        }),
      );

      expect(result.reason).toBe("aborted");
      if (result.reason === "aborted") {
        expect(result.abortReason?.kind).toBe("external");
      }
      // 关键不变量:子 abort 不反向波及父 —— 父 signal 仍 pristine
      expect(parent.signal.aborted).toBe(false);
    });
  });

  // ──────────────────────────────────────
  // tokenEstimator per-LLM-call 校准
  // ──────────────────────────────────────
  //
  // 校准 baseline 从 caller 侧（state.messages + 最终 cumulative usage）下沉到
  // 引擎 per-call（完整发送视图 ↔ 单次全量输入真值），让系数与 LLM 实际
  // 处理的 size 对账。

  describe("tokenEstimator per-LLM-call 校准", () => {
    function makeMockEstimator() {
      const calls: { estimated: number; actual: number }[] = [];
      const messagesEstimateCalls: number[] = [];
      return {
        estimator: {
          estimateMessage: () => 0,
          estimateMessages: (msgs: readonly import("../../../../core/src/types/messages.js").Message[]) => {
            messagesEstimateCalls.push(msgs.length);
            return msgs.length * 10;
          },
          estimateText: () => 0,
          // calibrate 全量对账契约：estimated 必须含 system + providerMessages + tools，
          // 与 API 全量输入真值维度对齐（引擎.ts 校准点强制此契约）
          estimateTools: () => 0,
          calibrate: (estimated: number, actual: number) => {
            calls.push({ estimated, actual });
          },
          calibrationFactor: 1.0,
        },
        calls,
        messagesEstimateCalls,
      };
    }

    it.each(["openai-responses", "google-interactions"] as const)(
      "calibrates %s against the full window even when the wire only needs a suffix",
      async protocol => {
        const mock = new MockLLMProvider([
          { toolCalls: [{ id: "tc", name: "t", input: {} }] },
          { text: "done" },
        ]);
        const provider: LLMProvider = {
          id: "fixture", protocol, models: mock.models, sourceConnectionId: "fixture",
          sourceOriginKey: computeSourceOriginKey("https://local.invalid/v1", protocol), appendOnlyTurnContext: true,
          async *chat(request) {
            for await (const frame of mock.chat(request)) {
              yield frame.type === "message_end" ? { ...frame, responseId: "r-" + mock.callCount } : frame;
            }
          },
        };
        const { estimator, calls } = makeMockEstimator();
        const { result } = await exerciseSession(baseParams(provider, {
          tokenEstimator: estimator, tools: [makeTool("t")], getMessagePrefix: () => [userMessage("trusted")],
        }));
        expect(result.reason).toBe("completed");
        expect(mock.calls[1]?.previousResponseId).toBe("r-1");
        expect(mock.calls[1]?.messages).toHaveLength(1);
        expect(calls.map(entry => entry.estimated)).toEqual([20, 40]);
      },
    );

    it("注册 estimator → 每次成功 LLM call 都调一次 calibrate", async () => {
      const provider = new MockLLMProvider([
        { toolCalls: [{ id: "tc1", name: "t", input: {} }], usage: { inputTokens: 200, outputTokens: 30 } },
        { text: "done", usage: { inputTokens: 220, outputTokens: 25 } },
      ]);
      const { estimator, calls } = makeMockEstimator();

      await exerciseSession(baseParams(provider, { tools: [makeTool("t")], tokenEstimator: estimator }));

      expect(calls).toHaveLength(2);
      expect(calls[0]!.actual).toBe(200);
      expect(calls[1]!.actual).toBe(220);
      // 第二次 call 之前 messages 多了 assistant + tool_result 两条 → estimated 单调增
      expect(calls[1]!.estimated).toBeGreaterThan(calls[0]!.estimated);
    });

    it("cache 场景用 totalInputTokens 作为 calibration actual 与 anchor 基线", async () => {
      const provider = new MockLLMProvider([
        {
          toolCalls: [{ id: "tc1", name: "t", input: {} }],
          usage: {
            inputTokens: 100,
            totalInputTokens: 1_000,
            outputTokens: 30,
            cacheReadTokens: 900,
          },
        },
        { text: "done", usage: { inputTokens: 220, outputTokens: 25 } },
      ]);
      const { estimator, calls } = makeMockEstimator();
      const eventBus = new EventBus<AgentEventMap>();
      const snapshots: AgentEventMap["context:tokens_snapshot"][] = [];
      eventBus.on("context:tokens_snapshot", (payload) => {
        snapshots.push(payload);
      });

      await exerciseSession(
        baseParams(provider, {
          tools: [makeTool("t")],
          tokenEstimator: estimator,
          eventBus,
        }),
      );

      expect(calls[0]!.actual).toBe(1_000);
      expect(snapshots[0]!.totalTokens).toBe(1_020);
    });

    it("发送前缀进入 provider request 与 calibration estimated，但不回写 state", async () => {
      const provider = mockTextProvider("done");
      const { estimator, calls, messagesEstimateCalls } = makeMockEstimator();
      const prefix = [userMessage("prefix")];

      await exerciseSession(
        baseParams(provider, {
          getMessagePrefix: () => prefix,
          tokenEstimator: estimator,
        }),
      );

      expect(provider.calls[0]!.messages).toEqual([...prefix, userMessage("Hello")]);
      expect(messagesEstimateCalls).toEqual([2]);
      expect(calls).toEqual([{ estimated: 20, actual: 100 }]);
    });

    it("不注册 estimator → 引擎 不抛错也不 calibrate", async () => {
      const provider = mockTextProvider("hello");
      const { yields, result } = await exerciseSession(baseParams(provider));
      expect(result.reason).toBe("completed");
      expect(filterYields(yields, "assistant_message")).toHaveLength(1);
    });

    it("全量输入为 0 → 跳过 calibrate（防御 abort/未送达样本）", async () => {
      const provider = new MockLLMProvider([{ text: "ok", usage: { inputTokens: 0, outputTokens: 10 } }]);
      const { estimator, calls } = makeMockEstimator();

      await exerciseSession(baseParams(provider, { tokenEstimator: estimator }));

      expect(calls).toHaveLength(0);
    });

    it("error 路径不 calibrate（provider error event）", async () => {
      const provider = new MockLLMProvider([{ error: new Error("provider boom") }]);
      const { estimator, calls } = makeMockEstimator();

      const { result } = await exerciseSession(baseParams(provider, { tokenEstimator: estimator }));
      expect(result.reason).toBe("error");
      expect(calls).toHaveLength(0);
    });
  });

  describe("排他初始控制工具", () => {
    function controlTool(
      invoked: { count: number },
      result: { content: string; isError?: boolean } = { content: "proposed" },
    ): ToolDefinition {
      return {
        ...makeTool("control", async () => {
          invoked.count += 1;
          return result;
        }),
        isReadOnly: false,
        effectClass: "stateful_local",
        isParallelSafe: false,
        exclusiveInitialControl: {
          validateInput: (input) => (input.bad === true ? "bad input" : undefined),
        },
      };
    }
    const enabled = new Set(["control"]);

    it("选中的排他调用成功后本运行以 completed 结束，不再调模型", async () => {
      const invoked = { count: 0 };
      const read = vi.fn(async () => ({ content: "read" }));
      const provider = new MockLLMProvider([
        {
          text: "先说明一下",
          toolCalls: [
            { id: "c1", name: "control", input: {} },
            { id: "r1", name: "read", input: {} },
          ],
        },
        { text: "不应被调用" },
      ]);
      const { result } = await exerciseSession(
        baseParams(provider, {
          tools: [controlTool(invoked), makeTool("read", read)],
          enabledExclusiveControls: enabled,
        }),
      );
      expect(result.reason).toBe("completed");
      expect(provider.callCount).toBe(1);
      expect(invoked.count).toBe(1);
      expect(read).not.toHaveBeenCalled();
      expect(
        result.reason === "completed" && result.message.content.some((block) => block.type === "tool_use"),
      ).toBe(true);
    });

    it("选中的排他调用失败后本运行以 error 终止，同批与后续都不再执行工具", async () => {
      const invoked = { count: 0 };
      const read = vi.fn(async () => ({ content: "read" }));
      const provider = new MockLLMProvider([
        {
          toolCalls: [
            { id: "c1", name: "control", input: {} },
            { id: "r1", name: "read", input: {} },
          ],
        },
        { toolCalls: [{ id: "r2", name: "read", input: {} }] },
      ]);
      const { result } = await exerciseSession(
        baseParams(provider, {
          tools: [controlTool(invoked, { content: "broken", isError: true }), makeTool("read", read)],
          enabledExclusiveControls: enabled,
        }),
      );
      expect(result.reason).toBe("error");
      expect(provider.callCount).toBe(1);
      expect(read).not.toHaveBeenCalled();
    });

    it("本运行已启动过工具后再提出：整批不启动，按普通任务继续", async () => {
      const invoked = { count: 0 };
      const provider = new MockLLMProvider([
        { toolCalls: [{ id: "r1", name: "read", input: {} }] },
        { toolCalls: [{ id: "c1", name: "control", input: {} }] },
        { text: "继续直接完成" },
      ]);
      const { result } = await exerciseSession(
        baseParams(provider, {
          tools: [controlTool(invoked), makeTool("read")],
          enabledExclusiveControls: enabled,
        }),
      );
      expect(result.reason).toBe("completed");
      expect(invoked.count).toBe(0);
      expect(provider.callCount).toBe(3);
    });

    it("入参不合法时整批不启动，下一轮重提成功；未启用时排他调用不启动、运行继续", async () => {
      const invoked = { count: 0 };
      const provider = new MockLLMProvider([
        { toolCalls: [{ id: "c1", name: "control", input: { bad: true } }] },
        { toolCalls: [{ id: "c2", name: "control", input: {} }] },
      ]);
      const retried = await exerciseSession(
        baseParams(provider, {
          tools: [controlTool(invoked)],
          enabledExclusiveControls: enabled,
        }),
      );
      expect(retried.result.reason).toBe("completed");
      expect(provider.callCount).toBe(2);
      expect(invoked.count).toBe(1);

      const disabled = { count: 0 };
      const plain = new MockLLMProvider([
        { toolCalls: [{ id: "c1", name: "control", input: {} }] },
        { text: "直接回答" },
      ]);
      const ran = await exerciseSession(baseParams(plain, { tools: [controlTool(disabled)] }));
      expect(ran.result.reason).toBe("completed");
      expect(disabled.count).toBe(0);
      expect(plain.callCount).toBe(2);
    });

    it("排他调用执行中断且没有可验证的写入回执，未决优先于取消", async () => {
      const controller = new AbortController();
      const provider = new MockLLMProvider([{ toolCalls: [{ id: "c1", name: "control", input: {} }] }]);
      const tool: ToolDefinition = {
        ...controlTool({ count: 0 }),
        call: async () => {
          controller.abort();
          throw new DOMException("aborted", "AbortError");
        },
      };
      const { result } = await exerciseSession(
        baseParams(provider, {
          tools: [tool],
          report: (out) => expect(out.engineTerminal?.uncertain).toBe(true),
          enabledExclusiveControls: enabled,
          abortSignal: controller.signal,
        }),
      );
      expect(result.reason).toBe("error");
      if (result.reason === "error") expect(result.error.type).toBe("tool_error");
      expect(provider.callCount).toBe(1);
    });
  });
});
