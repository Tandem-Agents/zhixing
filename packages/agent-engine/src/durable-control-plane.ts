import { isCurrentWriter, deliveredUserInputs, readJournalCommandReceipt, snapshotOnlyNotifications } from "./journal-state-reducer.js";
import { attemptsBeforeLocalPromotion, type SharedBudgetLineageCoordinator } from "./budget-lineage.js";
import type { RunCommitChannel } from "./commit-channel.js";
import {
  CommandAlreadyAdmittedExternallyError,
  IdempotencyConflictError,
  StaleWriterEpochError,
  VersionConflictError,
  encodeNotificationSlotKey,
  parseNotificationSlotKey,
  resolveBufferedNotificationSlotKey,
  resolveConsumedNotificationSlotKey,
  type BudgetLease,
  type CanonicalItem,
  type CommandReceipt,
  type DurabilityRequiredReason,
  type EngineCommand,
  type EngineRunSpec,
  type EngineToolSpec,
  type FactEvent,
  type InputPart,
  type JournalPort,
  type JournalRecord,
  type JournalRunSnapshot,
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
import type { ExecutionSlotLimiter, ResourceLockCoordinator } from "./resource-lock.js";
import {
  type DefaultPolicyGate,
  InMemoryBudgetLease,
  unwrapInMemoryBudgetLease,
  wrapWithSharedJournalRootBudget,
} from "./retry-and-budget.js";
import type {
  CommandReceiptStore,
  NativeSteerPlan,
  RunInboxCoordinator,
} from "./run-inbox.js";
import type { RunTreeCoordinator } from "./run-tree.js";
import type { ApprovalWaitOutcome, CausalToolScheduler } from "./scheduler.js";
import type { RunWriterLivenessGuard } from "./writer-liveness.js";

export interface BufferedApprovalEntry {
  readonly commandId: string;
  readonly approved: boolean;
  readonly reason?: string;
  readonly editedArgs?: Readonly<Record<string, unknown>>;
}

export interface ParkedRunWaiter {
  readonly writerEpoch: number;
  readonly runId: string;
  readonly inputId: string;
  readonly spec: EngineRunSpec;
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

export interface ActiveRunContext {
  readonly runId: string;
  readonly inputId: string;
  readonly spec: EngineRunSpec;
  readonly branchId: string;
  readonly eventHub: DualSpeedEventHub;
  readonly abortController: AbortController;
  readonly lockCoordinator: ResourceLockCoordinator;
  readonly slotLimiter: ExecutionSlotLimiter;
  readonly policyGate: PolicyGate;
  readonly autoGrantStrategyMetaTools: boolean;
  readonly autoGrantDefaultGate?: DefaultPolicyGate;
  budgetLease: BudgetLease;
  readonly preDetachBudgetLeaseByTransferId: Map<string, BudgetLease>;
  budgetAuthorityMissing?: boolean;
  appliedDetachedTransferId?: string;
  readonly knownForegroundChildIds: Set<string>;
  readonly depth: number;
  readonly parentRunId?: string;
  overrideDeadlineAtMs?: number;
  rearmDeadlineTimer?: (deadlineAtMs: number) => void;
  readonly projector: SendViewProjector;
  readonly commitChannel: RunCommitChannel;
  readonly inbox: RunInboxCoordinator;
  readonly writerLiveness: RunWriterLivenessGuard;
  readonly discoveredTools: Set<string>;
  readonly trackedContextValues: Map<string, string>;
  readonly bufferedApprovals: Map<string, BufferedApprovalEntry>;
  readonly consumedApprovalIds: Set<string>;
  readonly approvalWaiters: Map<string, (outcome: ApprovalWaitOutcome) => void>;
  readonly revokedTools: Set<string>;
  allToolsRevoked: boolean;
  catalog: readonly EngineToolSpec[];
  catalogRev: string;
  currentStep: number;
  cancelAccepted: boolean;
  cancelPendingCount: number;
  readonly cancelPendingWaiters: Set<() => void>;
  cancelReason?: string;
  deadlineExceeded: boolean;
  activeScheduler?: CausalToolScheduler;
  items: CanonicalItem[];
  settlements: ToolSettlementItem[];
  unconfirmedEffects: UnconfirmedEffectRecord[];
  totalUsage: NormalizedTokenUsage;
  closingTerminalParams?: SealTerminalParams;
  driverExited: boolean;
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
  readonly defaultMaxInputQueueSize: number;
  readonly withRunControlLock: <T>(runId: string, fn: () => Promise<T>) => Promise<T>;
  readonly commitJournal: (
    ctx: ActiveRunContext,
    entries: readonly JournalRecord["entry"][],
  ) => Promise<number>;
  readonly sealAndCloseTerminalLocked: (
    ctx: ActiveRunContext,
    params: SealTerminalParams,
    opts?: { readonly irrevocable?: boolean },
  ) => Promise<RunTerminal>;
  readonly notifyCancelPendingWaiters: (ctx: ActiveRunContext) => void;
  readonly rehomeForegroundDescendants: (
    parentRunId: string,
    parentDetachedLease: BudgetLease,
    transferId?: string,
  ) => void;
  readonly resumeRun: (runId: string, parkedEpoch: number) => Promise<unknown>;
  readonly submitCancelToChild: (
    childRunId: string,
    commandId: string,
    reason: string,
  ) => Promise<unknown>;
}

/**
 * Single owner of durable & in-memory external control-plane reconciliation:
 *   - Inactive / parked / post-terminal `submit()` admission (enforcing `maxInputQueueSize` across all states);
 *   - Lock-safe cross-engine external snapshot reconciliation ALWAYS paired with `commitChannel.syncExternalSnapshot`;
 *   - Adaptive low-overhead external control-plane polling (`peekRunVersionHint` + backoff `20ms -> 100ms`);
 *   - Parked waiter synchronization and terminal resolution.
 */
type RunResultReader = Pick<ActiveRunContext, "eventHub" | "resolveTerminal">;
interface RunWatcher {
  drive(ctx: ActiveRunContext): () => void;
  follow(reader: RunResultReader): () => void;
  rescan(): void;
}

export class DurableControlPlane {
  private readonly runWatchers = new Map<string, RunWatcher>();
  constructor(private readonly deps: DurableControlPlaneDeps) {}

  attachExternalRecordSync(targetCtx: ActiveRunContext): void {
    targetCtx.commitChannel.setOnExternalRecords((records, snap) => {
      this.reconcileExternalStateLocked(targetCtx, records, snap);
    });
    targetCtx.commitChannel.setShouldInvalidateTerminal((snap, draft) => {
      if (snap.cancelAccepted && !draft.cancelAccepted) {
        return true;
      }
      if (targetCtx.inbox.hasUnsealedPendingInputsLocked(draft.unconsumedInputs)) {
        return true;
      }
      return false;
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
        : await this.deps.budgetCoordinator.readLineageSnapshot(targetCtx.runId, false);
    if (!freshSnap) return;
    if (!isCurrentWriter(freshSnap, targetCtx.commitChannel.writerEpoch)) {
      if (freshSnap.writerEpoch >= targetCtx.commitChannel.writerEpoch) {
        targetCtx.eventHub.catchUpAuthoritativeFacts(freshSnap.facts, freshSnap.version);
        if (freshSnap.terminal) targetCtx.resolveTerminal(freshSnap.terminal);
      }
      return;
    }
    const rawDelta =
      freshSnap.version > prevVer ? await this.deps.journal.read(targetCtx.runId, prevVer) : [];
    const delta = rawDelta.filter(
      (rec) => rec.version > prevVer && rec.version <= freshSnap.version,
    );
    this.reconcileExternalStateLocked(targetCtx, delta, freshSnap);
    if (freshSnap.version > prevVer) {
      targetCtx.commitChannel.syncExternalSnapshot(freshSnap, delta);
    }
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

  /** One journal observer serves the active driver, public readers and outstanding writer proofs. */
  private runWatcher(runId: string): RunWatcher {
    const previous = this.runWatchers.get(runId);
    if (previous) return previous;
    const { journal, hasPendingWriter } = this.deps;
    const delaysMs = [20, 35, 60, 100] as const;
    const readers = new Map<DualSpeedEventHub, { reader: RunResultReader; references: number; version: number }>();
    let active: ActiveRunContext | undefined;
    let proofVersion = 0;
    let rescanRequested = false;
    let delayIdx = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let checking = false;
    let disposed = false;
    const needed = () => (active !== undefined && !active.commitChannel.closed) || readers.size > 0 || hasPendingWriter(runId);
    const schedule = (): void => {
      if (disposed) return;
      if (!needed()) {
        disposed = true;
        if (timer) clearTimeout(timer);
        this.runWatchers.delete(runId);
        return;
      }
      if (checking) return;
      timer ??= setTimeout(tick, delaysMs[delayIdx]!);
      if (readers.size) timer.ref?.(); else timer.unref?.();
    };
    const check = async (): Promise<void> => {
      const live = active && !active.commitChannel.closed ? active : undefined;
      let known = Math.min(live?.commitChannel.version ?? Infinity, hasPendingWriter(runId) ? proofVersion : Infinity);
      for (const item of readers.values()) known = Math.min(known, item.version);
      const hint = await journal.peekRunVersionHint?.(runId);
      if (hint !== undefined && hint <= known) return;
      const snap = await journal.snapshot(runId);
      if (!snap || snap.version <= known || disposed || !needed()) return;
      delayIdx = 0;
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
      if (snap.terminal) this.finalizeParkedWaiterOnClosedRun(runId, snap.facts, snap.version, snap.terminal);
      if (live && live === active && !live.commitChannel.closed && live.commitChannel.version < snap.version) {
        await this.syncActiveRunWithExternalJournal(live, snap);
        if (active === live && (snap.closed || snap.writerEpoch > live.commitChannel.writerEpoch)) active = undefined;
      }
      if (hasPendingWriter(runId) && proofVersion < snap.version) {
        rescanRequested = false;
        await this.deps.recoveryOrchestrator.refreshWriterProofs(snap);
        if (!rescanRequested) proofVersion = snap.version;
      }
    };
    const tick = (): void => {
      timer = undefined;
      if (disposed || !needed()) { schedule(); return; }
      checking = true;
      delayIdx = Math.min(delayIdx + 1, delaysMs.length - 1);
      void check().catch(() => undefined).finally(() => { checking = false; schedule(); });
    };
    const watcher: RunWatcher = {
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
  ): void {
    const bufferedBySlotKey = new Map<
      string,
      {
        readonly slot: NotificationSlotTarget;
        readonly commandId?: string;
        readonly payload: Readonly<Record<string, unknown>>;
      }
    >();
    const slotKeyByCommandId = new Map<string, string>(
      Object.entries(snap.notificationSlotByCommandId ?? {}),
    );
    const consumedCommandIds = new Set<string>();
    for (const { slotKey, entry } of snapshotOnlyNotifications(snap, records)) {
      const parsedSlot = parseNotificationSlotKey(slotKey)!;
      bufferedBySlotKey.set(slotKey, {
        slot: parsedSlot,
        ...(entry.commandId ? { commandId: entry.commandId } : {}),
        payload: entry.payload,
      });
      if (entry.commandId) {
        slotKeyByCommandId.set(entry.commandId, slotKey);
      }
    }
    const consumedSlotKeys = new Set<string>();
    for (const rec of records) {
      if (rec.entry.kind === "buffered_notification") {
        const slotKey = resolveBufferedNotificationSlotKey(
          rec.entry.requestId,
          rec.entry.payload,
          rec.entry.commandId,
          rec.entry.slot,
        );
        if (rec.entry.commandId) {
          slotKeyByCommandId.set(rec.entry.commandId, slotKey);
        }
        if (
          !consumedSlotKeys.has(slotKey) &&
          !bufferedBySlotKey.has(slotKey) &&
          !(rec.entry.commandId !== undefined && consumedCommandIds.has(rec.entry.commandId))
        ) {
          const parsedSlot = parseNotificationSlotKey(slotKey)!;
          bufferedBySlotKey.set(slotKey, {
            slot: parsedSlot,
            ...(rec.entry.commandId ? { commandId: rec.entry.commandId } : {}),
            payload: rec.entry.payload,
          });
        }
      } else if (rec.entry.kind === "notification_consumed") {
        const entryCmdId = rec.entry.commandId;
        const slotKey = resolveConsumedNotificationSlotKey(
          rec.entry.requestId,
          rec.entry.slot,
          (sk, reqCmdId) => {
            if (!bufferedBySlotKey.has(sk) || consumedSlotKeys.has(sk)) {
              return false;
            }
            const bCmd = bufferedBySlotKey.get(sk)?.commandId;
            if (reqCmdId !== undefined) return bCmd === reqCmdId;
            if (entryCmdId !== undefined && bCmd !== undefined && bCmd !== entryCmdId) {
              return false;
            }
            return true;
          },
          {
            ...(entryCmdId !== undefined ? { commandId: entryCmdId } : {}),
            slotKeyByCommandId: (cmdId) => slotKeyByCommandId.get(cmdId),
            hasKnownSlotForRequestId: (sk) =>
              bufferedBySlotKey.has(sk) || consumedSlotKeys.has(sk),
          },
        );
        const bufferedEntry = bufferedBySlotKey.get(slotKey);
        const ownedByOtherCommand =
          entryCmdId !== undefined &&
          bufferedEntry?.commandId !== undefined &&
          bufferedEntry.commandId !== entryCmdId;
        if (entryCmdId !== undefined) {
          consumedCommandIds.add(entryCmdId);
        }
        if (!ownedByOtherCommand) {
          if (entryCmdId !== undefined && !slotKeyByCommandId.has(entryCmdId)) {
            slotKeyByCommandId.set(entryCmdId, slotKey);
          }
          consumedSlotKeys.add(slotKey);
          bufferedBySlotKey.delete(slotKey);
          const parsedConsumed = parseNotificationSlotKey(slotKey);
          if (parsedConsumed?.kind === "approval") {
            targetCtx.consumedApprovalIds.add(parsedConsumed.requestId);
          }
        }
      }
    }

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
    if (snap.allToolsRevoked && !targetCtx.allToolsRevoked) {
      targetCtx.allToolsRevoked = true;
      targetCtx.policyGate.revokeTool?.();
    }
    for (const revokedTool of snap.revokedTools ?? []) {
      if (!targetCtx.revokedTools.has(revokedTool)) {
        targetCtx.revokedTools.add(revokedTool);
        targetCtx.policyGate.revokeTool?.(revokedTool);
      }
    }
    if (
      snap.runDeadlineAtMs !== undefined &&
      Number.isFinite(snap.runDeadlineAtMs) &&
      (targetCtx.overrideDeadlineAtMs === undefined ||
        snap.runDeadlineAtMs < targetCtx.overrideDeadlineAtMs)
    ) {
      targetCtx.overrideDeadlineAtMs = snap.runDeadlineAtMs;
      targetCtx.rearmDeadlineTimer?.(snap.runDeadlineAtMs);
    }

    for (const entry of bufferedBySlotKey.values()) {
      if (entry.slot.kind !== "approval") continue;
      const payload = entry.payload;
      const rawApprovalId = entry.slot.requestId;
      const approved = payload["approved"] === true;
      const reason = typeof payload["reason"] === "string" ? payload["reason"] : undefined;
      const editedArgs =
        payload["editedArgs"] &&
        typeof payload["editedArgs"] === "object" &&
        !Array.isArray(payload["editedArgs"])
          ? (payload["editedArgs"] as Readonly<Record<string, unknown>>)
          : undefined;
      const waiter = targetCtx.approvalWaiters.get(rawApprovalId);
      if (waiter) {
        targetCtx.approvalWaiters.delete(rawApprovalId);
        targetCtx.consumedApprovalIds.add(rawApprovalId);
        waiter({
          decision: approved ? "approved" : "denied",
          ...(reason ? { reason } : {}),
          ...(editedArgs ? { editedArgs } : {}),
        });
        void targetCtx.commitChannel
          .commitKnownOutcome([
            {
              kind: "notification_consumed",
              requestId: rawApprovalId,
              slot: entry.slot,
              ...(entry.commandId ? { commandId: entry.commandId } : {}),
            },
          ])
          .then(() => {
            if (entry.commandId) {
              this.deps.receipts.markConsumed(targetCtx.runId, entry.commandId);
            }
          })
          .catch(() => undefined);
      } else if (
        !targetCtx.bufferedApprovals.has(rawApprovalId) &&
        !targetCtx.consumedApprovalIds.has(rawApprovalId)
      ) {
        targetCtx.bufferedApprovals.set(rawApprovalId, {
          commandId: entry.commandId ?? rawApprovalId,
          approved,
          ...(reason ? { reason } : {}),
          ...(editedArgs ? { editedArgs } : {}),
        });
      }
    }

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

    for (const fact of allFacts) {
      if (fact.type === "subrun_detached_from_parent") {
        this.deps.runTree.syncExternalDetachFact(fact);
        targetCtx.knownForegroundChildIds.delete(fact.childRunId);
        const innerParent = unwrapInMemoryBudgetLease(targetCtx.budgetLease);
        innerParent?.applyPersistedTransferOut(
          fact.transferredTokens,
          fact.transferredCostMicros,
          fact.transferId,
        );
      } else if (fact.type === "subrun_promoted_to_background") {
        this.deps.runTree.syncExternalDetachFact(fact);
        if (targetCtx.appliedDetachedTransferId !== fact.transferId) {
          if (!targetCtx.preDetachBudgetLeaseByTransferId.has(fact.transferId)) {
            targetCtx.preDetachBudgetLeaseByTransferId.set(fact.transferId, targetCtx.budgetLease);
          }
          targetCtx.appliedDetachedTransferId = fact.transferId;
          const persistedBs = snap.persistedSpec?.budgetSpec;
          const hardBudget =
            persistedBs?.hardBudget ?? targetCtx.budgetLease.snapshot().hardBudget;
          const nextDetachedLease = new InMemoryBudgetLease({
            leaseId: `detached:${targetCtx.runId}`,
            hardBudget,
            ...(fact.transferredTokens !== undefined
              ? { maxTotalTokens: fact.transferredTokens }
              : {}),
            ...(fact.transferredCostMicros !== undefined
              ? { maxCostMicros: fact.transferredCostMicros }
              : {}),
            ...(persistedBs?.rootLeaseId && persistedBs.externalAuthorityRequired !== true
              ? {
                  originRootBudgetInfo: {
                    rootLeaseId: persistedBs.rootLeaseId,
                    ...(persistedBs.rootMaxTotalTokens !== undefined
                      ? { rootMaxTotalTokens: persistedBs.rootMaxTotalTokens }
                      : {}),
                    ...(persistedBs.rootMaxCostMicros !== undefined
                      ? { rootMaxCostMicros: persistedBs.rootMaxCostMicros }
                      : {}),
                  },
                }
              : {}),
          });
          const preSet = attemptsBeforeLocalPromotion(fact.version, fact.preDetachAttemptIds, snap.budgetIntents);
          const postIntents = Object.values(snap.budgetIntents ?? {}).filter(
            (rec) =>
              !preSet.has(rec.attemptId) &&
              !(rec.status === "pending" && rec.writerEpoch === targetCtx.commitChannel.writerEpoch),
          );
          if (postIntents.length > 0) {
            nextDetachedLease.restorePersistedAttempts(postIntents);
          }
          for (const f of snap.facts) {
            if (f.type === "subrun_detached_from_parent" && f.version >= fact.version) {
              nextDetachedLease.applyPersistedTransferOut(
                f.transferredTokens,
                f.transferredCostMicros,
                f.transferId,
              );
            }
          }
          targetCtx.budgetLease = wrapWithSharedJournalRootBudget(
            nextDetachedLease,
            this.deps.journal,
            this.deps.budgetCoordinator,
          );
          this.deps.rehomeForegroundDescendants(targetCtx.runId, nextDetachedLease, fact.transferId);
          const promotedDeadlineAtMs =
            snap.runDeadlineAtMs ??
            (fact.deadlineMs !== undefined && Number.isFinite(fact.deadlineMs)
              ? Date.now() + Math.max(0, fact.deadlineMs)
              : undefined);
          if (promotedDeadlineAtMs !== undefined && Number.isFinite(promotedDeadlineAtMs)) {
            targetCtx.overrideDeadlineAtMs = promotedDeadlineAtMs;
            targetCtx.rearmDeadlineTimer?.(promotedDeadlineAtMs);
          }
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
        if (fact.toolName) {
          targetCtx.revokedTools.add(fact.toolName);
        } else {
          targetCtx.allToolsRevoked = true;
        }
        targetCtx.policyGate.revokeTool?.(fact.toolName);
      } else if (fact.type === "input_accepted") {
        if (consumedUserCmdIds.has(fact.commandId)) continue;
        const inputSlot = encodeNotificationSlotKey({ kind: "input", commandId: fact.commandId });
        const payloadRec = bufferedBySlotKey.get(inputSlot);
        if (payloadRec && Array.isArray(payloadRec.payload["parts"])) {
          const digest =
            typeof payloadRec.payload["digest"] === "string"
              ? payloadRec.payload["digest"]
              : undefined;
          const metadata =
            payloadRec.payload["metadata"] && typeof payloadRec.payload["metadata"] === "object"
              ? (payloadRec.payload["metadata"] as Readonly<Record<string, unknown>>)
              : undefined;
          const extAdmit = targetCtx.inbox.admitExternalInputLocked({
            commandId: fact.commandId,
            seq: fact.seq,
            kind: fact.kind,
            parts: payloadRec.payload["parts"] as readonly InputPart[],
            ...(digest ? { digest } : {}),
            ...(metadata ? { metadata } : {}),
            supportsNativeSteer: this.deps.modelPort.steerInFlight !== undefined,
          });
          if (extAdmit.steerPlan) {
            targetCtx.inbox.launchNativeSteerHandoff(extAdmit.steerPlan, {
              modelPort: this.deps.modelPort,
              runAbortSignal: targetCtx.abortController.signal,
              isRunStopping: () => targetCtx.cancelAccepted || targetCtx.deadlineExceeded,
            });
          }
        }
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

  async submitCommand(
    runId: string,
    commandId: string,
    frozenCommand: EngineCommand,
    digest: string,
  ): Promise<CommandReceipt> {
    const {
      journal,
      modelPort,
      activeRuns,
      parkedWaiters,
      closedRunOrder,
      receipts,
      runTree,
      recoveryOrchestrator,
      budgetCoordinator,
      autoResumeParked,
      defaultMaxInputQueueSize,
    } = this.deps;

    const admit = () => this.deps.withRunControlLock(
      runId,
      async (): Promise<
        | { readonly done: true; readonly receipt: CommandReceipt }
        | { readonly done: false; readonly ctx: ActiveRunContext; readonly steerPlan: NativeSteerPlan }
      > => {
        const local = activeRuns.get(runId);
        const shared = this.deps.externalWritesPossible;
        const head = local && shared ? await journal.snapshot(runId) : undefined;
        const ctx = local && (!shared || isCurrentWriter(head, local.commitChannel.writerEpoch)) ? local : undefined;
        let prev = receipts.get(runId, commandId);
        if (
          (!prev || prev.receipt.status === "accepted_in_run" || journal.isDurable) &&
          (shared || !ctx)
        ) {
          const persisted = await readJournalCommandReceipt(journal, runId, commandId);
          if (persisted) {
            receipts.set(runId, commandId, persisted.digest, persisted.receipt);
            prev = receipts.get(runId, commandId);
          }
        }
        const refreshCommittedStop = async (): Promise<void> => {
          if (frozenCommand.type === "writer_termination_proof" ||
              ((frozenCommand.type === "external_job_result" || frozenCommand.type === "late_reconciliation_receipt") && frozenCommand.writerStopped)) {
            await recoveryOrchestrator.refreshWriterProofs(runId);
          }
        };
        if (prev) {
          if (prev.digest !== digest) {
            throw new IdempotencyConflictError(commandId);
          }
          // Observe the current committed ownership, never reapply a prior command to a new holder.
          await refreshCommittedStop();
          if (ctx && !ctx.commitChannel.closed) {
            if (ctx.closingTerminalParams !== undefined) {
              await this.deps.sealAndCloseTerminalLocked(
                ctx,
                ctx.closingTerminalParams,
                { irrevocable: true },
              );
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
            return budgetCoordinator.readLineageSnapshot(runId, true);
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
                const seq = Math.max(snap.facts.reduce((n, f) => Math.max(n, f.seq), 0), snap.items.reduce((n, item) => Math.max(n, item.seq), 0)) + 1;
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
            recoveryOrchestrator.releaseVerifiedWriterLock(runId, cmd.callKey, cmd.jobId, cmd.dispatchPermit, cmd.dispatchVersion);
          }
          receipts.set(runId, commandId, digest, receipt);
          await this.syncOrFinalizeParkedWaiterFromJournal(runId);
          return { done: true, receipt };
        }

        if (!ctx) {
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
            const snap = casRetry === 0 && head ? head : await journal.snapshot(runId);
            if (snap && !snap.closed) {
              const waiter = parkedWaiters.get(runId);
              const parkedWaiter = snap.parked && waiter?.writerEpoch === snap.writerEpoch ? waiter : undefined;
              const scheduleWake = (): void => {
                if (autoResumeParked && parkedWaiter) {
                  queueMicrotask(() => {
                    void this.deps.resumeRun(runId, snap.writerEpoch).catch(() => undefined);
                  });
                }
              };
              const nextSeq =
                Math.max(
                  snap.facts.reduce((m, f) => Math.max(m, f.seq), 0),
                  snap.items.reduce((m, item) => Math.max(m, item.seq), 0),
                ) + 1;

              try {
                if (frozenCommand.type === "approval_decision") {
                  const receipt: CommandReceipt = { runId, commandId, status: "accepted_in_run" };
                  const entries: JournalRecord["entry"][] = [
                    {
                      kind: "buffered_notification",
                      requestId: frozenCommand.requestId,
                      slot: { kind: "approval", requestId: frozenCommand.requestId },
                      commandId,
                      payload: {
                        notificationKind: "approval_decision",
                        approvalRequestId: frozenCommand.requestId,
                        approved: frozenCommand.approved,
                        ...(frozenCommand.reason ? { reason: frozenCommand.reason } : {}),
                        ...(frozenCommand.editedArgs
                          ? { editedArgs: frozenCommand.editedArgs }
                          : {}),
                      },
                    },
                  ];
                  entries.push({ kind: "command_receipt", commandId, digest, receipt });
                  await journal.append(runId, snap.version, snap.writerEpoch, entries);
                  receipts.set(runId, commandId, digest, receipt);
                  scheduleWake();
                  return { done: true, receipt };
                }

                if (frozenCommand.type === "external_job_result") {
                  const receipt: CommandReceipt = { runId, commandId, status: "accepted_in_run" };
                  const jobSlot: NotificationSlotTarget = frozenCommand.callKey
                    ? {
                        kind: "extjob_keyed",
                        callKey: frozenCommand.callKey,
                        jobId: frozenCommand.jobId,
                      }
                    : { kind: "extjob_bare", jobId: frozenCommand.jobId };
                  const entries: JournalRecord["entry"][] = [
                    {
                      kind: "buffered_notification",
                      requestId: frozenCommand.jobId,
                      slot: jobSlot,
                      commandId,
                      payload: {
                        notificationKind: "external_job_result",
                        jobId: frozenCommand.jobId,
                        outcome: frozenCommand.outcome,
                        ...(frozenCommand.callKey ? { callKey: frozenCommand.callKey } : {}),
                        ...(frozenCommand.writerStopped !== undefined
                          ? { writerStopped: frozenCommand.writerStopped }
                          : {}),
                      },
                    },
                  ];
                  entries.push({ kind: "command_receipt", commandId, digest, receipt });
                  await journal.append(runId, snap.version, snap.writerEpoch, entries);
                  if (frozenCommand.writerStopped && frozenCommand.callKey) {
                    recoveryOrchestrator.releaseVerifiedWriterLock(runId, frozenCommand.callKey, frozenCommand.jobId);
                  }
                  receipts.set(runId, commandId, digest, receipt);
                  scheduleWake();
                  return { done: true, receipt };
                }

                if (frozenCommand.type === "cancel") {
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
                  await journal.append(runId, snap.version, snap.writerEpoch, entries);
                  parkedWaiter?.eventHub.catchUpAuthoritativeFacts(snap.facts, snap.version);
                  parkedWaiter?.eventHub.publishFact(cancelFact);
                  for (const childLink of runTree.getForegroundChildren(runId)) {
                    if (!childLink.detached) {
                      void this.deps
                        .submitCancelToChild(
                          childLink.childRunId,
                          `cascade-cancel:${runId}:${childLink.childRunId}`,
                          frozenCommand.reason ?? "Parent run cancelled",
                        )
                        .catch(() => undefined);
                    }
                  }
                  receipts.set(runId, commandId, digest, receipt);
                  scheduleWake();
                  return { done: true, receipt };
                }

                if (frozenCommand.type === "revoke_permission") {
                  const receipt: CommandReceipt = { runId, commandId, status: "consumed" };
                  const revokeFact: FactEvent = {
                    channel: "fact",
                    runId,
                    seq: nextSeq,
                    version: snap.version + 1,
                    type: "permission_revoked",
                    commandId,
                    ...(frozenCommand.toolName ? { toolName: frozenCommand.toolName } : {}),
                  };
                  const entries: JournalRecord["entry"][] = [{ kind: "fact", event: revokeFact }];
                  entries.push({ kind: "command_receipt", commandId, digest, receipt });
                  await journal.append(runId, snap.version, snap.writerEpoch, entries);
                  if (parkedWaiter) {
                    if (frozenCommand.toolName) {
                      parkedWaiter.revokedTools.add(frozenCommand.toolName);
                    } else {
                      parkedWaiter.allToolsRevoked = true;
                    }
                    parkedWaiter.policyGate.revokeTool?.(frozenCommand.toolName);
                    parkedWaiter.eventHub.catchUpAuthoritativeFacts(snap.facts, snap.version);
                    parkedWaiter.eventHub.publishFact(revokeFact);
                  }
                  receipts.set(runId, commandId, digest, receipt);
                  return { done: true, receipt };
                }

                if (frozenCommand.type === "append_input" || frozenCommand.type === "steer") {
                  const effectiveMaxInputQueueSize =
                    parkedWaiter?.spec.limits?.maxInputQueueSize ??
                    snap.persistedSpec?.limits?.maxInputQueueSize ??
                    defaultMaxInputQueueSize;
                  if (countUnconsumedAcceptedInputsInSnapshot(snap) >= effectiveMaxInputQueueSize) {
                    throw new Error(
                      `Input queue capacity (${effectiveMaxInputQueueSize}) exceeded for run "${runId}".`,
                    );
                  }
                  const inputFact: FactEvent = {
                    channel: "fact",
                    runId,
                    seq: nextSeq,
                    version: snap.version + 1,
                    type: "input_accepted",
                    commandId,
                    kind: frozenCommand.type,
                  };
                  const receipt: CommandReceipt = {
                    runId,
                    commandId,
                    status: "accepted_in_run",
                    acceptedSeq: nextSeq,
                  };
                  const entries: JournalRecord["entry"][] = [
                    { kind: "fact", event: inputFact },
                    {
                      kind: "buffered_notification",
                      requestId: commandId,
                      slot: { kind: "input", commandId },
                      commandId,
                      payload: {
                        notificationKind: "queued_input",
                        kind: frozenCommand.type,
                        parts: frozenCommand.parts,
                        digest,
                        ...(frozenCommand.metadata ? { metadata: frozenCommand.metadata } : {}),
                      },
                    },
                  ];
                  entries.push({ kind: "command_receipt", commandId, digest, receipt });
                  await journal.append(runId, snap.version, snap.writerEpoch, entries);
                  parkedWaiter?.eventHub.catchUpAuthoritativeFacts(snap.facts, snap.version);
                  parkedWaiter?.eventHub.publishFact(inputFact);
                  receipts.set(runId, commandId, digest, receipt);
                  scheduleWake();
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
            const priorClosedReceipt = await recheckPersistedCommandReceipt();
            if (priorClosedReceipt) {
              return { done: true, receipt: priorClosedReceipt };
            }
            const receipt: CommandReceipt = {
              runId,
              commandId,
              status: "run_closed",
              ...(snap?.terminal ? { terminalSeq: snap.terminal.terminalSeq } : {}),
            };
            receipts.set(runId, commandId, digest, receipt);
            closedRunOrder.add(runId);
            return { done: true, receipt };
          }
          throw new VersionConflictError(runId, -1, -1);
        }

        if (!ctx.commitChannel.closed && ctx.closingTerminalParams !== undefined) {
          await this.deps.sealAndCloseTerminalLocked(ctx, ctx.closingTerminalParams, {
            irrevocable: true,
          });
        }

        if (ctx.commitChannel.closed) {
          const priorClosedReceipt = await recheckPersistedCommandReceipt();
          if (priorClosedReceipt) {
            return { done: true, receipt: priorClosedReceipt };
          }
          const receipt: CommandReceipt = {
            runId,
            commandId,
            status: "run_closed",
            ...(ctx.terminal ? { terminalSeq: ctx.terminal.terminalSeq } : {}),
          };
          receipts.set(runId, commandId, digest, receipt);
          return { done: true, receipt };
        }

        if (frozenCommand.type === "cancel") {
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
          ctx.cancelPendingCount += 1;
          try {
            await ctx.commitChannel.commitEntries(cancelEntries, {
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
            if (cancelErr instanceof CommandAlreadyAdmittedExternallyError) {
              receipts.set(runId, commandId, digest, cancelErr.receipt);
              return { done: true, receipt: cancelErr.receipt };
            }
            throw cancelErr;
          } finally {
            ctx.cancelPendingCount -= 1;
            if (ctx.cancelPendingCount === 0) {
              this.deps.notifyCancelPendingWaiters(ctx);
              if (
                !ctx.cancelAccepted &&
                !ctx.commitChannel.closed &&
                ctx.closingTerminalParams === undefined
              ) {
                ctx.activeScheduler?.notifyPendingGateCleared();
              }
            }
          }
          return { done: true, receipt: finalReceipt };
        }

        if (frozenCommand.type === "revoke_permission") {
          const receipt: CommandReceipt = { runId, commandId, status: "consumed" };
          if (frozenCommand.toolName) {
            ctx.revokedTools.add(frozenCommand.toolName);
          } else {
            ctx.allToolsRevoked = true;
          }
          ctx.policyGate.revokeTool?.(frozenCommand.toolName);
          if (journal.isDurable) {
            const revokeFact: FactEvent = {
              channel: "fact",
              runId,
              seq: ctx.commitChannel.nextSeq(),
              version: 0,
              type: "permission_revoked",
              commandId,
              ...(frozenCommand.toolName ? { toolName: frozenCommand.toolName } : {}),
            };
            try {
              await this.deps.commitJournal(ctx, [
                { kind: "fact", event: revokeFact },
                { kind: "command_receipt", commandId, digest, receipt },
              ]);
            } catch (revokeErr) {
              if (revokeErr instanceof CommandAlreadyAdmittedExternallyError) {
                receipts.set(runId, commandId, digest, revokeErr.receipt);
                return { done: true, receipt: revokeErr.receipt };
              }
              throw revokeErr;
            }
          }
          receipts.set(runId, commandId, digest, receipt);
          return { done: true, receipt };
        }

        if (frozenCommand.type === "approval_decision") {
          const approvalSlot: NotificationSlotTarget = {
            kind: "approval",
            requestId: frozenCommand.requestId,
          };
          const waiter = ctx.approvalWaiters.get(frozenCommand.requestId);
          if (waiter) {
            const receipt: CommandReceipt = { runId, commandId, status: "consumed" };
            const entries: JournalRecord["entry"][] = [
              {
                kind: "buffered_notification",
                requestId: frozenCommand.requestId,
                slot: approvalSlot,
                commandId,
                payload: {
                  notificationKind: "approval_decision",
                  approvalRequestId: frozenCommand.requestId,
                  approved: frozenCommand.approved,
                  ...(frozenCommand.reason ? { reason: frozenCommand.reason } : {}),
                  ...(frozenCommand.editedArgs ? { editedArgs: frozenCommand.editedArgs } : {}),
                },
              },
              {
                kind: "notification_consumed",
                requestId: frozenCommand.requestId,
                slot: approvalSlot,
                commandId,
              },
            ];
            entries.push({ kind: "command_receipt", commandId, digest, receipt });
            try {
              await this.deps.commitJournal(ctx, entries);
            } catch (apprWaitErr) {
              if (apprWaitErr instanceof CommandAlreadyAdmittedExternallyError) {
                receipts.set(runId, commandId, digest, apprWaitErr.receipt);
                return { done: true, receipt: apprWaitErr.receipt };
              }
              throw apprWaitErr;
            }
            ctx.approvalWaiters.delete(frozenCommand.requestId);
            ctx.consumedApprovalIds.add(frozenCommand.requestId);
            waiter({
              decision: frozenCommand.approved ? "approved" : "denied",
              ...(frozenCommand.reason ? { reason: frozenCommand.reason } : {}),
              ...(frozenCommand.editedArgs ? { editedArgs: frozenCommand.editedArgs } : {}),
            });
            receipts.set(runId, commandId, digest, receipt);
            return { done: true, receipt };
          }
          const receipt: CommandReceipt = { runId, commandId, status: "accepted_in_run" };
          const entries: JournalRecord["entry"][] = [
            {
              kind: "buffered_notification",
              requestId: frozenCommand.requestId,
              slot: approvalSlot,
              commandId,
              payload: {
                notificationKind: "approval_decision",
                approvalRequestId: frozenCommand.requestId,
                approved: frozenCommand.approved,
                ...(frozenCommand.reason ? { reason: frozenCommand.reason } : {}),
                ...(frozenCommand.editedArgs ? { editedArgs: frozenCommand.editedArgs } : {}),
              },
            },
          ];
          entries.push({ kind: "command_receipt", commandId, digest, receipt });
          try {
            await this.deps.commitJournal(ctx, entries);
          } catch (apprErr) {
            if (apprErr instanceof CommandAlreadyAdmittedExternallyError) {
              receipts.set(runId, commandId, digest, apprErr.receipt);
              return { done: true, receipt: apprErr.receipt };
            }
            throw apprErr;
          }
          if (
            !ctx.bufferedApprovals.has(frozenCommand.requestId) &&
            !ctx.consumedApprovalIds.has(frozenCommand.requestId)
          ) {
            ctx.bufferedApprovals.set(frozenCommand.requestId, {
              commandId,
              approved: frozenCommand.approved,
              reason: frozenCommand.reason,
              ...(frozenCommand.editedArgs ? { editedArgs: frozenCommand.editedArgs } : {}),
            });
          }
          receipts.set(runId, commandId, digest, receipt);
          return { done: true, receipt };
        }

        if (frozenCommand.type === "external_job_result") {
          const receipt: CommandReceipt = { runId, commandId, status: "accepted_in_run" };
          const jobSlot: NotificationSlotTarget = frozenCommand.callKey
            ? {
                kind: "extjob_keyed",
                callKey: frozenCommand.callKey,
                jobId: frozenCommand.jobId,
              }
            : { kind: "extjob_bare", jobId: frozenCommand.jobId };
          const entries: JournalRecord["entry"][] = [
            {
              kind: "buffered_notification",
              requestId: frozenCommand.jobId,
              slot: jobSlot,
              commandId,
              payload: {
                notificationKind: "external_job_result",
                jobId: frozenCommand.jobId,
                outcome: frozenCommand.outcome,
                ...(frozenCommand.callKey ? { callKey: frozenCommand.callKey } : {}),
                ...(frozenCommand.writerStopped !== undefined
                  ? { writerStopped: frozenCommand.writerStopped }
                  : {}),
              },
            },
          ];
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
            recoveryOrchestrator.releaseVerifiedWriterLock(runId, frozenCommand.callKey, frozenCommand.jobId);
          }
          receipts.set(runId, commandId, digest, receipt);
          return { done: true, receipt };
        }

        const admitted = await ctx.inbox.admitInputLocked({
          commandId,
          digest,
          kind: frozenCommand.type,
          parts: frozenCommand.parts,
          metadata: frozenCommand.metadata,
          supportsNativeSteer: modelPort.steerInFlight !== undefined,
        });
        if (admitted.mode === "native_steer") {
          return { done: false, ctx, steerPlan: admitted.steerPlan };
        }
        return { done: true, receipt: admitted.receipt };
      },
    );

    // A control submission addresses the run. If an epoch changed before commit, route the same command again.
    let phase1: Awaited<ReturnType<typeof admit>>;
    for (let attempt = 0; ; attempt++) {
      try { phase1 = await admit(); break; }
      catch (error) {
        if (!(error instanceof StaleWriterEpochError) || !this.deps.externalWritesPossible || attempt >= 5) throw error;
      }
    }
    if (phase1.done) {
      return phase1.receipt;
    }

    phase1.ctx.inbox.launchNativeSteerHandoff(phase1.steerPlan, {
      modelPort,
      runAbortSignal: phase1.ctx.abortController.signal,
      isRunStopping: () => phase1.ctx.cancelAccepted || phase1.ctx.deadlineExceeded,
    });
    return phase1.steerPlan.initialReceipt;
  }
}
