import { createTempDir } from "@zhixing-ai/test-utils";
import { expect, it, vi } from "vitest";
import {
  createAgentEngine, DefaultPolicyGate, FileTransactionalJournal, InMemoryBudgetLease, MemoryJournal, rootBudgetCoordStreamId,
  type BudgetLease, type EngineToolSpec, type ModelPort, type ModelStreamFrame,
} from "../durable.js";

const target = { provider: "fixture", endpoint: "local", model: "m", authDomain: "test", protocol: "openai-responses" };
const spec = { target, input: "go", maxOutputTokens: 2 };
const base = { version: "1", schema: { type: "object" }, effectClass: "external", conflictDomain: "test" } as const;
const usage = { totalInputTokens: 3, uncachedInputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0,
  outputTokens: 2, authoritative: true };
const end = { type: "turn_end", stopReason: "end_turn", usage } as const;
const close = { ...end, stopReason: "tool_use" } as const;
const append = { type: "append_input", parts: [{ type: "text", text: "later-note" }] } as const;
const done: ModelPort = { canContinue: () => false, async *stream() { yield end; } };

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

function* call(name: string, sourceIndex = 0, hold = false): Generator<ModelStreamFrame> {
  const key = { sourceIndex, providerCallId: "id-" + sourceIndex };
  yield { type: "tool_call_start", name, ...key };
  yield { type: "tool_call_delta", argsFragment: "{}", ...key };
  yield { type: "tool_call_end", ...key, ...(hold && { release: "after_turn" as const }) };
}

it.each(["cancel", "revoke_permission"] as const)("runs %s immediately after the active admission", async type => {
  const journal = new MemoryJournal(), inFlight = gate(), first = gate(), blocked = gate(), finish = gate();
  const write = journal.append.bind(journal);
  vi.spyOn(journal, "append").mockImplementation(async (...args) => {
    if (args[3].some(e => e.kind === "fact" && e.event.type === "input_accepted" && e.event.commandId === "a")) {
      first.release();
      await blocked.wait;
    }
    return write(...args);
  });
  const engine = createAgentEngine({ journal, modelPort: { ...done,
    async *stream() { inFlight.release(); await finish.wait; yield end; },
  } });
  const handle = await engine.open("r", spec, "input");
  try {
    await inFlight.wait;
    const a = engine.submit("r", "a", append);
    await first.wait;
    const more = ["b", "c"].map(id => engine.submit("r", id, append));
    const control = engine.submit("r", "stop", type === "cancel" ? { type } : { type, toolName: "read" });
    blocked.release();
    await Promise.all([a, ...more, control]);
    const order = (await handle.getSnapshot())!.facts.flatMap(f =>
      ["input_accepted", "cancel_accepted", "permission_revoked"].includes(f.type) && "commandId" in f ? [f.commandId] : []);
    expect(order).toEqual(["a", "stop", "b", "c"]);
  } finally { blocked.release(); finish.release(); }
  expect((await handle.waitForTerminal()).status).toBe(type === "cancel" ? "cancelled" : "completed");
});

it.each(["memory", "file"])("retains a closed reply and digest across a peer and pruning (%s)", async mode => {
  const rootDir = mode === "file" ? await createTempDir("closed-receipt") : undefined;
  const memory = new MemoryJournal();
  const open = () => rootDir ? new FileTransactionalJournal({ rootDir }) : memory;
  const create = () => createAgentEngine({ journal: open(), modelPort: done });
  const owner = create(), peer = create();
  const terminal = await (await owner.open("r", spec, "i")).waitForTerminal();
  const result = { runId: "r", commandId: "late", status: "run_closed", terminalSeq: terminal.terminalSeq };
  expect(await peer.submit("r", "late", append)).toEqual(result);
  const stored = (await open().read("r", 0)).find(r => r.entry.kind === "command_receipt" && r.entry.commandId === "late");
  expect(stored?.entry).toMatchObject({ receipt: result });
  if (rootDir) await new FileTransactionalJournal({ rootDir }).compactRun("r");
  else memory.pruneClosedRuns(0);
  for (const reader of [owner, peer, create()]) {
    await expect(reader.submit("r", "late", { ...append, type: "steer" })).rejects.toMatchObject({ code: "idempotency_conflict" });
    expect(await reader.submit("r", "late", append)).toEqual(result);
  }
});

it.each(["direct", "same", "peer", "compact"])("keeps append outside an interrupted attempt's retry (%s)", async mode => {
  const rootDir = mode === "compact" ? await createTempDir("retry-append") : undefined;
  const journal = rootDir ? new FileTransactionalJournal({ rootDir }) : new MemoryJournal();
  const start = gate(), allow = gate(), paying = gate(), paid = gate(), charges = new Set<string>();
  const inputs: [string, boolean][] = [];
  const account = new InMemoryBudgetLease();
  const budgetLease: BudgetLease = {
    authorityId: "payer", snapshot: () => account.snapshot(), releaseUndelivered() {},
    reserve: () => ({ granted: true, reservedTokens: 5 }),
    async settle({ attemptId }) {
      if (charges.has(attemptId)) return;
      charges.add(attemptId);
      if (charges.size === 1) { paying.release(); await paid.wait; }
    },
  };
  const governance = { budgetLease };
  const port: ModelPort = { ...done, countInputTokensUpperBound: () => 3, async *stream(req) {
    inputs.push([req.attemptId.split(":step-").at(-1)!, JSON.stringify(req.messages).includes("later-note")]);
    if (inputs.length === 1) {
      start.release();
      await allow.wait;
      yield { type: "stream_error", error: Error("limited"), retryable: true, status: 429,
        retryAfterMs: 15, usage: { ...usage, authoritative: false } };
    } else yield end;
  } };
  const owner = createAgentEngine({ journal, modelPort: port });
  let handle = await owner.open("r", { ...spec, governance, limits: { maxModelRetriesPerStep: 1 } }, "input");
  try {
    await start.wait;
    expect((await owner.submit("r", "X", append)).status).toBe("accepted_in_run");
    allow.release();
    await paying.wait;
    expect((await handle.getSnapshot())?.facts.find(f => f.type === "budget_updated" && f.retry)).toMatchObject({
      retry: { step: 1, used: 1 },
    });
    if (journal instanceof FileTransactionalJournal) await journal.compactRun("r");
    if (mode !== "direct") {
      const reader = mode === "same" ? owner : createAgentEngine({
        journal: rootDir ? new FileTransactionalJournal({ rootDir }) : journal, modelPort: port,
      });
      handle = await reader.resume("r", { governance });
    }
  } finally { allow.release(); paid.release(); }
  expect((await handle.waitForTerminal()).status).toBe("completed");
  expect(inputs).toEqual([["1:try-0", false], ["1:try-1", false], ["2:try-0", true]]);
  expect(charges.size).toBe(3);
  expect((await handle.getSnapshot())?.items.filter(i => i.kind === "user_input" && i.commandId === "X"))
    .toMatchObject([{ seenAtStep: 2 }]);
});

it.each(["tool_use", "content_filter", "incomplete", "max_tokens"] as const)(
  "admits the deferred read from the actual %s frame on both sides of a claim", async stopReason => {
    for (const replace of [false, true]) {
      const journal = new MemoryJournal(), atCut = gate(), proceed = gate(), calls: string[] = [];
      const execute = vi.fn(async () => "ok");
      const tools = [{ ...base, name: "read", effectClass: "pure_read" as const, execute }];
      const write = journal.append.bind(journal);
      let reached = false;
      vi.spyOn(journal, "append").mockImplementation(async (...args) => {
        const receipt = await write(...args);
        if (replace && !reached && args[3].some(e => e.kind === "in_flight_turn" && e.state?.budgetSettled)) {
          reached = true;
          atCut.release();
          await proceed.wait;
        }
        return receipt;
      });
      const port: ModelPort = { ...done, async *stream({ priorToolActivity }) {
        if (calls.push(priorToolActivity!) === 1) {
          yield* call("read", 0, true);
          yield { ...close, stopReason };
        } else yield end;
      } };
      const fresh = () => createAgentEngine({ journal, modelPort: port });
      let handle = await fresh().open("r", { ...spec, tools }, "i");
      if (replace) {
        try {
          await atCut.wait;
          expect((await journal.snapshot("r"))?.inFlightTurn).toMatchObject({ stopReason, assistantBlocks: [{ release: "after_turn" }] });
          handle = await fresh().resume("r", { tools });
        } finally { proceed.release(); }
      }
      const terminal = await handle.waitForTerminal();
      const normal = stopReason === "tool_use";
      expect(terminal.status).toBe("completed");
      expect(terminal.settlements).toMatchObject([normal ? { status: "ok" } :
        { status: "cancelled", notStartedReason: "truncated_before_turn_end" }]);
      expect(execute).toHaveBeenCalledTimes(normal ? 1 : 0);
      expect(calls).toEqual(["none", normal ? "started" : "none"]);
    }
  });

it.each(["a", "b"])("publishes a ready result while %s is blocked and pairs in source order", async slow => {
  const held = gate(), journal = new MemoryJournal(), quick = slow === "a" ? "b" : "a";
  const tools = ["a", "b"].map(name => ({
    ...base, name, effectClass: "pure_read" as const, resolveResources: () => ["test:" + name],
    async execute() { if (name === slow) await held.wait; return name; },
  }));
  const model: string[][] = [];
  const engine = createAgentEngine({ journal, modelPort: { ...done, async *stream({ messages }) {
    model.push(messages.flatMap(m => m.blocks.flatMap(b => b.type === "tool_result" ? [b.toolName] : [])));
    if (model.length === 1) { yield* call("a"); yield* call("b", 1); yield close; } else yield end;
  } } });
  const handle = await engine.open("r", { ...spec, tools }, "i");
  try {
    await vi.waitFor(async () => {
      const facts = (await journal.snapshot("r"))!.facts;
      expect(facts.filter(f => f.type === "tool_settled")).toMatchObject([{ settlement: { toolName: quick }, atMs: expect.any(Number) }]);
      expect(facts.some(f => f.type === "turn_committed")).toBe(false);
    });
  } finally { held.release(); }
  const terminal = await handle.waitForTerminal();
  expect(model).toEqual([[], ["a", "b"]]);
  expect(terminal.settlements.map(r => r.toolName)).toEqual(["a", "b"]);
  const seen: string[] = [];
  for await (const { event } of engine.observe(handle, 0)) {
    if (event.type === "tool_dispatched") expect(event).toMatchObject({ args: {}, atMs: expect.any(Number),
      providerCallId: "id-" + (event.toolName === "a" ? 0 : 1) });
    if (event.type === "tool_settled") seen.push(event.settlement.toolName);
    if (event.type === "turn_committed") seen.push("paired-" + event.step);
  }
  expect(seen).toEqual([quick, slow, "paired-1"]);
});

it.each(["normal", "absent", "lost", "query", "unknown", "cancel"])(
  "settles the accepted job from the original evidence when publishing its wait (%s)", async mode => {
    const rootDir = await createTempDir("wait-commit"), journal = new FileTransactionalJournal({ rootDir });
    const write = journal.append.bind(journal);
    let failed = false, requests = 0, reached = false;
    vi.spyOn(journal, "append").mockImplementation(async (...args) => {
      if (!reached && args[3].some(e => e.kind === "parked_state" && e.state)) {
        reached = true;
        if (mode !== "normal") {
          failed = true;
          if (mode === "lost") await write(...args);
          throw Object.assign(Error("wait unavailable"), { code: "EIO" });
        }
      }
      return write(...args);
    });
    const engine = createAgentEngine({ journal, autoResumeParked: false, modelPort: { ...done,
      async *stream() {
        if (requests++ === 0) { yield* call("job"); yield close; }
        else yield end;
      },
    } });
    const stop = vi.fn(async () => ({ writerStopped: true }));
    const reconcile = vi.fn(async (_key: string) => mode === "query" ? {
      state: "committed" as const, writerStopped: true, outcome: { kind: "completed" as const, content: "confirmed" },
    } : { state: "unknown" as const });
    const starts: string[] = [];
    const tools: EngineToolSpec[] = [{
      ...base, name: "job", executionMode: "background_job", resolveResources: () => ["test:a"], reconcile,
      async execute(_, ctx) {
        starts.push(ctx.callKey);
        if (!["unknown", "query"].includes(mode)) {
          await engine.submit("r", "done", { type: "external_job_result", callKey: ctx.callKey, jobId: "j",
            outcome: { kind: "completed", content: "confirmed" }, writerStopped: true });
        }
        if (mode === "cancel") await engine.submit("r", "stop", { type: "cancel" });
        return { kind: "accepted", jobId: "j", ownerEpoch: ctx.writerEpoch, targetResources: ["test:a"],
          deadlineMs: Date.now() + 30000, ...(mode !== "unknown" && { controlHandle: { cancel: stop } }) };
      },
    }];
    let handle = await engine.open("r", { ...spec, tools }, "i");
    for await (const { event } of engine.observe(handle)) {
      if (event.type === "run_terminal") break;
      if (event.type === "run_parked" && (await handle.getSnapshot())?.parked) {
        handle = await engine.resume("r", { tools });
        break;
      }
    }
    const result = await handle.waitForTerminal();
    expect(reached).toBe(mode !== "cancel");
    expect(failed).toBe(!["normal", "cancel"].includes(mode));
    expect(starts).toHaveLength(1);
    expect(result.status).toBe(mode === "unknown" ? "uncertain" : mode === "cancel" ? "cancelled" : "completed");
    expect(requests).toBe(mode === "unknown" || mode === "cancel" ? 1 : 2);
    expect(stop).not.toHaveBeenCalled();
    expect(result.settlements).toMatchObject([{ callKey: starts[0], ...(mode === "unknown"
      ? { status: "uncertain" } : { status: "ok", content: [{ text: "confirmed" }] }) }]);
    expect(result.unconfirmedEffects).toHaveLength(mode === "unknown" ? 1 : 0);
    const rows = (await journal.read("r")).map(r => r.entry);
    expect(rows.filter(e => e.kind === "notification_consumed")).toHaveLength(["query", "unknown"].includes(mode) ? 0 : 1);
    expect(rows.filter(e => e.kind === "fact" && e.event.type === "tool_settled")).toHaveLength(1);
    if (mode === "query") expect(reconcile.mock.calls).toEqual([["j"]]);
    expect(await journal.listUnverifiedWritersInDomain("test")).toHaveLength(mode === "unknown" ? 1 : 0);
  }, 15000);

it.each([false, true])("reconnects only the verified parent and its original foreground child (cancel=%s)", async cancel => {
  const rootDir = await createTempDir("reconnect"), journal = new FileTransactionalJournal({ rootDir });
  const calls = new Map<string, number>();
  const modelPort: ModelPort = { ...done, async *stream({ runId }) {
    const step = (calls.get(runId) ?? 0) + 1;
    calls.set(runId, step);
    if (step === 1) { yield* call(runId === "p" ? "delegate" : "write"); yield close; }
    else { yield { type: "text_delta", text: "ok" }; yield end; }
  } };
  const delegate = vi.fn(async () => ({ kind: "delegate" as const, allowedTools: ["write"], input: "edit" }));
  const write = vi.fn(async () => "done");
  const tools: EngineToolSpec[] = [
    { ...base, name: "delegate", executionMode: "foreground", execute: delegate },
    { ...base, name: "write", execute: write },
  ];
  const governance = { policyGate: new DefaultPolicyGate({
    allowedTools: ["write", "delegate"], approvalRequiredTools: ["write"],
  }) };
  const fresh = () => createAgentEngine({ modelPort, journal: new FileTransactionalJournal({ rootDir }), autoResumeParked: false });
  const first = fresh();
  await first.open("p", { ...spec, tools, governance, limits: { deadlineMs: 25000 } }, "origin");
  await vi.waitFor(async () => expect((await journal.snapshot("p"))?.parked).toBe(true), { timeout: 10000 });
  const parent = (await journal.snapshot("p"))!, childId = parent.facts.find(f => f.type === "subrun_spawned")!.childRunId;
  const child = (await journal.snapshot(childId))!;
  expect(child.parked).toBe(true);
  const owner = fresh();
  await expect(owner.resume("p", { reconnect: { inputId: "wrong" } })).rejects.toThrow();
  await expect(owner.resume("p", { reconnect: { inputId: "origin", cancelOnly: true } })).rejects.toThrow();
  expect((await journal.snapshot("p"))?.writerEpoch).toBe(parent.writerEpoch);
  if (cancel) await owner.submit("p", "stop", { type: "cancel" });
  else await owner.submit(childId, "approve", { type: "approval_decision",
    requestId: child.pendingApprovals![0]!.ticket.requestId, approved: true });
  const handle = await owner.resume("p", { ...(!cancel && { tools, governance }), reconnect: { inputId: "origin", cancelOnly: cancel } });
  const result = await handle.waitForTerminal();
  expect(result.status).toBe(cancel ? "cancelled" : "completed");
  expect((await journal.snapshot(childId))?.terminal?.status).toBe(result.status);
  expect(result.unconfirmedEffects).toEqual([]);
  expect(delegate).toHaveBeenCalledOnce();
  expect(write).toHaveBeenCalledTimes(cancel ? 0 : 1);
  expect([...calls.entries()]).toEqual([["p", cancel ? 1 : 2], [childId, cancel ? 1 : 2]]);
}, 30000);

it.each(["private", "memory", "file"])("delegates three scopes concurrently while the same real target stays exclusive (%s)", async mode => {
  const journal = mode === "file" ? new FileTransactionalJournal({ rootDir: await createTempDir("children") })
    : mode === "memory" ? new MemoryJournal() : undefined;
  const children = new Set<string>(), release = gate(), entered = gate(), holdWrite = gate();
  const modelPort: ModelPort = { ...done, async *stream({ runId, messages }) {
    if (messages.some(m => m.blocks.some(b => b.type === "tool_result"))) { yield end; return; }
    if (runId === "p") for (let n = 0; n < 3; n++) yield* call("delegate", n);
    else {
      children.add(runId);
      await release.wait;
      yield* call("write");
    }
    yield close;
  } };
  let active = 0, max = 0;
  const writes = vi.fn(async () => {
    max = Math.max(max, ++active);
    entered.release();
    await holdWrite.wait;
    active--;
    return "ok";
  });
  const tools: EngineToolSpec[] = [
    { ...base, name: "delegate", executionMode: "foreground",
      execute: async () => ({ kind: "delegate", input: "work", allowedTools: ["write"] }) },
    { ...base, name: "write", resolveResources: () => ["test:a"], execute: writes },
  ];
  const owner = createAgentEngine({ modelPort, journal });
  const handle = await owner.open("p", { ...spec, tools, limits: { maxConcurrentTools: 4, maxActiveSubRuns: 4 } }, "input");
  try {
    await vi.waitFor(() => expect(children.size).toBe(3), { timeout: 6000 });
    release.release();
    await entered.wait;
  } finally { holdWrite.release(); release.release(); }
  expect((await handle.waitForTerminal()).status).toBe("completed");
  expect(writes).toHaveBeenCalledTimes(3);
  expect(max).toBe(1);
}, 20000);

it.each(["memory", "file"])("makes the first shared charge recoverable on both wide and narrow journal ports (%s)", async mode => {
  for (const joint of [true, false]) {
    const store = mode === "memory" ? new MemoryJournal() :
      new FileTransactionalJournal({ rootDir: await createTempDir("charge-order") });
    const coord = { coordinationId: rootBudgetCoordStreamId("pool") };
    const order: unknown[] = [];
    const observe = async (method: string) => {
      if (order.length) return;
      const snapshot = await store.snapshot(coord);
      const current = Object.values(snapshot?.coordinationState?.attempts ?? {})[0];
      if (current?.status === "settled") {
        const run = await store.snapshot("r");
        order.push({ method, amount: current.actualTokens, turn: run?.inFlightTurn });
      }
    };
    const journal = new Proxy(store, { get(object, key) {
      const value = Reflect.get(object, key);
      if (!joint && key === "commitMultiRun") return undefined;
      if (key === "append" || key === "commitMultiRun") return async (...args: unknown[]) => {
        const result = await value.apply(object, args);
        if (key === "commitMultiRun" || typeof args[0] !== "string") await observe(key);
        return result;
      };
      return typeof value === "function" ? value.bind(object) : value;
    } });
    const sent: string[] = [];
    const owner = createAgentEngine({ journal, modelPort: { ...done, countInputTokensUpperBound: () => 3,
      async *stream({ attemptId }) { sent.push(attemptId); yield { ...end, usage: { ...usage, outputTokens: 0 } }; },
    } });
    const budgetLease = new InMemoryBudgetLease({ leaseId: "pool", maxTotalTokens: 10 });
    const result = await (await owner.open("r", { ...spec, governance: { budgetLease } }, "i")).waitForTerminal();
    expect(sent).toHaveLength(1);
    expect(result.status).toBe("completed");
    expect(order).toMatchObject([{ method: joint ? "commitMultiRun" : "append", amount: 3,
      turn: { attemptId: sent[0], stopReason: "end_turn", step: 1, usage: { totalInputTokens: 3 } } }]);
  }
});

it.each(["settled", "in-flight"])("preserves pre-tail read activity across a claim (%s)", async mode => {
  const journal = new MemoryJournal(), entered = gate(), release = gate(), tail = gate(), activity: string[] = [];
  const execute = vi.fn(async () => { entered.release(); if (mode === "in-flight") await release.wait; return "read"; });
  const tools: EngineToolSpec[] = [{ ...base, effectClass: "pure_read", name: "read", execute }];
  const modelPort: ModelPort = { ...done, async *stream({ priorToolActivity }) {
    if (activity.push(priorToolActivity!) === 1) {
      yield* call("read");
      await tail.wait;
      yield close;
    } else yield end;
  } };
  const original = createAgentEngine({ journal, modelPort });
  const handle = await original.open("r", { ...spec, tools }, "i");
  try {
    await entered.wait;
    if (mode === "settled") await vi.waitFor(async () =>
      expect((await handle.getSnapshot())?.facts.some(f => f.type === "tool_settled")).toBe(true));
    expect((await handle.getSnapshot())?.inFlightTurn).toBeUndefined();
    const claimed = await createAgentEngine({ journal, modelPort }).resume("r", { tools });
    const terminal = await claimed.waitForTerminal();
    expect(terminal.status).toBe("completed");
    expect(terminal.settlements).toHaveLength(1);
    expect(activity).toEqual(["none", mode === "settled" ? "started" : "unknown"]);
    expect(execute).toHaveBeenCalledTimes(1);
  } finally { release.release(); tail.release(); }
});

it("adopts a job receipt submitted during cold reconciliation before stopping the writer", async () => {
  const rootDir = await createTempDir("job-late-proof"), journal = new FileTransactionalJournal({ rootDir });
  const inspect = gate(), finish = gate();
  let calls = 0, key = "";
  const modelPort: ModelPort = { ...done, async *stream() {
    if (!calls++) { yield* call("job"); yield close; } else yield end;
  } };
  const stop = vi.fn(async () => ({ writerStopped: true }));
  const tools: EngineToolSpec[] = [{
    ...base, executionMode: "background_job", name: "job", resolveResources: () => ["test:a"],
    async execute(_, ctx) {
      key = ctx.callKey;
      return { kind: "accepted", ownerEpoch: ctx.writerEpoch, jobId: "j", targetResources: ["test:a"],
        deadlineMs: Date.now() + 30000, controlHandle: { cancel: stop } };
    },
    async reconcile(id) {
      expect(id).toBe("j");
      inspect.release();
      await finish.wait;
      return { state: "running", jobId: "j", controlHandle: { cancel: stop } };
    },
  }];
  const owner = createAgentEngine({ modelPort, journal, autoResumeParked: false });
  await owner.open("r", { ...spec, tools }, "i");
  await vi.waitFor(async () => expect((await journal.snapshot("r"))?.parked).toBe(true), { timeout: 5000 });
  const peer = createAgentEngine({ modelPort, journal: new FileTransactionalJournal({ rootDir }), autoResumeParked: false });
  const handle = await peer.resume("r", { tools });
  try {
    await inspect.wait;
    await owner.submit("r", "done", { type: "external_job_result", callKey: key, jobId: "j",
      outcome: { kind: "completed", content: "done" }, writerStopped: true });
    await owner.submit("r", "cancel", { type: "cancel" });
  } finally { finish.release(); }
  const result = await handle.waitForTerminal();
  expect(result.status).toBe("cancelled");
  expect(result.settlements).toMatchObject([{ status: "ok", callKey: key }]);
  expect(stop).not.toHaveBeenCalled();
  expect(calls).toBe(1);
  const log = await journal.read("r");
  expect(log.filter(row => row.entry.kind === "notification_consumed")).toHaveLength(1);
}, 20000);

it.each([5, 8])("meters %i before a blocked payer and slow read can let another 5 through", async amount => {
  const journal = new MemoryJournal(), reading = gate(), contacted = gate(), release = gate();
  const charges: string[] = [], requests: string[] = [];
  const budgetLease: BudgetLease = {
    authorityId: "shared",
    snapshot: () => ({ maxTotalTokens: 10, hardBudget: true, consumedTokens: 0, consumedCostMicros: 0,
      reservedPendingTokens: 0, reservedPendingCostMicros: 0 }),
    reserve: () => ({ granted: true, reservedTokens: 5 }),
    async settle(request) {
      charges.push(request.attemptId);
      if (request.runId === "first") { contacted.release(); await release.wait; }
    },
    releaseUndelivered() {},
  };
  const engine = createAgentEngine({ journal, modelPort: { ...done, countInputTokensUpperBound: () => 3,
    async *stream({ runId }) {
      requests.push(runId);
      if (runId === "first" && requests.length === 1) {
        yield* call("read");
        await reading.wait;
        yield { ...close, usage: { ...usage, totalInputTokens: amount - 2, uncachedInputTokens: amount - 2 } };
      } else yield end;
    },
  } });
  const tools: EngineToolSpec[] = [{ ...base, name: "read", effectClass: "pure_read",
    async execute() { reading.release(); await release.wait; return "done"; },
  }];
  const open = (id: string) => engine.open(id, { ...spec, tools, governance: { budgetLease } }, "i");
  const first = await open("first");
  try {
    await contacted.wait;
    const cut = await first.getSnapshot();
    expect(cut?.inFlightTurn).toMatchObject({ step: 1, stopReason: "tool_use" });
    expect(cut!.facts.some(f => f.type === "tool_settled")).toBe(false);
    const second = await (await open("second")).waitForTerminal();
    expect(requests).toEqual(amount === 8 ? ["first"] : ["first", "second"]);
    expect(second.status).toBe(amount === 8 ? "limit_exceeded" : "completed");
  } finally {
    await engine.submit("first", "stop", { type: "cancel" });
    release.release();
    await first.waitForTerminal();
  }
  expect(charges).toHaveLength(amount === 8 ? 1 : 2);
});
