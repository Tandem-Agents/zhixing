import { expect, it } from "vitest";
import {
  createAgentEngine, DurableRecoveryOrchestrator, ExecutionSlotLimiter, MemoryJournal, ResourceLockCoordinator,
  resumeDurableCheckpoint, WriterLivenessTracker,
  type EngineToolSpec, type JournalRecord, type PolicyGate, type ToolCallItem,
} from "../durable.js";
import { computeArgsDigest, computeFrozenToolSnapshot } from "../tool-invocation-pipeline.js";

const target = { provider: "fixture", endpoint: "local", authDomain: "test", protocol: "openai-responses", model: "m" };
const allow = { decision: "allow", policyRev: "1" } as const;
const base = { version: "1", effectClass: "external", schema: { type: "object" }, conflictDomain: "doc" } as const;

function latch() {
  let open!: () => void;
  const ready = new Promise<void>(resolve => { open = resolve; });
  return { open, ready };
}

for (const reason of ["revoked", "uncertain"]) {
  it.each(["lock", "approval", "resolve"])("withdraws %s without releasing its blocker (" + reason + ")", async stage => {
    const locks = new ResourceLockCoordinator(), pending = latch(), release = latch();
    const blocker = await locks.acquire(["doc:B"], "write");
    const acquire = locks.acquire.bind(locks);
    locks.acquire = (keys, ...args) => {
      const p = acquire(keys, ...args);
      if (keys.includes("doc:B")) pending.open();
      return p;
    };
    const names = ["A", "B", "C"], ran: string[] = [];
    const tools = names.map<EngineToolSpec>(name => ({
      ...base, name, timeoutMs: 30 * 86400000,
      async resolveResources() {
        if (name === "B" && stage === "resolve") { pending.open(); await release.ready; }
        return ["doc:" + name];
      },
      async execute() {
        ran.push(name);
        if (name === "A") {
          await pending.ready;
          if (reason === "uncertain") throw Object.assign(new Error("unknown"), { writerStopped: true, noExternalJob: true });
        }
        return "ok";
      },
    }));
    const policyGate: PolicyGate = {
      authorize(c) {
        if (stage !== "approval" || c.toolName !== "B") return allow;
        pending.open();
        return { decision: "require_approval", policyRev: "1", ticket: {
          requestId: "B", toolName: c.toolName, toolVersion: c.toolVersion, effectClass: c.effectClass,
          targetResources: c.targetResources, argsDigest: c.argsDigest, deadlineMs: Date.now() + 60000,
          requiresCrossRestartDurability: false,
        } };
      },
    };
    let turns = 0;
    const engine = createAgentEngine({
      journal: new MemoryJournal(), lockCoordinator: locks,
      modelPort: { canContinue: () => false, async *stream() {
        if (!turns++) {
          for (const [sourceIndex, name] of names.entries()) {
            const call = { providerCallId: name, sourceIndex };
            yield { type: "tool_call_start", name, ...call };
            yield { type: "tool_call_delta", argsFragment: "{}", ...call };
            yield { type: "tool_call_end", ...call };
          }
          yield { type: "turn_end", stopReason: "tool_use" };
        } else {
          yield { type: "text_delta", text: "ok" };
          yield { type: "turn_end", stopReason: "end_turn" };
        }
      } },
    });
    try {
      const run = await engine.open("r", { target, input: "go", tools, governance: { policyGate },
        limits: { deadlineMs: 2000 } }, "i");
      await pending.ready;
      if (reason === "revoked") await engine.submit("r", "revoke", { type: "revoke_permission", toolName: "B" });
      const terminal = await run.waitForTerminal();
      expect(terminal.status).toBe(reason === "revoked" ? "completed" : "uncertain");
      expect(terminal.settlements[1]).toMatchObject(reason === "revoked"
        ? { status: "denied", notStartedReason: "permission_revoked" }
        : { status: "cancelled", notStartedReason: "predecessor_uncertain" });
      expect(ran).not.toContain("B");
      if (reason === "revoked") expect(ran.sort()).toEqual(["A", "C"]);
      expect(locks.activeHoldCount).toBe(1);
    } finally { release.open(); blocker.release(); }
  });
}

it.each(["parallel", "mixed", "same", "single", "public"])("schedules recovered work by causal slot (%s)", async mode => {
  const journal = new MemoryJournal(), lockCoordinator = new ResourceLockCoordinator(), writers = new WriterLivenessTracker();
  const opening = await journal.openRun({ runId: "r", inputId: "i", writerEpoch: 1, payloadDigest: "p" });
  const orchestrator = new DurableRecoveryOrchestrator(journal, lockCoordinator, writers);
  const peer = latch(), trace: string[] = [];
  const parallel = mode === "parallel" || mode === "mixed";
  let peak = 0, active = 0;
  const key = (name: string) => mode === "same" ? "doc:A" : "doc:" + name;
  const tools = ["A", "B"].map<EngineToolSpec>(name => ({
    ...base, name, resolveResources: () => [key(name)], timeoutMs: 1000,
    async reconcile() { trace.push("check:" + name); return { state: "not_started", writerStopped: true }; },
    async execute() {
      trace.push("enter:" + name);
      peak = Math.max(peak, ++active);
      if (name === "B") peer.open();
      if (parallel && name === "A") await peer.ready;
      await new Promise(resolve => setImmediate(resolve));
      active--;
      return "ok";
    },
  }));
  const calls = tools.map<ToolCallItem>(({ name }, sourceIndex) => ({
    type: "tool_call", callKey: name, providerCallId: name, sourceIndex, name, args: {},
    argsDigest: computeArgsDigest({}), effectIdempotencyKey: name,
  }));
  const entries: JournalRecord["entry"][] = [{
    kind: "in_flight_turn", state: {
      step: 1, attemptId: "t", origin: target, lastAssistantText: "", stopReason: "tool_use",
      assistantBlocks: calls, mutationsUnlocked: true, budgetSettled: true,
      stepToolSnapshots: Object.fromEntries(tools.map(t => [t.name, computeFrozenToolSnapshot(t)])),
    },
  }];
  for (const call of calls) {
    if (mode === "mixed" && call.name === "B") continue;
    entries.push({
      kind: "dispatch_intent", callKey: call.callKey, providerCallId: call.providerCallId, sourceIndex: call.sourceIndex,
      toolName: call.name, toolVersion: "1", effectClass: "external", args: {}, argsDigest: call.argsDigest,
      effectIdempotencyKey: call.name, dispatchPermit: call.name, targetResources: [key(call.name)],
      conflictDomain: "doc", effectOutcome: "pending", writerLiveness: "alive",
    });
  }
  if (mode === "public") entries.push({
    kind: "writer_state_update", callKey: "A", writerLiveness: "terminated_verified", effectOutcome: "uncertain",
  });
  await journal.append("r", opening.version, 1, entries);
  const reconstructed = (await orchestrator.reconstructRunState("r"))!;
  let seq = 1;
  const context = {
    runId: "r", writerEpoch: 1, policyGate: { authorize: () => allow },
    isToolRevoked: () => false, nextSeq: () => ++seq, abortSignal: new AbortController().signal,
  };
  if (mode === "public") {
    const input = { ...context, intent: reconstructed.allIntentsByCallKey.get("B")!, toolSpec: tools[1],
      cancelAccepted: false, deadlineExceeded: false };
    const result = await orchestrator.reconcileUnsettledIntent(input);
    expect(result.settlement?.notStartedReason).toBe("checkpoint_required");
    const proposed = await orchestrator.probeIntent(input);
    if (typeof proposed === "function") await proposed();
    expect(trace).toEqual(["check:B", "check:B"]);
    return;
  }
  const slots = new ExecutionSlotLimiter(mode === "single" ? 1 : 2);
  const result = await resumeDurableCheckpoint({
    ...context, reconstructed, orchestrator, executionSlots: slots, lockCoordinator, writerLivenessGuard: writers.forRun("r"),
    catalogByName: new Map(tools.map(t => [t.name, t])), isCancelAccepted: () => false, isDeadlineExceeded: () => false,
    commitDispatchIntent: async entry => { expect([mode, entry.callKey]).toEqual(["mixed", "B"]); },
  });
  expect(result).toMatchObject({ kind: "turn", outcome: { settlements: [
    { callKey: "A", status: "ok" }, { callKey: "B", status: "ok" },
  ] } });
  expect(trace.slice(0, -2)).toEqual(mode === "mixed" ? ["check:A"] : ["check:A", "check:B"]);
  if (!parallel) expect(trace.slice(-2)).toEqual(["enter:A", "enter:B"]);
  expect([peak, slots.activeSlots, lockCoordinator.activeHoldCount]).toEqual([parallel ? 2 : 1, 0, 0]);
});
