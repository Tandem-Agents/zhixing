import { verifyLiveToolIntegrity } from "./tool-invocation-pipeline.js";
import { isHardBudgetExceeded } from "./attempt-budget.js";
import {
  DurabilityRequiredError,
  StaleWriterEpochError,
  emptyNormalizedUsage,
  getNotificationSlotRawId,
  type ArtifactSpillPort,
  type AssistantTurnItem,
  type DurableParkedRunState,
  type DurablePendingTerminalAfterTurn,
  type EngineToolSpec,
  type FactEvent,
  type FrozenStepToolSnapshot,
  type JournalRecord,
  type NestedBatchItemResult,
  type NormalizedTokenUsage,
  type ToolSettlementItem,
  type ToolVisibilityPlan,
} from "./contracts.js";
import type {
  ActiveRunContext,
  ParkedRunWaiter,
  SealTerminalParams,
} from "./durable-control-plane.js";
import {
  type DurableRecoveryOrchestrator,
  resumeDurableCheckpoint,
  type RecoveryFailureMaterialization,
  type ReconstructedRunState,
} from "./recovery-orchestrator.js";
import type { CommandReceiptStore } from "./run-inbox.js";
import type { CausalToolScheduler, StepScheduleOutcome } from "./scheduler.js";
import {
  applyUncertainOverridesToBatchResults,
  summarizeNestedBatchResults,
} from "./tool-invocation-pipeline.js";

export interface UnmaterializedCheckpointRef {
  readonly catalogByName?: ReadonlyMap<string, EngineToolSpec>;
  readonly clearPersistedParkedState: boolean;
  readonly getState: () => RecoveryFailureMaterialization;
}

export interface UnclosedStepAcceptedJobsRef {
  readonly jobs: NonNullable<StepScheduleOutcome["unparkedAcceptedJobs"]>;
  readonly rawSettlements: readonly ToolSettlementItem[];
  readonly assistantTurn?: AssistantTurnItem;
}

export interface CommitTurnAndSettlementsFn {
  (
    ctx: ActiveRunContext,
    assistantTurn: AssistantTurnItem,
    rawSettlements: readonly ToolSettlementItem[],
    prefixEntries?: readonly JournalRecord["entry"][],
    opts?: {
      readonly catalogByName?: ReadonlyMap<string, EngineToolSpec>;
      readonly failClosedWithoutQueue?: boolean;
      readonly pendingTerminalAfterTurn?: DurablePendingTerminalAfterTurn | null;
      readonly onCommittedExtra?: () => void;
    },
  ): Promise<void>;
}

/**
 * Parks a durable run onto `parked_state` and releases the active JS call stack while keeping a
 * lightweight `ParkedRunWaiter` registered for live `RunHandle.waitForTerminal()` / `observe()`.
 */
export async function parkDurableRunAndReleaseStack(input: {
  readonly ctx: ActiveRunContext;
  readonly parkedState: DurableParkedRunState;
  readonly extraEntries?: readonly JournalRecord["entry"][];
  readonly activeRuns: Map<string, ActiveRunContext>;
  readonly parkedWaiters: Map<string, ParkedRunWaiter>;
  readonly autoResumeParked: boolean;
  readonly withRunControlLock: <T>(runId: string, fn: () => Promise<T>) => Promise<T>;
  readonly commitJournal: (
    ctx: ActiveRunContext,
    entries: readonly JournalRecord["entry"][],
  ) => Promise<number>;
  readonly resumeRun: (runId: string, parkedEpoch: number) => Promise<unknown>;
}): Promise<void> {
  const { ctx, parkedState, extraEntries = [] } = input;
  const wakeInfo = await input.withRunControlLock(ctx.runId, async () => {
    const parkFacts: JournalRecord["entry"][] = [];
    for (const app of parkedState.pendingApprovals) {
      parkFacts.push({
        kind: "fact",
        event: {
          channel: "fact",
          runId: ctx.runId,
          seq: ctx.commitChannel.nextSeq(),
          version: 0,
          type: "run_parked",
          reason: "awaiting_approval",
          requestIdOrJobId: app.ticket.requestId,
        },
      });
    }
    for (const job of parkedState.pendingExternalJobs) {
      parkFacts.push({
        kind: "fact",
        event: {
          channel: "fact",
          runId: ctx.runId,
          seq: ctx.commitChannel.nextSeq(),
          version: 0,
          type: "run_parked",
          reason: "awaiting_external_job",
          requestIdOrJobId: job.jobId,
        },
      });
    }

    await input.commitJournal(ctx, [
      ...extraEntries,
      { kind: "parked_state", state: parkedState },
      ...parkFacts,
    ]);

    input.parkedWaiters.set(ctx.runId, {
      writerEpoch: ctx.commitChannel.writerEpoch,
      runId: ctx.runId,
      inputId: ctx.inputId,
      spec: ctx.spec,
      eventHub: ctx.eventHub,
      policyGate: ctx.policyGate,
      budgetLease: ctx.budgetLease,
      ...(ctx.appliedDetachedTransferId !== undefined
        ? { appliedDetachedTransferId: ctx.appliedDetachedTransferId }
        : {}),
      revokedTools: new Set(ctx.revokedTools),
      allToolsRevoked: ctx.allToolsRevoked,
      depth: ctx.depth,
      terminalPromise: ctx.terminalPromise,
      resolveTerminal: ctx.resolveTerminal,
      rejectTerminal: ctx.rejectTerminal,
    });
    if (input.activeRuns.get(ctx.runId) === ctx) {
      input.activeRuns.delete(ctx.runId);
    }

    const shouldWakeNow =
      ctx.cancelAccepted ||
      parkedState.pendingApprovals.some((a) => ctx.bufferedApprovals.has(a.ticket.requestId));
    return { shouldWakeNow };
  });

  if (wakeInfo.shouldWakeNow && input.autoResumeParked) {
    const parkedEpoch = ctx.commitChannel.writerEpoch;
    queueMicrotask(() => {
      void input.resumeRun(ctx.runId, parkedEpoch).catch(() => undefined);
    });
  }
}

/**
 * Materializes an unclosed durable checkpoint (`parkedState` or `inFlightTurn`) into canonical
 * `assistant_turn` + `tool_settlement` records upon an unrecoverable infrastructure error, using
 * ONLY `nestedBatchContinuation` / `isMetaWrapper === true` to identify meta batch wrappers (`[BUG-9.3]`).
 */
export async function materializeUnparkedStateOnFailure(input: {
  readonly ctx: ActiveRunContext;
  readonly mat: RecoveryFailureMaterialization;
  readonly catalogByName: ReadonlyMap<string, EngineToolSpec>;
  readonly clearParkedStateEntry: boolean;
  readonly errMsg: string;
  readonly receipts: CommandReceiptStore;
  readonly commitTurnAndSettlements: CommitTurnAndSettlementsFn;
}): Promise<void> {
  const { ctx, mat, clearParkedStateEntry, errMsg, receipts, commitTurnAndSettlements } = input;
  const {
    parkedState: ps,
    extraEntries,
    consumedCommandIds,
    failingCallKey,
    verifiedTerminatedJobCallKeys,
  } = mat;
  const seenUnconfirmed = new Set(ctx.unconfirmedEffects.map((u) => u.callKey));
  for (const u of ps.unconfirmedEffects) {
    if (!seenUnconfirmed.has(u.callKey)) {
      seenUnconfirmed.add(u.callKey);
      ctx.unconfirmedEffects.push(u);
    }
  }
  const settlementByCallKey = new Map<string, ToolSettlementItem>();
  for (const s of ps.completedSettlements) {
    settlementByCallKey.set(s.callKey, s);
  }
  const priorWriterUpdateByCallKey = new Map<
    string,
    Extract<JournalRecord["entry"], { readonly kind: "writer_state_update" }>
  >();
  const rawPrefixEntries: JournalRecord["entry"][] = [];
  for (const e of extraEntries) {
    if (e.kind === "writer_state_update") {
      priorWriterUpdateByCallKey.set(e.callKey, e);
    }
    rawPrefixEntries.push(e);
  }
  if (clearParkedStateEntry) {
    rawPrefixEntries.push({ kind: "parked_state", state: null });
  }
  for (const job of ps.pendingExternalJobs) {
    const priorWsu = priorWriterUpdateByCallKey.get(job.callKey);
    const verifiedSafe =
      job.finalCommitEpochFenced === true ||
      priorWsu?.writerLiveness === "terminated_verified" ||
      verifiedTerminatedJobCallKeys?.has(job.callKey) === true;
    if (!seenUnconfirmed.has(job.callKey)) {
      seenUnconfirmed.add(job.callKey);
      ctx.unconfirmedEffects.push({
        callKey: job.callKey,
        toolName: job.toolName,
        effectIdempotencyKey: job.effectIdempotencyKey,
        targetResources: job.targetResources,
        reason: `Accepted external job "${job.jobId}" for tool "${job.toolName}" remains active without verified stop evidence when step failed before closing.`,
      });
    }
    rawPrefixEntries.push({
      kind: "writer_state_update",
      callKey: job.callKey,
      jobId: job.jobId,
      effectOutcome: "uncertain",
      writerLiveness: verifiedSafe ? "terminated_verified" : "alive",
      ...(job.finalCommitEpochFenced !== undefined
        ? { finalCommitEpochFenced: job.finalCommitEpochFenced }
        : priorWsu?.finalCommitEpochFenced !== undefined
          ? { finalCommitEpochFenced: priorWsu.finalCommitEpochFenced }
          : {}),
    });
    const jobMsg = verifiedSafe
      ? `Accepted external job "${job.jobId}" writer stopped/fenced before step failure, but job outcome remains unconfirmed without external_job_result.`
      : `Accepted external job "${job.jobId}" remains unconfirmed: ${errMsg}`;
    const cont = job.nestedBatchContinuation;
    if (cont) {
      const nestedSettlement: ToolSettlementItem = {
        kind: "tool_settlement",
        seq: ctx.commitChannel.nextSeq(),
        callKey: job.callKey,
        providerCallId: job.providerCallId,
        toolName: job.toolName,
        status: "uncertain",
        content: [{ type: "text", text: jobMsg }],
        isError: true,
      };
      rawPrefixEntries.push({
        kind: "fact",
        event: {
          channel: "fact",
          runId: ctx.runId,
          seq: ctx.commitChannel.nextSeq(),
          version: 0,
          type: "tool_settled",
          settlement: nestedSettlement,
        },
      });
    }
    const wrapperCallKey = cont?.batchCallKey ?? job.callKey;
    const wrapperProviderCallId = cont?.batchProviderCallId ?? job.providerCallId;
    const wrapperToolName = cont ? cont.batchToolName : job.toolName;
    if (!settlementByCallKey.has(wrapperCallKey)) {
      const batchResults = cont
        ? [
            ...cont.priorResults,
            {
              name: job.toolName,
              status: "uncertain",
              output: jobMsg,
            },
            ...cont.remainingCalls.map((r) => ({
              name: r.name,
              status: "cancelled",
              output: "Cancelled before dispatch due to infrastructure failure.",
              notStartedReason: "cancelled_before_dispatch",
            })),
          ]
        : undefined;
      settlementByCallKey.set(wrapperCallKey, {
        kind: "tool_settlement",
        seq: 0,
        callKey: wrapperCallKey,
        providerCallId: wrapperProviderCallId,
        toolName: wrapperToolName,
        status: "uncertain",
        ...(cont !== undefined ? { isMetaWrapper: true } : {}),
        content: batchResults
          ? summarizeNestedBatchResults(batchResults).content
          : [{ type: "text", text: jobMsg }],
        isError: true,
      });
    }
  }
  for (const app of ps.pendingApprovals) {
    const isCancelledPeer = failingCallKey !== undefined && app.callKey !== failingCallKey;
    const status = isCancelledPeer ? ("cancelled" as const) : ("error" as const);
    const notStartedReason = isCancelledPeer
      ? ("cancelled_before_dispatch" as const)
      : ("dispatch_failed" as const);
    const appMsg = isCancelledPeer
      ? "Cancelled before dispatch due to infrastructure failure."
      : errMsg;
    const cont = app.nestedBatchContinuation;
    const wrapperCallKey = cont?.batchCallKey ?? app.callKey;
    const wrapperProviderCallId = cont?.batchProviderCallId ?? app.providerCallId;
    const wrapperToolName = cont ? cont.batchToolName : app.toolName;
    if (!settlementByCallKey.has(wrapperCallKey)) {
      const batchResults = cont
        ? [
            ...cont.priorResults,
            {
              name: app.toolName,
              status,
              output: appMsg,
              notStartedReason,
            },
            ...cont.remainingCalls.map((r) => ({
              name: r.name,
              status: "cancelled",
              output: "Cancelled before dispatch due to infrastructure failure.",
              notStartedReason: "cancelled_before_dispatch",
            })),
          ]
        : undefined;
      const hasUncertain = batchResults?.some((r) => r.status === "uncertain") ?? false;
      settlementByCallKey.set(wrapperCallKey, {
        kind: "tool_settlement",
        seq: 0,
        callKey: wrapperCallKey,
        providerCallId: wrapperProviderCallId,
        toolName: wrapperToolName,
        status: hasUncertain ? "uncertain" : status,
        ...(cont !== undefined ? { isMetaWrapper: true } : {}),
        content: batchResults
          ? summarizeNestedBatchResults(batchResults).content
          : [{ type: "text", text: appMsg }],
        isError: true,
        ...(!hasUncertain ? { notStartedReason } : {}),
      });
    }
  }
  for (const def of ps.deferredCalls) {
    const isFailingDeferred = failingCallKey !== undefined && def.callKey === failingCallKey;
    const status = isFailingDeferred ? ("error" as const) : ("cancelled" as const);
    const notStartedReason = isFailingDeferred
      ? ("dispatch_failed" as const)
      : ("cancelled_before_dispatch" as const);
    const defMsg = isFailingDeferred
      ? errMsg
      : "Cancelled before dispatch due to infrastructure failure.";
    if (!settlementByCallKey.has(def.callKey)) {
      const rawDefCalls = def.isMetaWrapper
        ? mat.batchPlans?.get(def.callKey) ?? input.catalogByName.get(def.toolName)?.describeBatch?.(def.args)
        : undefined;
      settlementByCallKey.set(def.callKey, {
        kind: "tool_settlement",
        seq: 0,
        callKey: def.callKey,
        providerCallId: def.providerCallId,
        toolName: def.toolName,
        status,
        ...(def.isMetaWrapper === true ? { isMetaWrapper: true } : {}),
        content: rawDefCalls
          ? summarizeNestedBatchResults(
              rawDefCalls.map((c) => ({
                name: typeof c?.name === "string" ? c.name : "unknown",
                status,
                output: defMsg,
                notStartedReason,
              })),
            ).content
          : [{ type: "text", text: defMsg }],
        isError: true,
        notStartedReason,
      });
    }
  }
  let assignedImplicitFailure =
    failingCallKey !== undefined ||
    ps.pendingApprovals.length > 0 ||
    ps.pendingExternalJobs.length > 0;
  for (const block of ps.assistantBlocks) {
    if (block.type !== "tool_call" || settlementByCallKey.has(block.callKey)) {
      continue;
    }
    const isFailingCall =
      (failingCallKey !== undefined && block.callKey === failingCallKey) ||
      (!assignedImplicitFailure && failingCallKey === undefined);
    if (isFailingCall) {
      assignedImplicitFailure = true;
    }
    const status = isFailingCall ? ("error" as const) : ("cancelled" as const);
    const notStartedReason = isFailingCall
      ? ("dispatch_failed" as const)
      : ("cancelled_before_dispatch" as const);
    const blockMsg = isFailingCall
      ? errMsg
      : "Cancelled before dispatch due to infrastructure failure.";
    const rawNested = block.isMetaWrapper
        ? mat.batchPlans?.get(block.callKey) ?? input.catalogByName.get(block.name)?.describeBatch?.(block.args)
        : undefined;
    settlementByCallKey.set(block.callKey, {
      kind: "tool_settlement",
      seq: 0,
      callKey: block.callKey,
      providerCallId: block.providerCallId,
      toolName: block.name,
      status,
      ...(block.isMetaWrapper === true ? { isMetaWrapper: true } : {}),
      content: rawNested
        ? summarizeNestedBatchResults(
            rawNested.map((c, idx) => ({
              name: typeof c?.name === "string" ? c.name : "unknown",
              status: isFailingCall && idx === 0 ? "error" : "cancelled",
              output: isFailingCall && idx === 0
                ? errMsg
                : "Cancelled before dispatch due to infrastructure failure.",
              notStartedReason:
                isFailingCall && idx === 0 ? "dispatch_failed" : "cancelled_before_dispatch",
            })),
          ).content
        : [{ type: "text", text: blockMsg }],
      isError: true,
      notStartedReason,
    });
  }
  const latestWsuIdxByCallKey = new Map<string, number>();
  rawPrefixEntries.forEach((e, idx) => {
    if (e.kind === "writer_state_update") {
      latestWsuIdxByCallKey.set(e.callKey, idx);
    }
  });
  const prefixEntries = rawPrefixEntries.filter(
    (e, idx) => e.kind !== "writer_state_update" || latestWsuIdxByCallKey.get(e.callKey) === idx,
  );
  const orderedSettlements: ToolSettlementItem[] = [];
  for (const block of ps.assistantBlocks) {
    if (block.type === "tool_call") {
      const s = settlementByCallKey.get(block.callKey);
      if (s) {
        orderedSettlements.push(s);
        settlementByCallKey.delete(block.callKey);
      }
    }
  }
  for (const s of settlementByCallKey.values()) {
    orderedSettlements.push(s);
  }
  const materializedTurn: AssistantTurnItem = {
    kind: "assistant_turn",
    seq: ctx.commitChannel.nextSeq(),
    attemptId: ps.attemptId,
    origin: ps.origin,
    blocks: ps.assistantBlocks,
    stopReason: ps.stopReason,
    ...(ps.usage ? { usage: ps.usage } : {}),
    ...(ps.continuationToken ? { continuationToken: ps.continuationToken } : {}),
  };
  await commitTurnAndSettlements(ctx, materializedTurn, orderedSettlements, prefixEntries, {
    catalogByName: input.catalogByName,
    pendingTerminalAfterTurn: {
      reason: "failed_after_turn",
      errorMessage: errMsg,
    },
    onCommittedExtra: () => {
      for (const cid of consumedCommandIds) {
        receipts.markConsumed(ctx.runId, cid);
      }
    },
  });
}

/**
 * Materializes unparked `accepted` external jobs into `uncertain` settlements when a live step
 * fails before its turn commit completes (`[BUG-9.3]`).
 */
export async function materializeUnclosedStepAcceptedJobsOnFailure(input: {
  readonly ctx: ActiveRunContext;
  readonly pendingStep: UnclosedStepAcceptedJobsRef;
  readonly errMsg: string;
  readonly isDurableJournal: boolean;
  readonly commitTurnAndSettlements: CommitTurnAndSettlementsFn;
}): Promise<void> {
  const { ctx, pendingStep, errMsg, isDurableJournal, commitTurnAndSettlements } = input;
  const seenCallKeys = new Set(ctx.unconfirmedEffects.map((u) => u.callKey));
  const prefixEntries: JournalRecord["entry"][] = [];
  const uncertainLeafCallKeys = new Set<string>();
  const batches = new Map<string, {
    results?: readonly NestedBatchItemResult[];
    uncertain: Map<number, string>;
  }>();
  const leafMsgByCallKey = new Map<string, string>();
  for (const jobEntry of pendingStep.jobs) {
    const { record: jobRec, verifiedSafe: vs, provisionalNestedSettlement } = jobEntry;
    const verifiedSafe = vs || jobRec.finalCommitEpochFenced === true;
    const jobMsg = verifiedSafe
      ? `Accepted external job "${jobRec.jobId}" for tool "${jobRec.toolName}" writer stopped/fenced after step failure, but outcome remains unconfirmed without external_job_result: ${errMsg}`
      : `Accepted external job "${jobRec.jobId}" for tool "${jobRec.toolName}" remains unconfirmed after step failure: ${errMsg}`;
    leafMsgByCallKey.set(jobRec.callKey, jobMsg);
    uncertainLeafCallKeys.add(jobRec.callKey);
    if (!seenCallKeys.has(jobRec.callKey)) {
      seenCallKeys.add(jobRec.callKey);
      ctx.unconfirmedEffects.push({
        callKey: jobRec.callKey,
        toolName: jobRec.toolName,
        effectIdempotencyKey: jobRec.effectIdempotencyKey,
        targetResources: jobRec.targetResources,
        reason: jobMsg,
      });
    }
    if (isDurableJournal) {
      prefixEntries.push({
        kind: "writer_state_update",
        callKey: jobRec.callKey,
        jobId: jobRec.jobId,
        effectOutcome: "uncertain",
        writerLiveness: verifiedSafe ? "terminated_verified" : "alive",
        ...(jobRec.finalCommitEpochFenced !== undefined
          ? { finalCommitEpochFenced: jobRec.finalCommitEpochFenced }
          : {}),
      });
    }
    if (jobEntry.parentBatchCallKey !== undefined && jobEntry.batchItemIndex !== undefined) {
      const parentCallKey = jobEntry.parentBatchCallKey;
      let batch = batches.get(parentCallKey);
      if (!batch) {
        batch = { results: jobEntry.parentBatchResults, uncertain: new Map() };
        batches.set(parentCallKey, batch);
      }
      batch.uncertain.set(jobEntry.batchItemIndex, jobMsg);
      const nestedSettlement: ToolSettlementItem = {
        ...(provisionalNestedSettlement ?? {
          kind: "tool_settlement",
          seq: 0,
          callKey: jobRec.callKey,
          providerCallId: jobRec.providerCallId,
          toolName: jobRec.toolName,
        }),
        seq: ctx.commitChannel.nextSeq(),
        status: "uncertain",
        content: [{ type: "text", text: jobMsg }],
        isError: true,
      };
      prefixEntries.push({
        kind: "fact",
        event: {
          channel: "fact",
          runId: ctx.runId,
          seq: ctx.commitChannel.nextSeq(),
          version: 0,
          type: "tool_settled",
          settlement: nestedSettlement,
        },
      });
    }
  }
  if (pendingStep.assistantTurn) {
    const upgradedSettlements: ToolSettlementItem[] = pendingStep.rawSettlements.map(
      (s): ToolSettlementItem => {
        if (uncertainLeafCallKeys.has(s.callKey)) {
          return {
            ...s,
            status: "uncertain" as const,
            content: [{ type: "text" as const, text: leafMsgByCallKey.get(s.callKey)! }],
            isError: true,
          };
        }
        const batch = batches.get(s.callKey);
        if (batch && s.isMetaWrapper === true) {
          return {
            ...s,
            status: "uncertain" as const,
            content: batch.results
              ? summarizeNestedBatchResults(
                  applyUncertainOverridesToBatchResults(batch.results, batch.uncertain),
                ).content
              : s.content,
            isError: true,
          };
        }
        return s;
      },
    );
    await commitTurnAndSettlements(
      ctx,
      pendingStep.assistantTurn,
      upgradedSettlements,
      prefixEntries,
      {
        pendingTerminalAfterTurn: {
          reason: "failed_after_turn",
          errorMessage: errMsg,
        },
      },
    );
  } else if (prefixEntries.length > 0) {
    await ctx.commitChannel.commitKnownOutcome(prefixEntries);
  }
}

/**
 * Reconciles and advances a crashed or parked durable checkpoint (`inFlightTurn` / `parkedState`),
 * keeping `unconfirmedEffects` step progression 100% consistent across live execution and all
 * recovery cutpoints (`[BUG-9.4]`).
 */
export async function driveResumedCheckpoint(input: {
  readonly ctx: ActiveRunContext;
  readonly resumedFrom: ReconstructedRunState;
  readonly maxSteps: number;
  readonly isDurableJournal: boolean;
  readonly spillPort?: ArtifactSpillPort;
  readonly recoveryOrchestrator: DurableRecoveryOrchestrator;
  readonly receipts: CommandReceiptStore;
  readonly isRunAborted: (ctx: ActiveRunContext) => boolean;
  readonly buildStepCatalogAndVisibility: (
    ctx: ActiveRunContext,
    step: number,
    previousCatalogRev?: string,
  ) => {
    readonly visibilityPlan: ToolVisibilityPlan;
    readonly catalogByName: Map<string, EngineToolSpec>;
    readonly metaToolNames: Set<string>;
    readonly metaBatchWrapperNames: Set<string>;
  };
  readonly collectStepCatalogSnapshots: (
    catalogByName: ReadonlyMap<string, EngineToolSpec>,
    metaToolNames: ReadonlySet<string>,
    metaBatchWrapperNames: ReadonlySet<string>,
  ) => Readonly<Record<string, FrozenStepToolSnapshot>>;
  readonly createAttemptScheduler: (
    ctx: ActiveRunContext,
    attemptId: string,
    catalogByName: ReadonlyMap<string, EngineToolSpec>,
    metaToolNames: ReadonlySet<string>,
    metaBatchWrapperNames: ReadonlySet<string>,
  ) => CausalToolScheduler;
  readonly ingestDiscoveredToolsFromSettlement: (
    settlement: ToolSettlementItem,
    discovered: Set<string>,
  ) => void;
  readonly commitJournal: (
    ctx: ActiveRunContext,
    entries: readonly JournalRecord["entry"][],
  ) => Promise<number>;
  readonly commitTurnAndSettlements: CommitTurnAndSettlementsFn;
  readonly setUnmaterializedCheckpoint: (ref: UnmaterializedCheckpointRef | undefined) => void;
  readonly setLastAssistantText: (text: string) => void;
  readonly getLastAssistantText: () => string;
  readonly parkRun: (
    parkedState: DurableParkedRunState,
    extraEntries?: readonly JournalRecord["entry"][],
  ) => Promise<void>;
  readonly sealIrrevocableTerminal: (params: SealTerminalParams) => Promise<void>;
  readonly sealForAbortOrDeadline: () => Promise<void>;
  readonly trySealNaturalCompletedUnlessPendingInbox: () => Promise<boolean>;
}): Promise<"parked" | "sealed" | "continue_loop"> {
  const { ctx, resumedFrom } = input;
  let effectiveResumed = resumedFrom;
  const resumeStepForCatalog = Math.max(
    1,
    effectiveResumed.parkedState?.step ??
      effectiveResumed.inFlightTurn?.step ??
      effectiveResumed.currentStep,
  );
  const {
    catalogByName,
    metaToolNames: resumeMetaToolNames,
    metaBatchWrapperNames: resumeMetaBatchNames,
  } = input.buildStepCatalogAndVisibility(ctx, resumeStepForCatalog, undefined);

  if (!effectiveResumed.parkedState && effectiveResumed.inFlightTurn && input.isDurableJournal) {
    let ift = effectiveResumed.inFlightTurn;
    const matchingBudgetIntent = effectiveResumed.budgetIntents.find(
      (b) => b.attemptId === ift.attemptId,
    );
    const intentAlreadySettled =
      matchingBudgetIntent !== undefined &&
      (matchingBudgetIntent.status === "settled" ||
        matchingBudgetIntent.conservativeSettled === true ||
        ift.budgetSettled === true);
    if (!ctx.budgetAuthorityMissing && !intentAlreadySettled) {
      const authUsage = ift.usage?.authoritative === true;
      try {
        await ctx.budgetLease.settle({
          runId: ctx.runId,
          attemptId: ift.attemptId,
          usage: ift.usage,
          pricing: ctx.spec.pricing,
          terminalUsageMissing: !authUsage,
        });
      } catch (resumeSettleErr) {
        if (resumeSettleErr instanceof StaleWriterEpochError) {
          throw resumeSettleErr;
        }
        const settleErrMsg =
          resumeSettleErr instanceof Error ? resumeSettleErr.message : String(resumeSettleErr);
        if (ift.lastAssistantText.length > 0) {
          input.setLastAssistantText(ift.lastAssistantText);
        }
        const knownResumeUsage: NormalizedTokenUsage = ift.usage
          ? ift.usage
          : { ...emptyNormalizedUsage(), authoritative: false };
        const failedResumeSettlements: ToolSettlementItem[] = [];
        for (const blk of ift.assistantBlocks) {
          if (blk.type !== "tool_call") continue;
          const priorSettled =
            effectiveResumed.settledFactsByCallKey.get(blk.callKey) ??
            effectiveResumed.allIntentsByCallKey.get(blk.callKey)?.settledSnapshot;
          if (priorSettled) {
            failedResumeSettlements.push(priorSettled);
          } else {
            failedResumeSettlements.push({
              kind: "tool_settlement",
              seq: 0,
              callKey: blk.callKey,
              providerCallId: blk.providerCallId,
              toolName: blk.name,
              ...(blk.isMetaWrapper === true ? { isMetaWrapper: true } : {}),
              status: "cancelled",
              content: [
                {
                  type: "text",
                  text: "Tool call was not executed because budget settlement failed.",
                },
              ],
              isError: true,
              notStartedReason: "dispatch_failed",
            });
          }
        }
        const failedResumeTurn: AssistantTurnItem = {
          kind: "assistant_turn",
          seq: ctx.commitChannel.nextSeq(),
          attemptId: ift.attemptId,
          origin: ift.origin,
          blocks: ift.assistantBlocks,
          stopReason: ift.stopReason,
          usage: knownResumeUsage,
          ...(ift.continuationToken ? { continuationToken: ift.continuationToken } : {}),
        };
        const resumeConservativeExtras: JournalRecord["entry"][] = [
          {
            kind: "budget_intent",
            attemptId: ift.attemptId,
            estimatedInputTokens: Math.max(0, matchingBudgetIntent?.reservedTokens ?? 0),
            effectiveMaxOutputTokens: 0,
            reservedTokens: matchingBudgetIntent?.reservedTokens ?? 0,
            ...(matchingBudgetIntent?.reservedCostMicros !== undefined
              ? { reservedCostMicros: matchingBudgetIntent.reservedCostMicros }
              : {}),
            ...(ift.usage
              ? {
                  actualTokens: ift.usage.totalInputTokens + ift.usage.outputTokens,
                  ...(ift.usage.costMicros !== undefined
                    ? { actualCostMicros: ift.usage.costMicros }
                    : {}),
                }
              : {}),
            writerEpoch: ctx.commitChannel.writerEpoch,
            status: "reserved",
          },
        ];
        input.setUnmaterializedCheckpoint(undefined);
        try {
          await input.commitTurnAndSettlements(
            ctx,
            failedResumeTurn,
            failedResumeSettlements,
            resumeConservativeExtras,
            {
              catalogByName,
              pendingTerminalAfterTurn: {
                reason: "failed_after_turn",
                errorMessage: settleErrMsg,
              },
            },
          );
        } catch (persistErr) {
          if (persistErr instanceof StaleWriterEpochError) {
            throw persistErr;
          }
        }
        throw resumeSettleErr;
      }
      const postSnap = ctx.budgetLease.snapshot();
      const exceededNow = isHardBudgetExceeded(postSnap);
      ift = {
        ...ift,
        budgetSettled: true,
        ...(exceededNow ? { hardBudgetExceededAfterSettle: true, mutationsUnlocked: false } : {}),
      };
      await input.commitJournal(ctx, [
        { kind: "in_flight_turn", state: ift },
        {
          kind: "fact",
          event: {
            channel: "fact",
            runId: ctx.runId,
            seq: ctx.commitChannel.nextSeq(),
            version: 0,
            type: "budget_updated",
            snapshot: postSnap,
          } satisfies FactEvent,
        },
        {
          kind: "budget_intent",
          attemptId: ift.attemptId,
          estimatedInputTokens: Math.max(0, matchingBudgetIntent?.reservedTokens ?? 0),
          effectiveMaxOutputTokens: 0,
          reservedTokens: matchingBudgetIntent?.reservedTokens ?? 0,
          ...(matchingBudgetIntent?.reservedCostMicros !== undefined
            ? { reservedCostMicros: matchingBudgetIntent.reservedCostMicros }
            : {}),
          ...(authUsage && ift.usage
            ? {
                actualTokens: ift.usage.totalInputTokens + ift.usage.outputTokens,
                ...(ift.usage.costMicros !== undefined
                  ? { actualCostMicros: ift.usage.costMicros }
                  : {}),
              }
            : {}),
          writerEpoch: ctx.commitChannel.writerEpoch,
          ...(authUsage ? {} : { conservativeSettled: true }),
          status: authUsage ? "settled" : "reserved",
        },
      ]);
    } else if (
      !ctx.budgetAuthorityMissing &&
      (ift.hardBudgetExceededAfterSettle === true || isHardBudgetExceeded(ctx.budgetLease.snapshot()))
    ) {
      if (!ift.hardBudgetExceededAfterSettle || ift.mutationsUnlocked) {
        ift = { ...ift, hardBudgetExceededAfterSettle: true, mutationsUnlocked: false };
        await input.commitJournal(ctx, [{ kind: "in_flight_turn", state: ift }]);
      }
    }

    if (!ift.mutationsUnlocked) {
      const turnComplete =
        ift.stopReason === "tool_use" ||
        ift.stopReason === "end_turn" ||
        ift.stopReason === "stop_sequence";
      const allowMutationsNow =
        turnComplete &&
        !ift.hardBudgetExceededAfterSettle &&
        !ift.isConvergenceStep &&
        !input.isRunAborted(ctx);
      const hasExistingToolCalls = ift.assistantBlocks.some((b) => b.type === "tool_call");
      const currentTurnText = ift.turnText ?? "";
      if (
        !hasExistingToolCalls &&
        allowMutationsNow &&
        currentTurnText.length > 0 &&
        ctx.spec.contextTransform?.afterTextOnlyTurn
      ) {
        const {
          catalogByName: stepCat,
          metaToolNames: stepMeta,
          metaBatchWrapperNames: stepMetaBatch,
        } = input.buildStepCatalogAndVisibility(ctx, Math.max(1, ift.step), undefined);
        const repaired = await ctx.spec.contextTransform.afterTextOnlyTurn({
          step: ift.step,
          text: currentTurnText,
          target: ctx.spec.target,
          allowedToolNames: new Set(stepCat.keys()),
        });
        if (repaired && repaired.length > 0) {
          const tempSched = input.createAttemptScheduler(
            ctx,
            ift.attemptId,
            stepCat,
            stepMeta,
            stepMetaBatch,
          );
          for (let rIdx = 0; rIdx < repaired.length; rIdx++) {
            const prop = repaired[rIdx]!;
            const repairId = `repaired_${ift.step}_${rIdx}`;
            tempSched.onToolCallStart(rIdx, repairId, prop.name, { repairedFromText: true });
            tempSched.onToolCallDelta(rIdx, repairId, JSON.stringify(prop.args));
            await tempSched.onToolCallEnd(rIdx, repairId);
          }
          const repSnap = tempSched.peekClosedTurnCallsSnapshot();
          const repFrozen = input.collectStepCatalogSnapshots(stepCat, stepMeta, stepMetaBatch);
          ift = {
            ...ift,
            assistantBlocks: [...ift.assistantBlocks, ...repSnap.toolCalls],
            mutationsUnlocked: !input.isRunAborted(ctx),
            stepToolSnapshots: { ...repFrozen, ...ift.stepToolSnapshots },
            ...(Object.keys(repSnap.invalidCallErrors).length > 0
              ? {
                  invalidCallErrors: {
                    ...(ift.invalidCallErrors ?? {}),
                    ...repSnap.invalidCallErrors,
                  },
                }
              : {}),
          };
          await input.commitJournal(ctx, [{ kind: "in_flight_turn", state: ift }]);
        }
      } else if (allowMutationsNow && hasExistingToolCalls) {
        ift = { ...ift, mutationsUnlocked: true };
        await input.commitJournal(ctx, [{ kind: "in_flight_turn", state: ift }]);
      }
    }
    effectiveResumed = { ...effectiveResumed, inFlightTurn: ift };
  }

  let nestedScheduler: CausalToolScheduler | undefined;
  const ckRes = await resumeDurableCheckpoint({
    executionSlots:ctx.slotLimiter,
    bindOrdinaryParent: (identity, observer) => {
      if (!nestedScheduler) {
        const frozen = effectiveResumed.parkedState?.stepToolSnapshots ?? effectiveResumed.inFlightTurn?.stepToolSnapshots;
        const children = new Map([...catalogByName].filter(([toolName,spec]) => verifyLiveToolIntegrity({
          toolName,spec,frozenSnapshot:frozen?.[toolName],activeStepToolSnapshots:frozen,
          expectedVersion:effectiveResumed.persistedSpec?.toolVersions?.[toolName],isNested:true,expectMetaWrapper:false,
          metaToolNames:resumeMetaToolNames,metaBatchWrapperNames:resumeMetaBatchNames,
        }).ok));
        nestedScheduler=input.createAttemptScheduler(ctx, effectiveResumed.parkedState?.attemptId ??
          effectiveResumed.inFlightTurn?.attemptId ?? identity.callKey,children,resumeMetaToolNames,resumeMetaBatchNames);
      }
      return nestedScheduler.bindNestedCalls({identity,sourceIndex:identity.sourceIndex,nextNestedItemIndex:0,isMetaBatchWrapper:false},observer);
    },
    orchestrator: input.recoveryOrchestrator,
    runId: ctx.runId,
    reconstructed: effectiveResumed,
    writerEpoch: ctx.commitChannel.writerEpoch,
    catalogByName,
    metaToolNames: resumeMetaToolNames,
    metaBatchWrapperNames: resumeMetaBatchNames,
    policyGate: ctx.policyGate,
    lockCoordinator: ctx.lockCoordinator,
    writerLivenessGuard: ctx.writerLiveness,
    isCancelAccepted: () => ctx.cancelAccepted,
    isDeadlineExceeded: () => ctx.deadlineExceeded,
    isGovernanceAuthorityMissing: () => Boolean(ctx.budgetAuthorityMissing),
    isHardBudgetExceeded: () =>
      !ctx.budgetAuthorityMissing && isHardBudgetExceeded(ctx.budgetLease.snapshot()),
    isToolRevoked: (toolName) => ctx.allToolsRevoked || ctx.revokedTools.has(toolName),
    nextSeq: () => ctx.commitChannel.nextSeq(),
    abortSignal: ctx.abortController.signal,
    spillPort: input.spillPort,
    onToolProgress: (callKey, delta) => {
      ctx.eventHub.publishProgress({
        channel: "progress",
        runId: ctx.runId,
        type: "tool_progress",
        callKey,
        delta,
      });
    },
    ...(input.isDurableJournal ? {
      persistBatchPlan: async (callKey: string, batchPlan: import("./contracts.js").NestedBatchPlan, incrementalBatchPlan?: true) => {
        await input.commitJournal(ctx, [{kind: "writer_state_update", callKey, batchPlan,...(incrementalBatchPlan ? {incrementalBatchPlan} : {})}]);
      },
    } : {}),
    commitDispatchIntent: async (intentEntry, fact, extraEntries = []) => {
      await input.commitJournal(ctx, [...extraEntries, intentEntry, { kind: "fact", event: fact }]);
      for (const extra of extraEntries) {
        if (extra.kind === "notification_consumed" && extra.commandId) {
          input.receipts.markConsumed(ctx.runId, extra.commandId);
        }
      }
    },
    commitRecoveryAttempt: async ({ callKey, dispatchPermit, nextRecoveryAttemptCount, intent, previousWriterStopped }) => {
      await input.commitJournal(ctx, [
        {
          kind: "dispatch_intent",
          callKey,
          providerCallId: intent.providerCallId,
          sourceIndex: intent.sourceIndex,
          toolName: intent.toolName,
          ...(intent.toolVersion ? { toolVersion: intent.toolVersion } : {}),
          effectClass: intent.effectClass,
          effectIdempotencyKey: intent.effectIdempotencyKey,
          argsDigest: intent.argsDigest,
          args: intent.args,
          ...(intent.expectedResourceVersion !== undefined
            ? { expectedResourceVersion: intent.expectedResourceVersion }
            : {}),
          dispatchPermit,
          ...(intent.terminateAfterCall ? { terminateAfterCall: true } : {}),
          targetResources: intent.targetResources,
          conflictDomain: intent.conflictDomain,
          effectOutcome: "pending",
          writerLiveness: "alive",
          recoveryAttemptCount: nextRecoveryAttemptCount,
          ...(previousWriterStopped ? { previousWriterStopped } : {}),
        },
      ]);
    },
    ...(input.isDurableJournal
      ? {
          commitPostCallOutcome: async (entries: readonly JournalRecord["entry"][]) => {
            try {
              await ctx.commitChannel.commitKnownOutcome(entries);
            } catch {
              // Retained in `commitChannel` pending outcomes; flushed before next commit or terminal seal.
            }
          },
        }
      : {}),
    onFailureStateSnapshot: (getter) => {
      input.setUnmaterializedCheckpoint({
        catalogByName,
        clearPersistedParkedState: Boolean(resumedFrom.parkedState),
        getState: getter,
      });
    },
  });

  if (ckRes.kind === "still_parked") {
    const seenUncStill = new Set(ctx.unconfirmedEffects.map((u) => u.callKey));
    for (const u of ckRes.unconfirmedEffects) {
      if (!seenUncStill.has(u.callKey)) {
        seenUncStill.add(u.callKey);
        ctx.unconfirmedEffects.push(u);
      }
    }
    const extraEntries: JournalRecord["entry"][] = [
      ...ckRes.consumedNotifications.map((c) => ({
        kind: "notification_consumed" as const,
        requestId: getNotificationSlotRawId(c.slot),
        slot: c.slot,
        ...(c.commandId ? { commandId: c.commandId } : {}),
      })),
      ...ckRes.writerUpdates,
      ...ckRes.extraFactEvents.map((event) => ({ kind: "fact" as const, event })),
    ];
    const consumedCommandIds = [
      ...new Set(
        ckRes.consumedNotifications
          .map((c) => c.commandId)
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    input.setUnmaterializedCheckpoint({
      catalogByName,
      clearPersistedParkedState: true,
      getState: () => ({
        parkedState: ckRes.parkedState,
        extraEntries,
        consumedCommandIds,
      }),
    });
    await input.parkRun(ckRes.parkedState, extraEntries);
    input.setUnmaterializedCheckpoint(undefined);
    for (const cid of consumedCommandIds) {
      input.receipts.markConsumed(ctx.runId, cid);
    }
    return "parked";
  }

  if (ckRes.kind === "turn_settled") {
    for (const s of ckRes.settlements) {
      input.ingestDiscoveredToolsFromSettlement(s, ctx.discoveredTools);
    }
    if (ckRes.assistantTurn) {
      for (const blk of ckRes.assistantTurn.blocks) {
        if (blk.type === "text" && blk.text.length > 0) {
          input.setLastAssistantText(blk.text);
        }
      }
    }
    const seenUncSettled = new Set(ctx.unconfirmedEffects.map((u) => u.callKey));
    for (const u of ckRes.unconfirmedEffects) {
      if (!seenUncSettled.has(u.callKey)) {
        seenUncSettled.add(u.callKey);
        ctx.unconfirmedEffects.push(u);
      }
    }
    const preEntries: JournalRecord["entry"][] = [
      ...ckRes.consumedNotifications.map((c) => ({
        kind: "notification_consumed" as const,
        requestId: getNotificationSlotRawId(c.slot),
        slot: c.slot,
        ...(c.commandId ? { commandId: c.commandId } : {}),
      })),
      ...ckRes.writerUpdates,
      ...ckRes.extraFactEvents.map((event) => ({ kind: "fact" as const, event })),
      ...(resumedFrom.parkedState ? [{ kind: "parked_state" as const, state: null }] : []),
    ];
    const consumedCommandIds = [
      ...new Set(
        ckRes.consumedNotifications
          .map((c) => c.commandId)
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    const pendingTermForResumed: DurablePendingTerminalAfterTurn | undefined =
      ckRes.durabilityRequired
        ? { reason: "durability_required", durabilityRequired: ckRes.durabilityRequired }
        : ckRes.terminateAfterCallTriggered
          ? {
              reason: "terminate_after_call",
              ...(ckRes.terminateCallFailed ? { terminateCallFailed: true } : {}),
            }
          : ckRes.hardBudgetExceededAfterSettle
            ? { reason: "hard_budget_exceeded" }
            : ckRes.isConvergenceStep
              ? { reason: "convergence_step" }
              : !ckRes.hadToolCalls
                ? { reason: "natural_end_turn" }
                : undefined;
    input.setUnmaterializedCheckpoint(undefined);
    if (ckRes.assistantTurn) {
      await input.commitTurnAndSettlements(ctx, ckRes.assistantTurn, ckRes.settlements, preEntries, {
        catalogByName,
        ...(pendingTermForResumed ? { pendingTerminalAfterTurn: pendingTermForResumed } : {}),
        onCommittedExtra: () => {
          for (const cid of consumedCommandIds) {
            input.receipts.markConsumed(ctx.runId, cid);
          }
        },
      });
    } else if (preEntries.length > 0) {
      await ctx.commitChannel.commitKnownOutcome(preEntries, {
        onCommitted: () => {
          for (const cid of consumedCommandIds) {
            input.receipts.markConsumed(ctx.runId, cid);
          }
        },
      });
    } else {
      for (const cid of consumedCommandIds) {
        input.receipts.markConsumed(ctx.runId, cid);
      }
    }

    const finalOutputText = input.getLastAssistantText();
    if (ckRes.failedAfterTurnError !== undefined) {
      await input.sealIrrevocableTerminal({
        nominalStatus: "failed",
        finalOutputText,
        error: {
          code: "model_error",
          message: ckRes.failedAfterTurnError,
        },
      });
      return "sealed";
    }
    if (ckRes.durabilityRequired) {
      await input.sealIrrevocableTerminal({
        nominalStatus: "failed",
        finalOutputText,
        durabilityRequired: ckRes.durabilityRequired,
        error: {
          code: "durability_required",
          message: new DurabilityRequiredError(
            ckRes.durabilityRequired.reason,
            ckRes.durabilityRequired.callKey,
          ).message,
        },
      });
      return "sealed";
    }
    if (ckRes.terminateAfterCallTriggered) {
      await input.sealIrrevocableTerminal({
        nominalStatus: ckRes.terminateCallFailed ? "failed" : "completed",
        finalOutputText,
        ...(ckRes.terminateCallFailed
          ? {
              error: {
                code: "model_error",
                message: "Call bound with terminateAfterCall failed.",
              },
            }
          : {}),
      });
      return "sealed";
    }
    if (input.isRunAborted(ctx)) {
      await input.sealForAbortOrDeadline();
      return "sealed";
    }
    if (ckRes.hardBudgetExceededAfterSettle) {
      await input.sealIrrevocableTerminal({
        nominalStatus: "limit_exceeded",
        finalOutputText,
        error: {
          code: "budget_exceeded",
          message: "Authoritative usage exceeded hard budget cap.",
        },
      });
      return "sealed";
    }
    if (ckRes.isConvergenceStep) {
      await input.sealIrrevocableTerminal({
        nominalStatus: "limit_exceeded",
        finalOutputText,
        error: {
          code: "step_limit_exceeded",
          message: `Reached maxSteps (${input.maxSteps}) convergence boundary.`,
        },
      });
      return "sealed";
    }
    if (!ckRes.hadToolCalls) {
      const sealedNatural = await input.trySealNaturalCompletedUnlessPendingInbox();
      if (sealedNatural) {
        return "sealed";
      }
    }
  }

  if (ctx.budgetAuthorityMissing) {
    await input.sealIrrevocableTerminal({
      nominalStatus: "limit_exceeded",
      finalOutputText: input.getLastAssistantText(),
      error: {
        code: "budget_exceeded",
        message: "External budget authority is required on cold resume; refusing new model spend.",
      },
    });
    return "sealed";
  }

  return "continue_loop";
}
