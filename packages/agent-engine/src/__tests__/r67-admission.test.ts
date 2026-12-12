import { expect, it } from "vitest";
import {
  createAgentEngine, DurableRecoveryOrchestrator, MemoryJournal, ResourceLockCoordinator, WriterLivenessTracker,
  type EngineToolSpec, type ModelPort, type PolicyGate,
} from "../durable.js";
import { computeArgsDigest } from "../tool-invocation-pipeline.js";

const target = { provider: "fixture", endpoint: "local", authDomain: "test", protocol: "openai-responses", model: "m" };
const allow = { decision: "allow", policyRev: "1" } as const;
const base = { schema: { type: "object" as const }, conflictDomain: "report", version: "1" };
function latch() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { open, wait };
}

function model(names: string[], beforeTruncation?: Promise<void>): ModelPort {
  let first = true;
  return {
    canContinue: () => false,
    async *stream() {
      if (!first) {
        yield { type: "text_delta", text: "done" };
        yield { type: "turn_end", stopReason: "end_turn" };
        return;
      }
      first = false;
      for (const [sourceIndex, name] of names.entries()) {
        const id = { sourceIndex, providerCallId: name };
        yield { type: "tool_call_start", ...id, name };
        yield { type: "tool_call_delta", ...id, argsFragment: "{}" };
        yield { type: "tool_call_end", ...id };
      }
      await beforeTruncation;
      yield { type: "turn_end", stopReason: beforeTruncation ? "max_tokens" : "tool_use" };
    },
  };
}

it("allows early nested reads and refuses nested mutations before a truncated tail", async () => {
  const done = latch(), trace: string[] = [];
  const tools: EngineToolSpec[] = [{
    ...base, name: "reader", effectClass: "pure_read",
    async execute(_, ctx) {
      for (const name of ["read", "write"]) {
        const leaf = await ctx.invokeNestedTool!(name, {});
        trace.push(leaf.notStartedReason ?? leaf.status);
      }
      done.open();
      return "read";
    },
  }, {
    ...base, name: "read", effectClass: "pure_read", async execute() { trace.push("read"); return "ok"; },
  }, {
    ...base, name: "write", conflictDomain: "other", effectClass: "external",
    async execute() { trace.push("write"); return "bad"; },
  }];
  const engine = createAgentEngine({ modelPort: model(["reader"], done.wait), journal: new MemoryJournal() });
  const run = await engine.open("r", { target, input: "go", tools, limits: { deadlineMs: 2000 } }, "i");
  await run.waitForTerminal();
  expect(trace).toEqual(["read", "ok", "read_only_parent"]);
});

it.each(["resources", "authorize", "recheck", "version", "deadline", "sibling"])(
  "retires blocked preparation at %s without waiting for a late value", async stage => {
    const lockCoordinator = new ResourceLockCoordinator();
    const entered = latch(), finish = latch(), starts: string[] = [];
    const hold = async () => { entered.open(); await finish.wait; };
    const tools: EngineToolSpec[] = [{
      ...base, name: "save", effectClass: "external",
      async resolveResources() {
        if (stage === "resources" || stage === "sibling") await hold();
        return ["report:A"];
      },
      inspectResourceVersion: async () => { await hold(); return "v1"; },
      async execute() { starts.push("save"); return "bad"; },
    }, {
      ...base, name: "stop", conflictDomain: "stop", effectClass: "external",
      async execute() { await entered.wait; starts.push("stop"); return "done"; },
    }];
    const policyGate: PolicyGate = {
      async authorize(c) {
        if (c.toolName === "stop") return { ...allow, terminateAfterCall: true };
        if (stage === "authorize") await hold();
        if (stage === "version") return { decision: "require_approval", policyRev: "1", ticket: {
          requestId: "t", toolName: c.toolName, targetResources: c.targetResources, argsDigest: c.argsDigest,
          effectClass: c.effectClass, requiresCrossRestartDurability: false, deadlineMs: Date.now() + 60_000,
        } };
        return allow;
      },
      async reauthorizeOnAcquire() {
        if (stage === "recheck" || stage === "deadline") await hold();
        return allow;
      },
    };
    const sibling = stage === "sibling";
    const engine = createAgentEngine({ modelPort: model(sibling ? ["save", "stop"] : ["save"]), lockCoordinator });
    const run = await engine.open("r", {
      target, tools, input: "go", governance: { policyGate }, limits: { deadlineMs: stage === "deadline" ? 250 : 2500 },
    }, "i");
    try {
      await entered.wait;
      if (!sibling && stage !== "deadline") await engine.submit("r", "stop", { type: "cancel" });
      const terminal = await run.waitForTerminal();
      expect(terminal.status).toBe(sibling ? "completed" : stage === "deadline" ? "limit_exceeded" : "cancelled");
      expect(terminal.settlements[0]).toMatchObject({ status: "cancelled", toolName: "save" });
      expect(lockCoordinator.activeHoldCount).toBe(0);
    } finally { finish.open(); }
    await new Promise(resolve => setImmediate(resolve));
    expect(starts).toEqual(sibling ? ["stop"] : []);
  },
);

it.each(["stable", "changed", "cancelled"])("revalidates the original target on recovery (%s)", async mode => {
  const journal = new MemoryJournal(), locks = new ResourceLockCoordinator(), controller = new AbortController();
  await journal.openRun({ runId: "r", inputId: "i", payloadDigest: "p", writerEpoch: 1 });
  const recovery = new DurableRecoveryOrchestrator(journal, locks, new WriterLivenessTracker());
  const trace: string[] = [], finish = latch(), entered = latch();
  const append = journal.append.bind(journal);
  journal.append = async (...args) => {
    const committed = await append(...args);
    if (args[3].some(entry => entry.kind === "dispatch_intent" && entry.recoveryAttemptCount === 1))
      trace.push("commit");
    return committed;
  };
  const argsDigest = computeArgsDigest({});
  const result = recovery.reconcileUnsettledIntent({
    runId: "r", writerEpoch: 1, cancelAccepted: false, deadlineExceeded: false, nextSeq: () => 1,
    abortSignal: controller.signal, isToolRevoked: () => false,
    intent: {
      callKey: "k", providerCallId: "p", sourceIndex: 0, toolName: "save", toolVersion: "1",
      args: {}, argsDigest, effectClass: "external", conflictDomain: "report", targetResources: ["report:A"],
      effectIdempotencyKey: "r:k", dispatchPermit: "old", writerEpoch: 1, effectOutcome: "pending",
      writerLiveness: "alive", recoveryAttemptCount: 0,
    },
    approvedTicket: {
      requestId: "t", toolName: "save", toolVersion: "1", argsDigest, effectClass: "external",
      targetResources: ["report:A"], deadlineMs: Date.now() + 60000, requiresCrossRestartDurability: false,
    },
    toolSpec: {
      ...base, name: "save", effectClass: "external",
      async reconcile() { return { state: "not_started", writerStopped: true }; },
      async resolveResources() {
        trace.push("holds=" + locks.activeHoldCount);
        entered.open();
        if (mode === "cancelled") await finish.wait;
        return [mode === "changed" ? "report:B" : "report:A"];
      },
      async execute() { trace.push("execute"); return "ok"; },
    },
    policyGate: {
      authorize: () => allow,
      reauthorizeOnAcquire() { trace.push("recheck"); return allow; },
    },
  });
  try {
    await entered.wait;
    if (mode === "cancelled") controller.abort();
    const { settlement } = await result;
    expect(settlement?.status).toBe(mode === "changed" ? "denied" : mode === "stable" ? "ok" : "cancelled");
    expect(locks.activeHoldCount).toBe(0);
  } finally { finish.open(); }
  await new Promise(resolve => setImmediate(resolve));
  expect(trace).toEqual(mode === "stable" ? ["holds=1", "recheck", "commit", "execute"] : ["holds=1"]);
  expect((await journal.read("r")).flatMap(({ entry }) =>
    entry.kind === "dispatch_intent" ? [entry.recoveryAttemptCount] : [])).toEqual(mode === "stable" ? [0, 1] : []);
});
