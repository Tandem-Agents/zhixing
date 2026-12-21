/**
 * 引擎 ↔ SegmentManager 挂接集成测试。
 *
 * 验证：
 *   - 注入 segmentManager + 触发 trigger 决策 → state.messages 被替换为 newSegmentMessages
 *   - 注入 segmentManager + pass 决策 → state.messages 保持原 newMessages
 *   - 不注入 segmentManager → 引擎 完全不调段切换路径（向后兼容）
 *   - ephemeral 路径（conversationId 缺失）→ 照常评估与切段（窗口保护对一切运行体生效），仅跳过持久化副作用
 *   - segmentManager 失败（compress LLM 抛错）→ 引擎 不抛错，state 用原 newMessages 继续
 *
 * 测试策略：
 *   - 用 MockLLMProvider 模拟 tool-use turn（让 引擎 走到 turn 边界挂接点）
 *   - SegmentManager 用真实类（不 mock）+ 注入 fake callLLM / estimator / persistence
 *   - 通过 LoopState 终值（从 yields 推断）和 SegmentManager 调用计数验证集成
 */

import { describe, expect, it, vi } from "vitest";
import { EventBus } from "../../../../core/src/events/event-bus.js";
import type { AgentEventMap } from "../../../../core/src/types/agent-events.js";
import { assistantMessage, userMessage } from "../../../../core/src/types/messages.js";
import { assertToolPairingIntact } from "../../../../core/src/context/message-turns.js";
import type { Message } from "../../../../core/src/types/messages.js";
import type { ToolDefinition } from "../../../../core/src/types/tools.js";
import {
  createSegmentManager,
  type SegmentPersistence,
  type SegmentSummarizeRequest,
  type SegmentThresholds,
  type TaskListReader,
} from "../../../../core/src/context/segment/index.js";
import type { ITokenEstimator } from "../../../../core/src/context/types.js";
import { exerciseSession, gate } from "./engine-probe.js";
import { MockLLMProvider } from "@zhixing-ai/core/test-support/mock-provider";
import type { Probe } from "./engine-probe.js";

// ─── 测试 fixtures ───

function makeTool(name: string): ToolDefinition {
  return {
    name,
    description: `Test tool: ${name}`,
    inputSchema: { type: "object" as const },
    isReadOnly: true,
    effectClass: "pure_read",
    isParallelSafe: true,
    needsPermission: false,
    call: async () => ({ content: `${name} done` }),
  };
}

function fakeEstimator(perItem: number): ITokenEstimator {
  return {
    estimateMessage: () => perItem,
    estimateMessages: (msgs) => msgs.length * perItem,
    estimateText: (t) => t.length,
    estimateTools: (tools) => tools.length * perItem,
    calibrate: () => {},
    calibrationFactor: 1,
  };
}

function fakePersistence(): SegmentPersistence {
  return {
    appendSegment: vi.fn().mockResolvedValue(undefined),
  };
}

function fakeReader(hasInProgress = false): TaskListReader {
  return { hasInProgress: vi.fn(() => hasInProgress) };
}

const SUMMARY_OK = `<facts>F</facts><state>S</state><active>A</active>`;

/**
 * 运行输入 = 一个已接受配对 + 本次输入：起始上下文里有可移除的配对，runTurnBegin
 * 才有东西可压缩（只有本次输入时它钉住保留，没有可移除单元）。
 */
const WITH_WINDOW_PAIR: Message[] = [
  userMessage("earlier"),
  assistantMessage("earlier reply"),
  userMessage("hi"),
];
const SUMMARY_HEAD = '<system-meta kind="compact-summary">F';

/**
 * 模拟一次 "tool-use 然后 pure text" 的 LLM 交互：
 *   turn 1: LLM 返工具调用 → 工具结果 → ... 进入 turn 边界（这里是挂接点）
 *   turn 2: LLM 返纯文本 completed
 */
function makeToolThenTextProvider(toolName: string): MockLLMProvider {
  return new MockLLMProvider([
    {
      toolCalls: [{ id: "u1", name: toolName, input: { x: 1 } }],
    },
    { text: "done" },
  ]);
}

function baseParams(provider: MockLLMProvider, overrides?: Partial<Probe>): Probe {
  return {
    provider,
    model: "mock-model",
    messages: [userMessage("hi")],
    tools: [makeTool("t")],
    systemPrompt: "sys",
    ...overrides,
  };
}

// ─── 测试用例 ───

describe("真实引擎 × SegmentManager 集成", () => {
  // 阈值控制：optimal=10 / risk=20；fakeEstimator(20) 每 msg 20 token
  // turn 1 结束时 newMessages = [user, assistant_with_tool_use, user_with_tool_result]
  // tokens = 3 × 20 + sys 3 + tools 1×20 = 83 → trigger（远超 risk）
  const aggressiveCap: SegmentThresholds = {
    optimalMaxTokens: 10,
    riskMaxTokens: 20,
  };

  // 高阈值：tokens 远低于 optimal，永远 pass
  const lenientCap: SegmentThresholds = {
    optimalMaxTokens: 100_000,
    riskMaxTokens: 200_000,
  };

  it("注入 segmentManager + 触发 trigger → 段切换在 turn 边界执行", async () => {
    const callLLM = vi
      .fn<(req: SegmentSummarizeRequest) => Promise<string>>()
      .mockResolvedValue(SUMMARY_OK);
    const persistence = fakePersistence();

    const segmentManager = createSegmentManager({
      estimator: fakeEstimator(20),
      capability: aggressiveCap,
      callLLM,
      persistence,
      taskListReader: fakeReader(),
      retryBaseMs: 0,
      // run 内 state 消息少，保留 buffer 置零让被摘段非空（集成测试只关心切段链路）
      bufferTurns: 0,
      generateSegmentId: () => "seg-test",
    });

    const provider = makeToolThenTextProvider("t");
    await exerciseSession(
      baseParams(provider, {
        segmentManager,
        conversationId: "conv-1",
        messages: WITH_WINDOW_PAIR,
      }),
    );

    // 段切换共 3 次（aggressiveCap 下每次评估都 trigger）：
    //   1× runTurnBegin —— 首个 LLM 调用前一次性 ②（初始 [user "hi"] 估算即超阈）
    // 首发和工具回模前各评估一次。已完成的委托不能在引擎封存后再发模型请求。
    expect(callLLM).toHaveBeenCalledTimes(2);
    expect(persistence.appendSegment).toHaveBeenCalledTimes(2);
  });

  it("runTurnBegin：初始上下文超阈 → 首个 LLM 调用即用压缩后 messages（不先吃超窗口 turn）", async () => {
    // 本测试锁定 runTurnBegin 的核心契约：超阈的起始上下文在**第一次
    // streamLLMCall 之前**就被段切换压缩，而非先吃一个超窗口 turn 再 turn-end
    // 自愈。验证手段：provider.calls[0]（turn 1，即首个 LLM 请求）的首条消息
    // 已含 compose 段切换输出的 <previous-segment-summary>。
    const callLLM = vi
      .fn<(req: SegmentSummarizeRequest) => Promise<string>>()
      .mockResolvedValue(SUMMARY_OK);

    const segmentManager = createSegmentManager({
      estimator: fakeEstimator(20),
      capability: aggressiveCap,
      callLLM,
      persistence: fakePersistence(),
      taskListReader: fakeReader(),
      retryBaseMs: 0,
      // run 内 state 消息少，保留 buffer 置零让被摘段非空（集成测试只关心切段链路）
      bufferTurns: 0,
      generateSegmentId: () => "seg-begin",
    });

    const provider = makeToolThenTextProvider("t");
    await exerciseSession(
      baseParams(provider, {
        segmentManager,
        conversationId: "conv-1",
        messages: WITH_WINDOW_PAIR,
      }),
    );

    // 首个 LLM 请求（turn 1）已是 runTurnBegin 压缩后的新段 messages
    expect(provider.calls.length).toBeGreaterThanOrEqual(1);
    const turn1FirstText = (provider.calls[0]!.messages[0]!.content[0] as { type: string; text: string })
      .text;
    expect(turn1FirstText).toContain(SUMMARY_HEAD);
    // 新段 = 摘要对 + 钉住的本次输入（原生消息）
    expect(provider.calls[0]!.messages[1]!.role).toBe("assistant");
    expect(provider.calls[0]!.messages[2]).toEqual(userMessage("hi"));
  });

  it("runTurnBegin：未超阈 → no-op，首个 LLM 调用用原始 messages、不调压缩 LLM", async () => {
    const callLLM = vi
      .fn<(req: SegmentSummarizeRequest) => Promise<string>>()
      .mockResolvedValue(SUMMARY_OK);

    const segmentManager = createSegmentManager({
      estimator: fakeEstimator(1), // tokens 远低于 optimal
      capability: lenientCap,
      callLLM,
      persistence: fakePersistence(),
      taskListReader: fakeReader(),
      retryBaseMs: 0,
      // run 内 state 消息少，保留 buffer 置零让被摘段非空（集成测试只关心切段链路）
      bufferTurns: 0,
      generateSegmentId: () => "seg-noop",
    });

    const provider = makeToolThenTextProvider("t");
    await exerciseSession(baseParams(provider, { segmentManager, conversationId: "conv-1" }));

    // 首个 LLM 请求仍是原始 user 输入（无段切换 XML），压缩 LLM 全程未被调用
    const turn1FirstText = (provider.calls[0]!.messages[0]!.content[0] as { type: string; text: string })
      .text;
    expect(turn1FirstText).not.toContain("<previous-segment-summary>");
    expect(callLLM).not.toHaveBeenCalled();
  });

  it("段切换后 turn 2 的 LLM 请求使用新段 messages（state.messages 已替换）", async () => {
    const callLLM = vi
      .fn<(req: SegmentSummarizeRequest) => Promise<string>>()
      .mockResolvedValue(SUMMARY_OK);

    const segmentManager = createSegmentManager({
      estimator: fakeEstimator(20),
      capability: aggressiveCap,
      callLLM,
      persistence: fakePersistence(),
      taskListReader: fakeReader(),
      retryBaseMs: 0,
      // run 内 state 消息少，保留 buffer 置零让被摘段非空（集成测试只关心切段链路）
      bufferTurns: 0,
      generateSegmentId: () => "seg-A",
    });

    const provider = makeToolThenTextProvider("t");
    await exerciseSession(
      baseParams(provider, {
        segmentManager,
        conversationId: "conv-1",
        messages: WITH_WINDOW_PAIR,
      }),
    );

    // provider.calls[0] = turn 1 请求（user "hi"）
    // provider.calls[1] = turn 2 请求（应包含段切换后的新段 messages）
    expect(provider.calls.length).toBeGreaterThanOrEqual(2);
    const turn2Msgs = provider.calls[1]!.messages;

    // 新段 messages 起始于摘要对，其后是钉住的本次输入；工具步骤已被移除
    const turn2FirstText = (turn2Msgs[0]!.content[0] as { type: string; text: string }).text;
    expect(turn2FirstText).toContain(SUMMARY_HEAD);
    expect(turn2Msgs[2]).toEqual(userMessage("hi"));
  });

  it("pass 决策 → state.messages 不被替换，turn 2 用原始 messages", async () => {
    const callLLM = vi
      .fn<(req: SegmentSummarizeRequest) => Promise<string>>()
      .mockResolvedValue(SUMMARY_OK);
    const persistence = fakePersistence();

    const segmentManager = createSegmentManager({
      estimator: fakeEstimator(1), // tokens 远低于 optimal
      capability: lenientCap,
      callLLM,
      persistence,
      taskListReader: fakeReader(),
      retryBaseMs: 0,
      // run 内 state 消息少，保留 buffer 置零让被摘段非空（集成测试只关心切段链路）
      bufferTurns: 0,
    });

    const provider = makeToolThenTextProvider("t");
    await exerciseSession(
      baseParams(provider, {
        segmentManager,
        conversationId: "conv-1",
      }),
    );

    // pass 路径：callLLM 不被调，persistence 不被调
    expect(callLLM).not.toHaveBeenCalled();
    expect(persistence.appendSegment).not.toHaveBeenCalled();

    // turn 2 的 messages 包含原 user + assistant 配对（未被替换）
    expect(provider.calls.length).toBeGreaterThanOrEqual(2);
    const turn2Msgs = provider.calls[1]!.messages;
    // 至少包含 turn 1 的完整三条消息（user + assistant + tool_result user）
    expect(turn2Msgs.length).toBeGreaterThanOrEqual(3);
  });

  it("ephemeral 路径（conversationId 缺失）→ 照常切段，仅跳过 segmentMeta 持久化", async () => {
    const callLLM = vi
      .fn<(req: SegmentSummarizeRequest) => Promise<string>>()
      .mockResolvedValue(SUMMARY_OK);
    const persistence = fakePersistence();

    const segmentManager = createSegmentManager({
      estimator: fakeEstimator(20), // tokens 超 optimal → trigger
      capability: aggressiveCap,
      callLLM,
      persistence,
      taskListReader: fakeReader(),
      retryBaseMs: 0,
      // run 内 state 消息少，保留 buffer 置零让被摘段非空（集成测试只关心切段链路）
      bufferTurns: 0,
    });

    const provider = makeToolThenTextProvider("t");
    const { result } = await exerciseSession(
      baseParams(provider, {
        segmentManager,
        conversationId: undefined,
      }),
    );

    expect(result.reason).toBe("completed");
    expect(callLLM).toHaveBeenCalled(); // 窗口保护照常生效（定时任务同样会超上限）
    expect(persistence.appendSegment).not.toHaveBeenCalled(); // 唯一的副作用差分
  });

  it("不注入 segmentManager → 引擎 正常工作，不触段切换路径", async () => {
    const provider = makeToolThenTextProvider("t");
    const { result } = await exerciseSession(
      baseParams(provider, {
        segmentManager: undefined,
        conversationId: "conv-1",
      }),
    );

    expect(result.reason).toBe("completed");
    expect(provider.calls).toHaveLength(2); // 仅 LLM 主对话两次
  });

  it("segmentManager 压缩失败 → 引擎 拿原 newMessages 继续，不抛错", async () => {
    const callLLM = vi
      .fn<(req: SegmentSummarizeRequest) => Promise<string>>()
      .mockRejectedValue(new Error("provider down"));

    const segmentManager = createSegmentManager({
      estimator: fakeEstimator(20),
      // optimal 档触发：失败不降级（风险档失败会走应急地板机械截断，
      // 由段管理器单测覆盖）
      capability: { optimalMaxTokens: 0, riskMaxTokens: 1_000_000 },
      callLLM,
      persistence: fakePersistence(),
      taskListReader: fakeReader(),
      retryBaseMs: 0,
      // run 内 state 消息少，保留 buffer 置零让被摘段非空（集成测试只关心切段链路）
      bufferTurns: 0,
      retries: 1,
    });

    const provider = makeToolThenTextProvider("t");
    const { result } = await exerciseSession(
      baseParams(provider, {
        segmentManager,
        conversationId: "conv-1",
      }),
    );

    expect(result.reason).toBe("completed");

    // turn 2 用原始 messages（未被替换）—— 段切换失败后 fallback
    expect(provider.calls.length).toBeGreaterThanOrEqual(2);
    const turn2Msgs = provider.calls[1]!.messages;
    expect(turn2Msgs.length).toBeGreaterThanOrEqual(3);
  });

  it.each([true, false])("只对可采纳的压缩前缀发布切段事件，有可移除历史=%s", async available => {
    const eventBus = new EventBus<AgentEventMap>();
    const segmentEvents: { event: string; payload: unknown }[] = [];
    eventBus.onAny((event, payload) => {
      if (event.startsWith("segment:")) {
        segmentEvents.push({ event, payload });
      }
    });

    const segmentManager = createSegmentManager({
      estimator: fakeEstimator(20),
      capability: aggressiveCap,
      callLLM: vi.fn<(req: SegmentSummarizeRequest) => Promise<string>>().mockResolvedValue(SUMMARY_OK),
      persistence: fakePersistence(),
      taskListReader: fakeReader(),
      retryBaseMs: 0,
      // run 内 state 消息少，保留 buffer 置零让被摘段非空（集成测试只关心切段链路）
      bufferTurns: 0,
      eventBus,
      generateSegmentId: () => "seg-evt",
    });

    const provider = makeToolThenTextProvider("t");
    await exerciseSession(
      baseParams(provider, {
        segmentManager,
        // The current instruction and the most recent tool pair both remain protected.
        ...(available && { messages: WITH_WINDOW_PAIR }),
        conversationId: "conv-1",
        eventBus,
      }),
    );

    const eventNames = segmentEvents.map((e) => e.event);
    expect(eventNames).toContain("segment:evaluation");
    expect(eventNames).toContain("segment:transition_start");
    expect(eventNames).toContain("segment:summarize_complete");
    expect(eventNames.includes("segment:new_started")).toBe(available);
  });

  it("taskListReader 被调用，收到 conversationId", async () => {
    const reader = fakeReader();

    const segmentManager = createSegmentManager({
      estimator: fakeEstimator(20),
      capability: aggressiveCap,
      callLLM: vi.fn<(req: SegmentSummarizeRequest) => Promise<string>>().mockResolvedValue(SUMMARY_OK),
      persistence: fakePersistence(),
      taskListReader: reader,
      retryBaseMs: 0,
      // run 内 state 消息少，保留 buffer 置零让被摘段非空（集成测试只关心切段链路）
      bufferTurns: 0,
    });

    const provider = makeToolThenTextProvider("t");
    await exerciseSession(
      baseParams(provider, {
        segmentManager,
        conversationId: "conv-XYZ",
      }),
    );

    expect(reader.hasInProgress).toHaveBeenCalledWith("conv-XYZ");
  });

  it("段切换 → windowLifecycle.onChange 收到 segment-transition", async () => {
    const onChange = vi.fn<(reason: string) => Promise<void>>().mockResolvedValue();

    const segmentManager = createSegmentManager({
      estimator: fakeEstimator(20),
      capability: aggressiveCap,
      callLLM: vi.fn<(req: SegmentSummarizeRequest) => Promise<string>>().mockResolvedValue(SUMMARY_OK),
      persistence: fakePersistence(),
      taskListReader: fakeReader(),
      retryBaseMs: 0,
      // run 内 state 消息少，保留 buffer 置零让被摘段非空（集成测试只关心切段链路）
      bufferTurns: 0,
      generateSegmentId: () => "seg-wl",
    });

    const provider = makeToolThenTextProvider("t");
    await exerciseSession(
      baseParams(provider, {
        segmentManager,
        conversationId: "conv-1",
        windowLifecycle: { onChange },
        messages: WITH_WINDOW_PAIR,
      }),
    );

    expect(onChange).toHaveBeenCalledWith("segment-transition");
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("不注入 windowLifecycle → 段切换照常执行、不抛错", async () => {
    const segmentManager = createSegmentManager({
      estimator: fakeEstimator(20),
      capability: aggressiveCap,
      callLLM: vi.fn<(req: SegmentSummarizeRequest) => Promise<string>>().mockResolvedValue(SUMMARY_OK),
      persistence: fakePersistence(),
      taskListReader: fakeReader(),
      retryBaseMs: 0,
      // run 内 state 消息少，保留 buffer 置零让被摘段非空（集成测试只关心切段链路）
      bufferTurns: 0,
      generateSegmentId: () => "seg-nowl",
    });

    const provider = makeToolThenTextProvider("t");
    const { result } = await exerciseSession(
      baseParams(provider, {
        segmentManager,
        conversationId: "conv-1",
        windowLifecycle: undefined,
      }),
    );

    expect(result.reason).toBe("completed");
  });

  it("getSystemPrompt：每次 LLM 调用现取其返回值，优先于固定 systemPrompt", async () => {
    const provider = makeToolThenTextProvider("t");
    const getSystemPrompt = vi.fn(() => "DYNAMIC-SYS");

    await exerciseSession(
      baseParams(provider, {
        systemPrompt: "STATIC-SYS",
        getSystemPrompt,
        conversationId: "conv-1",
      }),
    );

    // 两次 LLM 调用现取后进入 ChatRequest.systemPrompt —— 固定 systemPrompt 被覆盖。
    expect(getSystemPrompt).toHaveBeenCalled();
    expect(provider.calls.length).toBe(2);
    expect(provider.calls[0]!.systemPrompt).toBe("DYNAMIC-SYS");
    expect(provider.calls[1]!.systemPrompt).toBe("DYNAMIC-SYS");
  });

  it("缺省 getSystemPrompt → 回退到固定 systemPrompt", async () => {
    const provider = makeToolThenTextProvider("t");

    await exerciseSession(
      baseParams(provider, {
        systemPrompt: "STATIC-SYS",
        conversationId: "conv-1",
      }),
    );

    expect(provider.calls[0]!.systemPrompt).toBe("STATIC-SYS");
  });
});

describe("真实引擎 × 运行中追加输入 × 多次切段（真实 loop 接口）", () => {
  it("纯文本后追加 → 工具结果后追加 → 压缩 → 再追加 → 再地板：输入全保留、工具成对、累计不重复", async () => {
    // 摘要调用依次：成功、失败（地板）、成功、失败（地板）
    const summaries = [SUMMARY_OK, "不合格", SUMMARY_OK, "不合格"];
    const callLLM = vi.fn<(req: SegmentSummarizeRequest) => Promise<string>>(
      async () => summaries.shift()!,
    );
    const events: { name: string; payload: unknown }[] = [];
    const bus = new EventBus<AgentEventMap>();
    bus.onAny((name, payload) => {
      if (name.startsWith("segment:")) events.push({ name, payload });
    });
    const segmentManager = createSegmentManager({
      estimator: fakeEstimator(20),
      // 阈值置零：每次评估都触发；摘要失败即走应急地板
      capability: { optimalMaxTokens: 0, riskMaxTokens: 0 },
      callLLM,
      persistence: fakePersistence(),
      taskListReader: fakeReader(),
      eventBus: bus,
      retries: 0,
      retryBaseMs: 0,
    });
    const appended: Record<number, Message[]> = {
      1: [userMessage("纯文本后追加")],
      2: [userMessage("工具结果后追加")],
      3: [userMessage("再追加")],
      4: [userMessage("确认新窗口")],
    };
    const provider = new MockLLMProvider([
      { text: "回复一" },
      { toolCalls: [{ id: "t1", name: "t", input: {} }] },
      { text: "回复三" },
      { text: "回复四" },
      { text: "回复五" },
    ]);
    const { result } = await exerciseSession(
      baseParams(provider, {
        segmentManager,
        conversationId: "conv-1",
        eventBus: bus,
        messages: [
          userMessage("第一问"),
          assistantMessage("第一答"),
          userMessage("第二问"),
          assistantMessage("第二答"),
          userMessage("本次请求"),
        ],
        inputPort: {
          receive: async ({ boundary }) => appended[boundary] ?? [],
          close: async () => {},
        },
      }),
    );

    expect(result.reason).toBe("completed");
    expect(callLLM).toHaveBeenCalledTimes(4);
    expect(provider.calls).toHaveLength(5);
    expect(provider.calls[4]!.messages.at(-1)).toEqual(userMessage("确认新窗口"));
    const texts = (messages: readonly Message[]) =>
      messages.map((m) => m.content.map((b) => (b.type === "text" ? b.text : b.type)).join(""));
    for (const call of provider.calls) assertToolPairingIntact(call.messages);
    // 每次请求里本次请求与此前追加的输入都在（输入钉住，不随步骤移除）
    expect(texts(provider.calls[1]!.messages)).toEqual(
      expect.arrayContaining(["本次请求", "纯文本后追加"]),
    );
    expect(texts(provider.calls[2]!.messages)).toEqual(
      expect.arrayContaining(["本次请求", "纯文本后追加", "工具结果后追加"]),
    );
    expect(texts(provider.calls[3]!.messages)).toEqual(
      expect.arrayContaining(["本次请求", "纯文本后追加", "工具结果后追加", "再追加"]),
    );
    // 工具结果后紧跟追加输入（连续 user）原样保留
    const third = provider.calls[2]!.messages;
    const toolResultIndex = third.findIndex((m) => m.content.some((b) => b.type === "tool_result"));
    expect(third[toolResultIndex + 1]).toEqual(userMessage("工具结果后追加"));

    const floors = events.filter((e) => e.name === "segment:emergency_floor").map((e) => e.payload);
    expect(floors).toEqual([
      expect.objectContaining({ droppedTurns: 1, droppedRunSteps: 0, priorContext: "removed" }),
      expect.objectContaining({ droppedTurns: 0, droppedRunSteps: 1, priorContext: "removed" }),
    ]);
    // 窗口折叠只数实际移除的已接受配对：两次切段各移除一对，累计 2，运行步骤不计入
    const compacts = events
      .filter((e) => e.name === "segment:new_started")
      .map((e) => (e.payload as AgentEventMap["segment:new_started"]).windowCompact.pairsCompacted);
    expect(compacts).toEqual([1, 2, 2, 2]);
  });
});

it.each(["accepted", "oversize", "deadline"] as const)(
  "publishes only an adopted segment and stops pending retries at the run deadline (%s)", async mode => {
    const provider = new MockLLMProvider([{ text: "done" }]);
    const persistence = fakePersistence(), onChange = vi.fn();
    const blocked = gate();
    const finished = gate();
    const bus = new EventBus<AgentEventMap>();
    const activated = vi.fn();
    bus.on("segment:new_started", activated);
    bus.on("segment:transition_failed", () => finished.resolve());
    const callLLM = vi.fn(async () => {
      if (mode === "deadline") {
        await blocked.promise;
        throw Error("unavailable");
      }
      return "<facts>" + "F".repeat(mode === "oversize" ? 5000 : 5) + "</facts>";
    });
    const segmentManager = createSegmentManager({
      estimator: fakeEstimator(20), taskListReader: fakeReader(), persistence, callLLM,
      capability: { optimalMaxTokens: 1, riskMaxTokens: 10000 }, eventBus: bus, retryBaseMs: 1, bufferTurns: 0,
    });
    const { result } = await exerciseSession(baseParams(provider, {
      contextWindow: 2048, maxTokens: 32, deadlineMs: mode === "deadline" ? 250 : 5000, tools: [],
      segmentManager, eventBus: bus, windowLifecycle: { onChange }, conversationId: "segment",
      messages: WITH_WINDOW_PAIR, getSystemPrompt: () => onChange.mock.calls.length ? "new" : "old",
    }));
    blocked.resolve();
    if (mode === "deadline") await finished.promise;
    expect(callLLM).toHaveBeenCalledOnce();
    expect(provider.calls).toHaveLength(mode === "deadline" ? 0 : 1);
    if (mode !== "deadline") {
      expect(result.reason).toBe("completed");
      expect(provider.calls[0]!.systemPrompt).toBe(mode === "accepted" ? "new" : "old");
    }
    for (const publish of [activated, persistence.appendSegment, onChange])
      expect(publish).toHaveBeenCalledTimes(mode === "accepted" ? 1 : 0);
  });
