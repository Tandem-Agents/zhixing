import { describe, expect, it, vi } from "vitest";
import { createSegmentSummarizeFn } from "@zhixing-ai/core/context";
import { createMainCallLLM } from "../call-llm.js";
import type { ChatRequest, LLMRole, Message, StreamEvent } from "@zhixing-ai/core/types";
import type {
  AuthorityCallContext,
  ImmediateRootResourceLease,
  ResourceLease,
} from "@zhixing-ai/core/contracts";
import { userMessage } from "@zhixing-ai/core/types";
import { createControlCompletionPort } from "../control-completion-port.js";

const NOW = "2026-08-02T00:00:00.000Z";
const DEADLINE = new Date(Date.now() + 120_000).toISOString();

function testLease(): ImmediateRootResourceLease {
  return {
    v: 1,
    reservationId: "rsv-control-1",
    admissionClass: "advancement",
    workload: { kind: "control", id: "work-1", attempt: 1 },
    scopeBinding: { kind: "control", subject: "work-1" },
    audience: {},
    budget: { maxCalls: 4 },
    domain: { kind: "anchor", anchorEpoch: 1 },
    issuedAt: NOW,
    expiry: DEADLINE,
    digest: `sha256:${"0".repeat(64)}`,
    signature: { alg: "test", keyId: "test", sig: `sha256:${"0".repeat(64)}` },
  };
}

interface MeterCall {
  readonly method: "reserveUsage" | "consume";
  readonly lease: ResourceLease;
  readonly usage: { usageId: string; tokens?: number; calls?: number };
  readonly ctx: AuthorityCallContext;
}

function fakeMeter() {
  const calls: MeterCall[] = [];
  return {
    meter: {
      reserveUsage: async (lease: ResourceLease, usage: MeterCall["usage"], ctx: AuthorityCallContext) => {
        calls.push({ method: "reserveUsage", lease, usage, ctx });
      },
      consume: async (lease: ResourceLease, usage: MeterCall["usage"], ctx: AuthorityCallContext) => {
        calls.push({ method: "consume", lease, usage, ctx });
      },
    },
    calls,
  };
}

function roleWith(events: StreamEvent[], capture?: { request?: ChatRequest }, supportsImages?: boolean): LLMRole {
  return {
    model: "mock-model",
    provider: {
      id: "mock",
      models: supportsImages === undefined ? [] : [{ id: "mock-model", name: "offline", supportsImages,
        contextWindow: 16_000, maxOutputTokens: 100, supportsThinking: false, supportsTools: true }],
      async *chat(request: ChatRequest) {
        if (capture) capture.request = request;
        for (const event of events) {
          if (event.type === "error") throw event.error;
          yield event;
        }
      },
    } as unknown as LLMRole["provider"],
    chat(request: ChatRequest) {
      return (this.provider as { chat: (r: ChatRequest) => AsyncGenerator<StreamEvent, void, undefined> }).chat(request);
    },
  };
}

function textEvents(text: string, inputTokens = 10, outputTokens = 3): StreamEvent[] {
  return [
    { type: "text_delta", text },
    {
      type: "message_end",
      stopReason: "end_turn",
      usage: { inputTokens, outputTokens },
    } as StreamEvent,
  ];
}

describe("ControlCompletionPort", () => {
  it.each(["missing", "max_tokens", "content_filter", "late error", "unknown", "complete"])(
    "accepts only closed model output, keeps the bound for missing accounting: %s", async mode => {
      const { meter, calls } = fakeMeter();
      const events = textEvents('{"action":"do"}', 3, 2);
      if (mode === "missing") events.pop();
      if (mode === "late error") events.push({ type:"error", error:Error("broken response") } as StreamEvent);
      if (mode === "unknown") events[1] = { ...events[1]!, usageAuthoritative:false,
        usage:{ inputTokens:0, outputTokens:0 } } as StreamEvent;
      if (mode === "max_tokens" || mode === "content_filter")
        events[1] = { ...events[1]!, stopReason:mode } as StreamEvent;
      const port = createControlCompletionPort({
        meter,roles:{main:roleWith(events),light:roleWith([])},defaultMaxOutputTokens:128,
      });
      const response = await port.complete({ role:"main",messages:[userMessage("step")],
        lease:testLease(), abort:new AbortController().signal, deadlineAt:DEADLINE });
      expect(response.ok).toBe(mode === "complete" || mode === "unknown");
      expect(calls[0]!.usage.tokens).toBeGreaterThan(128);
      if (mode === "missing" || mode === "unknown") expect(calls).toHaveLength(1);
      else expect(calls[1]!.usage).toMatchObject({usageId:calls[0]!.usage.usageId,tokens:5});
    });
  it("按角色档位路由并返回文本与用量", async () => {
    const { meter } = fakeMeter();
    const mainCapture: { request?: ChatRequest } = {};
    const lightCapture: { request?: ChatRequest } = {};
    const port = createControlCompletionPort({
      meter,
      roles: {
        main: roleWith(textEvents("main 输出"), mainCapture),
        light: roleWith(textEvents("light 输出"), lightCapture),
      },
      defaultMaxOutputTokens: 1024,
    });

    const controller = new AbortController();
    const abort = controller.signal;
    const main = await port.complete({
      role: "main",
      messages: [userMessage("你好")],
      lease: testLease(),
      abort,
      deadlineAt: DEADLINE,
    });
    expect(main).toMatchObject({
      ok: true,
      text: "main 输出",
      usage: { inputTokens: 10, outputTokens: 3 },
    });
    expect(mainCapture.request?.abortSignal?.aborted).toBe(false);

    const light = await port.complete({
      role: "light",
      messages: [userMessage("你好")],
      lease: testLease(),
      abort,
      deadlineAt: DEADLINE,
    });
    expect(light).toMatchObject({ ok: true, text: "light 输出" });
    controller.abort();
    expect(mainCapture.request?.abortSignal?.aborted).toBe(true);
    expect(lightCapture.request?.abortSignal?.aborted).toBe(true);
  });

  it("真实调用沿稳定 usageId 对调用方租约预占与消费", async () => {
    const { meter, calls } = fakeMeter();
    const port = createControlCompletionPort({
      meter,
      roles: { main: roleWith(textEvents("一", 120, 30)), light: roleWith([]) },
      defaultMaxOutputTokens: 1024,
    });
    const lease = testLease();
    await port.complete({
      role: "main",
      messages: [userMessage("计费")],
      lease,
      abort: new AbortController().signal,
      deadlineAt: DEADLINE,
    });

    expect(calls).toHaveLength(2);
    const [reserve, consume] = calls;
    expect(reserve!.method).toBe("reserveUsage");
    expect(reserve!.lease).toBe(lease);
    expect(reserve!.usage.usageId.startsWith(`usage:${lease.reservationId}:control:`)).toBe(true);
    expect(reserve!.usage.calls).toBe(1);
    expect(reserve!.usage.tokens).toBeGreaterThan(1024);
    expect(reserve!.ctx.deadlineAt).toBe(DEADLINE);
    expect(consume!.method).toBe("consume");
    expect(consume!.usage.usageId).toBe(reserve!.usage.usageId);
    expect(consume!.usage.tokens).toBe(150);

    // Equal-size work on the same lease is a new call, not payment replay.
    await port.complete({ role: "main", messages: [userMessage("同长")], lease,
      abort: new AbortController().signal, deadlineAt: DEADLINE });
    expect(calls).toHaveLength(4);
    expect(calls[2]!.usage.tokens).toBe(reserve!.usage.tokens);
    expect(calls[2]!.usage.usageId).not.toBe(reserve!.usage.usageId);
    expect(calls[3]!.usage.usageId).toBe(calls[2]!.usage.usageId);
  });

  it("schemaToolName 经工具流聚合并提取结构化调用", async () => {
    const { meter } = fakeMeter();
    const events: StreamEvent[] = [
      { type: "tool_call_start", id: "tc-1", name: "submit_review" } as StreamEvent,
      { type: "tool_call_delta", id: "tc-1", argsFragment: '{"decision":"pass' } as StreamEvent,
      { type: "tool_call_delta", id: "tc-1", argsFragment: 'ed"}' } as StreamEvent,
      { type: "tool_call_end", id: "tc-1" } as StreamEvent,
      {
        type: "message_end",
        stopReason: "tool_use",
        usage: { inputTokens: 5, outputTokens: 2 },
      } as StreamEvent,
    ];
    const capture: { request?: ChatRequest } = {};
    const port = createControlCompletionPort({
      meter,
      roles: { main: roleWith(events, capture), light: roleWith([]) },
      defaultMaxOutputTokens: 1024,
    });
    const result = await port.complete({
      role: "main",
      messages: [userMessage("评审")],
      schemaToolName: "submit_review",
      lease: testLease(),
      abort: new AbortController().signal,
      deadlineAt: DEADLINE,
    });
    expect(result).toMatchObject({
      ok: true,
      toolCall: { name: "submit_review", input: { decision: "passed" } },
    });
    expect(capture.request?.tools?.[0]?.name).toBe("submit_review");
  });

  it("基础设施失败映射为可重试错误，结论性失败不重试", async () => {
    const { meter } = fakeMeter();
    const transient = createControlCompletionPort({
      meter,
      roles: {
        main: roleWith([{ type: "error", error: new Error("429 rate limit") } as StreamEvent]),
        light: roleWith([]),
      },
      defaultMaxOutputTokens: 1024,
    });
    const failed = await transient.complete({
      role: "main",
      messages: [userMessage("x")],
      lease: testLease(),
      abort: new AbortController().signal,
      deadlineAt: DEADLINE,
    });
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.error.retryable).toBe(true);
    }

    const fatal = createControlCompletionPort({
      meter,
      roles: {
        main: roleWith([{ type: "error", error: new Error("invalid api key") } as StreamEvent]),
        light: roleWith([]),
      },
      defaultMaxOutputTokens: 1024,
    });
    const rejected = await fatal.complete({
      role: "main",
      messages: [userMessage("x")],
      lease: testLease(),
      abort: new AbortController().signal,
      deadlineAt: DEADLINE,
    });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.error.retryable).toBe(false);
    }
  });
});

it.each([undefined, 64_000])("prices an image with the declared model window only (%s)", async contextWindows => {
  const { meter, calls } = fakeMeter();
  const role = roleWith(textEvents("result"));
  // A trusted image-capable target still needs a verifiable price ceiling.
  Object.assign(role.provider, { modelInputCapabilities: { [role.model]: { images: true } } });
  const port = createControlCompletionPort({ meter, roles: { main: role, light: role }, contextWindows,
    defaultMaxOutputTokens: 1024 });
  const result = await port.complete({
    role: "main", messages: [{ role: "user", content: [{ type: "image", source: { type: "url", url: "https://fixture.invalid/a" } }] }],
    lease: { ...testLease(), budget: { maxCalls: 1, maxTokens: 70_000 } },
    abort: new AbortController().signal, deadlineAt: DEADLINE,
  });
  expect(result.ok).toBe(contextWindows !== undefined);
  expect(calls.map(c => c.usage.tokens)).toEqual(contextWindows ? [65_024, 13] : []);
});

const endFrame = (inputTokens: number, frameSeq = 7) =>
  ({ type: "message_end", stopReason: "end_turn", frameSeq, usage: { inputTokens, outputTokens: 3 } }) as const;

function control(role: LLMRole, abort = new AbortController().signal, schemaToolName?: string, messages = [userMessage("go")]) {
  const { calls, meter } = fakeMeter();
  const port = createControlCompletionPort({ meter, roles: { main: role, light: role }, defaultMaxOutputTokens: 32 });
  const work = port.complete({ role: "main", messages, schemaToolName, lease: testLease(), abort, deadlineAt: DEADLINE });
  return { work, calls };
}

it.each(["once", "replay", "distinct", "conflict", "late-error", "missing", "source-shift", "after-end"])(
  "applies each original frame once in control arguments and summary text (%s)", async mode => {
    function frames(tool: boolean): StreamEvent[] {
      const records: StreamEvent[] = [{ type: "message_start", frameSeq: 0 }];
      const start = { type: "tool_call_start", id: "form", name: "confirm", sourceIndex: 0, frameSeq: 1 } as const;
      const end = { type: "tool_call_end", id: "form", sourceIndex: 0, frameSeq: 6 } as const;
      if (tool) records.push(start);
      const fragment = (text: string, frameSeq: number) => records.push(tool
        ? { type: "tool_call_delta", sourceIndex: mode === "source-shift" ? 1 : 0, id: "form", argsFragment: text, frameSeq }
        : { type: "text_delta", text, frameSeq });
      fragment('{"count":', 2);
      fragment("1", 3);
      if (mode === "replay") {
        if (tool) records.push({ ...start });
        fragment("1", 3);
      } else if (mode === "distinct") fragment("1", 4);
      else if (mode === "conflict") fragment("2", 3);
      fragment("}", 5);
      if (tool) {
        records.push(end);
        if (mode === "replay") records.push({ ...end });
      }
      if (mode !== "missing") records.push({ ...endFrame(7), stopReason: tool ? "tool_use" : "end_turn" });
      if (mode === "late-error") records.push({ type: "error", error: Error("late"), frameSeq: 8 });
      if (mode === "after-end") records.push({ type: "text_delta", text: "x", frameSeq: 8 });
      return records;
    }
    const { work } = control(roleWith(frames(true)), undefined, "confirm");
    const response = await work;
    const summarize = createSegmentSummarizeFn(async function* () { yield* frames(false); }, "mock-model");
    const summary = await summarize({ systemPrompt: "s", tools: [], messages: [] }).catch(() => undefined);
    const ok = ["once", "replay", "distinct"].includes(mode);
    const count = mode === "distinct" ? 11 : 1;
    expect.soft(response.ok).toBe(ok);
    expect.soft(response.ok ? response.toolCall?.input : undefined).toEqual(ok ? { count } : undefined);
    expect.soft(summary).toBe(ok || mode === "source-shift" ? JSON.stringify({ count }) : undefined);
  });

it.each(["once", "same", "conflict-high", "conflict-low", "later-bill", "error-high", "error-normal", "truncated"])(
  "keeps the strongest evidence before closing the original charge (%s)", async mode => {
    const first = endFrame(mode === "conflict-low" ? 601 : 7);
    const frames: StreamEvent[] = [{ type: "message_start", frameSeq: 0 }, { type: "text_delta", text: "done", frameSeq: 1 },
      mode === "truncated" ? { ...first, rawStopReason: "max_tokens" } : first];
    if (mode === "same") frames.push({ ...first });
    if (mode === "conflict-high") frames.push(endFrame(601));
    if (mode === "conflict-low") frames.push(endFrame(7));
    if (mode === "later-bill") frames.push(endFrame(601, 8));
    if (mode.startsWith("error")) frames.push({ type: "error", error: Error("end failed"), frameSeq: 8,
      ...(mode === "error-high" && { attemptUsage: { totalInputTokens: 601, uncachedInputTokens: 501,
        cacheReadTokens: 100, cacheWriteTokens: 0, outputTokens: 3, authoritative: true } }) });
    const role = roleWith([]);
    role.provider.chat = async function* () { yield* frames; };
    const { calls, work } = control(role);
    const response = await work;
    expect.soft(response.ok).toBe(mode === "once" || mode === "same");
    expect(calls.map(c => c.method)).toEqual(["reserveUsage", "consume"]);
    const costly = ["conflict-high", "conflict-low", "later-bill", "error-high"].includes(mode);
    expect(calls[1]!.usage).toMatchObject({ usageId: calls[0]!.usage.usageId, tokens: costly ? 604 : 10 });
  });

it.each([false, true])("uses the receiving role's image capability before reserving (%s)", async supportsImages => {
  const capture: { request?: ChatRequest } = {};
  const role = roleWith(textEvents("done", 7, 3), capture, supportsImages);
  const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "pick" },
    { type: "image", source: { type: "base64", data: "YWJj", mediaType: "image/png" } }] }];
  const { work, calls } = control(role, undefined, undefined, messages);
  expect((await work).ok).toBe(supportsImages);
  expect(calls.map(c => c.usage.tokens)).toEqual(supportsImages ? [16_032, 10] : []);
  expect(capture.request?.messages).toEqual(supportsImages ? messages : undefined);
  const single = createMainCallLLM({ main: role, light: role, power: role })(messages);
  if (supportsImages) await expect(single).resolves.toBe("done");
  else await expect(single).rejects.toThrow(/图片/);
});

it.each(["main", "control", "summary", "control-tail", "control-cooperative", "first"])(
  "cancels before releasing a silent provider (%s)", async mode => {
    const controller = new AbortController();
    const gate = () => {
      let resolve!: () => void;
      const promise = new Promise<void>(ready => { resolve = ready; });
      return { promise, resolve };
    };
    const release = gate(), ready = gate(), left = gate();
    const role = roleWith([]);
    let stopped = 0;
    role.provider.chat = async function* (req) {
      try {
        req.abortSignal!.addEventListener("abort", () => {
          stopped++;
          if (mode === "control-cooperative") release.resolve();
        }, { once: true });
        if (mode !== "first") yield { type: "message_start" };
        if (mode === "control-tail") yield endFrame(601);
        ready.resolve();
        await release.promise;
        yield { type: "text_delta", text: "late" };
        yield endFrame(7);
      } finally { left.resolve(); }
    };
    const messages = [userMessage("go")], abortSignal = controller.signal;
    const { work, calls } = mode === "main" ? { work: createMainCallLLM({ main: role, light: role, power: role })(messages, { abortSignal }) }
      : mode === "summary" ? { work: createSegmentSummarizeFn(role.provider.chat.bind(role.provider), role.model)({
          systemPrompt: "s", messages, tools: [], abortSignal,
        }) } : control(role, abortSignal);
    const outcome = work.then(value => typeof value === "string" || value.ok ? "accepted" : "aborted", () => "aborted");
    await ready.promise;
    controller.abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      expect(await Promise.race([outcome, new Promise(resolve => { timer = setTimeout(() => resolve("stuck"), 2050); })]))
        .toBe("aborted");
      expect(stopped).toBe(1);
      if (calls) expect(calls.map(c => c.method)).toEqual(mode === "control-tail" ? ["reserveUsage", "consume"] : ["reserveUsage"]);
      if (mode === "control-tail") expect(calls?.[1]?.usage.tokens).toBe(604);
    } finally {
      clearTimeout(timer);
      release.resolve();
      await left.promise;
    }
    await outcome;
    if (calls) expect(calls).toHaveLength(mode === "control-tail" ? 2 : 1);
  });

it.each([
  { supports: false, override: true, allowed: true },
  { supports: true, override: false, allowed: false },
  { supports: undefined, override: undefined, allowed: false },
])("checks the receiver's active image setting and priced grant ($supports, $override)", async ({ supports, override, allowed }) => {
  const role = roleWith(textEvents("yes"), undefined, supports);
  if (override !== undefined) Object.assign(role.provider, { modelInputCapabilities: { [role.model]: { images: override } } });
  const messages: Message[] = [{ role: "user", content: [
    { type: "image", source: { type: "base64", data: "YWJj", mediaType: "image/png" } },
  ] }];
  const { work, calls } = control(role, undefined, undefined, messages);
  expect((await work).ok).toBe(allowed);
  expect(calls).toHaveLength(allowed ? 2 : 0);
  const summarize = createSegmentSummarizeFn(role.provider.chat.bind(role.provider), role.model, role.provider);
  const summary = summarize({ messages, systemPrompt: "s", tools: [] });
  if (allowed) await expect(summary).resolves.toBe("yes");
  else await expect(summary).rejects.toThrow(/图片/);
});

it.each(["expired", "silent", "pre-aborted"])("fences dispatch and stops waiting at a control deadline (%s)", async mode => {
  const { calls, meter } = fakeMeter();
  const role = roleWith([]);
  const abort = new AbortController();
  if (mode === "pre-aborted") abort.abort();
  let contacts = 0, stops = 0, release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  role.provider.chat = async function* (request) {
    contacts++;
    request.abortSignal!.addEventListener("abort", () => { stops++; }, { once: true });
    await gate;
    yield endFrame(7);
  };
  const port = createControlCompletionPort({ meter, roles: { main: role, light: role }, defaultMaxOutputTokens: 32 });
  try {
    const result = await port.complete({ role: "main", messages: [userMessage("go")], lease: testLease(),
      abort: abort.signal, deadlineAt: new Date(Date.now() + (mode === "expired" ? -1 : 120)).toISOString() });
    expect(result.ok).toBe(false);
    expect(contacts).toBe(mode === "silent" ? 1 : 0);
    expect(stops).toBe(contacts);
    expect(calls.map(c => c.method)).toEqual(contacts ? ["reserveUsage"] : []);
  } finally { release(); }
});

it("withholds a smaller disputed bill and does not charge a replay twice", async () => {
  const { work, calls } = control(roleWith([endFrame(8), endFrame(7)]));
  expect((await work).ok).toBe(false);
  expect(calls.map(c => c.method)).toEqual(["reserveUsage"]);
});

it("cannot lower the known usage with an inconsistent simultaneous reading", async () => {
  const { work, calls } = control(roleWith([{ ...endFrame(601), attemptUsage: {
    totalInputTokens: 7, uncachedInputTokens: 7, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 3,
    authoritative: true,
  } }]));
  const result = await work;
  expect(result.ok && result.usage).toBeUndefined();
  expect(calls.map(c => c.method)).toEqual(["reserveUsage", "consume"]);
  expect(calls[1]!.usage.tokens).toBe(604);
});

it.each(["normal", "replay", "different response", "open reasoning", "duplicate reasoning", "shifted text",
  "mixed positions", "index collision", "two blocks", "unindexed blocks", "partial reasoning", "bad index", "conflicting finish"])(
  "accepts the same response boundaries in text, summary and control (%s)", async mode => {
    const indexed = mode !== "unindexed blocks";
    const index = (n: number) => indexed ? { outputIndex: n } : {};
    const end = { ...endFrame(7), responseId: mode === "different response" ? "other" : "r",
      ...(mode === "conflicting finish" && { stopReason: "max_tokens" as const, rawStopReason: "end_turn" as const }) };
    const events: StreamEvent[] = [
      { type: "message_start", frameSeq: 0, messageId: "r" },
      { type: "thinking_block_start", ...index(0), frameSeq: 1 },
      ...(mode === "duplicate reasoning" ? [{ type: "thinking_block_start" as const, ...index(0) }] : []),
      { type: "thinking_delta", thinking: "private", ...index(0), frameSeq: 2 },
      ...(mode === "open reasoning" ? [] : [{ type: "thinking_block_end" as const, ...index(0), frameSeq: 3 }]),
      { type: "text_delta", text: "a", blockId: "first", ...index(1), frameSeq: 4 },
      { type: "text_delta", text: "b", blockId: "second", frameSeq: 5, ...(mode === "mixed positions"
        ? {} : index(mode === "index collision" ? 0 : mode === "bad index" ? -1 : mode === "two blocks" ? 1 : 2)) },
      { type: "text_delta", text: "c", blockId: "first", ...index(mode === "shifted text" ? 3 : 1), frameSeq: 6 },
      ...(mode === "partial reasoning" ? [{ type: "thinking_delta" as const, thinking: "unfinished", ...index(3) }] : []),
      end, ...(mode === "replay" ? [{ ...end }] : []),
    ];
    const role = roleWith(events);
    const messages = [userMessage("go")];
    const summarize = createSegmentSummarizeFn(role.provider.chat.bind(role.provider), role.model);
    const response = await control(role).work;
    const answer = ["normal", "replay", "unindexed blocks"].includes(mode) ? "acb" : undefined;
    expect.soft(response.ok ? response.text : undefined).toBe(answer);
    expect.soft(await createMainCallLLM({ main: role, light: role, power: role })(messages).catch(() => undefined)).toBe(answer);
    expect.soft(await summarize({ systemPrompt: "", messages, tools: [] }).catch(() => undefined)).toBe(answer);
  });

it.each(["control", "tail", "summary", "main", "empty", "replay", "deadline"])(
  "expires the actual model request and keeps its original charge (%s)", async mode => {
    vi.useFakeTimers();
    const role = roleWith([]);
    let started = 0, aborted = 0, left = 0;
    let release!: () => void, entered!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const active = new Promise<void>(resolve => { entered = resolve; });
    role.provider.chat = async function* (req) {
      started++;
      req.abortSignal?.addEventListener("abort", () => { aborted++; release(); }, { once: true });
      try {
        const frame = { type: "text_delta" as const, text: "answer", frameSeq: 1 };
        if (mode === "tail" || mode === "replay") yield frame;
        if (mode === "tail") yield endFrame(601);
        entered();
        if (mode === "empty" || mode === "replay") {
          await new Promise(resolve => setTimeout(resolve, 40_000));
          yield mode === "empty" ? { ...frame, text: "" } : frame;
        }
        await held;
      } finally { left++; }
    };
    const messages = [userMessage("go")];
    const { calls, meter } = fakeMeter();
    const run = async () => {
      if (mode === "summary") return createSegmentSummarizeFn(role.provider.chat.bind(role.provider), role.model)({
        messages, tools: [], systemPrompt: "",
      });
      if (mode === "main") return createMainCallLLM({ main: role, light: role, power: role })(messages);
      const result = await createControlCompletionPort({ roles: { main: role, light: role }, meter, defaultMaxOutputTokens: 32 })
        .complete({ role: "main", messages, lease: testLease(), abort: new AbortController().signal,
          deadlineAt: new Date(Date.now() + (mode === "deadline" ? 5_000 : 125_000)).toISOString() });
      return !result.ok && result.error.retryable;
    };
    try {
      const result = run().catch(error => /idle timeout/.test(String(error)));
      await active;
      await vi.advanceTimersByTimeAsync(mode === "deadline" ? 5_100 : 60_100);
      expect([started, aborted, left]).toEqual([1, 1, 1]);
      expect(await result).toBe(true);
      if (mode !== "main" && mode !== "summary") {
        expect(calls.map(c => c.method)).toEqual(mode === "tail" ? ["reserveUsage", "consume"] : ["reserveUsage"]);
        if (mode === "tail") expect(calls[1]?.usage.tokens).toBe(604);
      }
    } finally {
      release();
      await vi.advanceTimersByTimeAsync(60_100);
      vi.useRealTimers();
    }
  });
