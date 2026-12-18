import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import {
  createAgentEngine, DurableRecoveryOrchestrator, MemoryJournal, ResourceLockCoordinator, WriterLivenessTracker,
  type ArtifactSpillPort, type EngineToolSpec, type ModelPort,
} from "../durable.js";
import { computeArgsDigest } from "../tool-invocation-pipeline.js";
import { boundedSpillPort } from "../tool-output.js";

it("publishes late stop evidence to a shared memory journal without rewriting the terminal", async () => {
  const journal = new MemoryJournal(), finish = latch();
  const engine = createAgentEngine({ journal, modelPort: model() });
  const tools: EngineToolSpec[] = [{
    ...base, timeoutMs: 40,
    async execute() { await finish.wait; throw Object.assign(new Error("late"), clean); },
  }];
  const run = await engine.open("r", { target, input: "go", tools }, "i");
  const terminal = await run.waitForTerminal();
  try {
    expect(terminal.status).toBe("uncertain");
    expect(await journal.listUnverifiedWritersInDomain("report")).toHaveLength(1);
  } finally { finish.release(); }
  await expect.poll(async () => (await journal.listUnverifiedWritersInDomain("report")).length).toBe(0);
  const snapshot = await journal.snapshot("r");
  expect(snapshot?.facts.filter(f => f.type === "writer_termination_verified")).toHaveLength(1);
  expect(snapshot?.terminal).toEqual(terminal);
});

const target = { provider: "fixture", endpoint: "local", authDomain: "test", protocol: "openai-responses", model: "m" };
const allow = { decision: "allow", policyRev: "1" } as const;
const base = {
  name: "save", schema: { type: "object" }, version: "1", effectClass: "external",
  conflictDomain: "report", resolveResources: () => ["report:A"],
} as const;
const receipt = { committed: true, target: "A" };
const content = "a😀中文";
const sha256 = createHash("sha256").update(content).digest("hex");
const clean = { writerStopped: true, noExternalJob: true, effectNotStarted: true };

function latch() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

function model(): ModelPort {
  const seen = new Set<string>();
  return {
    canContinue: () => false,
    async *stream(request) {
      if (seen.has(request.runId)) {
        yield { type: "text_delta", text: "done" };
        yield { type: "turn_end", stopReason: "end_turn" };
        return;
      }
      seen.add(request.runId);
      const id = { sourceIndex: 0, providerCallId: "id" };
      yield { type: "tool_call_start", name: "save", ...id };
      yield { type: "tool_call_delta", argsFragment: "{}", ...id };
      yield { type: "tool_call_end", ...id };
      yield { type: "turn_end", stopReason: "tool_use" };
    },
  };
}

it.each(["cancel", "deadline", "timeout", "bad-ref", "success", "resume"])(
  "saves the receipt and releases the target before delivery (%s)", async mode => {
    const journal = new MemoryJournal(), locks = new ResourceLockCoordinator();
    const entered = latch(), finish = latch(), starts: string[] = [];
    const spillPort: ArtifactSpillPort = {
      async readPage() { throw new Error("unexpected read"); },
      async writeSpill(meta) {
        entered.release();
        await finish.wait;
        return { spillId: "sp", totalBytes: meta.totalBytes, inlineBytes: 1,
          sha256: mode === "bad-ref" ? "wrong" : meta.sha256 };
      },
    };
    const tools: EngineToolSpec[] = [{
      ...base, maxOutputBytes: 4, timeoutMs: mode === "timeout" ? 140 : 2500,
      async execute(_, ctx) {
        starts.push(ctx.runId);
        return { kind: "completed", content: ctx.runId === "A" ? content : "x", writeReceipt: receipt };
      },
    }];
    const options = { journal, modelPort: model(), lockCoordinator: locks, spillPort };
    const engine = createAgentEngine(options);
    const run = await engine.open("A", { target, tools, input: "go",
      limits: { deadlineMs: mode === "deadline" ? 250 : 4000 } }, "i");
    const terminal = run.waitForTerminal();
    void terminal.catch(() => undefined);
    try {
      await entered.wait;
      const expected = { executionStarted: true, status: "ok", writeReceipt: receipt,
        outputTruncated: true, content: [{ type: "text", text: "a" }], totalOutputBytes: 11, outputSha256: sha256 };
      expect((await journal.read("A", 0)).map(r => r.entry)).toContainEqual(expect.objectContaining({
        kind: "writer_state_update", writerLiveness: "terminated_verified", effectOutcome: "committed",
        settledSnapshot: expect.objectContaining({ ...expected, spillStatus: "spill_incomplete" }),
      }));
      expect(locks.activeHoldCount).toBe(0);
      expect(await journal.listUnverifiedWritersInDomain("report")).toHaveLength(0);
      if (mode === "cancel") await engine.submit("A", "stop", { type: "cancel" });
      const peer = await engine.open("B", { target, tools, input: "go", limits: { deadlineMs: 1000 } }, "i");
      expect((await peer.waitForTerminal()).status).toBe("completed");
      if (mode === "success" || mode === "bad-ref") finish.release();
      const result = mode === "resume"
        ? await (await createAgentEngine(options).resume("A", { tools })).waitForTerminal() : await terminal;
      expect(result.status).toBe(mode === "cancel" ? "cancelled" : mode === "deadline" ? "limit_exceeded" : "completed");
      expect(result.settlements).toHaveLength(1);
      expect(result.settlements[0]).toMatchObject({
        ...expected, spillStatus: mode === "success" ? "spilled" : mode === "resume" ? "spill_incomplete" : "spill_failed",
      });
      expect(starts).toEqual(["A", "B"]);
    } finally { finish.release(); }
  },
);

it.each(["timeout", "direct", "stopped", "no-proof", "prior-live", "late", "foreign-cause"])(
  "keeps the replay's effect evidence separate from the writer's liveness (%s)", async mode => {
    const journal = new MemoryJournal(), locks = new ResourceLockCoordinator();
    await journal.openRun({ runId: "r", inputId: "i", payloadDigest: "d", writerEpoch: 1 });
    const recovery = new DurableRecoveryOrchestrator(journal, locks, new WriterLivenessTracker());
    const finish = latch();
    const resolution = await recovery.reconcileUnsettledIntent({
      runId: "r", writerEpoch: 1, cancelAccepted: false, deadlineExceeded: false, nextSeq: () => 1,
      abortSignal: new AbortController().signal, isToolRevoked: () => false,
      intent: {
        callKey: "k", providerCallId: "p", sourceIndex: 0, toolName: "save", toolVersion: "1",
        args: {}, argsDigest: computeArgsDigest({}), effectClass: "external", conflictDomain: "report",
        targetResources: ["report:A"], effectIdempotencyKey: "r:k", dispatchPermit: "old", writerEpoch: 1,
        effectOutcome: "pending", writerLiveness: "alive", recoveryAttemptCount: 0, supportsIdempotentReplay: true,
      },
      policyGate: { authorize: () => allow, reauthorizeOnAcquire: () => allow },
      toolSpec: {
        ...base, timeoutMs: 40, supportsIdempotentReplay: true,
        async reconcile() {
          return mode === "prior-live" ? { state: "unknown" } : { state: "not_started", writerStopped: true };
        },
        async execute(_, ctx) {
          if (mode === "late") await finish.wait;
          else if (mode !== "direct") await new Promise<void>(resolve =>
            ctx.abortSignal.addEventListener("abort", () => resolve(), { once: true }));
          if (mode === "foreign-cause") throw new Error("wrapper", { cause: clean });
          throw Object.assign(new Error("failed"), mode === "no-proof" ? {} : mode === "stopped" ? { writerStopped: true } : clean);
        },
      },
    });
    const uncertain = mode !== "direct" && mode !== "timeout";
    expect(resolution.settlement).toMatchObject({ executionStarted: true, status: uncertain ? "uncertain" : "error" });
    expect(!!resolution.unconfirmed).toBe(uncertain);
    expect(locks.activeHoldCount).toBe(uncertain && mode !== "stopped" ? 1 : 0);
    finish.release();
    if (mode === "prior-live") recovery.releaseVerifiedWriterLock("r", "k", undefined, "old");
    if (mode === "late" || mode === "prior-live") {
      await new Promise(resolve => setImmediate(resolve));
      expect(locks.activeHoldCount).toBe(0);
      expect(resolution.settlement?.status).toBe("uncertain");
    }
  },
);

it("charges a timed out open until its late stream has really been aborted", async () => {
  let opens = 0, aborted = 0;
  const finish = latch();
  const port: ArtifactSpillPort = {
    async openSpillStream() {
      opens++;
      await finish.wait;
      return { write() {}, async finish() { throw new Error("unexpected finish"); }, abort() { aborted++; } };
    },
    async readPage() { throw new Error("unexpected read"); },
    async writeSpill() { throw new Error("unexpected spill"); },
  };
  const signal = new AbortController().signal;
  const pending = boundedSpillPort(port, signal, Date.now() + 50);
  try {
    await Promise.all(Array.from({ length: 4 }, () => expect(pending.openSpillStream!()).rejects.toThrow()));
    await expect(boundedSpillPort(port, signal).openSpillStream!()).rejects.toThrow(/busy/);
    expect(opens).toBe(4);
  } finally { finish.release(); }
  await new Promise(resolve => setImmediate(resolve));
  expect(aborted).toBe(4);
  await (await boundedSpillPort(port, signal).openSpillStream!()).abort?.();
  expect(aborted).toBe(5);
});
