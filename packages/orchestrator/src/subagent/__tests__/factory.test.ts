import { bindHostExecution } from "../../../../cli/src/runtime/engine-adapters.js";
/**
 * runChildAgent 集成测试 —— 装配 / 运行 / 折叠 / 永不抛 全流程
 *
 * 覆盖矩阵:
 *   - happy:reason=completed → status=completed,finalAssistantText 取最后 assistant
 *   - failed (LLM error):reason=error → status=failed + error.type 透传真实 AgentErrorType
 *     (如 provider_error / context_overflow / rate_limit) + message 携带 AgentError.message
 *   - failed (max_turns):reason=max_turns → status=failed + error.type=max_turns_exceeded + partial 抓
 *   - aborted (parent abort):parentSignal aborted → status=aborted + abortReason.kind=parent-abort
 *   - 子 lineage 派生:childBus.lineage 严格以 parentLineage 为前缀(EventBus 不变量)
 *   - 子工具过滤:sub-agent profile.enabledTools 包含的工具名才进 childTools
 *   - cleanup discipline:happy 与 error 路径 finally 都触发 bus.removeAllListeners + broker.cancelAll
 *   - 永不抛:即使 SecurityPipeline / parentBus 等关键依赖 throw,函数仍返回 failed 而非抛出
 *
 * mock 策略:沿用 loop-runner 测试的真实 SecurityPipeline + ConfirmationBroker + MockLLMProvider,
 * factory 层关注的是装配 / 折叠契约,业务行为已被 loop-runner 测试覆盖
 */

import { describe, expect, it, vi, type MockInstance } from "vitest";
import { ConfirmationBroker } from "@zhixing-ai/core/confirmation";
import { createEventBus } from "@zhixing-ai/core/events";
import {
  chatInputUpperBound,
  collectModelCompletion,
  extractFirstText,
  type AgentEventMap,
  type LLMRole,
  type LLMRoles,
  type ToolDefinition,
} from "@zhixing-ai/core/types";
import { MockLLMProvider } from "@zhixing-ai/core/test-support/mock-provider";
import { SecurityPipeline } from "@zhixing-ai/core/security";
import type {
  AssignmentGlobalQueryPort,
  AssignmentMutationPort,
  ChildResourceLease,
  ResourceLease,
  ResourceReservationPort,
} from "@zhixing-ai/core/contracts";
import type {
  DeviceCapacityArbiterPort,
  DeviceCapacityBudget,
} from "@zhixing-ai/core/resources";
// 与宿主使用同一份运行上下文，避免源码和包入口各持一份 AsyncLocalStorage。
import { runChildAgent, type RunChildAgentOptions } from "@zhixing-ai/orchestrator/subagent";
import { meteredProviderCall, runContextStorage, type RunContext } from "@zhixing-ai/orchestrator/runtime";
import { KERNEL_LOG_SOURCE } from "../../runtime/logging.js";
import { DEFAULT_LOG_POLICY, LogRecorder, type LogCapture, type LogStatus } from "@zhixing-ai/core/logging";

// ConfirmationBroker.prototype.cancelAll 的 spy 验证仍依赖该类作为
// 子 broker 实例化目标(factory 内部 new ConfirmationBroker())

// ─── 测试辅助 ───

function makeReadOnlyTool(name: string): ToolDefinition {
  return {
    name,
    description: `${name} test tool`,
    inputSchema: { type: "object" } as never,
    needsPermission: false,
    call: async () => ({ content: `${name}-ok`, isError: false }),
  };
}

function makeRoles(provider: MockLLMProvider): LLMRoles {
  const role: LLMRole = {
    provider,
    model: "mock-model",
    chat: (req) => provider.chat({ ...req, model: role.model }),
  };
  return { main: role, light: role, power: role };
}

function makeBaseOpts(
  provider: MockLLMProvider,
  overrides: Partial<RunChildAgentOptions> = {},
): RunChildAgentOptions {
  const parentBus = createEventBus<AgentEventMap>({ lineage: "main" });
  return {
    execution: bindHostExecution(),
    securityApproval: {
      contextId: { kind: "main" },
      persistentApprovals: false,
      recordApproval: async () => ({ kind: "recorded" }),
    },
    provider,
    model: "mock-model",
    llmRoles: makeRoles(provider),
    securityPipeline: new SecurityPipeline({
      trustContext: { kind: "workspace", dir: process.cwd() },
      sessionType: "ci",
    }),
    workspace: process.cwd(),
    workspaceSource: "cwd-fallback",
    parentBus,
    parentLineage: "main",
    parentBroker: new ConfirmationBroker({ id: "parent-broker-test" }),
    parentTools: [makeReadOnlyTool("read")],
    parentSignal: new AbortController().signal,
    task: "test task description",
    taskDescription: "test task",
    // 默认大阈值,避免常规测试场景误触发 context_overflow;专项测试 override
    riskMaxTokens: 10_000_000,
    ...overrides,
  };
}

// ─── happy ───

describe("runChildAgent · happy path", () => {
  it("纯文本回复 → status=completed,finalAssistantText 含最后 assistant 文本", async () => {
    const provider = new MockLLMProvider([{ text: "task done summary" }]);
    const result = await runChildAgent(makeBaseOpts(provider));

    expect(result.status).toBe("completed");
    expect(result.finalAssistantText).toBe("task done summary");
    expect(result.toolUses).toBe(0);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(result.error).toBeUndefined();
    expect(result.abortReason).toBeUndefined();
    expect(result.partial).toBeUndefined(); // completed 不抓 partial
    expect(result.subAgentId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("usage 来自 loop 累计,toolUses 来自 tool_end 计数", async () => {
    const provider = new MockLLMProvider([
      { toolCalls: [{ id: "t1", name: "read", input: {} }] },
      { text: "done" },
    ]);
    const result = await runChildAgent(makeBaseOpts(provider));

    expect(result.status).toBe("completed");
    expect(result.toolUses).toBe(1);
    expect(result.usage.inputTokens).toBeGreaterThan(0);
  });
});

describe("runChildAgent · assignment child resource boundary", () => {
  it("acquires one stable child lease, meters the provider on it, and releases after inherited work closes", async () => {
    const provider = new MockLLMProvider([
      { toolCalls: [{ id: "probe-call", name: "read", input: {} }] },
      { text: "ok", usage: { inputTokens: 7, cacheReadTokens: 2, outputTokens: 3 } },
      { text: "done" },
    ]);
    const parentLease = { reservationId: "parent-reservation" } as ResourceLease;
    const childLease = {
      reservationId: "child-reservation",
      parentId: "parent-reservation",
      workload: { kind: "orchestration-node", id: "child", attempt: 1 },
    } as ChildResourceLease;
    const acquireChild = vi.fn().mockResolvedValue(childLease);
    const reserveUsage = vi.fn<ResourceReservationPort["reserveUsage"]>().mockResolvedValue(undefined);
    const consume = vi.fn<ResourceReservationPort["consume"]>().mockResolvedValue(undefined);
    const settle = vi.fn().mockResolvedValue(undefined);
    const release = vi.fn().mockResolvedValue(undefined);
    const reservationPort = {
      acquireChild,
      reserveUsage,
      consume,
      settle,
      release,
    } as unknown as ResourceReservationPort;
    const assignmentMutations = {
      assignmentId: "assignment-1",
      execution: "conversation",
    } as AssignmentMutationPort;
    const globalQuery = {} as AssignmentGlobalQueryPort;
    const capacityRelease = vi.fn();
    const capacityComplete = vi.fn();
    const capacityAcquire = vi.fn().mockResolvedValue({
      kind: "granted",
      permit: {
        granted: {
          occupancy: { memoryReservationBytes: 1, temporaryBytes: 0, slots: 1 },
          quantum: { readBytes: 1, writeBytes: 1, ioOperations: 1 },
        },
        tryBegin: () => ({ claim: vi.fn(), complete: capacityComplete }),
        release: capacityRelease,
      },
    });
    const capacityBudget: DeviceCapacityBudget = {
      occupancy: { memoryReservationBytes: 1, temporaryBytes: 0, slots: 1 },
      quantum: { readBytes: 1, writeBytes: 1, ioOperations: 1 },
    };
    let childContext: RunContext | undefined;
    const auxRequest = { model: "aux", messages: [] };
    const probe = makeReadOnlyTool("read");
    probe.call = async (_input, context) => {
      childContext = runContextStorage.getStore();
      const metering = childContext?.modelCallMetering;
      if (!metering) throw new Error("child metering missing");
      const send = meteredProviderCall({
        ...metering,
        defaultMaxOutputTokens: 7,
        call: request => provider.chat(request),
      });
      const answer = await collectModelCompletion(
        abortSignal => send({ ...auxRequest, abortSignal }), context.abortSignal,
      );
      return { content: answer.text, isError: false };
    };
    const parentBus = createEventBus<AgentEventMap>({ lineage: "main" });

    const result = await runContextStorage.run(
      {
        bus: parentBus,
        lineage: "main",
        conversationId: "conversation-1",
        assignmentMutations,
        globalQuery,
        assignmentIssuedAt: "2026-08-04T00:00:00.000Z",
        resourceReservation: {
          port: reservationPort,
          parentLease,
          contextFor: (requestId) => ({ requestId }) as never,
        },
        orchestrationCapacity: {
          arbiter: {
            acquire: capacityAcquire,
            snapshot: vi.fn(),
          } as unknown as DeviceCapacityArbiterPort,
          atomic: capacityBudget,
          preferred: capacityBudget,
          maxWaitMs: 1_000,
        },
      },
      () =>
        runChildAgent(
          makeBaseOpts(provider, {
            parentBus,
            parentTools: [probe],
            childOperationId: "tool-call-1",
          }),
        ),
    );

    expect(result.status).toBe("completed");
    expect(result.subAgentId).toMatch(/^sub-[0-9a-f]{24}$/);
    expect(acquireChild).toHaveBeenCalledTimes(1);
    expect(acquireChild.mock.calls[0]?.[0]).toBe(parentLease);
    expect(acquireChild.mock.calls[0]?.[1]).toMatchObject({
      kind: "orchestration-node",
      id: result.subAgentId,
      attempt: 1,
    });
    expect(provider.calls).toHaveLength(3);
    expect(provider.calls[1]).toMatchObject({ ...auxRequest, maxTokens: 7 });
    expect(provider.calls[2]?.messages.flatMap(message => message.content)).toContainEqual(
      expect.objectContaining({ type: "tool_result", toolUseId: "probe-call", content: "ok" }),
    );
    expect(reserveUsage).toHaveBeenCalledTimes(3);
    expect(consume).toHaveBeenCalledTimes(3);
    const holds = reserveUsage.mock.calls.map(([, usage]) => usage);
    expect(new Set(holds.map(hold => hold.usageId)).size).toBe(3);
    expect(holds[1]?.usageId).toContain(":aux:");
    expect(holds[1]?.tokens).toBe(chatInputUpperBound(auxRequest)! + 7);
    for (const [index, tokens] of [150, 10, 150].entries()) {
      const [lease, hold] = reserveUsage.mock.calls[index]!;
      expect(lease).toBe(childLease);
      expect(hold.calls).toBe(1);
      expect(consume).toHaveBeenCalledWith(
        childLease, expect.objectContaining({ usageId: hold.usageId, calls: 1, tokens }), expect.anything(),
      );
    }
    expect(result.usage).toMatchObject({
      inputTokens: 205, totalInputTokens: 207, cacheReadTokens: 2, outputTokens: 103,
    });
    expect(consume.mock.invocationCallOrder[2]).toBeLessThan(settle.mock.invocationCallOrder[0]!);
    expect(settle).toHaveBeenCalledBefore(release);
    expect(settle).toHaveBeenCalledWith(childLease, expect.anything());
    expect(release).toHaveBeenCalledWith(childLease, expect.anything());
    expect(childContext?.assignmentMutations).toBe(assignmentMutations);
    expect(childContext?.globalQuery).toBe(globalQuery);
    expect(childContext?.assignmentIssuedAt).toBe("2026-08-04T00:00:00.000Z");
    expect(childContext?.resourceReservation?.parentLease).toBe(childLease);
    expect(capacityAcquire).toHaveBeenCalledTimes(1);
    expect(capacityAcquire.mock.calls[0]?.[0]).toMatchObject({
      serviceClass: "workload-orchestration",
    });
    expect(capacityComplete).toHaveBeenCalledTimes(1);
    expect(capacityRelease).toHaveBeenCalledTimes(1);
  });

  it("runs the same child terminal path after a provider failure leaves reserved usage open", async () => {
    const provider = new MockLLMProvider([
      { error: new Error("provider disconnected") },
    ]);
    const parentLease = { reservationId: "parent-failed" } as ResourceLease;
    const childLease = {
      reservationId: "child-failed",
      parentId: parentLease.reservationId,
      workload: { kind: "orchestration-node", id: "child", attempt: 1 },
    } as ChildResourceLease;
    const settle = vi.fn().mockResolvedValue(undefined);
    const release = vi.fn().mockResolvedValue(undefined);
    const port = {
      acquireChild: vi.fn().mockResolvedValue(childLease),
      reserveUsage: vi.fn().mockResolvedValue(undefined),
      consume: vi.fn().mockResolvedValue(undefined),
      settle,
      release,
    } as unknown as ResourceReservationPort;
    const parentBus = createEventBus<AgentEventMap>({ lineage: "main" });

    const result = await runContextStorage.run(
      {
        bus: parentBus,
        lineage: "main",
        resourceReservation: {
          port,
          parentLease,
          contextFor: (requestId) => ({ requestId }) as never,
        },
      },
      () => runChildAgent(makeBaseOpts(provider, {
        parentBus,
        childOperationId: "failed-provider-call",
      })),
    );

    expect(result.status).toBe("failed");
    expect(port.reserveUsage).toHaveBeenCalledWith(childLease, expect.anything(), expect.anything());
    expect(port.consume).not.toHaveBeenCalled();
    expect(settle).toHaveBeenCalledWith(childLease, expect.anything());
    expect(release).toHaveBeenCalledWith(childLease, expect.anything());
  });
});

// ─── failed ───

describe("runChildAgent · failed paths", () => {
  it("provider chat error → status=failed + error.type 透传真实 AgentErrorType (provider_error) + message 透传真实文本", async () => {
    const provider = new MockLLMProvider([
      { error: new Error("upstream connection refused") },
    ]);
    const result = await runChildAgent(makeBaseOpts(provider));

    expect(result.status).toBe("failed");
    // llm-call.ts 把 LLM stream error 包成 AgentError(type="provider_error"),
    // loop-runner 透传 result.error,factory.deriveErrorMeta 优先使用 → 主 LLM
    // 拿到真实 type 而非历史的 "agent_error" 占位。
    expect(result.error?.type).toBe("provider_error");
    // message 透传 AgentError.message,含 LLM 原始错误文本(便于主 LLM 决策)
    expect(result.error?.message).toContain("upstream connection refused");
  });

  it("max_turns 触发 → status=failed + error.type=max_turns_exceeded + partial 抓", async () => {
    // 反复 tool_use 让 maxTurns 触发
    const responses = Array.from({ length: 8 }, (_, i) => ({
      text: i === 0 ? "thinking..." : undefined,
      toolCalls: [{ id: `t${i}`, name: "read", input: {} }],
    }));
    const provider = new MockLLMProvider(responses);
    const result = await runChildAgent(
      makeBaseOpts(provider, { budget: { maxTurns: 2 } }),
    );

    expect(result.status).toBe("failed");
    expect(result.error?.type).toBe("max_turns_exceeded");
    expect(result.partial).toContain("thinking");
  });

  it("max_tokens 触发 → status=failed + error.type=max_tokens_exceeded + partial 抓 + 主 LLM 看见 is_error", async () => {
    // 第一次 LLM 返回 partial 文本 + usage 250 > maxTokens=200 → 软上限触发
    // 第二次响应不应被消耗(graceful 在下次 call 前停)
    const provider = new MockLLMProvider([
      {
        text: "I started analyzing the codebase and found...",
        usage: { inputTokens: 150, outputTokens: 100 },
      },
      { text: "should not be consumed" },
    ]);

    const result = await runChildAgent(
      makeBaseOpts(provider, { budget: { maxTokens: 200 } }),
    );

    expect(result.status).toBe("failed");
    expect(result.error?.type).toBe("max_tokens_exceeded");
    expect(result.error?.message).toBe("sub-agent reached max tokens budget");
    // partial 抓:第一轮已生成的 assistant 文本应能被主 LLM 看到 —— 子中止时 partial 复用契约
    expect(result.partial).toContain("started analyzing");
    // graceful 验证:provider 只被调一次,不 mid-call kill
    expect(provider.callCount).toBe(1);
  });

  it("wall_clock 触发 → status=failed + error.type=wall_clock_timeout (与 max_tokens 同款 budget 折叠语义)", async () => {
    // 慢 chat:第一次 LLM 内 await 100ms,wallClockTimeoutMs=20ms 在 sleep 中触发
    // 验证 spec 软上限触发协议:wallClock 与 max_tokens 同走 failed 折叠 + 对应 error.type
    const slowProvider = Object.assign(new MockLLMProvider([]), {
      chat: async function* () {
        await new Promise<void>((r) => setTimeout(r, 100));
        yield { type: "message_start" as const };
        yield {
          type: "message_end" as const,
          stopReason: "end_turn" as const,
          usage: { inputTokens: 50, outputTokens: 30 },
        };
      },
    });

    const result = await runChildAgent(
      makeBaseOpts(slowProvider as unknown as MockLLMProvider, {
        budget: { wallClockTimeoutMs: 20 },
      }),
    );

    expect(result.status).toBe("failed");
    expect(result.error?.type).toBe("wall_clock_timeout");
    expect(result.error?.message).toBe("sub-agent wall-clock timeout");
  }, 5000);

  it("明显超限的子任务在派发前预检失败，不消耗 provider 调用", async () => {
    const provider = new MockLLMProvider([
      {
        text: "I attempted but the context is too large.",
        usage: { inputTokens: 500, outputTokens: 50 },
      },
      { text: "should not be consumed" },
    ]);

    const result = await runChildAgent(
      makeBaseOpts(provider, { riskMaxTokens: 200 }),
    );

    expect(result.status).toBe("failed");
    expect(result.error?.type).toBe("sub_agent_context_overflow");
    expect(result.error?.message).toContain("Split the task");
    expect(result.partial).toBeUndefined();
    expect(provider.callCount).toBe(0);
  });

  it("completed 但没有 assistant 文本 → failed(empty_output)，避免静默成功", async () => {
    const provider = new MockLLMProvider([{ text: "" }]);
    const result = await runChildAgent(makeBaseOpts(provider));

    expect(result.status).toBe("failed");
    expect(result.error?.type).toBe("empty_output");
    expect(result.error?.message).toContain("without an assistant answer");
  });
});

// ─── aborted ───

describe("runChildAgent · aborted path", () => {
  it("parentSignal pre-aborted → status=aborted + abortReason.kind=parent-abort", async () => {
    const provider = new MockLLMProvider([{ text: "should not reach" }]);
    const parentController = new AbortController();
    parentController.abort();

    const result = await runChildAgent(
      makeBaseOpts(provider, { parentSignal: parentController.signal }),
    );

    expect(result.status).toBe("aborted");
    expect(result.abortReason?.kind).toBe("parent-abort");
  });
});

// ─── lineage 派生 ───

describe("runChildAgent · lineage 派生", () => {
  it("childBus.lineage 严格以 parentLineage + '/sub-' 开头 (EventBus 不变量自动校验)", async () => {
    const provider = new MockLLMProvider([{ text: "ok" }]);
    const observedLineages: string[] = [];

    const parentBus = createEventBus<AgentEventMap>({ lineage: "main" });
    // 任何子 emit 都会冒泡到 parent → 通过 listener meta.lineage 观测子 lineage
    parentBus.onAny((_evt, _payload, meta) => {
      if (meta?.lineage && meta.lineage !== "main") {
        observedLineages.push(meta.lineage);
      }
    });

    await runChildAgent(makeBaseOpts(provider, { parentBus }));

    expect(observedLineages.length).toBeGreaterThan(0);
    for (const lineage of observedLineages) {
      expect(lineage.startsWith("main/sub-")).toBe(true);
    }
  });

  it("parentToolCallId 存在时发出可关联的子生命周期事件", async () => {
    const provider = new MockLLMProvider([{ text: "ok" }]);
    const parentBus = createEventBus<AgentEventMap>({ lineage: "main" });
    const events: Array<{ type: string; payload: unknown; lineage?: string }> = [];
    parentBus.on("tool:child_start", (payload, meta) => {
      events.push({ type: "start", payload, lineage: meta?.lineage });
    });
    parentBus.on("tool:child_end", (payload, meta) => {
      events.push({ type: "end", payload, lineage: meta?.lineage });
    });

    const result = await runChildAgent(
      makeBaseOpts(provider, { parentBus, parentToolCallId: "task-call-1" }),
    );

    expect(result.status).toBe("completed");
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      type: "start",
      lineage: expect.stringMatching(/^main\/sub-/),
      payload: {
        parentToolCallId: "task-call-1",
        childAgentId: result.subAgentId,
        label: "test task",
      },
    });
    expect(events[1]).toMatchObject({
      type: "end",
      lineage: expect.stringMatching(/^main\/sub-/),
      payload: {
        parentToolCallId: "task-call-1",
        childAgentId: result.subAgentId,
        status: "succeeded",
      },
    });
  });
});

// ─── 子工具过滤 ───

describe("runChildAgent · sub-agent profile.enabledTools 过滤", () => {
  it("不在 sub-agent profile.enabledTools 中的工具不进入子 system prompt", async () => {
    // 让子里调一次工具,验证子能调 enabled tool 但不能调未 enabled 的工具
    const provider = new MockLLMProvider([
      { toolCalls: [{ id: "t1", name: "read", input: {} }] },
      { text: "done" },
    ]);
    // sub-agent profile.enabledTools 含 read 不含 write
    const enabledTool = makeReadOnlyTool("read");
    const disabledTool = makeReadOnlyTool("write");

    const result = await runChildAgent(
      makeBaseOpts(provider, { parentTools: [enabledTool, disabledTool] }),
    );

    expect(result.status).toBe("completed");
    // 子收到的请求 tools 列表只包含 enabled tool —— provider.calls 记录每次 chat 的 tools
    const lastCall = provider.calls.at(-1);
    expect(lastCall?.tools?.map((t) => t.name)).toEqual(["read"]);
    expect(lastCall?.tools?.map((t) => t.name)).not.toContain("write");
  });
});

// ─── 背景消息注入 ───

describe("runChildAgent · backgroundMessages", () => {
  it("背景消息进入子 loop messages,任务走专用 user message,且不拼入 system prompt", async () => {
    const backgroundMessages = [
      {
        role: "user" as const,
        content: [{ type: "text" as const, text: "主窗口里的用户背景" }],
      },
      {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: "主窗口里的助手回复" }],
      },
    ];
    const provider = new MockLLMProvider([{ text: "ok" }]);

    const result = await runChildAgent(
      makeBaseOpts(provider, { backgroundMessages }),
    );

    expect(result.status).toBe("completed");
    expect(provider.calls).toHaveLength(1);
    const call = provider.calls[0]!;
    expect(call.messages.slice(0, 2)).toEqual(backgroundMessages);
    expect(JSON.parse(extractFirstText(call.messages[2]!))).toEqual({
      kind: "sub_agent_task",
      description: "test task",
      prompt: "test task description",
    });
    expect(call.systemPrompt).not.toContain("test task description");
    expect(call.systemPrompt).not.toContain("主窗口里的用户背景");
    expect(call.systemPrompt).not.toContain("主窗口里的助手回复");
  });

  it("不同背景消息不改变子 system prompt 字节内容", async () => {
    const firstProvider = new MockLLMProvider([{ text: "ok" }]);
    const secondProvider = new MockLLMProvider([{ text: "ok" }]);

    await runChildAgent(
      makeBaseOpts(firstProvider, {
        backgroundMessages: [
          {
            role: "user",
            content: [{ type: "text", text: "背景 A" }],
          },
        ],
      }),
    );
    await runChildAgent(
      makeBaseOpts(secondProvider, {
        backgroundMessages: [
          {
            role: "user",
            content: [{ type: "text", text: "背景 B" }],
          },
        ],
      }),
    );

    expect(firstProvider.calls[0]!.systemPrompt).toBe(
      secondProvider.calls[0]!.systemPrompt,
    );
    expect(extractFirstText(firstProvider.calls[0]!.messages[0]!)).toBe(
      "背景 A",
    );
    expect(extractFirstText(secondProvider.calls[0]!.messages[0]!)).toBe(
      "背景 B",
    );
  });

  it("任务文本变化不改变子 system prompt，只改变专用 task message", async () => {
    const firstProvider = new MockLLMProvider([{ text: "ok" }]);
    const secondProvider = new MockLLMProvider([{ text: "ok" }]);

    await runChildAgent(
      makeBaseOpts(firstProvider, {
        task: "first task body",
        taskDescription: "first",
      }),
    );
    await runChildAgent(
      makeBaseOpts(secondProvider, {
        task: "second task body",
        taskDescription: "second",
      }),
    );

    expect(firstProvider.calls[0]!.systemPrompt).toBe(
      secondProvider.calls[0]!.systemPrompt,
    );
    expect(JSON.parse(extractFirstText(firstProvider.calls[0]!.messages.at(-1)!))).toEqual({
      kind: "sub_agent_task",
      description: "first",
      prompt: "first task body",
    });
    expect(JSON.parse(extractFirstText(secondProvider.calls[0]!.messages.at(-1)!))).toEqual({
      kind: "sub_agent_task",
      description: "second",
      prompt: "second task body",
    });
  });
});

// ─── cleanup discipline ───

describe("runChildAgent · cleanup discipline", () => {
  it("happy path:childBroker 在 finally 调 cancelAll (即使无 pending)", async () => {
    const provider = new MockLLMProvider([{ text: "ok" }]);
    // spy ConfirmationBroker.prototype.cancelAll
    const cancelSpy = vi.spyOn(ConfirmationBroker.prototype, "cancelAll");
    try {
      await runChildAgent(makeBaseOpts(provider));
      // 至少调一次(child broker 的 cleanup);可能有 parent broker 也被 spy 但本测无影响
      expect(cancelSpy).toHaveBeenCalledWith("session-end");
    } finally {
      cancelSpy.mockRestore();
    }
  });

  it("error path:即使 LLM 抛错,bus listener 与 broker pending 仍被清理", async () => {
    const provider = new MockLLMProvider([{ error: new Error("boom") }]);
    const cancelSpy = vi.spyOn(ConfirmationBroker.prototype, "cancelAll");
    try {
      const result = await runChildAgent(makeBaseOpts(provider));
      expect(result.status).toBe("failed");
      expect(cancelSpy).toHaveBeenCalledWith("session-end");
    } finally {
      cancelSpy.mockRestore();
    }
  });
});

// ─── 永不抛契约 ───

describe("runChildAgent · 永不抛契约", () => {
  it("loop 启动阶段意外 throw (模拟 ALS 基础设施崩) → 顶层兜底转 failed,不抛出", async () => {
    const provider = new MockLLMProvider([{ text: "ok" }]);
    // spy ALS.run 让它直接 throw,模拟运行期"绝不该抛但抛了"的兜底场景
    const runSpy = vi
      .spyOn(runContextStorage, "run")
      .mockImplementation(() => {
        throw new Error("simulated loop infrastructure failure");
      });

    try {
      const result = await runChildAgent(makeBaseOpts(provider));

      // 关键不变量:函数返回 failed result,而非抛出 unhandled promise rejection
      expect(result.status).toBe("failed");
      expect(result.error).toBeDefined();
      expect(result.error?.message).toContain(
        "simulated loop infrastructure failure",
      );
    } finally {
      runSpy.mockRestore();
    }
  });

  it("loop 基础设施失败经真实记录器留下首因类别与源码位置，不含异常正文", async () => {
    const provider = new MockLLMProvider([{ text: "ok" }]);
    const captures: LogCapture[] = [];
    const status: LogStatus = { storeId: "fixture-store", layout: "zxlog/1", policy: { version: 1, effective: DEFAULT_LOG_POLICY }, bytes: 0, files: 0, retainedSegments: 0, pendingReclaims: 0, overdue: false, upper: 0 };
    const recorder = new LogRecorder({
      initialize: async () => status,
      append: async (batch) => { captures.push(...structuredClone(batch)); return status; },
      maintain: async () => status,
      close: async () => {},
    });
    const kernel = recorder.bind(KERNEL_LOG_SOURCE, { scope: "storage" });
    const failure = new Error("secret detail must stay out of logs");
    failure.stack = "Error: secret detail must stay out of logs\n    at admit (file:///E:/Dev/longxia/zhixing/packages/cli/dist/bundle/chunk-FIXTURE.js:77:9)";
    const parent = { bus: createEventBus<AgentEventMap>(), lineage: "main", logPorts: { kernel, provider: kernel, process: kernel } } as unknown as RunContext;
    const result = await runContextStorage.run(parent, async () => {
      // 只让子任务内层那一次 run 失败；外层运行上下文（含日志端口）保持
      const runSpy = vi.spyOn(runContextStorage, "run").mockImplementationOnce(() => { throw failure; });
      try { return await runChildAgent(makeBaseOpts(provider)); } finally { runSpy.mockRestore(); }
    });
    await recorder.close(3000);
    expect(result.status).toBe("failed");
    expect(result.error?.type).toBe("loop_error");
    expect(recorder.health().captureFailures).toBe(0);
    const record = captures.map((capture) => capture.record).find((item) => item.event === "error");
    expect(record?.data).toMatchObject({ errorType: "loop_error", failure: { category: "Error" }, sourceFrames: ["cli/bundle/chunk-FIXTURE.js:77:9"] });
    expect(JSON.stringify(captures)).not.toContain("secret detail");
  });

  it("durationMs 总是 >= 0,即使瞬时返回也不为负", async () => {
    const provider = new MockLLMProvider([{ text: "fast" }]);
    const result = await runChildAgent(makeBaseOpts(provider));
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });
});

// ─── audit 血缘元信息 ───
//
// 验证策略:
//   factory 内部 `new ConfirmationBroker({ parentBrokerId, sourceAgentId, ... })`
//   产出的 child broker 不直接暴露给调用方。通过 `vi.spyOn(ConfirmationBroker.prototype, 'cancelAll')`
//   拦截 cleanup 时点的 broker 实例(spy.mock.instances 含每次调用的 this),
//   再调 instance.snapshot() 验证 audit 字段透传与 resolver 选择正确。
//
// 该方式覆盖 spec audit 元信息透传契约的所有要点(parentBrokerId / sourceAgentId
// 一致 + confirmationPolicy → resolver 路由),且不需引入额外公共 API 字段(YAGNI)。

/**
 * 找到本次 cleanup 中的 child broker 实例。spyOn(cancelAll).mock.instances
 * 含父 + 子 broker(若父也调过 cancelAll)。父 id 已在 makeBaseOpts 固定,
 * 据此过滤出 child broker 实例。
 */
function findChildBroker(
  cancelSpy: MockInstance<ConfirmationBroker["cancelAll"]>,
  parentBrokerId: string,
): ConfirmationBroker | undefined {
  const instances: readonly unknown[] = cancelSpy.mock.instances;
  return instances.find(
    (b): b is ConfirmationBroker =>
      b instanceof ConfirmationBroker && b.id !== parentBrokerId,
  );
}

describe("runChildAgent · audit 血缘 (parentBrokerId / sourceAgentId)", () => {
  it("child broker.snapshot() 含 parentBrokerId === parentBroker.id, sourceAgentId === subAgentId", async () => {
    const provider = new MockLLMProvider([{ text: "ok" }]);
    const parentBroker = new ConfirmationBroker({ id: "audit-parent-001" });
    const cancelSpy = vi.spyOn(ConfirmationBroker.prototype, "cancelAll");

    try {
      const result = await runChildAgent(
        makeBaseOpts(provider, { parentBroker }),
      );

      expect(result.status).toBe("completed");
      const childBroker = findChildBroker(cancelSpy, parentBroker.id);
      expect(childBroker).toBeDefined();

      const snap = childBroker!.snapshot();
      expect(snap.id).toBe(childBroker!.id);
      expect(snap.parentBrokerId).toBe("audit-parent-001");
      expect(snap.sourceAgentId).toBe(result.subAgentId);
      // child broker.id 一定与父不同(自动 randomUUID 与父固定 id 不冲突)
      expect(childBroker!.id).not.toBe(parentBroker.id);
    } finally {
      cancelSpy.mockRestore();
    }
  });

  it("缺省 budget.confirmationPolicy → child broker resolver = fail-to-deny (默认安全姿态)", async () => {
    const provider = new MockLLMProvider([{ text: "ok" }]);
    const cancelSpy = vi.spyOn(ConfirmationBroker.prototype, "cancelAll");

    try {
      await runChildAgent(makeBaseOpts(provider));
      const childBroker = findChildBroker(cancelSpy, "parent-broker-test");
      expect(childBroker?.snapshot().nonInteractiveResolver).toBe(
        "fail-to-deny",
      );
    } finally {
      cancelSpy.mockRestore();
    }
  });

});

// ─── ALS 嵌套隔离 ───
//
// runChildAgent 内部包了一层 `runContextStorage.run({ bus: childBus, lineage })`,
// AsyncLocalStorage.run 的栈式语义保证内层退出后外层 store 恢复。这是 Node.js
// stdlib 自身契约,但产品级承诺仍需在 agent 边界显式锁住 —— 防止未来某次
// 重构误把 runChildAgent 的内层 run 改成 enterWith(永久替换 store)等错误用法,
// 让父 turn 后续工具调用拿到子 lineage,事件冒泡链路彻底错乱。

describe("runChildAgent · ALS 嵌套隔离", () => {
  it("外层主 store 在 runChildAgent 调用前后保持引用相同(内层 ALS 不污染外层)", async () => {
    const provider = new MockLLMProvider([{ text: "child done" }]);
    const parentBus = createEventBus<AgentEventMap>({ lineage: "main" });
    const mainContext: RunContext = { bus: parentBus, lineage: "main" };

    let beforeStore: RunContext | undefined;
    let afterStore: RunContext | undefined;

    await runContextStorage.run(mainContext, async () => {
      beforeStore = runContextStorage.getStore();
      // runChildAgent 内部 `runContextStorage.run({ bus: childBus, lineage: 'main/sub-...' })`
      // 临时替换 store,async callback 退出后栈自动恢复 mainContext
      await runChildAgent(makeBaseOpts(provider, { parentBus }));
      afterStore = runContextStorage.getStore();
    });

    // 外层 store 引用同一对象(嵌套 run 退出后栈恢复,非新建)
    expect(beforeStore).toBe(mainContext);
    expect(afterStore).toBe(mainContext);
    // lineage 仍是主路径,未被子的 main/sub-... 覆盖
    expect(beforeStore?.lineage).toBe("main");
    expect(afterStore?.lineage).toBe("main");
  });

  it("调 runChildAgent 多次,外层主 store 保持稳定(顺序调用栈对称)", async () => {
    const mainContext: RunContext = {
      bus: createEventBus<AgentEventMap>({ lineage: "main" }),
      lineage: "main",
    };

    const captured: Array<RunContext | undefined> = [];

    await runContextStorage.run(mainContext, async () => {
      for (let i = 0; i < 3; i++) {
        captured.push(runContextStorage.getStore());
        await runChildAgent(
          makeBaseOpts(new MockLLMProvider([{ text: `child ${i}` }]), {
            parentBus: mainContext.bus,
          }),
        );
        captured.push(runContextStorage.getStore());
      }
    });

    // 6 次取样全是同一外层 store 引用(任意一次失守即 ALS 嵌套机制崩坏)
    for (const store of captured) {
      expect(store).toBe(mainContext);
    }
  });
});
