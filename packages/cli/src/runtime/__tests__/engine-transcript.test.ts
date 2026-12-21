import { describe, expect, it, vi } from "vitest";
import { createEventBus } from "@zhixing-ai/core/events";
import { MockLLMProvider } from "@zhixing-ai/core/test-support/mock-provider";
import {
  userMessage, deriveToolCalls,
  type AgentEventMap,
  type LLMRole,
  type Message,
  type RunResult,
  type ToolDefinition,
  type ToolExecutionContext,
} from "@zhixing-ai/core/types";
import { exerciseSession, gate } from "./engine-probe.js";

function tool(
  name: string,
  call: ToolDefinition["call"],
  extra: Partial<ToolDefinition> = {},
): ToolDefinition {
  return {
    name,
    description: name,
    call,
    inputSchema: { type: "object" },
    effectClass: "pure_read",
    isReadOnly: true,
    ...extra,
  };
}

const calls = (...names: string[]) => names.map((name, i) => ({ id: "call-" + i, name, input: {} }));
const basic = { messages: [userMessage("work")], model: "mock-model" };
const mutating = { isReadOnly: false, effectClass: "stateful_local" as const, conflictDomain: "one" };
describe("session output at the product boundary", () => {
  it.each(["late", "silent", "stream-listener", "end-listener", "repeated", "complete"] as const)(
    "delivers one request end for the actual model reading (%s)", async cut => {
      const controller = new AbortController();
      const release = gate(), closed = gate();
      const bus = createEventBus<AgentEventMap>();
      const ends: AgentEventMap["llm:request_end"][] = [];
      const order: string[] = [];
      const late = cut === "late" || cut === "silent";
      const reported = { inputTokens: 13, outputTokens: 5 };
      bus.on("llm:stream_event", frame => {
        if (frame.type === "message_end") {
          order.push("end-frame");
          if (cut === "stream-listener") { controller.abort(); return release.promise; }
        }
        if (frame.type === "text_delta" && frame.text === "late") order.push(frame.text);
      });
      bus.on("llm:request_end", event => {
        ends.push(event);
        order.push("request-end");
        if (cut === "end-listener") { controller.abort(); return release.promise; }
      });
      bus.on("agent:run_end", () => { order.push("run-end"); });
      try {
        const { result } = await exerciseSession({
          ...basic, eventBus: bus, abortSignal: controller.signal,
          provider: new MockLLMProvider([{ text: "unused" }]),
          deps: { callLLM: async function* (request) {
            try {
              yield { type: "message_start" };
              yield { type: "text_delta", text: "response" };
              if (late) {
                const stopped = gate();
                request.abortSignal!.addEventListener("abort", () => stopped.resolve(), { once: true });
                controller.abort();
                await stopped.promise;
                if (cut === "silent") { await release.promise; yield { type: "text_delta", text: "late" }; }
              }
              const end = { type: "message_end", frameSeq: 2, stopReason: "end_turn", usage: reported } as const;
              yield end;
              if (cut === "repeated") yield end;
            } finally { closed.resolve(); }
          } },
        });
        expect(result.reason).toBe(cut === "complete" || cut === "repeated" ? "completed" : "aborted");
        expect(result.usage).toMatchObject(late ? { inputTokens: 0, outputTokens: 0 } : reported);
        expect(ends).toEqual([expect.objectContaining({ usageReported: !late, usage: result.usage })]);
        expect(order).toEqual([...(late ? [] : ["end-frame"]), "request-end", "run-end"]);
      } finally {
        release.resolve();
        await closed.promise;
      }
      expect(order.at(-1)).toBe("run-end");
      expect(ends).toHaveLength(1);
    },
  );

  it.each(["live", "unnumbered", "cancel", "listener failure"] as const)(
    "keeps the transport error and the latest bill across observation (%s)", async mode => {
      const controller = new AbortController();
      const bus = createEventBus<AgentEventMap>({ onError: error => { throw error; } });
      const errors: string[] = [], ends: AgentEventMap["llm:request_end"][] = [];
      bus.on("llm:stream_event", event => {
        if (event.type !== "error") return;
        errors.push(event.error.message);
        if (mode === "cancel") controller.abort();
        if (mode === "listener failure") throw Error("offline observer");
      });
      bus.on("llm:request_end", event => { ends.push(event); });
      const usage = { totalInputTokens: 9000, uncachedInputTokens: 9000, cacheReadTokens: 0,
        cacheWriteTokens: 0, outputTokens: 4, authoritative: false };
      const { result } = await exerciseSession({
        ...basic, eventBus: bus, abortSignal: controller.signal, maxTokens: 5,
        provider: new MockLLMProvider([{ text: "unused" }]),
        deps: { callLLM: async function* () {
          yield { type: "usage", frameSeq: 1, usage: { ...usage, totalInputTokens: 320, uncachedInputTokens: 320 } };
          yield { type: "error", ...(mode !== "unnumbered" && { frameSeq: 2 }), attemptUsage: usage,
            error: new Error("network closed", { cause: { close() {} } }) };
        } },
      });
      expect(errors).toEqual(["network closed"]);
      expect(result.usage).toMatchObject({ inputTokens: 9000, outputTokens: 4 });
      expect(ends).toEqual([expect.objectContaining({ usage: result.usage, usageReported: false })]);
      if (mode === "cancel") expect(result.reason).toBe("aborted");
      else expect(result).toMatchObject({ reason: "error", error: { message: expect.stringContaining("network closed") } });
    });

  it.each(["usage", "error", "message_end"] as const)(
    "keeps the physical %s reading through cancellation during projection", async type => {
      const usage = { totalInputTokens: 600, uncachedInputTokens: 600, cacheReadTokens: 0,
        cacheWriteTokens: 0, outputTokens: 4, authoritative: true };
      const bill = { inputTokens: 600, outputTokens: 4 };
      const seen = new Set<number>();
      for (const skew of [-1, 0, 3, 8, 16]) {
        const ready = gate(), release = gate(), controller = new AbortController();
        const bus = createEventBus<AgentEventMap>();
        const ends: AgentEventMap["llm:request_end"][] = [];
        bus.on("llm:request_end", event => { ends.push(event); });
        const task = exerciseSession({
          ...basic, eventBus: bus, abortSignal: controller.signal, maxRetries: 0,
          provider: new MockLLMProvider([{ text: "unused" }]),
          deps: { callLLM: async function* (request) {
            ready.resolve();
            if (skew < 0) await new Promise<void>(resolve =>
              request.abortSignal!.addEventListener("abort", () => resolve(), { once: true }));
            await release.promise;
            if (type === "message_end") yield { type, usage: bill, stopReason: "end_turn" };
            if (type === "usage") yield { type, usage };
            if (type === "error") yield { type, error: Error("closed"), attemptUsage: usage };
          } },
        });
        await Promise.race([ready.promise, task.then(() => { throw Error("no contact"); })]);
        release.resolve();
        for (let i = 0; i < skew; i++) await Promise.resolve();
        controller.abort();
        const { result } = await task;
        expect(result.reason).toBe("aborted");
        expect(ends).toEqual([expect.objectContaining({ usage: result.usage })]);
        expect(result.usage).toEqual(skew < 0 ? { inputTokens: 0, outputTokens: 0 } : bill);
        seen.add(result.usage.inputTokens);
      }
      expect([...seen]).toEqual([0, 600]);
    });

  it("does not release a proposed write before the durable request-end consumer finishes", async () => {
    const entered = gate(), release = gate();
    const bus = createEventBus<AgentEventMap>();
    bus.onAny(async event => {
      if (event === "llm:request_end") { entered.resolve(); await release.promise; }
    });
    const write = vi.fn(async () => ({ content: "written" }));
    const run = exerciseSession({
      ...basic, eventBus: bus,
      provider: new MockLLMProvider([{ toolCalls: calls("write") }, { text: "done" }]),
      tools: [tool("write", write, mutating)],
    });
    await entered.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    const whilePending = write.mock.calls.length;
    release.resolve();
    expect((await run).result.reason).toBe("completed");
    expect(whilePending).toBe(0);
    expect(write).toHaveBeenCalledOnce();
  });

  it("keeps the accepted model charge and blocks the write if request-end delivery fails", async () => {
    const bus = createEventBus<AgentEventMap>({ onError: error => { throw error; } });
    bus.onAny(async event => {
      if (event === "llm:request_end") throw Error("protocol persistence failed");
    });
    const usage = { inputTokens: 17, outputTokens: 4 };
    const write = vi.fn(async () => ({ content: "written" }));
    const { result } = await exerciseSession({
      ...basic, eventBus: bus,
      provider: new MockLLMProvider([{ toolCalls: calls("write"), usage }]),
      tools: [tool("write", write, mutating)],
    });
    expect(result.reason).toBe("error");
    expect(result.usage).toMatchObject(usage);
    expect(write).not.toHaveBeenCalled();
  });

  it("passes live call identities and role handles to independent reads and preserves source order", async () => {
    const provider = new MockLLMProvider([
      { toolCalls: calls("read", "read", "read") },
      { text: "finished" },
    ]);
    const role: LLMRole = {
      model: basic.model,
      provider,
      chat: (r) => provider.chat({ ...r, model: basic.model }),
    };
    const roles = { main: role, light: role, power: role };
    const contexts: ToolExecutionContext[] = [];
    const allStarted = gate();
    let completed!: RunResult;
    const read = tool(
      "read",
      async (_args, ctx) => {
        contexts.push(ctx);
        if (contexts.length === 3) allStarted.resolve();
        await allStarted.promise;
        return {
          content: "published",
          presentation: {
            kind: "file-diff",
            path: "one.ts",
            operation: "modified",
            changeStats: { kind: "exact", addedLines: 1, removedLines: 1 },
            hunks: [],
          },
        };
      },
      { isParallelSafe: true },
    );
    const { yields, result } = await exerciseSession({
      ...basic,
      provider,
      tools: [read],
      llmRoles: roles,
      workingDirectory: process.cwd(),
      report: (out) => {
        completed = out;
      },
    });
    expect(result.reason).toBe("completed");
    expect(new Set(contexts.map((ctx) => ctx.toolCallId)).size).toBe(3);
    for (const ctx of contexts) {
      expect(ctx.llm).toBe(roles);
      expect(ctx.workingDirectory).toBe(process.cwd());
      expect(ctx.abortSignal).toBeInstanceOf(AbortSignal);
      expect(ctx.toolCallId).toBeTruthy();
    }
    expect(yields.filter((e) => e.type === "tool_end").map((e) => e.result.presentation?.kind)).toEqual([
      "file-diff",
      "file-diff",
      "file-diff",
    ]);
    expect(completed.newMessages.map((m) => m.role)).toEqual(["assistant", "user", "assistant"]);
    expect(completed.newMessages[1]?.content).toEqual(
      calls("read", "read", "read").map((call) => ({
        type: "tool_result",
        toolUseId: call.id,
        content: "published",
      })),
    );
    expect(JSON.stringify(provider.calls)).not.toContain("file-diff");
    expect(JSON.stringify(completed.runRecord)).not.toContain("file-diff");
  });

  it("observes a mutation only around its actual entry and rejects the rest of the batch over quota", async () => {
    const order: string[] = [];
    const provider = new MockLLMProvider([{ toolCalls: calls("write", "write") }, { text: "finished" }]);
    const write = tool(
      "write",
      async (_args, ctx) => {
        expect(ctx.llm).toBeUndefined();
        order.push("write");
        return { content: "written" };
      },
      { ...mutating, maxCallsPerTurn: 1 },
    );
    const { result, yields } = await exerciseSession({
      ...basic,
      provider,
      tools: [write],
      toolSideEffectObserver: {
        async start() {
          order.push("before");
          return "receipt";
        },
        async finish(token, outcome) {
          order.push(String(token) + ":" + outcome.status);
        },
      },
    });
    expect(order).toEqual(["before", "write", "receipt:ok"]);
    expect(yields.filter((e) => e.type === "tool_end").map((e) => !!e.result.isError)).toEqual([
      false,
      true,
    ]);
    expect(result.reason).toBe("completed");
  });

  it.each([
    false,
    true,
  ])("keeps a selected exclusive call distinct from the unstarted peer, failed=%s", async (failed) => {
    const provider = new MockLLMProvider([{ toolCalls: calls("read", "control", "write") }]);
    const peer = vi.fn(async () => ({ content: "bad" }));
    const control = tool("control", async () => ({ content: "decided", isError: failed }), {
      ...mutating,
      exclusiveInitialControl: { validateInput: () => undefined },
    });
    let record!: RunResult;
    const { yields, result } = await exerciseSession({
      ...basic,
      provider,
      tools: [tool("read", peer), control, tool("write", peer, mutating)],
      enabledExclusiveControls: new Set(["control"]),
      report: (r) => {
        record = r;
      },
    });
    expect(result.reason).toBe(failed ? "error" : "completed");
    expect(peer).not.toHaveBeenCalled();
    expect(provider.callCount).toBe(1);
    const disposition = { kind: "not-started", reason: "exclusive-control", selectedTool: "control" };
    const ends = yields.filter((e) => e.type === "tool_end");
    expect(ends).toHaveLength(3);
    for (const i of [0, 2]) {
      const name = i === 0 ? "read" : "write";
      const start = yields.find(e => e.type === "tool_start" && e.name === name);
      if (start?.type !== "tool_start") throw Error("missing declared peer");
      const end = ends.find(e => e.name === name);
      expect(end?.id).toBe(start.id);
      expect(end?.result.presentation).toEqual({ ...disposition, toolCallId: start.id });
      expect(record.newMessages[1]!.content[i]).toMatchObject({
        type: "tool_result",
        toolUseId: "call-" + i,
        isError: true,
        disposition,
      });
    }
    expect(JSON.stringify(record.newMessages)).not.toContain("presentation");
  });

  it.each([
    "throw",
    "event",
    "cancel",
    "success",
  ] as const)("reports one request end with known usage only when provided (%s)", async (mode) => {
    const bus = createEventBus<AgentEventMap>();
    const ends: AgentEventMap["llm:request_end"][] = [];
    bus.on("llm:request_end", (entry) => {
      ends.push(entry);
    });
    const ac = new AbortController();
    const peer = vi.fn(async () => ({ content: "bad" }));
    const provider = new MockLLMProvider([{ text: "scripted" }]);
    let record!: RunResult;
    await exerciseSession({
      ...basic,
      eventBus: bus,
      provider,
      abortSignal: ac.signal,
      report: (r) => {
        record = r;
      },
      tools: [tool("write", peer, mutating)],
      deps: {
        callLLM: async function* () {
          yield { type: "message_start" };
          yield { type: "text_delta", text: "partial" };
          if (mode === "success") {
            yield {
              type: "message_end",
              stopReason: "end_turn",
              usage: { inputTokens: 7, outputTokens: 4 },
            };
            return;
          }
          yield { type: "tool_call_start", id: "partial", name: "write" };
          yield { type: "tool_call_delta", id: "partial", argsFragment: "{" };
          if (mode === "cancel") ac.abort();
          else if (mode === "throw") throw Error("transport failure");
          else yield { type: "error", error: Error("provider failure") };
        },
      },
    });
    expect(peer).not.toHaveBeenCalled();
    expect(ends).toHaveLength(1);
    expect(ends[0]!.usageReported).toBe(mode === "success");
    if (mode === "success") expect(record.runRecord.messages.at(-1)?.role).toBe("assistant");
    expect(record.agentResult.reason).toBe(
      mode === "success" ? "completed" : mode === "cancel" ? "aborted" : "error",
    );
    expect(record.newMessages.some((m: Message) => m.content.some((b) => b.type === "tool_use"))).toBe(
      false,
    );
  });
});

it("delivers all letters at a natural close in one request and acknowledges each source once", async () => {
  const letters = ["a", "b"].map((id) => ({
    ...userMessage(id),
    inputIdentity: { id, source: { kind: "conversation" as const, conversationId: id } },
  }));
  const provider = new MockLLMProvider([{ text: "one" }, { text: "two" }]);
  const receipts: string[][] = [];
  const close = vi.fn(async () => {});
  let record!: RunResult;
  await exerciseSession({
    ...basic,
    provider,
    report: (r) => {
      record = r;
    },
    inputPort: {
      async receive({ seen }) {
        receipts.push([...(seen ?? [])]);
        return letters.filter((l) => !seen?.includes(l.inputIdentity.id));
      },
      close,
    },
  });
  expect(receipts).toEqual([[], ["a", "b"]]);
  expect(close).toHaveBeenCalledOnce();
  expect(provider.calls).toHaveLength(2);
  expect(provider.calls[1]?.messages.at(-1)?.content.map((b) => (b.type === "text" ? b.text : ""))).toEqual(
    ["a", "b"].map((id) => '<input-source kind="conversation" id="' + id + '" />\n' + id),
  );
  expect(record.newMessages.slice(1, 3)).toEqual(letters);
  expect(record.engineTerminal?.unconsumedInputIds).toEqual([]);
});

it("uses each response's own invocation for progress and history when a protocol id repeats", async () => {
  const provider = new MockLLMProvider([
    { toolCalls: calls("read") }, { toolCalls: calls("read") }, { text: "finished" },
  ]);
  let order = 0, completed!: RunResult;
  const { yields } = await exerciseSession({
    ...basic, provider, report: out => { completed = out; },
    tools: [tool("read", async () => ({ content: "result-" + ++order }))],
  });
  const starts = yields.filter(e => e.type === "tool_start").map(e => e.id);
  expect(new Set(starts).size).toBe(2);
  expect(yields.filter(e => e.type === "tool_end").map(e => e.id)).toEqual(starts);
  expect(deriveToolCalls(completed.runRecord.messages).map(t => t.result)).toEqual(["result-1", "result-2"]);
  const uses = completed.newMessages.flatMap(m => m.content.filter(c => c.type === "tool_use"));
  expect(uses.map(t => t.id)).toEqual(["call-0", "call-0"]);
  const sent = provider.calls.at(-1)!.messages.flatMap(m => m.content.filter(c => c.type === "tool_result"));
  expect(sent.map(t => t.content)).toEqual(["result-1", "result-2"]);
});

it.each([false, true])("keeps material text contiguous only in the outgoing view, marked=%s", async marked => {
  const content: Message["content"] = [
    { type: "text", text: "L" },
    { type: "text", text: "X", ...(marked && { material: { kind: "file" as const, name: "f", byteSize: 1 } }) },
    { type: "text", text: "R" },
  ];
  const provider = new MockLLMProvider([{ text: "done" }]);
  let completed!: RunResult;
  await exerciseSession({ ...basic, provider, messages: [{ role: "user", content }], report: out => { completed = out; } });
  expect(provider.calls[0]!.messages[0]!.content).toEqual(marked ? [{ type: "text", text: "LXR" }] : content);
  expect(completed.runRecord.messages[0]!.content).toEqual(content);
});

it("marks a clipped live progress frame while handing off the original committed message", async () => {
  const text = "a".repeat(40000) + "end";
  const provider = new MockLLMProvider([{ text }]);
  let completed!: RunResult;
  const { yields } = await exerciseSession({
    ...basic, provider, report: value => { completed = value; },
    deps: { callLLM: async function* () {
      yield { type: "text_delta", text };
      yield { type: "message_end", stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } };
    } },
  });
  expect(yields.some(e => e.type === "progress_gap")).toBe(true);
  expect(completed.runRecord.messages.at(-1)!.content).toEqual([{ type: "text", text }]);
});

it.each(["same", "conflict", "error", "distinct"])("delivers one model reading and unique contributions (%s)", async mode => {
  const bus = createEventBus<AgentEventMap>();
  const ends: AgentEventMap["llm:request_end"][] = [];
  const parts: string[] = [];
  bus.on("llm:request_end", event => { ends.push(event); });
  bus.on("llm:stream_event", frame => { if (frame.type === "text_delta") parts.push(frame.text); });
  const { result } = await exerciseSession({ ...basic, eventBus: bus, maxRetries: 0,
    provider: new MockLLMProvider([{ text: "unused" }]), deps: { callLLM: async function* () {
      yield { type: "message_start", frameSeq: 0 };
      yield { type: "text_delta", text: "a", frameSeq: 1 };
      yield { type: "text_delta", text: "a", frameSeq: mode === "distinct" ? 2 : 1 };
      const end = { type: "message_end", stopReason: "end_turn", frameSeq: 3, usage: { inputTokens: 7, outputTokens: 3 } } as const;
      yield end;
      if (mode === "same") yield { ...end };
      if (mode === "conflict") yield { ...end, usage: { inputTokens: 601, outputTokens: 3 } };
      if (mode === "error") yield { type: "error", error: Error("late"), frameSeq: 4, attemptUsage: {
        totalInputTokens: 601, uncachedInputTokens: 501, cacheReadTokens: 100, cacheWriteTokens: 0,
        outputTokens: 3, authoritative: true } };
    } },
  });
  const ok = mode === "same" || mode === "distinct";
  expect(result.reason === "completed").toBe(ok);
  expect(parts).toEqual(mode === "distinct" ? ["a", "a"] : ["a"]);
  expect(ends).toHaveLength(1);
  expect(ends[0]?.usageReported).toBe(ok);
  expect(ends[0]?.usage).toEqual(result.usage);
  expect(result.usage.totalInputTokens ?? result.usage.inputTokens).toBe(ok ? 7 : 601);
});

it.each(["enabled", "denied", "connection-denied"] as const)(
  "respects the resolved image grant at the session boundary (%s)", async mode => {
    const provider = new MockLLMProvider([{ text: "seen" }]);
    if (mode === "connection-denied")
      Object.assign(provider, { modelInputCapabilities: { [basic.model]: { images: false } } });
    const image = { type: "image", source: { type: "base64", mediaType: "image/png", data: "YWJj" } } as const;
    const { result } = await exerciseSession({ ...basic, provider,
      messages: [{ role: "user", content: [image] }],
      inputCapabilities: { images: mode !== "denied" }, contextWindow: 16_000,
    });
    expect(result.reason).toBe(mode === "enabled" ? "completed" : "error");
    expect(provider.calls).toHaveLength(mode === "enabled" ? 1 : 0);
    if (mode === "enabled") expect(provider.calls[0]!.messages[0]!.content).toContainEqual(image);
  });
