import { randomUUID } from "node:crypto";
import { permitsTurnCalls, priorToolActivity } from "./attempt-actions.js";
import { pendingSteer, projectAttempts, resolveTurnControl } from "./attempt-state.js";
import { storedCallOrigin } from "./journal-legacy.js";
import type { RunCommitChannel } from "./commit-channel.js";
import { acceptedJobBinding, jobInspector, jobReceipt, JOB_QUERY_LIMIT_MS, parkJob, queryEffect, shouldStopJob } from "./job-actions.js";
import { CausalToolScheduler, StepEffects, type RestoredApproval, type RestoredSlot } from "./scheduler.js";
import { readQueuedInput, type QueuedInput } from "./run-inbox.js";
import { finishCalls, parkedTurn, turnFailure, type TurnProgress } from "./turn.js";
import { readWhileActive } from "./stream-consumer.js";
import { effectKey, nestedCall, type CallIdentity } from "./call-identity.js";
export { deserializeModelTarget, runSpecSettings, serializeRunSpecHeader } from "./run-spec.js";
import {
  encodeNotificationSlotKey,
  getNotificationSlotRawId,
  type ApprovalTicketSpec,
  type ArtifactSpillPort,
  type DurableTurnHeader,
  type CanonicalItem,
  type DurableInFlightTurnState,
  type DurableNestedBatchContinuation,
  type DurableParkedApprovalRecord,
  type DurableParkedExternalJobRecord,
  type DurableParkedDependentCallRecord,
  type DurableParkedRunState,
  type DurablePendingTerminalAfterTurn,
  type EngineToolSpec,
  type FactEvent,
  type ForegroundPort,
  type FrozenStepToolSnapshot,
  type JournalPort,
  type AdmitStart,
  ExecutionStartRefusedError,
  StaleWriterEpochError,
  VersionConflictError,
  type JournalRecord,
  type JournalRunSnapshot,
  type ApprovalWaitOutcome,
  type JournalDispatchState,
  type NestedBatchItemResult,
  type NestedToolInvocationOutcome,
  type NestedBatchPlan,
  type ToolNestedBatchOutcome,
  type NormalizedTokenUsage,
  type NotificationSlotTarget,
  type PersistedBudgetIntentRecord,
  type PersistedRunSpecHeader,
  type PolicyGate,
  type ReconcileResult,
  type RunTerminal,
  type ToolCallItem,
  type ToolCompletedOutcome,
  type ToolAcceptedOutcome,
  type ToolSettlementItem,
  type UnconfirmedEffectRecord,
} from "./contracts.js";
import {
  applyJournalEntriesToState,
  approvalOutcome,
  matchingParkedDecision,
  createInitialReducedRunState,
  historicalJobOwners,
  hasVerifiedWriterStop,
  inspectOutcome,
  isEffectWriter,
  readRecoveryView, commitExcluded,
  itemsAfterOpening,
  writersStopped,
} from "./journal-state-reducer.js";
import { acquireExecution, ExecutionSlotLimiter, journalResources, resourceKeySetsOverlap, writerKey, type ResourceLockCoordinator, type ResourceLockLease } from "./resource-lock.js";
import { validateToolArgsObject } from "./schema-validator.js";
import {
  applyCallTerminateBinding,
  inspectForeground,
  readForeground,
  dispatchApproval,
  dispatchEntries,
  toolAdmission,
  type ToolStartControl,
  refusedFields,
  type StartBlock,
  buildNestedBatchWrapperSettlement,
  computeArgsDigest,
  computeFrozenToolSnapshot,
  extractSettlementText,

  isNotStartedErrorFlag,

  sameNormalizedResourceKeySet,
  toNestedBatchItemResult,
  verifyLiveToolIntegrity,
} from "./tool-invocation-pipeline.js";
import {
  completedFields,
  effectOutcomeOf,
  type RunWriterLivenessGuard,
  type WriterLivenessTracker,
} from "./writer-liveness.js";

import { finishToolOutput } from "./tool-output.js";
export { computeFrozenToolSnapshot };

export interface ReconstructedDispatchIntent extends JournalDispatchState {
  readonly foregroundSnapshot?: FrozenStepToolSnapshot;
  readonly providerCallId: string;
  readonly sourceIndex: number;
  readonly args: Readonly<Record<string, unknown>>;
}

function approvalForReplay(intent: ReconstructedDispatchIntent, parked?: ApprovalTicketSpec, edited = false): ApprovalTicketSpec | undefined {
  // Old records only have the parked request. The intent owns the approved
  // arguments and targets, including an edit that removed the old version.
  if (!intent.approval && !edited) return parked;
  const approval = intent.approval ?? parked;
  if (!approval) return undefined;
  return {
    ...approval, toolName: intent.toolName, toolVersion: intent.toolVersion,
    effectClass: intent.effectClass, argsDigest: intent.argsDigest, targetResources: intent.targetResources,
    expectedResourceVersion: intent.expectedResourceVersion,
  };
}

export interface ReconstructedRunState {
  readonly runId: string;
  readonly openInputId: string;
  readonly version: number;
  readonly writerEpoch: number;
  readonly closed: boolean;
  readonly cancelAccepted: boolean;
  readonly terminal?: RunTerminal;
  readonly persistedSpec?: PersistedRunSpecHeader;
  readonly parentRunId?: string;
  readonly runDeadlineAtMs?: number;
  readonly revokedTools: ReadonlySet<string>;
  readonly allToolsRevoked: boolean;
  readonly items: CanonicalItem[];
  readonly facts: FactEvent[];
  readonly settlements: ToolSettlementItem[];
  readonly unconfirmedEffects: UnconfirmedEffectRecord[];
  readonly totalUsage: NormalizedTokenUsage;
  readonly retry?: import("./contracts.js").RetryCheckpoint;
  readonly overflowAdopted?: boolean;
  readonly lastAssistantText: string;
  readonly currentStep: number;
  readonly requiresFullReplay?: boolean;
  readonly interruptedAttemptId?: string;
  readonly nextSeq: number;
  readonly parkedState: DurableParkedRunState | null;
  readonly inFlightTurn: DurableInFlightTurnState | null;
  readonly pendingTerminalAfterTurn: DurablePendingTerminalAfterTurn | null;
  readonly allIntentsByCallKey: ReadonlyMap<string, ReconstructedDispatchIntent>;
  readonly nestedCalls?: ReadonlyMap<string, ReadonlyMap<number, CallIdentity>>;
  readonly settledFactsByCallKey: ReadonlyMap<string, ToolSettlementItem>;
  readonly orphanMetaWrappers: readonly ReconstructedDispatchIntent[];
  readonly historicalJobCallKeys: ReadonlyMap<string, ReadonlySet<string>>;
  readonly unsettledIntents: readonly ReconstructedDispatchIntent[];
  readonly budgetIntents: readonly PersistedBudgetIntentRecord[];
  readonly bufferedNotifications: Map<
    string,
    { readonly commandId?: string; readonly payload: Readonly<Record<string, unknown>> }
  >;
  readonly consumedNotificationIds: Set<string>;
  readonly approvalDecisions?: Readonly<Record<string, ApprovalWaitOutcome>>;
  readonly forbiddenEffectKeys: Set<string>;
  readonly modelAdmission?: JournalRunSnapshot["modelAdmission"];
  readonly unconsumedAcceptedInputs: readonly QueuedInput[];
}

type WriterUpdate = Extract<JournalRecord["entry"], { kind: "writer_state_update" }>;
type JobConsumption = Extract<JournalRecord["entry"], { kind: "notification_consumed" }>;
type SaveWriter = (update: WriterUpdate, notification?: JobConsumption) => Promise<void | false>;

interface ReplayExecution {
  notification?: JobConsumption;
  release?: () => Promise<void>;
  deadline?: number;
  permit?: string;
  marked?: boolean;
  superseded?: boolean;
}

interface ReplayAttempt {
  readonly dispatchPermit: string;
  readonly nextRecoveryAttemptCount: number;
  readonly previousWriterStopped?: true;
  readonly intent: ReconstructedDispatchIntent;
}

/** A job number belongs to its original implementation. Rebinding a catalog
 * can remove this lookup, but cannot redirect it or grant replay authority. */
function originalTool(
  spec: EngineToolSpec | undefined, intent: ReconstructedDispatchIntent, frozen?: FrozenStepToolSnapshot,
) {
  if (!spec || spec.name !== intent.toolName || (spec.effectClass ?? "external") !== intent.effectClass ||
      spec.version !== (intent.toolVersion ?? frozen?.version) ||
      (spec.conflictDomain ?? "*") !== intent.conflictDomain) return;
  if (frozen && computeFrozenToolSnapshot(spec).schemaDigest !== frozen.schemaDigest) return;
  return spec;
}

function requiresJobProbe(intent: ReconstructedDispatchIntent) {
  return intent.jobId !== undefined || intent.executionMode === "background_job";
}

function replayEntry(intent: ReconstructedDispatchIntent): Extract<JournalRecord["entry"], { kind: "dispatch_intent" }> {
  const { callKey, nested, providerCallId, sourceIndex, toolName, toolVersion, effectClass, effectIdempotencyKey,
    argsDigest, args, approval, expectedResourceVersion, dispatchPermit, terminateAfterCall, targetResources,
    conflictDomain, recoveryAttemptCount, effectOutcome, writerLiveness, finalCommitEpochFenced, isMetaWrapper } = intent;
  return {
    kind: "dispatch_intent", callKey, nested, providerCallId, sourceIndex, toolName, toolVersion, effectClass,
    ...(intent.executionMode && { executionMode: intent.executionMode }),
    ...(intent.supportsIdempotentReplay && { supportsIdempotentReplay: true }),
    effectIdempotencyKey, argsDigest, args, approval, expectedResourceVersion, dispatchPermit, terminateAfterCall,
    targetResources, conflictDomain, recoveryAttemptCount, effectOutcome, writerLiveness, finalCommitEpochFenced, isMetaWrapper,
  };
}

async function settleRecovered(
  settlement: ToolSettlementItem,
  writer: Pick<WriterUpdate, "jobId" | "writerLiveness" | "finalCommitEpochFenced">,
  options: {
    signal: AbortSignal; port?: ArtifactSpillPort; limit?: number; deadline?: number;
    save?: SaveWriter; notification?: JobConsumption;
    release?: (snapshot: ToolSettlementItem, acknowledged: boolean) => void | Promise<void>;
  },
) {
  const { callKey } = settlement;
  return finishToolOutput(settlement, {
    ...options,
    persist: settledSnapshot => options.save?.({
      kind: "writer_state_update", callKey, ...writer, settledSnapshot,
      effectOutcome: effectOutcomeOf(settledSnapshot),
    }, options.notification),
    attach: settledSnapshot => options.save?.({ kind: "writer_state_update", callKey, settledSnapshot }),
  });
}

export interface ReconciledIntentResolution {
  readonly intent: ReconstructedDispatchIntent;
  readonly action: "settled" | "parked_external_job";
  readonly settlement?: ToolSettlementItem;
  readonly unconfirmed?: UnconfirmedEffectRecord;
  readonly parkedJob?: DurableParkedExternalJobRecord;
  readonly writerVerifiedStopped: boolean;
  readonly finalCommitEpochFenced: boolean;
  readonly newEffectOutcome: "committed" | "failed" | "uncertain" | "pending";
}

interface RecoveredExecutionScope {
  readonly interruptedAttemptId?: string;
  readonly replayChannel?: RunCommitChannel;
  readonly admitStart?: AdmitStart;
  readonly tryAcquireExecutionSlot?: JournalPort["tryAcquireExecutionSlot"];
  readonly hasPriorChild?: boolean;
  readonly ordinaryChild?: boolean;
  readonly effects?: StepEffects;
  readonly readOnlyParent?: boolean;
  readonly slots?: import("./resource-lock.js").ExecutionSlotLimiter;
  readonly bindParent?: () => import("./tool-invocation-pipeline.js").ParentToolDelegation | undefined;
}

type ProposedStart = (signal?: AbortSignal) => Promise<ReconciledIntentResolution>;
type ProbedIntent = ReconciledIntentResolution | ProposedStart;
// Only the whole-step driver has inspected every sibling and owns the causal slots.
const scheduledProbe = Symbol("step scheduler");


interface SharedReconstructedLockRegistry {
  readonly inFlightDomains: Map<string, Promise<void>>;
  readonly acquiringWriterKeys: Set<string>;
  readonly heldLocksByWriterKey: Map<
    string,
    {
      readonly release: () => void;
      readonly lease: ResourceLockLease;
      readonly tracker: WriterLivenessTracker;
      readonly targets: readonly string[];
      readonly runId: string;
      readonly callKey: string;
      readonly conflictDomain: string;
      readonly jobId?: string;
    }
  >;
  readonly liveLocalWriterKeys: Map<string, number>;
}

const sharedCoordinatorRegistries = new WeakMap<
  ResourceLockCoordinator,
  WeakMap<object, SharedReconstructedLockRegistry>
>();

function getSharedLockRegistry(
  coordinator: ResourceLockCoordinator,
  authorityKey: object,
): SharedReconstructedLockRegistry {
  let byAuthority = sharedCoordinatorRegistries.get(coordinator);
  if (!byAuthority) {
    byAuthority = new WeakMap();
    sharedCoordinatorRegistries.set(coordinator, byAuthority);
  }
  let reg = byAuthority.get(authorityKey);
  if (!reg) {
    reg = {
      inFlightDomains: new Map(),
      acquiringWriterKeys: new Set(),
      heldLocksByWriterKey: new Map(),
      liveLocalWriterKeys: new Map(),
    };
    byAuthority.set(authorityKey, reg);
  }
  return reg;
}

export class DurableRecoveryOrchestrator {
  readonly admitStart: AdmitStart | undefined;
  readonly tryAcquireExecutionSlot: JournalPort["tryAcquireExecutionSlot"];
  private readonly forbiddenByRun = new Map<string, Set<string>>();
  private readonly registry: SharedReconstructedLockRegistry;

  constructor(
    private readonly journal: JournalPort,
    private readonly lockCoordinator: ResourceLockCoordinator,
    private readonly writerLiveness: WriterLivenessTracker,
    private readonly watchWriter?: (runId: string) => void,
    private readonly publishStop?: (runId: string, callKey: string, dispatchPermit?: string, dispatchVersion?: number) => Promise<void>,
  ) {
    this.admitStart = journal.admitStart?.bind(journal);
    this.tryAcquireExecutionSlot = journal.tryAcquireExecutionSlot?.bind(journal);
    this.registry = getSharedLockRegistry(lockCoordinator, journalResources(journal));
  }

  isEffectKeyForbidden(runId: string, key: string): boolean {
    return this.forbiddenByRun.get(runId)?.has(key) ?? false;
  }

  get isDurableJournal(): boolean {
    return this.journal.isDurable;
  }

  forbidEffectKey(runId: string, key: string): void {
    let keys = this.forbiddenByRun.get(runId);
    if (!keys) this.forbiddenByRun.set(runId, keys = new Set());
    keys.add(key);
  }

  releaseRun(runId: string): void {
    this.forbiddenByRun.delete(runId);
  }

  markLocalWriterActive(runId: string, callKey: string): void {
    // The old writer can exit while its successor is checking the same call.
    const key = writerKey(runId, callKey);
    const owners = this.registry.liveLocalWriterKeys;
    owners.set(key, (owners.get(key) ?? 0) + 1);
  }

  unmarkLocalWriterActive(runId: string, callKey: string, latePermit?: string): void {
    const key = writerKey(runId, callKey);
    const owners = this.registry.liveLocalWriterKeys;
    const count = owners.get(key) ?? 0;
    if (count > 1) owners.set(key, count - 1);
    else owners.delete(key);
    if (latePermit !== undefined) this.recordLateStop(runId, callKey, latePermit);
  }

  private recordLateStop(runId: string, callKey: string, permit?: string, version?: number): void {
    // A failed publication leaves the durable writer protected for subsequent reconciliation.
    if (permit === undefined && version === undefined) return;
    const publication = this.publishStop
      ? this.publishStop(runId, callKey, permit, version)
      : this.appendAtCurrentVersion(runId, state => {
          if (state.facts.some(fact => fact.type === "writer_termination_verified" &&
            fact.callKey === callKey && fact.dispatchPermit === permit && fact.dispatchVersion === version &&
            fact.jobId === undefined)) return;
          const seq = Math.max(state.facts.reduce((n, f) => Math.max(n, f.seq), 0),
            state.items.reduce((n, item) => Math.max(n, item.seq), 0)) + 1;
          return { kind: "fact", event: {
            type: "writer_termination_verified", runId, channel: "fact", seq, version: state.version + 1,
            callKey, dispatchPermit: permit, dispatchVersion: version, evidence: "Local execution verified writer termination.",
          } };
        });
    void publication.catch(() => undefined);
  }

  releaseVerifiedWriterLock(runId: string, callKey: string, jobId?: string, dispatchPermit?: string, dispatchVersion?: number): void {
    const holder = this.registry.heldLocksByWriterKey.get(writerKey(runId, callKey));
    // The legacy proof command uses an empty callKey to identify a job alone.
    const proof = { callKey: callKey === "" ? undefined : callKey, jobId, dispatchPermit, dispatchVersion };
    holder?.tracker.markWriterTerminated(runId, proof);
    if (holder?.tracker !== this.writerLiveness) this.writerLiveness.markWriterTerminated(runId, proof);
  }

  private retainWriterLease(runId: string, callKey: string, conflictDomain: string, jobId: string | undefined, lease: ResourceLockLease): void {
    const key = writerKey(runId, callKey);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (this.registry.heldLocksByWriterKey.get(key)?.release === release) this.registry.heldLocksByWriterKey.delete(key);
      lease.release();
    };
    this.registry.heldLocksByWriterKey.set(key, { release, lease, tracker: this.writerLiveness, runId, callKey, conflictDomain, targets: lease.keys, ...(jobId !== undefined ? { jobId } : {}) });
    if (this.writerLiveness.registerLiveWriterLock(runId, callKey, release, jobId)) release();
    else this.watchWriter?.(runId);
  }

  private async withReplayResource(
    runId: string,
    writerEpoch: number,
    intent: ReconstructedDispatchIntent,
    readOnly: boolean,
    signal: AbortSignal,
    scope: RecoveredExecutionScope | undefined,
    confirmedUnstarted: boolean,
    replay: ReplayExecution,
    blocked: (block: Omit<StartBlock, "blocked">) => ReconciledIntentResolution,
    execute: (lease: ResourceLockLease | undefined) => Promise<ReconciledIntentResolution>,
  ): Promise<ReconciledIntentResolution> {
    const key = writerKey(runId, intent.callKey);
    let releaseSlot: (() => void | Promise<void>) | undefined;
    let acquired: ResourceLockLease | undefined;
    let transferred = false;
    const release = async () => {
      replay.release = undefined;
      if (!transferred) acquired?.release();
      if (confirmedUnstarted || replay.marked) this.unmarkLocalWriterActive(runId, intent.callKey);
      await releaseSlot?.();
    };
    if (confirmedUnstarted) {
      this.markLocalWriterActive(runId, intent.callKey);
      this.releaseVerifiedWriterLock(runId, intent.callKey, intent.jobId, intent.dispatchPermit, intent.dispatchVersion);
    }
    try {
      const holders = this.registry.heldLocksByWriterKey;
      let held: ReturnType<typeof holders.get>;
      try {
        const execution = await acquireExecution(
          this.lockCoordinator, intent.targetResources, readOnly ? "read" : "write", signal,
          {
            runId, writerEpoch, callKey: intent.callKey, toolName: intent.toolName,
            conflictDomain: intent.conflictDomain,
            replay: { writerEpoch: intent.writerEpoch, effectIdempotencyKey: intent.effectIdempotencyKey },
            slots: scope?.slots, tryAcquireExecutionSlot: scope?.tryAcquireExecutionSlot ?? this.tryAcquireExecutionSlot,
            prepare: () => this.ensureDomainLocksReconstructed(intent.conflictDomain),
            retained: () => {
              held = holders.get(key);
              if (held && (confirmedUnstarted ||
                !sameNormalizedResourceKeySet(held.lease.keys, intent.targetResources) ||
                [...holders].some(([other, holder]) =>
                  other !== key && resourceKeySetsOverlap(holder.targets, intent.targetResources))))
                throw new ExecutionStartRefusedError(
                  "conflicting_writer_unverified", "denied", "Another unresolved writer holds the recorded resource.",
                );
              return held?.lease;
            },
          },
        );
        acquired = execution.lease;
        releaseSlot = execution.releaseSlot;
      } catch (err) {
        if (signal.reason instanceof ExecutionStartRefusedError) err = signal.reason;
        if (err instanceof ExecutionStartRefusedError)
          return blocked({ notStartedReason: err.reason, status: err.status, text: err.message });
        if (signal.aborted) return blocked({
          notStartedReason: "cancelled_before_dispatch", status: "cancelled", text: "Cancelled before recovery execution.",
        });
        throw err;
      }
      const resolution = await execute(acquired);
      if (
        acquired &&
        !readOnly &&
        (this.writerLiveness.hasOutstandingPredecessor(runId, intent.callKey) ||
          (!resolution.writerVerifiedStopped && (resolution.parkedJob || resolution.unconfirmed)))
      ) {
        const owner = this.registry.heldLocksByWriterKey.get(key);
        if (owner && owner === held) {
          if (resolution.parkedJob) {
            this.registry.heldLocksByWriterKey.set(key, { ...owner, jobId: resolution.parkedJob.jobId });
            owner.tracker.bindWriterJobId(runId, intent.callKey, resolution.parkedJob.jobId);
            if (owner.tracker !== this.writerLiveness) this.writerLiveness.bindWriterJobId(runId, intent.callKey, resolution.parkedJob.jobId);
          }
        } else {
          this.retainWriterLease(
            runId, intent.callKey, intent.conflictDomain, resolution.parkedJob?.jobId ?? intent.jobId, acquired,
          );
          transferred = true;
        }
      }
      replay.release = release;
      return resolution;
    } finally {
      if (!replay.release) await release();
    }
  }

  private async recheckHolders(
    holders: readonly { runId: string; callKey: string; jobId?: string }[],
    observed?: JournalRunSnapshot,
  ): Promise<void> {
    const reduced = new Map<string, ReturnType<typeof createInitialReducedRunState>>();
    for (const holder of holders) {
      const { runId, callKey, jobId } = holder;
      const key = writerKey(runId, callKey);
      const registered = this.registry.heldLocksByWriterKey.get(key);
      const tracker = registered?.tracker ?? this.writerLiveness;
      const finish = tracker.captureHolderStop(runId, callKey);
      if (!finish) continue;
      let stopped: boolean;
      const projected = observed?.runId === runId ? observed.recoveredWriters?.[callKey] : undefined;
      if (projected && !this.journal.isWriterVerifiedTerminated) {
        stopped = writersStopped(projected);
      } else if (this.journal.isWriterVerifiedTerminated) {
        stopped = await this.journal.isWriterVerifiedTerminated(runId, callKey, jobId);
      } else {
        let state = reduced.get(runId);
        if (!state) {
          state = createInitialReducedRunState({
            runId,
            writerEpoch: 0,
            inputId: "",
            payloadDigest: "",
          });
          // A narrow reader can establish positive evidence in retained lifecycle records.
          // Missing/pruned records alone cannot establish termination.
          const snapshot = observed?.runId === runId ? observed : await this.journal.snapshot(runId);
          const projectedWriter = snapshot?.recoveredWriters?.[callKey];
          if (projectedWriter) {
            if (writersStopped(projectedWriter) && this.registry.heldLocksByWriterKey.get(key) === registered) finish();
            continue;
          }
          state.facts = [...(snapshot?.facts ?? [])];
          for (const record of await this.journal.read(runId, 0)) {
            if (record.entry.kind === "fact" && record.version > (snapshot?.version ?? 0)) {
              state.facts.push(record.entry.event);
            }
            const entry = record.entry;
            if (
              entry.kind !== "dispatch_intent" &&
              entry.kind !== "writer_state_update" &&
              entry.kind !== "buffered_notification" &&
              !(entry.kind === "fact" && (entry.event.type === "writer_termination_verified" || entry.event.type === "late_effect_reconciled")) &&
              entry.kind !== "parked_state"
            )
              continue;
            state.version = record.version - 1;
            applyJournalEntriesToState(state, record.writerEpoch, [entry]);
          }
          reduced.set(runId, state);
        }
        stopped = hasVerifiedWriterStop(state, callKey, jobId);
      }
      if (stopped && this.registry.heldLocksByWriterKey.get(key) === registered) {
        finish();
      }
    }
  }

  async refreshWriterProofs(snapshot: JournalRunSnapshot | string): Promise<void> {
    const runId = typeof snapshot === "string" ? snapshot : snapshot.runId;
    const holders = new Map(this.writerLiveness.listActiveHolders(runId).map(h => [h.callKey, h]));
    for (const h of this.registry.heldLocksByWriterKey.values()) {
      if (h.runId === runId) holders.set(h.callKey, h);
    }
    await this.recheckHolders([...holders.values()], typeof snapshot === "string" ? undefined : snapshot);
  }

  async ensureDomainLocksReconstructed(conflictDomain: string): Promise<void> {
    if (!this.journal.isDurable) return;
    if (!this.journal.listUnverifiedWritersInDomain) throw new ExecutionStartRefusedError(
      "writer_index_unavailable", "denied", "Durable resource access requires an authoritative unsettled-writer index.",
    );

    const existingInFlight = this.registry.inFlightDomains.get(conflictDomain);
    if (existingInFlight) {
      return existingInFlight;
    }

    const promise = this.reconstructSingleDomain(conflictDomain).finally(() => {
      if (this.registry.inFlightDomains.get(conflictDomain) === promise) {
        this.registry.inFlightDomains.delete(conflictDomain);
      }
    });
    this.registry.inFlightDomains.set(conflictDomain, promise);
    return promise;
  }

  private async reconstructSingleDomain(conflictDomain: string): Promise<void> {
    const entries = await this.journal.listUnverifiedWritersInDomain!(conflictDomain);
    const activeWriterKeys = new Set<string>();
    for (const entry of entries) {
      if (
        conflictDomain !== "*" &&
        entry.conflictDomain !== conflictDomain &&
        entry.conflictDomain !== "*"
      ) {
        continue;
      }
      const key = writerKey(entry.runId, entry.callKey);
      activeWriterKeys.add(key);
      if (
        this.registry.heldLocksByWriterKey.has(key) ||
        this.registry.acquiringWriterKeys.has(key) ||
        this.registry.liveLocalWriterKeys.has(key) ||
        this.writerLiveness.hasActiveHolder(entry.runId, entry.callKey)
      ) {
        continue;
      }

      this.registry.acquiringWriterKeys.add(key);
      try {
        const lease = await this.lockCoordinator.acquire(
          entry.targetResources,
          "write",
          undefined,
          { coHolderGroup: this.registry },
        );
        if (this.registry.liveLocalWriterKeys.has(key)) {
          lease.release();
          continue;
        }
        if (entry.writerScope) this.writerLiveness.restoreWriter(entry.runId, entry.callKey, entry.writerScope);
        this.retainWriterLease(entry.runId, entry.callKey, entry.conflictDomain, entry.jobId, lease);
      } finally {
        this.registry.acquiringWriterKeys.delete(key);
      }
    }

    const candidates = new Map<string,{runId:string;callKey:string;jobId?:string}>();
    for (const [key,holder] of this.registry.heldLocksByWriterKey) {
      if (!activeWriterKeys.has(key) && (conflictDomain === "*" || holder.conflictDomain === "*" || holder.conflictDomain === conflictDomain)) {
        candidates.set(key,holder);
      }
    }
    for (const holder of this.writerLiveness.listActiveHolders()) {
      const key = writerKey(holder.runId, holder.callKey);
      if (!activeWriterKeys.has(key)) candidates.set(key,holder);
    }
    // The registered observer owns retries if a proof read is temporarily unavailable.
    try { await this.recheckHolders([...candidates.values()]); } catch { /* keep the leases */ }
  }

  /**
   * Reconstructs the complete authoritative state of a run using the single shared
   * `journal-state-reducer` state machine over `JournalPort.snapshot` + `read`.
   */
  async reconstructRunState(runId: string): Promise<ReconstructedRunState | undefined> {
    const view = await readRecoveryView(this.journal, runId);
    if (!view) return undefined;
    const { snapshot: snap, reduced, openingIndex } = view;
    const items = [...snap.items];
    const facts = [...snap.facts];
    const settlements: ToolSettlementItem[] = [];
    const pairedRoots = new Set<string>();
    const roots = new Set<string>();
    const metaWrapperCallKeys = new Set<string>();
    const noteRoot = (call: { callKey: string; isMetaWrapper?: boolean }) => {
      roots.add(call.callKey);
      if (call.isMetaWrapper) metaWrapperCallKeys.add(call.callKey);
    };
    const settledCallKeys = new Set<string>();
    const settledFactsByCallKey = new Map<string, ToolSettlementItem>();
    const dispatchedFactsByCallKey = new Map<
      string,
      Extract<FactEvent, { readonly type: "tool_dispatched" }>
    >();
    const seenUserInputCommandIds = new Set<string>();
    const unconfirmedEffects: UnconfirmedEffectRecord[] = [];
    const unconfirmedKeys = new Set<string>();
    let maxSeq = openingIndex !== undefined ? items[openingIndex]!.seq : 0;

    for (const item of itemsAfterOpening(items, openingIndex)) {
      if (item.seq > maxSeq) maxSeq = item.seq;
      if (item.kind === "user_input") {
        seenUserInputCommandIds.add(item.commandId);
      } else if (item.kind === "assistant_turn") {
        for (const block of item.blocks) if (block.type === "tool_call") noteRoot(block);
      } else if (item.kind === "tool_settlement") {
        noteRoot(item);
        settlements.push(item);
        pairedRoots.add(item.callKey);
        settledCallKeys.add(item.callKey);
      }
    }

    for (const fact of facts) {
      if (fact.seq > maxSeq) maxSeq = fact.seq;
      if (fact.type === "tool_dispatched") {
        if (fact.isMetaWrapper) metaWrapperCallKeys.add(fact.callKey);
        dispatchedFactsByCallKey.set(fact.callKey, fact);
      } else if (fact.type === "tool_settled") {
        if (fact.settlement.isMetaWrapper) metaWrapperCallKeys.add(fact.settlement.callKey);
        settledFactsByCallKey.set(fact.settlement.callKey, fact.settlement);
        settledCallKeys.add(fact.settlement.callKey);
      }
    }

    const forbiddenEffectKeys = new Set<string>(reduced.forbiddenEffectKeys);
    for (const fk of forbiddenEffectKeys) {
      this.forbidEffectKey(runId, fk);
    }

    const intentsByCallKey = new Map<string, ReconstructedDispatchIntent>();
    for (const [ck, st] of Object.entries(reduced.intentStates)) {
      if (st.isMetaWrapper) metaWrapperCallKeys.add(ck);
      const foregroundSnapshot = dispatchedFactsByCallKey.get(ck)?.foregroundSnapshot;
      intentsByCallKey.set(ck, {
        ...st, ...(foregroundSnapshot ? { foregroundSnapshot } : {}),
        providerCallId: st.providerCallId ?? st.callKey, sourceIndex: st.sourceIndex ?? 0, args: st.args ?? {},
      });
    }

    const parkedState = reduced.parkedState;
    const bufferedNotifications = new Map<
      string,
      { readonly commandId?: string; readonly payload: Readonly<Record<string, unknown>> }
    >();
    for (const [sk, entry] of Object.entries(reduced.bufferedNotifications)) {
      if (!reduced.consumedNotifications[sk]) {
        bufferedNotifications.set(sk, {
          ...(entry.commandId !== undefined ? { commandId: entry.commandId } : {}),
          payload: entry.payload,
        });
      }
    }
    const consumedNotificationIds = new Set<string>(Object.keys(reduced.consumedNotifications));

    const unconsumedAcceptedInputs: QueuedInput[] = [];
    if (!snap.closed) {
      for (const fact of facts) {
        if (fact.type !== "input_accepted" || seenUserInputCommandIds.has(fact.commandId)) continue;
        const inputSlot = encodeNotificationSlotKey({ kind: "input", commandId: fact.commandId });
        unconsumedAcceptedInputs.push(readQueuedInput(fact, bufferedNotifications.get(inputSlot), snap.modelAdmission));
      }
    }

    const inFlightTurn = reduced.inFlightTurn ? resolveTurnControl(reduced.inFlightTurn, unconsumedAcceptedInputs) : null;
    let pendingTerminalAfterTurn = reduced.pendingTerminalAfterTurn ?? null;

    if (parkedState) {
      for (const s of parkedState.completedSettlements) {
        noteRoot(s);
        pairedRoots.add(s.callKey);
        settledCallKeys.add(s.callKey);
      }
      for (const u of parkedState.unconfirmedEffects) {
        if (!unconfirmedKeys.has(u.callKey)) {
          unconfirmedKeys.add(u.callKey);
          unconfirmedEffects.push(u);
          forbiddenEffectKeys.add(u.effectIdempotencyKey);
          this.forbidEffectKey(runId, u.effectIdempotencyKey);
        }
      }
    }

    const budgetIntents = Object.values(snap.budgetIntents ?? reduced.budgetIntents);
    const attempts = projectAttempts({
      items: itemsAfterOpening(items, openingIndex), facts, holds: budgetIntents, checkpoint: parkedState ?? inFlightTurn,
      modelAdmission: snap.modelAdmission, pendingInputs: unconsumedAcceptedInputs,
    });

    for (const block of (parkedState ?? inFlightTurn)?.assistantBlocks ?? []) {
      if (block.type === "tool_call") noteRoot(block);
    }
    const nestedCalls = new Map<string, Map<number, CallIdentity>>();
    const progress = new Map<string, number>();
    function indexChild(call: CallIdentity, nested: NonNullable<CallIdentity["nested"]>) {
      const { parentCallKey, index } = nested;
      const siblings = nestedCalls.get(parentCallKey) ?? new Map<number, CallIdentity>();
      const existing = siblings.get(index);
      if (roots.has(call.callKey) || existing && existing.callKey !== call.callKey) {
        throw new Error("Ambiguous recorded child identity: " + call.callKey);
      }
      siblings.set(index, { callKey: call.callKey, providerCallId: call.providerCallId, nested,
        ...(call.effectIdempotencyKey !== undefined ? { effectIdempotencyKey: call.effectIdempotencyKey } : {}) });
      nestedCalls.set(parentCallKey, siblings);
    }
    if (parkedState) {
      for (const deferred of parkedState.deferredCalls) noteRoot(deferred);
      for (const pending of [...parkedState.pendingApprovals, ...parkedState.pendingExternalJobs]) {
        const cont = pending.nestedBatchContinuation;
        if (!cont) continue;
        const index = cont.priorResults.length;
        progress.set(cont.batchCallKey, index);
        metaWrapperCallKeys.add(cont.batchCallKey);
        indexChild(pending, { parentCallKey: cont.batchCallKey, index });
      }
    }
    for (const [key, intent] of intentsByCallKey) {
      const nested = storedCallOrigin(intent, roots, intentsByCallKey);
      if (!nested) continue;
      if (!intent.nested) intentsByCallKey.set(key, { ...intent, nested });
      indexChild(intent, nested);
      const parent = nested.parentCallKey;
      if (nested.index < (progress.get(parent) ?? 0) || metaWrapperCallKeys.has(parent) && pairedRoots.has(parent)) {
        settledCallKeys.add(key);
      }
    }
    for (const settled of settledFactsByCallKey.values()) {
      if (intentsByCallKey.has(settled.callKey)) continue;
      const nested = storedCallOrigin(settled, roots, intentsByCallKey);
      if (nested) indexChild(settled, nested);
    }

    const recordReconstructedUncertain = (
      callKey: string,
      fallbackToolName: string,
      reasonText?: string,
    ): void => {
      if (metaWrapperCallKeys.has(callKey) || unconfirmedKeys.has(callKey)) {
        return;
      }
      const intent = intentsByCallKey.get(callKey);
      const dispFact = dispatchedFactsByCallKey.get(callKey);
      if (intent?.foreground || dispFact?.foreground) return; // Its child owns each unresolved effect.
      const toolName = intent?.toolName ?? dispFact?.toolName ?? fallbackToolName;
      const effectIdempotencyKey = effectKey(runId, intent ?? dispFact ?? { callKey });
      const targetResources = intent?.targetResources ?? dispFact?.targetResources ?? [];
      const reason =
        reasonText && reasonText.length > 0
          ? reasonText
          : `Recovered unconfirmed effect for tool "${toolName}".`;
      unconfirmedKeys.add(callKey);
      unconfirmedEffects.push({
        callKey,
        toolName,
        effectIdempotencyKey,
        targetResources,
        reason,
      });
      forbiddenEffectKeys.add(effectIdempotencyKey);
      this.forbidEffectKey(runId, effectIdempotencyKey);
    };

    for (const s of settlements) {
      if (s.status === "uncertain") {
        recordReconstructedUncertain(s.callKey, s.toolName, extractSettlementText(s));
      }
    }
    for (const s of parkedState?.completedSettlements ?? []) {
      if (s.status === "uncertain") {
        recordReconstructedUncertain(s.callKey, s.toolName, extractSettlementText(s));
      }
    }
    for (const s of settledFactsByCallKey.values()) {
      if (s.status === "uncertain") {
        recordReconstructedUncertain(s.callKey, s.toolName, extractSettlementText(s));
      }
    }
    for (const intent of intentsByCallKey.values()) {
      if (settledCallKeys.has(intent.callKey) && intent.effectOutcome === "uncertain") {
        recordReconstructedUncertain(intent.callKey, intent.toolName);
      }
    }

    const orphanMetaWrappers = parkedState ? [] : [...intentsByCallKey.values()]
      .filter(intent => intent.isMetaWrapper && intent.jobId === undefined && !pairedRoots.has(intent.callKey))
      .sort((a, b) => a.sourceIndex - b.sourceIndex);

    const parkedJobCallKeys = new Set(
      (parkedState?.pendingExternalJobs ?? []).map((j) => j.callKey),
    );
    const parkedApprovalCallKeys = new Set(
      (parkedState?.pendingApprovals ?? []).map((a) => a.callKey),
    );
    const unsettledIntents: ReconstructedDispatchIntent[] = [];
    for (const intent of intentsByCallKey.values()) {
      if (intent.isMetaWrapper === true && intent.jobId === undefined) continue;
      // A closed tool call may already have run when the model stream was
      // interrupted before a turn checkpoint. Preserve its original evidence.
      if (!parkedState && !inFlightTurn && attempts.interruptedAttemptId !== undefined &&
          dispatchedFactsByCallKey.get(intent.callKey)?.attemptId === attempts.interruptedAttemptId &&
          !pairedRoots.has(intent.callKey) && !intent.nested) {
        unsettledIntents.push(intent);
        continue;
      }
      // Even a pure read owns its accepted job until the original result is paired.
      if (!intent.foreground && !requiresJobProbe(intent) && intent.effectClass === "pure_read" && !parkedApprovalCallKeys.has(intent.callKey)) {
        const owner = intent.nested && intentsByCallKey.get(intent.nested.parentCallKey);
        if (!owner || owner.isMetaWrapper || settledCallKeys.has(owner.callKey)) continue;
      }
      if (settledCallKeys.has(intent.callKey)) continue;
      if (!intent.foreground && parkedJobCallKeys.has(intent.callKey)) continue;
      unsettledIntents.push(intent);
    }

    const historicalJobCallKeys = historicalJobOwners(reduced, snap.historicalJobCallKeys);

    if (!snap.closed && !parkedState && !inFlightTurn && !pendingTerminalAfterTurn) {
      for (let i = items.length - 1; i > (openingIndex ?? -1); i--) {
        const item = items[i]!;
        if (item.kind === "user_input") break;
        if (item.kind === "tool_settlement" && item.triggeredTerminateAfterCall === true) {
          pendingTerminalAfterTurn = {
            reason: "terminate_after_call",
            ...(item.terminateCallFailed ? { terminateCallFailed: true } : {}),
          };
          break;
        }
        if (item.kind === "assistant_turn") break;
      }
    }

    return {
      runId,
      openInputId: snap.openInputId ?? runId,
      version: snap.version,
      writerEpoch: snap.writerEpoch,
      closed: snap.closed,
      cancelAccepted: snap.cancelAccepted,
      ...(snap.terminal ? { terminal: snap.terminal } : {}),
      ...(snap.persistedSpec ? { persistedSpec: snap.persistedSpec } : {}),
      ...(snap.parentRunId !== undefined ? { parentRunId: snap.parentRunId } : {}),
      ...(snap.runDeadlineAtMs !== undefined
        ? { runDeadlineAtMs: snap.runDeadlineAtMs }
        : reduced.runDeadlineAtMs !== undefined
          ? { runDeadlineAtMs: reduced.runDeadlineAtMs }
          : {}),
      revokedTools: new Set(reduced.revokedTools),
      allToolsRevoked: reduced.allToolsRevoked,
      items,
      facts,
      settlements,
      unconfirmedEffects,
      ...attempts,
      nextSeq: maxSeq,
      parkedState,
      inFlightTurn,
      pendingTerminalAfterTurn,
      allIntentsByCallKey: intentsByCallKey,
      nestedCalls,
      settledFactsByCallKey,
      orphanMetaWrappers,
      historicalJobCallKeys,
      unsettledIntents,
      budgetIntents,
      bufferedNotifications,
      consumedNotificationIds,
      approvalDecisions: reduced.approvalDecisions,
      forbiddenEffectKeys,
      ...(snap.modelAdmission && { modelAdmission: snap.modelAdmission }),
      unconsumedAcceptedInputs,
    };
  }

  async reconcileUnsettledIntent(input: Parameters<DurableRecoveryOrchestrator["probeIntent"]>[0]): Promise<ReconciledIntentResolution> {
    const result = await this.probeIntent(input);
    return typeof result === "function" ? result() : result;
  }

  private standalone(state: ReconstructedRunState, intent: ReconstructedDispatchIntent) {
    if (intent.nested || intent.sourceIndex !== 0 || intent.isMetaWrapper) return false;
    if (state.pendingTerminalAfterTurn ||
        state.unconfirmedEffects.length || state.nestedCalls?.size || state.settledFactsByCallKey.has(intent.callKey)) return false;
    const turn = state.parkedState ?? state.inFlightTurn;
    if (turn) {
      const calls = turn.assistantBlocks.filter((b): b is ToolCallItem => b.type === "tool_call");
      if (calls.length !== 1 || calls[0]!.callKey !== intent.callKey ||
          !permitsTurnCalls(turn) || state.inFlightTurn && !state.inFlightTurn.mutationsUnlocked)
        return false;
    } else if (state.currentStep > 1 || state.settlements.length) return false;
    const prior = state.allIntentsByCallKey.get(intent.callKey);
    // The low-level single-call host may have opened only an empty journal.
    if (!prior) return !turn && intent.writerEpoch === state.writerEpoch && !state.allIntentsByCallKey.size && !state.facts.some(f =>
      f.type === "tool_dispatched" || f.type === "approval_requested" || f.type === "tool_settled" || f.type === "subrun_spawned");
    return state.allIntentsByCallKey.size === 1 && state.unsettledIntents.length === 1;
  }

  private sameReplaySource(prior: ReconstructedDispatchIntent, intent: ReconstructedDispatchIntent) {
    // A former holder can publish its final stop between reconciliation and
    // claim. The same permit may gain proof, never lose or change identity.
    const sameWriter = prior.writerLiveness === intent.writerLiveness &&
      !!prior.finalCommitEpochFenced === !!intent.finalCommitEpochFenced;
    const confirmedStop = prior.writerLiveness === "terminated_verified";
    return prior.writerEpoch === intent.writerEpoch && prior.dispatchPermit === intent.dispatchPermit &&
      (intent.dispatchVersion === undefined || prior.dispatchVersion === intent.dispatchVersion) &&
      prior.providerCallId === intent.providerCallId && prior.sourceIndex === intent.sourceIndex &&
      prior.nested?.parentCallKey === intent.nested?.parentCallKey && prior.nested?.index === intent.nested?.index &&
      !!prior.isMetaWrapper === !!intent.isMetaWrapper && !prior.foreground && (!prior.terminateAfterCall || intent.terminateAfterCall === true) &&
      !!prior.supportsIdempotentReplay === !!intent.supportsIdempotentReplay &&
      prior.executionMode === intent.executionMode && prior.toolVersion === intent.toolVersion && prior.conflictDomain === intent.conflictDomain &&
      prior.expectedResourceVersion === intent.expectedResourceVersion &&
      prior.approval?.requestId === intent.approval?.requestId && prior.approval?.deadlineMs === intent.approval?.deadlineMs &&
      prior.recoveryAttemptCount === intent.recoveryAttemptCount && prior.effectOutcome === intent.effectOutcome &&
      (sameWriter || confirmedStop) &&
      prior.jobId === undefined && !prior.settledSnapshot && prior.toolName === intent.toolName &&
      prior.argsDigest === intent.argsDigest && computeArgsDigest(prior.args) === computeArgsDigest(intent.args) && prior.effectClass === intent.effectClass &&
      prior.effectIdempotencyKey === intent.effectIdempotencyKey && sameNormalizedResourceKeySet(prior.targetResources, intent.targetResources);
  }

  /** A fresh permit belongs only to the winner of the CAS on the inspected intent. */
  async [scheduledProbe](
    runId: string, epoch: number, source: ReconstructedDispatchIntent, attempt: ReplayAttempt,
    scheduled: boolean, channel: RunCommitChannel | undefined, signal: AbortSignal, shouldAbort: () => boolean,
    initial?: ReconstructedRunState,
  ) {
    const entry = {
      ...replayEntry(attempt.intent), dispatchPermit: attempt.dispatchPermit, recoveryAttemptCount: attempt.nextRecoveryAttemptCount,
      writerLiveness: isEffectWriter(source) ? "alive" as const : "terminated_verified" as const,
      finalCommitEpochFenced: undefined, previousWriterStopped: attempt.previousWriterStopped, confirmOutcome: true as const,
    };
    for (let retry = 0; ; retry++) {
      const state = retry === 0 && initial ? initial : await readWhileActive(signal, () => this.reconstructRunState(runId));
      if (shouldAbort()) return false;
      if (!state || state.closed || state.writerEpoch !== epoch) throw new StaleWriterEpochError(runId, epoch, state?.writerEpoch ?? -1);
      const prior = state.allIntentsByCallKey.get(source.callKey);
      if ((!scheduled && !this.standalone(state, source)) || (prior
        ? !this.sameReplaySource(prior, source) || state.settledFactsByCallKey.has(source.callKey)
        : scheduled)) return false;
      // The low-level single-call API accepts an empty journal. Keep the original
      // writer as well as the new attempt, so a later proof can still distinguish them.
      const claimed = { previousWriterStopped: !!attempt.previousWriterStopped ||
        (prior ?? source).writerLiveness === "terminated_verified" };
      const entries = prior ? [entry] : [replayEntry(source), entry];
      const version = state.version;
      try {
        if (channel) {
          const result = await channel.commitEntries(entries, {
            abortIf: shouldAbort,
            validateAdmission: () => {
              if (channel.writerEpoch !== epoch) throw new StaleWriterEpochError(runId, epoch, channel.writerEpoch);
              // A lagging channel catches up via its normal control-plane merge on conflict.
              if (channel.version > version) throw new VersionConflictError(runId, version, channel.version);
            },
          });
          return result.committed && claimed;
        }
        await this.journal.append(runId, version, epoch, entries);
        return claimed;
      } catch (err) {
        if (err instanceof VersionConflictError && retry < 8) continue;
        if (!channel && !(err instanceof StaleWriterEpochError) &&
          await inspectOutcome(this.journal, runId, { version, epoch, entries }) === "committed") return claimed;
        throw err;
      }
    }
  }

  /** Standalone hosts have no run commit channel. Recheck ownership on every CAS retry. */
  private async appendAtCurrentVersion(
    runId: string, prepare: (state: JournalRunSnapshot) => JournalRecord["entry"] | undefined,
  ): Promise<void | false> {
    for (let retry = 0; retry < 8; retry++) {
      const state = await this.journal.snapshot(runId);
      const entry = state && prepare(state);
      if (!state || !entry) return false;
      const epoch = state.writerEpoch;
      const entries = [entry];
      try {
        await this.journal.append(runId, state.version, epoch, entries);
        return;
      } catch (err) {
        if (err instanceof VersionConflictError || err instanceof StaleWriterEpochError) continue;
        if (await inspectOutcome(this.journal, runId, { version: state.version, epoch, entries }) === "committed") return;
        throw err;
      }
    }
    return false;
  }

  /** Reconcile old effects immediately, return any proposed new execution without starting it. */
  async probeIntent(input: Omit<ToolStartControl, "admitStart" | "isDurableJournal"> & {
    readonly isDurableJournal?: boolean;
    readonly runId: string;
    readonly intent: ReconstructedDispatchIntent;
    readonly firstExecution?: RecoveredExecutionScope;
    readonly toolSpec?: EngineToolSpec;
    readonly reconciliationTool?: EngineToolSpec;
    readonly jobReceipt?: ReconcileResult;
    readonly reconcileUntil?: number;
    readonly notification?: JobConsumption;
    readonly writerEpoch: number;
    readonly cancelAccepted: boolean;
    readonly deadlineExceeded: boolean;
    readonly isCancelAccepted?: () => boolean;
    readonly isDeadlineExceeded?: () => boolean;
    readonly expectedToolVersion?: string;
    readonly frozenToolSnapshot?: FrozenStepToolSnapshot;
    readonly metaToolNames?: ReadonlySet<string>;
    readonly metaBatchWrapperNames?: ReadonlySet<string>;
    readonly approvedTicket?: ApprovalTicketSpec;
    readonly approvedTicketWasEdited?: boolean;
    readonly nextSeq: () => number;
    readonly abortSignal: AbortSignal;
    readonly spillPort?: ArtifactSpillPort;
    readonly onToolProgress?: (callKey: string, delta: string) => void;
    readonly nowMs?: number;
    readonly save?: SaveWriter;
    readonly observe?: (settlement: ToolSettlementItem) => void;
  }, owner?: typeof scheduledProbe): Promise<ProbedIntent> {
    const replay: ReplayExecution = { notification: input.notification };
    const { runId, intent } = input;
    const finish = async (res: ReconciledIntentResolution) => {
      if (replay.superseded) return res;
      const permit = replay.permit;
      const save = input.save ?? (permit === undefined ? undefined :
        (update: WriterUpdate) => this.appendAtCurrentVersion(runId, state =>
          !state.closed && state.writerEpoch === res.intent.writerEpoch &&
          state.recoveredWriters?.[update.callKey]?.dispatchPermit === permit ? update : undefined));
      const jobId = res.parkedJob?.jobId ?? res.intent.jobId;
      const writer = {
        ...(jobId !== undefined ? { jobId } : {}),
        ...(res.parkedJob ? { acceptedJob: acceptedJobBinding(res.parkedJob) } :
          res.intent.acceptedJob ? { acceptedJob: res.intent.acceptedJob } : {}),
        writerLiveness: res.writerVerifiedStopped ? "terminated_verified" as const : "alive" as const,
        ...(res.finalCommitEpochFenced ? { finalCommitEpochFenced: true } : {}),
      };
      const release = async (acknowledged: boolean) => {
        if (res.writerVerifiedStopped) {
          const permit = replay.permit ?? intent.dispatchPermit;
          const version = permit === undefined ? intent.dispatchVersion : undefined;
          this.releaseVerifiedWriterLock(runId, intent.callKey, jobId, permit, version);
          if (!acknowledged || !save) this.recordLateStop(runId, intent.callKey, permit, version);
        }
        await replay.release?.();
      };
      const result = res.settlement;
      if (result) input.observe?.(result);
      if (!result || (intent.settledSnapshot && intent.settledSnapshot.status !== "uncertain")) {
        const acknowledged = await save?.({
          kind: "writer_state_update", callKey: intent.callKey, ...writer, effectOutcome: res.newEffectOutcome,
          ...(result ? { settledSnapshot: result } : {}),
        });
        await release(acknowledged !== false);
        return res;
      }
      const spec = input.frozenToolSnapshot ?? input.reconciliationTool ?? input.toolSpec;
      const settlement = await settleRecovered(result, writer, {
        save, signal: input.abortSignal, port: input.spillPort, limit: spec?.maxOutputBytes,
        deadline: replay.deadline ?? intent.acceptedJob?.deadlineMs, notification: replay.notification,
        release: (_, acknowledged) => release(acknowledged),
      });
      return { ...res, settlement };
    };
    const result = await this.resolveIntent(input, replay, owner === scheduledProbe);
    if (typeof result !== "function") return finish(result);
    let started: Promise<ReconciledIntentResolution> | undefined;
    return (signal?: AbortSignal) => started ??= (async () => {
      try { return await finish(await result(signal)); }
      finally { await replay.release?.(); }
    })();
  }

  private async resolveIntent(
    input: Parameters<DurableRecoveryOrchestrator["probeIntent"]>[0], replay: ReplayExecution, scheduled: boolean,
  ): Promise<ProbedIntent> {
    if (input.intent.foreground) throw new Error("Foreground children require their original binding.");
    const {
      runId,
      intent,
      toolSpec,
      cancelAccepted,
      deadlineExceeded,
      isCancelAccepted,
      isDeadlineExceeded,
      expectedToolVersion,
      frozenToolSnapshot,
      nextSeq,
      abortSignal,
      spillPort,
      onToolProgress,
      firstExecution: executionScope,
    } = input;
    const entryWallMs = Date.now();
    const baseNowMs = input.nowMs ?? entryWallMs;
    const getNowMs =
      input.getNowMs ?? ((): number => baseNowMs + Math.max(0, Date.now() - entryWallMs));
    let effectiveIntent = intent;
    const withTerminateStamp = (res: ReconciledIntentResolution): ReconciledIntentResolution => {
      if (res.action !== "settled" || !res.settlement) {
        return { ...res, intent: effectiveIntent };
      }
      return {
        ...res,
        intent: effectiveIntent,
        settlement: applyCallTerminateBinding(
          res.settlement,
          effectiveIntent.terminateAfterCall === true,
        ),
      };
    };
    const checkCancelled = (): boolean => cancelAccepted || isCancelAccepted?.() === true;
    const checkDeadline = (): boolean => deadlineExceeded || isDeadlineExceeded?.() === true;
    const interruptJob = () => !!(checkCancelled() || checkDeadline() || input.isTerminating?.() ||
      executionScope?.ordinaryChild || input.isToolRevoked?.(intent.toolName));
    const prior = intent.settledSnapshot;
    const knownOutcome = prior && prior.status !== "uncertain" &&
      (intent.effectOutcome === "committed" || intent.effectOutcome === "failed");
    const writerStopped = commitExcluded(intent, input.writerEpoch);
    let rec: ReconcileResult = { state: "unknown", writerStopped: false };
    const candidate = input.reconciliationTool ?? toolSpec;
    const lookup = originalTool(candidate, intent, frozenToolSnapshot);
    if (input.jobReceipt) rec = input.jobReceipt;
    else if (intent.acceptedJob && intent.jobId !== undefined && !candidate?.reconcile) {
      rec = { state: "running", jobId: intent.jobId };
    } else if (!knownOutcome || !writerStopped) {
      rec = await queryEffect(lookup, intent.callKey, intent.jobId, abortSignal.aborted ? input.reconcileUntil : undefined, intent);
    }
    // A result can arrive while the endpoint is answering, including when
    // only the original call key was known at the start of reconciliation.
    const discovered = intent.jobId ?? rec.jobId;
    if (discovered !== undefined && !knownOutcome && !input.jobReceipt && executionScope?.replayChannel) {
      const latest = await jobInspector(executionScope.replayChannel)(intent.callKey, discovered);
      if (latest.kind === "receipt") {
        replay.notification = latest.notification;
        effectiveIntent = { ...effectiveIntent, jobId: discovered };
        rec = { state: "committed", jobId: discovered, outcome: latest.outcome, writerStopped: latest.writerStopped };
      }
    }
    // A failed reattachment cannot revoke control of the original job.
    if (rec.state === "unknown" && intent.acceptedJob && intent.jobId !== undefined && intent.dispatchPermit &&
        shouldStopJob(intent.acceptedJob, getNowMs(), interruptJob()) &&
        this.writerLiveness.acceptedJobForPermit(runId, intent.callKey, intent.dispatchPermit) === intent.jobId)
      rec = { ...rec, state: "running", jobId: intent.jobId };
    const isFencedOrStopped = writerStopped || rec.writerStopped === true ||
      (rec.finalCommitEpochFenced === true && commitExcluded({ ...intent, finalCommitEpochFenced: true }, input.writerEpoch));
    // A proof about the writer can release the lease. It cannot replace a recorded tool result.
    if (knownOutcome && prior) {
      return {
        intent, action: "settled", settlement: applyCallTerminateBinding(
          { ...prior, seq: nextSeq() }, intent.terminateAfterCall === true && prior.executionStarted === true,
        ),
        writerVerifiedStopped: isFencedOrStopped,
        finalCommitEpochFenced: intent.finalCommitEpochFenced === true || rec.finalCommitEpochFenced === true,
        newEffectOutcome: intent.effectOutcome,
      };
    }

    if (rec.state === "committed") {
      const outcome = rec.outcome;
      const settlement: ToolSettlementItem = {
        kind: "tool_settlement",
        seq: nextSeq(),
        callKey: intent.callKey,
        providerCallId: intent.providerCallId,
        toolName: intent.toolName,
        ...completedFields(outcome ?? { kind: "completed", content: `Reconciled committed effect for "${intent.toolName}".` }),
      };
      return withTerminateStamp({
        intent,
        action: "settled",
        settlement,
        writerVerifiedStopped: isFencedOrStopped,
        finalCommitEpochFenced: rec.finalCommitEpochFenced === true,
        newEffectOutcome: effectOutcomeOf(settlement),
      });
    }

    if (
      intent.effectOutcome === "committed" ||
      (intent.effectOutcome === "failed" && intent.writerLiveness === "terminated_verified")
    ) {
      const isFailed = intent.effectOutcome === "failed";
      return withTerminateStamp({
        intent,
        action: "settled",
        settlement: {
              kind: "tool_settlement",
              seq: nextSeq(),
              callKey: intent.callKey,
              providerCallId: intent.providerCallId,
              toolName: intent.toolName,
              status: isFailed ? "error" : "ok",
              content: [
                {
                  type: "text",
                  text: isFailed
                    ? `Recovered verified failed outcome for "${intent.toolName}".`
                    : `Recovered verified committed outcome for "${intent.toolName}".`,
                },
              ],
              isError: isFailed,
            },
        writerVerifiedStopped: isFencedOrStopped,
        finalCommitEpochFenced: rec.finalCommitEpochFenced === true,
        newEffectOutcome: isFailed ? "failed" : "committed",
      });
    }

    if (rec.state === "running" && (rec.jobId ?? intent.jobId) !== undefined) {
      const jobId = intent.jobId ?? rec.jobId!;
      const currentNowMs = getNowMs();
      const original = intent.acceptedJob;
      const jobDeadline = Math.min(original?.deadlineMs ?? rec.deadlineMs ?? currentNowMs + 60_000,
        rec.deadlineMs ?? Infinity);

      const job: ToolAcceptedOutcome = {
        kind: "accepted", jobId, deadlineMs: jobDeadline, ownerEpoch: original?.ownerEpoch ?? intent.writerEpoch,
        targetResources: original?.targetResources ?? intent.targetResources, controlHandle: rec.controlHandle,
      };
      const { callKey, dispatchPermit, dispatchVersion } = intent;
      const shouldStop = shouldStopJob(job, Math.max(Date.now(), currentNowMs), interruptJob());
      const controllerEpoch = job.controlHandle?.cancel ? input.writerEpoch : original?.controllerEpoch;
      const acceptedJob = acceptedJobBinding({ ...job, controllerEpoch });
      if (controllerEpoch === input.writerEpoch && controllerEpoch !== original?.controllerEpoch && input.save) {
        // Record the verified handoff before the new holder can request a stop.
        const committed = await input.save({ kind: "writer_state_update", callKey, jobId, acceptedJob, effectOutcome: "pending" });
        if (committed === false) throw new StaleWriterEpochError(runId, input.writerEpoch,
          await this.journal.getCurrentWriterEpoch?.(runId) ?? input.writerEpoch);
      }
      const onLateStop = () => {
        this.releaseVerifiedWriterLock(runId, callKey, jobId, dispatchPermit, dispatchVersion);
        this.recordLateStop(runId, callKey, dispatchPermit, dispatchVersion);
      };
      const jobStopped = await this.writerLiveness.forRun(runId).retainOrReleaseAcceptedJobLock({
        callKey, outcome: job, dispatchPermit, dispatchVersion, tryCancel: shouldStop, onLateStop, controllerEpoch,
        inspectJob: executionScope?.replayChannel && jobInspector(executionScope.replayChannel),
      });
      const stopped = isFencedOrStopped || jobStopped;
      if (!shouldStop) {
        return {
          intent: effectiveIntent,
          action: "parked_external_job",
          parkedJob: parkJob(effectiveIntent, { ...job, finalCommitEpochFenced: rec.finalCommitEpochFenced }, controllerEpoch),
          writerVerifiedStopped: stopped,
          finalCommitEpochFenced: intent.finalCommitEpochFenced === true || rec.finalCommitEpochFenced === true,
          newEffectOutcome: "pending",
        };
      }

      effectiveIntent = { ...effectiveIntent, jobId, acceptedJob };
      this.forbidEffectKey(runId, intent.effectIdempotencyKey);
      const reason = interruptJob()
        ? `External job "${jobId}" stopped/interrupted after cancel; outcome unconfirmed.`
        : `External job "${jobId}" reached deadline (${jobDeadline}); outcome unconfirmed.`;
      return withTerminateStamp({
        intent,
        action: "settled",
        settlement: {
          kind: "tool_settlement",
          seq: nextSeq(),
          callKey: intent.callKey,
          providerCallId: intent.providerCallId,
          toolName: intent.toolName,
          status: "uncertain",
          content: [{ type: "text", text: reason }],
          isError: true,
        },
        unconfirmed: {
          callKey: intent.callKey,
          toolName: intent.toolName,
          effectIdempotencyKey: intent.effectIdempotencyKey,
          targetResources: intent.targetResources,
          reason,
        },
        writerVerifiedStopped: stopped,
        finalCommitEpochFenced: rec.finalCommitEpochFenced === true,
        newEffectOutcome: "uncertain",
      });
    }

    if (intent.jobId !== undefined) {
      this.forbidEffectKey(runId, intent.effectIdempotencyKey);
      const reason = `External job "${intent.jobId}" for "${intent.toolName}" (${intent.callKey}) could not be reconciled cleanly; zero retries issued.`;
      return withTerminateStamp({
        intent,
        action: "settled",
        settlement: {
          kind: "tool_settlement",
          seq: nextSeq(),
          callKey: intent.callKey,
          providerCallId: intent.providerCallId,
          toolName: intent.toolName,
          status: "uncertain",
          content: [{ type: "text", text: reason }],
          isError: true,
        },
        unconfirmed: {
          callKey: intent.callKey,
          toolName: intent.toolName,
          effectIdempotencyKey: intent.effectIdempotencyKey,
          targetResources: intent.targetResources,
          reason,
        },
        writerVerifiedStopped: isFencedOrStopped,
        finalCommitEpochFenced: rec.finalCommitEpochFenced === true,
        newEffectOutcome: "uncertain",
      });
    }

    const historicalPureRead = intent.effectClass === "pure_read";
    const currentSpecPureRead = (toolSpec?.effectClass ?? "external") === "pure_read";
    const verifiedAbsentEffect = intent.effectOutcome === "pending" && rec.state === "not_started" && isFencedOrStopped &&
      !this.isEffectKeyForbidden(runId,intent.effectIdempotencyKey) && !executionScope?.hasPriorChild;
    const confirmedUnstarted = verifiedAbsentEffect && intent.jobId === undefined && !intent.settledSnapshot &&
      !this.writerLiveness.hasAcceptedJob(runId,intent.callKey);
    const repeatableRead = historicalPureRead && !requiresJobProbe(intent) && !executionScope?.hasPriorChild;
    const noPriorMutation = repeatableRead || verifiedAbsentEffect;
    // Refusing a new execution cannot decide a previous writer's effect.
    const blocked = (block: Omit<StartBlock, "blocked">): ReconciledIntentResolution => {
      const base = {
        kind: "tool_settlement" as const, seq: nextSeq(), callKey: intent.callKey,
        providerCallId: intent.providerCallId, toolName: intent.toolName,
      };
      if (noPriorMutation) return {
        intent: effectiveIntent, action: "settled", settlement: {
          ...base, ...refusedFields(block),
          // A denied replacement proves nothing about whether the original
          // read ran. Only a verified absence can reopen a zero-start window.
          ...(executionScope?.interruptedAttemptId !== undefined && !confirmedUnstarted && { notStartedReason: undefined }),
        },
        writerVerifiedStopped: true, finalCommitEpochFenced: rec.finalCommitEpochFenced === true,
        newEffectOutcome: "failed",
      };
      this.forbidEffectKey(runId, intent.effectIdempotencyKey);
      const reason = `${block.text} Prior effect unconfirmed for "${intent.toolName}" (${intent.callKey}).`;
      return withTerminateStamp({
        intent, action: "settled", settlement: { ...base, status: "uncertain", isError: true, content: [{ type: "text", text: reason }] },
        unconfirmed: { callKey: intent.callKey, toolName: intent.toolName, effectIdempotencyKey: intent.effectIdempotencyKey,
          targetResources: intent.targetResources, reason },
        writerVerifiedStopped: isFencedOrStopped, finalCommitEpochFenced: rec.finalCommitEpochFenced === true,
        newEffectOutcome: "uncertain",
      });
    };
    if (this.isEffectKeyForbidden(runId, intent.effectIdempotencyKey)) return blocked({
      status: "denied", notStartedReason: "effect_key_forbidden", text: "The prior effect key cannot be replayed.",
    });
    const toolVersionMatches = originalTool(toolSpec, intent, frozenToolSnapshot) && verifyLiveToolIntegrity({
      toolName: intent.toolName, spec: toolSpec, frozenSnapshot: frozenToolSnapshot,
      expectedVersion: expectedToolVersion ?? intent.toolVersion, expectedEffectClass: intent.effectClass,
      metaToolNames: input.metaToolNames, metaBatchWrapperNames: input.metaBatchWrapperNames,
    }).ok;
    const argsValidation =
      toolSpec !== undefined ? validateToolArgsObject(intent.args, toolSpec.schema) : { ok: false };
    const eligibleForReplay =
      toolSpec !== undefined &&
      toolSpec.executionMode !== "foreground" &&
      (toolSpec.executionMode === "background_job") === requiresJobProbe(intent) &&
      intent.effectOutcome === "pending" &&
      intent.recoveryAttemptCount === 0 &&
      toolVersionMatches &&
      argsValidation.ok &&
      (verifiedAbsentEffect ||
        (intent.supportsIdempotentReplay === true && toolSpec.supportsIdempotentReplay === true) ||
        (repeatableRead && currentSpecPureRead));

    const writerEpoch = input.writerEpoch;
    if (eligibleForReplay && toolSpec) return async (signal?: AbortSignal) => {
      const approvedTicket = approvalForReplay(intent, input.approvedTicket, input.approvedTicketWasEdited);
      const effects = executionScope?.effects ?? new StepEffects();
      const control = effects.control({
        ...input, getNowMs, isDurableJournal: this.isDurableJournal && input.isDurableJournal !== false,
        admitStart: scheduled ? executionScope?.admitStart ?? this.admitStart : this.admitStart,
        get mutationsLocked() { return input.mutationsLocked; },
        isDispatchFenced: () => checkCancelled() || checkDeadline() || !!input.isDispatchFenced?.() ||
          this.isEffectKeyForbidden(runId, intent.effectIdempotencyKey),
      });
      const blockedByPredecessor = () => effects.blocks(intent, intent.effectClass, intent.targetResources);
      const wait = effects.watch(control, signal ? AbortSignal.any([input.abortSignal, signal]) : input.abortSignal,
        intent.toolName, blockedByPredecessor, toolSpec.timeoutMs);
      const abortSignal = wait.signal;
      wait.limitApproval(approvedTicket);
      const admission = toolAdmission(control, toolSpec, abortSignal, {
        isMetaTool: input.metaToolNames?.has(intent.toolName), readOnlyParent: executionScope?.readOnlyParent,
        ordinaryChild: executionScope?.ordinaryChild,
        blockedByPredecessor, limitApproval: wait.limitApproval,
      });
      try {
        const gate = await admission.prepare({ ...intent, runId, writerEpoch }, { approvedTicket });
        if (gate.blocked) return blocked(gate);
        const initial = scheduled ? undefined : await readWhileActive(abortSignal, () => this.reconstructRunState(runId));
        if (!scheduled && !abortSignal.aborted && (!initial || initial.closed || initial.writerEpoch !== writerEpoch ||
          !this.standalone(initial, intent))) {
          replay.superseded = true;
          return blocked({ status: "denied", notStartedReason: "checkpoint_required",
            text: "Only the whole-step scheduler can start this call." });
        }
        const previousVersion = intent.dispatchPermit === undefined && !historicalPureRead && !isFencedOrStopped
          ? intent.dispatchVersion ?? (await readWhileActive(abortSignal, () => this.journal.read(runId, 0)))?.findLast(r =>
              r.entry.kind === "dispatch_intent" && r.entry.callKey === intent.callKey &&
              r.entry.effectIdempotencyKey === intent.effectIdempotencyKey && r.writerEpoch === intent.writerEpoch)?.version
          : undefined;
        if (!historicalPureRead && !isFencedOrStopped && intent.dispatchPermit === undefined && previousVersion === undefined) {
          return blocked({ notStartedReason: "missing_dispatch_record", status: "denied",
            text: "The prior writer has no retained dispatch record for this call." });
        }
        return await this.withReplayResource(runId, writerEpoch, intent, historicalPureRead && currentSpecPureRead, abortSignal,
          scheduled ? executionScope : { slots: executionScope?.slots }, confirmedUnstarted,
          replay, blocked, async dataLease => {
          const dispatchPermit = randomUUID();
          let invoked = false;
          let result: Parameters<RunWriterLivenessGuard["finishExecution"]>[0];
          try {
            const outcome = await admission.start({
              parentDelegation: executionScope?.bindParent?.(), dataLease,
              onAboutToInvoke: deadline => {
                wait.entered();
                replay.deadline = deadline;
                invoked = true;
              },
              runId, writerEpoch, args: intent.args, callKey: intent.callKey, dispatchPermit,
              effectIdempotencyKey: intent.effectIdempotencyKey, expectedResourceVersion: intent.expectedResourceVersion,
              spillPort, onToolProgress,
            }, {
              argsDigest: intent.argsDigest, targetResources: intent.targetResources, conflictDomain: intent.conflictDomain,
              terminateAfterCall: intent.terminateAfterCall || gate.authorization.terminateAfterCall, approvedTicket,
            }, async (decision, shouldAbort) => {
              if (shouldAbort() || writerEpoch !== input.writerEpoch) return false;
              effectiveIntent = {
                ...intent,
                ...(decision.effectiveApprovalTicket ? { approval: dispatchApproval(decision.effectiveApprovalTicket) } : {}),
                ...(decision.terminateAfterCall ? { terminateAfterCall: true } : {}),
                ...(decision.expectedResourceVersion !== undefined ? { expectedResourceVersion: decision.expectedResourceVersion } : {}),
              };
              const attempt: ReplayAttempt = {
                dispatchPermit, nextRecoveryAttemptCount: intent.recoveryAttemptCount + 1,
                ...(isFencedOrStopped && intent.writerLiveness !== "terminated_verified"
                  ? { previousWriterStopped: true } : {}),
                intent: effectiveIntent,
              };
              const claimed = await this[scheduledProbe](runId, writerEpoch, intent, attempt, scheduled,
                scheduled ? executionScope?.replayChannel : undefined, abortSignal, shouldAbort, initial);
              if (!claimed) {
                if (shouldAbort()) return false;
                replay.superseded = true;
                throw new ExecutionStartRefusedError("checkpoint_required", "denied", "The recorded call is no longer eligible for this replay.");
              }
              replay.permit = dispatchPermit;
              effectiveIntent = { ...effectiveIntent, writerEpoch, dispatchPermit, dispatchVersion: undefined,
                recoveryAttemptCount: attempt.nextRecoveryAttemptCount, writerLiveness: historicalPureRead ? "terminated_verified" : "alive",
                finalCommitEpochFenced: undefined };
              if (!confirmedUnstarted) {
                this.markLocalWriterActive(runId, intent.callKey);
                replay.marked = true;
              }
              const dispatch = { dispatchPermit, previousPermit: intent.dispatchPermit, previousVersion,
                previousWriterStopped: claimed.previousWriterStopped || historicalPureRead };
              const owner = this.registry.heldLocksByWriterKey.get(writerKey(runId, intent.callKey));
              owner?.tracker.beginRecoveryExecution(runId, intent.callKey, confirmedUnstarted, dispatch);
              if (owner?.tracker !== this.writerLiveness)
                this.writerLiveness.beginRecoveryExecution(runId, intent.callKey, confirmedUnstarted, dispatch);
            });
            if (outcome.kind !== "accepted" && outcome.kind !== "completed")
              throw new Error("A replay cannot delegate to a new child.");
            result = outcome;
          } catch (error) {
            if (!invoked && abortSignal.reason instanceof ExecutionStartRefusedError) error = abortSignal.reason;
            if (!invoked && !(error instanceof ExecutionStartRefusedError)) {
              if (replay.permit !== undefined) this.recordLateStop(runId, intent.callKey, replay.permit);
              throw error;
            }
            if (replay.permit === undefined && error instanceof ExecutionStartRefusedError)
              return blocked({ notStartedReason: error.reason, status: error.status, text: error.message });
            result = { kind: "rejected", error };
          }
          const onLateStop = () => {
            this.releaseVerifiedWriterLock(runId, intent.callKey, undefined, dispatchPermit);
            if (!historicalPureRead) this.recordLateStop(runId, intent.callKey, dispatchPermit);
          };
          const decision = this.writerLiveness.forRun(runId).finishExecution(result, {
            callKey: intent.callKey, dispatchPermit, invoked, writer: !historicalPureRead, executionMode: intent.executionMode,
            inspectJob: executionScope?.replayChannel && jobInspector(executionScope.replayChannel),
            writerEpoch, targetResources: intent.targetResources,
            priorEffectUnknown: !noPriorMutation,
            aborted: abortSignal.aborted, peerTerminated: input.isTerminating?.() && !effectiveIntent.terminateAfterCall,
            tryCancel: () => abortSignal.aborted || interruptJob(),
            onLateStop,
          });
          const { callKey, providerCallId, toolName, effectIdempotencyKey, targetResources } = intent;
          if (decision.kind === "accepted") {
            const { outcome } = decision;
            if (executionScope?.ordinaryChild) {
              const reason = `Nested job "${outcome.jobId}" has no resumable batch. Its effect is unconfirmed.`;
              this.forbidEffectKey(runId, effectIdempotencyKey);
              effectiveIntent = { ...effectiveIntent, jobId: outcome.jobId, acceptedJob: acceptedJobBinding(outcome, targetResources) };
              return withTerminateStamp({
                intent, action: "settled", settlement: { kind: "tool_settlement", seq: nextSeq(), callKey, providerCallId, toolName,
                  status: "uncertain", isError: true, content: [{ type: "text", text: reason }] },
                unconfirmed: { callKey, toolName, effectIdempotencyKey, targetResources, reason },
                writerVerifiedStopped: await decision.stopped, finalCommitEpochFenced: outcome.finalCommitEpochFenced === true,
                newEffectOutcome: "uncertain",
              });
            }
            return {
              intent: effectiveIntent, action: "parked_external_job",
              parkedJob: parkJob(effectiveIntent, outcome, outcome.controlHandle?.cancel ? writerEpoch : undefined),
              writerVerifiedStopped: await decision.stopped, finalCommitEpochFenced: outcome.finalCommitEpochFenced === true,
              newEffectOutcome: "pending",
            };
          }
          const settlement: ToolSettlementItem = {
            kind: "tool_settlement", seq: nextSeq(), callKey, providerCallId, toolName,
            ...(intent.nested ? { nested: intent.nested } : {}), ...decision.fields,
          };
          const uncertain = settlement.status === "uncertain";
          if (uncertain) this.forbidEffectKey(runId, effectIdempotencyKey);
          const res: ReconciledIntentResolution = {
            intent: effectiveIntent, action: "settled", settlement,
            ...(uncertain ? { unconfirmed: { callKey, toolName, effectIdempotencyKey, targetResources,
              reason: `Effect unconfirmed after recovery of "${toolName}" (${callKey}).` } } : {}),
            writerVerifiedStopped: decision.writerStopped, finalCommitEpochFenced: false,
            newEffectOutcome: effectOutcomeOf(settlement),
          };
          return settlement.executionStarted || uncertain ? withTerminateStamp(res) : res;
        });
      } finally {
        wait.release();
      }
    };

    this.forbidEffectKey(runId, intent.effectIdempotencyKey);
    const reason = !toolVersionMatches
      ? `Tool "${intent.toolName}" version changed during recovery; zero retries issued.`
      : intent.recoveryAttemptCount >= 1
        ? `Recovery retry budget exhausted for "${intent.toolName}" (${intent.callKey}); zero further retries issued.`
        : `Unreconciled effect for "${intent.toolName}" (${intent.callKey}) after restart; zero retries issued.`;
    return withTerminateStamp({
      intent,
      action: "settled",
      settlement: {
        kind: "tool_settlement",
        seq: nextSeq(),
        callKey: intent.callKey,
        providerCallId: intent.providerCallId,
        toolName: intent.toolName,
        status: "uncertain",
        content: [{ type: "text", text: reason }],
        isError: true,
      },
      unconfirmed: {
        callKey: intent.callKey,
        toolName: intent.toolName,
        effectIdempotencyKey: intent.effectIdempotencyKey,
        targetResources: intent.targetResources,
        reason,
      },
      writerVerifiedStopped: isFencedOrStopped,
      finalCommitEpochFenced: rec.finalCommitEpochFenced === true,
      newEffectOutcome: "uncertain",
    });
  }
}

export interface ConsumedNotificationRecord {
  readonly slot: NotificationSlotTarget;
  readonly commandId?: string;
  readonly approval?: Extract<JournalRecord["entry"], { kind: "notification_consumed" }>["approval"];
}

export type CheckpointResumeResult =
  | { readonly kind: "nothing_pending" }
  | { readonly kind: "pending_terminal"; readonly pending: DurablePendingTerminalAfterTurn }
  | {
      readonly kind: "turn";
      readonly turn?: DurableTurnHeader;
      readonly outcome: TurnProgress["outcome"];
      readonly consumedNotifications: readonly ConsumedNotificationRecord[];
      readonly writerUpdates: readonly Extract<JournalRecord["entry"], { readonly kind: "writer_state_update" }>[];
      readonly extraFactEvents: readonly FactEvent[];
    };

export interface RecoveryFailureMaterialization {
  readonly batchPlans?: ReadonlyMap<string, NestedBatchPlan>;
  readonly parkedState: DurableParkedRunState;
  readonly extraEntries: readonly JournalRecord["entry"][];
  readonly consumedCommandIds: readonly string[];
  readonly failingCallKey?: string;
  readonly verifiedTerminatedJobCallKeys?: ReadonlySet<string>;
}

export async function resumeDurableCheckpoint(input: {
  readonly failure?: { cause: unknown };
  readonly admitStart?: AdmitStart;
  readonly tryAcquireExecutionSlot?: JournalPort["tryAcquireExecutionSlot"];
  readonly foreground?: ForegroundPort;
  readonly orchestrator: DurableRecoveryOrchestrator;
  readonly runId: string;
  readonly reconstructed: ReconstructedRunState;
  readonly writerEpoch: number;
  readonly catalogByName: ReadonlyMap<string, EngineToolSpec>;
  readonly checkpointBindings?: ReadonlyMap<string, EngineToolSpec>;
  readonly metaToolNames?: ReadonlySet<string>;
  readonly metaBatchWrapperNames?: ReadonlySet<string>;
  readonly policyGate: PolicyGate;
  readonly lockCoordinator: ResourceLockCoordinator;
  readonly executionSlots?: ExecutionSlotLimiter;
  readonly getLiveToolSpec?: (name: string) => EngineToolSpec | undefined;
  readonly isDurableJournal?: boolean;
  readonly isCancelPending?: () => boolean;
  readonly waitForPendingCancel?: () => Promise<void>;
  readonly bindOrdinaryParent?: (identity:{callKey:string;providerCallId:string;sourceIndex:number},
    observer: import("./scheduler.js").NestedRecoveryObserver) =>
    ReturnType<import("./scheduler.js").CausalToolScheduler["bindNestedCalls"]>;
  readonly writerLivenessGuard: RunWriterLivenessGuard;
  readonly isCancelAccepted: () => boolean;
  readonly isDeadlineExceeded: () => boolean;
  readonly getDeadlineAtMs?: () => number | undefined;
  readonly isToolRevoked: (toolName: string) => boolean;
  readonly onRevocation?: (check: () => void) => () => void;
  readonly nextSeq: () => number;
  readonly abortSignal: AbortSignal;
  readonly spillPort?: ArtifactSpillPort;
  readonly onToolProgress?: (callKey: string, delta: string) => void;
  readonly persistBatchPlan?: (callKey: string, plan: NestedBatchPlan, incremental?: true) => Promise<void>;
  readonly commitDispatchIntent: (
    entry: Extract<JournalRecord["entry"], { readonly kind: "dispatch_intent" }>,
    fact: FactEvent,
    extraEntries?: readonly JournalRecord["entry"][],
  ) => Promise<void>;
  readonly replayChannel?: RunCommitChannel;
  readonly isDispatchFenced?: ToolStartControl["isDispatchFenced"];
  readonly isDurabilityBlocked?: ToolStartControl["isDurabilityBlocked"];
  readonly isTerminating?: ToolStartControl["isTerminating"];
  readonly usageLimit?: ToolStartControl["usageLimit"];
  readonly mutationsLocked?: boolean;
  readonly commitPostCallOutcome?: (entries: readonly JournalRecord["entry"][]) => Promise<void | false>;
  readonly onFailureStateSnapshot?: (getter: () => RecoveryFailureMaterialization) => void;
  readonly isGovernanceAuthorityMissing?: () => boolean;
  readonly isHardBudgetExceeded?: () => boolean;
  readonly nowMs?: number;
}): Promise<CheckpointResumeResult> {
  const {
    orchestrator,
    runId,
    reconstructed,
    catalogByName,
    metaToolNames,
    metaBatchWrapperNames,
    policyGate,
    lockCoordinator,
    writerLivenessGuard,
    isCancelAccepted,
    isDeadlineExceeded,
    isGovernanceAuthorityMissing,
    isHardBudgetExceeded,
    isToolRevoked,
    nextSeq,
    abortSignal,
    spillPort,
    onToolProgress,
    commitDispatchIntent,
    commitPostCallOutcome,
    onFailureStateSnapshot,
  } = input;
  const entryWallMs = Date.now();
  const baseNowMs = input.nowMs ?? entryWallMs;
  const getNowMs = (): number => baseNowMs + Math.max(0, Date.now() - entryWallMs);
  const parked = reconstructed.parkedState;
  const inFlight = parked ? null : reconstructed.inFlightTurn;
  const pendingTerm = reconstructed.pendingTerminalAfterTurn;
  const unsettled = reconstructed.unsettledIntents;
  const orphanMetaWrappers = reconstructed.orphanMetaWrappers ?? [];

  if (!parked && !inFlight && unsettled.length === 0 && orphanMetaWrappers.length === 0) {
    return pendingTerm ? { kind: "pending_terminal", pending: pendingTerm } : { kind: "nothing_pending" };
  }

  const activeStepToolSnapshots = parked?.stepToolSnapshots ?? inFlight?.stepToolSnapshots;
  const reconciliationTool = (name: string) => {
    const prior = input.checkpointBindings?.get(name);
    return prior?.reconcile ? prior : catalogByName.get(name);
  };
  let observedHardBudgetExceeded =
    parked?.hardBudgetExceededAfterSettle === true ||
    inFlight?.hardBudgetExceededAfterSettle === true;
  const checkHardBudgetExceeded = (): boolean => {
    if (observedHardBudgetExceeded) return true;
    if (isHardBudgetExceeded?.() === true) {
      observedHardBudgetExceeded = true;
      return true;
    }
    return false;
  };
  const knownLeafSettlements = new Map(reconstructed.settledFactsByCallKey);

  const consumedNotifications: ConsumedNotificationRecord[] = [];
  const consumedSlotKeySet = new Set<string>(reconstructed.consumedNotificationIds);
  const recordConsumedNotification = (slot: NotificationSlotTarget, commandId?: string, approval?: ConsumedNotificationRecord["approval"]): void => {
    const slotKey = encodeNotificationSlotKey(slot);
    if (!consumedSlotKeySet.has(slotKey)) {
      consumedSlotKeySet.add(slotKey);
      consumedNotifications.push({
        slot,
        ...(commandId !== undefined ? { commandId } : {}),
        ...(approval ? { approval } : {}),
      });
    }
  };
  const writerUpdates: Extract<JournalRecord["entry"], { readonly kind: "writer_state_update" }>[] =
    [];
  const verifiedTerminatedJobCallKeys = new Set<string>();
  const recordWriterUpdate = async (
    wsu: Extract<JournalRecord["entry"], { readonly kind: "writer_state_update" }>,
    notification?: JobConsumption,
  ): Promise<void | false> => {
    if (wsu.writerLiveness === "terminated_verified") {
      verifiedTerminatedJobCallKeys.add(wsu.callKey);
    }
    if (commitPostCallOutcome) return commitPostCallOutcome(notification ? [wsu, notification] : [wsu]);
    if (notification?.slot) recordConsumedNotification(notification.slot, notification.commandId);
    writerUpdates.push(wsu);
  };
  const outputOptions = (name: string, deadline?: number) => ({
    signal: abortSignal, port: spillPort, save: recordWriterUpdate,
    deadline: Math.min(deadline ?? Infinity, reconstructed.runDeadlineAtMs ?? Infinity),
    limit: (activeStepToolSnapshots?.[name] ?? reconciliationTool(name))?.maxOutputBytes,
  });
  async function recordAcceptedJob(
    base: Omit<DurableParkedExternalJobRecord, "jobId" | "ownerEpoch" | "deadlineMs">,
    outcome: ToolAcceptedOutcome, dispatchPermit: string,
  ): Promise<DurableParkedExternalJobRecord> {
    const job = parkJob(base, outcome, outcome.controlHandle?.cancel ? input.writerEpoch : undefined);
    const verified = await writerLivenessGuard.retainOrReleaseAcceptedJobLock({
      callKey: base.callKey, dispatchPermit, outcome,
      controllerEpoch: job.controllerEpoch, inspectJob: input.replayChannel && jobInspector(input.replayChannel),
      tryCancel: shouldStopJob(outcome, getNowMs(), isCancelAccepted() || isDeadlineExceeded() || isToolRevoked(base.toolName)),
    });

    await recordWriterUpdate({
      kind: "writer_state_update", callKey: base.callKey, jobId: outcome.jobId,
      acceptedJob: acceptedJobBinding(job), effectOutcome: "pending",
      writerLiveness: verified ? "terminated_verified" : "alive", finalCommitEpochFenced: outcome.finalCommitEpochFenced,
    });
    return job;
  }

  const extraFactEvents: FactEvent[] = [];
  const settlements: ToolSettlementItem[] = parked ? [...parked.completedSettlements] : [];
  const handledCallKeys = new Set<string>(settlements.map((s) => s.callKey));
  const unconfirmedEffects: UnconfirmedEffectRecord[] = [];
  const unconfirmedCallKeys = new Set<string>(
    (parked?.unconfirmedEffects ?? []).map((u) => u.callKey),
  );
  const addUnconfirmed = (u: UnconfirmedEffectRecord): void => {
    if (!unconfirmedCallKeys.has(u.callKey)) {
      unconfirmedCallKeys.add(u.callKey);
      unconfirmedEffects.push(u);
    }
  };
  const stillPendingApprovals: DurableParkedApprovalRecord[] = [];
  const stillPendingJobs: DurableParkedExternalJobRecord[] = [];

  const recoveredCallsForOrphanTurn: ToolCallItem[] = [];
  const batchPlans = new Map<string, NestedBatchPlan>();
  for (const intent of reconstructed.allIntentsByCallKey.values()) {
    if (intent.batchPlan) batchPlans.set(intent.callKey, intent.batchPlan);
  }
  const unreconciledIntentMap = new Map<string, ReconstructedDispatchIntent>(
    unsettled.map((i) => [i.callKey, i]),
  );
  const pendingApprovalMap = new Map<string, DurableParkedApprovalRecord>(
    (parked?.pendingApprovals ?? []).map((a) => [a.callKey, a]),
  );
  const pendingJobMap = new Map<string, DurableParkedExternalJobRecord>(
    (parked?.pendingExternalJobs ?? []).map((j) => [j.callKey, j]),
  );
  // A job is the original in-flight call with a fixed external owner. It never gets a second start.
  for (const job of pendingJobMap.values()) {
    const original = reconstructed.allIntentsByCallKey.get(job.callKey);
    if (job.foregroundChildId !== undefined) {
      if (!original?.foreground && !handledCallKeys.has(job.callKey)) throw new Error("Missing foreground dispatch for a parked child.");
      continue;
    }
    if (original?.jobId !== undefined && original.jobId !== job.jobId) throw new Error("Conflicting external job identities.");
    const earlier = original?.acceptedJob;
    const acceptedJob = acceptedJobBinding(earlier ?? job);
    acceptedJob.deadlineMs = Math.min(acceptedJob.deadlineMs, job.deadlineMs);
    const prior = knownLeafSettlements.get(job.callKey) ?? original?.settledSnapshot;
    unreconciledIntentMap.set(job.callKey, {
      effectClass: "external", argsDigest: "", args: {}, recoveryAttemptCount: 0,
      writerLiveness: "alive", effectOutcome: "pending",
      ...original, callKey: job.callKey, providerCallId: job.providerCallId, sourceIndex: job.sourceIndex,
      toolName: job.toolName, effectIdempotencyKey: job.effectIdempotencyKey, conflictDomain: job.conflictDomain,
      targetResources: acceptedJob.targetResources, jobId: job.jobId, writerEpoch: acceptedJob.ownerEpoch, acceptedJob,
      finalCommitEpochFenced: job.finalCommitEpochFenced || original?.finalCommitEpochFenced,
      terminateAfterCall: job.terminateAfterCall || original?.terminateAfterCall,
      ...(prior ? { settledSnapshot: prior, effectOutcome: effectOutcomeOf(prior) } : {}),
    });
  }
  const foregroundChildren = new Map<string, string>();
  for (const fact of reconstructed.facts) {
    if (fact.type !== "subrun_spawned" || fact.parentCallKey === undefined) continue;
    const prior = foregroundChildren.get(fact.parentCallKey);
    if (prior !== undefined && prior !== fact.childRunId) throw new Error("Conflicting foreground child bindings.");
    foregroundChildren.set(fact.parentCallKey, fact.childRunId);
  }
  const pendingDeferredMap = new Map<string, DurableParkedDependentCallRecord>(
    (parked?.deferredCalls ?? []).map((d) => [d.callKey, d]),
  );
  let failingCallKey: string | undefined;
  const effects = new StepEffects();
  const nestedCalls = reconstructed.nestedCalls ?? new Map<string, ReadonlyMap<number, CallIdentity>>();
  const activeCalls = new Set((parked ?? inFlight)?.assistantBlocks
    .filter((block): block is ToolCallItem => block.type === "tool_call").map(block => block.callKey));
  if (!parked && !inFlight) {
    for (const intent of [...unsettled, ...orphanMetaWrappers]) activeCalls.add(intent.callKey);
  }
  for (const key of activeCalls) {
    for (const child of nestedCalls.get(key)?.values() ?? []) activeCalls.add(child.callKey);
  }
  const observeSettlement = (settlement: ToolSettlementItem): void => {
    const nested = settlement.nested ?? reconstructed.allIntentsByCallKey.get(settlement.callKey)?.nested;
    effects.observe(nested ? { ...settlement, nested } : settlement);
    if (settlement.status !== "uncertain" || settlement.isMetaWrapper) return;
    const key = settlement.callKey;
    const intent = reconstructed.allIntentsByCallKey.get(key);
    // A delegation describes the allowed scope. Only its child can identify the actual writers.
    if (intent?.foreground || foregroundChildren.has(key)) return;
    const job = pendingJobMap.get(key);
    const position = intent ?? job ?? (parked ?? inFlight)?.assistantBlocks.find(
      (block): block is ToolCallItem => block.type === "tool_call" && block.callKey === key);
    if (position) effects.unconfirmed(position, {
      callKey: key, targetResources: job?.targetResources ?? intent?.targetResources ?? [],
    });
  };
  for (const result of settlements) observeSettlement(result);
  for (const key of activeCalls) {
    const intent = reconstructed.allIntentsByCallKey.get(key);
    const known = knownLeafSettlements.get(key) ?? intent?.settledSnapshot;
    if (known) observeSettlement(applyCallTerminateBinding(known,
      intent?.terminateAfterCall === true && known.executionStarted === true));
  }

  const announce = (settlement: ToolSettlementItem) => {
    const event: FactEvent = { channel: "fact", runId, seq: nextSeq(), version: 0, type: "tool_settled", settlement };
    if (commitPostCallOutcome) return commitPostCallOutcome([{ kind: "fact", event }]).then(() => undefined);
    extraFactEvents.push(event);
  };
  const emitNestedLeafFact = (leaf: ToolSettlementItem) => {
    observeSettlement(leaf);
    if (knownLeafSettlements.has(leaf.callKey)) return;
    const nested = reconstructed.allIntentsByCallKey.get(leaf.callKey)?.nested;
    const settlement = nested && !leaf.nested ? { ...leaf, nested } : leaf;
    knownLeafSettlements.set(leaf.callKey, settlement);
    return announce(settlement);
  };

  const parkedApprovalByCallKey = new Map(pendingApprovalMap);

  const nestedContinuationByBatchCallKey = new Map<string, DurableNestedBatchContinuation>();
  for (const pending of [...pendingApprovalMap.values(), ...pendingJobMap.values()]) {
    const cont = pending.nestedBatchContinuation;
    if (cont) nestedContinuationByBatchCallKey.set(cont.batchCallKey, cont);
  }

  const batchParent = (cont: DurableNestedBatchContinuation) =>
    ({ callKey: cont.batchCallKey, providerCallId: cont.batchProviderCallId });
  function restoredChild(parent: CallIdentity, index: number): CallIdentity {
    const recorded = nestedCalls.get(parent.callKey)?.get(index);
    if (recorded) return recorded;
    const child = nestedCall(parent, index);
    if (activeCalls.has(child.callKey) || reconstructed.allIntentsByCallKey.has(child.callKey)) {
      throw new Error("Ambiguous legacy call identity: " + child.callKey);
    }
    return child;
  }

  const unhandledOrphanWrappers = new Map<string, ReconstructedDispatchIntent>(
    orphanMetaWrappers.map((w) => [w.callKey, w]),
  );
  for (const def of parked?.deferredCalls ?? []) {
    const persisted = reconstructed.allIntentsByCallKey.get(def.callKey);
    if (def.isMetaWrapper && persisted && !handledCallKeys.has(def.callKey)) {
      unhandledOrphanWrappers.set(def.callKey, persisted);
    }
  }
  for (const app of parked?.pendingApprovals ?? []) {
    if (
      app.isMetaWrapper === true &&
      !app.nestedBatchContinuation &&
      !handledCallKeys.has(app.callKey)
    ) {
      const persistedWrapper = reconstructed.allIntentsByCallKey.get(app.callKey);
      if (persistedWrapper) {
        unhandledOrphanWrappers.set(app.callKey, persistedWrapper);
      }
    }
  }

  const bindParent = (identity: { callKey: string; providerCallId: string; sourceIndex: number }) =>
    (input.bindOrdinaryParent ?? ((parent, observer) => scheduler.bindNestedCalls({
      identity: parent, sourceIndex: parent.sourceIndex, nextNestedItemIndex: 0, isMetaBatchWrapper: false,
    }, observer)))(identity, {
      unconfirmed: addUnconfirmed,
      settled: observeSettlement,
      recover(child, name, args) {
        const key = child.callKey;
        const intent = reconstructed.allIntentsByCallKey.get(key);
        const approval = pendingApprovalMap.get(key);
        const job = stillPendingJobs.find(record => record.callKey === key) ?? pendingJobMap.get(key);
        const deferred = pendingDeferredMap.get(key);
        const result = knownLeafSettlements.get(key) ?? intent?.settledSnapshot;
        if (!intent && !approval && !job && !deferred && !result) return undefined;
        const original = intent ?? approval ?? deferred;
        if (!original || original.argsDigest !== computeArgsDigest(args) ||
          [original, approval, job, deferred, result].some(record => record &&
            (record.providerCallId !== child.providerCallId || record.toolName !== name ||
              ("sourceIndex" in record && record.sourceIndex !== identity.sourceIndex)))) {
          throw new Error("Recovered nested call differs from its recorded identity: " + key);
        }
        if (result) {
          emitNestedLeafFact(result);
          return { kind: "settled", settlement: result };
        }
        if (job) return { kind: "parked_external_job", record: job };
        if (approval) return { kind: "parked_approval", ticket: approval.ticket, record: approval };
        throw new Error("Recovered nested call has no resolved outcome: " + key);
      },
    });
  const executionSlots = input.executionSlots ?? new ExecutionSlotLimiter(reconstructed.persistedSpec?.limits?.maxConcurrentTools);
  const executionScopeFor = (intent: ReconstructedDispatchIntent): RecoveredExecutionScope => ({
    interruptedAttemptId: reconstructed.interruptedAttemptId,
    replayChannel: input.replayChannel,
    slots: executionSlots, effects,
    admitStart: input.admitStart, tryAcquireExecutionSlot: input.tryAcquireExecutionSlot,
    hasPriorChild: nestedCalls.has(intent.callKey),
    ordinaryChild: !!intent.nested && !reconstructed.allIntentsByCallKey.get(intent.nested.parentCallKey)?.isMetaWrapper,
    readOnlyParent: intent.nested !== undefined && reconstructed.allIntentsByCallKey.get(intent.nested.parentCallKey)?.effectClass === "pure_read",
    ...(!intent.nested && !intent.isMetaWrapper
      ? { bindParent: () => bindParent(intent) }
      : {}),
  });

  const reconciledNestedByCallKey = new Map<string, ReconciledIntentResolution>();
  function nestedEvidence(parent: CallIdentity, index: number) {
    const id = restoredChild(parent, index);
    const intent = reconstructed.allIntentsByCallKey.get(id.callKey);
    const prior = knownLeafSettlements.get(id.callKey) ?? intent?.settledSnapshot;
    const reconciled = reconciledNestedByCallKey.get(id.callKey);
    return { id, prior, reconciled, intent, settled: prior ?? reconciled?.settlement,
      consume() { reconciledNestedByCallKey.delete(id.callKey); } };
  }
  const pendingNestedContinuations = new Map<string, {
    readonly cont: DurableNestedBatchContinuation;
    readonly firstRes: ReconciledIntentResolution;
  }>();

  const turn = parked ?? inFlight;
  const turnHeader = (orphanCalls: readonly ToolCallItem[]): DurableTurnHeader => turn ?? {
    step: Math.max(1, reconstructed.currentStep), attemptId: reconstructed.interruptedAttemptId ?? `${runId}:recovered`,
    lastAssistantText: reconstructed.lastAssistantText, origin: resolveRecoveredOrigin(reconstructed),
    stopReason: "interrupted" as const, assistantBlocks: orphanCalls,
  };

  const knownSettlement = (key: string) => knownLeafSettlements.get(key) ??
    reconstructed.allIntentsByCallKey.get(key)?.settledSnapshot;
  // A crash may precede canonical pairing or parking even though the result itself is durable.
  for (const call of turn?.assistantBlocks ?? []) {
    if (call.type !== "tool_call" || handledCallKeys.has(call.callKey) || unreconciledIntentMap.has(call.callKey)) continue;
    const known = knownSettlement(call.callKey);
    if (!known) continue;
    settlements.push(known);
    observeSettlement(known);
    handledCallKeys.add(call.callKey);
  }

  onFailureStateSnapshot?.(() => {
    // Preserve only evidence that hasn't reached the scheduler yet. Pending
    // approvals, jobs and unstarted calls go back through its normal stop pass.
    const byKey = <T extends { callKey: string }>(rows: Iterable<T>) =>
      new Map(Array.from(rows, row => [row.callKey, row] as const));
    const unknown = byKey([...(parked?.unconfirmedEffects ?? []), ...unconfirmedEffects]);
    const known = byKey(settlements);
    const orphan = byKey(recoveredCallsForOrphanTurn);
    const updates = [...writerUpdates];
    const jobs = byKey([...pendingJobMap.values(), ...stillPendingJobs]);
    const approvals = byKey([...pendingApprovalMap.values(), ...stillPendingApprovals]);
    const rememberRoot = (intent: ReconstructedDispatchIntent) => {
      if (turn || intent.nested || orphan.has(intent.callKey)) return;
      orphan.set(intent.callKey, {
        type: "tool_call", callKey: intent.callKey, providerCallId: intent.providerCallId,
        sourceIndex: intent.sourceIndex, name: intent.toolName, args: intent.args,
        argsDigest: intent.argsDigest, effectIdempotencyKey: intent.effectIdempotencyKey,
        ...(intent.isMetaWrapper && { isMetaWrapper: true }),
      });
    };
    const rememberBatch = (parent: CallIdentity, name: string, results: NestedBatchItemResult[], remaining: NestedBatchPlan) => {
      if (known.has(parent.callKey)) return;
      for (const entry of remaining) {
        const prior = nestedEvidence(parent, results.length).settled;
        results.push(prior ? toNestedBatchItemResult(entry.name, prior)
          : { name: entry.name, status: "cancelled", output: "Cancelled before dispatch due to infrastructure failure.",
            notStartedReason: "cancelled_before_dispatch" });
      }
      known.set(parent.callKey, buildNestedBatchWrapperSettlement({
        seq: 0, callKey: parent.callKey, providerCallId: parent.providerCallId, batchToolName: name,
        results, forceFailedStatus: true,
      }).settlement);
    };
    for (const { cont, firstRes } of pendingNestedContinuations.values()) {
      if (firstRes.parkedJob) jobs.set(firstRes.parkedJob.callKey, { ...firstRes.parkedJob, nestedBatchContinuation: cont });
      else if (firstRes.settlement) rememberBatch(batchParent(cont), cont.batchToolName, [
        ...cont.priorResults, toNestedBatchItemResult(firstRes.settlement.toolName, firstRes.settlement),
      ], cont.remainingCalls);
    }
    for (const intent of unreconciledIntentMap.values()) {
      const { callKey, toolName, effectIdempotencyKey, targetResources, jobId, finalCommitEpochFenced } = intent;
      rememberRoot(intent);
      if (intent.foreground || jobs.has(callKey) || unknown.has(callKey) || known.has(callKey)) continue;
      const prior = knownSettlement(callKey);
      if (prior) {
        if (!intent.nested) known.set(callKey, prior);
        continue;
      }
      const reason = 'Could not confirm the prior effect of "' + toolName + '" before recovery failed.';
      unknown.set(callKey, { callKey, toolName, effectIdempotencyKey, targetResources, reason });
      updates.push({
        kind: "writer_state_update", callKey, jobId, effectOutcome: "uncertain", finalCommitEpochFenced,
        writerLiveness: intent.writerLiveness,
      });
      const cont = parkedApprovalByCallKey.get(callKey)?.nestedBatchContinuation ??
        (intent.nested && nestedContinuationByBatchCallKey.get(intent.nested.parentCallKey));
      if (cont) rememberBatch(batchParent(cont), cont.batchToolName, [
        ...cont.priorResults, { name: toolName, status: "uncertain", output: reason },
      ], cont.remainingCalls);
      else if (!intent.nested) known.set(callKey, {
        kind: "tool_settlement", seq: 0, callKey, providerCallId: intent.providerCallId, toolName,
        status: "uncertain", content: [{ type: "text", text: reason }], isError: true,
      });
    }
    for (const wrapper of unhandledOrphanWrappers.values()) {
      rememberRoot(wrapper);
      const plan = batchPlans.get(wrapper.callKey) ?? catalogByName.get(wrapper.toolName)?.describeBatch?.(wrapper.args) ?? [];
      rememberBatch(wrapper, wrapper.toolName, [], plan);
    }
    const header = turnHeader([...orphan.values()].sort((a, b) => a.sourceIndex - b.sourceIndex));
    return {
      batchPlans,
      parkedState: parkedTurn(header, {
        settlements: [...known.values()], unconfirmedEffects: [...unknown.values()],
        parkedApprovals: [...approvals.values()], parkedExternalJobs: [...jobs.values()],
        deferredCalls: [...pendingDeferredMap.values()], terminateAfterCallTriggered: effects.terminating,
        terminateCallFailed: effects.terminateFailed,
      }),
      extraEntries: [
        ...consumedNotifications.map(c => ({ kind: "notification_consumed" as const, requestId: getNotificationSlotRawId(c.slot), ...c })),
        ...updates, ...extraFactEvents.map(event => ({ kind: "fact" as const, event })),
      ],
      consumedCommandIds: consumedNotifications.flatMap(c => c.commandId === undefined ? [] : [c.commandId]),
      failingCallKey, verifiedTerminatedJobCallKeys,
    };
  });

  const approvalNotifications = new Map<string, ConsumedNotificationRecord>();
  const requested = new Map<string, DurableParkedApprovalRecord>();
  const approvalOwners = new Map<string, string>();
  for (const fact of reconstructed.facts) {
    if (fact.type !== "approval_requested" || !fact.record) continue;
    requested.set(fact.record.callKey, fact.record);
    if (!approvalOwners.has(fact.ticket.requestId)) approvalOwners.set(fact.ticket.requestId, fact.record.callKey);
  }
  for (const app of pendingApprovalMap.values()) {
    if (!approvalOwners.has(app.ticket.requestId)) approvalOwners.set(app.ticket.requestId, app.callKey);
  }
  const restoreApproval = (app: DurableParkedApprovalRecord): RestoredApproval => {
    const requestId = app.ticket.requestId;
    if (approvalOwners.get(requestId) !== app.callKey) return { record: app };
    const decided = reconstructed.approvalDecisions?.[app.callKey];
    if (decided) return { record: app, decision: decided };
    const match = matchingParkedDecision({ kind: "approval", requestId },
      key => consumedSlotKeySet.has(key) ? undefined : reconstructed.bufferedNotifications.get(key));
    if (!match) return { record: app };
    const decision = approvalOutcome(match.entry.payload);
    approvalNotifications.set(app.callKey, {
      slot: match.slot, commandId: match.entry.commandId,
      approval: { callKey: app.callKey, approved: decision.decision === "approved",
        ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
        ...(decision.editedArgs ? { editedArgs: decision.editedArgs } : {}) },
    });
    return { record: app, decision };
  };
  const attemptView = turn && {
    attemptId: turn.attemptId,
    priorToolActivity: priorToolActivity(reconstructed.settlements),
    closedCalls: turn.assistantBlocks.flatMap(block => block.type === "tool_call" ? [{ callKey: block.callKey, name: block.name }] : []),
  };
  const lost = reconstructed.interruptedAttemptId;
  const superseded = (turn?.stopReason === "interrupted" && inFlight?.closedThroughSeq !== undefined) ||
    (lost !== undefined && !!pendingSteer(reconstructed.unconsumedAcceptedInputs, lost));
  const startControl = effects.control({
    attemptView: () => attemptView ?? undefined,
    policyGate,
    isDurableJournal: orchestrator.isDurableJournal && input.isDurableJournal !== false,
    isTerminating: input.failure ? () => true : input.isTerminating,
    usageLimit: input.usageLimit,
    isDurabilityBlocked: input.isDurabilityBlocked,
    isCancelPending: input.isCancelPending, waitForPendingCancel: input.waitForPendingCancel,
    get mutationsLocked() { return !!input.mutationsLocked || (!!turn && (!permitsTurnCalls(turn) ||
      (!!inFlight && !inFlight.mutationsUnlocked))); },
    admitStart: input.admitStart ?? orchestrator.admitStart, isToolRevoked,
    onRevocation: input.onRevocation, isGovernanceAuthorityMissing, getNowMs,
    isDispatchFenced: () => superseded || isCancelAccepted() || isDeadlineExceeded() || !!input.isDispatchFenced?.(),
    getDeadlineAtMs: input.getDeadlineAtMs ?? (() => reconstructed.runDeadlineAtMs),
    isHardBudgetExceeded: checkHardBudgetExceeded, getLiveToolSpec: input.getLiveToolSpec,
  });
  const scheduler = new CausalToolScheduler({
    foreground: input.foreground,
    effects, approvalOwners,
    restoredChild,
    tryAcquireExecutionSlot: input.tryAcquireExecutionSlot ?? orchestrator.tryAcquireExecutionSlot,
    ...startControl, get mutationsLocked() { return startControl.mutationsLocked; },
    runId, get writerEpoch() { return input.writerEpoch; }, attemptId: turn?.attemptId ?? `${runId}:recovered`,
    catalogByName, metaToolNames, metaBatchWrapperNames,
    hasChangedBinding: name => input.checkpointBindings?.has(name) === true &&
      Object.hasOwn(reconstructed.persistedSpec?.toolIdentities ?? {}, name),
    toolVersions: reconstructed.persistedSpec?.toolVersions, stepToolSnapshots: activeStepToolSnapshots,
    slotLimiter: executionSlots, lockCoordinator,
    nextSeq, abortSignal, onToolProgress, spillPort, writerLiveness: writerLivenessGuard,
    ensureDomainLocksReconstructed: domain => orchestrator.ensureDomainLocksReconstructed(domain),
    inspectJob: input.replayChannel && jobInspector(input.replayChannel),
    reconcileTool(name, key) {
      const intent = reconstructed.allIntentsByCallKey.get(key);
      return intent ? originalTool(reconciliationTool(name), intent, activeStepToolSnapshots?.[name]) : catalogByName.get(name);
    },
    onLocalWriterActive: key => orchestrator.markLocalWriterActive(runId, key),
    onLocalWriterExited: (key, permit) => orchestrator.unmarkLocalWriterActive(runId, key, permit),
    onDispatchFailed: key => { failingCallKey ??= key; },
    onWriterStateUpdated: update => recordWriterUpdate({ kind: "writer_state_update", ...update }),
    onNestedToolSettled: emitNestedLeafFact,
    onToolSettled: commitPostCallOutcome ? announce : undefined,
    restoreApproval: ({ callKey }) => {
      const original = requested.get(callKey);
      return original && restoreApproval(original);
    },
    onApprovalRequested: (ticket, record) => {
      extraFactEvents.push({ channel: "fact", runId, seq: nextSeq(), version: 0, type: "approval_requested", ticket, record });
    },
    persistBatchPlan: async (key, plan, incremental) => {
      await input.persistBatchPlan?.(key, plan, incremental);
      batchPlans.set(key, plan);
    },
    onToolDispatched: async info => {
      if (info.shouldAbort?.() || info.writerEpoch !== undefined && info.writerEpoch !== input.writerEpoch) return false;
      const { intent, fact } = dispatchEntries(info, runId, input.writerEpoch, nextSeq());
      const notification = approvalNotifications.get(info.callKey);
      const extras: JournalRecord["entry"][] = [];
      if (notification) {
        const { slot, commandId } = notification;
        extras.push({ kind: "notification_consumed", slot, requestId: getNotificationSlotRawId(slot),
          ...(commandId !== undefined ? { commandId } : {}) });
      }
      await commitDispatchIntent(intent, fact, extras);
      if (notification) {
        consumedSlotKeySet.add(encodeNotificationSlotKey(notification.slot));
        approvalNotifications.delete(info.callKey);
      }
    },
  });

  const failNestedBatchAndCancelRemainder = (
    cont: DurableNestedBatchContinuation,
    failedToolName: string,
    failed: CallIdentity,
    errMsg: string,
  ): void => {
    emitNestedLeafFact({
      kind: "tool_settlement",
      seq: nextSeq(),
      callKey: failed.callKey,
      providerCallId: failed.providerCallId,
      nested: failed.nested,
      toolName: failedToolName,
      status: "error",
      content: [{ type: "text", text: errMsg }],
      isError: true,
      notStartedReason: "dispatch_failed",
    });
    const batchResults: NestedBatchItemResult[] = [
      ...cont.priorResults,
      {
        name: failedToolName,
        status: "error",
        output: errMsg,
        notStartedReason: "dispatch_failed",
      },
    ];
    for (const rest of cont.remainingCalls) {
      const idx = batchResults.length;
      const evidence = nestedEvidence(batchParent(cont), idx);
      const recRest = evidence.settled;
      if (recRest) {
        evidence.consume();
        emitNestedLeafFact(recRest);
        batchResults.push(toNestedBatchItemResult(rest.name, recRest));
      } else {
        const child = evidence.id;
        const cancelText = "Cancelled before dispatch due to infrastructure failure.";
        emitNestedLeafFact({
          kind: "tool_settlement",
          seq: nextSeq(),
          callKey: child.callKey,
          providerCallId: child.providerCallId,
          nested: child.nested,
          toolName: rest.name,
          status: "cancelled",
          content: [{ type: "text", text: cancelText }],
          isError: true,
          notStartedReason: "cancelled_before_dispatch",
        });
        batchResults.push({
          name: rest.name,
          status: "cancelled",
          output: cancelText,
          notStartedReason: "cancelled_before_dispatch",
        });
      }
    }
    if (!handledCallKeys.has(cont.batchCallKey)) {
      handledCallKeys.add(cont.batchCallKey);
      settlements.push(
        buildNestedBatchWrapperSettlement({
          seq: nextSeq(),
          callKey: cont.batchCallKey,
          providerCallId: cont.batchProviderCallId,
          batchToolName: cont.batchToolName,
          results: batchResults,
          forceFailedStatus: true,
        }).settlement,
      );
    }
  };

  function recoveredBatchDriver(w: {
    readonly callKey: string;
    readonly providerCallId: string;
    readonly sourceIndex: number;
    readonly toolName: string;
    readonly wrapperTerminateAfterCall?: boolean;
  }, wrapperTriggeredTerminate: boolean, priorLeaf?: (index: number) => NestedBatchPlan[number] | undefined) {
    function verifyIdentity(index: number, entry: NestedBatchPlan[number]) {
      const evidence = nestedEvidence(w, index);
      const original = priorLeaf?.(index);
      if (evidence.settled || evidence.intent || evidence.reconciled) {
        const name = original?.name ?? evidence.intent?.toolName;
        const digest = original ? computeArgsDigest(original.args) : evidence.intent?.argsDigest;
        if (name !== entry.name || digest !== computeArgsDigest(entry.args) ||
          (evidence.settled && evidence.settled.toolName !== entry.name)) {
          throw new Error("The recovered batch call does not match its original leaf identity.");
        }
      }
      return evidence;
    }

    async function invokeLeaf(name: string, args: Readonly<Record<string, unknown>>, scopeSignal: AbortSignal,
      k: number, remaining: NestedBatchPlan, batchResults: readonly NestedBatchItemResult[],
      declaredBatch = true, finalLeaf = false): Promise<NestedToolInvocationOutcome> {
      const entry = { name, args };
      const identity = restoredChild(w, k);
      if (retries.has(identity.callKey)) {
        verifyIdentity(k, entry);
        await retry(identity.callKey, scopeSignal);
      }
      const evidence = verifyIdentity(k, entry);
      const id = evidence.id;
      const settledLeaf = evidence.prior;
      if (settledLeaf) {
        evidence.consume();
        emitNestedLeafFact(settledLeaf);
        if (settledLeaf.triggeredTerminateAfterCall) wrapperTriggeredTerminate = true;
        return { kind: "settled", settlement: settledLeaf };
      }

      const recLeaf = evidence.reconciled;
      const nextCont: DurableNestedBatchContinuation = {
        batchCallKey: w.callKey,
        batchProviderCallId: w.providerCallId,
        batchSourceIndex: w.sourceIndex,
        batchToolName: w.toolName,
        ...(w.wrapperTerminateAfterCall ? { wrapperTerminateAfterCall: true } : {}),
        priorResults: [...batchResults],
        remainingCalls: remaining,
      };
      if (recLeaf) {
        evidence.consume();
        if (recLeaf.action === "parked_external_job" && recLeaf.parkedJob) {
          stillPendingJobs.push({
            ...recLeaf.parkedJob,
            nestedBatchContinuation: nextCont,
          });
          unhandledOrphanWrappers.delete(w.callKey);
          return { kind: "parked_external_job", record: recLeaf.parkedJob };
        }
        if (recLeaf.unconfirmed) addUnconfirmed(recLeaf.unconfirmed);
        if (recLeaf.settlement) {
          emitNestedLeafFact(recLeaf.settlement);
          if (recLeaf.settlement.triggeredTerminateAfterCall === true) {
            wrapperTriggeredTerminate = true;
          }
          return { kind: "settled", settlement: recLeaf.settlement };
        }
      }

      let execRes: NestedToolInvocationOutcome;
      try {
        execRes = await scheduler.resumeNested(id, w.sourceIndex, k, name, args, scopeSignal, undefined, declaredBatch, finalLeaf);
      } catch (nestedErr) {
        failingCallKey = id.callKey;
        const errMsg = nestedErr instanceof Error ? nestedErr.message : String(nestedErr);
        unhandledOrphanWrappers.delete(w.callKey);
        failNestedBatchAndCancelRemainder(nextCont, entry.name, id, errMsg);
        throw nestedErr;
      }

      if (execRes.kind === "parked_approval") {
        stillPendingApprovals.push({ ...execRes.record, nestedBatchContinuation: nextCont });
        unhandledOrphanWrappers.delete(w.callKey);
        return { kind: "parked_approval", record: execRes.record, ticket: execRes.record.ticket };
      }
      if (execRes.kind === "parked_external_job") {
        stillPendingJobs.push({ ...execRes.record, nestedBatchContinuation: nextCont });
        unhandledOrphanWrappers.delete(w.callKey);
        return { kind: "parked_external_job", record: execRes.record };
      }

      if (execRes.settlement.triggeredTerminateAfterCall === true) {
        wrapperTriggeredTerminate = true;
      }
      return { kind: "settled", settlement: execRes.settlement };
    }

    async function finishBatch(result: ToolNestedBatchOutcome | ToolCompletedOutcome, deadline?: number): Promise<void> {
      if ((result.kind !== "nested_batch" || !result.parked) && !handledCallKeys.has(w.callKey)) {
        handledCallKeys.add(w.callKey);
        unhandledOrphanWrappers.delete(w.callKey);
        const built = buildNestedBatchWrapperSettlement({
          seq: nextSeq(),
          callKey: w.callKey,
          providerCallId: w.providerCallId,
          batchToolName: w.toolName,
          results: result.kind === "nested_batch" ? result.results : [],
          wrapperError: result.kind === "nested_batch" ? result.wrapperError : undefined,
          forceFailedStatus: result.kind === "completed" && result.isError,
          wrapperTerminateAfterCall: w.wrapperTerminateAfterCall === true,
          leafTriggeredTerminate: wrapperTriggeredTerminate,
          leafTerminateFailed: effects.terminateFailed,
        });
        effects.observe(built.settlement);
        let settlement: ToolSettlementItem = { ...built.settlement, executionStarted: true };
        if (result.kind === "completed") {
          settlement = { ...settlement, ...completedFields(result) };
        }
        settlements.push(await settleRecovered(settlement, { writerLiveness: "terminated_verified" },
          outputOptions(w.toolName, deadline)));
      }
    }
    async function finishPlan(plan: NestedBatchPlan, results: NestedBatchItemResult[], signal: AbortSignal) {
      for (const [offset, call] of plan.entries()) {
        const nested = await invokeLeaf(call.name, call.args, signal, results.length, plan.slice(offset + 1), results,
          true, offset === plan.length - 1);
        if (nested.kind !== "settled") return;
        results.push(toNestedBatchItemResult(call.name, nested.settlement));
      }
      await finishBatch({ kind: "nested_batch", results });
    }
    return { invokeLeaf, finishBatch, verifyIdentity, finishPlan };
  }

  const advanceNestedBatchContinuation = async (
    cont: DurableNestedBatchContinuation, settledItem: ToolSettlementItem, signal: AbortSignal,
  ): Promise<void> => {
    emitNestedLeafFact(settledItem);
    // The program already returned this typed continuation before releasing its stack.
    const results = [...cont.priorResults, toNestedBatchItemResult(settledItem.toolName, settledItem)];
    const driver = recoveredBatchDriver({
      callKey: cont.batchCallKey, providerCallId: cont.batchProviderCallId, sourceIndex: cont.batchSourceIndex,
      toolName: cont.batchToolName, wrapperTerminateAfterCall: cont.wrapperTerminateAfterCall,
    }, settledItem.triggeredTerminateAfterCall === true, index => cont.remainingCalls[index - cont.priorResults.length - 1]);
    await driver.finishPlan(cont.remainingCalls, results, signal);
  };

  const childEffect = (intent: ReconstructedDispatchIntent) => (effect: UnconfirmedEffectRecord) => {
    effects.unconfirmed(intent, effect);
    addUnconfirmed(effect);
  };

  async function recoverForeground(intent: ReconstructedDispatchIntent, following?: AbortSignal): Promise<ReconciledIntentResolution> {
    const { callKey, providerCallId, toolName } = intent;
    const base = { intent, writerVerifiedStopped: true, finalCommitEpochFenced: false };
    const childRunId = foregroundChildren.get(callKey);
    const waiting = pendingJobMap.get(callKey);
    if (waiting && (childRunId === undefined || waiting.foregroundChildId !== childRunId)) {
      throw new Error("Foreground wait does not match its recorded child.");
    }
    let settlement = intent.settledSnapshot;
    if (!settlement) {
      const identity = { kind: "tool_settlement" as const, callKey, providerCallId, toolName };
      if (childRunId === undefined) {
        // An intent alone proves neither execution nor creation. Never call the handoff again.
        settlement = { ...identity, seq: nextSeq(), status: "error", isError: true,
          content: [{type: "text", text: "Foreground handoff interrupted before child creation."}] };
      } else {
        if (!input.foreground) throw new Error("The foreground authority is unavailable.");
        const signal = effects.terminating || isCancelAccepted() || isDeadlineExceeded()
          ? AbortSignal.abort() : following ?? abortSignal;
        const snapshot = activeStepToolSnapshots?.[toolName] ?? intent.foregroundSnapshot;
        const spec = catalogByName.get(toolName);
        let project: EngineToolSpec["projectForegroundResult"] | null = null;
        if (snapshot?.foreground && !snapshot.projectsForegroundResult) project = undefined;
        else if (snapshot?.projectsForegroundResult && spec?.projectForegroundResult && verifyLiveToolIntegrity({
          toolName, spec, frozenSnapshot: snapshot, metaToolNames, metaBatchWrapperNames,
        }).ok) project = spec.projectForegroundResult;
        const result = await readForeground(input.foreground, runId, intent.writerEpoch, intent,
          childRunId, signal, childEffect(intent), project, !following);
        if (result.job) return { ...base, action: "parked_external_job", parkedJob: result.job, newEffectOutcome: "pending" };
        settlement = applyCallTerminateBinding(
          { ...identity, seq: nextSeq(), ...result.fields }, intent.terminateAfterCall === true,
        );
      }
      observeSettlement(settlement);
      const options = outputOptions(toolName);
      settlement = await settleRecovered(settlement, { writerLiveness: "terminated_verified" }, {
        ...options, limit: (activeStepToolSnapshots?.[toolName] ?? intent.foregroundSnapshot)?.maxOutputBytes ?? options.limit,
      });
    } else observeSettlement(settlement);
    return { ...base, action: "settled", settlement, newEffectOutcome: effectOutcomeOf(settlement) };
  }

  function adopt(res: ReconciledIntentResolution) {
    const { intent } = res;
    handledCallKeys.add(intent.callKey);
    const matchingParkedApproval = parkedApprovalByCallKey.get(intent.callKey);
    unreconciledIntentMap.delete(intent.callKey);
    const continuation = matchingParkedApproval?.nestedBatchContinuation ?? pendingJobMap.get(intent.callKey)?.nestedBatchContinuation;
    pendingJobMap.delete(intent.callKey);
    if (matchingParkedApproval) {
      pendingApprovalMap.delete(matchingParkedApproval.callKey);
    }
    const owner = intent.nested && reconstructed.allIntentsByCallKey.get(intent.nested.parentCallKey);
    if (intent.nested && !owner?.isMetaWrapper && !continuation) {
      if (res.unconfirmed) addUnconfirmed(res.unconfirmed);
      if (res.parkedJob) stillPendingJobs.push(res.parkedJob);
      if (res.settlement) emitNestedLeafFact(res.settlement);
      return;
    }

    if (continuation || intent.nested) {
      if (res.unconfirmed) addUnconfirmed(res.unconfirmed);
      reconciledNestedByCallKey.set(intent.callKey, res);
      if (continuation) {
        pendingNestedContinuations.set(continuation.batchCallKey, {
          cont: continuation,
          firstRes: res,
        });
      }
      return;
    }

    if (res.action === "parked_external_job" && res.parkedJob) {
      stillPendingJobs.push(res.parkedJob);
    } else if (res.settlement) {
      if (res.unconfirmed) addUnconfirmed(res.unconfirmed);
      settlements.push(res.settlement);
    }
  }

  // First collect every existing outcome, including job notifications, without entering a tool.
  // Only then can a replay inspect the complete set of sibling and predecessor effects.
  for (const key of activeCalls) {
    const intent = reconstructed.allIntentsByCallKey.get(key);
    const childId = foregroundChildren.get(key);
    if (!intent?.foreground && childId === undefined) continue;
    const prior = knownSettlement(key) ?? settlements.find(result => result.callKey === key);
    if (prior?.status !== "uncertain") continue;
    if (!intent?.foreground || childId === undefined || !input.foreground)
      throw new Error("Missing foreground dispatch, child binding or authority.");
    const child = await inspectForeground(input.foreground, runId, key, childId, AbortSignal.abort(), childEffect(intent));
    if (child === "waiting" || child === "detached" || !child.unconfirmedEffects.length)
      throw new Error("Missing foreground effects for a previously settled delegation.");
  }
  const retries = new Map<string, ProposedStart>();
  const orderedIntents = [...unreconciledIntentMap.values()].sort((a, b) =>
    a.sourceIndex - b.sourceIndex || (a.nested?.index ?? Infinity) - (b.nested?.index ?? Infinity));
  for (const intent of orderedIntents) {
    if (handledCallKeys.has(intent.callKey)) continue;
    if (input.failure && (!requiresJobProbe(intent) || !activeCalls.has(intent.callKey))) continue;
    const matchingParkedApproval = parkedApprovalByCallKey.get(intent.callKey);
    if (matchingParkedApproval) {
      const slot = { kind: "approval" as const, requestId: matchingParkedApproval.ticket.requestId };
      const buffered = reconstructed.bufferedNotifications.get(encodeNotificationSlotKey(slot));
      if (buffered) recordConsumedNotification(slot, buffered.commandId);
    }
    const jobId = intent.jobId;
    const match = jobId !== undefined && !intent.foreground && !intent.settledSnapshot ? jobReceipt(
      intent.callKey, jobId, key => consumedSlotKeySet.has(key) ? undefined : reconstructed.bufferedNotifications.get(key),
      reconstructed.historicalJobCallKeys.get(jobId),
    ) : undefined;
    const outcome = match?.entry.payload.outcome as ToolCompletedOutcome | undefined;
    const toolSpec = catalogByName.get(intent.toolName);
    const effectiveReconcileIntent =
      matchingParkedApproval?.terminateAfterCall === true && !intent.terminateAfterCall
        ? { ...intent, terminateAfterCall: true }
        : intent;
    try {
      const probe = intent.foreground ? await recoverForeground(effectiveReconcileIntent) : await orchestrator.probeIntent({
        reconcileUntil: entryWallMs + JOB_QUERY_LIMIT_MS,
        jobReceipt: outcome ? { state: "committed", outcome, writerStopped: match?.entry.payload.writerStopped === true } : undefined,
        notification: match && outcome ? {
          kind: "notification_consumed", requestId: getNotificationSlotRawId(match.slot),
          slot: match.slot, commandId: match.entry.commandId,
        } : undefined,
        runId,
        ...startControl, get mutationsLocked() { return startControl.mutationsLocked; },
        intent: effectiveReconcileIntent,
        firstExecution: executionScopeFor(effectiveReconcileIntent),
        metaToolNames, metaBatchWrapperNames,
        toolSpec,
        reconciliationTool: reconciliationTool(intent.toolName),
        get writerEpoch() { return input.writerEpoch; },
        cancelAccepted: isCancelAccepted(),
        deadlineExceeded: isDeadlineExceeded(),
        isCancelAccepted,
        isDeadlineExceeded,
        expectedToolVersion:
          intent.toolVersion ??
          matchingParkedApproval?.toolVersion ??
          reconstructed.persistedSpec?.toolVersions?.[intent.toolName],
        ...(activeStepToolSnapshots?.[intent.toolName]
          ? { frozenToolSnapshot: activeStepToolSnapshots[intent.toolName] }
          : {}),
        approvedTicket: matchingParkedApproval?.ticket,
        approvedTicketWasEdited: !!matchingParkedApproval && matchingParkedApproval.argsDigest !== intent.argsDigest,
        nextSeq,
        abortSignal,
        spillPort,
        onToolProgress,
        save: recordWriterUpdate, observe: observeSettlement,
      }, scheduledProbe);
      if (typeof probe === "function") retries.set(intent.callKey, probe);
      else if (probe.parkedJob?.foregroundChildId !== undefined)
        retries.set(intent.callKey, signal => recoverForeground(effectiveReconcileIntent, signal ?? abortSignal));
      else adopt(probe);
    } catch (error) {
      failingCallKey = intent.callKey;
      throw error;
    }
  }
  // Failure closes the turn after the same receipt/stop pass, before any replay or new start.
  if (input.failure && inFlight) {
    for (const settlement of settlements) knownLeafSettlements.set(settlement.callKey, settlement);
    for (const prior of reconstructed.unconfirmedEffects) addUnconfirmed(prior);
    const failed = turnFailure(inFlight, input.failure.cause, knownSettlement, unconfirmedEffects,
      key => reconstructed.allIntentsByCallKey.has(key));
    return { kind: "turn", ...failed, consumedNotifications, writerUpdates, extraFactEvents };
  }

  async function retry(key: string, signal: AbortSignal) {
    const start = retries.get(key);
    if (!start) return;
    retries.delete(key);
    try { adopt(await start(signal)); }
    catch (error) {
      failingCallKey = key;
      throw error;
    }
  }

  const executeOrphanBatchWrapper = async (w: ReconstructedDispatchIntent & {
    wrapperTerminateAfterCall?: boolean;
    readonly approvedTicket?: ApprovalTicketSpec;
  }, signal: AbortSignal): Promise<void> => {
    if (handledCallKeys.has(w.callKey)) {
      unhandledOrphanWrappers.delete(w.callKey);
      return;
    }
    if (w.settledSnapshot) {
      handledCallKeys.add(w.callKey);
      unhandledOrphanWrappers.delete(w.callKey);
      const adopted = {
        ...w.settledSnapshot,
        seq: nextSeq(),
      };
      observeSettlement(adopted);
      settlements.push(adopted);
      return;
    }

    const spec = catalogByName.get(w.toolName);
    const recordedPlan = batchPlans.get(w.callKey);
    const driver = recoveredBatchDriver(w, false, index => recordedPlan?.[index]);
    let wrapperDeadline: number | undefined;
    const blockedByPredecessor = () => effects.blocks(w, w.effectClass, w.targetResources);
    const wait = effects.watch(startControl, signal, w.toolName, blockedByPredecessor, spec?.timeoutMs);
    wait.limitApproval(w.approvedTicket);
    try {
      const integrity = verifyLiveToolIntegrity({
        toolName: w.toolName, spec, frozenSnapshot: activeStepToolSnapshots?.[w.toolName], activeStepToolSnapshots,
        expectedVersion: w.toolVersion, isNested: false, expectMetaWrapper: true, metaToolNames, metaBatchWrapperNames,
      });
      if (!integrity.ok) throw new ExecutionStartRefusedError(integrity.notStartedReason, "denied", integrity.text);
      if (!spec?.isBatchWrapper || !metaToolNames?.has(w.toolName)) {
        throw new ExecutionStartRefusedError("tool_removed", "denied", "The declarative batch strategy is unavailable.");
      }
      const admission = toolAdmission(startControl, spec, wait.signal, {
        isMetaTool: true, isMetaBatchWrapper: true, blockedByPredecessor, limitApproval: wait.limitApproval,
      });
      const writerEpoch = input.writerEpoch;
      const gate = await admission.prepare({ ...w, runId, writerEpoch }, { approvedTicket: w.approvedTicket });
      if (gate.blocked) throw new ExecutionStartRefusedError(gate.notStartedReason, gate.status, gate.text);
      const dispatchPermit = randomUUID();
      const result = await admission.start({
        runId, writerEpoch, callKey: w.callKey, args: w.args,
        effectIdempotencyKey: w.effectIdempotencyKey, dispatchPermit,
        expectedResourceVersion: w.expectedResourceVersion,
        onAboutToInvoke: deadline => { wait.entered(); wrapperDeadline = deadline; }, spillPort,
        nestedPlan: batchPlans.get(w.callKey),
        incrementalBatchPlan: w.incrementalBatchPlan,
        persistPlan: async (calls, incremental) => {
          calls.forEach((entry, index) => driver.verifyIdentity(index, entry));
          await input.persistBatchPlan?.(w.callKey, calls, incremental);
          batchPlans.set(w.callKey, calls);
        },
        invokeNestedToolWithPark: driver.invokeLeaf,
      }, {
        argsDigest: w.argsDigest, targetResources: w.targetResources,
        conflictDomain: w.conflictDomain, approvedTicket: w.approvedTicket,
        terminateAfterCall: w.wrapperTerminateAfterCall || gate.authorization.terminateAfterCall,
      }, async (decision, shouldAbort) => {
        if (shouldAbort() || writerEpoch !== input.writerEpoch) return false;
        w.wrapperTerminateAfterCall = decision.terminateAfterCall;
        const claimed = await orchestrator[scheduledProbe](runId, writerEpoch, w, {
          dispatchPermit, nextRecoveryAttemptCount: w.recoveryAttemptCount + 1, previousWriterStopped: true,
          intent: { ...w, terminateAfterCall: decision.terminateAfterCall,
            approval: decision.effectiveApprovalTicket ? dispatchApproval(decision.effectiveApprovalTicket) : w.approval,
            expectedResourceVersion: decision.expectedResourceVersion },
        }, true, input.replayChannel, wait.signal, shouldAbort);
        if (!claimed) return false;
      });
      if (result.kind === "accepted") {
        const job = await recordAcceptedJob({
          sourceIndex:w.sourceIndex,callKey:w.callKey,providerCallId:w.providerCallId,toolName:w.toolName,effectIdempotencyKey:w.effectIdempotencyKey,
          conflictDomain:spec.conflictDomain ?? "*",targetResources:["domain:*:*"],terminateAfterCall:w.wrapperTerminateAfterCall,
        }, result, dispatchPermit);
        stillPendingJobs.push(job);
        unhandledOrphanWrappers.delete(w.callKey);
        return;
      }
      if (result.kind === "delegate") throw new Error("A batch wrapper cannot delegate.");
      await driver.finishBatch(result, wrapperDeadline);
    } catch (err) {
      if (wrapperDeadline === undefined && wait.signal.reason instanceof ExecutionStartRefusedError) err = wait.signal.reason;
      if (wrapperDeadline !== undefined || !(err instanceof ExecutionStartRefusedError)) throw err;
      if (recordedPlan?.some((_, index) => {
        const { prior, reconciled, id } = nestedEvidence(w, index);
        return prior || reconciled || retries.has(id.callKey);
      })) {
        // Materialize completed leaves and pair the stopped suffix without restarting the wrapper.
        await driver.finishPlan(recordedPlan, [], err.reason === "predecessor_uncertain" ? signal : AbortSignal.abort());
        return;
      }
      handledCallKeys.add(w.callKey);
      unhandledOrphanWrappers.delete(w.callKey);
      const wrapperGateSettlement: ToolSettlementItem = {
        kind: "tool_settlement",
        seq: nextSeq(),
        callKey: w.callKey,
        providerCallId: w.providerCallId,
        toolName: w.toolName,
        isMetaWrapper: true,
        status: err.status,
        content: [{ type: "text", text: err.message }],
        isError: isNotStartedErrorFlag(err.reason),
        notStartedReason: err.reason,
      };
      settlements.push(await settleRecovered(wrapperGateSettlement, { writerLiveness: "terminated_verified" },
        outputOptions(w.toolName)));
    } finally {
      wait.release();
    }

  };

  // Keep retries, unfinished programs and child follows at their original causal
  // positions. A parked leaf resumes its typed suffix without entering the wrapper.
  const roots = new Map<string, ReconstructedDispatchIntent>();
  const children = new Map<string, ReconstructedDispatchIntent[]>();
  for (const intent of orderedIntents) {
    const parent = intent.nested?.parentCallKey;
    if (parent === undefined) roots.set(intent.callKey, intent);
    else if (retries.has(intent.callKey)) {
      const group = children.get(parent) ?? [];
      group.push(intent);
      children.set(parent, group);
    }
  }
  for (const [key, wrapper] of unhandledOrphanWrappers) roots.set(key, wrapper);
  if (!turn) {
    for (const w of roots.values()) recoveredCallsForOrphanTurn.push({
      type: "tool_call", callKey: w.callKey, providerCallId: w.providerCallId, sourceIndex: w.sourceIndex,
      name: w.toolName, args: w.args, argsDigest: w.argsDigest, effectIdempotencyKey: w.effectIdempotencyKey,
      ...(w.isMetaWrapper ? { isMetaWrapper: true } : {}),
    });
    recoveredCallsForOrphanTurn.sort((a, b) => a.sourceIndex - b.sourceIndex);
  }

  const byParent = (record: DurableParkedApprovalRecord | DurableParkedExternalJobRecord) =>
    record.nestedBatchContinuation?.batchCallKey ?? record.callKey;
  const approvals = new Map<string, RestoredApproval>();
  for (const app of pendingApprovalMap.values()) {
    if (!unreconciledIntentMap.has(app.callKey) && !handledCallKeys.has(app.callKey) &&
        (app.nestedBatchContinuation || !reconstructed.allIntentsByCallKey.has(app.callKey)))
      approvals.set(byParent(app), restoreApproval(app));
  }
  async function continueRoot(key: string, signal: AbortSignal) {
    const wrapper = unhandledOrphanWrappers.get(key);
    if (wrapper) {
      const app = parkedApprovalByCallKey.get(key);
      await executeOrphanBatchWrapper({
        ...wrapper, wrapperTerminateAfterCall: wrapper.terminateAfterCall || app?.terminateAfterCall,
        approvedTicket: approvalForReplay(wrapper, app?.ticket),
      }, signal);
      return;
    }
    for (const child of children.get(key) ?? []) await retry(child.callKey, signal);
    await retry(key, signal);
    const pending = pendingNestedContinuations.get(key);
    if (pending) {
      const { cont, firstRes } = pending;
      reconciledNestedByCallKey.delete(firstRes.intent.callKey);
      if (firstRes.parkedJob) stillPendingJobs.push({ ...firstRes.parkedJob, nestedBatchContinuation: cont });
      else if (firstRes.settlement) await advanceNestedBatchContinuation(cont, firstRes.settlement, signal);
      pendingNestedContinuations.delete(key);
      return;
    }
    const restored = approvals.get(key);
    const app = restored?.record;
    const cont = app?.nestedBatchContinuation;
    if (!app || !cont) return;
    const known = knownSettlement(app.callKey);
    if (known) {
      pendingApprovalMap.delete(app.callKey);
      return advanceNestedBatchContinuation(cont, known, signal);
    }
    const id = restoredChild(batchParent(cont), cont.priorResults.length);
    let child: NestedToolInvocationOutcome;
    try {
      child = await scheduler.resumeNested(id, app.sourceIndex, cont.priorResults.length,
        app.toolName, app.args, signal, restored, true, cont.remainingCalls.length === 0);
    } catch (error) {
      failingCallKey = app.callKey;
      pendingApprovalMap.delete(app.callKey);
      failNestedBatchAndCancelRemainder(cont, app.toolName, id, error instanceof Error ? error.message : String(error));
      throw error;
    }
    pendingApprovalMap.delete(app.callKey);
    if (child.kind === "parked_approval") stillPendingApprovals.push({ ...child.record, nestedBatchContinuation: cont });
    else if (child.kind === "parked_external_job") stillPendingJobs.push({ ...child.record, nestedBatchContinuation: cont });
    else await advanceNestedBatchContinuation(cont, child.settlement, signal);
  }

  const header = turnHeader(recoveredCallsForOrphanTurn);
  const known = new Map(settlements.map(s => [s.callKey, s]));
  const jobs = new Map(stillPendingJobs.map(record => [byParent(record), record]));
  const slots: RestoredSlot[] = [];
  for (const call of header.assistantBlocks) {
    if (call.type !== "tool_call") continue;
    const key = call.callKey;
    const approval = approvals.get(key);
    const root = roots.get(key) ?? reconstructed.allIntentsByCallKey.get(key);
    const nested = children.get(key);
    const pending = pendingNestedContinuations.has(key) || approval?.record.nestedBatchContinuation;
    if (retries.has(key) || unhandledOrphanWrappers.has(key) || pending || nested) {
      const leaf = approval?.record.nestedBatchContinuation?.remainingCalls.length === 0 ? approval.record : undefined;
      slots.push({ call, resume: {
        targetResources: leaf?.targetResources ?? root?.targetResources ?? ["domain:*:*"],
        effectClass: leaf?.effectClass ?? root?.effectClass ?? "external",
        editing: !!approval?.decision?.editedArgs,
        follow: root?.foreground && !nested && !pending,
        async run(signal) {
          await continueRoot(key, signal);
          return {
            prior: settlements.find(s => s.callKey === key),
            parkedApproval: stillPendingApprovals.find(record => byParent(record) === key),
            job: stillPendingJobs.find(record => byParent(record) === key),
          };
        },
      } });
    } else slots.push({
      call, prior: known.get(key), approval, deferred: pendingDeferredMap.get(key),
      job: jobs.get(key), invalidArgs: inFlight?.invalidCallErrors?.[key],
    });
  }
  await scheduler.restoreSlots(slots);
  // A dispatch-only embedding has no model response to classify. If a model
  // was contacted, only that attempt can grant or withhold execution.
  const source = turn ?? (reconstructed.interruptedAttemptId !== undefined ? header : undefined);
  const outcome = await finishCalls(scheduler, source, input.failure ? "dispatch_failed" : input.usageLimit);
  for (const record of outcome.unconfirmedEffects) {
    addUnconfirmed(record);
    orchestrator.forbidEffectKey(runId, record.effectIdempotencyKey);
  }
  const finalSettlements = outcome.settlements;
  for (const settled of finalSettlements) {
    observeSettlement(settled);
    if (!known.has(settled.callKey) && !handledCallKeys.has(settled.callKey)) settlements.push(settled);
    pendingApprovalMap.delete(settled.callKey);
    pendingDeferredMap.delete(settled.callKey);
  }
  for (const [key, { slot, commandId, approval }] of approvalNotifications) {
    if (knownLeafSettlements.has(key) || finalSettlements.some(s => s.callKey === key)) recordConsumedNotification(slot, commandId);
    else if (approval?.approved && slot.kind === "approval" && outcome.parkedApprovals?.some(app =>
      app.callKey === key && app.ticket.requestId === slot.requestId)) {
      // The decision was used to move this call behind another pending source. Keep its
      // binding on the same parking cut so a restart can resume it without another vote.
      recordConsumedNotification(slot, commandId ?? slot.requestId, approval);
    }
  }
  if (outcome.fatalDispatchError) throw outcome.fatalDispatchError;

  return {
    kind: "turn",
    ...(turn || recoveredCallsForOrphanTurn.length ? { turn: header } : {}),
    outcome: {
      ...outcome, unconfirmedEffects: [...(parked?.unconfirmedEffects ?? []), ...unconfirmedEffects],
      hardBudgetExceeded: outcome.hardBudgetExceeded || checkHardBudgetExceeded(),
    },
    consumedNotifications, writerUpdates, extraFactEvents,
  };
}

function resolveRecoveredOrigin(reconstructed: ReconstructedRunState) {
  return reconstructed.persistedSpec?.target
    ? {
        provider: reconstructed.persistedSpec.target.provider,
        endpoint: reconstructed.persistedSpec.target.endpoint,
        authDomain: reconstructed.persistedSpec.target.authDomain,
        protocol: reconstructed.persistedSpec.target.protocol,
        model: reconstructed.persistedSpec.target.model,
      }
    : {
        provider: "recovered",
        endpoint: "recovered",
        authDomain: "recovered",
        protocol: "recovered",
        model: "recovered",
      };
}
