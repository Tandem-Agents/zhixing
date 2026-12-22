import type {
  AuthorityCapability,
  DispatchEnvelope,
  InteractionSettlementStreamProof,
} from "@zhixing-ai/core/contracts";
import type { ConversationAssignmentLedger } from "@zhixing-ai/executor";
import { StreamReclaimedError } from "@zhixing-ai/executor/assignment-stream-spool";
import { currentDeviceCapacityStep, currentMaintenanceUrgency, emptyDeviceCapacityBudget,
  isHoldingMaintenanceExclusion, runHoldingMaintenanceExclusion, runInMaintenanceContext,
  withDeviceCapacityStep } from "@zhixing-ai/core/resources";
import { describe, expect, it, vi } from "vitest";
import {
  JobAssignmentWorker,
  type JobRunStream,
  type JobRuntimeRunOptions,
  type JobSubmissionOwner,
} from "../job-assignment-worker.js";

const assignmentId = "assignment:recovery";
const streamProof = {
  v: 2,
  assignmentId,
  executorId: "executor:recovery",
  ticketDigest: `sha256:${"1".repeat(64)}`,
  sourceLastSeq: 4,
  sourceChainDigest: `sha256:${"2".repeat(64)}`,
  targetInteractionRecordSeq: 3,
  projectedRecordSeq: 6,
  upToRecordSeq: 3,
  lastStreamSeq: 2,
  streamDigest: `sha256:${"3".repeat(64)}`,
  ledgerChainDigest: `sha256:${"4".repeat(64)}`,
  signature: { keyId: "recovery", alg: "test", sig: "stream-proof" },
} satisfies InteractionSettlementStreamProof;

const envelope = {
  assignmentId,
  execution: "job",
  manifest: { tools: ["read"], mcpServers: ["alpha"], environment: { credentialBindings: [] } },
  work: {
    taskId: "task:recovery",
    jobRunId: "job-run:recovery",
    fence: { anchorEpoch: 1 },
  },
  capabilities: [
    {
      v: 1,
      capId: "cap-job-recovery",
      executorId: "executor:recovery",
      scope: { execution: "job", taskId: "task:recovery" },
      anchorEpoch: 1,
      methods: ["global.read", "global.mutate"],
      resources: [],
      assignmentId,
      issuedAt: new Date().toISOString(),
      expiry: new Date(Date.now() + 60_000).toISOString(),
      signature: { keyId: "key-test", alg: "test", sig: "job-authorization" },
    } satisfies AuthorityCapability<"job">,
  ],
} as unknown as Extract<DispatchEnvelope, { execution: "job" }>;

describe("job assignment audit-only recovery", () => {
  it.each([false, true, "reclaimed"] as const)("retires only after owner acceptance and the matching local record are durable (stream format %s)", async mode => {
    const reclaimed = mode === "reclaimed";
    const versioned = mode !== false;
    const request = versioned ? { settlementVersion: 2, streamProof } : { settlementVersion: 1 };
    const markAccepted = vi.fn(async () => true);
    const ledger = {
      recoverableJobObligations: vi.fn(async () => ({
        entries: [
          {
            envelope,
            execution: false,
            cancellation: true,
            interaction: true,
          },
        ],
      })),
      jobAssignmentForRecovery: vi.fn(async () => envelope),
      recoverInteractions: vi.fn(async () => ({ pending: [] })),
      hasPendingTicketCancellation: vi.fn(async () => true),
      continueTicketCancellation: vi.fn(async () => undefined),
      interactionStreamProjectionEnabled: vi.fn(async () => versioned),
      interactionSettlementRequest: vi.fn(async () => request),
      interactionStreamProjectedUpTo: vi.fn(async () => reclaimed ? 3 : versioned ? 0 : undefined),
      interactionStreamEvents: vi.fn(async () => reclaimed ? [] : [{ recordSeq: 3, payload: { kind: "interaction" } }]),
      markInteractionStreamProjected: vi.fn(async () => undefined),
      markInteractionSettlementOwnerAccepted: markAccepted,
      openExecutionScope: () => ({ close() {} }),
    } as unknown as ConversationAssignmentLedger;
    const completeInteractionSettlement = vi.fn(async () => undefined);
    const owner = {
      completeInteractionSettlement,
    } as unknown as JobSubmissionOwner;
    const markTerminal = vi.fn(async () => undefined);
    const appendInteractionProjection = vi.fn(async () => ({ sourceId: "interaction:3" }));
    const stream = {
      append: vi.fn(async () => ({ seq: 1 })),
      appendInteractionProjection,
      markTerminal,
    } as unknown as JobRunStream;
    class Submission {
      async flushInteractionMirrors() {}
    }
    const createRuntime = vi.fn(async () => {
      throw new Error("recovery must not restart the job runtime");
    });
    const worker = new JobAssignmentWorker({
      ledger,
      get resources(): never { throw new Error("Recovery must not reserve execution resources"); },
      runtime: {
        create: createRuntime,
      },
      submissionFor: () => owner,
      finalizeUsage: vi.fn(async () => ({
        reportDigest: `sha256:${"5".repeat(64)}`,
        upToUsageSeq: 0,
      })),
      InProcessAssignmentSubmission: Submission as never,
      createStream: vi.fn(async () => {
        if (reclaimed) throw new StreamReclaimedError();
        return stream;
      }),
    });

    await worker.recover();
    await worker.drain();

    expect(appendInteractionProjection).toHaveBeenCalledTimes(reclaimed ? 0 : 1);
    expect(ledger.markInteractionStreamProjected).toHaveBeenCalledTimes(versioned && !reclaimed ? 1 : 0);
    expect(completeInteractionSettlement).toHaveBeenCalledWith(
      assignmentId,
      versioned ? streamProof : undefined,
      expect.objectContaining({
        requestId: `submission:${assignmentId}`,
      }),
    );
    expect(markTerminal).toHaveBeenCalledTimes(reclaimed ? 0 : 1);
    expect(markAccepted).toHaveBeenCalledWith(assignmentId, request);
    expect(createRuntime).not.toHaveBeenCalled();
    await worker.close();
  });

  it("delivers new approval requests while all four recovered executions wait on their own broker", async () => {
    const jobs = Array.from({ length: 4 }, (_, index) => {
      const id = "recovery-" + index;
      return { ...envelope, assignmentId: id, work: { ...envelope.work, jobRunId: id },
        capabilities: [{ ...envelope.capabilities[0], assignmentId: id }],
        resourceLease: { expiry: new Date(Date.now() + 60000).toISOString(), budget: { maxCalls: 2, maxTokens: 200 } },
      } as typeof envelope;
    });
    const brokers = new Map<string,import("@zhixing-ai/core/confirmation").IConfirmationBroker>();
    const pending = new Set<string>(), mirrored = new Set<string>(), retired = new Set<string>();
    const errors: Error[] = [];
    let release!: () => void;
    const allStarted = new Promise<void>(resolve => {release = resolve;});
    const ledger = {
      recoverableJobObligations: async () => ({entries:jobs.map(envelope => ({ envelope, execution:true }))}),
      jobAssignmentForRecovery: async (id: string) => jobs.find(job => job.assignmentId === id),
      openExecutionScope: () => ({close() {}}),
      start: async () => ({started:true}),
      requestInteraction: async (id: string) => { pending.add(id); return { accepted:true }; },
      finishInteraction: async (id: string) => { retired.add(id); },
      recoverInteractions: async () => ({pending:[]}),
      interactionStreamProjectedUpTo: async () => 0,
      interactionStreamEvents: async () => [],
      hasPendingTicketCancellation: async () => false,
      hasPendingOwnerCancellation: async () => false,
      closePendingInteractionsForRunEnd: async () => {},
      sealJobBundle: async (assignmentId: string) => ({ assignmentId }),
      acknowledge:async () => undefined,
    } as unknown as ConversationAssignmentLedger;
    class Submission {
      async flushInteractionMirrors(id:string) {
        if (pending.has(id)) mirrored.add(id);
      }
    }
    const worker = new JobAssignmentWorker({
      ledger, resources:{} as never,
      runtime: {
        create: async ({jobRunId, confirmationBroker}) => {
          brokers.set(jobRunId,confirmationBroker);
          if (brokers.size === 4) release();
          return {
            async *run() {
              await allStarted;
              const now = Date.now();
              await confirmationBroker.requestConfirmation({
                id:jobRunId, tool:"read",toolInput:{},workingDirectory:".",
                display:{title:"access",body:[]},options:[],sessionType:"interactive", contextId:"context",
                createdAt:now, expiresAt:now+30000,
              } as never);
              return {status:"completed" as const, summary:"done",contentAssets:[],usage:{inputTokens:1,outputTokens:1}};
            },
            async dispose() {},
          };
        },
      },
      onError: (_id,error) => errors.push(error),
      submissionFor: async () => ({reportStarted:async()=>{},submitBundle:async()=>({committed:true,commitRevision:1})}) as never,
      finalizeUsage: async () => ({reportDigest:"sha256:"+"5".repeat(64),upToUsageSeq:0}),
      InProcessAssignmentSubmission:Submission as never,
      createStream:async()=>({ append:async()=>({seq:1}), final:async()=>({finalSeq:1,streamDigest:"sha256:"+"6".repeat(64)}) }) as never,
    });
    try {
      expect(await worker.recover()).toBe(4);
      await vi.waitFor(() => expect(mirrored.size).toBe(4), { timeout: 2500 });
      expect(pending.size).toBe(4);
      expect(retired.size).toBe(0);
    } finally {
      release();
      for (const [id, broker] of brokers) broker.cancel(id, "session-end");
      await worker.drain();
      await worker.close();
    }
    expect(errors).toEqual([]);
    expect(retired.size).toBe(4);
  }, 8000);

  it("pulls recovery pages only after the fixed-capacity queue drains", async () => {
    const envelopes = Array.from({ length: 40 }, (_, index) => ({
      ...envelope,
      assignmentId: `assignment-recovery-${index.toString().padStart(2, "0")}`,
    }));
    const recoverableJobObligations = vi.fn(
      async (input: { readonly continuation?: string }) =>
        input.continuation
          ? {
              entries: envelopes.slice(32).map((entry) => ({
                envelope: entry,
                execution: false,
                cancellation: false,
                interaction: true,
              })),
            }
          : {
              entries: envelopes.slice(0, 32).map((entry) => ({
                envelope: entry,
                execution: false,
                cancellation: false,
                interaction: true,
              })),
              continuation: envelopes[31]!.assignmentId,
            },
    );
    let active = 0;
    let maximumActive = 0;
    let releaseFirstPage!: () => void;
    const firstPageGate = new Promise<void>((resolve) => {
      releaseFirstPage = resolve;
    });
    class Submission {
      async flushInteractionMirrors() {
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        await firstPageGate;
        active -= 1;
      }
    }
    const ledger = {
      recoverableJobObligations,
      recoverInteractions: vi.fn(async () => ({ pending: [] })),
      hasPendingTicketCancellation: vi.fn(async () => false),
      interactionStreamProjectedUpTo: vi.fn(async () => 0),
      interactionStreamEvents: vi.fn(async () => []),
      markInteractionStreamProjected: vi.fn(async () => undefined),
      openExecutionScope: () => ({ close() {} }),
    } as unknown as ConversationAssignmentLedger;
    const worker = new JobAssignmentWorker({
      ledger,
      get resources(): never { throw new Error("Recovery must not reserve execution resources"); },
      runtime: {
        create: vi.fn(async () => {
          throw new Error("interaction recovery must not restart runtime");
        }),
      },
      submissionFor: vi.fn(async () => ({} as JobSubmissionOwner)),
      finalizeUsage: vi.fn(async () => ({
        reportDigest: `sha256:${"5".repeat(64)}`,
        upToUsageSeq: 0,
      })),
      InProcessAssignmentSubmission: Submission as never,
      createStream: vi.fn(async () => ({
        append: vi.fn(async () => ({ seq: 1 })),
      }) as unknown as JobRunStream),
    });

    await expect(worker.recover()).resolves.toBe(32);
    await vi.waitFor(() => {
      expect(maximumActive).toBe(4);
    });
    expect(recoverableJobObligations).toHaveBeenCalledTimes(1);

    releaseFirstPage();
    await worker.drain();

    expect(maximumActive).toBe(4);
    expect(recoverableJobObligations).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        continuation: envelopes[31]!.assignmentId,
      }),
    );
    expect(recoverableJobObligations).toHaveBeenCalledTimes(2);
    await worker.close();
  });

  it.each([-30_000, 30_000])("keeps accepted execution independent and bounds resource calls when lease expiry differs by %i ms", async (leaseOffset) => {
    const capabilityExpiry = envelope.capabilities[0]!.expiry;
    const resourceLease = { expiry: new Date(Date.parse(capabilityExpiry) + leaseOffset).toISOString(), budget: { maxCalls: 10, maxTokens: 10_000 } };
    const accepted = { ...envelope, resourceLease } as typeof envelope;
    const expectedDeadline = leaseOffset < 0 ? resourceLease.expiry : capabilityExpiry;
    const reserveUsage = vi.fn(async (_lease, _usage, context) => {
      expect(context.deadlineAt).toBe(expectedDeadline);
    });
    const consume = vi.fn(async (_lease, _usage, context) => {
      expect(context.deadlineAt).toBe(expectedDeadline);
    });
    let releaseRuntime!: () => void;
    const runtimeGate = new Promise<void>((resolve) => {
      releaseRuntime = resolve;
    });
    let runtimeSignal: AbortSignal | undefined;
    let issuedCapabilities: unknown;
    // 执行帧的作用域：开始前打开，封包等收尾之后在帧出口关闭恰好一次
    const frameOrder: string[] = [];
    const sealJobBundle = vi.fn(async () => {
      frameOrder.push("seal");
      return { assignmentId };
    });
    const ledger = {
      recoverableJobObligations: vi.fn(async () => ({ entries: [] })),
      start: vi.fn(async () => {
        frameOrder.push("start");
        return { started: true };
      }),
      recoverInteractions: vi.fn(async () => ({ pending: [] })),
      interactionStreamProjectedUpTo: vi.fn(async () => 0),
      interactionStreamEvents: vi.fn(async () => []),
      markInteractionStreamProjected: vi.fn(async () => undefined),
      hasPendingOwnerCancellation: vi.fn(async () => false),
      hasPendingTicketCancellation: vi.fn(async () => false),
      closePendingInteractionsForRunEnd: vi.fn(async () => undefined),
      sealJobBundle,
      openExecutionScope: () => {
        frameOrder.push("open");
        return { close: () => { frameOrder.push("close"); } };
      },
    } as unknown as ConversationAssignmentLedger;
    class Submission {
      async flushInteractionMirrors() {}
    }
    const owner = {
      reportStarted: vi.fn(async () => undefined),
      submitBundle: vi.fn(async () => new Promise(() => undefined)),
    } as unknown as JobSubmissionOwner;
    const worker = new JobAssignmentWorker({
      ledger,
      resources: { reserveUsage, consume } as never,
      runtime: {
        create: vi.fn(async ({ capabilities }) => {
          issuedCapabilities = capabilities;
          return {
          async *run(
            _instruction: unknown,
            options: JobRuntimeRunOptions,
          ) {
            expect(options.resourceReservation!.contextFor("child").deadlineAt).toBe(expectedDeadline);
            const usage = await options.modelCallResourceMeter!.reserve({ callIndex: 1, tokenUpperBound: 10 });
            await options.modelCallResourceMeter!.consume({ ...usage, tokens: 2 });
            runtimeSignal = options.abortSignal;
            await runtimeGate;
            return {
              status: "completed" as const,
              summary: "done",
              contentAssets: [],
              usage: { inputTokens: 0, totalInputTokens: 1, cacheReadTokens: 1, outputTokens: 1 },
            };
          },
          dispose: vi.fn(async () => undefined),
        }; }),
      },
      submissionFor: vi.fn(async () => owner),
      finalizeUsage: vi.fn(async () => ({
        reportDigest: `sha256:${"5".repeat(64)}`,
        upToUsageSeq: 0,
      })),
      InProcessAssignmentSubmission: Submission as never,
      createStream: vi.fn(async () => ({
        append: vi.fn(async () => ({ seq: 1 })),
        final: vi.fn(async () => ({
          finalSeq: 1,
          streamDigest: `sha256:${"6".repeat(64)}`,
        })),
        markTerminal: vi.fn(async () => undefined),
      }) as unknown as JobRunStream),
    });

    worker.accept(accepted);
    await vi.waitFor(() => {
      expect(runtimeSignal).toBeDefined();
    });
    let closed = false;
    const closing = worker.close().then(() => {
      closed = true;
    });
    await Promise.resolve();

    expect(closed).toBe(false);
    expect(runtimeSignal!.aborted).toBe(false);
    expect(issuedCapabilities).toEqual({ tools: ["read"], mcpServers: ["alpha"] });

    releaseRuntime();
    await closing;

    expect(runtimeSignal!.aborted).toBe(false);
    expect(sealJobBundle).toHaveBeenCalledTimes(1);
    expect(sealJobBundle).toHaveBeenCalledWith(assignmentId, expect.objectContaining({
      usage: expect.objectContaining({ inputTokens: 1, outputTokens: 1 }),
    }));
    expect(reserveUsage).toHaveBeenCalledTimes(1);
    expect(consume).toHaveBeenCalledTimes(1);
    expect(frameOrder).toEqual(["open", "start", "seal", "close"]);
    await expect(worker.close()).resolves.toBeUndefined();
  });

  it("cancels a pre-start owner wait at the durable received recovery point", async () => {
    let ownerWaitSignal: AbortSignal | undefined;
    let inherited: unknown;
    const ledger = {
      recoverableJobObligations: vi.fn(async () => ({ entries: [] })),
      start: vi.fn(async () => ({ started: true })),
      openExecutionScope: () => ({ close() {} }),
    } as unknown as ConversationAssignmentLedger;
    const worker = new JobAssignmentWorker({
      ledger,
      get resources(): never { throw new Error("Recovery must not reserve execution resources"); },
      runtime: {
        create: vi.fn(async () => {
          throw new Error("pre-start shutdown must not create a runtime");
        }),
      },
      submissionFor: vi.fn(
        async (_envelope, signal) =>
          new Promise<JobSubmissionOwner>((_resolve, reject) => {
            inherited = { capacity: currentDeviceCapacityStep(), exclusion: isHoldingMaintenanceExclusion(),
              urgency: currentMaintenanceUrgency() };
            ownerWaitSignal = signal;
            signal.addEventListener(
              "abort",
              () => reject(signal.reason),
              { once: true },
            );
          }),
      ),
      finalizeUsage: vi.fn(async () => ({
        reportDigest: `sha256:${"5".repeat(64)}`,
        upToUsageSeq: 0,
      })),
      InProcessAssignmentSubmission: class {} as never,
      createStream: vi.fn(),
    });

    const bound = emptyDeviceCapacityBudget();
    await withDeviceCapacityStep({ granted: bound, release() {},
      tryBegin: () => ({ claim() {}, complete() {} }) }, bound,
    () => runHoldingMaintenanceExclusion(() => runInMaintenanceContext("foreground", async () => worker.accept(envelope))));
    await vi.waitFor(() => {
      expect(ownerWaitSignal).toBeDefined();
    });
    await worker.close();

    expect(ownerWaitSignal!.aborted).toBe(true);
    expect(inherited).toEqual({ capacity: undefined, exclusion: false, urgency: "background" });
    expect(ledger.start).not.toHaveBeenCalled();
  });
});
