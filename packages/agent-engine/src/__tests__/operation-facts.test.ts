import { createTempDir } from "@zhixing-ai/test-utils";
import { expect, it, vi } from "vitest";
import {
  createAgentEngine, DefaultPolicyGate, FileTransactionalJournal, MemoryJournal, ResourceLockCoordinator,
  type EngineToolSpec, type JournalRecord, type ModelPort, type ModelStreamFrame, type PolicyGate,
} from "../durable.js";
import { createCodeModeOrchestrationStrategy } from "../strategies.js";

const target = { provider: "test", endpoint: "local", authDomain: "test", protocol: "openai-responses", model: "m" };
const base = { name: "save", schema: { type: "object" }, version: "1", effectClass: "external",
  conflictDomain: "docs", resolveResources: () => ["docs:A"] } as const;
function latch() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { open, wait };
}

function firstTurn(names = [base.name] as string[], nested = false) {
  const requests: string[] = [];
  const modelPort: ModelPort = {
    canContinue: () => false,
    async *stream(request): AsyncIterable<ModelStreamFrame> {
      requests.push(request.attemptId);
      if (requests.length > 1) return yield { type: "turn_end", stopReason: "end_turn" };
      for (const [sourceIndex, name] of (nested ? ["run_tool_batch"] : names).entries()) {
        const id = { sourceIndex, providerCallId: String(sourceIndex) };
        const args = nested ? { calls: names.map(name => ({ name, args: {} })) } : {};
        yield { type: "tool_call_start", ...id, name };
        yield { type: "tool_call_delta", ...id, argsFragment: JSON.stringify(args) };
        yield { type: "tool_call_end", ...id };
      }
      yield { type: "turn_end", stopReason: "tool_use" };
    },
  };
  return { modelPort, requests };
}

it.each(["unavailable", "moved", "no authority", "entered", "ok"])(
  "counts actual business entry after adapter preparation: %s", async cut => {
    const journal = new MemoryJournal(), { modelPort } = firstTurn();
    const admit = journal.admitStart.bind(journal);
    let prepared = false, started = 0;
    journal.admitStart = (request, begin) => {
      if (prepared && request.kind === "tool" && cut === "no authority") throw Error("unavailable");
      return admit(request, begin);
    };
    const tool: EngineToolSpec = {
      ...base,
      resolveResources() {
        if (prepared && cut === "unavailable") throw Error("unavailable");
        return [prepared && cut === "moved" ? "docs:B" : "docs:A"];
      },
      async execute(_, ctx) {
        await Promise.resolve();
        prepared = true;
        return ctx.atStart!(async () => {
          started++;
          if (cut === "entered") throw Error("unavailable");
          return "done";
        });
      },
    };
    const engine = createAgentEngine({ journal, modelPort });
    const result = await (await engine.open("r", { target, input: "save", tools: [tool] }, "i")).waitForTerminal();
    const entered = cut === "entered" || cut === "ok";
    expect(prepared).toBe(true);
    expect(started).toBe(entered ? 1 : 0);
    expect(result.settlements[0]?.executionStarted).toBe(entered ? true : undefined);
    expect(result.settlements[0]?.notStartedReason).toBe(entered ? undefined :
      cut === "moved" ? "resource_identity_changed" : "dispatch_failed");
    expect(result.unconfirmedEffects).toHaveLength(cut === "entered" ? 1 : 0);
    expect(await journal.listUnverifiedWritersInDomain("docs")).toHaveLength(cut === "entered" ? 1 : 0);
  },
);

it.each(["version", "capability", "durability", "mode", "same"])("holds the step declaration across a catalog change: %s", async change => {
  const { modelPort } = firstTurn();
  const starts = vi.fn(async () => "ok");
  const initial: EngineToolSpec = { ...base, execute: starts };
  const next: EngineToolSpec = { ...initial,
    ...(change === "version" && { version: "2" }), ...(change === "mode" && { executionMode: "background_job" }),
    ...(change === "capability" && { supportsIdempotentReplay: true }),
    ...(change === "durability" && { durabilityRequirement: "durable_journal_required" }),
  };
  const engine = createAgentEngine({ modelPort });
  const policyGate = { async authorize() {
    await engine.updateToolCatalog!("r", [next], "two");
    return { decision: "allow" as const, policyRev: "one" };
  } };
  const result = await (await engine.open("r", { target, input: "save", tools: [initial], governance: { policyGate } }, "i")).waitForTerminal();
  expect(starts).toHaveBeenCalledTimes(change === "same" ? 1 : 0);
  expect(result.settlements[0]?.notStartedReason).toBe(change === "same" ? undefined : "tool_changed");
});

it.each(["inFlightTurn", "pendingTerminalAfterTurn"] as const)("uses retained facts for a missing %s projection", async missing => {
  const journal = new MemoryJournal(), entered = latch(), release = latch();
  const append = journal.append.bind(journal);
  journal.append = async (...args) => {
    const result = await append(...args);
    if (args[2] === 1 && args[3].some(row => missing === "inFlightTurn"
      ? row.kind === "in_flight_turn" && row.state?.budgetSettled : row.kind === "pending_terminal_after_turn" && row.state)) {
      entered.open();
      await release.wait;
    }
    return result;
  };
  const responses: string[] = [];
  const modelPort: ModelPort = { canContinue: () => false, async *stream(req) {
    responses.push(req.attemptId);
    yield { type: "text_delta", text: responses.length === 1 ? "original" : "extra" };
    yield { type: "turn_end", stopReason: "end_turn" };
  } };
  const first = await createAgentEngine({ modelPort, journal }).open("r", { target, input: "x" }, "i");
  const terminal = first.waitForTerminal();
  try {
    await entered.wait;
    const read = journal.snapshot.bind(journal);
    expect((await read("r", { checkpoint: true }))?.[missing]).toBeTruthy();
    journal.snapshot = async (...args) => {
      const view = await read(...args);
      if (!view) return;
      const { [missing]: _omitted, ...rest } = view;
      return rest;
    };
    const receiver = await createAgentEngine({ modelPort, journal }).resume("r");
    expect((await receiver.waitForTerminal()).finalOutputText).toBe("original");
    expect(responses).toHaveLength(1);
  } finally { release.open(); await terminal; }
});

it.each([false, true])("requires idempotence at the original dispatch before replay, original=%s", async idempotent => {
  const entered = latch(), release = latch();
  const journal = new MemoryJournal();
  const { modelPort } = firstTurn();
  const starts: string[] = [];
  const old: EngineToolSpec = {
    ...base, supportsIdempotentReplay: idempotent,
    async execute(_, ctx) {
      starts.push(ctx.effectIdempotencyKey);
      entered.open();
      await release.wait;
      throw Object.assign(Error("lost reply"), { writerStopped: true });
    },
  };
  const queried: string[] = [];
  const replacement: EngineToolSpec = {
    ...base, supportsIdempotentReplay: true, async reconcile(key) { queried.push(key); return { state: "unknown" }; },
    async execute(_, ctx) { starts.push(ctx.effectIdempotencyKey); return "new"; },
  };
  const owner = createAgentEngine({ modelPort, journal });
  const first = await owner.open("r", { target, tools: [old], input: "write", catalogRev: "one" }, "i");
  const stopped = first.waitForTerminal().catch(() => undefined);
  try {
    await entered.wait;
    await owner.updateToolCatalog!("r", [replacement], "two");
    const peer = createAgentEngine({ journal, modelPort });
    const resumed = await peer.resume("r", { tools: [replacement] });
    // A displaced in-process writer still holds its physical lease until it leaves.
    release.open();
    const result = await resumed.waitForTerminal();
    expect(queried).toEqual([result.settlements[0]!.callKey]);
    expect(starts).toHaveLength(idempotent ? 2 : 1);
    expect(new Set(starts).size).toBe(1);
    expect(result.status).toBe(idempotent ? "completed" : "uncertain");
    expect(result.unconfirmedEffects).toHaveLength(idempotent ? 0 : 1);
    if (idempotent) expect(await journal.listUnverifiedWritersInDomain("docs")).toHaveLength(0);
  } finally { release.open(); await stopped; }
});

it.each(["unchanged", "replacement", "other target", "extra target", "missing resolver"])("queries only the original job binding after pruning: %s", async mode => {
  const rootDir = await createTempDir("job-owner");
  const journal = new FileTransactionalJournal({ rootDir });
  const { modelPort } = firstTurn();
  const owner = createAgentEngine({ journal, modelPort, autoResumeParked: false });
  const original: EngineToolSpec = { ...base, executionMode: "background_job",
    async execute(_, ctx) { return { kind: "accepted", jobId: "1", ownerEpoch: ctx.writerEpoch,
      targetResources: ["docs:A"], deadlineMs: Date.now() + 30000 }; },
  };
  const queries: string[] = [];
  const next: EngineToolSpec = { ...original,
    ...(mode === "replacement" && { version: "2", conflictDomain: "other" }),
    resolveResources: mode === "missing resolver" ? undefined
      : () => mode === "other target" ? ["docs:B"] : mode === "extra target" ? ["docs:A", "docs:B"] : ["docs:A"],
    async reconcile(key) {
      queries.push(key);
      return { state: "committed", writerStopped: true, jobId: key, outcome: { kind: "completed", content: "ok" } };
    },
  };
  await owner.open("r", { target, input: "edit", tools: [original] }, "i");
  await vi.waitFor(() => expect(owner.getActiveDriverCount!()).toBe(0), { timeout: 5000 });
  expect((await journal.getParkedState("r"))?.pendingExternalJobs[0]?.jobId).toBe("1");
  await owner.updateToolCatalog!("r", [next], "two");
  await journal.compactRun("r");
  const peer = createAgentEngine({ journal: new FileTransactionalJournal({ rootDir }), modelPort, autoResumeParked: false });
  const end = await (await peer.resume("r", { tools: [next] })).waitForTerminal();
  expect(queries).toEqual(mode === "unchanged" ? ["1"] : []);
  expect(end.status).toBe(mode === "unchanged" ? "completed" : "uncertain");
  expect(await journal.listUnverifiedWritersInDomain("docs")).toHaveLength(mode === "unchanged" ? 0 : 1);
});

it.each([false, true])("releases a live job's target only on effective exclusion, epoch fence=%s", async fenced => {
  const journal = new FileTransactionalJournal({ rootDir: await createTempDir("job-fence") });
  const lockCoordinator = new ResourceLockCoordinator();
  const { modelPort } = firstTurn();
  const engine = createAgentEngine({ journal, lockCoordinator, modelPort, autoResumeParked: false });
  const tool: EngineToolSpec = { ...base, executionMode: "background_job",
    async execute(_, ctx) { return { kind: "accepted", jobId: "1", ownerEpoch: ctx.writerEpoch,
      targetResources: ["docs:A"], finalCommitEpochFenced: fenced, deadlineMs: Date.now() + 30000 }; },
  };
  await engine.open("r", { target, input: "job", tools: [tool] }, "i");
  await vi.waitFor(() => expect(engine.getActiveDriverCount!()).toBe(0), { timeout: 5000 });
  const { callKey } = (await journal.getParkedState("r"))!.pendingExternalJobs[0]!;
  const before = (await journal.snapshot("r", { checkpoint: true }))!;
  const permit = before.checkpoint!.intentStates[callKey]!.dispatchPermit;
  const verify = () => journal.createFenceVerifier().verify({ runId: "r", callKey, dispatchPermit: permit, writerEpoch: 1 });
  await verify();
  expect(lockCoordinator.activeHoldCount).toBe(1);
  expect(await journal.isWriterVerifiedTerminated("r", callKey)).toBe(false);
  expect(await journal.listUnverifiedWritersInDomain("docs")).toHaveLength(1);
  await journal.claimRun("r", 2);
  await expect(verify()).rejects.toThrow();
  await journal.compactRun("r");
  expect(await journal.isWriterVerifiedTerminated("r", callKey)).toBe(fenced);
  expect(await journal.listUnverifiedWritersInDomain("docs")).toHaveLength(fenced ? 0 : 1);
  await engine.submit("r", "receipt", { type: "external_job_result", callKey, jobId: "1",
    outcome: { kind: "completed", content: "done" }, writerStopped: true });
  await (await engine.resume("r", { tools: [tool] })).waitForTerminal();
  await vi.waitFor(() => expect(lockCoordinator.activeHoldCount).toBe(0));
});

it.each([false, true])("applies a terminating job receipt before the next admission, nested=%s", async nested => {
  const journal = new FileTransactionalJournal({ rootDir: await createTempDir("job-confirmed") });
  const { modelPort, requests } = firstTurn(["save", "later"], nested);
  const policyGate = new DefaultPolicyGate({ allowedTools: ["save", "later", "run_tool_batch"], terminateAfterTools: ["save"] });
  const engine = createAgentEngine({ journal, modelPort });
  let starts = 0;
  const tools: EngineToolSpec[] = [{ ...base, executionMode: "background_job", async execute(_, ctx) {
    starts++;
    const deadlineMs = Date.now() + 5000;
    await engine.submit("r", "result", { type: "external_job_result", callKey: ctx.callKey, jobId: "early",
      outcome: { kind: "completed", content: "failed", isError: true }, writerStopped: true });
    return { kind: "accepted", jobId: "early", ownerEpoch: ctx.writerEpoch, deadlineMs, targetResources: ["docs:A"] };
  } }, { ...base, name: "later", resolveResources: () => ["docs:B"], async execute() { starts++; return "bad"; } }];
  const handle = await engine.open("r", { target, input: "save", tools, governance: { policyGate },
    ...(nested && { toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate }) }),
    limits: { maxConcurrentTools: 1, deadlineMs: 10000 } }, "i");
  const end = await handle.waitForTerminal();
  expect(starts).toBe(1);
  expect(requests).toHaveLength(1);
  expect(end.status).toBe("failed");
  expect(end.settlements[0]).toMatchObject({ triggeredTerminateAfterCall: true, terminateCallFailed: true });
  expect((await journal.read("r")).filter(row => row.entry.kind === "notification_consumed" &&
    row.entry.commandId === "result")).toHaveLength(1);
});

it.each(["locate", "lock", "execute", "default"])("bounds active tool work at %s", async mode => {
  const lockCoordinator = new ResourceLockCoordinator();
  const { modelPort } = firstTurn();
  const ready = latch(), release = latch();
  const holder = mode === "lock" ? await lockCoordinator.acquire(["docs:A"], "write") : undefined;
  const effect = vi.fn(async () => { ready.open(); await release.wait; return "read"; });
  const tool: EngineToolSpec = { ...base, effectClass: "pure_read", execute: effect,
    ...(mode === "default" ? {} : { timeoutMs: 50 }),
    async resolveResources() { if (mode === "locate" || mode === "lock") ready.open();
      if (mode === "locate") await release.wait; return ["docs:A"]; },
  };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    const engine = createAgentEngine({ lockCoordinator, modelPort });
    const h = await engine.open("r", { target, input: "go", tools: [tool] }, "i");
    await ready.wait;
    await vi.advanceTimersByTimeAsync(150);
    if (mode === "lock" || mode === "default") {
      expect(engine.getActiveDriverCount!()).toBe(1);
      await vi.advanceTimersByTimeAsync(60000);
    }
    const end = await h.waitForTerminal();
    expect(effect).toHaveBeenCalledTimes(mode === "execute" || mode === "default" ? 1 : 0);
    expect(end.settlements[0]?.status).toBe(mode === "execute" || mode === "default" ? "error" : "cancelled");
    if (holder) expect(end.settlements[0]?.notStartedReason).toBe("tool_timeout");
    expect(lockCoordinator.activeHoldCount).toBe(holder ? 1 : 0);
  } finally { holder?.release(); release.open(); vi.useRealTimers(); }
});

it.each(["missing", "thrown", "edited", "recheck", "unchanged"])("retains the required version through approval: %s", async cut => {
  const starts = vi.fn(async () => "done");
  const { modelPort } = firstTurn();
  let inspections = 0;
  const tool: EngineToolSpec = { ...base, supportsCasPrecondition: true, execute: starts,
    resolveResources: args => [args.other ? "docs:B" : "docs:A"],
    inspectResourceVersion(args) {
      inspections++;
      if (cut === "missing") return;
      if (cut === "thrown" || args.other || (cut === "recheck" && inspections > 1)) throw Error("unavailable");
      return "v1";
    },
  };
  const engine = createAgentEngine({ modelPort });
  const policyGate: PolicyGate = { authorize: c => ({
    decision: "require_approval", policyRev: "1", ticket: { ...c, requestId: "ticket",
      deadlineMs: Date.now() + 30000, requiresCrossRestartDurability: false },
  }) };
  const run = await engine.open("r", { target, input: "x", tools: [tool], governance: { policyGate } }, "i");
  for await (const { event } of engine.observe(run)) {
    if (event.type === "approval_requested") await engine.submit(run, "yes", {
      type: "approval_decision", requestId: event.ticket.requestId, approved: true,
      ...(cut === "edited" && { editedArgs: { other: true } }),
    });
    if (event.type === "run_terminal") break;
  }
  const result = await run.waitForTerminal();
  expect(inspections).toBeGreaterThan(0);
  expect(starts).toHaveBeenCalledTimes(cut === "unchanged" ? 1 : 0);
  expect(result.settlements[0]?.notStartedReason).toBe(cut === "unchanged" ? undefined : "resource_version_changed");
});

it.each(["append", "multi", "within", "digest", "bad payload", "unhashable"])("publishes no prefix of a rejected memory transaction (%s)", async mode => {
  const journal = new MemoryJournal();
  const intent = { kind: "dispatch_intent", callKey: "stable", toolName: "save", argsDigest: "a", sourceIndex: 0,
    targetResources: ["docs:A"], conflictDomain: "docs", writerLiveness: "alive", effectOutcome: "pending",
    effectIdempotencyKey: "once" } as const;
  const note = { kind: "canonical", item: { kind: "context_delta", key: "d", value: "1", digest: "d", seq: 1 } } as const;
  const before = () => Promise.all(["a", "b"].map(id => journal.snapshot(id, { checkpoint: true })));
  for (const runId of ["a", "b"]) await journal.openRun({ runId, writerEpoch: 1, inputId: "i", payloadDigest: "p" });
  await journal.append("b", 0, 1, [intent]);
  const snap = await before();
  const entries: JournalRecord["entry"][] = mode === "bad payload" ? [{ ...note, item: { ...note.item, value: (() => 1) as never } }]
    : mode === "digest" ? [{ ...intent, argsDigest: "other" }]
    : mode === "unhashable" ? [{ kind: "coordination_state", doc: { invalid: 1n }, confirmOutcome: true }]
    : mode === "within" ? [{ ...intent, callKey: "new" }, { ...intent, callKey: "new", sourceIndex: 1 }] : [{ ...intent, sourceIndex: 1 }];
  await expect(mode === "append" ? journal.append("b", 1, 1, [note, ...entries]) : journal.commitMultiRun([
    { runId: "a", expectedVersion: 0, writerEpoch: 1, entries: [note] },
    { runId: "b", expectedVersion: 1, writerEpoch: 1, entries },
  ])).rejects.toThrow();
  expect(await before()).toEqual(snap);
});

it.each(["unchanged", "shifted", "expanded", "new handle", "early receipt", "query fence"])(
  "binds the interrupting lookup to the original job before parking: %s", async mode => {
    const journal = new FileTransactionalJournal({ rootDir: await createTempDir("active-job") });
    const { modelPort } = firstTurn(["save", "hold"]);
    const engine = createAgentEngine({ modelPort, journal, autoResumeParked: false });
    const hold = latch(), release = latch();
    const lookups: string[] = [];
    const stop = vi.fn(async () => undefined);
    const reattached = vi.fn(async () => ({ writerStopped: true }));
    let live = ["docs:A"], starts = 0;
    const tools: EngineToolSpec[] = [
      { ...base, executionMode: "background_job", resolveResources: () => live,
        async execute(_, ctx) {
          starts++;
          return { kind: "accepted", ownerEpoch: ctx.writerEpoch, targetResources: ["docs:A"],
            jobId: "1", deadlineMs: Date.now() + 30000,
            ...(mode !== "new handle" && { controlHandle: { cancel: stop } }) };
        },
        async reconcile(jobId) {
          lookups.push(live.join(",") + ":" + jobId);
          if (mode === "new handle") return { state: "running", jobId, controlHandle: { cancel: reattached } };
          if (mode === "query fence") return { state: "running", jobId, finalCommitEpochFenced: true };
          return { state: "committed", jobId, writerStopped: true, outcome: { kind: "completed", content: "confirmed" } };
        } },
      { ...base, name: "hold", effectClass: "pure_read", resolveResources: () => ["docs:C"],
        async execute() { hold.open(); await release.wait; return "ok"; } },
    ];
    const h = await engine.open("r", { target, tools, input: "save", limits: { deadlineMs: 12000 } }, "i");
    try {
      await hold.wait;
      const head = await vi.waitFor(async () => {
        const state = await journal.snapshot("r", { checkpoint: true });
        const intent = Object.values(state!.checkpoint!.intentStates).find(s => s.jobId === "1");
        expect(intent?.acceptedJob?.targetResources).toEqual(["docs:A"]);
        expect(state!.parked).toBe(false);
        return intent!;
      }, { timeout: 5000 });
      if (mode === "early receipt") await engine.submit(h, "done", { type: "external_job_result",
        callKey: head.callKey, jobId: "1", outcome: { kind: "completed", content: "original" }, writerStopped: true });
      if (mode === "shifted" || mode === "early receipt") live = ["docs:B"];
      if (mode === "expanded") live = ["docs:A", "docs:B"];
      await engine.submit(h, "stop", { type: "cancel" });
      release.open();
      const end = await h.waitForTerminal();
      const inspect = ["unchanged", "new handle", "query fence"].includes(mode);
      const known = mode === "unchanged" || mode === "early receipt";
      const excluded = known || mode === "new handle";
      expect(lookups).toEqual(inspect ? ["docs:A:1"] : []);
      expect(starts).toBe(1);
      expect(stop).toHaveBeenCalledTimes(excluded ? 0 : 1);
      expect(reattached).toHaveBeenCalledTimes(mode === "new handle" ? 1 : 0);
      expect(end.status).toBe(known ? "cancelled" : "uncertain");
      expect(end.unconfirmedEffects).toHaveLength(known ? 0 : 1);
      expect(end.settlements[0]).toMatchObject({ callKey: head.callKey, executionStarted: true, status: known ? "ok" : "uncertain" });
      expect(await journal.listUnverifiedWritersInDomain("docs")).toHaveLength(excluded ? 0 : 1);
      if (mode === "query fence")
        expect((await journal.snapshot("r", { checkpoint: true }))!.checkpoint!.intentStates[head.callKey]?.finalCommitEpochFenced).toBe(true);
    } finally { release.open(); }
  }, 15000,
);

it.each(["ack", "cancel", "throw", "lost", "late throw", "late cancel"] as const)(
  "uses final-write protection only after the original permit expires: %s", async mode => {
    const rootDir = await createTempDir("writer-evidence"), journal = new FileTransactionalJournal({ rootDir });
    const { modelPort } = firstTurn(["save", "hold"]);
    const owner = createAgentEngine({ journal, modelPort, autoResumeParked: false });
    const hold = latch(), release = latch(), late = latch(), entered = latch();
    const thrown = mode.includes("throw") || mode === "lost";
    const protectedWrite = mode !== "ack" && mode !== "lost";
    const stop = vi.fn(async () => {
      if (mode === "late cancel") await late.wait;
      return mode === "ack" ? undefined : { finalCommitEpochFenced: true };
    });
    const tools: EngineToolSpec[] = [
      { ...base, executionMode: "background_job", timeoutMs: mode === "late throw" ? 120 : undefined,
        async execute(_, ctx) {
          entered.open();
          if (mode === "late throw") await late.wait;
          if (thrown) throw Object.assign(Error("unconfirmed"), { finalCommitEpochFenced: protectedWrite });
          return { kind: "accepted", ownerEpoch: ctx.writerEpoch, targetResources: ["docs:A"],
            jobId: "one", deadlineMs: Date.now() + 30000, controlHandle: { cancel: stop } };
        } },
      { ...base, name: "hold", effectClass: "pure_read", resolveResources: () => ["docs:C"],
        async execute() { hold.open(); await release.wait; return "ok"; } },
    ];
    const h = await owner.open("r", { target, tools, input: "save", limits: { deadlineMs: 15000 } }, "i");
    const original = h.waitForTerminal().catch(() => undefined);
    try {
      await Promise.race([Promise.all([hold.wait, entered.wait]), original.then(() => {
        throw Error("The driver did not reach both business entries.");
      })]);
      const intent = await vi.waitFor(async () => {
        const state = await journal.snapshot("r", { checkpoint: true });
        const sent = Object.values(state!.checkpoint!.intentStates).find(s => s.toolName === "save");
        expect(thrown ? sent?.effectOutcome : sent?.jobId).toBe(thrown ? "uncertain" : "one");
        return sent!;
      }, { timeout: 5000 });
      const { callKey, dispatchPermit, writerEpoch } = intent;
      const check = () => journal.createFenceVerifier().verify({ runId: "r", callKey, writerEpoch, dispatchPermit });
      await check();
      expect(await journal.isWriterVerifiedTerminated("r", callKey)).toBe(false);
      expect(await journal.listUnverifiedWritersInDomain("docs")).toHaveLength(1);
      await owner.submit(h, "cancel", { type: "cancel" });
      const peer = createAgentEngine({ journal: new FileTransactionalJournal({ rootDir }), modelPort, autoResumeParked: false });
      const resumed = await peer.resume("r", { tools });
      release.open();
      const terminal = await resumed.waitForTerminal();
      await original;
      await expect(check()).rejects.toThrow();
      expect(terminal.status).toBe("uncertain");
      expect(terminal.unconfirmedEffects.map(s => s.callKey)).toEqual([callKey]);
      if (mode.startsWith("late")) expect(await journal.isWriterVerifiedTerminated("r", callKey)).toBe(false);
      late.open();
      if (!thrown) await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce(), { timeout: 5000 });
      const cold = new FileTransactionalJournal({ rootDir });
      await vi.waitFor(async () => expect(await cold.isWriterVerifiedTerminated("r", callKey)).toBe(protectedWrite), { timeout: 5000 });
      await cold.compactRun("r");
      expect(await cold.listUnverifiedWritersInDomain("docs")).toHaveLength(protectedWrite ? 0 : 1);
      expect((await cold.snapshot("r"))?.terminal).toEqual(terminal);
    } finally { late.open(); release.open(); await original; }
  }, 20000,
);

it.each(["accept", "query", "throw", "none", "late fence", "late stop", "late handle", "late wrong id",
  "found job", "other proof", "early stop", "during stop", "after stop", "inline", "stopped throw"] as const)(
  "retains evidence if a peer claims before its original publication: %s", async source => {
    const rootDir = await createTempDir("proof-publication");
    const journal = new FileTransactionalJournal({ rootDir });
    const peerStore = new FileTransactionalJournal({ rootDir });
    const { modelPort } = firstTurn();
    const owner = createAgentEngine({ journal, modelPort, autoResumeParked: false });
    const peer = createAgentEngine({ journal: peerStore, modelPort, autoResumeParked: false });
    const held = latch(), release = latch();
    const original = journal.append.bind(journal);
    let key: string | undefined, starts = 0, issued = "";
    const late = source.startsWith("late");
    const stopped = latch();
    const accepted = source.endsWith(" stop") && !late;
    let submitted: string | undefined;
    const discovered = source === "found job" || source === "other proof";
    const excluded = source !== "none" && source !== "late wrong id" && source !== "other proof";
    const cancel = vi.fn(async () => ({ writerStopped: true }));
    journal.append = async (...args) => {
      const update = args[3].find(e => e.kind === "writer_state_update" &&
        (source === "none" || accepted || source === "inline" || source === "stopped throw" || discovered || e.finalCommitEpochFenced));
      if (args[2] === 1 && !key && update?.kind === "writer_state_update") {
        key = update.callKey;
        submitted = update.writerLiveness;
        held.open();
        await release.wait;
      }
      return original(...args);
    };
    const tools: EngineToolSpec[] = [{ ...base, executionMode: "background_job",
      async execute(_, ctx) {
        starts++;
        issued = ctx.callKey;
        if (source === "inline") return "done";
        if (source === "stopped throw") throw Object.assign(Error("lost"), { writerStopped: true });
        if (source === "early stop") stopped.open();
        if (source === "throw") throw Object.assign(Error("lost"), { finalCommitEpochFenced: true });
        return { kind: "accepted", ownerEpoch: ctx.writerEpoch, targetResources: ["docs:A"], jobId: "one",
          ...(accepted && { controlHandle: { onSettled: stopped.wait } }),
          deadlineMs: Date.now() + (source === "query" || late ? -1 : 30000), finalCommitEpochFenced: source === "accept" };
      },
      async reconcile(jobId) {
        if (discovered && jobId === issued) return { state: "committed", jobId: "one", writerStopped: false,
          outcome: { kind: "completed", content: "recorded" } };
        if (late && !key) {
          key = issued;
          held.open();
          await release.wait;
          return { state: "running", jobId: source === "late wrong id" ? "other" : jobId,
            writerStopped: source === "late stop", finalCommitEpochFenced: source === "late fence" || source === "late wrong id",
            ...(source === "late handle" || source === "late wrong id" ? { controlHandle: { cancel } } : {}) };
        }
        return source === "query" && !key
          ? { state: "running", jobId, finalCommitEpochFenced: true }
          : { state: "unknown" };
      },
    }];
    const first = await owner.open("r", { target, input: "save", tools, limits: { deadlineMs: 12000 } }, "i");
    const old = first.waitForTerminal().catch(() => undefined);
    try {
      await Promise.race([held.wait, old.then(() => { throw Error("The owner missed the publication cut."); })]);
      expect(key).toBeTruthy();
      if (accepted) expect(submitted).toBe(source === "early stop" ? "terminated_verified" : "alive");
      if (source === "during stop") stopped.open();
      await peer.submit("r", "cancel", { type: "cancel" });
      const terminal = await (await peer.resume("r", { tools })).waitForTerminal();
      expect(terminal.status).toBe(discovered ? "cancelled" : "uncertain");
      expect(terminal.unconfirmedEffects.map(item => item.callKey)).toEqual(discovered ? [] : [key]);
      if (source !== "during stop") expect(await peerStore.isWriterVerifiedTerminated("r", key!)).toBe(false);
      if (discovered) {
        await peerStore.compactRun("r");
        expect((await peerStore.snapshot("r", { checkpoint: true }))!.checkpoint!.intentStates[key!]!.jobId).toBe("one");
        await peer.submit("r", "stopped", { type: "writer_termination_proof", callKey: key!,
          jobId: source === "found job" ? "one" : "different", evidence: "drained" });
      }
      release.open();
      await old;
      if (source === "after stop") stopped.open();
      await vi.waitFor(async () => expect(await peerStore.isWriterVerifiedTerminated("r", key!)).toBe(excluded),
        { timeout: 4000 });
      if (accepted) {
        expect((await peerStore.snapshot("r", { checkpoint: true }))!.checkpoint!.intentStates[key!]!.jobId).toBe("one");
        await peerStore.compactRun("r");
        const writer = (await peerStore.snapshot("r", { checkpoint: true }))!.checkpoint!.intentStates[key!]!;
        expect(writer).toMatchObject({ jobId: "one", writerLiveness: "terminated_verified" });
        expect(terminal.settlements[0]?.status).toBe("uncertain");
      }
      expect(await peerStore.listUnverifiedWritersInDomain("docs")).toHaveLength(excluded ? 0 : 1);
      expect(cancel).toHaveBeenCalledTimes(source === "late handle" ? 1 : 0);
      expect((await peerStore.snapshot("r"))?.terminal).toEqual(terminal);
      expect(starts).toBe(1);
    } finally { release.open(); stopped.open(); await old; }
  }, 20000,
);

it.each([false, true])("returns the actual nested job result across cancellation, address changed=%s", async moved => {
  const journal = new FileTransactionalJournal({ rootDir: await createTempDir("nested-interruption") });
  const { modelPort } = firstTurn(["save"], true);
  const policyGate = new DefaultPolicyGate({ allowedTools: ["save", "run_tool_batch"] });
  const entered = latch(), release = latch();
  const cancel = vi.fn(async () => undefined);
  let address = "docs:A";
  const queries: string[] = [];
  const tools: EngineToolSpec[] = [{ ...base, executionMode: "background_job", resolveResources: () => [address],
    async execute(_, ctx) {
      entered.open();
      await release.wait;
      return { kind: "accepted", ownerEpoch: ctx.writerEpoch, targetResources: ["docs:A"], jobId: "j",
        deadlineMs: Date.now() + 30000, controlHandle: { cancel } };
    },
    async reconcile(id) {
      queries.push(address + ":" + id);
      return { state: "committed", jobId: id, writerStopped: true, outcome: { kind: "completed", content: "recorded" } };
    },
  }];
  const engine = createAgentEngine({ modelPort, journal, autoResumeParked: false });
  const run = await engine.open("r", { target, tools, input: "save", governance: { policyGate },
    toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate }), limits: { deadlineMs: 10000 } }, "i");
  try {
    await entered.wait;
    if (moved) address = "docs:B";
    await engine.submit(run, "cancel", { type: "cancel" });
    release.open();
    const terminal = await run.waitForTerminal();
    expect(queries).toEqual(moved ? [] : ["docs:A:j"]);
    expect(cancel).toHaveBeenCalledTimes(moved ? 1 : 0);
    expect(terminal.status).toBe(moved ? "uncertain" : "cancelled");
    expect(terminal.settlements).toHaveLength(1);
    const summary = terminal.settlements[0]!.content[0]!;
    expect(summary.type).toBe("text");
    if (summary.type === "text") expect(JSON.parse(summary.text).results).toMatchObject([
      { name: "save", status: moved ? "uncertain" : "ok", ...(!moved && { output: "recorded" }) },
    ]);
  } finally { release.open(); }
}, 15000);
