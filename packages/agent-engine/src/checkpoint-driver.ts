import { waitingChildren } from "./journal-state-reducer.js";
import { isHardBudgetExceeded, paymentSnapshot } from "./retry-and-budget.js";
import { settleRecordedAttempt } from "./attempt-budget.js";
import {
  getNotificationSlotRawId, StaleWriterEpochError,
  type ArtifactSpillPort,
  type DurableInFlightTurnState,
  type DurableParkedRunState,
  type DurablePendingTerminalAfterTurn,
  type EngineToolSpec,
  type ForegroundPort,
  type JournalRecord,
  type ToolSettlementItem,
  type ToolVisibilityPlan,
} from "./contracts.js";
import type {
  ActiveRunContext,
  ParkedRunWaiter,
} from "./durable-control-plane.js";
import {
  type DurableRecoveryOrchestrator,
  resumeDurableCheckpoint,
  type RecoveryFailureMaterialization,
  type ReconstructedRunState,
} from "./recovery-orchestrator.js";
import type { CommandReceiptStore } from "./run-inbox.js";
import { stepPolicy, verifiedPricing } from "./run-spec.js";
import { finishCalls, recordToolOutcome, unlockTurn, type TurnProgress } from "./turn.js";
import type { CausalToolScheduler } from "./scheduler.js";

export interface UnmaterializedCheckpointRef {
  readonly catalogByName?: ReadonlyMap<string, EngineToolSpec>;
  readonly clearPersistedParkedState: boolean;
  readonly getState: () => RecoveryFailureMaterialization;
}

/**
 * Parks a durable run onto `parked_state` and releases the active JS call stack while keeping a
 * lightweight `ParkedRunWaiter` registered for live `RunHandle.waitForTerminal()` / `observe()`.
 */
export async function parkDurableRunAndReleaseStack(input: {
  readonly ctx: ActiveRunContext;
  readonly stepTools?: ReadonlyMap<string, EngineToolSpec>;
  readonly parkedState: DurableParkedRunState;
  readonly extraEntries?: readonly JournalRecord["entry"][];
  readonly activeRuns: Map<string, ActiveRunContext>;
  readonly parkedWaiters: Map<string, ParkedRunWaiter>;
  readonly withRunControlLock: <T>(runId: string, fn: () => Promise<T>) => Promise<T>;
  readonly commitJournal: (
    ctx: ActiveRunContext,
    entries: readonly JournalRecord["entry"][],
  ) => Promise<number>;
  readonly scheduleWake: (runId: string, writerEpoch: number) => void;
}): Promise<void> {
  const { ctx, parkedState, extraEntries = [] } = input;
  await input.withRunControlLock(ctx.runId, async () => {
    const parkFacts: JournalRecord["entry"][] = [];
    for (const app of parkedState.pendingApprovals) {
      if (ctx.consumedApprovalIds.has(app.ticket.requestId) || extraEntries.some(entry =>
        entry.kind === "notification_consumed" && entry.approval?.callKey === app.callKey)) continue;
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
          reason: job.foregroundChildId !== undefined ? "awaiting_subrun" : "awaiting_external_job",
          requestIdOrJobId: job.foregroundChildId ?? job.jobId,
        },
      });
    }

    const committedVersion = await input.commitJournal(ctx, [
      ...extraEntries,
      { kind: "parked_state", state: parkedState, confirmOutcome: true },
      ...parkFacts,
    ]);

    const jobTools = new Map<string, EngineToolSpec>();
    for (const { toolName, foregroundChildId } of parkedState.pendingExternalJobs) {
      if (foregroundChildId !== undefined) continue;
      const tool = ctx.checkpointBindings?.get(toolName) ?? input.stepTools?.get(toolName);
      if (tool?.reconcile) jobTools.set(toolName, tool);
    }
    input.parkedWaiters.set(ctx.runId, {
      parkedStateVersion: committedVersion - parkFacts.length,
      waitingFor: waitingChildren(parkedState),
      writerEpoch: ctx.commitChannel.writerEpoch,
      runId: ctx.runId,
      inputId: ctx.inputId,
      spec: ctx.spec,
      ...(jobTools.size ? { jobTools } : {}),
      autoGrantStrategyMetaTools: ctx.autoGrantStrategyMetaTools,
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

  });
  input.scheduleWake(ctx.runId, ctx.commitChannel.writerEpoch);
}

/** A failed wait has no authority to start anything. Re-feed its exact
 * records to the normal stop pass, including any already accepted receipts. */
export async function closeInterruptedCheckpoint(
  ctx: ActiveRunContext, mat: RecoveryFailureMaterialization, failure: unknown,
  scheduler: CausalToolScheduler, clearParkedState: boolean, publishing = false,
): Promise<TurnProgress> {
  const { parkedState: turn, extraEntries, consumedCommandIds } = mat;
  await ctx.commitChannel.flushPendingOutcomes();
  const head = await ctx.commitChannel.snapshot();
  if (!head || head.writerEpoch !== ctx.commitChannel.writerEpoch || head.closed)
    throw new StaleWriterEpochError(ctx.runId, ctx.commitChannel.writerEpoch, head?.writerEpoch ?? -1);
  const known = new Map(turn.completedSettlements.map(result => [result.callKey, result]));
  for (const event of head.facts) {
    if (event.type === "tool_settled" && !known.has(event.settlement.callKey))
      known.set(event.settlement.callKey, event.settlement);
  }
  const calls = turn.assistantBlocks.filter(block => block.type === "tool_call");
  const byParent = (record: { callKey: string; nestedBatchContinuation?: { batchCallKey: string } }) =>
    record.nestedBatchContinuation?.batchCallKey ?? record.callKey;
  const jobs = new Map(turn.pendingExternalJobs.map(job => [byParent(job), job]));
  const approvals = new Map(turn.pendingApprovals.map(app => [byParent(app), app]));
  const deferred = new Map(turn.deferredCalls.map(record => [record.callKey, record]));
  await scheduler.restoreSlots(calls.map(call => ({
    call, prior: known.get(call.callKey), job: jobs.get(call.callKey),
    parkedApproval: approvals.get(call.callKey), deferred: deferred.get(call.callKey),
  })), { ...mat, message: failure instanceof Error ? failure.message : String(failure) });
  const outcome = await finishCalls(scheduler, turn, "dispatch_failed");
  const unconfirmedEffects = [...turn.unconfirmedEffects, ...outcome.unconfirmedEffects];
  // A rejected publication becomes immaterial only when no obligation
  // remains to be parked and the original results are all available.
  const resolved = publishing && jobs.size > 0 && !unconfirmedEffects.length && !approvals.size && !deferred.size &&
    outcome.settlements.length === calls.length && outcome.settlements.every(result =>
      known.has(result.callKey) || (jobs.has(result.callKey) && result.status !== "cancelled" && result.status !== "uncertain"));
  return {
    turn, extraEntries, consumedCommandIds, clearParkedState,
    outcome: { ...outcome, unconfirmedEffects, ...(!resolved && { fatalDispatchError: failure }) },
  };
}

export async function driveResumedCheckpoint(input: {
  readonly usageLimit?: import("./contracts.js").UsageLimitCode;
  readonly revocationGrace: () => number;
  readonly prepare: <T>(work: () => Promise<T>) => Promise<T>;
  readonly foreground: ForegroundPort;
  readonly ctx: ActiveRunContext;
  readonly resumedFrom: ReconstructedRunState;
  readonly isDurableJournal: boolean;
  readonly sharedJournal: boolean;
  readonly waitForPendingCancel?: () => Promise<void>;
  readonly spillPort?: ArtifactSpillPort;
  readonly recoveryOrchestrator: DurableRecoveryOrchestrator;
  readonly receipts: CommandReceiptStore;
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
  readonly setUnmaterializedCheckpoint: (ref: UnmaterializedCheckpointRef | undefined) => void;
}): Promise<TurnProgress | DurablePendingTerminalAfterTurn | undefined> {
  const { ctx, resumedFrom } = input;
  const resumeStepForCatalog = Math.max(
    1,
    resumedFrom.parkedState?.step ??
      resumedFrom.inFlightTurn?.step ??
      resumedFrom.currentStep,
  );
  const {
    catalogByName,
    metaToolNames: resumeMetaToolNames,
    metaBatchWrapperNames: resumeMetaBatchNames,
  } = input.buildStepCatalogAndVisibility(ctx, resumeStepForCatalog, undefined);

  async function prepareTurn(ift: DurableInFlightTurnState): Promise<
    { inFlightTurn: DurableInFlightTurnState; failure?: { cause: unknown } } | TurnProgress
  > {
    const matchingBudgetIntent = resumedFrom.budgetIntents.find(
      (b) => b.attemptId === ift.attemptId,
    );
    const recoverPairs = (failure?: unknown) => {
      const interrupted = ift.stopReason === "interrupted";
      // A known interrupted outcome owns its terminal reason. Payment is a
      // separate obligation and cannot turn dispatch evidence into non-start.
      return {
        inFlightTurn: !interrupted && ctx.budgetAuthorityMissing ? { ...ift, hardBudgetExceededAfterSettle: true } : ift,
        failure: { cause: interrupted && resumedFrom.retry?.failure ? undefined : failure },
      };
    };
    if (matchingBudgetIntent) {
      const payment = await settleRecordedAttempt({
        lease: ctx.budgetLease, hold: matchingBudgetIntent, source: resumedFrom, turn: ift, usageLimit: input.usageLimit,
        channel: ctx.commitChannel, signal: ctx.abortController.signal, grace: input.revocationGrace,
        pricing: verifiedPricing(ctx.spec), missingPayer: ctx.budgetAuthorityMissing,
      });
      if (payment.refusal || payment.blocked) return recoverPairs(ctx.abortController.signal.aborted ? undefined : payment.refusal?.failure);
      ift = payment.turn ?? ift;
    } else if (!ift.budgetSettled && ift.stopReason !== "interrupted") {
      return recoverPairs(new Error("In-flight response has no original reservation."));
    }
    const hard = !ctx.budgetAuthorityMissing && !ift.hardBudgetExceededAfterSettle &&
      isHardBudgetExceeded(await paymentSnapshot(ctx.budgetLease, ctx.runId));
    if (hard || (input.usageLimit && ift.mutationsUnlocked)) {
      ift = { ...ift, ...(hard && { hardBudgetExceededAfterSettle: true }), mutationsUnlocked: false };
      await input.commitJournal(ctx, [{ kind: "in_flight_turn", state: ift }]);
    }

    if (ift.stopReason === "interrupted") return recoverPairs();

    if (!ctx.budgetAuthorityMissing && !input.usageLimit && !ift.mutationsUnlocked) {
      const stepCat = new Map([...catalogByName].filter(([name]) => Object.hasOwn(ift.stepToolSnapshots, name)));
      const unlocked = await unlockTurn(ctx, ift, stepCat, () =>
        input.createAttemptScheduler(ctx, ift.attemptId, stepCat, resumeMetaToolNames, resumeMetaBatchNames), input.prepare);
      if ("outcome" in unlocked) return unlocked;
      if (unlocked !== ift) {
        ift = unlocked;
        await input.commitJournal(ctx, [{ kind: "in_flight_turn", state: ift }]);
      }
    }
    return { inFlightTurn: ift };
  }

  const prepared = !resumedFrom.parkedState && resumedFrom.inFlightTurn && input.sharedJournal
    ? await prepareTurn(resumedFrom.inFlightTurn) : undefined;
  if (prepared && "outcome" in prepared) return prepared;

  const ckRes = await resumeDurableCheckpoint({
    usageLimit: input.usageLimit,
    foreground: input.foreground,
    executionSlots: ctx.slotLimiter,
    getLiveToolSpec: name => ctx.spec.tools?.find(tool => tool.name === name),
    checkpointBindings: ctx.checkpointBindings,
    isDurableJournal: input.isDurableJournal,
    ...(input.waitForPendingCancel ? {
      isCancelPending: () => ctx.cancelPendingCount > 0, waitForPendingCancel: input.waitForPendingCancel,
    } : {}),
    orchestrator: input.recoveryOrchestrator,
    runId: ctx.runId,
    reconstructed: prepared ? { ...resumedFrom, inFlightTurn: prepared.inFlightTurn } : resumedFrom,
    failure: prepared?.failure,
    get writerEpoch() { return ctx.commitChannel.writerEpoch; },
    onRevocation: ctx.onRevocation,
    admitStart: ctx.admitStart,
    tryAcquireExecutionSlot: ctx.tryAcquireExecutionSlot,
    catalogByName,
    metaToolNames: resumeMetaToolNames,
    metaBatchWrapperNames: resumeMetaBatchNames,
    policyGate: stepPolicy(ctx, resumeMetaToolNames),
    lockCoordinator: ctx.lockCoordinator,
    writerLivenessGuard: ctx.writerLiveness,
    isCancelAccepted: () => ctx.cancelAccepted,
    isDispatchFenced: () => ctx.closingTerminalParams !== undefined,
    isDeadlineExceeded: () => ctx.deadlineExceeded,
    getDeadlineAtMs: () => ctx.overrideDeadlineAtMs,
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
    ...(input.sharedJournal ? {
      persistBatchPlan: async (callKey: string, batchPlan: import("./contracts.js").NestedBatchPlan, incrementalBatchPlan?: true) => {
        await input.commitJournal(ctx, [{kind: "writer_state_update", callKey, batchPlan,...(incrementalBatchPlan ? {incrementalBatchPlan} : {})}]);
      },
    } : {}),
    commitDispatchIntent: async (intentEntry, fact, extraEntries = []) => {
      await input.commitJournal(ctx, [...extraEntries, intentEntry, { kind: "fact", event: fact }]);
      for (const extra of extraEntries) {
        if (extra.kind === "notification_consumed" && extra.commandId !== undefined) {
          input.receipts.markConsumed(ctx.runId, extra.commandId);
        }
      }
    },
    replayChannel: ctx.commitChannel,
    ...(input.sharedJournal
      ? {
          commitPostCallOutcome: async entries => recordToolOutcome(ctx, entries),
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

  if (ckRes.kind === "nothing_pending") return undefined;
  if (ckRes.kind === "pending_terminal") return ckRes.pending;

  for (const settlement of ckRes.outcome.settlements) {
    input.ingestDiscoveredToolsFromSettlement(settlement, ctx.discoveredTools);
  }
  return {
    turn: ckRes.turn, outcome: ckRes.outcome, catalogByName, clearParkedState: Boolean(resumedFrom.parkedState),
    extraEntries: [
      ...ckRes.consumedNotifications.map(({ slot, commandId, approval }) => ({
        kind: "notification_consumed" as const, requestId: getNotificationSlotRawId(slot), slot,
        ...(commandId !== undefined ? { commandId } : {}),
        ...(approval ? { approval } : {}),
      })),
      ...ckRes.writerUpdates,
      ...ckRes.extraFactEvents.map(event => ({ kind: "fact" as const, event })),
    ],
    consumedCommandIds: [...new Set(ckRes.consumedNotifications.flatMap(c => c.commandId !== undefined ? [c.commandId] : []))],
  };
}
