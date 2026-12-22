import { expect, it, vi } from "vitest";
import { createContextTransformPipeline } from "../strategies.js";
import { createAgentEngine, MemoryJournal, type EngineLimits, type ModelStreamFrame } from "../index.js";

const target = { provider: "mock", endpoint: "local", protocol: "openai-responses", authDomain: "a", model: "m" };
const key = { sourceIndex: 0, providerCallId: "pending" };

it("an empty opening fragment still reserves its named block's position", async () => {
  const engine = createAgentEngine({ modelPort: { canContinue: () => false, async *stream() {
    yield { type: "text_delta", blockId: "a", text: "" };
    yield { type: "text_delta", blockId: "b", text: "B" };
    yield { type: "text_delta", blockId: "a", text: "A" };
    yield { type: "turn_end", stopReason: "end_turn" };
  } } });
  const handle = await engine.open("empty", { target, input: "test" }, "i");
  let text = "";
  for await (const { event } of engine.observe(handle)) if (event.type === "text_delta") text += event.text;
  expect(text).toBe("AB");
  expect((await handle.waitForTerminal()).finalOutputText).toBe("AB");
});

it.each(["indexed", "named"] as const)("streams only the stable text while a later %s block is open", async shape => {
  let release!: () => void, received!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const prefix = new Promise<void>(resolve => { received = resolve; });
  const block = (i: number) => shape === "indexed" ? { outputIndex: i } : { blockId: "part-" + i };
  const engine = createAgentEngine({ modelPort: {
    canContinue: () => false,
    async *stream() {
      yield { type: "text_delta", ...block(0), text: "x", frameSeq: 1 };
      yield { type: "text_delta", ...block(1), text: "z", frameSeq: 2 };
      yield { type: "text_delta", ...block(0), text: "y", frameSeq: 3 };
      await wait;
      yield { type: "turn_end", stopReason: "end_turn", frameSeq: 4 };
    },
  } });
  const handle = await engine.open("ordered", { target, input: "test" }, "i");
  let body = "";
  const observe = (async () => {
    for await (const { event } of engine.observe(handle)) if (event.type === "text_delta") {
      expect(event.offset).toBe(body.length);
      body += event.text;
      if (body.includes("y")) received();
    }
  })();
  try {
    await prefix;
    expect(body).toBe("xy");
  } finally { release(); await observe; }
  expect(body).toBe("xyz");
  expect(await handle.waitForTerminal()).toMatchObject({ status: "completed", finalOutputText: "xyz" });
});

it.each([0, 1])("does not repeat a delivered but unclosed try at cap %d", async cap => {
  const journal = new MemoryJournal();
  let release!: () => void, entered!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const active = new Promise<void>(resolve => { entered = resolve; });
  const calls: string[] = [];
  const open = () => createAgentEngine({ journal, modelPort: {
    canContinue: () => false,
    async *stream({ attemptId }): AsyncGenerator<ModelStreamFrame> {
      calls.push(attemptId);
      if (cap && calls.length === 1) {
        yield { type: "stream_error", error: new Error("limited"), status: 429, retryable: true, retryAfterMs: 2 };
        return;
      }
      yield { type: "text_delta", text: "delivered" };
      entered();
      await wait;
      yield { type: "turn_end", stopReason: "end_turn" };
    },
  } });
  const original = await open().open("r", { target, input: "x", limits: { deadlineMs: 5000, maxModelRetriesPerStep: cap } }, "i");
  try {
    await active;
    const next = await open().resume("r");
    release();
    const t = await next.waitForTerminal();
    expect(t.status).toBe("limit_exceeded");
    expect(t.usage.authoritative).toBe(false);
    expect(calls).toHaveLength(cap + 1);
    await original.waitForTerminal();
  } finally { release(); }
}, 10_000);

it.each(["resume", "cancel"])("keeps the same backoff and retry budget across two claims (%s)", async mode => {
  const journal = new MemoryJournal();
  const calls: number[] = [];
  const open = () => createAgentEngine({ journal, modelPort: {
    canContinue: () => false,
    async *stream(): AsyncGenerator<ModelStreamFrame> {
      calls.push(Date.now());
      yield { type: "stream_error", error: new Error("limited"), status: 429, retryable: true, retryAfterMs: 600,
        usage: { totalInputTokens: 3, uncachedInputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 2, authoritative: false } };
    },
  } });
  const first = await open().open("r", { target, input: "x", limits: { deadlineMs: 5_000, maxModelRetriesPerStep: 1 } }, "i");
  await vi.waitFor(async () => {
    expect((await journal.snapshot("r"))?.facts.some(f => f.type === "budget_updated" && f.retry?.used === 1)).toBe(true);
  });
  const second = await open().resume("r");
  const peer = open();
  const third = await peer.resume("r");
  expect(calls).toHaveLength(1);
  if (mode === "cancel") await peer.submit(third, "stop", { type: "cancel" });
  const terminal = await third.waitForTerminal();
  if (mode === "resume") {
    expect(calls).toHaveLength(2);
    expect(calls[1]! - calls[0]!).toBeGreaterThanOrEqual(600);
    expect(terminal.usage).toMatchObject({ totalInputTokens: 6, outputTokens: 4, authoritative: false });
  } else {
    expect(terminal.status).toBe("cancelled");
    expect(calls).toHaveLength(1);
  }
  await Promise.all([first.waitForTerminal(), second.waitForTerminal()]);
});

it.each(["control", "summarize", "meter"])("binds compaction to journal revocations without a policy callback (%s)", async stage => {
  let count = 0;
  const revoke = async () => {
    await engine.submit("r", "stop", { type: "revoke_permission", toolName: "noop" });
  };
  const engine = createAgentEngine({ modelPort: {
    canContinue: () => false,
    async countInputTokensUpperBound(request) {
      if (stage === "meter" && request.attemptId.endsWith(":compaction-check")) await revoke();
      return 300;
    },
    async *stream(request): AsyncGenerator<ModelStreamFrame> {
      if (++count <= 2) {
        yield { type: "tool_call_start", name: "noop", ...key };
        yield { type: "tool_call_delta", argsFragment: "{}", ...key };
        yield { type: "tool_call_end", ...key };
        yield { type: "turn_end", stopReason: "tool_use" };
      } else if (count === 3) {
        yield { type: "stream_error", error: new Error("context_length_exceeded"), contextOverflow: true, retryable: false };
      } else {
        expect(JSON.stringify(request.messages)).toContain("history-summary");
        yield { type: "turn_end", stopReason: "end_turn" };
      }
    },
  } });
  const handle = await engine.open("r", {
    target: { ...target, contextWindow: 512 }, input: "go", maxOutputTokens: 1,
    tools: [{ name: "noop", version: "1", schema: { type: "object" }, effectClass: "pure_read",
      conflictDomain: "fixture", execute: async () => "ok" }],
    governance: { policyGate: { authorize: () => ({ decision: "allow", policyRev: "constant" }) } },
    contextTransform: createContextTransformPipeline({ summarizeOnOverflow: async () => {
      if (stage === "summarize") await revoke();
      return "history-summary";
    } }),
  }, "input");
  const result = await handle.waitForTerminal();
  expect(result.status).toBe(stage === "control" ? "completed" : "limit_exceeded");
  expect(count).toBe(stage === "control" ? 4 : 3);
  const snapshot = await handle.getSnapshot();
  expect(snapshot!.items.some(item => item.kind === "compaction_checkpoint")).toBe(stage === "control");
});

it.each(["first", "partial", "empty", "bytes", "frames", "index", "negative"])(
  "stops an unfinished stream before mutation (%s)", async mode => {
    const execute = vi.fn(async () => "unexpected");
    let stopped = false, aborted = false, requests = 0;
    const limits: EngineLimits = { modelIdleTimeoutMs: mode === "empty" ? 90 : 150,
      maxModelStreamBytes: 2048, maxModelStreamFrames: 50 };
    const engine = createAgentEngine({ modelPort: {
      canContinue: () => false,
      async *stream({ abortSignal }): AsyncGenerator<ModelStreamFrame> {
        requests++;
        const wait = new Promise<void>(resolve => {
          abortSignal.addEventListener("abort", () => { aborted = true; resolve(); }, { once: true });
        });
        try {
          if (mode === "first") return await wait;
          yield { type: "tool_call_start", name: "change", ...key, sourceIndex:
            mode === "index" ? Number.MAX_SAFE_INTEGER : mode === "negative" ? -1 : 0 };
          yield { type: "tool_call_delta", ...key, argsFragment: "{}" };
          yield { type: "tool_call_end", ...key };
          if (mode === "empty") {
            for (let n = 0; n < 20 && !aborted; n++) {
              await new Promise(resolve => setTimeout(resolve, 16));
              yield { type: "text_delta", text: "" };
            }
          } else if (mode === "frames") {
            for (let n = 0; n < 60; n++) yield { type: "turn_start", frameSeq: 5 };
          } else if (mode === "bytes") {
            yield { type: "text_delta", text: "文".repeat(800) };
          } else await wait;
          yield { type: "turn_end", stopReason: "tool_use" };
        } finally { stopped = true; }
      },
    } });
    const terminal = await engine.run({ target, input: "test", limits,
      tools: [{ name: "change", schema: { type: "object" }, effectClass: "external", execute }] });
    expect(requests).toBe(1);
    expect(execute).not.toHaveBeenCalled();
    expect(aborted).toBe(true);
    await vi.waitFor(() => expect(stopped).toBe(true));
    expect(terminal.status).toBe(mode === "negative" ? "failed" : "limit_exceeded");
    if (["first", "partial", "empty"].includes(mode)) expect(terminal.error?.code).toBe("deadline_exceeded");
  },
);

it("does not let a child disable its parent's idle limit", async () => {
  const e = createAgentEngine({ modelPort: { canContinue: () => false, async *stream({ abortSignal }) {
    await new Promise<void>(resolve => abortSignal.addEventListener("abort", () => resolve(), { once: true }));
  } } });
  const parent = await e.open("p", { target, input: "root", limits: { modelIdleTimeoutMs: 350 } }, "i");
  const child = await e.spawnSubRun!("p", { runId: "child", input: "work", limits: { modelIdleTimeoutMs: 0 } }, "ic");
  expect((await child.getSnapshot())?.persistedSpec?.limits?.modelIdleTimeoutMs).toBe(350);
  expect((await parent.waitForTerminal()).status).toBe("limit_exceeded");
  expect(["cancelled", "limit_exceeded"]).toContain((await child.waitForTerminal()).status);
});

it.each(["open-first", "open-last", "same-sequence", "second-terminal"])(
  "pairs complete calls and never dispatches mutations across %s", async mode => {
    const execute = vi.fn(async () => "unexpected");
    let attempts = 0;
    const engine = createAgentEngine({ modelPort: {
      canContinue: () => true,
      async *stream(request): AsyncGenerator<ModelStreamFrame> {
        if (attempts++) {
          expect(request.continuationToken).toBeUndefined();
          yield { type: "turn_end", stopReason: "end_turn" };
          return;
        }
        for (let i = 0; i < 2; i++) {
          const call = { sourceIndex: i, providerCallId: "id" + i };
          yield { type: "tool_call_start", name: "change", ...call };
          const partial = mode === (i ? "open-last" : "open-first");
          yield { type: "tool_call_delta", ...call, argsFragment: partial ? "{" : "{}" };
          if (!partial) yield { type: "tool_call_end", ...call };
        }
        if (mode === "second-terminal") yield { type: "turn_end", stopReason: "max_tokens", frameSeq: 8 };
        if (mode === "same-sequence") yield { type: "turn_end", stopReason: "tool_use", frameSeq: 9 };
        yield { type: "turn_end", stopReason: "tool_use", frameSeq: 9, responseId: "unsafe" };
      },
    } });
    const terminal = await engine.run({ target, input: "open",
      tools: [{ name: "change", schema: { type: "object" }, effectClass: "external", execute }] });
    expect(execute).not.toHaveBeenCalled();
    expect(terminal.settlements.map(s => s.providerCallId)).toEqual(
      mode === "open-first" ? ["id1"] : mode === "open-last" ? ["id0"] : ["id0", "id1"]);
    expect(terminal.settlements.every(s => s.status === "cancelled")).toBe(true);
  });

it.each(["end_turn", "stop_sequence", "incomplete", "content_filter", "max_tokens", "tool_use"] as const)(
  "does not commit an incomplete text-only %s as the final answer", async stopReason => {
    const engine = createAgentEngine({ modelPort: {
      canContinue: () => false,
      async *stream() {
        yield { type: "text_delta", text: "untrusted candidate", frameSeq: 0 };
        yield { type: "turn_end", stopReason, frameSeq: 1 };
      },
    } });
    const result = await engine.run({ target, input: "go" });
    expect(result.status).toBe(stopReason === "end_turn" || stopReason === "stop_sequence" ? "completed" : "failed");
  });

it.each(["same", "signature", "new index", "slot collision"])(
  "does not start an early read from contradictory block replay or a displaced call end (%s)", async mode => {
    const execute = vi.fn(async () => "evidence");
    let attempts = 0;
    const engine = createAgentEngine({ modelPort: {
      canContinue: () => false,
      async *stream(): AsyncGenerator<ModelStreamFrame> {
        if (++attempts > 1) { yield { type: "turn_end", stopReason: "end_turn" }; return; }
        const block = { type: "reasoning" as const, origin: target, signature: "first" };
        const reasoning = { type: "reasoning_end", block, outputIndex: 0, frameSeq: 0 } as const;
        yield reasoning;
        if (mode === "signature") block.signature = "other";
        yield reasoning;
        yield { type: "tool_call_start", ...key, name: "read", outputIndex: mode === "slot collision" ? 0 : 1 };
        yield { type: "tool_call_delta", ...key, argsFragment: "{}", outputIndex: 1 };
        yield { type: "tool_call_end", ...key, outputIndex: mode === "new index" ? 2 : 1 };
        await new Promise<void>(resolve => setImmediate(resolve));
        yield { type: "turn_end", stopReason: "tool_use" };
      },
    } });
    const result = await engine.run({ input: "go", target,
      tools: [{ name: "read", effectClass: "pure_read", schema: { type: "object" }, execute }] });
    expect(execute).toHaveBeenCalledTimes(mode === "same" ? 1 : 0);
    if (mode === "same") expect(result.status).toBe("completed");
    else {
      expect(result.settlements.every(s => !s.executionStarted)).toBe(true);
      if (mode === "new index") expect(result.settlements).toMatchObject([{ providerCallId: "pending", status: "cancelled" }]);
    }
  });
