import { join } from "node:path";
import { FileTransactionalJournal, createAgentEngine } from "@zhixing-ai/agent-engine/durable";
import { createEventBus, extractText } from "@zhixing-ai/core";
import type { DispatchEnvelope } from "@zhixing-ai/core/contracts";
import * as protocolSigning from "@zhixing-ai/core/protocol";
import { MockLLMProvider } from "@zhixing-ai/core/test-support/mock-provider";
import { InProcessJobDispatcher, JobJournal } from "@zhixing-ai/owner-kernel/job-assignment";
import { createProviderModelPort } from "@zhixing-ai/providers";
import { createBuiltinToolPort } from "@zhixing-ai/tools-builtin";
import { createAgentJobRuntimePort } from "../agent-job-runtime.js";
import { expectClosedAssignmentStreams, makeRuntimeFixture } from "./engine-issuance.js";
import type { SchedulerEventMap } from "@zhixing-ai/core/scheduler";
import { type AgentYield, type RunResult } from "@zhixing-ai/core/types";
import {
  AssignmentStreamSpool,
  AssignmentStreamWriter,
  ConversationAssignmentLedger,
  DataPlaneTicketRegistry,
  InProcessAssignmentSubmission,
} from "@zhixing-ai/executor";
import { ConversationManager } from "@zhixing-ai/owner-kernel/conversation-manager";
import { type RuntimeFactory, type SessionRuntime } from "@zhixing-ai/owner-kernel/types";
import { createTempDir } from "@zhixing-ai/test-utils";
import { describe, expect, it, vi } from "vitest";
import { createExecutorJobOwner } from "../access-surfaces.js";
import { AnchorSchedulerRuntime } from "../anchor-scheduler-runtime.js";
import { JobRelayObligationDirectory } from "../channel-interaction-coordinator.js";
import {
  NO_REMOTE_CONVERSATION_EXECUTORS,
  createConversationExecutorHostBoundary,
} from "../conversation-executor-dispatch.js";
import { anchorConversationOwnerRuntime } from "../conversation-owner-runtime.js";
import {
  DurableConversationInteractionObserver,
} from "../conversation-protocol-runtime.js";
import { createExecutorDataPlaneAssignmentPair } from "../executor-data-plane-runtime.js";
import { JobStatusDirectory } from "../job-status-directory.js";
import {
  MemorySecretStore,
  TEST_RUNTIME_AUTHORITY_FACTS,
  createProtocol,
  getOrCreateActiveConversation,
  setupAuthorityRuntime,
} from "./conversation-protocol-runtime-fixture.js";

async function schedulerFixture() {
  const home = await createTempDir("f1-f2-f4-scheduler-closure");
  const secretStore = new MemorySecretStore();
  const authority = await setupAuthorityRuntime({ zhixingHome: home, secretStore });
  await authority.executorLog.prepareProjections();
  const interactions = new DurableConversationInteractionObserver();
  let manager!: ConversationManager;
  const protocol = createProtocol({ authority, manager: () => manager, interactions });
  manager = new ConversationManager(
    { create: async () => { throw new Error("unused"); } },
    undefined,
    { durableTurnExecutor: protocol, onTurnCommitted: () => {} },
  );

  const gates = new Map<string, () => void>();
  const startedMarkers: string[] = [];
  class ScheduledModel extends MockLLMProvider {
    override async *chat(request: Parameters<MockLLMProvider["chat"]>[0]): ReturnType<MockLLMProvider["chat"]> {
      const key = request.messages.map(extractText).join("\n").match(/HOLD:([\w-]+)/)?.[1];
      if (key) {
        await new Promise<void>(resolve => {
          if (request.abortSignal?.aborted) return resolve();
          request.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
          gates.set(key, resolve);
        });
        if (request.abortSignal?.aborted) return;
      }
      yield* super.chat(request);
    }
  }
  const provider = new ScheduledModel([{ text: "job-done" }]);
  const journal = new FileTransactionalJournal({ rootDir: join(home, "job-engine") });
  const { host, projection } = makeRuntimeFixture(home, {
    tools: [],
    ports: {
      journal,
      model: createProviderModelPort,
      tools: (list, workingDirectory) =>
        createBuiltinToolPort(list, { workingDirectory, fenceVerifier: journal.createFenceVerifier() }),
      createEngine: createAgentEngine,
    },
    role: {
      model: "mock-model",
      provider,
      chat: request => provider.chat({ ...request, model: "mock-model" }),
    },
  });
  const jobRuntime = createAgentJobRuntimePort({
    engineAuthority: host.engineAuthority,
    create: (_instruction, confirmationBroker) => host.createJobRuntime({ ...projection, confirmationBroker }),
  });

  const { dataPlane, assignment: ledger } = createExecutorDataPlaneAssignmentPair(
    {
      zhixingHome: home,
      authority,
      module: {
        AssignmentStreamSpool,
        AssignmentStreamWriter,
        DataPlaneTicketRegistry,
      },
      clock: () => new Date().toISOString(),
    },
    (assembly) => {
      const boundary = createConversationExecutorHostBoundary({
        authority: anchorConversationOwnerRuntime(authority),
        directory: NO_REMOTE_CONVERSATION_EXECUTORS,
        clock: () => new Date().toISOString(),
        local: {
          ConversationAssignmentLedger,
          InProcessAssignmentSubmission,
          dataPlaneTickets: assembly.assignmentTickets,
          createStream: assembly.createStream,
          runtimeFactory: {
            engineAuthority: host.engineAuthority,
            create: async () => {
              throw new Error("unused");
            },
          },
        },
      });
      if (!boundary.localLedger) throw new Error("Local ledger is unavailable");
      return Object.freeze({
        assignment: boundary.localLedger,
        authority: boundary.localLedger,
      });
    },
  );

  const schedulerErrors: Error[] = [];
  const jobStatus = new JobStatusDirectory();
  const jobRelays = new JobRelayObligationDirectory();

  const jobOwnerAssembly = await createExecutorJobOwner({
    authorityRuntime: authority,
    executorRoleModule: { InProcessAssignmentSubmission } as never,
    conversationExecutorLedger: ledger,
    executorDataPlane: dataPlane,
    jobRelayObligations: jobRelays,
    jobRuntime: {
      engineAuthority: host.engineAuthority,
      async create(input) {
        startedMarkers.push(`${input.taskId}:${input.jobRunId}`);
        return jobRuntime.create(input);
      },
    },
  });
  await dataPlane.start();
  await jobOwnerAssembly.start();

  async function open() {
    const eventBus = createEventBus<SchedulerEventMap>();
    const schedulerRuntime = await AnchorSchedulerRuntime.create({
      authority,
      protocol,
      localExecutor: ledger,
      createLocalCancellationSubmission: (journal) => {
        const submission = new InProcessAssignmentSubmission({
          ledger,
          owner: journal,
        });
        return {
          submitCancellation: (assignmentId, ctx) =>
            submission.submitCancellation(assignmentId, ctx),
        };
      },
      localJobOwner: jobOwnerAssembly.owner,
      mesh: undefined,
      capabilities: () => ({ tools: [], mcpServers: [] }),
      systemHandlers: new Map(),
      systemTasks: new Map(),
      eventBus,
      jobStatus,
      jobRelays,
      openManualJobSurface: async () => ({ close: async () => {} }),
      onError: (err) => schedulerErrors.push(err),
    });
    const unbind = schedulerRuntime.bindGeneration();
    await authority.authorityLog.prepareProjections();
    await schedulerRuntime.start();
    const { product, globalState } = schedulerRuntime.createProductBoundary();
    const releaseGlobalState = authority.installSchedulerGlobalState(globalState);
    schedulerRuntime.activate();
    await schedulerRuntime.resumeManualSurfaces();
    return {
      schedulerRuntime, product,
      async close() {
        releaseGlobalState();
        unbind();
        await schedulerRuntime.stop();
      },
    };
  }
  let current = await open();
  return {
    get current() { return current; },
    home, authority, ledger, gates, startedMarkers, schedulerErrors, jobOwnerAssembly, jobRelays, provider,
    async restart(beforeOpen?: () => void) {
      await current.close();
      beforeOpen?.();
      current = await open();
    },
    async close() {
      for (const release of gates.values()) release();
      await current.close();
      await jobOwnerAssembly.close();
      await dataPlane.close();
      await protocol.stopRecoveryLoop();
      await manager.disposeAll();
    },
  };
}

describe("Cold execution real defect closure (F1 / F2 / F3 / F4-1)", () => {
  it("F3: advances session.statusHistory cursor to consumed watermark on non-empty final pages and retains watermark on empty reads", async () => {
    const home = await createTempDir("f3-status-watermark");
    const secretStore = new MemorySecretStore();
    const authority = await setupAuthorityRuntime({ zhixingHome: home, secretStore });
    const interactions = new DurableConversationInteractionObserver();
    const runtime: SessionRuntime = {
      ...TEST_RUNTIME_AUTHORITY_FACTS,
      sessionId: "runtime-f3",
      async *run(messages): AsyncGenerator<AgentYield, RunResult> {
        yield { type: "text_delta", text: "ok" };
        const assistant = { role: "assistant" as const, content: [{ type: "text" as const, text: "done" }] };
        return {
          agentResult: { reason: "completed", message: assistant, usage: { inputTokens: 1, outputTokens: 1 } },
          runRecord: { timestamp: "2026-11-16T00:00:00.000Z", messages: [messages.at(-1)!, assistant], usage: { inputTokens: 1, outputTokens: 1 } },
          newMessages: [assistant],
          durationMs: 1,
        };
      },
      abort: () => false,
      async dispose() {},
    };
    const factory: RuntimeFactory = { create: vi.fn(async () => runtime) };
    let manager!: ConversationManager;
    const protocol = createProtocol({ authority, manager: () => manager, interactions });
    manager = new ConversationManager(factory, undefined, {
      loadHistory: async () => undefined,
      initTranscript: async () => {},
      appendRun: async () => ({ runIndex: 0, shardId: "legacy" }),
      appendCommittedRun: async (_id, record) => ({ runIndex: record.runIndex, shardId: "durable", appended: true }),
      durableTurnExecutor: protocol,
      onTurnCommitted: () => {},
    });
    try {
      const managed = await getOrCreateActiveConversation(authority, manager, "conv-f3");
      const gen = protocol.run({
        conversationId: managed.conversationId,
        input: "hello",
        messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        baseRevision: 0,
        runtime,
        invocation: { kind: "agent", source: "interactive" },
        options: { turnContext: { turnId: "turn-f3-1" }, surfacePrincipal: "surface:local:first-party" },
      });
      let step = await gen.next();
      while (!step.done) step = await gen.next();
      const committed = await authority.authorityLog.readAll();
      const runId = committed
        .flatMap((env) => env.entries)
        .map((e) => e.body as { t?: string; runId?: string })
        .find((b) => b.t === "admitted" && b.runId)?.runId;
      expect(runId).toBeDefined();

      // 1. First query from afterStatusRevision = 0: non-empty final page (< 64 items: queued(1), dispatched(2), running(3), committed(4))
      const first = await protocol.statusHistory([
        { conversationId: managed.conversationId, runId: runId!, afterStatusRevision: 0 },
      ]);
      expect(first.notices.map((n) => n.state)).toEqual(["queued", "dispatched", "running"]);
      const lastDisplayableRevision = first.notices.at(-1)!.statusRevision;
      expect(lastDisplayableRevision).toBe(3);
      // Consumed watermark includes the filtered final `committed(4)` entry:
      expect(first.next).toEqual([
        {
          conversationId: managed.conversationId,
          runId: runId!,
          afterStatusRevision: 4,
        },
      ]);

      // 2. Subsequent query using returned `next` cursor: empty page, watermark retained without regression or duplicate replay
      const second = await protocol.statusHistory(first.next);
      expect(second.notices).toEqual([]);
      expect(second.next).toEqual(first.next);

      // 3. Non-displayable ("committed"-only) status page advances watermark from 3 -> 4 without empty-page loop:
      const committedOnlyPage = await protocol.statusHistory([
        { conversationId: managed.conversationId, runId: runId!, afterStatusRevision: 3 },
      ]);
      expect(committedOnlyPage.notices).toEqual([]);
      expect(committedOnlyPage.next).toEqual([
        { conversationId: managed.conversationId, runId: runId!, afterStatusRevision: 4 },
      ]);

      // 4. Unknown run empty page retains caller cursor without regression:
      const emptyUnknown = await protocol.statusHistory([
        { conversationId: managed.conversationId, runId: "run:non-existent", afterStatusRevision: 7 },
      ]);
      expect(emptyUnknown.notices).toEqual([]);
      expect(emptyUnknown.next).toEqual([
        { conversationId: managed.conversationId, runId: "run:non-existent", afterStatusRevision: 7 },
      ]);
    } finally {
      await protocol.stopRecoveryLoop();
      await manager.disposeAll();
    }
  }, 60_000);

  it("F1 + F2 + F4-1: settles in-flight deleted jobs (including abort-then-delete and paused owner), prevents overlap backfill, and drains cleanly on stop", async () => {
    const h = await schedulerFixture();
    const { gates, schedulerErrors, startedMarkers, jobOwnerAssembly, current: { schedulerRuntime, product } } = h;

    try {
      // 1. F2 + F4-1a: In-flight schedule delete settles CancelProof to "cancelled" without AggregateError
      const delTask = await product.commitCreate({
        operation: { operationId: "create-del-1" },
        spec: {
          name: "del-in-flight",
          enabled: true,
          priority: "normal",
          schedule: { kind: "once", at: new Date(Date.now() + 3_600_000).toISOString() },
          action: { kind: "agent-turn", prompt: "HOLD:del-1" },
          delivery: { kind: "none" },
        },
      });
      if (delTask.taskRevision === undefined) throw new Error("Missing scheduled task revision");
      const runningDel = product
        .run({ taskId: delTask.id, operation: { operationId: "run-del-1" } })
        .then((v) => ({ value: v }), (e: Error) => ({ error: e.message }));
      await vi.waitFor(
        () => {
          if (schedulerErrors.length > 0) throw schedulerErrors[0]!;
          expect(gates.has("del-1")).toBe(true);
        },
        { timeout: 10_000 },
      );

      // First delete MUST succeed cleanly (no AggregateError) and replay idempotently
      await expect(
        product.commitDelete({
          taskId: delTask.id,
          operation: {
            operationId: "delete-del-1",
            expectedRevision: delTask.taskRevision,
          },
        }),
      ).resolves.toBeUndefined();
      await expect(
        product.commitDelete({
          taskId: delTask.id,
          operation: {
            operationId: "delete-del-1",
            expectedRevision: delTask.taskRevision,
          },
        }),
      ).resolves.toBeUndefined();

      // Wait for cancelled manual run to settle all the way to terminal on owner!
      const delOutcome = await runningDel;
      expect(delOutcome).toEqual({
        value: expect.objectContaining({ status: "error" }),
      });
      await vi.waitFor(() => expect(schedulerRuntime.listInProcessWork()).toEqual([]), { timeout: 10_000 });
      expect(await schedulerRuntime.listAcceptedWork()).toEqual([]);

      // 2. F2 + F4-1b: Abort FIRST (creating earlier fence), THEN delete (must preserve earlier fence without conflict!)
      const abortThenDel = await product.commitCreate({
        operation: { operationId: "create-abort-del" },
        spec: {
          name: "abort-then-delete",
          enabled: true,
          priority: "normal",
          schedule: { kind: "once", at: new Date(Date.now() + 3_600_000).toISOString() },
          action: { kind: "agent-turn", prompt: "HOLD:abort-del" },
          delivery: { kind: "none" },
        },
      });
      if (abortThenDel.taskRevision === undefined) throw new Error("Missing scheduled task revision");
      const runningAbortDel = product
        .run({ taskId: abortThenDel.id, operation: { operationId: "run-abort-del" } })
        .then((v) => ({ value: v }), (e: Error) => ({ error: e.message }));
      await vi.waitFor(
        () => {
          if (schedulerErrors.length > 0) throw schedulerErrors[0]!;
          expect(gates.has("abort-del")).toBe(true);
        },
        { timeout: 10_000 },
      );
      const openBeforeAbort = await schedulerRuntime.listAcceptedWork();
      expect(openBeforeAbort).toHaveLength(1);
      await expect(
        product.abort({
          runId: openBeforeAbort[0]!.id,
          operation: { operationId: "abort-first-req" },
        }),
      ).resolves.toBe(true);
      await expect(
        product.commitDelete({
          taskId: abortThenDel.id,
          operation: {
            operationId: "delete-after-abort-req",
            expectedRevision: abortThenDel.taskRevision,
          },
        }),
      ).resolves.toBeUndefined();
      await runningAbortDel;
      await vi.waitFor(() => expect(schedulerRuntime.listInProcessWork()).toEqual([]), { timeout: 10_000 });

      // 3. F1: Online once due trigger while manual run is in-flight records missed and NEVER backfills
      const dueAt = new Date(Date.now() + 1_200).toISOString();
      const overlapTask = await product.commitCreate({
        operation: { operationId: "create-overlap-once" },
        spec: {
          name: "overlap-once",
          enabled: true,
          priority: "normal",
          schedule: { kind: "once", at: dueAt },
          action: { kind: "agent-turn", prompt: "HOLD:overlap-once" },
          delivery: { kind: "none" },
        },
      });
      const manualOverlap = product.run({
        taskId: overlapTask.id,
        operation: { operationId: "run-overlap-once" },
      });
      await vi.waitFor(
        () => {
          if (schedulerErrors.length > 0) throw schedulerErrors[0]!;
          expect(gates.has("overlap-once")).toBe(true);
        },
        { timeout: 10_000 },
      );
      // Hold across dueAt + 1.5s so scheduler tick fires while online and occupied
      await new Promise((r) => setTimeout(r, Math.max(0, Date.parse(dueAt) - Date.now()) + 1_500));
      const duringOverlap = await product.find(overlapTask.id);
      expect(duringOverlap?.state.lastMissed?.scheduledFor).toBe(dueAt);

      gates.get("overlap-once")!();
      await expect(manualOverlap).resolves.toMatchObject({ status: "ok" });
      await new Promise((r) => setTimeout(r, 1_300));
      const afterOverlap = await product.find(overlapTask.id);
      expect(afterOverlap?.state.runCount).toBe(1);
      expect(
        [...startedMarkers].filter((m) => m.startsWith(`${overlapTask.id}:`)),
      ).toHaveLength(1);

      // 4. F4-1c: Paused admission (HostStop sequence: pauseAccepting + closeAdmission + reconcileExecutionTerminals + pauseAndSettle)
      jobOwnerAssembly.pauseAccepting();
      schedulerRuntime.closeAdmission();
      await jobOwnerAssembly.drain();
      await schedulerRuntime.reconcileExecutionTerminals();
      await schedulerRuntime.pauseAndSettle();
      expect(schedulerRuntime.listInProcessWork()).toEqual([]);
      expect(
        schedulerErrors.filter((e) => e.name !== "AuthorityPreparationRequired"),
      ).toEqual([]);
    } finally {
      await h.close();
    }
    await expectClosedAssignmentStreams(h.home, h.authority.artifacts, 3);
  }, 45_000);

  it.each(["lost", "lost-cancel", "rejected", "rejected-cancel", "current"])(
    "closes a lost receipt by reactivating the scheduler alone (%s)",
    async scenario => {
      const h = await schedulerFixture();
      const { ledger, schedulerErrors, authority } = h;
      type Job = Extract<DispatchEnvelope, { execution: "job" }>;
      const dispatches: Job[] = [];
      const fences: unknown[] = [];
      const legacy = scenario !== "current";
      const rejected = scenario.startsWith("rejected");
      const cancel = scenario.endsWith("-cancel");
      const dispatch = ledger.dispatch.bind(ledger);
      let beforeRestart = true;
      let receiving = false;
      let loseReply = cancel;
      const records = async () => (await authority.authorityLog.readAll())
        .flatMap(envelope => envelope.entries).map(entry => entry.body as Record<string, unknown>);
      const states = async () => (await records())
        .filter(entry => entry.t === "state" && entry.jobRunId === dispatches[0]!.work.jobRunId)
        .map(entry => entry.state);
      try {
        // Freeze the prior signed shape and stop after receipt, before the first owner callback.
        // All three preparation overrides are removed before the scheduler reopens.
        const paused = vi.spyOn(InProcessJobDispatcher.prototype, "startRecoveryLoop").mockImplementation(() => {});
        const sign = protocolSigning.createSignedJobEnvelope;
        const signer = vi.spyOn(protocolSigning, "createSignedJobEnvelope").mockImplementation((input, identity, verifier) =>
          legacy
            ? protocolSigning.validateJobEnvelope({
                ...input, signature: identity.sign("DispatchEnvelope", input.v, input),
              }, verifier)
            : sign(input, identity, verifier),
        );
        const accepts = vi.spyOn(protocolSigning, "hasCurrentRuntime").mockImplementation(() => !receiving || !rejected);
        vi.spyOn(ledger, "dispatch").mockImplementation(async (...args) => {
          if (args[0].execution === "job") dispatches.push(args[0]);
          receiving = true;
          const result = await dispatch(...args);
          receiving = false;
          if (!beforeRestart) return result;
          expect(result.accepted).toBe(!rejected);
          throw new Error("stopped after receipt");
        });
        const task = await h.current.product.commitCreate({
          operation: { operationId: "create-upgrade" },
          spec: {
            name: "upgrade",
            enabled: true,
            priority: "normal",
            schedule: { kind: "once", at: new Date(Date.now() + 3_600_000).toISOString() },
            action: { kind: "agent-turn", prompt: "complete once" },
            delivery: { kind: "none" },
          },
        });
        await expect(h.current.product.run({
          taskId: task.id, operation: { operationId: "run-upgrade" },
        })).rejects.toThrow("stopped after receipt");
        expect(dispatches).toHaveLength(1);
        const old = dispatches[0]!;
        expect(old.runtimeContract).toBe(legacy ? undefined : "agent-engine/v1");
        expect(schedulerErrors.filter(e => e.message !== "stopped after receipt")).toEqual([]);
        schedulerErrors.length = 0;
        beforeRestart = false;
        signer.mockRestore();
        accepts.mockRestore();
        paused.mockRestore();

        const supersede = ledger.supersede.bind(ledger);
        vi.spyOn(ledger, "supersede").mockImplementation(async (...args) => {
          const proof = await supersede(...args);
          fences.push(args[1]);
          if (loseReply || fences.length === 1) throw new Error("lost proof");
          return proof;
        });
        if (rejected && cancel) {
          const accept = JobJournal.prototype.acceptDispatchRejection;
          vi.spyOn(JobJournal.prototype, "acceptDispatchRejection").mockImplementation(async function (this: JobJournal, result) {
            if (loseReply) throw new Error("lost proof");
            return accept.call(this, result);
          });
        }

        await h.restart();
        if (cancel) {
          await vi.waitFor(() => expect(schedulerErrors.some(e => e.message === "lost proof")).toBe(true), { timeout: 10_000 });
          const [work] = await h.current.schedulerRuntime.listAcceptedWork();
          await h.current.product.abort({ runId: work!.id, operation: { operationId: "cancel-before-proof" } });
          expect((await states()).at(-1)).toBe("cancel-requested");
          await h.restart(() => { loseReply = false; });
        }
        await vi.waitFor(async () => expect((await states()).at(-1)).toBe(cancel ? "cancelled" : "committed"),
          { timeout: 15_000, interval: 100 });
        await h.jobOwnerAssembly.drain();
        await vi.waitFor(() => expect(h.jobRelays.submissionFor(dispatches.at(-1)!.assignmentId)).toBeUndefined(),
          { timeout: 10_000 });
        const history = await states();
        expect(history.filter(s => s === "committed")).toHaveLength(cancel ? 0 : 1);
        expect(h.startedMarkers).toHaveLength(cancel ? 0 : 1);
        expect(h.provider.callCount).toBe(cancel ? 0 : 1);
        if (legacy) {
          expect(dispatches.filter(d => d.assignmentId === old.assignmentId)).toHaveLength(1);
          const facts = await records();
          expect(facts.some(e => e.t === "release" && e.reservationId === old.resourceLease.reservationId)).toBe(true);
          expect(facts.some(e => e.t === "capability-revoked" && e.capId === old.capabilities[0]!.capId)).toBe(true);
          if (cancel) expect(dispatches).toHaveLength(1);
          else {
            const next = dispatches.at(-1)!;
            expect(next.work.jobRunId).toBe(old.work.jobRunId);
            expect(next.resourceLease.workload.attempt).toBe(2);
            expect(next.resourceLease.reservationId).not.toBe(old.resourceLease.reservationId);
            expect(next.controlLease.controlLeaseId).not.toBe(old.controlLease.controlLeaseId);
            expect(next.permissionLease.assignmentId).toBe(next.assignmentId);
            expect(next.capabilities[0]!.capId).not.toBe(old.capabilities[0]!.capId);
          }
          if (!rejected) {
            expect(fences.length).toBeGreaterThan(1);
            for (const replay of fences) expect(replay).toEqual(fences[0]);
          }
        } else {
          expect(dispatches.every(d => d.assignmentId === old.assignmentId)).toBe(true);
          expect(fences).toEqual([]);
        }
        expect(schedulerErrors.filter(e => e.message !== "lost proof" && e.name !== "AuthorityPreparationRequired")).toEqual([]);
      } finally {
        await h.close();
        vi.restoreAllMocks();
      }
    },
    60_000,
  );
});
