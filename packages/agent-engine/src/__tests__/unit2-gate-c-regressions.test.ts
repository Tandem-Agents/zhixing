import { SharedBudgetLineageCoordinator } from "../budget-lineage.js";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isHardBudgetExceeded } from "../retry-and-budget.js";
import { FileArtifactSpillStore } from "../artifact-spill.js";
import {
  ExecutionStartRefusedError,
  pickModelOrigin,
  type EngineToolSpec,
  type JournalPort,
  type JournalRecord,
  type ModelPort,
  type ModelStreamFrame,
  type ModelTargetDescriptor,
  type NormalizedTokenUsage,
  type PolicyGate,
  type ProgressEvent,
} from "../contracts.js";
import { FileTransactionalJournal } from "../durable-journal.js";
import { createAgentEngine } from "../engine.js";
import { DualSpeedEventHub, MemoryJournal } from "../memory-journal.js";
import { RunCommitChannel } from "../commit-channel.js";
import { ExecutionSlotLimiter, ResourceLockCoordinator } from "../resource-lock.js";
import { childMembership, inspectOutcome, openingInputIndex, readJournalCommandReceipt } from "../journal-state-reducer.js";
import { countUnconsumedAcceptedInputsInSnapshot } from "../durable-control-plane.js";
import { computeArgsDigest, toolAdmission } from "../tool-invocation-pipeline.js";
import { DurableRecoveryOrchestrator, serializeRunSpecHeader } from "../recovery-orchestrator.js";
import { WriterLivenessTracker } from "../writer-liveness.js";
import { InMemoryBudgetLease } from "../retry-and-budget.js";
import { CommandReceiptStore } from "../run-inbox.js";

const TEST_TARGET: ModelTargetDescriptor = {
  provider: "mock",
  endpoint: "https://mock.local",
  authDomain: "default",
  protocol: "openai-responses",
  model: "mock-gate-c",
  maxOutputTokens: 10,
};

function mkUsage(inputTokens: number, outputTokens: number): NormalizedTokenUsage {
  return {
    totalInputTokens: inputTokens,
    uncachedInputTokens: inputTokens,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens,
    authoritative: true,
  };
}

function makeScriptedPort(
  turns: readonly ((req: Parameters<ModelPort["stream"]>[0]) => AsyncIterable<ModelStreamFrame>)[],
): { readonly port: ModelPort; readonly calls: Parameters<ModelPort["stream"]>[0][] } {
  let idx = 0;
  const calls: Parameters<ModelPort["stream"]>[0][] = [];
  return {
    calls,
    port: {
      canContinue: () => true,
      stream(req) {
        calls.push(req);
        const fn = turns[idx++];
        if (!fn) {
          return (async function* (): AsyncIterable<ModelStreamFrame> {
            yield { type: "turn_start", frameSeq: 1 };
            yield { type: "text_delta", frameSeq: 2, text: "done" };
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn", usage: mkUsage(10, 5) };
          })();
        }
        return fn(req);
      },
    },
  };
}

function mkUsageTextTurn(text: string, inputTokens: number, outputTokens: number) {
  return async function* (): AsyncIterable<ModelStreamFrame> {
    yield { type: "turn_start", frameSeq: 1 };
    yield { type: "text_delta", frameSeq: 2, text };
    yield {
      type: "turn_end",
      frameSeq: 3,
      stopReason: "end_turn",
      usage: mkUsage(inputTokens, outputTokens),
    };
  };
}

function mkToolTurn(
  calls: readonly {
    readonly id: string;
    readonly name: string;
    readonly args: Record<string, unknown>;
  }[],
  usage?: { readonly inputTokens: number; readonly outputTokens: number },
) {
  return async function* (): AsyncIterable<ModelStreamFrame> {
    let seq = 1;
    yield { type: "turn_start", frameSeq: seq++ };
    for (let i = 0; i < calls.length; i++) {
      const c = calls[i]!;
      yield {
        type: "tool_call_start",
        frameSeq: seq++,
        sourceIndex: i,
        providerCallId: c.id,
        name: c.name,
      };
      yield {
        type: "tool_call_delta",
        frameSeq: seq++,
        sourceIndex: i,
        providerCallId: c.id,
        argsFragment: JSON.stringify(c.args),
      };
      yield {
        type: "tool_call_end",
        frameSeq: seq++,
        sourceIndex: i,
        providerCallId: c.id,
      };
    }
    yield {
      type: "turn_end",
      frameSeq: seq++,
      stopReason: "tool_use",
      ...(usage ? { usage: mkUsage(usage.inputTokens, usage.outputTokens) } : {}),
    };
  };
}

async function waitHandleParked(
  h: Awaited<ReturnType<ReturnType<typeof createAgentEngine>["open"]>>,
): Promise<void> {
  for (let i = 0; i < 250; i++) {
    if ((await h.getSnapshot())?.parked === true) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Run ${h.runId} did not park within timeout`);
}

describe("Unit 2 Gate C Architectural & Correctness Regressions ([ARCH-3], [BUG-1..3, 5, 8..10])", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "zx-u2-gatec-"));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  });

  it("binds capacity and the real parent lease for every admitted recovery execution", async () => {
    for (const mode of ["first", "new-job", "idempotent", "idempotent-job", "same-job", "legacy-no-permit", "unknown", "child-already-ran"] as const) {
      const idempotent = mode === "idempotent" || mode === "idempotent-job" || mode === "same-job";
      const returnsJob = mode === "new-job" || mode === "idempotent-job" || mode === "same-job";
      const admitted = mode === "first" || mode === "legacy-no-permit" || returnsJob || idempotent;
      const journal =
        returnsJob
          ? new FileTransactionalJournal({ rootDir: path.join(tmpDir, mode) })
          : new MemoryJournal();
      await journal.openRun({ runId: "r", inputId: "i", payloadDigest: "p", writerEpoch: 1 });
      const locks = new ResourceLockCoordinator(),
        slots = new ExecutionSlotLimiter(1);
      const liveness = new WriterLivenessTracker();
      if (mode === "same-job") liveness.bindWriterJobId("r", "p", "fresh");
      if (returnsJob) liveness.markWriterTerminated("r", {
        callKey: "p", ...(mode === "same-job" ? { jobId: "fresh" } : {}),
      });
      const orchestrator = new DurableRecoveryOrchestrator(journal, locks, liveness);
      let parents = 0,
        children = 0,
        drains = 0;
      const intent = {
      callKey: "p",
      providerCallId: "p",
      sourceIndex: 0,
      toolName: "parent",
      effectClass: "external",
      effectIdempotencyKey: "r:p",
      dispatchPermit: mode === "legacy-no-permit" ? undefined : "original",
      supportsIdempotentReplay: idempotent || mode === "legacy-no-permit",
      argsDigest: computeArgsDigest({}),
      args: {},
      targetResources: ["workspace:p"],
      conflictDomain: "workspace",
      writerEpoch: 1,
      effectOutcome: "pending",
      writerLiveness: "alive",
      recoveryAttemptCount: 0,
    } as const;
      if (mode === "legacy-no-permit") await journal.append("r", 0, 1, [{ kind: "dispatch_intent", ...intent }]);
      const result = await orchestrator.reconcileUnsettledIntent({
        runId: "r",
        writerEpoch: 1,
        cancelAccepted: false,
        deadlineExceeded: false,
        isToolRevoked: () => false,
        abortSignal: new AbortController().signal,
        nextSeq: () => 1,
        intent,
        policyGate: {
          authorize: () => ({ decision: "allow", policyRev: "1" }),
          reauthorizeOnAcquire: () => ({ decision: "allow", policyRev: "1" }),
        },
        toolSpec: {
          name: "parent",
          effectClass: "external",
          schema: { type: "object", properties: {} },
          supportsIdempotentReplay: idempotent || mode === "legacy-no-permit",
          conflictDomain: "workspace",
          reconcile: async () =>
            mode === "unknown" || mode === "legacy-no-permit" || idempotent
              ? { state: "unknown", writerStopped: false }
              : { state: "not_started", writerStopped: true },
          execute: async (_args, ctx) => {
            parents++;
            expect((await journal.snapshot("r"))?.recoveredWriters?.p).toMatchObject({
              dispatchPermit: ctx.dispatchPermit, recoveryAttemptCount: 1, writerLiveness: "alive",
            });
            await ctx.invokeNestedTool!("child", {});
            return returnsJob
              ? {
                  kind: "accepted",
                  jobId: "fresh",
                  ownerEpoch: 1,
                  deadlineMs: Date.now() + 60000,
                  targetResources: ["workspace:p"],
                }
              : "done";
          },
        },
        firstExecution: {
          slots,
          hasPriorChild: mode === "child-already-ran",
          bindParent: () => ({
            async invoke(name, _args, signal, parentLease) {
              children++;
              expect(signal.aborted).toBe(false);
              expect(parentLease?.keys).toEqual(["workspace:p"]);
              expect(slots.activeSlots).toBe(1);
              return {
                kind: "settled",
                settlement: {
                  kind: "tool_settlement",
                  seq: 1,
                  callKey: "p:nested:0",
                  providerCallId: "p:nested:0",
                  toolName: name,
                  status: "ok",
                  isError: false,
                  content: [],
                },
              };
            },
            async drain() {
              drains++;
            },
          }),
        },
      });
      expect([parents, children, drains]).toEqual(
        admitted ? [1, 1, 1] : [0, 0, 0],
      );
      expect((await journal.read("r")).flatMap(({ entry }) =>
        entry.kind === "dispatch_intent" ? [entry.recoveryAttemptCount] : [])).toEqual(admitted ? [0, 1] : []);
      if (returnsJob) {
        expect(result.parkedJob?.jobId).toBe("fresh");
        expect(locks.activeHoldCount).toBe(mode === "same-job" ? 0 : 1);
        expect(slots.activeSlots).toBe(0);
        orchestrator.releaseVerifiedWriterLock("r", "p", "fresh");
      } else expect(result.settlement?.status).toBe(admitted ? "ok" : "uncertain");
      if (mode === "legacy-no-permit") {
        expect(locks.activeHoldCount).toBe(1);
        orchestrator.releaseVerifiedWriterLock("r", "p", undefined, undefined, 1);
      }
      if (mode === "idempotent") {
        expect(locks.activeHoldCount).toBe(1);
        orchestrator.releaseVerifiedWriterLock("r", "p", undefined, "original");
      }
      expect(locks.activeHoldCount).toBe(0);
      expect(slots.activeSlots).toBe(0);
    }
  });

  it("retires only the proven dispatch across control retries, compaction and peer readers", async () => {
    const rootDir = path.join(tmpDir, "writer-proofs");
    const modelPort: ModelPort = { canContinue: () => false, async *stream() { yield { type: "turn_end", stopReason: "end_turn", frameSeq: 1 }; } };
    for (const journal of [new MemoryJournal(), new FileTransactionalJournal({ rootDir })]) {
      const peer = journal instanceof FileTransactionalJournal ? new FileTransactionalJournal({ rootDir }) : journal;
      const control = createAgentEngine({ journal: peer, modelPort });
      for (const runId of ["overlap", "old-stopped", "legacy-overlap"]) {
        const firstStopped = runId === "old-stopped";
        const prePermit = runId === "legacy-overlap";
        await journal.openRun({ runId, inputId: "i", payloadDigest: "p", writerEpoch: 1 });
        const intent = { kind: "dispatch_intent" as const, callKey: "k", toolName: "write", effectClass: "external" as const,
          effectIdempotencyKey: "effect", argsDigest: "args", conflictDomain: runId, targetResources: [runId + ":doc"],
          effectOutcome: "pending" as const, writerLiveness: "alive" as const };
        const append = async (entries: JournalRecord["entry"][]) =>
          journal.append(runId, (await journal.snapshot(runId))!.version, 1, entries);
        const stopped = (commandId: string, dispatchPermit?: string, dispatchVersion?: number) =>
          control.submit(runId, commandId, { type: "writer_termination_proof", callKey: "k", dispatchPermit, dispatchVersion, evidence: "stopped" });
        await append([{ ...intent, dispatchPermit: prePermit ? undefined : "A" }]);
        if (firstStopped) expect((await stopped("before-retry")).status).toBe("consumed");
        await append([{ ...intent, dispatchPermit: "B", recoveryAttemptCount: 1 }]);
        if (firstStopped) expect((await stopped("before-retry")).status).toBe("consumed");
        await expect(stopped("ambiguous")).rejects.toThrow(/dispatchPermit or jobId/);
        expect(await peer.listUnverifiedWritersInDomain(runId)).toHaveLength(1);
        expect((await stopped("B-stopped", "B")).status).toBe("consumed");
        if (journal instanceof FileTransactionalJournal) await journal.compactRun(runId);
        const snapshot = await peer.snapshot(runId);
        expect(snapshot?.recoveredWriters?.k?.writerLiveness).toBe("terminated_verified");
        expect(snapshot?.recoveredWriters?.k?.priorWriter?.dispatchPermit).toBe(firstStopped || prePermit ? undefined : "A");
        if (prePermit) expect(snapshot?.recoveredWriters?.k?.priorWriter?.dispatchVersion).toBe(1);
        expect(await peer.isWriterVerifiedTerminated(runId, "k")).toBe(firstStopped);
        if (!firstStopped) {
          const locks = new ResourceLockCoordinator();
          const narrow: JournalPort = {
            isDurable: true, authorityId: peer.authorityId,
            openRun: peer.openRun.bind(peer), snapshot: peer.snapshot.bind(peer), read: peer.read.bind(peer),
            claimRun: peer.claimRun.bind(peer), append: peer.append.bind(peer),
            listUnverifiedWritersInDomain: peer.listUnverifiedWritersInDomain.bind(peer),
          };
          const cold = new DurableRecoveryOrchestrator(narrow, locks, new WriterLivenessTracker());
          await cold.ensureDomainLocksReconstructed(runId);
          expect(locks.activeHoldCount).toBe(1);
          await cold.refreshWriterProofs(snapshot!);
          expect(locks.activeHoldCount).toBe(1);
          expect(await peer.listUnverifiedWritersInDomain(runId)).toHaveLength(1);
          expect((await stopped("A-stopped", prePermit ? undefined : "A", prePermit ? 1 : undefined)).status).toBe("consumed");
          await cold.refreshWriterProofs((await peer.snapshot(runId))!);
          expect(locks.activeHoldCount).toBe(0);
        }
        expect(await peer.listUnverifiedWritersInDomain(runId)).toHaveLength(0);
        expect(await peer.isWriterVerifiedTerminated(runId, "k")).toBe(true);
      }
    }
  });

  it("publishes the parent binding and named child together on both journals", async () => {
    for (const journal of [new MemoryJournal(),new FileTransactionalJournal({rootDir:path.join(tmpDir,"atomic-child")})]) {
      await journal.openRun({runId:"p",inputId:"p-in",payloadDigest:"p",writerEpoch:1});
      const child = {runId:"c",expectedVersion:-1,writerEpoch:1,entries:[],create:{
        inputId:"c-in",payloadDigest:"c",persistedSpec:serializeRunSpecHeader({target:TEST_TARGET,input:"child",parentRunId:"p"}),
      }};
      const fact = {kind:"fact" as const,event:{channel:"fact" as const,type:"subrun_spawned" as const,runId:"p",seq:1,version:1,
        childRunId:"c",childInputId:"c-in",depth:1,contextMode:"isolated" as const}};
      const parent = {runId:"p",expectedVersion:0,writerEpoch:1,entries:[fact]};
      await expect(journal.commitMultiRun([child,{...parent,expectedVersion:3}])).rejects.toMatchObject({code:"version_conflict"});
      expect(await journal.snapshot("c")).toBeUndefined();
      expect((await journal.snapshot("p"))?.facts).toHaveLength(0);
      await journal.commitMultiRun([child,parent]);
      expect(await journal.snapshot("c")).toMatchObject({parentRunId:"p",openInputId:"c-in",version:0});
      expect((await journal.snapshot("p"))?.facts).toEqual([fact.event]);
      await expect(journal.commitMultiRun([child,parent])).rejects.toMatchObject({code:"version_conflict"});
      expect((await journal.snapshot("p"))?.facts).toEqual([fact.event]);
    }
  });

  it("restores the latest child relationship after a failed spawn and a successful retry", () => {
    const fact = { channel: "fact" as const, runId: "parent", childRunId: "child" };
    const spawn = { ...fact, type: "subrun_spawned" as const, depth: 1, contextMode: "isolated" as const };
    const first = { ...spawn, seq: 1, version: 1 };
    const failed = { ...fact, type: "subrun_spawn_failed" as const, reason: "storage", seq: 2, version: 2 };
    expect(childMembership([first, failed]).get("child")).toBe("failed");
    const retry = { ...spawn, seq: 3, version: 3 };
    expect(childMembership([first, failed, retry]).get("child")).toBe("foreground");
    expect(childMembership([first, retry, { ...failed, seq: 4, version: 4 }]).get("child")).toBe("foreground");
  });

  it("wakes the first pending model pull even if iterator disposal throws synchronously", async () => {
    let pulling!: () => void;
    const entered = new Promise<void>(resolve => { pulling = resolve; });
    const close = vi.fn(() => { throw new Error("iterator cleanup failed"); });
    const { port, calls } = makeScriptedPort([() => ({ [Symbol.asyncIterator]: () => ({
      next: () => new Promise<IteratorResult<never>>(() => pulling()), return: close,
    }) })]);
    const owner = createAgentEngine({ modelPort: port });
    const handle = await owner.open("r", { target: TEST_TARGET, input: "start" }, "i");
    await entered;
    await owner.submit(handle, "stop", { type: "cancel" });
    expect((await handle.waitForTerminal()).status).toBe("cancelled");
    expect(calls.map(c => c.abortSignal.aborted)).toEqual([true]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("ends an ordinary delegated child scope when its parent returns normally", async () => {
    let parentSignal: AbortSignal | undefined;
    let delegatedSignal: AbortSignal | undefined;
    const admission = toolAdmission({
      admitStart: (_request, begin) => begin(), isDurableJournal: false,
      policyGate: { authorize: async () => ({ decision: "allow", policyRev: "1" }) },
    }, {
      name: "parent", schema: { type: "object" }, effectClass: "pure_read",
      async execute(_args, ctx) {
        parentSignal = ctx.abortSignal;
        await ctx.invokeNestedTool!("leaf", {});
        return "finished";
      },
    }, new AbortController().signal);
    const outcome = await admission.start({
      runId: "r", writerEpoch: 1, callKey: "r:parent",
      dispatchPermit: "permit", effectIdempotencyKey: "effect", args: {},
      invokeNestedTool: async (name, _args, signal) => {
        delegatedSignal = signal;
        return {kind: "tool_settlement", seq: 1, callKey: "leaf", providerCallId: "leaf",
          toolName: name, status: "ok", isError: false, content: []};
      },
    }, { argsDigest: computeArgsDigest({}), targetResources: [], conflictDomain: "*" });
    expect(outcome.kind).toBe("completed");
    expect(parentSignal?.aborted).toBe(false);
    expect(delegatedSignal?.aborted).toBe(true);
  });

  it("requires a durable writer index at tool acquisition and preserves the forwarded adapter path", async () => {
    for (const forward of [false, true]) {
      const backing = new FileTransactionalJournal({rootDir:path.join(tmpDir, String(forward))});
      const journal: JournalPort = {
        isDurable:true, openRun:backing.openRun.bind(backing), snapshot:backing.snapshot.bind(backing),
        read:backing.read.bind(backing), append:backing.append.bind(backing),
        admitStart:backing.admitStart.bind(backing),
        ...(forward ? {listUnverifiedWritersInDomain:backing.listUnverifiedWritersInDomain.bind(backing)} : {}),
      };
      let executions = 0;
      const model = makeScriptedPort([mkToolTurn([{id:"one",name:"read_one",args:{}}])]);
      const engine = createAgentEngine({journal,modelPort:model.port});
      const handle = await engine.open("domain-test",{input:"read",target:TEST_TARGET,tools:[{
        name:"read_one",schema:{type:"object",properties:{}},effectClass:"pure_read",conflictDomain:"sample",
        async execute(){executions++; return "one";}
      }]}, "input");
      const terminal = await handle.waitForTerminal();
      expect(executions).toBe(forward ? 1 : 0);
      expect(terminal.settlements.find(x=>x.toolName==="read_one")).toMatchObject(forward
        ? {status:"ok"} : {status:"denied",notStartedReason:"writer_index_unavailable"});
    }
  });

  it("validates the foreground relation even when the parent is recorded only in the original header", async () => {
    const j = new MemoryJournal();
    for (const [runId, parentRunId] of [["p"], ["c", "p"]] as const) {
      await j.openRun({ runId, inputId: runId, payloadDigest: runId, writerEpoch: 1,
        persistedSpec: serializeRunSpecHeader({ target: TEST_TARGET, input: runId, ...(parentRunId ? { parentRunId } : {}) }) });
    }
    let transferred = false;
    const narrow: JournalPort = {
      isDurable: false, openRun: j.openRun.bind(j), append: j.append.bind(j), read: j.read.bind(j),
      async snapshot(id) {
        if (id === "p" && !transferred) {
          transferred = true;
          const base = { channel: "fact" as const, seq: 1, version: 1, transferId: "transfer", controllerId: "background" };
          await j.commitMultiRun([
            { runId: "p", expectedVersion: 0, writerEpoch: 1, entries: [{ kind: "fact",
              event: { ...base, type: "subrun_detached_from_parent", runId: "p", childRunId: "c" } }] },
            { runId: "c", expectedVersion: 0, writerEpoch: 1, entries: [{ kind: "fact",
              event: { ...base, type: "subrun_promoted_to_background", runId: "c", parentRunId: "p" } }] },
          ]);
        }
        const snap = await j.snapshot(id);
        if (!snap || id !== "c") return snap;
        const projected = { ...snap };
        delete projected.parentRunId;
        return projected;
      },
    };
    const coordinator = new SharedBudgetLineageCoordinator(narrow);
    const view = await coordinator.readCommittedLineage((await narrow.snapshot("c"))!);
    expect(transferred).toBe(true);
    expect(view.snap.version).toBe(1);
    expect(view.ancestors).toEqual([]);
  });

  it("keeps an unconfirmed outcome at its original version while another committed fact advances the channel", async () => {
    for (const [wrote, external] of [[false, "fact"], [false, "notification"], [true, "fact"]] as const) {
      const backing = new MemoryJournal();
      const runId = "pending";
      await backing.openRun({ runId, inputId: "initial", payloadDigest: "initial", writerEpoch: 1 });
      let readable = false, writes = 0;
      const journal: JournalPort = {
        isDurable: false, openRun: backing.openRun.bind(backing), snapshot: backing.snapshot.bind(backing),
        async read(...args) {
          if (!readable) throw new Error("read unavailable");
          return backing.read(...args);
        },
        async append(...args) {
          if (++writes === 1) {
            if (wrote) await backing.append(...args);
            throw new Error("write unconfirmed");
          }
          return backing.append(...args);
        },
      };
      const channel = new RunCommitChannel(runId, journal, 1, 0, new DualSpeedEventHub(), f => f());
      const onCanonical = vi.fn(), onCommitted = vi.fn();
      await expect(channel.commitKnownOutcome([{ kind: "canonical", item: {
        kind: "user_input", seq: channel.nextSeq(), commandId: "extra", parts: [{ type: "text", text: "delivered" }],
      } }], { onCanonical, onCommitted })).rejects.toThrow("write unconfirmed");
      const v = wrote ? 1 : 0;
      await backing.append(runId, v, 1, external === "notification" ? [
        { kind: "buffered_notification", requestId: "approval", commandId: "external", payload: { approved: true } },
      ] : [{ kind: "fact", event: { channel: "fact", type: "permission_revoked",
        runId, seq: v + 1, version: v + 1, commandId: "external", toolName: "read" } }]);
      channel.syncExternalSnapshot((await backing.snapshot(runId))!, await backing.read(runId));
      await expect(channel.flushPendingOutcomes()).rejects.toThrow();
      expect(writes).toBe(1);
      expect(onCommitted).not.toHaveBeenCalled();
      readable = true;
      await channel.flushPendingOutcomes();
      await channel.flushPendingOutcomes();
      expect((await backing.snapshot(runId))!.items.filter(item => item.kind === "user_input" && item.commandId === "extra")).toHaveLength(1);
      expect(onCanonical).toHaveBeenCalledTimes(1);
      expect(onCommitted).toHaveBeenCalledTimes(1);
    }
  });

  it("recognizes the effective input close at its original delivery position and rejects an unrelated slot", async () => {
    const journal = new FileTransactionalJournal({ rootDir: path.join(tmpDir, "compacted-input") });
    const runId = "r", commandId = "note", slot = { kind: "input" as const, commandId };
    await journal.openRun({ runId, inputId: "opening", payloadDigest: "p", writerEpoch: 1 });
    await journal.append(runId, 0, 1, [
      { kind: "buffered_notification", requestId: commandId, commandId, slot, payload: { notificationKind: "queued_input" } },
      { kind: "command_receipt", commandId, digest: "d", receipt: { runId, commandId, status: "accepted_in_run" } },
    ]);
    const consumed = { kind: "notification_consumed" as const, requestId: commandId, slot, commandId };
    const entries: JournalRecord["entry"][] = [
      { kind: "canonical", item: { kind: "user_input", commandId, seq: 2, acceptedSeq: 1, parts: [{ type: "text", text: "delivered" }] } },
      consumed, { kind: "command_receipt", commandId, digest: "d", receipt: { runId, commandId, status: "consumed" } },
    ];
    await journal.append(runId, 2, 1, entries);
    await journal.compactRun(runId, 5);
    const proof = (middle: JournalRecord["entry"]) => inspectOutcome(journal, runId, { version: 2, epoch: 1, entries: [entries[0]!, middle, entries[2]!] });
    expect((await journal.read(runId, 2)).map(r => r.version)).toEqual([3, 5]);
    expect(await proof(consumed)).toBe("committed");
    expect(await proof({ ...consumed, slot: { kind: "approval", requestId: commandId } })).not.toBe("committed");
    expect(await proof({ ...consumed, commandId: "other" })).not.toBe("committed");
    await journal.append(runId, 5, 1, [{ kind: "fact", event: { type: "run_terminal", channel: "fact", runId, version: 6, seq: 3,
      terminal: { runId, terminalSeq: 3, version: 6, status: "completed", cancelAccepted: false, finalOutputText: "",
        settlements: [], unconfirmedEffects: [], unconsumedInputs: [], usage: mkUsage(0, 0) } } }]);
    await journal.compactRun(runId, 6);
    expect(await proof(consumed)).toBe("committed");
    expect(await proof({ ...consumed, slot: { kind: "approval", requestId: commandId } })).not.toBe("committed");
  });

  it("confirms the entire mixed result after a cut and an unrelated control write", async () => {
    const journal = new FileTransactionalJournal({ rootDir: path.join(tmpDir, "mixed-outcome") });
    const runId = "mixed";
    await journal.openRun({ runId, inputId: "first", payloadDigest: "d", writerEpoch: 1 });
    const entries: JournalRecord["entry"][] = [
      { kind: "parked_state", state: null },
      { kind: "in_flight_turn", state: null },
      { kind: "canonical", confirmOutcome: true, item: {
        kind: "user_input", commandId: "a", seq: 1, parts: [{ type: "text", text: "saved" }],
      } },
    ];
    await journal.append(runId, 0, 1, entries);
    await journal.append(runId, 3, 1, [{ kind: "buffered_notification", requestId: "b", commandId: "b", payload: { approved: true } }]);
    for (const cut of [1, 3, 4]) {
      await journal.compactRun(runId, cut);
      expect((await journal.read(runId)).filter(row => row.entry.kind === "parked_state").map(row => row.version)).toEqual([1]);
      const inspect = (batch: readonly JournalRecord["entry"][]) => inspectOutcome(journal, runId, { version: 0, epoch: 1, entries: batch });
      expect(await inspect(entries)).toBe("committed");
      expect(await inspect([entries[1]!, entries[0]!, entries[2]!])).not.toBe("committed");
    }
  });

  it("reads a compacted outcome at its original missing position without mutating history", async () => {
    const journal = new FileTransactionalJournal({ rootDir: path.join(tmpDir, "outcome-read") });
    const runId = "result";
    await journal.openRun({ runId, inputId: "first", payloadDigest: "d", writerEpoch: 1 });
    const batch: JournalRecord["entry"][] = [
      { kind: "in_flight_turn", state: null, confirmOutcome: true },
      { kind: "canonical", item: { kind: "user_input", seq: 1, commandId: "a", parts: [{ type: "text", text: "delivered" }] } },
    ];
    await journal.append(runId, 0, 1, batch);
    await journal.compactRun(runId, 2);
    const rows = await journal.read(runId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ version: 1, writerEpoch: 1, entry: { kind: "compacted_outcome" } });
    expect(await journal.read(runId, 1)).toEqual([]);
    expect(await inspectOutcome(journal, runId, { version: 0, epoch: 1, entries: batch })).toBe("committed");
    expect(await inspectOutcome(journal, runId, { version: 0, epoch: 1, entries: batch.slice(0, 1) })).toBe("unknown");
    await expect(journal.append(runId, 2, 1, [rows[0]!.entry])).rejects.toThrow("read-only");
    expect((await journal.snapshot(runId))?.version).toBe(2);
  });

  it("does not append again when compaction leaves no witness for an unconfirmed transient update", async () => {
    const backing = new FileTransactionalJournal({ rootDir: path.join(tmpDir, "unknown-cut") });
    const runId = "r";
    await backing.openRun({ runId, inputId: "input", payloadDigest: "p", writerEpoch: 1 });
    let writes = 0;
    const journal: JournalPort = {
      isDurable: true, openRun: backing.openRun.bind(backing), read: backing.read.bind(backing), snapshot: backing.snapshot.bind(backing),
      async append(...args) {
        writes++;
        const result = await backing.append(...args);
        await backing.compactRun(runId, result.version);
        throw new Error("lost acknowledgment");
      },
    };
    const channel = new RunCommitChannel(runId, journal, 1, 0, new DualSpeedEventHub(), f => f());
    const published = vi.fn();
    await expect(channel.commitKnownOutcome([{ kind: "in_flight_turn", state: null }], { onCommitted: published })).rejects.toThrow();
    await expect(channel.flushPendingOutcomes()).rejects.toThrow();
    expect(writes).toBe(1);
    expect(published).not.toHaveBeenCalled();
    expect((await backing.snapshot(runId))?.version).toBe(1);
  });

  it("carries accepted inputs and effective tool revocations with the shared memory run", async () => {
    const journal = new MemoryJournal();
    let enter!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { enter = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const old = createAgentEngine({ journal, modelPort: makeScriptedPort([async function* (): AsyncIterable<ModelStreamFrame> {
      enter();
      await gate;
      yield* mkUsageTextTurn("old", 1, 1)();
    }]).port });
    const next = makeScriptedPort([mkToolTurn([{ id: "r", name: "read", args: {} }]), mkUsageTextTurn("new", 1, 1)]);
    const successor = createAgentEngine({ journal, modelPort: next.port });
    const execute = vi.fn(async () => "ok");
    const tools: EngineToolSpec[] = [{ name: "read", effectClass: "pure_read", schema: { type: "object" }, execute }];
    const h = await old.open("shared", { target: TEST_TARGET, input: "first", tools }, "i");
    const command = { type: "append_input" as const, parts: [{ type: "text" as const, text: "second-message" }] };
    try {
      await started;
      expect((await old.submit(h, "extra", command)).status).toBe("accepted_in_run");
      expect((await old.submit(h, "restrict", { type: "revoke_permission", toolName: "read" })).status).toBe("consumed");
      const snap = (await h.getSnapshot())!;
      expect(snap.revokedTools).toContain("read");
      expect(Object.values(snap.bufferedNotifications ?? {}).some(entry => entry.commandId === "extra")).toBe(true);
      const result = await (await successor.resume("shared", { tools })).waitForTerminal();
      const delivered = next.calls.some(req => JSON.stringify(req.messages).includes("second-message"));
      expect(delivered || result.unconsumedInputs.some(u => u.commandId === "extra" && JSON.stringify(u.parts).includes("second-message"))).toBe(true);
      expect(execute).not.toHaveBeenCalled();
      expect(await old.submit(h, "extra", command)).toEqual(await successor.submit("shared", "extra", command));
    } finally {
      release();
    }
  });

  it("distinguishes reattachment, explicit takeover and duplicate resume while prior drivers are still returning", async () => {
    const journal = new MemoryJournal();
    function held(text: string) {
      let enter!: () => void, release!: () => void;
      const started = new Promise<void>(resolve => { enter = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      return { started, release, turn: async function* (): AsyncIterable<ModelStreamFrame> {
        enter();
        await gate;
        yield* mkUsageTextTurn(text, 1, 1)();
      } };
    }
    const old = held("old"), peer = held("peer"), winner = held("winner");
    const a = createAgentEngine({ journal, modelPort: makeScriptedPort([old.turn, winner.turn]).port });
    const b = createAgentEngine({ journal, modelPort: makeScriptedPort([peer.turn]).port });
    const runId = "owner", spec = { target: TEST_TARGET, input: "report" };
    try {
      await a.open(runId, spec, "input");
      await old.started;
      await b.resume(runId);
      await peer.started;
      const attached = await a.open(runId, spec, "input");
      expect((await attached.getSnapshot())?.writerEpoch).toBe(2);
      const takeover = await a.resume(runId);
      expect((await takeover.getSnapshot())?.writerEpoch).toBe(3);
      await winner.started;
      expect(a.getActiveDriverCount?.()).toBe(2);
      const same = await a.resume(runId);
      expect((await same.getSnapshot())?.writerEpoch).toBe(3);
      winner.release();
      expect((await same.waitForTerminal()).finalOutputText).toBe("winner");
      expect((await attached.waitForTerminal()).finalOutputText).toBe("winner");
    } finally {
      old.release(); peer.release(); winner.release();
    }
  });

  it("delivers a successor's committed facts, cursor, command status and terminal on the former host", async () => {
    const journal = new MemoryJournal();
    let signalStarted!: () => void, releaseOld!: () => void;
    const started = new Promise<void>(resolve => { signalStarted = resolve; });
    const released = new Promise<void>(resolve => { releaseOld = resolve; });
    const oldPort = makeScriptedPort([async function* (): AsyncIterable<ModelStreamFrame> {
      signalStarted();
      await released;
      yield* mkUsageTextTurn("old", 1, 1)();
    }]);
    const former = createAgentEngine({ journal, modelPort: oldPort.port });
    const current = createAgentEngine({ journal, modelPort: makeScriptedPort([mkUsageTextTurn("winner", 1, 1)]).port });
    const runId = "handover", spec = { target: TEST_TARGET, input: "report" };
    const original = await former.open(runId, spec, "input");
    await started;
    const cursor = (await original.getSnapshot())!.facts.length;
    const observed = (async () => {
      const facts = [];
      for await (const { cursor: position, event } of former.observe(original, cursor)) {
        if (event.channel === "fact") facts.push([position, event.version, event.seq, event.type]);
      }
      return facts;
    })();
    try {
      const successor = await current.resume(runId);
      const terminal = await successor.waitForTerminal();
      expect(terminal.finalOutputText).toBe("winner");
      const snap = (await original.getSnapshot())!;
      expect(await observed).toEqual(snap.facts.slice(cursor).map((f, i) => [cursor + i + 1, f.version, f.seq, f.type]));
      expect(await original.waitForTerminal()).toEqual(terminal);
      expect((await former.scanRunnable()).runIds).not.toContain(runId);
      const after = { type: "append_input" as const, parts: [{ type: "text" as const, text: "late" }] };
      expect(await former.submit(runId, "late", after)).toEqual(await current.submit(runId, "late", after));
      expect((await former.open(runId, spec, "input")).created).toBe(false);
    } finally {
      releaseOld();
    }
  });

  it("checks the current foreground ancestor's revocation at actual tool start and stops inheriting at promotion", async () => {
    for (const journal of [new MemoryJournal(), new FileTransactionalJournal({ rootDir: path.join(tmpDir, "lineage") })]) {
      for (const [runId, parentRunId] of [["p"], ["c", "p"], ["g", "c"]] as const) {
        await journal.openRun({ runId, inputId: runId, payloadDigest: runId, writerEpoch: 1,
          persistedSpec: serializeRunSpecHeader({ target: TEST_TARGET, input: runId, ...(parentRunId ? { parentRunId } : {}) }) });
      }
      await journal.append("p", 0, 1, [{ kind: "fact", event: {
        channel: "fact", type: "permission_revoked", runId: "p", version: 1, seq: 1, commandId: "stop", toolName: "read",
      } }]);
      const begin = vi.fn();
      const tool = (toolName: string) => Promise.resolve().then(() =>
        journal.admitStart({ runId: "g", writerEpoch: 1, kind: "tool", toolName }, begin));
      await expect(tool("read")).rejects.toMatchObject({ reason: "permission_revoked" });
      expect(begin).not.toHaveBeenCalled();
      await tool("other");
      await journal.admitStart({ runId: "g", writerEpoch: 1, kind: "model" }, begin);
      await journal.append("c", 0, 1, [{ kind: "fact", event: {
        channel: "fact", type: "subrun_promoted_to_background", runId: "c", version: 1, seq: 1,
        transferId: "transfer", parentRunId: "p", controllerId: "background", allowedTools: ["read"],
      } }]);
      await tool("read");
      await expect(tool("other")).rejects.toMatchObject({ reason: "permission_revoked" });
      expect(begin).toHaveBeenCalledTimes(3);
    }
  });

  it("reads a narrow approval receipt at one version when its run closes during lookup", async () => {
    const j = new FileTransactionalJournal({ rootDir: path.join(tmpDir, "receipt-view") });
    const runId = "r", commandId = "allow";
    const slot = { kind: "approval" as const, requestId: "approval" };
    await j.openRun({ runId, inputId: "initial", payloadDigest: "p", writerEpoch: 1 });
    await j.append(runId, 0, 1, [
      { kind: "buffered_notification", requestId: slot.requestId, slot, commandId, payload: { approved: true } },
      { kind: "command_receipt", commandId, digest: "d", receipt: { runId, commandId, status: "accepted_in_run" } },
    ]);
    let advanced = false;
    const narrow: JournalPort = {
      isDurable: true, openRun: j.openRun.bind(j), append: j.append.bind(j), snapshot: j.snapshot.bind(j),
      async read(...args) {
        const records = await j.read(...args);
        if (!advanced) {
          advanced = true;
          await j.append(runId, 2, 1, [
            { kind: "notification_consumed", requestId: slot.requestId, slot },
            { kind: "fact", event: { channel: "fact", type: "run_terminal", runId, version: 4, seq: 1, terminal: {
              runId, status: "completed", version: 4, terminalSeq: 1, cancelAccepted: false,
              finalOutputText: "ok", settlements: [], unconfirmedEffects: [], unconsumedInputs: [], usage: mkUsage(0, 0),
            } } },
          ]);
        }
        return records;
      },
    };
    const lookup = await readJournalCommandReceipt(narrow, runId, commandId);
    expect(lookup?.receipt.status).toBe("consumed");
    expect(lookup).toEqual(await j.getCommandReceipt(runId, commandId));
  });

  it("reads each budget ancestor once for a soft or hard child snapshot", () => {
    for (const hardBudget of [false, true]) {
      const root = new InMemoryBudgetLease({ hardBudget, maxTotalTokens: 100 });
      const rootRead = vi.spyOn(root, "snapshot");
      let child = root;
      for (let level = 1; level <= 8; level++) child = child.deriveChildLease({ childRunId: String(level) });
      rootRead.mockClear();
      expect(child.snapshot().hardBudget).toBe(hardBudget);
      expect(rootRead).toHaveBeenCalledTimes(1);
    }
  });

  it("preserves notification ownership across each cut and successive compactions", async () => {
    const runId = "r", slot = { kind: "approval" as const, requestId: "permit" };
    for (const cut of [1, 2, 4, 5]) {
      const rootDir = path.join(tmpDir, "partial-" + cut);
      const j = new FileTransactionalJournal({ rootDir });
      await j.openRun({ runId, inputId: "i", payloadDigest: "p", writerEpoch: 1 });
      const notes = (id: string): JournalRecord["entry"][] => [
        { kind:"buffered_notification", requestId:slot.requestId, slot, commandId:id, payload:{approved:true} },
        { kind:"command_receipt", commandId:id, digest:id, receipt:{runId, commandId:id, status:"accepted_in_run"} },
      ];
      await j.append(runId,0,1,[...notes("owner"),...notes("other"),{kind:"notification_consumed",slot,requestId:slot.requestId}]);
      for (const through of [cut, 5]) {
        await j.compactRun(runId, through);
        const peer = new FileTransactionalJournal({ rootDir });
        const narrow: JournalPort = {isDurable:true, openRun:peer.openRun.bind(peer), append:peer.append.bind(peer),
          read:peer.read.bind(peer), snapshot:peer.snapshot.bind(peer)};
        for (const [id, status] of [["owner","consumed"],["other","accepted_in_run"]]) {
          expect((await readJournalCommandReceipt(narrow,runId,id!))?.receipt.status).toBe(status);
          expect((await peer.getCommandReceipt(runId,id!))?.receipt.status).toBe(status);
        }
        const recovered = await new DurableRecoveryOrchestrator(peer, new ResourceLockCoordinator(), new WriterLivenessTracker()).reconstructRunState(runId);
        expect(recovered?.bufferedNotifications.size).toBe(0);
        expect(recovered?.consumedNotificationIds.size).toBe(1);
      }
    }
  });

  it("keeps a queued command distinct from both opening items with the same ID", async () => {
    const journal = new FileTransactionalJournal({rootDir:path.join(tmpDir,"command-scope")}), runId = "opening", id = "same";
    await journal.openRun({ runId, inputId: id, payloadDigest: "test", writerEpoch: 1 });
    const receipt = { runId, commandId: id, status: "accepted_in_run" as const, acceptedSeq: 1 };
    await journal.append(runId, 0, 1, [
      {kind:"fact", event:{channel:"fact",runId,seq:1,version:1,type:"input_accepted",commandId:id,kind:"append_input"}},
      {kind:"command_receipt",commandId:id,digest:"d",receipt},
    ]);
    const user = (seq: number, text: string) => ({kind:"user_input" as const,seq,commandId:id,parts:[{type:"text" as const,text}]});
    await journal.append(runId, 2, 1, [
      { kind:"fact",event:{channel:"fact",runId,seq:2,version:3,type:"run_opened",inputId:id,initialHistoryLength:1} },
      { kind:"canonical",item:user(3,"historical") }, { kind:"canonical",item:user(4,"initial") },
    ]);
    const narrow: JournalPort = {isDurable:true, openRun:journal.openRun.bind(journal),append:journal.append.bind(journal),
      read:journal.read.bind(journal),snapshot:journal.snapshot.bind(journal)};
    expect((await journal.getCommandReceipt(runId,id))?.receipt.status).toBe("accepted_in_run");
    expect((await readJournalCommandReceipt(narrow,runId,id))?.receipt.status).toBe("accepted_in_run");
    expect(countUnconsumedAcceptedInputsInSnapshot((await journal.snapshot(runId))!)).toBe(1);
    await journal.append(runId,5,1,[{kind:"canonical",item:{...user(5,"delivered"),acceptedSeq:1}}]);
    expect((await readJournalCommandReceipt(narrow,runId,id))?.receipt.status).toBe("consumed");
    expect(countUnconsumedAcceptedInputsInSnapshot((await journal.snapshot(runId))!)).toBe(0);

    const snapshot = (await journal.snapshot(runId))!;
    const old = {...snapshot, facts:snapshot.facts.map(f => f.type === "run_opened" ? {...f,initialHistoryLength:undefined} : f)};
    expect(() => openingInputIndex(old, [])).toThrow(/boundary/);
  });

  it("publishes a complete ready request before the first writer claim and reuses its exact identity", async () => {
    const rootDir = path.join(tmpDir, "ready-request");
    const journal = new FileTransactionalJournal({ rootDir });
    let signalReady!: () => void, releaseClaim!: () => void;
    const ready = new Promise<void>(resolve => { signalReady = resolve; });
    const finish = new Promise<void>(resolve => { releaseClaim = resolve; });
    const originalClaim = journal.claimRun.bind(journal);
    vi.spyOn(journal, "claimRun").mockImplementation(async (id, epoch) => {
      if (id === "r" && epoch === 1) { signalReady(); await finish; }
      return originalClaim(id, epoch);
    });
    const model = makeScriptedPort([]);
    const owner = createAgentEngine({ journal, modelPort: model.port });
    const other = new FileTransactionalJournal({ rootDir });
    const peer = createAgentEngine({ journal: other, modelPort: model.port });
    const spec = {
      target: TEST_TARGET, input: "new instruction", initialContext: { area: "room", position: "seat" },
      unattendedPolicy: { mode: "park_for_assignee" as const, assignee: "one", maxApprovalWaitMs: 6000 },
      initialHistoryItems: [{ kind: "user_input" as const, commandId: "h", seq: 1, parts: [{ type: "text" as const, text: "prefix" }] }],
    };
    const opening = owner.open("r", spec, "i");
    try {
      await ready;
      expect((await peer.scanRunnable()).runIds).toContain("r");
      const snapshot = (await other.snapshot("r"))!;
      expect(snapshot.items.map(i => i.kind)).toEqual(["user_input", "user_input", "context_delta", "context_delta"]);
      expect((await (await peer.resume("r")).waitForTerminal()).status).toBe("completed");
    } finally { releaseClaim(); }
    expect((await (await opening).waitForTerminal()).status).toBe("completed");
    expect((await owner.open("r", spec, "i")).created).toBe(false);
    await expect(owner.open("r", { ...spec, unattendedPolicy: { ...spec.unattendedPolicy, assignee: "two" } }, "i"))
      .rejects.toMatchObject({ code: "idempotency_conflict" });
    await expect(owner.open("r", { ...spec, initialHistoryItems: [] }, "i")).rejects.toMatchObject({code:"idempotency_conflict"});
    expect(model.calls).toHaveLength(1);
    const sent = JSON.stringify(model.calls[0]!.messages);
    for (const text of ["prefix", "new instruction", "room", "seat"]) expect(sent).toContain(text);
  });

  it("preserves independent user and coordination addresses, including after file reload", async () => {
    const id = "__coord__:root:paired";
    const internal = {coordinationId: id};
    const dir = path.join(tmpDir, "address-pair");
    for (const journal of [new MemoryJournal(), new FileTransactionalJournal({rootDir: dir})]) {
      await journal.openRun({runId:internal,inputId:"coord-open:"+id,payloadDigest:"coord-v1",writerEpoch:1});
      await journal.openRun({runId:id,inputId:"user",payloadDigest:"payload",writerEpoch:1});
      const reader = journal instanceof FileTransactionalJournal ? new FileTransactionalJournal({rootDir:dir}) : journal;
      const commandId = "toString";
      await reader.append(id,0,1,[
        {kind:"canonical",item:{kind:"user_input",seq:1,commandId:"user",parts:[{type:"text",text:"work"}]}},
        {kind:"command_receipt",commandId,digest:"request",receipt:{commandId,runId:id,status:"consumed"}},
      ]);
      expect((await reader.snapshot(id))?.version).toBe(2);
      expect((await reader.snapshot(internal))?.version).toBe(0);
      if (reader instanceof FileTransactionalJournal) {
        const fresh = new FileTransactionalJournal({rootDir:dir});
        expect(await fresh.getCommandReceipt(id,commandId)).toMatchObject({digest:"request",receipt:{status:"consumed"}});
        expect((await fresh.scanRunnable()).runIds).toContain(id);
        expect((await fresh.scanRunnable()).runIds.filter(x=>x===id)).toHaveLength(1);
      }
    }
  });

  it("orders an actual tool start with cancel commits without holding admission while the tool is running", async () => {
    for (const mode of ["control-first", "start-first", "ack-lost"] as const) {
      const backing = new MemoryJournal();
      let reached!: () => void, resume!: () => void, end!: () => void;
      const atBoundary = new Promise<void>((r) => { reached = r; });
      const delayedAck = new Promise<void>((r) => { resume = r; });
      const finishTool = new Promise<void>((r) => { end = r; });
      const journal: JournalPort = {
        isDurable: false, openRun: backing.openRun.bind(backing), append: backing.append.bind(backing),
        read: backing.read.bind(backing), snapshot: backing.snapshot.bind(backing),
        admitStart: async (request, begin) => {
          if (request.kind === "model") return backing.admitStart(request, begin);
          if (mode === "control-first") { reached(); await delayedAck; }
          backing.admitStart(request, begin);
          if (mode !== "control-first") await delayedAck;
          if (mode === "ack-lost") throw new Error("lost start acknowledgement");
        },
      };
      let effects = 0, aborted = false;
      const tool: EngineToolSpec = { name:"count", schema:{type:"object",properties:{}}, effectClass:"stateful_local",
        async execute(_args, ctx) {
          effects++;
          ctx.abortSignal.addEventListener("abort", () => { aborted = true; }, {once:true});
          reached(); await finishTool; return "done";
        } };
      const { port } = makeScriptedPort([mkToolTurn([{id:"c",name:"count",args:{}}])]);
      const first = createAgentEngine({ journal, modelPort:port });
      const second = createAgentEngine({ journal:backing, modelPort:port });
      const handle = await first.open("one", {target:TEST_TARGET,input:"go",tools:[tool]}, "in");
      try {
        {
          await atBoundary;
          expect((await second.submit("one", "stop", {type:"cancel"})).status).toBe("consumed");
          if (mode !== "control-first") await vi.waitFor(() => expect(aborted).toBe(true));
        }
      } finally { resume(); end(); }
      const terminal = await handle.waitForTerminal();
      expect(terminal.status).toBe("cancelled");
      expect(effects).toBe(mode === "control-first" ? 0 : 1);
    }
  });

  it("denies model or tool startup when the journal cannot provide the requested authority", async () => {
    for (const missing of ["model", "tool"] as const) {
      const backing = new MemoryJournal();
      let effects = 0;
      const { port, calls } = makeScriptedPort([mkToolTurn([{ id:"count", name:"count", args:{} }])]);
      const journal: JournalPort = { isDurable:false, openRun:backing.openRun.bind(backing),
        append:backing.append.bind(backing), read:backing.read.bind(backing), snapshot:backing.snapshot.bind(backing),
        ...(missing === "tool" ? { admitStart: (request, begin) => {
          if (request.kind === "tool") throw ExecutionStartRefusedError.unavailable();
          backing.admitStart(request, begin);
        } } satisfies Pick<JournalPort, "admitStart"> : {}),
      };
      const engine = createAgentEngine({ modelPort: port, journal });
      const result = await engine.run({target: TEST_TARGET, input:"one", tools:[{
        name:"count", schema:{type:"object",properties:{}}, execute:async()=>{effects++;return "done";},
      }]});
      if (missing === "model") {
        expect(calls).toHaveLength(0);
        expect(result.error?.code).toBe("start_authority_unavailable");
      } else expect(result.settlements[0]?.notStartedReason).toBe("start_authority_unavailable");
      expect(effects).toBe(0);
    }
  });

  it.each(["narrow", "joint"])("starts an eager model and its first iterator pull together, with cancellation during budget reservation (%s)", async mode => {
    for (const shouldCancel of [false, true]) {
      const backing = new MemoryJournal();
      let ready!: () => void, release!: () => void;
      const reserved = new Promise<void>((r) => { ready = r; });
      const held = new Promise<void>((r) => { release = r; });
      const lease = new InMemoryBudgetLease({ maxTotalTokens: 100, hardBudget: true });
      const budgetLease = new Proxy(lease, {get(t, key) {
        if (key === "reserve") return async (...args: Parameters<typeof lease.reserve>) => {
          const receipt = t.reserve(...args); ready(); await held; return receipt;
        };
        const value = Reflect.get(t, key, t);
        return typeof value === "function" ? value.bind(t) : value;
      }});
      let inside = false, requests = 0, initialPulls = 0;
      const journal: JournalPort = { isDurable:false, openRun:backing.openRun.bind(backing),
        append:backing.append.bind(backing), read:backing.read.bind(backing), snapshot:backing.snapshot.bind(backing),
        ...(mode === "joint" && { commitMultiRun: backing.commitMultiRun.bind(backing) }),
        admitStart(request,begin) {
          backing.admitStart(request, () => { inside = true; try { begin(); } finally { inside = false; } });
        },
      };
      const port: ModelPort = { canContinue:()=>false, countInputTokensUpperBound:()=>10,
        stream() {
          expect(inside).toBe(true); requests++;
          return (async function*() {
            expect(inside).toBe(true); initialPulls++;
            yield {type:"turn_start",frameSeq:1} as const;
            expect(inside).toBe(false);
            yield {type:"text_delta",frameSeq:2,text:"first-result"} as const;
            yield {type:"turn_end",frameSeq:3,stopReason:"end_turn",usage:mkUsage(10,5)} as const;
          })();
        },
      };
      const owner=createAgentEngine({modelPort:port,journal});
      const peer=createAgentEngine({modelPort:port,journal:backing});
      const h=await owner.open("model", {target:TEST_TARGET,input:"hold",maxOutputTokens:10,governance:{budgetLease}}, "input");
      await Promise.race([reserved, h.waitForTerminal().then(() => { throw Error("Skipped the payer's reservation"); })]);
      try { if (shouldCancel) await peer.submit("model","cancel",{type:"cancel"}); } finally { release(); }
      const term=await h.waitForTerminal();
      expect(requests).toBe(shouldCancel ? 0 : 1);
      expect(initialPulls).toBe(requests);
      expect(term.status).toBe(shouldCancel ? "cancelled" : "completed");
      expect(lease.snapshot().reservedPendingTokens).toBe(0);
      expect(lease.snapshot().consumedTokens).toBe(shouldCancel ? 0 : 15);
      if (!shouldCancel) { expect(term.finalOutputText).toBe("first-result"); expect(term.usage.outputTokens).toBe(5); }
    }
  });

  it("keeps the model reservation when cancellation arrives after the first pull began", async () => {
    const journal = new MemoryJournal();
    const lease = new InMemoryBudgetLease({ maxTotalTokens: 100, hardBudget: true });
    let started!: () => void, finish!: () => void;
    const first = new Promise<void>((r) => { started = r; });
    const held = new Promise<void>((r) => { finish = r; });
    const modelPort: ModelPort = {
      canContinue: () => false, countInputTokensUpperBound: () => 10,
      async *stream() {
        started(); await held;
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "turn_end", frameSeq: 2, stopReason: "end_turn" };
      },
    };
    const engine = createAgentEngine({ journal, modelPort });
    const h = await engine.open("paid", { target: TEST_TARGET, input: "go", maxOutputTokens: 10, governance: { budgetLease: lease } }, "in");
    try {
      await first;
      await engine.submit(h, "stop", {type:"cancel"});
      expect((await h.waitForTerminal()).status).toBe("cancelled");
      expect(lease.snapshot().reservedPendingTokens).toBe(20);
    } finally { finish(); }
  });

  it.each(["job", "permit", "call"])("rechecks committed job evidence before the holder's binding is saved (%s)", async via => {
    const journal = new MemoryJournal();
    const checked = vi.spyOn(journal, "isWriterVerifiedTerminated");
    const locks = new ResourceLockCoordinator();
    const { port } = makeScriptedPort([mkToolTurn([{ id: "write", name: "writer", args: {} }])]);
    const owner = createAgentEngine({ journal, lockCoordinator: locks, modelPort: port });
    const peer = createAgentEngine({ journal, modelPort: port });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const key = "test:early-proof";
    let permit = "";
    const cancel = vi.fn(async () => undefined);
    let release!: () => void, entered!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const binding = new Promise<void>(resolve => { entered = resolve; });
    const tool: EngineToolSpec = {
      name: "writer", schema: { type: "object" }, effectClass: "external", timeoutMs: 10,
      resolveResources: () => [key],
      async execute(_, ctx) {
        permit = ctx.dispatchPermit;
        await pending;
        return { kind: "accepted", jobId: "actual", targetResources: [key], ownerEpoch: 1,
          deadlineMs: Date.now() + 60_000, controlHandle: { cancel } };
      },
    };
    try {
      const handle = await owner.open("early-job", { target: TEST_TARGET, input: "go", tools: [tool] }, "input");
      const terminal = await handle.waitForTerminal();
      expect(terminal.status).toBe("uncertain");
      const callKey = terminal.unconfirmedEffects[0]!.callKey;
      let acquired = false;
      const waiting = locks.acquire([key], "write").then(lease => { acquired = true; lease.release(); });
      expect(permit).not.toBe("");
      await peer.submit(handle.runId, "other-permit", { type: "writer_termination_proof", callKey,
        dispatchPermit: "wrong", evidence: "different dispatch stopped" });
      expect(await journal.isWriterVerifiedTerminated(handle.runId, callKey)).toBe(false);
      // Later unrelated evidence cannot hide the matching proof.
      await peer.submit(handle.runId, "matches-after-bind", { type: "writer_termination_proof", callKey, evidence: "stopped",
        ...(via === "job" ? { jobId: "actual" } : via === "permit" ? { dispatchPermit: permit } : {}),
      });
      await peer.submit(handle.runId, "another-job", { type: "late_reconciliation_receipt", callKey, jobId: "other", writerStopped: true, outcomeSummary: "another job stopped" });
      checked.mockClear();
      await peer.submit(handle.runId, "third-job", { type: "writer_termination_proof", callKey, jobId: "third", evidence: "another writer stopped" });
      if (via === "job") await vi.waitFor(() => expect(checked).toHaveBeenCalledWith(handle.runId, callKey, undefined));
      else await vi.waitFor(() => expect(acquired).toBe(true));
      expect(acquired).toBe(via !== "job");
      expect(await journal.isWriterVerifiedTerminated(handle.runId, callKey)).toBe(via !== "job");
      const version = (await journal.snapshot(handle.runId))!.version;
      const append = journal.append.bind(journal);
      journal.append = async (...args) => {
        if (args[3].some(e => e.kind === "writer_state_update" && e.jobId === "actual")) {
          entered();
          await held;
        }
        return append(...args);
      };
      finish();
      await binding;
      await vi.waitFor(() => expect(acquired).toBe(true));
      await waiting;
      expect((await journal.snapshot(handle.runId))!.version).toBe(version);
      expect(locks.activeHoldCount).toBe(0);
      release();
      await vi.waitFor(async () => expect((await journal.read(handle.runId, version)).map(r => r.entry))
        .toEqual([{ kind: "writer_state_update", callKey, jobId: "actual" }]));
      expect(await journal.isWriterVerifiedTerminated(handle.runId, callKey)).toBe(true);
      expect((await journal.snapshot(handle.runId))!.terminal).toEqual(terminal);
      expect(cancel).not.toHaveBeenCalled();
    } finally {
      release();
      finish();
    }
  });

  it("releases a sealed run's conflict lock upon a verified peer proof while preserving its uncertain terminal", async () => {
    const journal = new MemoryJournal();
    const locks = new ResourceLockCoordinator();
    const { port } = makeScriptedPort([mkToolTurn([{ id: "write", name: "writer", args: {} }])]);
    const options = { journal, lockCoordinator: locks, modelPort: port };
    const owner = createAgentEngine(options), peer = createAgentEngine(options);
    let exit!: () => void;
    let canWrite = true;
    const held = new Promise<void>((r) => { exit = r; });
    const tool: EngineToolSpec = {
      name: "writer", schema: {type: "object", properties:{}}, effectClass: "stateful_local",
      conflictDomain: "test", resolveResources: () => ["test:held"], timeoutMs: 10,
      execute: async () => { await held; if (canWrite) throw Error("unfenced test writer"); return "stopped"; },
    };
    try {
      const handle = await owner.open("held", { target: TEST_TARGET, input:"go", tools:[tool] }, "input");
      const terminal = await handle.waitForTerminal();
      expect(terminal.status).toBe("uncertain");
      const callKey = terminal.unconfirmedEffects[0]!.callKey;
      expect(locks.activeHoldCount).toBe(1);
      await peer.submit("held", "unknown", { type: "late_reconciliation_receipt", callKey, outcomeSummary: "unknown", writerStopped: false });
      expect(locks.activeHoldCount).toBe(1);
      canWrite = false;
      const originalAppend = journal.append.bind(journal);
      const failing = vi.spyOn(journal, "append").mockImplementation(async (...args) => {
        if (args[3].some(e => e.kind === "fact" && e.event.type === "writer_termination_verified")) {
          throw new Error("proof transaction failed");
        }
        return originalAppend(...args);
      });
      try {
        await expect(owner.submit("held", "proof", { type: "writer_termination_proof", callKey, evidence: "final effect fenced" })).rejects.toThrow(/transaction failed/);
        expect(locks.activeHoldCount).toBe(1);
        expect((await journal.snapshot("held"))?.facts.some(f => f.type === "writer_termination_verified")).toBe(false);
      } finally { failing.mockRestore(); }
      await peer.submit("held", "proof", { type: "writer_termination_proof", callKey, evidence: "final effect fenced" });
      await vi.waitFor(() => expect(locks.activeHoldCount).toBe(0));
      expect((await handle.getSnapshot())?.terminal).toEqual(terminal);
    } finally { canWrite = false; exit(); }
  });

  it("rechecks committed peer cancellation and revocation after a delayed dispatch acknowledgement", async () => {
    for (const action of ["cancel", "revoke_permission"] as const) {
      const backing = new MemoryJournal();
      let ready!: () => void, release!: () => void;
      const written = new Promise<void>((r) => { ready = r; });
      const held = new Promise<void>((r) => { release = r; });
      const journal: JournalPort = {
        isDurable: false, admitStart: backing.admitStart.bind(backing),
      openRun: backing.openRun.bind(backing),
        read: backing.read.bind(backing), snapshot: backing.snapshot.bind(backing),
        append: async (run, version, epoch, entries) => {
          const result = await backing.append(run, version, epoch, entries);
          if (entries.some((e) => e.kind === "dispatch_intent" && e.toolName === "count")) {
            ready(); await held;
          }
          return result;
        },
      };
      let effects = 0;
      const spec = { target: TEST_TARGET, input: "same", tools: [{
        name: "count", schema: {type: "object" as const, properties: {}}, effectClass: "stateful_local" as const,
        execute: async () => { effects++; return "counted"; },
      } satisfies EngineToolSpec] };
      const { port } = makeScriptedPort([mkToolTurn([{id:"call",name:"count",args:{}}])]);
      const owner = createAgentEngine({ journal, modelPort:port });
      const peer = createAgentEngine({ journal:backing, modelPort:port });
      const h = await owner.open("once",spec,"input");
      await written;
      try {
        const attached = await peer.open("once",spec,"input");
        await peer.submit(attached,"stop",action === "cancel" ? { type:"cancel" } : { type:action, toolName:"count" });
      } finally { release(); }
      await h.waitForTerminal();
      expect(effects).toBe(0);
    }
  });

  it("delivers peer cancellation to an active volatile writer and streams the committed facts", async () => {
    const backing = new MemoryJournal();
    const journal: JournalPort = {
      isDurable: false, admitStart: backing.admitStart.bind(backing),
      openRun: backing.openRun.bind(backing), append: backing.append.bind(backing),
      read: backing.read.bind(backing), snapshot: backing.snapshot.bind(backing),
    };
    let started!: () => void;
    let release!: () => void;
    const running = new Promise<void>((r) => { started = r; });
    const held = new Promise<void>((r) => { release = r; });
    let signal: AbortSignal | undefined;
    const scripted = makeScriptedPort([async function* (req) {
      signal = req.abortSignal;
      started();
      await held;
      yield { type: "turn_start", frameSeq: 1 };
      yield { type: "turn_end", frameSeq: 2, stopReason: "end_turn" };
    }]);
    const owner = createAgentEngine({ journal, modelPort: scripted.port });
    const peer = createAgentEngine({ journal, modelPort: scripted.port });
    const spec = { target: TEST_TARGET, input: "hold" };
    const h = await owner.open("volatile", spec, "input");
    await running;
    const attached = await peer.open("volatile", spec, "input");
    const seen: string[] = [];
    const tail = (async () => {
      for await (const { event } of peer.observe(attached)) {
        if (event.channel === "fact") seen.push(event.type);
      }
    })();
    try {
      expect((await peer.submit(attached, "cancel", { type: "cancel" })).status).toBe("consumed");
      await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    } finally { release(); }
    expect((await h.waitForTerminal()).status).toBe("cancelled");
    await tail;
    expect(seen).toContain("cancel_accepted");
    expect(seen.at(-1)).toBe("run_terminal");
    expect(scripted.calls).toHaveLength(1);
  });

  it("attaches through a narrow journal and replays consumed commands after compaction", async () => {
    const rootDir = path.join(tmpDir, "public-control");
    function connect(): JournalPort {
      const j = new FileTransactionalJournal({ rootDir });
      return { isDurable: true, authorityId: j.authorityId,
        listUnverifiedWritersInDomain: j.listUnverifiedWritersInDomain.bind(j),
        admitStart: j.admitStart.bind(j),
      openRun: j.openRun.bind(j), append: j.append.bind(j), claimRun: j.claimRun.bind(j),
        commitMultiRun: j.commitMultiRun.bind(j), read: j.read.bind(j), snapshot: j.snapshot.bind(j) };
    }
    let started!: () => void;
    let finish!: () => void;
    const running = new Promise<void>((r) => { started = r; });
    const held = new Promise<void>((r) => { finish = r; });
    const scripted = makeScriptedPort([async function* () {
      started();
      await held;
      yield { type: "turn_start", frameSeq: 1 };
      yield { type: "turn_end", frameSeq: 2, stopReason: "end_turn" };
    }]);
    const spec = { target: TEST_TARGET, input: "one" };
    const a = createAgentEngine({ journal: connect(), modelPort: scripted.port });
    const b = createAgentEngine({ journal: connect(), modelPort: scripted.port });
    const first = await a.open("once", spec, "input");
    await running;
    const attached = await b.open("once", spec, "input");
    expect(attached.created).toBe(false);
    const waiting = attached.waitForTerminal();
    const command = { type: "append_input" as const, parts: [{ type: "text" as const, text: "two" }] };
    try {
      expect((await a.submit("once", "extra", command)).status).toBe("accepted_in_run");
    } finally { finish(); }
    const terminal = await first.waitForTerminal();
    expect(await waiting).toEqual(terminal);
    const original = await a.submit("once", "extra", command);
    expect(original.status).toBe("consumed");
    await new FileTransactionalJournal({ rootDir }).compactRun("once");
    expect(await b.submit("once", "extra", command)).toEqual(original);
    await expect(b.submit("once", "extra", { type: "cancel" })).rejects.toMatchObject({ code: "idempotency_conflict" });
  });

  it("releases anonymous identities across a delegated volatile journal", async () => {
    const backing = new MemoryJournal({ maxClosedRuns: 1, maxCompactedClosedRuns: 0 });
    const journal: JournalPort = { isDurable: false, admitStart: backing.admitStart.bind(backing),
      openRun: backing.openRun.bind(backing),
      append: backing.append.bind(backing), read: backing.read.bind(backing), snapshot: backing.snapshot.bind(backing) };
    const scripted = makeScriptedPort([]);
    const engine = createAgentEngine({ journal, modelPort: scripted.port });
    for (let i = 0; i < 3; i++) {
      expect((await engine.run({ target: TEST_TARGET, input: "short" })).status).toBe("completed");
    }
    expect(backing.retainedRunCount).toBe(0);
    expect(scripted.calls).toHaveLength(3);
  });

  it("[ARCH-3]: enforces cross-engine shared root hard budget and atomic detachSubRun slice transfer on a narrow execution-capable JournalPort with zero budget methods", async () => {
    const backing = new MemoryJournal();
    // Strictly narrow custom `JournalPort` with the shared transactional primitives and the backing start authority.
    const customNarrowJournal: JournalPort = {
      isDurable: true,
      authorityId: backing.authorityId,
      listUnverifiedWritersInDomain: backing.listUnverifiedWritersInDomain.bind(backing),
      admitStart: backing.admitStart.bind(backing),
      openRun: (input) => backing.openRun(input),
      append: (runId, expectedVersion, writerEpoch, entries) =>
        backing.append(runId, expectedVersion, writerEpoch, entries),
      commitMultiRun: (ops) => backing.commitMultiRun(ops),
      claimRun: (runId, epoch) => backing.claimRun(runId, epoch),
      read: (runId, fromVersion) => backing.read(runId, fromVersion),
      snapshot: (runId) => backing.snapshot(runId),
    };
    expect("reserveSharedRootBudget" in customNarrowJournal).toBe(false);

    // 1. Two separate engine instances sharing `leaseId: "narrow-shared-root"` (`maxTotalTokens: 100`,
    //    `maxOutputTokens: 20`): first run consumes 70 tokens, second run on a separate engine MUST be
    //    blocked by the shared 100-token hard cap before exceeding!
    const root1 = new InMemoryBudgetLease({
      hardBudget: true,
      maxTotalTokens: 100,
      leaseId: "narrow-shared-root",
    });
    const root2 = new InMemoryBudgetLease({
      hardBudget: true,
      maxTotalTokens: 100,
      leaseId: "narrow-shared-root",
    });

    const engA = createAgentEngine({
      modelPort: {
        ...makeScriptedPort([mkUsageTextTurn("first-70", 50, 20)]).port,
        countInputTokensUpperBound: () => 50,
      },
      journal: customNarrowJournal,
    });
    const engB = createAgentEngine({
      modelPort: {
        ...makeScriptedPort([mkUsageTextTurn("second-would-exceed", 50, 20)]).port,
        countInputTokensUpperBound: () => 50,
      },
      journal: customNarrowJournal,
    });

    const tA = await (
      await engA.open(
        "r-narrow-a",
        {
          target: TEST_TARGET,
          input: "a",
          maxOutputTokens: 20,
          governance: { budgetLease: root1 },
        },
        "in-na",
      )
    ).waitForTerminal();
    expect(tA.status).toBe("completed");

    const tB = await (
      await engB.open(
        "r-narrow-b",
        {
          target: TEST_TARGET,
          input: "b",
          maxOutputTokens: 20,
          governance: { budgetLease: root2 },
        },
        "in-nb",
      )
    ).waitForTerminal();
    expect(tB.status).toBe("limit_exceeded");
    expect(tB.error?.code).toBe("budget_exceeded");

    // 2. `detachSubRun` atomic slice transfer on the same narrow `JournalPort`!
    let releaseParentNarrow!: () => void;
    const parentNarrowGate = new Promise<void>((r) => {
      releaseParentNarrow = r;
    });
    let parentNarrowEntered!: () => void;
    const parentNarrowEnteredP = new Promise<void>((r) => {
      parentNarrowEntered = r;
    });
    const slowParentTool: EngineToolSpec = {
      name: "hold_parent",
      schema: { type: "object", properties: {} },
      effectClass: "pure_read",
      conflictDomain: "parent-read",
      execute: async () => {
        parentNarrowEntered();
        await parentNarrowGate;
        return "ok";
      },
    };
    const parkTool: EngineToolSpec = {
      name: "ext_job",
      schema: { type: "object", properties: {} },
      effectClass: "external",
      conflictDomain: "ext-job",
      execute: async (_args, ctx) => ({
        kind: "accepted",
        jobId: "job-narrow-child",
        ownerEpoch: ctx.writerEpoch,
        targetResources: ["domain:ext-job:*"],
        deadlineMs: Date.now() + 60_000,
        acceptedAtMs: Date.now(),
      }),
    };
    const detachRoot = new InMemoryBudgetLease({
      hardBudget: true,
      maxTotalTokens: 200,
      leaseId: "narrow-detach-root",
    });
    const engTree = createAgentEngine({
      modelPort: {
        ...makeScriptedPort([
          mkToolTurn([{ id: "hp1", name: "hold_parent", args: {} }], {
            inputTokens: 10,
            outputTokens: 10,
          }),
          mkToolTurn([{ id: "ce1", name: "ext_job", args: {} }], {
            inputTokens: 10,
            outputTokens: 10,
          }),
          mkUsageTextTurn("parent-done", 5, 5),
        ]).port,
        countInputTokensUpperBound: () => 20,
      },
      journal: customNarrowJournal,
      autoResumeParked: false,
    });
    const ph = await engTree.open(
      "r-narrow-p",
      {
        target: TEST_TARGET,
        input: "parent",
        tools: [slowParentTool, parkTool],
        maxOutputTokens: 20,
        governance: { budgetLease: detachRoot },
      },
      "in-np",
    );
    await parentNarrowEnteredP;

    const ch = await engTree.spawnSubRun!(
      "r-narrow-p",
      {
        runId: "r-narrow-c",
        target: TEST_TARGET,
        input: "child",
        tools: [parkTool],
        budgetSlice: { maxTotalTokens: 100 },
        unattendedPolicy: { mode: "auto_deny" },
      },
      "in-nc",
    );
    await waitHandleParked(ch);

    const receipt = await engTree.detachSubRun!({
      parentRunId: "r-narrow-p",
      childRunId: "r-narrow-c",
      transferId: "tx-narrow-1",
      controllerId: "ctrl-narrow",
    });
    expect(receipt.detached).toBe(true);
    expect(receipt.transferredTokens).toBe(80);
    releaseParentNarrow();
    await ph.waitForTerminal();
  });

  it("[BUG-1]: blocks non-pure_read tools via snapshot() hard-budget gate in both unsliced foreground subruns and post-detach parents", async () => {
    let sideEffects = 0;
    const writeTool: EngineToolSpec = {
      name: "mut_write",
      schema: { type: "object", properties: {} },
      effectClass: "stateful_local",
      execute: async () => {
        sideEffects += 1;
        return { kind: "completed", content: "mutated", isError: false };
      },
    };

    const rootLease = new InMemoryBudgetLease({
      hardBudget: true,
      maxTotalTokens: 50,
    });
    const gateHoldParent: PolicyGate = {
      authorize: (ctx) =>
        ctx.toolName === "hold_p"
          ? {
              decision: "require_approval",
              policyRev: "p1",
              ticket: {
                requestId: "req-hp-bug1",
                toolName: ctx.toolName,
                targetResources: ctx.targetResources,
                effectClass: ctx.effectClass,
                argsDigest: ctx.argsDigest,
                deadlineMs: Date.now() + 60_000,
                requiresCrossRestartDurability: false,
              },
            }
          : { decision: "allow", policyRev: "p1" },
    };
    const holdPTool: EngineToolSpec = {
      name: "hold_p",
      schema: { type: "object", properties: {} },
      effectClass: "stateful_local",
      execute: async () => ({ kind: "completed", content: "ok", isError: false }),
    };

    // Keep parent active in-memory while spawning foreground child!
    const memJ = new MemoryJournal();
    const eng1 = createAgentEngine({
      modelPort: {
        ...makeScriptedPort([
          // Parent spends 10 tokens and waits on in-process approval:
          mkToolTurn([{ id: "hp", name: "hold_p", args: {} }], {
            inputTokens: 5,
            outputTokens: 5,
          }),
          // Unsliced child reserves 20 (10 + 20 <= 50), then model reports actual usage = 45 tokens
          // (total root consumed = 10 + 45 = 55 > 50!) while emitting `mut_write`!
          mkToolTurn([{ id: "cw1", name: "mut_write", args: {} }], {
            inputTokens: 30,
            outputTokens: 15,
          }),
          mkUsageTextTurn("parent-done", 1, 1),
        ]).port,
        countInputTokensUpperBound: () => 10,
      },
      journal: memJ,
    });

    const ph = await eng1.open(
      "r-bug1-p",
      {
        target: TEST_TARGET,
        input: "p",
        tools: [holdPTool, writeTool],
        maxOutputTokens: 10,
        governance: { budgetLease: rootLease, policyGate: gateHoldParent },
      },
      "in-b1p",
    );
    // Wait until parent is awaiting approval:
    for await (const env of eng1.observe(ph, 0)) {
      if (env.event.channel === "fact" && env.event.type === "approval_requested") break;
    }

    const ch = await eng1.spawnSubRun!(
      "r-bug1-p",
      {
        runId: "r-bug1-c-unsliced",
        target: TEST_TARGET,
        input: "c",
        tools: [writeTool],
      },
      "in-b1c",
    );
    const childTerm = await ch.waitForTerminal();
    expect(childTerm.status).toBe("limit_exceeded");
    expect(sideEffects).toBe(0);

    await eng1.submit("r-bug1-p", "cmd-cancel-b1p", { type: "cancel" });
    await ph.waitForTerminal();

    // 2. Post-`detachSubRun` parent: `root` has `maxTotalTokens: 100`, transfers `80` out;
    //    parent's net cap in `snapshot()` is `20`, so `25` consumed tokens immediately triggers hard-budget gate!
    const detachParentLease = new InMemoryBudgetLease({
      hardBudget: true,
      maxTotalTokens: 100,
    });
    detachParentLease.applyPersistedTransferOut(80, undefined, "tx-bug1-out");
    const res = detachParentLease.reserve({
      runId: "r-b1-post",
      attemptId: "att-b1",
      estimatedInputTokens: 10,
      effectiveMaxOutputTokens: 5,
      pricingKnown: false,
    });
    expect(res.granted).toBe(true);
    detachParentLease.settle({
      runId: "r-b1-post",
      attemptId: "att-b1",
      usage: mkUsage(15, 10),
      terminalUsageMissing: false,
    });
    const postDetachSnap = detachParentLease.snapshot();
    expect(postDetachSnap.maxTotalTokens).toBe(100);
    expect(postDetachSnap.transferredOutTokens).toBe(80);
    expect(postDetachSnap.consumedTokens).toBe(25);
    expect(isHardBudgetExceeded(postDetachSnap)).toBe(true);
  });

  it("[BUG-2]: performs zero fs.readdir(runsDir) scans and zero reads of unrelated closed run files during shared-root reserve and detachSubRun", async () => {
    const jDir = path.join(tmpDir, "j-bug2-no-scan");
    const runsDir = path.join(jDir, "runs");
    const jSeed = new FileTransactionalJournal({ rootDir: jDir });

    const closedRunBasenames = new Set<string>();
    for (let i = 0; i < 40; i++) {
      const rid = `closed-hist-${i}`;
      const hash = crypto.createHash("sha256").update(rid, "utf8").digest("hex");
      closedRunBasenames.add(`${hash}.json`);
      await jSeed.openRun({ runId: rid, inputId: `in-${i}`, payloadDigest: `d-${i}`, writerEpoch: 1 });
      await jSeed.append(rid, 0, 1, [
        {
          kind: "fact",
          event: {
            channel: "fact",
            runId: rid,
            seq: 1,
            version: 1,
            type: "run_terminal",
            terminal: {
              runId: rid,
              terminalSeq: 1,
              version: 1,
              status: "completed",
              cancelAccepted: false,
              finalOutputText: "ok",
              settlements: [],
              unconfirmedEffects: [],
              unconsumedInputs: [],
              usage: mkUsage(1, 1),
            },
          },
        },
      ]);
    }

    let runsDirScans = 0;
    let unrelatedClosedReads = 0;
    const req = createRequire(import.meta.url);
    const cjsFsPromises = req("node:fs/promises") as typeof import("node:fs/promises");
    const origReaddir = cjsFsPromises.readdir.bind(cjsFsPromises);
    const origReadFile = cjsFsPromises.readFile.bind(cjsFsPromises);

    cjsFsPromises.readdir = ((...args: Parameters<typeof fs.readdir>) => {
      if (path.resolve(String(args[0])) === path.resolve(runsDir)) {
        runsDirScans += 1;
      }
      return origReaddir(...args);
    }) as typeof fs.readdir;

    cjsFsPromises.readFile = ((...args: Parameters<typeof fs.readFile>) => {
      const base = path.basename(String(args[0]));
      if (closedRunBasenames.has(base)) {
        unrelatedClosedReads += 1;
      }
      return origReadFile(...args);
    }) as typeof fs.readFile;
    syncBuiltinESMExports();

    const extJob: EngineToolSpec = {
      name: "ext_j2",
      schema: { type: "object", properties: {} },
      effectClass: "external",
      conflictDomain: "ext-job-2",
      execute: async (_args, ctx) => ({
        kind: "accepted",
        jobId: "j-b2-1",
        ownerEpoch: ctx.writerEpoch,
        targetResources: ["domain:ext-job-2:*"],
        deadlineMs: Date.now() + 60_000,
        acceptedAtMs: Date.now(),
      }),
    };

    const jBase = new FileTransactionalJournal({ rootDir: jDir });
    let releaseSlowParent!: () => void;
    const slowParentGate = new Promise<void>((r) => {
      releaseSlowParent = r;
    });
    let parentToolEntered!: () => void;
    const parentToolEnteredP = new Promise<void>((r) => {
      parentToolEntered = r;
    });
    const slowRead: EngineToolSpec = {
      name: "slow_read",
      schema: { type: "object", properties: {} },
      effectClass: "pure_read",
      conflictDomain: "parent-read-2",
      execute: async () => {
        parentToolEntered();
        await slowParentGate;
        return "done";
      },
    };

    runsDirScans = 0;
    unrelatedClosedReads = 0;
    const sharedRoot2 = new InMemoryBudgetLease({
      hardBudget: true,
      maxTotalTokens: 300,
      leaseId: "bug2-root-lease-2",
    });
    const engReal = createAgentEngine({
      modelPort: {
        ...makeScriptedPort([
          mkToolTurn([{ id: "sr1", name: "slow_read", args: {} }], {
            inputTokens: 10,
            outputTokens: 10,
          }),
          mkToolTurn([{ id: "cj2b", name: "ext_j2", args: {} }], {
            inputTokens: 10,
            outputTokens: 10,
          }),
          mkUsageTextTurn("parent-done", 5, 5),
        ]).port,
        countInputTokensUpperBound: () => 15,
      },
      journal: jBase,
      autoResumeParked: false,
    });
    const ph2 = await engReal.open(
      "r-bug2-parent-2",
      {
        target: TEST_TARGET,
        input: "p",
        tools: [slowRead, extJob],
        maxOutputTokens: 15,
        governance: { budgetLease: sharedRoot2 },
      },
      "in-b2-p2",
    );
    await parentToolEnteredP;

    const ch2 = await engReal.spawnSubRun!(
      "r-bug2-parent-2",
      {
        runId: "r-bug2-child-2",
        target: TEST_TARGET,
        input: "c",
        tools: [extJob],
        budgetSlice: { maxTotalTokens: 120 },
        unattendedPolicy: { mode: "auto_deny" },
      },
      "in-b2-c2",
    );
    await waitHandleParked(ch2);

    const detachRes = await engReal.detachSubRun!({
      parentRunId: "r-bug2-parent-2",
      childRunId: "r-bug2-child-2",
      transferId: "tx-bug2-1",
      controllerId: "ctrl-b2",
    });
    expect(detachRes.detached).toBe(true);
    expect(runsDirScans).toBe(0);
    expect(unrelatedClosedReads).toBe(0);

    releaseSlowParent();
    await ph2.waitForTerminal();
    cjsFsPromises.readdir = origReaddir;
    cjsFsPromises.readFile = origReadFile;
    syncBuiltinESMExports();
  }, 20_000);

  it("[BUG-3]: resumes detached child on cold engine without double-deducting transferred slice, and cold-resumed ancestor P accounts for intermediate M -> G detached slice", async () => {
    const jDir = path.join(tmpDir, "j-bug3-resume");
    const extJobTool = (jobId: string): EngineToolSpec => ({
      name: "async_job",
      schema: { type: "object", properties: {} },
      effectClass: "external",
      conflictDomain: `ext-${jobId}`,
      execute: async (_args, ctx) => ({
        kind: "accepted",
        jobId,
        ownerEpoch: ctx.writerEpoch,
        targetResources: [`domain:ext-${jobId}:*`],
        deadlineMs: Date.now() + 60_000,
        acceptedAtMs: Date.now(),
      }),
    });

    // Keep P and M active via slow `pure_read` tools while spawning P -> M -> G, then park P on approval
    // after detaching G so a cold engine can `resume(P)`!
    let releaseM!: () => void;
    const mGate = new Promise<void>((r) => {
      releaseM = r;
    });
    let mEntered!: () => void;
    const mEnteredP = new Promise<void>((r) => {
      mEntered = r;
    });
    let releasePRead!: () => void;
    const pReadGate = new Promise<void>((r) => {
      releasePRead = r;
    });
    let pReadEntered!: () => void;
    const pReadEnteredP = new Promise<void>((r) => {
      pReadEntered = r;
    });

    const pSlowRead: EngineToolSpec = {
      name: "p_read",
      schema: { type: "object", properties: {} },
      effectClass: "pure_read",
      conflictDomain: "p-read-domain",
      execute: async () => {
        pReadEntered();
        await pReadGate;
        return "p-read-ok";
      },
    };
    const pParkJob = extJobTool("job-b3-p");
    const mSlowRead: EngineToolSpec = {
      name: "m_read",
      schema: { type: "object", properties: {} },
      effectClass: "pure_read",
      conflictDomain: "m-read-domain",
      execute: async () => {
        mEntered();
        await mGate;
        return "m-read-ok";
      },
    };

    const j1 = new FileTransactionalJournal({ rootDir: jDir });
    const root1 = new InMemoryBudgetLease({
      hardBudget: true,
      maxTotalTokens: 210,
      leaseId: "bug3-lineage-root",
    });
    const eng1 = createAgentEngine({
      modelPort: {
        ...makeScriptedPort([
          // P step 1: 20 tokens (`p_read` stays active while M and G spawn)
          mkToolTurn([{ id: "pr", name: "p_read", args: {} }], {
            inputTokens: 10,
            outputTokens: 10,
          }),
          // M step 1: 20 tokens (`m_read` stays active while G spawns & detaches)
          mkToolTurn([{ id: "mr", name: "m_read", args: {} }], {
            inputTokens: 10,
            outputTokens: 10,
          }),
          // G step 1: 10 tokens (`async_job` parks G!)
          mkToolTurn([{ id: "jg", name: "async_job", args: {} }], {
            inputTokens: 5,
            outputTokens: 5,
          }),
          // M step 2: finishes after G is detached (10 tokens)
          mkUsageTextTurn("M-done", 5, 5),
          // P step 2: parks on `job-b3-p` (10 tokens)
          mkToolTurn([{ id: "jp", name: "async_job", args: {} }], {
            inputTokens: 5,
            outputTokens: 5,
          }),
        ]).port,
        countInputTokensUpperBound: () => 10,
      },
      journal: j1,
      autoResumeParked: false,
    });

    const pH = await eng1.open(
      "r-b3-P",
      {
        target: TEST_TARGET,
        input: "P",
        tools: [pSlowRead, mSlowRead, pParkJob],
        maxOutputTokens: 10,
        governance: { budgetLease: root1 },
      },
      "in-b3-p",
    );
    await pReadEnteredP;

    const mH = await eng1.spawnSubRun!(
      "r-b3-P",
      {
        runId: "r-b3-M",
        target: TEST_TARGET,
        input: "M",
        tools: [mSlowRead, extJobTool("job-b3-g")],
        budgetSlice: { maxTotalTokens: 170 },
      },
      "in-b3-m",
    );
    await mEnteredP;

    const gH = await eng1.spawnSubRun!(
      "r-b3-M",
      {
        runId: "r-b3-G",
        target: TEST_TARGET,
        input: "G",
        tools: [extJobTool("job-b3-g")],
        budgetSlice: { maxTotalTokens: 130 },
        unattendedPolicy: { mode: "auto_deny" },
      },
      "in-b3-g",
    );
    await waitHandleParked(gH);

    // M detaches G (`transferredTokens: 120`)!
    const detachG = await eng1.detachSubRun!({
      parentRunId: "r-b3-M",
      childRunId: "r-b3-G",
      transferId: "tx-b3-mg",
      controllerId: "ctrl-b3",
    });
    expect(detachG.detached).toBe(true);
    expect(detachG.transferredTokens).toBe(120);

    // Finish M cleanly (`10` more tokens -> M total `30`), then advance P to step 2 where P parks on `job-b3-p` (`10` more tokens -> P total `30`).
    // Root spent so far: P(30) + M(30) + G_pre(10) + transferred_to_G(120) = 190 / 210 (`20` left on root!).
    releaseM();
    expect((await mH.waitForTerminal()).status).toBe("completed");
    releasePRead();
    await waitHandleParked(pH);

    // 2. Cold engine 2 resumes detached G: G owns its full `120` transferred slice, so spending `100`
    //    tokens (`60 in + 40 out`) MUST succeed even though root only has `20` tokens left!
    const j2 = new FileTransactionalJournal({ rootDir: jDir });
    const eng2 = createAgentEngine({
      modelPort: {
        ...makeScriptedPort([mkUsageTextTurn("G-used-100-cleanly", 60, 40)]).port,
        countInputTokensUpperBound: () => 60,
      },
      journal: j2,
      autoResumeParked: false,
    });
    await eng2.submit("r-b3-G", "cmd-b3-g-done", {
      type: "external_job_result",
      jobId: "job-b3-g",
      outcome: { kind: "completed", content: "job-ok", isError: false },
      writerStopped: true,
    });
    const gResumed = await eng2.resume("r-b3-G", { tools: [extJobTool("job-b3-g")] });
    const gTerm = await gResumed.waitForTerminal();
    expect(gTerm.status).toBe("completed");
    expect(gTerm.finalOutputText).toBe("G-used-100-cleanly");

    // 3. Cold engine 3 ONLY calls `resume("r-b3-P")` (without touching M!): P only has `20` tokens
    //    left after M's `tx-b3-mg` (`120`), so reserving `50` tokens (`40 in + 10 out`) MUST fail closed!
    const j3 = new FileTransactionalJournal({ rootDir: jDir });
    const eng3 = createAgentEngine({
      modelPort: {
        ...makeScriptedPort([mkUsageTextTurn("P-must-not-overspend", 40, 10)]).port,
        countInputTokensUpperBound: () => 40,
      },
      journal: j3,
      autoResumeParked: false,
    });
    await eng3.submit("r-b3-P", "cmd-b3-p-done", {
      type: "external_job_result",
      jobId: "job-b3-p",
      outcome: { kind: "completed", content: "p-job-ok", isError: false },
      writerStopped: true,
    });
    const pResumed = await eng3.resume("r-b3-P", {
      tools: [pSlowRead, pParkJob],
    });
    const pTerm = await pResumed.waitForTerminal();
    expect(pTerm.status).toBe("limit_exceeded");
    expect(pTerm.error?.code).toBe("budget_exceeded");
  }, 20_000);

  it("[BUG-5]: adaptive external poller syncs RunCommitChannel (real-time observe() FactEvents & collision-free seq)", async () => {
    const jDir = path.join(tmpDir, "j-bug5-poller");
    const jActive = new FileTransactionalJournal({ rootDir: jDir });
    const jExternal = new FileTransactionalJournal({ rootDir: jDir });

    const nonReleasingJournal: JournalPort = {
      isDurable: true,
      authorityId: jActive.authorityId,
      listUnverifiedWritersInDomain: jActive.listUnverifiedWritersInDomain.bind(jActive),
      admitStart: jActive.admitStart.bind(jActive),
      openRun: (i) => jActive.openRun(i),
      append: (r, v, e, entries) => jActive.append(r, v, e, entries),
      commitMultiRun: (ops) => jActive.commitMultiRun(ops),
      read: (r, from) => jActive.read(r, from),
      snapshot: (r) => jActive.snapshot(r),
      peekRunVersionHint: (r) => jActive.peekRunVersionHint(r),
    };

    const gatedRead: EngineToolSpec = {
      name: "gated_read",
      schema: { type: "object", properties: {} },
      effectClass: "pure_read",
      execute: async () => "read-done",
    };
    const gate: PolicyGate = {
      authorize: (ctx) => ({
        decision: "require_approval",
        policyRev: "p",
        ticket: {
          requestId: "req-bug5-live",
          toolName: ctx.toolName,
          targetResources: ctx.targetResources,
          effectClass: ctx.effectClass,
          argsDigest: ctx.argsDigest,
          deadlineMs: Date.now() + 60_000,
          requiresCrossRestartDurability: false,
        },
      }),
    };

    const engActive = createAgentEngine({
      modelPort: makeScriptedPort([
        mkToolTurn([{ id: "gr1", name: "gated_read", args: {} }]),
        mkUsageTextTurn("after-external-input", 5, 5),
        mkUsageTextTurn("consumed-external-append", 5, 5),
      ]).port,
      journal: nonReleasingJournal,
    });
    const engExternal = createAgentEngine({
      modelPort: makeScriptedPort([]).port,
      journal: jExternal,
      autoResumeParked: false,
    });

    const h = await engActive.open(
      "r-bug5-live",
      {
        target: TEST_TARGET,
        input: "start",
        tools: [gatedRead],
        governance: { policyGate: gate },
      },
      "in-b5",
    );

    const observedFacts: { readonly type: string; readonly seq: number }[] = [];
    const obsLoop = (async () => {
      for await (const env of engActive.observe(h, 0)) {
        if (env.event.channel === "fact") {
          observedFacts.push({ type: env.event.type, seq: env.event.seq });
        }
      }
    })();

    for (let i = 0; i < 150; i++) {
      if (observedFacts.some((f) => f.type === "approval_requested")) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(observedFacts.some((f) => f.type === "approval_requested")).toBe(true);

    const extReceipt = await engExternal.submit("r-bug5-live", "cmd-ext-in-1", {
      type: "append_input",
      parts: [{ type: "text", text: "from external writer" }],
    });
    expect(extReceipt.status).toBe("accepted_in_run");

    // Adaptive poller MUST publish external `input_accepted` to `observe()` BEFORE approval arrives!
    for (let i = 0; i < 100; i++) {
      if (observedFacts.filter((f) => f.type === "input_accepted").length >= 1) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(observedFacts.filter((f) => f.type === "input_accepted").length).toBe(1);

    await engActive.submit("r-bug5-live", "cmd-approve-b5", {
      type: "approval_decision",
      requestId: "req-bug5-live",
      approved: true,
    });
    const term = await h.waitForTerminal();
    await obsLoop;

    expect(term.status).toBe("completed");
    const seqs = observedFacts.map((f) => f.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
    for (let i = 1; i < seqs.length; i++) {
      expect(seqs[i]!).toBeGreaterThan(seqs[i - 1]!);
    }
  });

  it("[BUG-8]: enforces spec.timeoutMs + 50ms non-cooperative grace + emitProgress in cold recovery AND truncates/spills EngineToolSpec.maxOutputBytes across live and recovery", async () => {
    const spillStore = new FileArtifactSpillStore({ rootDir: path.join(tmpDir, "spills-bug8") });

    const jTimeout = new FileTransactionalJournal({
      rootDir: path.join(tmpDir, "j-bug8-timeout"),
    });
    const hangingStatefulTool: EngineToolSpec = {
      name: "hang_stateful",
      schema: { type: "object", properties: {} },
      effectClass: "stateful_local",
      timeoutMs: 90,
      execute: async (_args, ctx) => {
        await new Promise((r) => setTimeout(r, 25));
        ctx.emitProgress?.("progress-from-recovery");
        await new Promise(() => {
          // Intentionally never resolves and ignores abortSignal!
        });
        return "unreachable";
      },
    };
    const gate: PolicyGate = {
      authorize: (ctx) => ({
        decision: "require_approval",
        policyRev: "p",
        ticket: {
          requestId: "req-bug8-hang",
          toolName: ctx.toolName,
          targetResources: ctx.targetResources,
          effectClass: ctx.effectClass,
          argsDigest: ctx.argsDigest,
          deadlineMs: Date.now() + 60_000,
          requiresCrossRestartDurability: true,
        },
      }),
    };

    const eng1 = createAgentEngine({
      modelPort: makeScriptedPort([mkToolTurn([{ id: "hs1", name: "hang_stateful", args: {} }])]).port,
      journal: jTimeout,
      autoResumeParked: false,
    });
    const h1 = await eng1.open(
      "r-bug8-timeout",
      {
        target: TEST_TARGET,
        input: "run hanging tool after approval",
        tools: [hangingStatefulTool],
        governance: { policyGate: gate },
      },
      "in-b8-t",
    );
    await waitHandleParked(h1);
    await eng1.submit("r-bug8-timeout", "cmd-b8-approve", {
      type: "approval_decision",
      requestId: "req-bug8-hang",
      approved: true,
    });

    const jTimeoutCold = new FileTransactionalJournal({
      rootDir: path.join(tmpDir, "j-bug8-timeout"),
    });
    const engCold = createAgentEngine({
      modelPort: makeScriptedPort([mkUsageTextTurn("recovered-after-timeout", 5, 5)]).port,
      journal: jTimeoutCold,
    });
    const progressDeltas: string[] = [];
    const tStart = Date.now();
    const hCold = await engCold.resume("r-bug8-timeout", {
      tools: [hangingStatefulTool],
      governance: { policyGate: gate },
    });
    const progressCollector = (async () => {
      for await (const env of engCold.observe(hCold, 0)) {
        if (env.event.channel === "progress" && env.event.type === "tool_progress") {
          progressDeltas.push((env.event as Extract<ProgressEvent, { type: "tool_progress" }>).delta);
        }
      }
    })();
    const termTimeout = await hCold.waitForTerminal();
    await progressCollector;
    expect(Date.now() - tStart).toBeLessThan(2_500);
    expect(termTimeout.status).toBe("uncertain");
    expect(termTimeout.unconfirmedEffects).toHaveLength(1);
    expect(progressDeltas).toContain("progress-from-recovery");

    const bigDirectTool: EngineToolSpec = {
      name: "big_direct",
      schema: { type: "object", properties: {} },
      effectClass: "pure_read",
      maxOutputBytes: 256,
      execute: async () => "X".repeat(4_096),
    };

    for (const mode of ["live", "recovery"] as const) {
      const runId = `r-bug8-maxbytes-${mode}`;
      const jMax = new FileTransactionalJournal({
        rootDir: path.join(tmpDir, `j-bug8-max-${mode}`),
      });
      const approvalGate: PolicyGate = {
        authorize: (ctx) =>
          mode === "recovery"
            ? {
                decision: "require_approval",
                policyRev: "p",
                ticket: {
                  requestId: `req-b8-${mode}`,
                  toolName: ctx.toolName,
                  targetResources: ctx.targetResources,
                  effectClass: ctx.effectClass,
                  argsDigest: ctx.argsDigest,
                  deadlineMs: Date.now() + 60_000,
                  requiresCrossRestartDurability: true,
                },
              }
            : { decision: "allow", policyRev: "p" },
      };
      const engM1 = createAgentEngine({
        modelPort: makeScriptedPort([
          mkToolTurn([{ id: `bd-${mode}`, name: "big_direct", args: {} }]),
          mkUsageTextTurn("done", 5, 5),
        ]).port,
        journal: jMax,
        spillPort: spillStore,
        autoResumeParked: false,
      });
      const hm1 = await engM1.open(
        runId,
        {
          target: TEST_TARGET,
          input: "big",
          tools: [bigDirectTool],
          governance: { policyGate: approvalGate },
        },
        `in-${mode}`,
      );
      if (mode === "recovery") {
        await waitHandleParked(hm1);
        await engM1.submit(runId, `cmd-${mode}`, {
          type: "approval_decision",
          requestId: `req-b8-${mode}`,
          approved: true,
        });
        const engM2 = createAgentEngine({
          modelPort: makeScriptedPort([mkUsageTextTurn("done-cold", 5, 5)]).port,
          journal: new FileTransactionalJournal({
            rootDir: path.join(tmpDir, `j-bug8-max-${mode}`),
          }),
          spillPort: spillStore,
        });
        const hm2 = await engM2.resume(runId, {
          tools: [bigDirectTool],
          governance: { policyGate: approvalGate },
        });
        expect((await hm2.waitForTerminal()).status).toBe("completed");
      } else {
        expect((await hm1.waitForTerminal()).status).toBe("completed");
      }

      const snap = await jMax.snapshot(runId);
      const settlement = snap?.items.find((i) => i.kind === "tool_settlement");
      expect(settlement?.kind === "tool_settlement").toBe(true);
      if (settlement?.kind === "tool_settlement") {
        const inlineText = settlement.content
          .filter((p) => p.type === "text")
          .map((p) => p.text)
          .join("");
        expect(Buffer.byteLength(inlineText, "utf8")).toBeLessThanOrEqual(256);
        expect(settlement.spillStatus).toBe("spilled");
        expect(settlement.spillRef).toBeDefined();
        const fullBytes = await spillStore.readPage(
          settlement.spillRef!.spillId,
          0,
          settlement.spillRef!.totalBytes + 1024,
        );
        expect(Buffer.from(fullBytes).toString("utf8")).toBe("X".repeat(4_096));
      }
    }
  }, 20_000);

  it("[BUG-9.1..9.4]: refreshes approvedTicket on editedArgs, sets isError:false on terminated_by_peer_call, never misclassifies user 'run_tool_batch' as meta wrapper, and advances Cutpoint 2 unconfirmedEffects to Step 2", async () => {
    // 1. [BUG-9.1]: `editedArgs` refreshes `approvedTicket` (`argsDigest` & `targetResources`)!
    {
      let executedPath = "";
      const pathWriteTool: EngineToolSpec = {
        name: "path_write",
        schema: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
        effectClass: "stateful_local",
        resolveResources: (args) => [`file:${String(args["path"])}`],
        execute: async (args) => {
          executedPath = String(args["path"]);
          return { kind: "completed", content: `wrote:${executedPath}`, isError: false };
        },
      };
      const statelessApprovalGate: PolicyGate = {
        authorize: (ctx) => ({
          decision: "require_approval",
          policyRev: "p-edit",
          ticket: {
            requestId: `req-${String(ctx.args["path"])}`,
            subject: "approver-1",
            toolName: ctx.toolName,
            targetResources: ctx.targetResources,
            effectClass: ctx.effectClass,
            argsDigest: ctx.argsDigest,
            deadlineMs: Date.now() + 60_000,
            requiresCrossRestartDurability: false,
          },
        }),
      };
      const engEdit = createAgentEngine({
        modelPort: makeScriptedPort([
          mkToolTurn([{ id: "pw1", name: "path_write", args: { path: "draft.txt" } }]),
          mkUsageTextTurn("done-edited", 5, 5),
        ]).port,
        journal: new MemoryJournal(),
      });
      const hEdit = await engEdit.open(
        "r-bug9-edited",
        {
          target: TEST_TARGET,
          input: "write",
          tools: [pathWriteTool],
          governance: { policyGate: statelessApprovalGate },
        },
        "in-b9-1",
      );
      for await (const env of engEdit.observe(hEdit, 0)) {
        if (env.event.channel === "fact" && env.event.type === "approval_requested") {
          await engEdit.submit("r-bug9-edited", "cmd-b9-edit", {
            type: "approval_decision",
            requestId: env.event.ticket.requestId,
            approved: true,
            editedArgs: { path: "approved.txt" },
          });
          break;
        }
      }
      const termEdit = await hEdit.waitForTerminal();
      expect(termEdit.status).toBe("completed");
      expect(executedPath).toBe("approved.txt");
    }

    // 2. [BUG-9.2]: `terminated_by_peer_call` sets `isError: false`!
    {
      const peerTool: EngineToolSpec = {
        name: "peer_mut",
        schema: { type: "object", properties: { idx: { type: "number" } }, required: ["idx"] },
        effectClass: "stateful_local",
        resolveResources: () => ["file:shared-peer"],
        execute: async (args) => ({
          kind: "completed",
          content: `ok:${String(args["idx"])}`,
          isError: false,
        }),
      };
      const peerGate: PolicyGate = {
        authorize: (ctx) => ({
          decision: "allow",
          policyRev: "p-peer",
          terminateAfterCall: ctx.args["idx"] === 0,
        }),
      };
      const memJ = new MemoryJournal();
      const engPeer = createAgentEngine({
        modelPort: makeScriptedPort([
          mkToolTurn([
            { id: "pm0", name: "peer_mut", args: { idx: 0 } },
            { id: "pm1", name: "peer_mut", args: { idx: 1 } },
          ]),
        ]).port,
        journal: memJ,
      });
      const hPeer = await engPeer.open(
        "r-bug9-peer",
        {
          target: TEST_TARGET,
          input: "peer",
          tools: [peerTool],
          governance: { policyGate: peerGate },
        },
        "in-b9-2",
      );
      const termPeer = await hPeer.waitForTerminal();
      expect(termPeer.status).toBe("completed");
      const snapPeer = await memJ.snapshot("r-bug9-peer");
      const peerSettlements = (snapPeer?.items ?? []).filter((i) => i.kind === "tool_settlement");
      expect(peerSettlements).toHaveLength(2);
      const sibling = peerSettlements[1]!;
      expect(sibling.kind === "tool_settlement" && sibling.notStartedReason).toBe(
        "terminated_by_peer_call",
      );
      expect(sibling.kind === "tool_settlement" && sibling.isError).toBe(false);
    }

    // 3. [BUG-9.3] & [BUG-9.4]: User-defined non-meta tool named `"run_tool_batch"` in Cutpoint 2
    //    never misclassifies as `isMetaWrapper`, advances to Step 2 model convergence, and preserves `unconfirmedEffects`!
    {
      const jCut2 = new FileTransactionalJournal({ rootDir: path.join(tmpDir, "j-bug9-cut2") });
      const userToolNamedBatch: EngineToolSpec = {
        name: "run_tool_batch",
        schema: { type: "object", properties: { payload: { type: "string" } } },
        effectClass: "stateful_local",
        reconcile: async () => ({ state: "unknown", writerStopped: false }),
        execute: async () => ({ kind: "completed", content: "live-ok", isError: false }),
      };

      const callKey = "r-bug9-cut2:r-bug9-cut2:step-1:try-0:0";
      await jCut2.openRun({
        runId: "r-bug9-cut2",
        inputId: "in-c2",
        payloadDigest: "d-c2",
        writerEpoch: 1,
        persistedSpec: serializeRunSpecHeader({
          target: TEST_TARGET,
          input: "run user tool",
        }),
      });
      await jCut2.append("r-bug9-cut2", 0, 1, [
        {
          kind: "canonical",
          item: {
            kind: "user_input",
            seq: 1,
            commandId: "in-c2",
            deliveryMode: "initial",
            parts: [{ type: "text", text: "run user tool" }],
          },
        },
        {
          kind: "in_flight_turn",
          state: {
            step: 1,
            attemptId: "r-bug9-cut2:step-1:try-0",
            lastAssistantText: "",
            turnText: "",
            origin: pickModelOrigin(TEST_TARGET),
            stopReason: "tool_use",
            assistantBlocks: [
              {
                type: "tool_call",
                callKey,
                providerCallId: "ub1",
                sourceIndex: 0,
                name: "run_tool_batch",
                args: { payload: "hello" },
                argsDigest: "dg1",
                effectIdempotencyKey: callKey,
              },
            ],
            budgetSettled: true,
            mutationsUnlocked: true,
            stepToolSnapshots: {},
          },
        },
        {
          kind: "dispatch_intent",
          callKey,
          providerCallId: "ub1",
          sourceIndex: 0,
          toolName: "run_tool_batch",
          effectClass: "stateful_local",
          effectIdempotencyKey: callKey,
          argsDigest: "dg1",
          args: { payload: "hello" },
          targetResources: ["domain:*:*"],
          conflictDomain: "*",
          effectOutcome: "pending",
          writerLiveness: "alive",
        },
      ]);

      const scriptedStep2 = makeScriptedPort([mkUsageTextTurn("step-2-converged-uncertain", 5, 5)]);
      const engResume = createAgentEngine({
        modelPort: scriptedStep2.port,
        journal: jCut2,
      });
      const hRes = await engResume.resume("r-bug9-cut2", {
        tools: [userToolNamedBatch],
      });
      const termCut2 = await hRes.waitForTerminal();
      expect(scriptedStep2.calls).toHaveLength(1);
      expect(termCut2.status).toBe("uncertain");
      expect(termCut2.finalOutputText).toBe("step-2-converged-uncertain");
      expect(termCut2.unconfirmedEffects).toHaveLength(1);
      expect(termCut2.unconfirmedEffects[0]?.toolName).toBe("run_tool_batch");
    }
  });

  it("[BUG-10.1..10.3]: evicts closed runs symmetrically across MemoryJournal/CommandReceiptStore, enforces maxInputQueueSize on parked submit, and skips durable-only cloning on !journal.isDurable", async () => {
    // 1. [BUG-10.1]: 20 anonymous `engine.run()` calls leave 0 retained runs in MemoryJournal;
    //    `open()` with `maxRetainedClosedRuns: 2` bounds total retained slots to `<= 6`!
    const memJ = new MemoryJournal({ maxClosedRuns: 2 });
    const counters = makeScriptedPort([]);
    const engMem = createAgentEngine({
      modelPort: counters.port,
      journal: memJ,
      maxRetainedClosedRuns: 2,
    });
    for (let i = 0; i < 20; i++) {
      const t = await engMem.run({ target: TEST_TARGET, input: `ephemeral-${i}` });
      expect(t.status).toBe("completed");
    }
    expect(memJ.retainedRunCount).toBe(0);

    const spec = { target: TEST_TARGET, input: "x" };
    for (let i = 0; i < 5; i++) {
      await (await engMem.open(`r-ret-${i}`, spec, `in-${i}`)).waitForTerminal();
    }
    const peer = createAgentEngine({ modelPort: counters.port, journal: memJ });
    const contenders = await Promise.allSettled([
      engMem.open("sixth", spec, "in"),
      peer.open("seventh", spec, "in"),
    ]);
    expect(contenders.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const result of contenders) {
      if (result.status === "fulfilled") await result.value.waitForTerminal();
      else expect(result.reason).toMatchObject({ code: "memory_journal_capacity" });
    }
    const callsBefore = counters.calls.length;
    await expect(peer.open("fresh", spec, "in")).rejects.toMatchObject({ code: "memory_journal_capacity" });
    const retried = await peer.open("r-ret-0", spec, "in-0");
    expect(retried.created).toBe(false);
    expect((await retried.waitForTerminal()).status).toBe("completed");
    await expect(peer.open("r-ret-0", { ...spec, input: "changed" }, "in-0")).rejects.toThrow(/idempoten/i);
    expect(counters.calls.length).toBe(callsBefore);
    expect((await engMem.run(spec)).status).toBe("completed");
    expect(memJ.retainedRunCount).toBe(6);

    // 2. [BUG-10.2]: Parked durable run `submit(append_input | steer)` strictly enforces `maxInputQueueSize: 2`!
    const jQueue = new FileTransactionalJournal({ rootDir: path.join(tmpDir, "j-bug10-queue") });
    const parkExt: EngineToolSpec = {
      name: "park_ext",
      schema: { type: "object", properties: {} },
      effectClass: "external",
      execute: async (_args, ctx) => ({
        kind: "accepted",
        jobId: "job-q1",
        ownerEpoch: ctx.writerEpoch,
        targetResources: ["domain:*:*"],
        deadlineMs: Date.now() + 60_000,
        acceptedAtMs: Date.now(),
      }),
    };
    const engQ = createAgentEngine({
      modelPort: makeScriptedPort([mkToolTurn([{ id: "pe1", name: "park_ext", args: {} }])]).port,
      journal: jQueue,
      defaultLimits: { maxInputQueueSize: 2 },
      autoResumeParked: false,
    });
    const hQ = await engQ.open(
      "r-bug10-q",
      {
        target: TEST_TARGET,
        input: "initial",
        tools: [parkExt],
        limits: { maxInputQueueSize: 2 },
      },
      "in-q0",
    );
    await waitHandleParked(hQ);

    const r1 = await engQ.submit("r-bug10-q", "cmd-q1", {
      type: "append_input",
      parts: [{ type: "text", text: "1" }],
    });
    const r2 = await engQ.submit("r-bug10-q", "cmd-q2", {
      type: "steer",
      parts: [{ type: "text", text: "2" }],
    });
    expect(r1.status).toBe("accepted_in_run");
    expect(r2.status).toBe("accepted_in_run");
    await expect(
      engQ.submit("r-bug10-q", "cmd-q3", {
        type: "append_input",
        parts: [{ type: "text", text: "3-overflow" }],
      }),
    ).rejects.toThrow(/Input queue capacity/i);

    const receipts = new CommandReceiptStore();
    receipts.set("r-tmp", "c1", "d1", {
      commandId: "c1",
      runId: "r-tmp",
      status: "accepted_in_run",
      acceptedSeq: 1,
    });
    expect(receipts.get("r-tmp", "c1")).toBeDefined();
    receipts.deleteRun("r-tmp");
    expect(receipts.get("r-tmp", "c1")).toBeUndefined();

    // Only an engine-owned journal is private. An injected journal can be handed to a second engine.
    const openSpy = vi.spyOn(MemoryJournal.prototype, "openRun");
    const appendSpy = vi.spyOn(MemoryJournal.prototype, "append");

    const fastWriteTool: EngineToolSpec = {
      name: "fast_write",
      schema: { type: "object", properties: {} },
      effectClass: "stateful_local",
      execute: async () => ({ kind: "completed", content: "fast-ok", isError: false }),
    };
    const engFast = createAgentEngine({
      modelPort: makeScriptedPort([
        mkToolTurn([{ id: "fw1", name: "fast_write", args: {} }]),
        mkUsageTextTurn("fast-done", 5, 5),
      ]).port,
    });
    const hFast = await engFast.open(
      "r-bug10-fast",
      { target: TEST_TARGET, input: "fast", tools: [fastWriteTool] },
      "in-fast",
    );
    expect((await hFast.waitForTerminal()).status).toBe("completed");
    const opened = openSpy.mock.calls.find(([input]) => input.runId === "r-bug10-fast");
    expect(opened).toBeDefined();
    expect(opened![0].persistedSpec).toBeUndefined();
    const recordedEntries = appendSpy.mock.calls.filter(([id]) => id === "r-bug10-fast").flatMap(call => call[3]);
    expect(recordedEntries.filter((e) => e.kind === "dispatch_intent")).toHaveLength(0);
    expect(recordedEntries.filter((e) => e.kind === "writer_state_update")).toHaveLength(0);
    expect(
      recordedEntries.some(
        (e) => e.kind === "fact" && e.event.type === "tool_dispatched",
      ),
    ).toBe(true);
  });
});
