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

it.each(["unchanged", "replacement", "other target"])("queries only the original job binding after pruning: %s", async mode => {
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
    resolveResources: () => mode === "other target" ? ["docs:B"] : ["docs:A"],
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
    await vi.advanceTimersByTimeAsync(mode === "default" ? 60100 : 150);
    const end = await h.waitForTerminal();
    expect(effect).toHaveBeenCalledTimes(mode === "execute" || mode === "default" ? 1 : 0);
    expect(end.settlements[0]?.status).toBe(mode === "execute" || mode === "default" ? "error" : "cancelled");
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
