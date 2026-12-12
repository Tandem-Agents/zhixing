import {
  childMembership, recordedParent, checkpointWakeAt, inspectOutcome, JournalOperationFailure, UnconfirmedJournalAppend,
  definitiveAppendError, appendCommandBatch, isCurrentWriter, deliveredUserInputs, readJournalCommandReceipt,
  snapshotOnlyNotifications, createInitialReducedRunState, applyJournalEntriesToState, matchingParkedDecision, approvalOutcome,
} from "./journal-state-reducer.js";
import type { SharedBudgetLineageCoordinator } from "./budget-lineage.js";
import type { RunCommitChannel } from "./commit-channel.js";
import { releaseForeground } from "./foreground.js";
import { ForegroundPolicy } from "./run-spec.js";
import {
  CommandAlreadyAdmittedExternallyError,
  IdempotencyConflictError,
  StaleWriterEpochError,
  VersionConflictError,
  encodeNotificationSlotKey,
  parseNotificationSlotKey,
  type BudgetLease,
  type CanonicalItem,
  type CommandReceipt,
  type DurabilityRequiredReason,
  type EngineCommand,
  type EngineRunSpec,
  type EngineToolSpec,
  type FactEvent,
  type JournalPort,
  type JournalRecord,
  type JournalRunSnapshot,
  type JournalTransactionOperation,
  type ModelPort,
  type NormalizedTokenUsage,
  type NotificationSlotTarget,
  type PolicyGate,
  type RunTerminal,
  type StructuredEngineError,
  type ToolSettlementItem,
  type UnconfirmedEffectRecord,
} from "./contracts.js";
import type { DualSpeedEventHub } from "./memory-journal.js";
import type { SendViewProjector } from "./projector.js";
import type { DurableRecoveryOrchestrator } from "./recovery-orchestrator.js";
import { RunExecutionSlots, type ResourceLockCoordinator } from "./resource-lock.js";
import {
  unwrapInMemoryBudgetLease,
} from "./retry-and-budget.js";
import { assertInputCapacity, inputAdmission, readQueuedInput } from "./run-inbox.js";
import { RUN_LIMITS } from "./run-limits.js";
import type {
  CommandReceiptStore,
  NativeSteerPlan,
  RunInboxCoordinator,
} from "./run-inbox.js";
import type { ChildObservation, RunTreeCoordinator } from "./run-tree.js";
import type { ApprovalWaitOutcome } from "./contracts.js";
import type { CausalToolScheduler } from "./scheduler.js";
import type { RunWriterLivenessGuard } from "./writer-liveness.js";

export interface BufferedApprovalEntry {
  readonly commandId: string;
  readonly approved: boolean;
  readonly reason?: string;
  readonly editedArgs?: Readonly<Record<string, unknown>>;
}

export interface ParkedRunWaiter {
  readonly parkedStateVersion: number;
  readonly waitingFor?: readonly string[];
  readonly writerEpoch: number;
  readonly runId: string;
  readonly inputId: string;
  spec: EngineRunSpec;
  readonly jobTools?: ReadonlyMap<string, EngineToolSpec>;
  readonly autoGrantStrategyMetaTools: boolean;
  readonly eventHub: DualSpeedEventHub;
  readonly policyGate: PolicyGate;
  budgetLease: BudgetLease;
  appliedDetachedTransferId?: string;
  readonly revokedTools: Set<string>;
  allToolsRevoked: boolean;
  readonly depth: number;
  readonly terminalPromise: Promise<RunTerminal>;
  readonly resolveTerminal: (terminal: RunTerminal) => void;
  readonly rejectTerminal: (err: unknown) => void;
}

export type SealTerminalParams = {
  readonly nominalStatus: "completed" | "limit_exceeded" | "failed";
  readonly finalOutputText: string;
  readonly error?: StructuredEngineError;
  readonly durabilityRequired?: {
    readonly reason: DurabilityRequiredReason;
    readonly callKey?: string;
  };
};

interface ApprovalWaiter {
  readonly registeredAtVersion: number;
  resolve(outcome: ApprovalWaitOutcome): void;
  reject(error: unknown): void;
  pending?: {
    readonly command: Extract<EngineCommand, { type: "approval_decision" }>;
    readonly commandId: string;
    readonly digest: string;
    readonly error: UnconfirmedJournalAppend;
    readonly consumingBuffered: boolean;
    checkedThrough: number;
  };
}

export interface ActiveRunContext extends Pick<JournalPort, "admitStart" | "tryAcquireExecutionSlot"> {
  readonly runId: string;
  readonly inputId: string;
  spec: EngineRunSpec;
  checkpointBindings?: ReadonlyMap<string, EngineToolSpec>;
  readonly branchId: string;
  readonly eventHub: DualSpeedEventHub;
  readonly abortController: AbortController;
  readonly lockCoordinator: ResourceLockCoordinator;
  slotLimiter: RunExecutionSlots;
  readonly policyGate: PolicyGate;
  readonly autoGrantStrategyMetaTools: boolean;
  budgetLease: BudgetLease;
  readonly preDetachBudgetLeaseByTransferId: Map<string, BudgetLease>;
  budgetAuthorityMissing?: boolean;
  appliedDetachedTransferId?: string;
  readonly knownForegroundChildIds: Set<string>;
  readonly depth: number;
  readonly parentRunId?: string;
  overrideDeadlineAtMs?: number;
  rearmDeadlineTimer?: (deadlineAtMs: number) => void;
  retainDeadline?: () => () => void;
  strategyScopeId?: string;
  readonly projector: SendViewProjector;
  readonly commitChannel: RunCommitChannel;
  readonly inbox: RunInboxCoordinator;
  readonly writerLiveness: RunWriterLivenessGuard;
  readonly discoveredTools: Set<string>;
  readonly trackedContextValues: Map<string, string>;
  readonly approvalCalls: Map<string, string>;
  readonly bufferedApprovals: Map<string, BufferedApprovalEntry>;
  readonly consumedApprovalIds: Set<string>;
  readonly approvalWaiters: Map<string, ApprovalWaiter>;
  readonly onRevocation: (check: () => void) => () => void;
  readonly notifyRevocation: () => void;
  readonly revokedTools: Set<string>;
  allToolsRevoked: boolean;
  currentStep: number;
  cancelAccepted: boolean;
  cancelPendingCount: number;
  readonly cancelPendingWaiters: Set<() => void>;
  cancelReason?: string;
  deadlineExceeded: boolean;
  activeScheduler?: CausalToolScheduler;
  items: CanonicalItem[];
  /** Completion events already committed or queued for this driver. Rebuilt from facts on claim. */
  reportedCalls?: Set<string>;
  settlements: ToolSettlementItem[];
  unconfirmedEffects: UnconfirmedEffectRecord[];
  totalUsage: NormalizedTokenUsage;
  closingTerminalParams?: SealTerminalParams;
  driverExited: boolean;
  superseded?: StaleWriterEpochError;
  foregroundEnd?: AbortController;
  terminal?: RunTerminal;
  terminalPromise: Promise<RunTerminal>;
  resolveTerminal: (terminal: RunTerminal) => void;
  rejectTerminal: (err: unknown) => void;
}

/**
 * Counts admitted-but-unconsumed `append_input | steer` commands in a `JournalRunSnapshot`
 * (compaction-safe: cross-checks `input_accepted` facts & buffered `queued_input` slots against
 * consumed `user_input` canonical items and sealed terminal `unconsumedInputs`).
 */
export function countUnconsumedAcceptedInputsInSnapshot(snap: JournalRunSnapshot): number {
  const consumedOrSealed = new Set<string>();
  for (const item of deliveredUserInputs(snap)) consumedOrSealed.add(item.commandId);
  if (snap.terminal) {
    for (const u of snap.terminal.unconsumedInputs) {
      consumedOrSealed.add(u.commandId);
    }
  }
  const pendingIds = new Set<string>();
  for (const f of snap.facts) {
    if (f.type === "input_accepted" && !consumedOrSealed.has(f.commandId)) {
      pendingIds.add(f.commandId);
    }
  }
  if (snap.bufferedNotifications) {
    for (const [keyOrSlot, entry] of Object.entries(snap.bufferedNotifications)) {
      if (entry.payload["notificationKind"] !== "queued_input") continue;
      const parsed = parseNotificationSlotKey(keyOrSlot);
      const cmdId = entry.commandId ?? (parsed?.kind === "input" ? parsed.commandId : undefined);
      if (cmdId && !consumedOrSealed.has(cmdId)) {
        pendingIds.add(cmdId);
      }
    }
  }
  return pendingIds.size;
}

export interface DurableControlPlaneDeps {
  readonly externalWritesPossible: boolean;
  readonly hasPendingWriter: (runId: string) => boolean;
  readonly controlBusy: (runId: string) => boolean;
  readonly journal: JournalPort;
  readonly modelPort: ModelPort;
  readonly activeRuns: Map<string, ActiveRunContext>;
  readonly parkedWaiters: Map<string, ParkedRunWaiter>;
  readonly closedRunOrder: Set<string>;
  readonly receipts: CommandReceiptStore;
  readonly runTree: RunTreeCoordinator;
  readonly recoveryOrchestrator: DurableRecoveryOrchestrator;
  readonly budgetCoordinator: SharedBudgetLineageCoordinator;
  readonly autoResumeParked: boolean;
  readonly withRunControlLock: <T>(runId: string, fn: () => Promise<T>, control?: boolean) => Promise<T>;
  readonly commitJournal: (
    ctx: ActiveRunContext,
    entries: readonly JournalRecord["entry"][],
  ) => Promise<number>;
  readonly retryExitedSealLocked: (ctx: ActiveRunContext) => Promise<void>;
  readonly notifyCancelPendingWaiters: (ctx: ActiveRunContext) => void;
  readonly rehomeForegroundDescendants: (
    parentRunId: string,
    parentDetachedLease: BudgetLease,
    transferId?: string,
  ) => void;
  readonly resumeRun: (runId: string, parkedEpoch: number) => Promise<unknown>;
}

type ApprovalCommand = Extract<EngineCommand, { type: "approval_decision" }>;

function notification(
  command: ApprovalCommand | Extract<EngineCommand, { type: "external_job_result" }>, commandId: string,
): JournalRecord["entry"] {
  if (command.type === "approval_decision") {
    const { requestId, approved, reason, editedArgs } = command;
    if (typeof approved !== "boolean") throw new TypeError("Approval decisions require a boolean.");
    return {
      kind: "buffered_notification", requestId, slot: { kind: "approval", requestId }, commandId,
      payload: { notificationKind: command.type, approvalRequestId: requestId, approved,
        ...(reason !== undefined ? { reason } : {}), ...(editedArgs ? { editedArgs } : {}) },
    };
  }
  const { jobId, callKey, outcome, writerStopped } = command;
  const slot: NotificationSlotTarget = callKey ? { kind: "extjob_keyed", jobId, callKey } : { kind: "extjob_bare", jobId };
  return {
    kind: "buffered_notification", requestId: jobId, slot, commandId,
    payload: { notificationKind: command.type, jobId, outcome,
      ...(callKey ? { callKey } : {}), ...(writerStopped !== undefined ? { writerStopped } : {}) },
  };
}

function approvalConsumption(ctx: ActiveRunContext, command: ApprovalCommand, commandId: string): JournalRecord["entry"] {
  const { requestId, approved, reason, editedArgs } = command;
  const callKey = ctx.approvalCalls.get(requestId);
  if (callKey === undefined) throw new Error("Cannot consume an approval without its invocation.");
  return {
    kind: "notification_consumed", requestId, slot: { kind: "approval", requestId }, commandId,
    approval: { callKey, approved, ...(reason !== undefined ? { reason } : {}), ...(editedArgs ? { editedArgs } : {}) },
  };
}

function rememberUnconfirmedApproval(
  waiter: ApprovalWaiter, commandId: string, digest: string,
  command: Extract<EngineCommand, { type: "approval_decision" }>, error: UnconfirmedJournalAppend, consumingBuffered: boolean,
): void {
  // A version hint need not advance if the append actually failed. Observe its first readable cut.
  waiter.pending = { command, commandId, digest, error, consumingBuffered, checkedThrough: error.attempt.version - 1 };
}

function deliverApproval(ctx: ActiveRunContext, waiter: ApprovalWaiter, cmd: Extract<EngineCommand, { type: "approval_decision" }>): void {
  if (ctx.approvalWaiters.get(cmd.requestId) !== waiter) return;
  ctx.approvalWaiters.delete(cmd.requestId);
  ctx.bufferedApprovals.delete(cmd.requestId);
  ctx.consumedApprovalIds.add(cmd.requestId);
  waiter.resolve(approvalOutcome(cmd));
}

// The transaction sets an absolute cutoff. Its acknowledgement may still hold the control lock.
export function syncCommittedDeadline(ctx: ActiveRunContext, snap: JournalRunSnapshot): void {
  const at = snap.runDeadlineAtMs;
  if (snap.writerEpoch !== ctx.commitChannel.writerEpoch || snap.version < ctx.commitChannel.version ||
    at === undefined || !Number.isFinite(at) || at === ctx.overrideDeadlineAtMs) return;
  ctx.overrideDeadlineAtMs = at;
  ctx.rearmDeadlineTimer?.(at);
}

function controlCursor(ctx: ActiveRunContext): number {
  let version = ctx.commitChannel.version;
  for (const waiter of ctx.approvalWaiters.values()) {
    if (waiter.pending) version = Math.min(version, waiter.pending.checkedThrough);
  }
  return version;
}

function nextControlSeq(snap: JournalRunSnapshot): number {
  return Math.max(snap.facts.reduce((n, f) => Math.max(n, f.seq), 0),
    snap.items.reduce((n, item) => Math.max(n, item.seq), 0)) + 1;
}


function applyCommittedRevocation(target: ActiveRunContext | ParkedRunWaiter, name?: string): void {
  if (name) {
    if (target.revokedTools.has(name)) return;
    target.revokedTools.add(name);
  } else {
    if (target.allToolsRevoked) return;
    target.allToolsRevoked = true;
  }
  if ("notifyRevocation" in target) target.notifyRevocation();
}

type RunResultReader = Pick<ActiveRunContext, "eventHub" | "resolveTerminal">;
type RunListener = (snapshot?: JournalRunSnapshot, promoted?: boolean) => void;
interface RunWatcher {
  wake(waiter: ParkedRunWaiter): void;
  drive(ctx: ActiveRunContext): () => void;
  follow(reader: RunResultReader): () => void;
  track(listener: RunListener): () => void;
  rescan(): void;
}

export class DurableControlPlane {
  private readonly runWatchers = new Map<string, RunWatcher>();
  constructor(private readonly deps: DurableControlPlaneDeps) {}

  /** A claim ends this driver's waits, never the logical run or the older writer's target protection. */
  retireSuperseded(ctx: ActiveRunContext, epoch: number): void {
    if (epoch <= ctx.commitChannel.writerEpoch || ctx.superseded) return;
    ctx.superseded = new StaleWriterEpochError(ctx.runId, ctx.commitChannel.writerEpoch, epoch);
    ctx.foregroundEnd?.abort();
    ctx.abortController.abort(ctx.superseded);
    if (this.deps.activeRuns.get(ctx.runId) === ctx) {
      this.deps.activeRuns.delete(ctx.runId);
      this.deps.recoveryOrchestrator.releaseRun(ctx.runId);
    }
  }

  attachExternalRecordSync(targetCtx: ActiveRunContext): void {
    targetCtx.commitChannel.setOnExternalRecords((records, snap, previousVersion) => {
      this.reconcileExternalStateLocked(targetCtx, records, snap, previousVersion);
    });
    targetCtx.commitChannel.setShouldInvalidateTerminal((snap, draft) => {
      if (snap.cancelAccepted && !draft.cancelAccepted) {
        return true;
      }
      // A transfer can retire a provisional child effect even after raw records were compacted.
      return draft.unconfirmedEffects.length !== targetCtx.unconfirmedEffects.length ||
        draft.unconfirmedEffects.some((effect, index) => effect !== targetCtx.unconfirmedEffects[index]) ||
        targetCtx.inbox.hasUnsealedPendingInputsLocked(draft.unconsumedInputs);
    });
  }

  resolveAttemptLease(ctx: ActiveRunContext, attemptId: string): Promise<BudgetLease> {
    const { activeRuns, budgetCoordinator, withRunControlLock } = this.deps;
    return budgetCoordinator.resolveLiveAttemptBudgetLease({
      runId: ctx.runId, state: ctx, attemptId, writerEpoch: ctx.commitChannel.writerEpoch,
      sync: async snap => {
        const live = activeRuns.get(snap.runId);
        if (live) await this.syncActiveRunWithExternalJournal(live, snap);
      },
      locked: read => withRunControlLock(ctx.runId, read),
      child: this.deps.runTree.getSubRunLink(ctx.runId),
    });
  }

  /**
   * Reconciles an externally advanced journal snapshot into `targetCtx` when the caller ALREADY
   * holds `withRunControlLock(targetCtx.runId)` (e.g. inside `withOrderedRunLocks`), ALWAYS pairing
   * `reconcileExternalStateLocked` with `targetCtx.commitChannel.syncExternalSnapshot`!
   */
  async syncActiveRunWithExternalJournalAlreadyLocked(
    targetCtx: ActiveRunContext,
    knownSnap?: JournalRunSnapshot,
  ): Promise<void> {
    if (targetCtx.commitChannel.closed) return;
    const prevVer = targetCtx.commitChannel.version;
    const freshSnap =
      knownSnap && knownSnap.version > prevVer
        ? knownSnap
        : this.deps.externalWritesPossible
          ? await this.deps.budgetCoordinator.readLineageSnapshot(targetCtx.runId, false)
          : await this.deps.journal.snapshot(targetCtx.runId);
    if (!freshSnap) return;
    if (!isCurrentWriter(freshSnap, targetCtx.commitChannel.writerEpoch)) {
      this.retireSuperseded(targetCtx, freshSnap.writerEpoch);
      if (freshSnap.writerEpoch >= targetCtx.commitChannel.writerEpoch) {
        targetCtx.eventHub.catchUpAuthoritativeFacts(freshSnap.facts, freshSnap.version);
        if (freshSnap.terminal) targetCtx.resolveTerminal(freshSnap.terminal);
      }
      return;
    }
    let from = prevVer;
    for (const waiter of targetCtx.approvalWaiters.values()) {
      if (waiter.pending) from = Math.min(from, waiter.pending.error.attempt.version);
    }
    const rawDelta = freshSnap.version > from ? await this.deps.journal.read(targetCtx.runId, from) : [];
    await this.applyExternalViewLocked(targetCtx, freshSnap, rawDelta);
  }

  /** Both a cold cut and a live delta use the reducer's first matching owner. */
  restoreApprovals(ctx: ActiveRunContext, buffers: ReadonlyMap<string, {
    readonly commandId?: string; readonly payload: Readonly<Record<string, unknown>>;
  }>, consumed: Iterable<string>): void {
    for (const key of consumed) {
      const slot = parseNotificationSlotKey(key);
      if (slot?.kind !== "approval") continue;
      ctx.consumedApprovalIds.add(slot.requestId);
      ctx.bufferedApprovals.delete(slot.requestId);
    }
    for (const [key, entry] of buffers) {
      const slot = parseNotificationSlotKey(key);
      if (slot?.kind !== "approval" || !matchingParkedDecision(slot, k => buffers.get(k))) continue;
      const { requestId } = slot;
      if (ctx.consumedApprovalIds.has(requestId) || ctx.bufferedApprovals.has(requestId)) continue;
      const { decision, reason, editedArgs } = approvalOutcome(entry.payload);
      ctx.bufferedApprovals.set(requestId, { commandId: entry.commandId ?? requestId, approved: decision === "approved", reason, editedArgs });
      const waiter = ctx.approvalWaiters.get(requestId);
      if (waiter && !waiter.pending) {
        // A conflict can be reconciled on the commit queue. Consume after that append leaves it.
        void this.deps.withRunControlLock(ctx.runId, async () => {
          if (ctx.approvalWaiters.get(requestId) === waiter)
            await this.consumeBufferedApprovalLocked(ctx, requestId);
        }).catch(error => waiter.reject(error));
      }
    }
  }

  /** Local and observed buffered approvals are claimed by the invocation that owns the ticket. */
  async consumeBufferedApprovalLocked(ctx: ActiveRunContext, requestId: string): Promise<void> {
    const buffered = ctx.bufferedApprovals.get(requestId);
    const waiter = ctx.approvalWaiters.get(requestId);
    if (!buffered || !waiter || waiter.pending) return;
    const { commandId, approved, reason, editedArgs } = buffered;
    const command = { type: "approval_decision" as const, requestId, approved,
      ...(reason !== undefined ? { reason } : {}), ...(editedArgs ? { editedArgs } : {}) };
    let digest: string | undefined;
    try {
      const admitted = this.deps.receipts.get(ctx.runId, commandId) ??
        await readJournalCommandReceipt(this.deps.journal, ctx.runId, commandId);
      if (ctx.approvalWaiters.get(requestId) !== waiter) return;
      const entries = [approvalConsumption(ctx, command, commandId)];
      if (admitted) {
        digest = admitted.digest;
        entries.push({ kind: "command_receipt", commandId, digest: admitted.digest, receipt: { ...admitted.receipt, status: "consumed" } });
      }
      await this.deps.commitJournal(ctx, entries);
      deliverApproval(ctx, waiter, command);
      this.deps.receipts.markConsumed(ctx.runId, commandId);
    } catch (error) {
      // Keep the proposal on this waiter when the commit is uncertain. The owner observer rechecks it.
      if (error instanceof UnconfirmedJournalAppend && digest !== undefined) {
        rememberUnconfirmedApproval(waiter, commandId, digest, command, error, true);
      } else {
        waiter.reject(definitiveAppendError(error) || error instanceof JournalOperationFailure ? error : new JournalOperationFailure(error));
      }
    }
  }

  private async deliverConfirmedApprovals(ctx: ActiveRunContext, snap: JournalRunSnapshot, records: readonly JournalRecord[]): Promise<void> {
    if (!isCurrentWriter(snap, ctx.commitChannel.writerEpoch)) return;
    for (const waiter of ctx.approvalWaiters.values()) {
      const pending = waiter.pending;
      if (!pending || pending.error.attempt.epoch !== snap.writerEpoch) continue;
      const original = pending.error;
      pending.checkedThrough = snap.version;
      const proof = records.find(r => r.writerEpoch === original.attempt.epoch && r.version > original.attempt.version && r.version <= snap.version &&
        r.entry.kind === "command_receipt" && r.entry.commandId === pending.commandId && r.entry.digest === pending.digest && r.entry.receipt.status === "consumed");
      const binding = records.find(r => r.writerEpoch === original.attempt.epoch && r.version > original.attempt.version && r.version <= snap.version &&
        r.entry.kind === "notification_consumed" && r.entry.commandId === pending.commandId &&
        r.entry.requestId === pending.command.requestId && r.entry.approval?.callKey === ctx.approvalCalls.get(pending.command.requestId));
      if (!proof || !binding) {
        const result = await inspectOutcome(this.deps.journal, ctx.runId, original.attempt, { records, snapshot: snap });
        if (result === "absent") {
          waiter.pending = undefined;
          if (pending.consumingBuffered) waiter.reject(new JournalOperationFailure(original.cause));
          else if (ctx.bufferedApprovals.has(pending.command.requestId))
            await this.consumeBufferedApprovalLocked(ctx, pending.command.requestId);
        }
        continue;
      }
      const linkedSlot = snap.notificationSlotByCommandId?.[pending.commandId];
      if (linkedSlot !== undefined && linkedSlot !== encodeNotificationSlotKey({ kind: "approval", requestId: pending.command.requestId })) continue;
      const request = snap.facts.findLast(f => f.type === "approval_requested" && f.ticket.requestId === pending.command.requestId);
      if (request && request.version <= waiter.registeredAtVersion) deliverApproval(ctx, waiter, pending.command);
    }
  }

  private async applyExternalViewLocked(ctx: ActiveRunContext, snap: JournalRunSnapshot, records: readonly JournalRecord[]): Promise<void> {
    const previous = ctx.commitChannel.version;
    const delta = records.filter(r => r.version > previous && r.version <= snap.version);
    this.reconcileExternalStateLocked(ctx, delta, snap);
    if (snap.version > previous) ctx.commitChannel.syncExternalSnapshot(snap, delta);
    await this.deliverConfirmedApprovals(ctx, snap, records);
  }

  /**
   * Acquires `withRunControlLock(targetCtx.runId)` and reconciles external journal state +
   * `commitChannel` version/seq/fact stream atomically (`[BUG-5.1]`, `[BUG-5.2]`).
   */
  async syncActiveRunWithExternalJournal(
    targetCtx: ActiveRunContext,
    knownSnap?: JournalRunSnapshot,
  ): Promise<void> {
    await this.deps.withRunControlLock(targetCtx.runId, () =>
      this.syncActiveRunWithExternalJournalAlreadyLocked(targetCtx, knownSnap),
    );
  }

  /**
   * Starts an adaptive external control-plane poller (`20ms` active -> `100ms` idle backoff) using
   * lightweight single-file `peekRunVersionHint` before reading `snapshot()` + `read()`, and
   * synchronizing BOTH `ActiveRunContext` and `RunCommitChannel` under `withRunControlLock`.
   */
  watchReconstructedWriter(runId: string): void {
    if (this.deps.externalWritesPossible) this.runWatcher(runId).rescan();
  }

  startExternalControlPoller(ctx: ActiveRunContext): () => void {
    return this.deps.externalWritesPossible ? this.runWatcher(ctx.runId).drive(ctx) : () => {};
  }

  followCommittedResult(runId: string, reader: RunResultReader): () => void {
    return this.deps.externalWritesPossible ? this.runWatcher(runId).follow(reader) : () => {};
  }

  observeRun(runId: string, listener: RunListener): () => void {
    return this.runWatcher(runId).track(listener);
  }

  /** Membership can outlive the local writer, but never keeps the process alive. */
  observeChild(runId: string): ChildObservation {
    const { activeRuns, parkedWaiters, externalWritesPossible, journal } = this.deps;
    const local = activeRuns.get(runId) ?? parkedWaiters.get(runId);
    let release!: () => void;
    const result = new Promise<RunTerminal | undefined>(resolve => {
      let stop: (() => void) | undefined;
      const finish = (terminal?: RunTerminal) => {
        stop?.();
        stop = undefined;
        resolve(terminal);
      };
      release = () => finish();
      if (externalWritesPossible) stop = this.observeRun(runId, (snap, promoted) => {
        if (!snap || snap.closed || promoted) finish(snap?.terminal);
      });
      if (local) {
        void local.terminalPromise.then(finish, error => {
          if (!externalWritesPossible || !(error instanceof StaleWriterEpochError)) release();
        });
      } else if (!externalWritesPossible) {
        void journal.snapshot(runId).then(snap => finish(snap?.terminal), release);
      }
    });
    return { result, release };
  }

  /** One journal observer serves the driver, public readers, child links and writer proofs. */
  private runWatcher(runId: string): RunWatcher {
    const previous = this.runWatchers.get(runId);
    if (previous) return previous;
    const { journal, hasPendingWriter } = this.deps;
    const delaysMs = [20, 35, 60, 100] as const;
    const readers = new Map<DualSpeedEventHub, { reader: RunResultReader; references: number; version: number }>();
    const links = new Set<RunListener>();
    let linkVersion = Infinity;
    let active: ActiveRunContext | undefined;
    let parkCheck: { waiter: ParkedRunWaiter; through: number; checkAt: number | null } | undefined;
    let proofVersion = 0;
    let rescanRequested = false;
    let delayIdx = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let checking = false;
    let disposed = false;
    // The child may close in another process without changing the parent version.
    const childVersions = new Map<string, number>();
    const polling = () => (!!parkCheck?.waiter.waitingFor?.length && this.deps.parkedWaiters.get(runId) === parkCheck.waiter) ||
      (active !== undefined && !active.commitChannel.closed) || readers.size > 0 || links.size > 0 || hasPendingWriter(runId);
    const needed = () => polling() ||
      (parkCheck?.checkAt != null && this.deps.parkedWaiters.get(runId) === parkCheck.waiter);
    const schedule = (): void => {
      if (disposed) return;
      if (!needed()) {
        disposed = true;
        if (timer) clearTimeout(timer);
        this.runWatchers.delete(runId);
        return;
      }
      if (checking) return;
      // Without live observers a parked run only needs its deadline, not a polling loop.
      const due = parkCheck?.checkAt ? Math.max(1, parkCheck.checkAt - Date.now()) : undefined;
      const delay = polling() || !due ? Math.min(delaysMs[delayIdx]!, due ?? Infinity) : Math.min(due, 2_147_483_647);
      if (timer) clearTimeout(timer);
      timer = setTimeout(tick, delay);
      if (readers.size) timer.ref?.(); else timer.unref?.();
    };
    const check = async (): Promise<void> => {
      const live = active && !active.commitChannel.closed ? active : undefined;
      const liveVersion = live ? controlCursor(live) : Infinity;
      const waiter = this.deps.autoResumeParked ? this.deps.parkedWaiters.get(runId) : undefined;
      if (waiter !== parkCheck?.waiter) parkCheck = waiter ? { waiter, through: -1, checkAt: null } : undefined;
      const wake = parkCheck;
      let known = Math.min(linkVersion, liveVersion, hasPendingWriter(runId) ? proofVersion : Infinity, wake?.through ?? Infinity);
      for (const item of readers.values()) known = Math.min(known, item.version);
      let childReady = false;
      for (const id of waiter?.waitingFor ?? []) {
        const hint = await journal.peekRunVersionHint?.(id);
        if (hint !== undefined && hint === childVersions.get(id)) continue;
        const child = await journal.snapshot(id);
        if (child?.terminal) { childReady = true; break; }
        if (child) childVersions.set(id, child.version);
      }
      const expired = childReady || (wake?.checkAt != null && wake.checkAt > 0 && wake.checkAt <= Date.now());
      if (expired) known = -1;
      const hint = expired ? undefined : await journal.peekRunVersionHint?.(runId);
      if (hint !== undefined && hint <= known) return;
      const snap = await journal.snapshot(runId);
      if (!snap) for (const end of links) end();
      if (!snap || snap.version <= known || disposed || !needed()) return;
      for (const [hub, item] of readers) {
        if (item.version >= snap.version) continue;
        // The live commit channel already publishes its own versioned facts and progress.
        if (!live || snap.closed || hub !== live.eventHub || snap.writerEpoch !== live.commitChannel.writerEpoch) hub.catchUpAuthoritativeFacts(snap.facts, snap.version);
        item.version = snap.version;
        if (snap.terminal) {
          item.reader.resolveTerminal(snap.terminal);
          readers.delete(hub);
        }
      }
      if (snap.terminal) {
        this.finalizeParkedWaiterOnClosedRun(runId, snap.facts, snap.version, snap.terminal);
        // A fenced driver can still be blocked after the new writer sealed its child.
        const previous = links.size && this.deps.activeRuns.get(runId);
        if (previous) {
          previous.eventHub.catchUpAuthoritativeFacts(snap.facts, snap.version);
          previous.resolveTerminal(snap.terminal);
        }
      }
      if (live && live === active && !live.commitChannel.closed && liveVersion < snap.version) {
        syncCommittedDeadline(live, snap);
        // A read may have started before the channel advanced. Never queue
        // the watcher behind a transaction whose acknowledgement is pending.
        if (controlCursor(live) < snap.version) {
          if (!snap.closed && snap.writerEpoch === live.commitChannel.writerEpoch && this.deps.controlBusy(runId)) return;
          await this.syncActiveRunWithExternalJournal(live, snap);
        }
        if (active === live && (snap.closed || snap.writerEpoch > live.commitChannel.writerEpoch)) {
          live.foregroundEnd?.abort();
          active = undefined;
        }
      }
      if (snap.version > linkVersion) {
        linkVersion = snap.version;
        const promotion = snap.facts.find(f => f.type === "subrun_promoted_to_background");
        if (promotion) this.deps.runTree.syncExternalDetachFact(promotion);
        for (const observe of links) observe(snap, !!promotion);
      }
      if (hasPendingWriter(runId) && proofVersion < snap.version) {
        rescanRequested = false;
        await this.deps.recoveryOrchestrator.refreshWriterProofs(snap);
        if (!rescanRequested) proofVersion = snap.version;
      }
      if (wake && (expired || snap.version > wake.through)) {
        wake.checkAt = snap.parked && this.deps.parkedWaiters.get(runId) === wake.waiter
          ? await this.wakeParkedIfReady(snap, childReady)
          : null;
        // Only a completed check retires this version. An in-flight call cannot retire a newer request.
        wake.through = snap.version;
      }
      delayIdx = 0;
    };
    const tick = (): void => {
      timer = undefined;
      if (disposed || !needed()) { schedule(); return; }
      checking = true;
      delayIdx = Math.min(delayIdx + 1, delaysMs.length - 1);
      void check().catch(() => undefined).finally(() => { checking = false; schedule(); });
    };
    const watcher: RunWatcher = {
      wake(waiter) {
        parkCheck = { waiter, through: -1, checkAt: 0 };
        if (!checking) {
          if (timer) clearTimeout(timer);
          tick();
        }
      },
      drive(ctx) {
        active = ctx;
        schedule();
        return () => { if (active === ctx) active = undefined; schedule(); };
      },
      follow(reader) {
        const hub = reader.eventHub;
        const item = readers.get(hub) ?? { reader, references: 0, version: -1 };
        readers.set(hub, item);
        item.references++;
        schedule();
        let released = false;
        return () => {
          if (!released && readers.get(hub) === item && --item.references === 0) readers.delete(hub);
          released = true;
          schedule();
        };
      },
      track(listener) {
        links.add(listener);
        linkVersion = -1;
        schedule();
        return () => {
          links.delete(listener);
          if (!links.size) linkVersion = Infinity;
          schedule();
        };
      },
      rescan() {
        proofVersion = 0;
        rescanRequested = true;
        if (!timer && !checking) tick(); else schedule();
      },
    };
    this.runWatchers.set(runId, watcher);
    return watcher;
  }

  /** Must be called while holding `withRunControlLock(targetCtx.runId)`. */
  reconcileExternalStateLocked(
    targetCtx: ActiveRunContext,
    records: readonly JournalRecord[],
    snap: JournalRunSnapshot,
    previousVersion = targetCtx.commitChannel.version,
  ): void {
    const reduced = createInitialReducedRunState({
      runId: snap.runId, inputId: snap.openInputId ?? "", payloadDigest: "", writerEpoch: snap.writerEpoch,
    });
    Object.assign(reduced.notificationSlotByCommandId, snap.notificationSlotByCommandId);
    for (const { key, slotKey, entry } of snapshotOnlyNotifications(snap, records))
      reduced.bufferedNotifications[slotKey] = { ...entry, requestId: key, version: entry.version ?? 0 };
    for (const { entry, version, writerEpoch } of records) {
      if (entry.kind !== "buffered_notification" && entry.kind !== "notification_consumed") continue;
      reduced.version = version - 1;
      applyJournalEntriesToState(reduced, writerEpoch, [entry], { storeRecords: false, cloneAndFreezeEntries: false });
    }
    const bufferedBySlotKey = new Map(Object.entries(reduced.bufferedNotifications));

    if (snap.cancelAccepted && !targetCtx.cancelAccepted) {
      const cancelFact = [...snap.facts]
        .reverse()
        .find(
          (f): f is Extract<FactEvent, { type: "cancel_accepted" }> => f.type === "cancel_accepted",
        );
      targetCtx.cancelAccepted = true;
      targetCtx.cancelReason = cancelFact?.reason;
      targetCtx.abortController.abort(
        new DOMException(cancelFact?.reason ?? "Run cancelled", "AbortError"),
      );
    }
    if (snap.allToolsRevoked) applyCommittedRevocation(targetCtx);
    for (const name of snap.revokedTools ?? []) applyCommittedRevocation(targetCtx, name);
    syncCommittedDeadline(targetCtx, snap);

    this.restoreApprovals(targetCtx, bufferedBySlotKey, Object.keys(reduced.consumedNotifications));

    const consumedUserCmdIds = new Set<string>();
    for (const item of deliveredUserInputs(snap)) consumedUserCmdIds.add(item.commandId);
    for (const item of deliveredUserInputs({ facts: snap.facts, items: targetCtx.items })) consumedUserCmdIds.add(item.commandId);
    const allFacts: FactEvent[] = [...snap.facts];
    const seenFactKeys = new Set<string>(allFacts.map((f) => `${f.type}:${f.seq}:${f.version}`));
    for (const rec of records) {
      if (rec.entry.kind === "fact") {
        const fk = `${rec.entry.event.type}:${rec.entry.event.seq}:${rec.entry.event.version}`;
        if (!seenFactKeys.has(fk)) {
          seenFactKeys.add(fk);
          allFacts.push(rec.entry.event);
        }
      }
    }

    const promotion = allFacts.findLast(f => f.type === "subrun_promoted_to_background");
    let relations: ReturnType<typeof childMembership> | undefined;
    for (const fact of allFacts) {
      if (fact.type === "subrun_spawned" || fact.type === "subrun_spawn_failed") {
        if (fact.version <= previousVersion) continue;
        relations ??= childMembership(allFacts);
        if (relations.get(fact.childRunId) === "foreground") targetCtx.knownForegroundChildIds.add(fact.childRunId);
        else releaseForeground(targetCtx, fact.childRunId);
      } else if (fact.type === "subrun_detached_from_parent") {
        this.deps.activeRuns.get(fact.childRunId)?.foregroundEnd?.abort();
        RunExecutionSlots.promote(this.deps.journal, fact.childRunId);
        this.deps.runTree.syncExternalDetachFact(fact);
        releaseForeground(targetCtx, fact.childRunId);
        // Re-reading history after promotion must not move a prior debit onto the new slice.
        const payer = promotion && fact.version < promotion.version &&
          targetCtx.appliedDetachedTransferId === promotion.transferId
          ? targetCtx.preDetachBudgetLeaseByTransferId.get(promotion.transferId)
          : targetCtx.budgetLease;
        const innerParent = unwrapInMemoryBudgetLease(payer);
        innerParent?.applyPersistedTransferOut(
          fact.transferredTokens,
          fact.transferredCostMicros,
          fact.transferId,
        );
      } else if (fact.type === "subrun_promoted_to_background") {
        targetCtx.foregroundEnd?.abort();
        ForegroundPolicy.promote(targetCtx.policyGate, fact);
        RunExecutionSlots.promote(this.deps.journal, fact.runId);
        const link = this.deps.runTree.syncExternalDetachFact(fact);
        if (targetCtx.appliedDetachedTransferId !== fact.transferId) {
          const coordinator = this.deps.budgetCoordinator;
          const bound = coordinator.applyTransfer(targetCtx, {
            budgetLease: coordinator.restorePromotedLease(snap, fact, targetCtx.commitChannel.writerEpoch),
            enclosingTransferId: fact.transferId,
          }, link);
          this.deps.rehomeForegroundDescendants(targetCtx.runId, bound, fact.transferId);
        }
      } else if (fact.type === "cancel_accepted") {
        if (!targetCtx.cancelAccepted) {
          targetCtx.cancelAccepted = true;
          targetCtx.cancelReason = fact.reason;
          targetCtx.abortController.abort(
            new DOMException(fact.reason ?? "Run cancelled", "AbortError"),
          );
        }
      } else if (fact.type === "permission_revoked") {
        applyCommittedRevocation(targetCtx, fact.toolName);
      } else if (fact.type === "input_accepted" && fact.version > previousVersion) {
        if (consumedUserCmdIds.has(fact.commandId)) continue;
        const key = encodeNotificationSlotKey({ kind: "input", commandId: fact.commandId });
        const input = readQueuedInput(fact, bufferedBySlotKey.get(key));
        const plan = targetCtx.inbox.enqueueCommitted(input, this.deps.modelPort.steerInFlight !== undefined);
        if (plan) targetCtx.inbox.launchNativeSteerHandoff(plan, {
          modelPort: this.deps.modelPort,
          runAbortSignal: targetCtx.abortController.signal,
          isRunStopping: () => targetCtx.abortController.signal.aborted || !!targetCtx.closingTerminalParams,
        });
      }
    }
  }

  finalizeParkedWaiterOnClosedRun(
    runId: string,
    facts: readonly FactEvent[],
    upToVersion: number | undefined,
    terminal: RunTerminal | undefined,
  ): void {
    const pw = this.deps.parkedWaiters.get(runId);
    if (!pw) return;
    pw.eventHub.catchUpAuthoritativeFacts(facts, upToVersion);
    if (terminal) {
      pw.resolveTerminal(terminal);
      this.deps.parkedWaiters.delete(runId);
    }
  }

  async syncOrFinalizeParkedWaiterFromJournal(
    runId: string,
    fallbackSnap?: {
      readonly closed: boolean;
      readonly facts: readonly FactEvent[];
      readonly version: number;
      readonly terminal?: RunTerminal;
    },
  ): Promise<void> {
    if (this.deps.activeRuns.has(runId) || !this.deps.parkedWaiters.has(runId)) return;
    const retryDelaysMs = [5, 10] as const;
    let latest: JournalRunSnapshot | undefined;
    let lastErr: unknown;
    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
      try {
        const snap = await this.deps.journal.snapshot(runId);
        if (snap !== undefined) {
          latest = snap;
          break;
        }
        lastErr = new Error(`Parked run snapshot "${runId}" is missing during waiter sync.`);
      } catch (err) {
        lastErr = err;
      }
      const waitMs = retryDelaysMs[attempt];
      if (waitMs !== undefined) {
        await new Promise((r) => setTimeout(r, waitMs));
      }
    }
    const effective = latest ?? fallbackSnap;
    if (!effective) {
      if (lastErr !== undefined) {
        throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
      }
      return;
    }
    if (effective.closed) {
      this.finalizeParkedWaiterOnClosedRun(
        runId,
        effective.facts,
        effective.version,
        effective.terminal,
      );
    } else {
      this.deps.parkedWaiters
        .get(runId)
        ?.eventHub.catchUpAuthoritativeFacts(effective.facts, effective.version);
    }
  }

  scheduleParkWake(runId: string, expectedEpoch: number): void {
    const waiter = this.deps.parkedWaiters.get(runId);
    if (this.deps.autoResumeParked && waiter?.writerEpoch === expectedEpoch) this.runWatcher(runId).wake(waiter);
  }

  async parkedWakeAt(snap: JournalRunSnapshot, waiter: ParkedRunWaiter): Promise<number | null> {
    if (!snap.parked || !isCurrentWriter(snap, waiter.writerEpoch)) return null;
    const buffers = snap.bufferedNotifications;
    if (!buffers || (!snap.historicalJobCallKeys && Object.keys(buffers).some(k => parseNotificationSlotKey(k)?.kind === "extjob_bare"))) {
      const view = await this.deps.recoveryOrchestrator.reconstructRunState(snap.runId);
      if (!view) throw new Error("Cannot read the parked run for wake confirmation.");
      if (view.closed || view.writerEpoch !== waiter.writerEpoch) return null;
      if (!view.parkedState) {
        if (view.version !== snap.version) return null;
        throw new Error("The current parked checkpoint is unavailable.");
      }
      return checkpointWakeAt(view.parkedState, waiter.parkedStateVersion, view,
        key => view.bufferedNotifications.get(key), id => view.historicalJobCallKeys.get(id)?.size ?? 0);
    } else {
      const rows = await this.deps.journal.read(snap.runId, waiter.parkedStateVersion - 1);
      const entry = rows.find(row => row.version === waiter.parkedStateVersion)?.entry;
      if (entry?.kind !== "parked_state" || !entry.state) throw new Error("The current parked checkpoint is unavailable.");
      return checkpointWakeAt(entry.state, waiter.parkedStateVersion, snap,
        key => buffers[key], id => snap.historicalJobCallKeys?.[id]?.length ?? 0);
    }
  }

  private async wakeParkedIfReady(snap: JournalRunSnapshot, childReady: boolean): Promise<number | null> {
    const waiter = this.deps.parkedWaiters.get(snap.runId);
    if (!this.deps.autoResumeParked || !waiter || !isCurrentWriter(snap, waiter.writerEpoch)) return null;
    const at = await this.parkedWakeAt(snap, waiter);
    if (!childReady && (at === null || at > Date.now())) return at;
    if (this.deps.parkedWaiters.get(snap.runId) === waiter) await this.deps.resumeRun(snap.runId, waiter.writerEpoch);
    return null;
  }

  private wakeForControl(snap: JournalRunSnapshot, cmd: EngineCommand, receipt: CommandReceipt): void {
    if (!snap.parked || (cmd.type === "cancel" || cmd.type === "revoke_permission" ? receipt.status !== "consumed" : receipt.status !== "accepted_in_run")) return;
    this.scheduleParkWake(snap.runId, snap.writerEpoch);
  }

  async cancelForegroundChild(parentId: string, childId: string, reason: string, parentEpoch: number):
      Promise<RunTerminal | "detached" | "cancelled"> {
    const result = await this.deps.runTree.cancelForegroundChild(parentId, childId, reason, parentEpoch);
    if (result === "cancelled") {
      const active = this.deps.activeRuns.get(childId);
      if (active) await this.syncActiveRunWithExternalJournal(active);
      const parked = this.deps.parkedWaiters.get(childId);
      if (parked) this.scheduleParkWake(childId, parked.writerEpoch);
    }
    return result;
  }

  /** The same version cut orders a revocation against every still-attached
   * child's birth or promotion. Only the addressed run owns a command receipt. */
  private async revokeForeground(
    root: JournalRunSnapshot, fact: Extract<FactEvent, { type: "permission_revoked" }>,
    receipt: CommandReceipt, digest: string,
  ): Promise<void> {
    const { journal, activeRuns, parkedWaiters } = this.deps;
    const entries: JournalRecord["entry"][] = [
      { kind: "fact", event: fact }, { kind: "command_receipt", commandId: fact.commandId, digest, receipt },
    ];
    const family = new Map([[root.runId, root]]);
    const ops: JournalTransactionOperation[] = [
      { runId: root.runId, expectedVersion: root.version, writerEpoch: root.writerEpoch, entries },
    ];
    for (const parent of family.values()) {
      for (const [id, relation] of childMembership(parent.facts)) {
        if (relation !== "foreground" || family.has(id)) continue;
        const child = await journal.snapshot(id);
        if (!child || child.closed || recordedParent(child) !== parent.runId) continue;
        family.set(id, child);
        const event = { ...fact, runId: id, version: child.version + 1, seq: nextControlSeq(child),
          commandId: JSON.stringify([root.runId, fact.commandId]) };
        ops.push({ runId: id, expectedVersion: child.version, writerEpoch: child.writerEpoch,
          entries: [{ kind: "fact", event }] });
      }
    }
    if (ops.length === 1) {
      await journal.append(root.runId, root.version, root.writerEpoch, entries);
      return;
    }
    if (!journal.commitMultiRun) throw new Error("Foreground permission changes require an atomic multi-run journal.");
    await journal.commitMultiRun(ops);
    family.delete(root.runId);
    for (const [id, child] of family) {
      const target = activeRuns.get(id) ?? parkedWaiters.get(id);
      if (target) applyCommittedRevocation(target, fact.toolName);
      if (child.parked) this.scheduleParkWake(id, child.writerEpoch);
    }
  }

  async submitCommand(
    runId: string,
    commandId: string,
    frozenCommand: EngineCommand,
    digest: string,
    prepareColdControl?: (snapshot: JournalRunSnapshot) => Promise<void>,
  ): Promise<CommandReceipt> {
    const {
      journal,
      modelPort,
      activeRuns,
      parkedWaiters,
      closedRunOrder,
      receipts,
    } = this.deps;

    const priority = frozenCommand.type === "cancel" || frozenCommand.type === "revoke_permission";
    const admit = () => this.deps.withRunControlLock(
      runId,
      async (): Promise<
        | { readonly done: true; readonly receipt: CommandReceipt }
        | { readonly done: false; readonly ctx: ActiveRunContext; readonly steerPlan: NativeSteerPlan }
      > => {
        const local = activeRuns.get(runId);
        const shared = this.deps.externalWritesPossible;
        const head = local && shared ? await journal.snapshot(runId) : undefined;
        if (head && local) this.retireSuperseded(local, head.writerEpoch);
        const ctx = local && (!shared || isCurrentWriter(head, local.commitChannel.writerEpoch)) ? local : undefined;
        let prev = receipts.get(runId, commandId);
        // A cached positive consumption is final. Other shared observations may have advanced on another engine.
        if ((shared || !ctx) && (prev?.receipt.status !== "consumed" || journal.getCommandReceipt)) {
          const persisted = await readJournalCommandReceipt(journal, runId, commandId);
          if (persisted) {
            receipts.set(runId, commandId, persisted.digest, persisted.receipt);
            prev = receipts.get(runId, commandId);
          }
        }
        const refreshCommittedStop = async (): Promise<void> => {
          if (frozenCommand.type === "writer_termination_proof" ||
              ((frozenCommand.type === "external_job_result" || frozenCommand.type === "late_reconciliation_receipt") && frozenCommand.writerStopped)) {
            await this.deps.recoveryOrchestrator.refreshWriterProofs(runId);
          }
        };
        if (prev) {
          if (prev.digest !== digest) {
            throw new IdempotencyConflictError(commandId);
          }
          if (prepareColdControl) {
            const snap = head ?? await journal.snapshot(runId);
            if (!snap) return { done: true, receipt: prev.receipt };
            await prepareColdControl(snap);
          }
          if (ctx && prev.receipt.status === "consumed") {
            if (frozenCommand.type === "revoke_permission") applyCommittedRevocation(ctx, frozenCommand.toolName);
            if (frozenCommand.type === "approval_decision" && ctx.approvalWaiters.get(frozenCommand.requestId)?.pending) {
              await this.syncActiveRunWithExternalJournalAlreadyLocked(ctx);
            }
          } else if (!ctx && this.deps.autoResumeParked && parkedWaiters.has(runId) &&
              (prev.receipt.status === "accepted_in_run" || ((frozenCommand.type === "cancel" || frozenCommand.type === "revoke_permission") && prev.receipt.status === "consumed"))) {
            const current = await this.deps.budgetCoordinator.readLineageSnapshot(runId, true);
            if (current) this.wakeForControl(current, frozenCommand, prev.receipt);
          }
          // Observe the current committed ownership, never reapply a prior command to a new holder.
          await refreshCommittedStop();
          if (ctx && !ctx.commitChannel.closed) {
            if (ctx.closingTerminalParams !== undefined) {
              await this.deps.retryExitedSealLocked(ctx);
            } else if (prev.receipt.status === "accepted_in_run") {
              try {
                await ctx.commitChannel.flushPendingOutcomes();
              } catch {
                // Run is still active; preserve current receipt if transient journal error persists.
              }
            }
          } else {
            await this.syncOrFinalizeParkedWaiterFromJournal(runId);
          }
          return { done: true, receipt: receipts.get(runId, commandId)?.receipt ?? prev.receipt };
        }

        const recheckPersistedCommandReceipt = async (): Promise<CommandReceipt | undefined> => {
          const persistedNow = await readJournalCommandReceipt(journal, runId, commandId);
          if (!persistedNow) return undefined;
          if (persistedNow.digest !== digest) {
            throw new IdempotencyConflictError(commandId);
          }
          receipts.set(runId, commandId, persistedNow.digest, persistedNow.receipt);
          return persistedNow.receipt;
        };

        const readSnapshotForNonActiveControl = async (): Promise<
          JournalRunSnapshot | undefined
        > => {
          if (!journal.isDurable) {
            return journal.snapshot(runId);
          }
          if (parkedWaiters.has(runId)) {
            return this.deps.budgetCoordinator.readLineageSnapshot(runId, true);
          }
          const retryDelaysMs = [5, 10] as const;
          let lastErr: unknown;
          for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
            try {
              const snap = await journal.snapshot(runId);
              if (snap !== undefined) return snap;
              if (attempt >= 1) return undefined;
            } catch (err) {
              lastErr = err;
            }
            const waitMs = retryDelaysMs[attempt];
            if (waitMs !== undefined) {
              await new Promise((r) => setTimeout(r, waitMs));
            }
          }
          if (lastErr !== undefined) {
            throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
          }
          return undefined;
        };

        if (frozenCommand.type === "writer_termination_proof" || frozenCommand.type === "late_reconciliation_receipt") {
          const cmd = frozenCommand;
          const receipt: CommandReceipt = { runId, commandId, status: "consumed" };
          const entries = (seq: number, version: number): JournalRecord["entry"][] => {
            const subject = { channel: "fact" as const, runId, seq, version, callKey: cmd.callKey,
              ...(cmd.jobId !== undefined ? { jobId: cmd.jobId } : {}),
              ...(cmd.dispatchPermit !== undefined ? { dispatchPermit: cmd.dispatchPermit } : {}),
              ...(cmd.dispatchVersion !== undefined ? { dispatchVersion: cmd.dispatchVersion } : {}) };
            const event: FactEvent = cmd.type === "writer_termination_proof"
              ? { ...subject, type: "writer_termination_verified", evidence: cmd.evidence }
              : { ...subject, type: "late_effect_reconciled", outcomeSummary: cmd.outcomeSummary, writerStopped: cmd.writerStopped };
            return [{ kind: "fact", event }, { kind: "command_receipt", commandId, digest, receipt }];
          };
          let committed = false;
          try {
            if (ctx && !ctx.commitChannel.closed) {
              await this.deps.commitJournal(ctx, entries(ctx.commitChannel.nextSeq(), 0));
              committed = true;
            } else {
              for (let attempt = 0; attempt < 16; attempt++) {
                const snap = await readSnapshotForNonActiveControl();
                if (!snap) break;
                if (prepareColdControl) await prepareColdControl(snap);
                const seq = nextControlSeq(snap);
                try {
                  await journal.append(runId, snap.version, snap.writerEpoch, entries(seq, snap.version + 1));
                  committed = true;
                  break;
                } catch (err) {
                  if (!(err instanceof VersionConflictError) || attempt === 15) throw err;
                }
              }
            }
          } catch (err) {
            if (!(err instanceof CommandAlreadyAdmittedExternallyError)) throw err;
            await refreshCommittedStop();
            receipts.set(runId, commandId, digest, err.receipt);
            await this.syncOrFinalizeParkedWaiterFromJournal(runId);
            return { done: true, receipt: err.receipt };
          }
          if (!committed) {
            const prior = await recheckPersistedCommandReceipt();
            return { done: true, receipt: prior ?? { runId, commandId, status: "run_closed" } };
          }
          if (cmd.type === "writer_termination_proof" || cmd.writerStopped) {
            this.deps.recoveryOrchestrator.releaseVerifiedWriterLock(runId, cmd.callKey, cmd.jobId, cmd.dispatchPermit, cmd.dispatchVersion);
          }
          receipts.set(runId, commandId, digest, receipt);
          await this.syncOrFinalizeParkedWaiterFromJournal(runId);
          return { done: true, receipt };
        }

        if (ctx?.closingTerminalParams) await this.deps.retryExitedSealLocked(ctx);
        // A second cancellation has no live transition once the first was
        // committed. This does not close the inbox or force a terminal seal.
        const closedReceipt = async (snap?: JournalRunSnapshot) => {
          let receipt: CommandReceipt = {
            runId, commandId, status: "run_closed",
            ...(snap?.terminal && { terminalSeq: snap.terminal.terminalSeq }),
          };
          const entries: JournalRecord["entry"][] = [{ kind: "command_receipt", commandId, digest, receipt }];
          try {
            if (snap) await appendCommandBatch(journal, runId, snap.version, snap.writerEpoch, entries);
            else await ctx!.commitChannel.commitEntries(entries);
          } catch (error) {
            if (error instanceof CommandAlreadyAdmittedExternallyError) receipt = error.receipt;
            else throw error;
          }
          receipts.set(runId, commandId, digest, receipt);
          return { done: true as const, receipt };
        };
        // Admission remains open until the seal wins. Afterwards live and
        // cold submitters share the same versioned closed receipt.
        if (!ctx || ctx.commitChannel.closed || frozenCommand.type === "revoke_permission") {
          for (let casRetry = 0; casRetry < 6; casRetry++) {
            if (casRetry > 0) {
              const persistedRetry = await readJournalCommandReceipt(journal, runId, commandId);
              if (persistedRetry) {
                if (persistedRetry.digest !== digest) {
                  throw new IdempotencyConflictError(commandId);
                }
                await refreshCommittedStop();
                receipts.set(runId, commandId, persistedRetry.digest, persistedRetry.receipt);
                await this.syncOrFinalizeParkedWaiterFromJournal(runId);
                return { done: true, receipt: persistedRetry.receipt };
              }
            }
            const snap = casRetry === 0 && head && !ctx?.commitChannel.closed ? head : await journal.snapshot(runId);
            if (snap && prepareColdControl) await prepareColdControl(snap);
            if (snap && !snap.closed) {
              const waiter = parkedWaiters.get(runId);
              const parkedWaiter = snap.parked && waiter?.writerEpoch === snap.writerEpoch ? waiter : undefined;
              const nextSeq = nextControlSeq(snap);

              try {
                if (frozenCommand.type === "approval_decision" || frozenCommand.type === "external_job_result") {
                  const receipt: CommandReceipt = { runId, commandId, status: "accepted_in_run" };
                  const entries = [notification(frozenCommand, commandId)];
                  entries.push({ kind: "command_receipt", commandId, digest, receipt });
                  await appendCommandBatch(journal, runId, snap.version, snap.writerEpoch, entries);
                  if (frozenCommand.type === "external_job_result" && frozenCommand.writerStopped && frozenCommand.callKey) {
                    this.deps.recoveryOrchestrator.releaseVerifiedWriterLock(runId, frozenCommand.callKey, frozenCommand.jobId);
                  }
                  receipts.set(runId, commandId, digest, receipt);
                  this.wakeForControl(snap, frozenCommand, receipt);
                  return { done: true, receipt };
                }

                if (frozenCommand.type === "cancel") {
                  if (snap.cancelAccepted) return await closedReceipt(snap);
                  const cancelFact: FactEvent = {
                    channel: "fact",
                    runId,
                    seq: nextSeq,
                    version: snap.version + 1,
                    type: "cancel_accepted",
                    commandId,
                    ...(frozenCommand.reason ? { reason: frozenCommand.reason } : {}),
                  };
                  const receipt: CommandReceipt = {
                    runId,
                    commandId,
                    status: "consumed",
                    acceptedSeq: nextSeq,
                  };
                  const entries: JournalRecord["entry"][] = [{ kind: "fact", event: cancelFact }];
                  entries.push({ kind: "command_receipt", commandId, digest, receipt });
                  await appendCommandBatch(journal, runId, snap.version, snap.writerEpoch, entries);
                  parkedWaiter?.eventHub.catchUpAuthoritativeFacts(snap.facts, snap.version);
                  parkedWaiter?.eventHub.publishFact(cancelFact);
                  for (const [id, membership] of childMembership(snap.facts)) {
                    if (membership !== "foreground") continue;
                    void this.cancelForegroundChild(runId, id, frozenCommand.reason ?? "Parent run cancelled", snap.writerEpoch)
                      .catch(() => undefined);
                  }
                  receipts.set(runId, commandId, digest, receipt);
                  this.wakeForControl(snap, frozenCommand, receipt);
                  return { done: true, receipt };
                }

                if (frozenCommand.type === "revoke_permission") {
                  // An active driver may be waiting on a dispatch write. Control commits use the journal's own CAS.
                  const name = frozenCommand.toolName;
                  const fact: FactEvent = { channel: "fact", runId, seq: nextSeq, version: snap.version + 1,
                    type: "permission_revoked", commandId, ...(name ? { toolName: name } : {}) };
                  const receipt: CommandReceipt = { runId, commandId, status: "consumed" };
                  const target = ctx && isCurrentWriter(snap, ctx.commitChannel.writerEpoch) ? ctx : parkedWaiter;
                  try {
                    await this.revokeForeground(snap, fact, receipt, digest);
                  } catch (error) {
                    const known = error instanceof CommandAlreadyAdmittedExternallyError ? error.receipt : await recheckPersistedCommandReceipt();
                    if (!known) throw error;
                    if (known.status === "consumed" && target) applyCommittedRevocation(target, name);
                    this.wakeForControl(snap, frozenCommand, known);
                    receipts.set(runId, commandId, digest, known);
                    if (target) {
                      const latest = await journal.snapshot(runId);
                      if (latest) target.eventHub.catchUpAuthoritativeFacts(latest.facts, latest.version);
                    }
                    return { done: true, receipt: known };
                  }
                  if (target) {
                    applyCommittedRevocation(target, name);
                    target.eventHub.catchUpAuthoritativeFacts(snap.facts, snap.version);
                    target.eventHub.publishFact(fact);
                  }
                  this.wakeForControl(snap, frozenCommand, receipt);
                  receipts.set(runId, commandId, digest, receipt);
                  return { done: true, receipt };
                }

                if (frozenCommand.type === "append_input" || frozenCommand.type === "steer") {
                  const limit = snap.persistedSpec?.limits?.maxInputQueueSize ?? RUN_LIMITS.maxInputQueueSize;
                  const used = countUnconsumedAcceptedInputsInSnapshot(snap);
                  if (used >= limit) {
                    const prior = await recheckPersistedCommandReceipt();
                    if (prior) return { done: true, receipt: prior };
                  }
                  assertInputCapacity(runId, used, limit);
                  const { entries, receipt, fact: inputFact } = inputAdmission(
                    runId, commandId, digest, frozenCommand, nextSeq, snap.version + 1, true,
                  );
                  await appendCommandBatch(journal, runId, snap.version, snap.writerEpoch, entries);
                  parkedWaiter?.eventHub.catchUpAuthoritativeFacts(snap.facts, snap.version);
                  parkedWaiter?.eventHub.publishFact(inputFact);
                  receipts.set(runId, commandId, digest, receipt);
                  this.wakeForControl(snap, frozenCommand, receipt);
                  return { done: true, receipt };
                }
              } catch (appendErr) {
                if (appendErr instanceof CommandAlreadyAdmittedExternallyError) {
                  await refreshCommittedStop();
                  receipts.set(runId, commandId, digest, appendErr.receipt);
                  await this.syncOrFinalizeParkedWaiterFromJournal(runId);
                  return { done: true, receipt: appendErr.receipt };
                }
                if (appendErr instanceof VersionConflictError && casRetry < 5) {
                  continue;
                }
                throw appendErr;
              }
            }

            if (snap?.closed) {
              this.finalizeParkedWaiterOnClosedRun(
                runId,
                snap.facts,
                snap.version,
                snap.terminal,
              );
            }
            if (!snap) {
              const prior = await recheckPersistedCommandReceipt();
              return { done: true, receipt: prior ?? { runId, commandId, status: "run_closed" } };
            }
            try {
              const result = await closedReceipt(snap);
              closedRunOrder.add(runId);
              return result;
            } catch (error) {
              if (!(error instanceof VersionConflictError) || casRetry === 5) throw error;
            }
          }
          throw new VersionConflictError(runId, -1, -1);
        }

        if (frozenCommand.type === "cancel") {
          if (head?.cancelAccepted || ctx.cancelAccepted) return closedReceipt();
          const seq = ctx.commitChannel.nextSeq();
          const fact: FactEvent = {
            channel: "fact",
            runId,
            seq,
            version: 0,
            type: "cancel_accepted",
            commandId,
            ...(frozenCommand.reason ? { reason: frozenCommand.reason } : {}),
          };
          let finalReceipt: CommandReceipt = {
            runId,
            commandId,
            status: "consumed",
            acceptedSeq: seq,
          };
          const cancelEntries: JournalRecord["entry"][] = [{ kind: "fact", event: fact }];
          cancelEntries.push({
            kind: "command_receipt",
            commandId,
            digest,
            receipt: finalReceipt,
          });
          const alreadyCancelled = new Error("Cancellation already accepted.");
          try {
            await ctx.commitChannel.commitEntries(cancelEntries, {
              validateAdmission: () => {
                if (ctx.cancelAccepted) throw alreadyCancelled;
              },
              onFactCommitted: (committedFact) => {
                if (
                  committedFact.type === "cancel_accepted" &&
                  committedFact.commandId === commandId
                ) {
                  finalReceipt = { ...finalReceipt, acceptedSeq: committedFact.seq };
                }
              },
              onCommitted: () => {
                ctx.cancelAccepted = true;
                ctx.cancelReason = frozenCommand.reason;
                ctx.abortController.abort(
                  new DOMException(frozenCommand.reason ?? "Run cancelled", "AbortError"),
                );
                receipts.set(runId, commandId, digest, finalReceipt);
              },
            });
          } catch (cancelErr) {
            if (cancelErr === alreadyCancelled) return await closedReceipt();
            if (cancelErr instanceof CommandAlreadyAdmittedExternallyError) {
              receipts.set(runId, commandId, digest, cancelErr.receipt);
              return { done: true, receipt: cancelErr.receipt };
            }
            throw cancelErr;
          }
          return { done: true, receipt: finalReceipt };
        }

        if (frozenCommand.type === "approval_decision") {
          const requestId = frozenCommand.requestId;
          if ((head && head.version > ctx.commitChannel.version) || ctx.approvalWaiters.get(requestId)?.pending)
            await this.syncActiveRunWithExternalJournalAlreadyLocked(ctx, head);
          const waiter = ctx.approvalWaiters.get(requestId);
          if (waiter?.pending) throw waiter.pending.error;
          const canConsume = () => waiter !== undefined && ctx.approvalWaiters.get(requestId) === waiter &&
            !ctx.bufferedApprovals.has(requestId) && !ctx.consumedApprovalIds.has(requestId);
          const changed = new Error("Approval owner changed before commit.");
          for (;;) {
            const consume = canConsume();
            const receipt: CommandReceipt = { runId, commandId, status: consume ? "consumed" : "accepted_in_run" };
            const entries = [notification(frozenCommand, commandId)];
            if (consume) entries.push(approvalConsumption(ctx, frozenCommand, commandId));
            entries.push({ kind: "command_receipt", commandId, digest, receipt });
            try {
              await ctx.commitChannel.commitEntries(entries, {
                validateAdmission: () => { if (consume && !canConsume()) throw changed; },
              });
            } catch (error) {
              if (error === changed) continue;
              if (error instanceof UnconfirmedJournalAppend && consume)
                rememberUnconfirmedApproval(waiter!, commandId, digest, frozenCommand, error, false);
              if (!(error instanceof CommandAlreadyAdmittedExternallyError)) throw error;
              receipts.set(runId, commandId, digest, error.receipt);
              return { done: true, receipt: error.receipt };
            }
            receipts.set(runId, commandId, digest, receipt);
            if (consume) deliverApproval(ctx, waiter!, frozenCommand);
            else if (!ctx.bufferedApprovals.has(requestId) && !ctx.consumedApprovalIds.has(requestId))
              ctx.bufferedApprovals.set(requestId, { commandId, approved: frozenCommand.approved,
                reason: frozenCommand.reason, editedArgs: frozenCommand.editedArgs });
            return { done: true, receipt };
          }
        }

        if (frozenCommand.type === "external_job_result") {
          const receipt: CommandReceipt = { runId, commandId, status: "accepted_in_run" };
          const entries = [notification(frozenCommand, commandId)];
          entries.push({ kind: "command_receipt", commandId, digest, receipt });
          try {
            await this.deps.commitJournal(ctx, entries);
          } catch (jobErr) {
            if (jobErr instanceof CommandAlreadyAdmittedExternallyError) {
              await refreshCommittedStop();
              receipts.set(runId, commandId, digest, jobErr.receipt);
              return { done: true, receipt: jobErr.receipt };
            }
            throw jobErr;
          }
          if (frozenCommand.writerStopped && frozenCommand.callKey) {
            this.deps.recoveryOrchestrator.releaseVerifiedWriterLock(runId, frozenCommand.callKey, frozenCommand.jobId);
          }
          receipts.set(runId, commandId, digest, receipt);
          return { done: true, receipt };
        }

        const admitted = await ctx.inbox.admitInputLocked(
          commandId, digest, frozenCommand, modelPort.steerInFlight !== undefined,
        );
        if (admitted.steerPlan) {
          return { done: false, ctx, steerPlan: admitted.steerPlan };
        }
        return { done: true, receipt: admitted.receipt };
      },
      priority,
    );

    // A control submission addresses the run. If an epoch changed before commit, route the same command again.
    let phase1: Awaited<ReturnType<typeof admit>>;
    for (let attempt = 0; ; attempt++) {
      const owner = priority ? activeRuns.get(runId) : undefined;
      if (owner) owner.cancelPendingCount++;
      try {
        phase1 = await admit();
        break;
      } catch (error) {
        if (!(error instanceof StaleWriterEpochError) || !this.deps.externalWritesPossible || attempt >= 5) throw error;
      } finally {
        if (owner && --owner.cancelPendingCount === 0) {
          this.deps.notifyCancelPendingWaiters(owner);
          if (!owner.cancelAccepted && !owner.commitChannel.closed && !owner.closingTerminalParams)
            owner.activeScheduler?.notifyPendingGateCleared();
        }
      }
    }
    if (phase1.done) {
      return phase1.receipt;
    }

    phase1.ctx.inbox.launchNativeSteerHandoff(phase1.steerPlan, {
      modelPort,
      runAbortSignal: phase1.ctx.abortController.signal,
      isRunStopping: () => phase1.ctx.abortController.signal.aborted || !!phase1.ctx.closingTerminalParams,
    });
    return phase1.steerPlan.initialReceipt;
  }
}
