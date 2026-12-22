import { createTempDir } from "@zhixing-ai/test-utils";
import { expect, it, vi } from "vitest";
import {
  createAgentEngine, DefaultPolicyGate, DurableRecoveryOrchestrator, FileTransactionalJournal, MemoryJournal,
  ResourceLockCoordinator, resumeDurableCheckpoint, WriterLivenessTracker,
  type EngineToolSpec, type JournalRecord, type ModelPort, type ReconstructedDispatchIntent,
} from "../durable.js";
import { ExecutionStartRefusedError } from "../contracts.js";
import { admitExecutionStart } from "../start-admission.js";
import { computeArgsDigest } from "../tool-invocation-pipeline.js";

const allow = { decision: "allow", policyRev: "1" } as const;
const base = { schema: { type: "object" }, version: "1", effectClass: "external", conflictDomain: "doc" } as const;
const opening = { runId: "r", inputId: "i", writerEpoch: 1, payloadDigest: "p" };
const request = {
  runId: opening.runId, writerEpoch: 1, cancelAccepted: false, deadlineExceeded: false,
  isToolRevoked: () => false, abortSignal: new AbortController().signal, nextSeq: () => 1,
  policyGate: { authorize: () => allow, reauthorizeOnAcquire: () => allow },
};
function original(name = "a", sourceIndex = 0): ReconstructedDispatchIntent {
  return {
    callKey: name, providerCallId: name, sourceIndex, toolName: name, toolVersion: "1", effectClass: "external",
    args: {}, argsDigest: computeArgsDigest({}), dispatchPermit: "old-" + name, effectIdempotencyKey: "key-" + name,
    targetResources: ["doc:" + name], conflictDomain: "doc", writerEpoch: 1, writerLiveness: "alive",
    effectOutcome: "pending", recoveryAttemptCount: 0,
  };
}
function entry({ writerEpoch: _epoch, ...intent }: ReconstructedDispatchIntent): JournalRecord["entry"] {
  return { ...intent, kind: "dispatch_intent" };
}
function latch() {
  let release!: () => void;
  const done = new Promise<void>(resolve => { release = resolve; });
  return { release, done };
}
function tool(name: string, execute: EngineToolSpec["execute"]): EngineToolSpec {
  return {
    ...base, name, execute, resolveResources: () => ["doc:" + name],
    async reconcile() { return { state: "not_started", writerStopped: true }; },
  };
}

const target = { provider: "fixture", endpoint: "local", authDomain: "test", protocol: "openai-responses", model: "m" };

it.each(["committed", "unknown"] as const)("queries jobs and starts an independent read before a slow receipt (%s)", async outcome => {
  const rootDir = await createTempDir("reconcile-ready");
  const journal = new FileTransactionalJournal({ rootDir });
  const started = latch(), release = latch();
  const trace: string[] = [];
  const names = ["slow", "fast", "read", "write", "same"];
  const tools = names.map<EngineToolSpec>((name, index) => ({
    ...base, name, effectClass: name === "read" || name === "same" ? "pure_read" : "external",
    resolveResources: () => ["doc:" + (name === "same" ? "slow" : name)],
    ...(index < 2 && { executionMode: "background_job" }),
    async execute(_, ctx) {
      trace.push("start:" + name);
      if (index < 2) return { kind: "accepted", jobId: "job-" + name, ownerEpoch: ctx.writerEpoch,
        targetResources: ctx.targetResources!, deadlineMs: Date.now() + 30000 };
      return "done";
    },
    async reconcile(id) {
      trace.push("check:" + id);
      if (name === "slow") { started.release(); await release.done; }
      return { state: name === "slow" ? outcome : "committed", writerStopped: true, jobId: id };
    },
  }));
  let steps = 0;
  const modelPort: ModelPort = { canContinue: () => false, async *stream() {
    if (!steps++) {
      for (const [sourceIndex, name] of names.entries()) {
        const id = { sourceIndex, providerCallId: name };
        yield { type: "tool_call_start", name, ...id };
        yield { type: "tool_call_delta", argsFragment: "{}", ...id };
        yield { type: "tool_call_end", ...id };
      }
      yield { type: "turn_end", stopReason: "tool_use" };
    } else {
      yield { type: "text_delta", text: "finished" };
      yield { type: "turn_end", stopReason: "end_turn" };
    }
  } };
  const governance = { policyGate: new DefaultPolicyGate({ allowedTools: names, approvalRequiredTools: ["read", "write"] }) };
  const hot = createAgentEngine({ journal, modelPort, autoResumeParked: false });
  const run = await hot.open("r", { target, input: "go", tools, governance, limits: { maxConcurrentTools: 4 } }, "i");
  for await (const { event } of hot.observe(run)) if (event.type === "run_parked") break;
  const waiting = (await run.getSnapshot())?.pendingApprovals;
  expect(waiting?.map(app => app.toolName)).toEqual(["read", "write"]);
  const cold = createAgentEngine({ journal: new FileTransactionalJournal({ rootDir }), modelPort, autoResumeParked: false });
  for (const { ticket } of waiting!) await cold.submit("r", "decision:" + ticket.requestId,
    { type: "approval_decision", requestId: ticket.requestId, approved: true });
  const resumed = await cold.resume("r", { tools, governance });
  try {
    await started.done;
    await vi.waitFor(() => {
      expect(trace).toContain("check:job-fast");
      expect(trace).toContain("start:read");
    }, { timeout: 2000 });
    expect(trace).not.toContain("start:same");
    expect(trace).not.toContain("start:write");
  } finally { release.release(); }
  const end = await resumed.waitForTerminal();
  expect(end.status).toBe(outcome === "committed" ? "completed" : "uncertain");
  expect(end.settlements.map(item => item.toolName)).toEqual(names);
  expect(end.settlements.map(item => item.status)).toEqual(outcome === "committed" ?
    ["ok", "ok", "ok", "ok", "ok"] : ["uncertain", "ok", "ok", "cancelled", "cancelled"]);
  expect(trace.filter(t => t === "start:slow" || t === "start:fast").sort()).toEqual(["start:fast", "start:slow"]);
}, 15000);

it.each(["one", "exhausted", "changed read", "changed write"] as const)(
  "separates the prior effect from replay eligibility at the last start boundary (%s)", async mode => {
    const rootDir = await createTempDir("intent-outcome");
    const journal = new FileTransactionalJournal({ rootDir });
    const release = latch(), starts: string[] = [], lookups: string[] = [];
    const history: Array<string | undefined> = [];
    const blocked: Array<ReturnType<typeof createAgentEngine>> = [];
    const modelPort: ModelPort = { canContinue: () => false, async *stream(req) {
      history.push(req.priorToolActivity);
      if (history.length === 1) {
        const id = { sourceIndex: 0, providerCallId: "t" };
        yield { type: "tool_call_start", name: "action", ...id };
        yield { type: "tool_call_delta", argsFragment: "{}", ...id };
        yield { type: "tool_call_end", ...id };
        yield { type: "turn_end", stopReason: "tool_use" };
      } else {
        yield { type: "text_delta", text: "done" };
        yield { type: "turn_end", stopReason: "end_turn" };
      }
    } };
    const action = (version: string): EngineToolSpec => ({
      ...base, name: "action", version, effectClass: mode === "changed read" ? "pure_read" : "external",
      async execute() { starts.push(version); return "done"; },
      async reconcile(id) { lookups.push(id); return { state: "not_started", writerStopped: true }; },
    });
    const tools = [action("1")];
    try {
      for (let i = 0; i < (mode === "exhausted" ? 2 : 1); i++) {
        const peer = new FileTransactionalJournal({ rootDir });
        const admit = peer.admitStart.bind(peer), intent = latch();
        vi.spyOn(peer, "admitStart").mockImplementation(async (proposal, start) => {
          if (proposal.kind === "tool") { intent.release(); await release.done; }
          return admit(proposal, start);
        });
        const hot = createAgentEngine({ journal: peer, modelPort });
        blocked.push(hot);
        const run = i ? await hot.resume("r", { tools }) : await hot.open("r", { target, input: "go", tools }, "i");
        void run.waitForTerminal().catch(() => undefined);
        await intent.done;
        const state = await journal.snapshot("r", { checkpoint: true });
        expect(Object.values(state!.checkpoint!.intentStates).map(item => item.recoveryAttemptCount ?? 0)).toEqual([i]);
      }
      const cold = createAgentEngine({ journal, modelPort });
      const end = await (await cold.resume("r", { tools: [action(mode.startsWith("changed") ? "2" : "1")] })).waitForTerminal();
      expect(starts).toEqual(mode === "one" ? ["1"] : []);
      expect(lookups).toEqual(Array(mode === "exhausted" ? 2 : mode === "one" ? 1 : 0).fill(end.settlements[0]?.callKey));
      // The model receives the pair. Neither an unverified write nor a possibly started read reopens a zero-start window.
      expect(history).toEqual(["none", mode === "one" ? "started" : mode === "exhausted" ? "none" : "unknown"]);
      expect(end.status).toBe(mode === "changed write" ? "uncertain" : "completed");
      expect(end.unconfirmedEffects).toHaveLength(mode === "changed write" ? 1 : 0);
      expect(end.settlements).toHaveLength(1);
      const result = end.settlements[0]!;
      if (mode === "exhausted") {
        expect(result.notStartedReason).toBe("recovery_exhausted");
        expect(result.executionStarted).toBeUndefined();
      }
      if (mode === "changed read") expect(result).toMatchObject({ notStartedReason: "tool_changed", executionStarted: null });
    } finally {
      release.release();
      await vi.waitFor(() => expect(blocked.every(engine => engine.getActiveDriverCount?.() === 0)).toBe(true));
    }
  }, 15000);

it.each(["empty", "recorded", "lost acknowledgement", "late stop"])("claims one replay for competing proposals (%s)", async mode => {
  const journal = new MemoryJournal(), intent = original();
  const { version } = await journal.openRun(opening);
  if (mode !== "empty") await journal.append("r", version, 1, [entry(intent)]);
  const append = journal.append.bind(journal);
  journal.append = async (...args) => {
    const result = await append(...args);
    if (mode === "lost acknowledgement" && args[3].some(e => e.kind === "dispatch_intent" && e.recoveryAttemptCount === 1))
      throw new Error("lost acknowledgement");
    return result;
  };
  const starts: string[] = [];
  const toolSpec = tool("a", async (_, ctx) => {
    const state = (await journal.snapshot("r"))!.recoveredWriters?.a;
    starts.push(ctx.dispatchPermit);
    expect(state).toMatchObject({ dispatchPermit: ctx.dispatchPermit, recoveryAttemptCount: 1 });
    return "done";
  });
  const propose = () => new DurableRecoveryOrchestrator(journal, new ResourceLockCoordinator(), new WriterLivenessTracker())
    .probeIntent({ ...request, intent, toolSpec });
  const proposals = await Promise.all([propose(), propose()]);
  if (mode === "late stop") await journal.append("r", (await journal.snapshot("r"))!.version, 1, [
    { kind: "writer_state_update", callKey: "a", writerLiveness: "terminated_verified" },
  ]);
  const results = await Promise.all(proposals.map(start => {
    if (typeof start !== "function") throw new Error("Expected two independent proposals");
    return start();
  }));
  expect(starts).toHaveLength(1);
  expect(starts[0]).not.toBe(intent.dispatchPermit);
  expect(results.filter(r => r.settlement?.status === "ok")).toHaveLength(1);
  const permits = (await journal.read("r")).flatMap(r => r.entry.kind === "dispatch_intent" ? [r.entry.dispatchPermit] : []);
  expect(permits).toEqual([intent.dispatchPermit, starts[0]]);
  expect(await journal.listUnverifiedWritersInDomain("doc")).toHaveLength(0);
  const stale = await propose();
  if (typeof stale === "function") await stale();
  expect(starts).toHaveLength(1);
});

it("keeps a standalone replay's result across a failed read and a lost, compacted reply", async () => {
  const rootDir = await createTempDir("replay-receipt");
  const journal = new FileTransactionalJournal({ rootDir }), intent = original();
  const { version } = await journal.openRun(opening);
  await journal.append("r", version, 1, [entry(intent)]);
  const append = journal.append.bind(journal), snapshot = journal.snapshot.bind(journal);
  let starts = 0, failures = 0, saved = 0, dispatchPermit = "";
  const toolSpec = tool("a", async (_, ctx) => {
    starts++;
    dispatchPermit = ctx.dispatchPermit;
    journal.snapshot = async (...args) => {
      if (!failures) { failures++; throw Error("one unreadable cut"); }
      return snapshot(...args);
    };
    return { kind: "completed", content: "receipt", writeReceipt: { committed: true, target: "doc:a" } };
  });
  journal.append = async (...args) => {
    const result = await append(...args);
    if (args[3].some(e => e.kind === "writer_state_update" && e.settledSnapshot)) {
      saved++;
      await journal.compactRun("r");
      throw Error("result acknowledgement lost");
    }
    return result;
  };
  const owner = new DurableRecoveryOrchestrator(journal, new ResourceLockCoordinator(), new WriterLivenessTracker());
  const result = await owner.reconcileUnsettledIntent({ ...request, intent, toolSpec });
  const fresh = new FileTransactionalJournal({ rootDir });
  const view = (await fresh.snapshot("r", { checkpoint: true }))!;
  expect([starts, failures, saved]).toEqual([1, 1, 1]);
  expect(view.checkpoint!.intentStates.a).toMatchObject({
    dispatchPermit, effectOutcome: "committed", writerLiveness: "terminated_verified", settledSnapshot: result.settlement,
  });
  expect(view.facts.filter(f => f.type === "late_effect_reconciled")).toEqual([]);
  expect(await fresh.listUnverifiedWritersInDomain("doc")).toEqual([]);
});

it.each([false, true])("returns a standalone replay while its original result remains due, transferred=%s", async transferred => {
  const journal = new MemoryJournal(), intent = original(), entered = latch(), reply = latch();
  const { version } = await journal.openRun(opening);
  await journal.append("r", version, 1, [entry(intent)]);
  const append = journal.append.bind(journal);
  let starts = 0, offers = 0, permit = "";
  journal.append = async (...args) => {
    if (args[3].some(e => e.kind === "writer_state_update" && e.settledSnapshot) && ++offers === 1) {
      entered.release();
      await reply.done;
    }
    return append(...args);
  };
  const owner = new DurableRecoveryOrchestrator(journal, new ResourceLockCoordinator(), new WriterLivenessTracker());
  const result = owner.reconcileUnsettledIntent({ ...request, intent, toolSpec: tool("a", async (_, ctx) => {
    starts++;
    permit = ctx.dispatchPermit;
    return { kind: "completed", content: "done", writeReceipt: { committed: true, target: "doc:a" } };
  }) });
  try {
    await entered.done;
    if (transferred) await journal.claimRun("r", 2);
    else await append("r", (await journal.snapshot("r"))!.version, 1, [
      { kind: "writer_state_update", callKey: "a", noExternalJob: true },
    ]);
    const returned = await result;
    expect(returned.settlement?.status).toBe("ok");
    expect((await journal.snapshot("r", { checkpoint: true }))!.checkpoint!.intentStates.a!.settledSnapshot).toBeUndefined();
    reply.release();
    await vi.waitFor(async () => expect(await journal.listUnverifiedWritersInDomain("doc")).toEqual([]));
    const final = (await journal.snapshot("r", { checkpoint: true }))!;
    expect([starts, offers]).toEqual([1, transferred ? 1 : 2]);
    expect(final.checkpoint!.intentStates.a!.settledSnapshot).toEqual(transferred ? undefined : returned.settlement);
    expect(final.facts.filter(f => f.type === "late_effect_reconciled")).toMatchObject(
      transferred ? [{ callKey: "a", dispatchPermit: permit, outcomeSummary: "done" }] : []);
  } finally { reply.release(); }
}, 5500);

it("sends peer termination to an in-flight replay and pairs its actual result", async () => {
  const journal = new MemoryJournal(), lockCoordinator = new ResourceLockCoordinator(), writers = new WriterLivenessTracker();
  const { version } = await journal.openRun(opening);
  await journal.append("r", version, 1, [entry(original()), entry({ ...original("b", 1), terminateAfterCall: true })]);
  const orchestrator = new DurableRecoveryOrchestrator(journal, lockCoordinator, writers);
  const started = latch(), trace: string[] = [];
  const tools = [
    { ...tool("a", async (_, ctx) => {
      started.release();
      await new Promise<void>(resolve => ctx.abortSignal.addEventListener("abort", () => {
        trace.push("abort"); resolve();
      }, { once: true }));
      return "completed";
    }), timeoutMs: 2500 },
    tool("b", async (_, ctx) => {
      await started.done;
      ctx.abortSignal.addEventListener("abort", () => trace.push("self"));
      trace.push("b");
      return "stop";
    }),
  ];
  const result = await resumeDurableCheckpoint({
    ...request, orchestrator, lockCoordinator, reconstructed: (await orchestrator.reconstructRunState("r"))!,
    catalogByName: new Map(tools.map(t => [t.name, t])), writerLivenessGuard: writers.forRun("r"),
    isCancelAccepted: () => false, isDeadlineExceeded: () => false,
    commitDispatchIntent: async () => { throw new Error("unexpected fresh dispatch"); },
  });
  expect(trace).toEqual(["b", "abort"]);
  expect(result).toMatchObject({ kind: "turn", outcome: {
    terminateAfterCallTriggered: true, settlements: [{ status: "ok" }, { status: "ok", triggeredTerminateAfterCall: true }],
  } });
  expect(lockCoordinator.activeHoldCount).toBe(0);
});

it("withdraws an approved replay from the lock queue without disturbing the holder", async () => {
  const journal = new MemoryJournal(), locks = new ResourceLockCoordinator();
  await journal.openRun(opening);
  const hold = await locks.acquire(["doc:a"], "write");
  const orchestrator = new DurableRecoveryOrchestrator(journal, locks, new WriterLivenessTracker());
  const intent = original();
  const execute = vi.fn(async () => "unexpected");
  try {
    const result = await orchestrator.reconcileUnsettledIntent({
      ...request, intent, toolSpec: tool("a", execute),
      approvedTicket: {
        requestId: "", toolName: "a", toolVersion: "1", effectClass: intent.effectClass, argsDigest: intent.argsDigest,
        targetResources: intent.targetResources, requiresCrossRestartDurability: false, deadlineMs: Date.now() + 150,
      },
    });
    expect(result.settlement).toMatchObject({ status: "cancelled", notStartedReason: "approval_expired" });
    expect(locks.activeHoldCount).toBe(1);
    expect(execute).not.toHaveBeenCalled();
  } finally { hold.release(); }
  expect(locks.activeHoldCount).toBe(0);
});

it("rechecks current authorization before waiting for a resource on both first and recovered starts", async () => {
  for (const recovery of [true, false]) {
    const locks = new ResourceLockCoordinator(), journal = new MemoryJournal();
    const hold = await locks.acquire(["doc:a"], "write");
    const policyGate = { authorize: vi.fn(() => ({ decision: "deny" as const, reason: "denied before lock", policyRev: "2" })) };
    const execute = vi.fn(async () => "unauthorized");
    const spec = tool("a", execute);
    try {
      const end = recovery ? (async () => {
        const run = await journal.openRun(opening);
        await journal.append("r", run.version, 1, [entry(original())]);
        const orchestrator = new DurableRecoveryOrchestrator(journal, locks, new WriterLivenessTracker());
        return (await orchestrator.reconcileUnsettledIntent({ ...request, policyGate, intent: original(), toolSpec: spec })).settlement;
      })() : (async () => {
        let calls = 0;
        const modelPort: ModelPort = { canContinue: () => false, async *stream() {
          if (calls++) { yield { type: "turn_end", stopReason: "end_turn" }; return; }
          const id = { sourceIndex: 0, providerCallId: "a" };
          yield { type: "tool_call_start", ...id, name: "a" };
          yield { type: "tool_call_delta", ...id, argsFragment: "{}" };
          yield { type: "tool_call_end", ...id };
          yield { type: "turn_end", stopReason: "tool_use" };
        } };
        const engine = createAgentEngine({ journal, lockCoordinator: locks, modelPort });
        const result = await engine.run({
          target: { provider: "script", authDomain: "test", endpoint: "local", model: "m", protocol: "openai-responses" },
          tools: [spec], governance: { policyGate }, input: "test",
        });
        return result.settlements[0];
      })();
      const result = await Promise.race([end, new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), 500))]);
      expect(result).toMatchObject({ status: "denied", notStartedReason: "policy_denied" });
      expect(policyGate.authorize).toHaveBeenCalledOnce();
      expect(execute).not.toHaveBeenCalled();
      expect(locks.activeHoldCount).toBe(1);
    } finally { hold.release(); }
  }
});

it("refuses a withdrawn approval outside the lock after an authority handoff", async () => {
  const journal = new FileTransactionalJournal({ rootDir: await createTempDir("approval-wake") });
  const locks = new ResourceLockCoordinator();
  const execute = vi.fn(async () => "unexpected");
  const spec = tool("a", execute);
  let revoked = false, calls = 0;
  const policyGate = {
    authorityId: "controller",
    authorize(ctx: import("../contracts.js").PolicyAuthorizationContext) {
      if (revoked) return { decision: "deny" as const, policyRev: "2", reason: "withdrawn" };
      return {
        decision: "require_approval" as const, policyRev: "1",
        ticket: { requestId: "confirm", toolName: "a", toolVersion: "1", argsDigest: ctx.argsDigest,
          effectClass: ctx.effectClass, targetResources: ctx.targetResources, deadlineMs: Date.now() + 20000 },
      };
    },
  };
  const modelPort: ModelPort = {
    canContinue: () => false, async *stream() {
      if (calls++) { yield { type: "turn_end", stopReason: "end_turn" }; return; }
      const id = { sourceIndex: 0, providerCallId: "a" };
      yield { type: "tool_call_start", ...id, name: "a" };
      yield { type: "tool_call_delta", ...id, argsFragment: "{}" };
      yield { type: "tool_call_end", ...id };
      yield { type: "turn_end", stopReason: "tool_use" };
    },
  };
  const engine = createAgentEngine({ journal, modelPort, lockCoordinator: locks, autoResumeParked: false });
  const handle = await engine.open("r", {
    target: { provider: "script", authDomain: "test", endpoint: "local", model: "m", protocol: "openai-responses" },
    input: "test", tools: [spec], governance: { policyGate },
  }, "input");
  for await (const { event } of engine.observe(handle)) if (event.type === "run_parked") break;
  expect((await journal.snapshot("r"))?.parked).toBe(true);
  const hold = await locks.acquire(["doc:a"], "write");
  try {
    revoked = true;
    await engine.submit("r", "approve", { type: "approval_decision", approved: true, requestId: "confirm" });
    const receiver = await engine.resume("r");
    const terminal = await receiver.waitForTerminal();
    expect(terminal.settlements[0]).toMatchObject({ status: "denied", notStartedReason: "policy_denied" });
    expect(execute).not.toHaveBeenCalled();
    expect(locks.activeHoldCount).toBe(1);
  } finally { hold.release(); }
}, 12000);

it("rechecks the absolute deadline after synchronous policy work", async () => {
  const journal = new MemoryJournal(), locks = new ResourceLockCoordinator();
  await journal.openRun(opening);
  const orchestrator = new DurableRecoveryOrchestrator(journal, locks, new WriterLivenessTracker());
  const execute = vi.fn(async () => "unexpected");
  const deadline = Date.now() + 1000;
  const clock = vi.spyOn(Date, "now");
  try {
    const result = await orchestrator.reconcileUnsettledIntent({
      ...request, intent: original(), toolSpec: tool("a", execute), getDeadlineAtMs: () => deadline,
      policyGate: { authorize: () => allow, reauthorizeOnAcquire() { clock.mockReturnValue(deadline); return allow; } },
    });
    expect(result.settlement).toMatchObject({ status: "cancelled", notStartedReason: "deadline_exceeded" });
    expect(execute).not.toHaveBeenCalled();
  } finally { clock.mockRestore(); }
  expect(locks.activeHoldCount).toBe(0);
});

it("checks an empty foreground parent ID and stops at an atomic detachment", async () => {
  const journal = new MemoryJournal();
  await journal.openRun(opening);
  const child = { ...(await journal.snapshot("r"))!, parentRunId: "" };
  const begin = vi.fn();
  const start = () => admitExecutionStart({ kind: "model", runId: "r", writerEpoch: 1 }, begin);
  for (const parent of [{ closed: true }, { runDeadlineAtMs: Date.now() - 1 }]) {
    const admission = start();
    admission.next();
    expect(admission.next(child).value).toBe("");
    expect(() => admission.next({ ...child, ...parent, parentRunId: undefined })).toThrow(ExecutionStartRefusedError);
  }
  expect(begin).not.toHaveBeenCalled();
  const detached = start();
  detached.next();
  expect(detached.next({ ...child, detachedTransferIds: [""], facts: [{
    type: "subrun_promoted_to_background", channel: "fact", runId: "r", seq: 1, version: 1,
    parentRunId: "", transferId: "", controllerId: "background",
  }] }).done).toBe(true);
  expect(begin).toHaveBeenCalledOnce();
});

it.each(["immediate", "later"])("releases the original job on verified stop and keeps the historical uncertainty (%s)", async mode => {
  const rootDir = await createTempDir("r87-job"), journal = new FileTransactionalJournal({ rootDir });
  const stopped = latch();
  let turns = 0, starts = 0;
  const modelPort: ModelPort = {
    canContinue: () => false,
    async *stream() {
      if (turns++) throw new Error("unexpected second request");
      const id = { sourceIndex: 0, providerCallId: "p" };
      yield { type: "tool_call_start", ...id, name: "job" };
      yield { type: "tool_call_delta", ...id, argsFragment: "{}" };
      yield { type: "tool_call_end", ...id };
      yield { type: "turn_end", stopReason: "tool_use" };
    },
  };
  const tools: EngineToolSpec[] = [{
    ...base, name: "job", executionMode: "background_job", resolveResources: () => ["doc:a"],
    async execute(_, ctx) {
      starts++;
      return { kind: "accepted", jobId: "", targetResources: ["doc:a"], ownerEpoch: ctx.writerEpoch, deadlineMs: Date.now() + 30000 };
    },
    async reconcile(id) {
      if (id !== "") throw new Error("wrong job");
      return { state: "running", jobId: "", deadlineMs: Date.now() - 1,
        controlHandle: mode === "immediate" ? { cancel: async () => ({ writerStopped: true }) } : { onSettled: stopped.done } };
    },
  }];
  const target = { provider: "fixture", endpoint: "local", authDomain: "test", protocol: "openai-responses", model: "m" };
  const engine = createAgentEngine({ journal, modelPort, autoResumeParked: false });
  const run = await engine.open("r", { target, input: "go", tools }, "i");
  for await (const { event } of engine.observe(run, 0)) {
    if (event.channel === "fact" && (event.type === "run_parked" || event.type === "run_terminal")) break;
  }
  expect((await journal.snapshot("r"))?.parked).toBe(true);
  await engine.submit("r", "note", { type: "append_input", parts: [{ type: "text", text: "next" }] });
  const second = createAgentEngine({ journal: new FileTransactionalJournal({ rootDir }), modelPort, autoResumeParked: false });
  const terminal = await (await second.resume("r", { tools })).waitForTerminal();
  expect(terminal.status).toBe("uncertain");
  expect(starts).toBe(1);
  expect(await journal.listUnverifiedWritersInDomain("doc")).toHaveLength(mode === "later" ? 1 : 0);
  stopped.release();
  await expect.poll(async () => (await journal.listUnverifiedWritersInDomain("doc")).length).toBe(0);
  expect((await journal.snapshot("r"))?.terminal?.status).toBe("uncertain");
}, 10000);
