import { codeModeMaxCalls } from "./code-mode-identity.js";
import { recordedParent, isCurrentWriter, childMembership, hasOpeningData, openingInputIndex } from "./journal-state-reducer.js";
import crypto from "node:crypto";
import { setTimeout as waitMs } from "node:timers/promises";
import { attemptsBeforeLocalPromotion, SharedBudgetLineageCoordinator } from "./budget-lineage.js";
import {
  ExternalStateInvalidatedTerminalError,
  RunCommitChannel,
} from "./commit-channel.js";
import {
  StaleWriterEpochError,
  VersionConflictError,
  IdempotencyConflictError,
  SubRunLimitExceededError,
  emptyNormalizedUsage,
  resolveTerminalStatus,
  type ApprovalTicketSpec,
  type ArtifactSpillPort,
  type BudgetLease,
  type CanonicalItem,
  type CommandReceipt,
  type DetachSubRunReceipt,
  type DetachSubRunRequest,
  type EngineCommand,
  type EngineControlSurface,
  type EngineRunSpec,
  type EngineToolSpec,
  type FactEvent,
  type GovernancePort,
  type InputPart,
  type JournalPort,
  type JournalRecord,
  type JournalRunSnapshot,
  type ModelPort,
  type ModelTargetDescriptor,
  type ObservedEventEnvelope,
  type PersistedBudgetSpec,
  type PolicyGate,
  type ResumeRunOptions,
  type RunHandle,
  type RunTerminal,
  type SubRunSpec,
  type UnconsumedInputRecord,
} from "./contracts.js";
import {
  type ActiveRunContext,
  DurableControlPlane,
  type ParkedRunWaiter,
  type SealTerminalParams,
} from "./durable-control-plane.js";
import { DualSpeedEventHub, MemoryJournal, deepCloneAndFreeze, isDirectMemoryJournal } from "./memory-journal.js";
import { SendViewProjector } from "./projector.js";
import {
  DurableRecoveryOrchestrator,
  deserializeModelTarget,
  serializeRunSpecHeader,
  runSpecSettings,
} from "./recovery-orchestrator.js";
import { ExecutionSlotLimiter, ResourceLockCoordinator } from "./resource-lock.js";
import {
  DefaultPolicyGate,
  InMemoryBudgetLease,
  unwrapInMemoryBudgetLease,
  wrapWithSharedJournalRootBudget,
} from "./retry-and-budget.js";
import { CommandReceiptStore, RunInboxCoordinator } from "./run-inbox.js";
import {
  IntersectedSubRunPolicyGate,
  RunTreeCoordinator,
  wrapPolicyGateWithUnattendedPolicy,
} from "./run-tree.js";
import type { ApprovalWaitOutcome } from "./scheduler.js";
import {
  assertSupportedToolSchema,
  canonicalJsonStringify,
  normalizeJsonSchemaDeterministically,
} from "./schema-validator.js";
import { createRunStepDriver, ingestDiscoveredToolsFromSettlement } from "./step-driver.js";
import { WriterLivenessTracker } from "./writer-liveness.js";

const DEFAULT_MAX_CONCURRENT_TOOLS = 4;
const DEFAULT_MAX_INPUT_QUEUE = 64;
const DEFAULT_MAX_PROGRESS_BUFFER = 256;
const DEFAULT_MAX_RETAINED_CLOSED_RUNS = 256;

export interface CreateAgentEngineOptions {
  readonly modelPort: ModelPort;
  /** Defaults to zero-I/O `MemoryJournal` when omitted. */
  readonly journal?: JournalPort;
  readonly spillPort?: ArtifactSpillPort;
  readonly lockCoordinator?: ResourceLockCoordinator;
  readonly defaultLimits?: EngineRunSpec["limits"];
  /** Default tools bound automatically during cross-restart `resume(runId)` when `claimOpts.tools` is omitted. */
  readonly defaultTools?: readonly EngineToolSpec[];
  /** Default governance bound automatically during cross-restart `resume(runId)` when `claimOpts.governance` is omitted. */
  readonly defaultGovernance?: GovernancePort;
  /**
   * When true (default), submitting a waking command (`approval_decision`, `external_job_result`, `cancel`)
   * on an in-process parked run with a live `RunHandle` automatically schedules `resume(runId)` on next microtask.
   * Set to `false` to drive durable wakeups strictly through explicit `scanRunnable` + `resume`.
   */
  readonly autoResumeParked?: boolean;
  /** Maximum number of closed runs whose liveness/default-journal metadata is retained (default 256). */
  readonly maxRetainedClosedRuns?: number;
}

function freezeToolSpecData(tool: EngineToolSpec): EngineToolSpec {
  return Object.freeze({
    name: tool.name,
    ...(tool.description !== undefined ? { description: tool.description } : {}),
    schema: deepCloneAndFreeze(tool.schema),
    ...(tool.version !== undefined ? { version: tool.version } : {}),
    ...(tool.effectClass !== undefined ? { effectClass: tool.effectClass } : {}),
    ...(tool.conflictDomain !== undefined ? { conflictDomain: tool.conflictDomain } : {}),
    ...(tool.durabilityRequirement !== undefined
      ? { durabilityRequirement: tool.durabilityRequirement }
      : {}),
    ...(tool.executionMode !== undefined ? { executionMode: tool.executionMode } : {}),
    ...(tool.supportsIdempotentReplay !== undefined
      ? { supportsIdempotentReplay: tool.supportsIdempotentReplay }
      : {}),
    ...(tool.supportsCasPrecondition !== undefined
      ? { supportsCasPrecondition: tool.supportsCasPrecondition }
      : {}),
    ...(tool.canEnforceCasPrecondition
      ? { canEnforceCasPrecondition: tool.canEnforceCasPrecondition }
      : {}),
    ...(tool.isBatchWrapper !== undefined ? { isBatchWrapper: tool.isBatchWrapper } : {}),
    ...(tool.deferLoading !== undefined ? { deferLoading: tool.deferLoading } : {}),
    ...(tool.maxOutputBytes !== undefined ? { maxOutputBytes: tool.maxOutputBytes } : {}),
    ...(tool.timeoutMs !== undefined ? { timeoutMs: tool.timeoutMs } : {}),
    ...(tool.resolveResources ? { resolveResources: tool.resolveResources } : {}),
    ...(tool.inspectResourceVersion
      ? { inspectResourceVersion: tool.inspectResourceVersion }
      : {}),
    execute: tool.execute,
    ...(tool.reconcile ? { reconcile: tool.reconcile } : {}),
  });
}

function freezeModelTargetDescriptor(target: ModelTargetDescriptor): ModelTargetDescriptor {
  const cloned = deepCloneAndFreeze(target);
  if (target.toolCallIdPattern === undefined) {
    return cloned;
  }
  const statelessPattern = new RegExp(
    target.toolCallIdPattern.source,
    target.toolCallIdPattern.flags.replace(/[gy]/g, ""),
  );
  return Object.freeze({
    ...cloned,
    toolCallIdPattern: statelessPattern,
  });
}

function freezeRunSpecData(
  spec: EngineRunSpec,
  frozenParts: readonly InputPart[],
  frozenCatalog: readonly EngineToolSpec[],
): EngineRunSpec {
  return Object.freeze({
    target: freezeModelTargetDescriptor(spec.target),
    ...(spec.systemPrompt !== undefined ? { systemPrompt: spec.systemPrompt } : {}),
    input: frozenParts,
    tools: Object.freeze([...frozenCatalog]),
    ...(spec.catalogRev !== undefined ? { catalogRev: spec.catalogRev } : {}),
    ...(spec.maxOutputTokens !== undefined ? { maxOutputTokens: spec.maxOutputTokens } : {}),
    ...(spec.temperature !== undefined ? { temperature: spec.temperature } : {}),
    ...(spec.stopSequences !== undefined
      ? { stopSequences: deepCloneAndFreeze([...spec.stopSequences]) }
      : {}),
    ...(spec.pricing !== undefined ? { pricing: deepCloneAndFreeze(spec.pricing) } : {}),
    ...(spec.pricingKnown !== undefined ? { pricingKnown: spec.pricingKnown } : {}),
    ...(spec.lossyModalityPolicy !== undefined
      ? { lossyModalityPolicy: spec.lossyModalityPolicy }
      : {}),
    ...(spec.exposeRawReasoningProgress !== undefined
      ? { exposeRawReasoningProgress: spec.exposeRawReasoningProgress }
      : {}),
    ...(spec.initialContext !== undefined
      ? { initialContext: deepCloneAndFreeze(spec.initialContext) }
      : {}),
    ...(spec.limits !== undefined ? { limits: deepCloneAndFreeze(spec.limits) } : {}),
    ...(spec.governance ? { governance: spec.governance } : {}),
    ...(spec.toolVisibilityStrategy
      ? { toolVisibilityStrategy: spec.toolVisibilityStrategy }
      : {}),
    ...(spec.contextTransform ? { contextTransform: spec.contextTransform } : {}),
    ...(spec.branchId !== undefined ? { branchId: spec.branchId } : {}),
    ...(spec.metadata !== undefined ? { metadata: deepCloneAndFreeze(spec.metadata) } : {}),
    ...(spec.unattendedPolicy !== undefined
      ? { unattendedPolicy: deepCloneAndFreeze(spec.unattendedPolicy) }
      : {}),
    ...(spec.parentRunId !== undefined ? { parentRunId: spec.parentRunId } : {}),
    ...(spec.subRunDepth !== undefined ? { subRunDepth: spec.subRunDepth } : {}),
    ...(spec.initialHistoryItems !== undefined
      ? { initialHistoryItems: deepCloneAndFreeze(spec.initialHistoryItems) }
      : {}),
  });
}

function openingHistory(snap: JournalRunSnapshot): readonly CanonicalItem[] | undefined {
  const index = openingInputIndex(snap);
  return index === undefined ? undefined : snap.items.slice(0, index);
}

export function createAgentEngine(options: CreateAgentEngineOptions): EngineControlSurface {
  const maxRetainedClosedRuns =
    options.maxRetainedClosedRuns === undefined
      ? DEFAULT_MAX_RETAINED_CLOSED_RUNS
      : Math.max(1, Math.floor(options.maxRetainedClosedRuns));
  const ownedMemoryJournal = options.journal
    ? undefined
    : new MemoryJournal({ maxClosedRuns: maxRetainedClosedRuns });
  const journal: JournalPort = options.journal ?? ownedMemoryJournal!;
  const sharedJournal = options.journal !== undefined;
  const memoryJournalInstance = isDirectMemoryJournal(journal) ? journal : undefined;
  const sharedLocks = options.lockCoordinator ?? new ResourceLockCoordinator();
  const activeRuns = new Map<string, ActiveRunContext>();
  const parkedWaiters = new Map<string, ParkedRunWaiter>();
  const activeDrivers = new Set<ActiveRunContext>();
  const closedRunOrder = new Set<string>();
  const compactedClosedRunOrder = new Set<string>();
  const runControlQueues = new Map<string, Promise<void>>();
  const receipts = new CommandReceiptStore();
  const autoIds = new Set<string>();
  const completedAutoIds = new Set<string>();
  const retainedAutoSlots = new Map<string, number>();
  const autoResumeParked = options.autoResumeParked !== false;
  const budgetCoordinator = new SharedBudgetLineageCoordinator(journal);
  const runTree = new RunTreeCoordinator(journal, budgetCoordinator);

  const isRunStillReferenced = (id: string): boolean =>
    activeRuns.has(id) ||
    parkedWaiters.has(id) ||
    closedRunOrder.has(id) ||
    compactedClosedRunOrder.has(id);

  const canEvictClosedRunMetadata = (runId: string): boolean => {
    if (activeRuns.has(runId)) return false;
    if (parkedWaiters.has(runId)) return false;
    if (runControlQueues.has(runId)) return false;
    if (writerLiveness.hasActiveHolders(runId)) return false;
    return true;
  };

  const pruneRetainedClosedRuns = (): void => {
    if (closedRunOrder.size > maxRetainedClosedRuns) {
      for (const oldRunId of [...closedRunOrder]) {
        if (closedRunOrder.size <= maxRetainedClosedRuns) break;
        if (!canEvictClosedRunMetadata(oldRunId)) continue;
        closedRunOrder.delete(oldRunId);
        compactedClosedRunOrder.add(oldRunId);
        writerLiveness.deleteRun(oldRunId);
      }
    }
    const compactedCap = Math.max(2, maxRetainedClosedRuns * 2);
    if (compactedClosedRunOrder.size > compactedCap) {
      for (const evictedId of [...compactedClosedRunOrder]) {
        if (compactedClosedRunOrder.size <= compactedCap) break;
        if (!canEvictClosedRunMetadata(evictedId)) continue;
        compactedClosedRunOrder.delete(evictedId);
        receipts.deleteRun(evictedId);
        budgetCoordinator.evictClosedRun(evictedId, isRunStillReferenced);
      }
    }
    memoryJournalInstance?.pruneClosedRuns(maxRetainedClosedRuns, canEvictClosedRunMetadata);
  };

  const releaseCompletedAutoRun = async (runId: string): Promise<void> => {
    if (!completedAutoIds.has(runId) || !canEvictClosedRunMetadata(runId)) return;
    completedAutoIds.delete(runId);
    const epoch = retainedAutoSlots.get(runId);
    if (epoch !== undefined) {
      // The terminal kept a live writer. Release only the identity owned by this epoch.
      try {
        const snap = await journal.snapshot(runId);
        if (snap?.closed && snap.writerEpoch === epoch) {
          await journal.append(runId, snap.version, epoch, [{ kind: "release_ephemeral" }]);
        }
        retainedAutoSlots.delete(runId);
      } catch (err) {
        completedAutoIds.add(runId);
        throw err;
      }
    }
    closedRunOrder.delete(runId);
    compactedClosedRunOrder.delete(runId);
    receipts.deleteRun(runId);
    writerLiveness.deleteRun(runId);
    budgetCoordinator.evictClosedRun(runId, isRunStillReferenced);
  };

  const writerLiveness = new WriterLivenessTracker((changedHolderRunId) => {
    // A committed proof can become applicable when the holder learns its job ID, without a new journal version.
    if (changedHolderRunId !== undefined) durableControlPlane.watchReconstructedWriter(changedHolderRunId);
    for (const runId of completedAutoIds) void releaseCompletedAutoRun(runId).catch(() => undefined);
    if (
      closedRunOrder.size > maxRetainedClosedRuns ||
      compactedClosedRunOrder.size > Math.max(2, maxRetainedClosedRuns * 2)
    ) {
      pruneRetainedClosedRuns();
    }
  });
  const recoveryOrchestrator: DurableRecoveryOrchestrator = new DurableRecoveryOrchestrator(
    journal,
    sharedLocks,
    writerLiveness,
  );

  const withRunControlLock = async <T>(runId: string, fn: () => Promise<T>): Promise<T> => {
    const prev = runControlQueues.get(runId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(
      () => gate,
      () => gate,
    );
    runControlQueues.set(runId, tail);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (runControlQueues.get(runId) === tail) {
        runControlQueues.delete(runId);
        await releaseCompletedAutoRun(runId);
      }
      if (
        closedRunOrder.size > maxRetainedClosedRuns ||
        compactedClosedRunOrder.size > Math.max(2, maxRetainedClosedRuns * 2)
      ) {
        pruneRetainedClosedRuns();
      }
    }
  };

  const withOrderedRunLocks = async <T>(
    runIds: readonly string[],
    fn: () => Promise<T>,
  ): Promise<T> => {
    const sortedUnique = [...new Set(runIds)].sort((a, b) => a.localeCompare(b, "en-US"));
    const acquireControl = (index: number): Promise<T> => {
      if (index >= sortedUnique.length) {
        const acquireChannels = (chIndex: number): Promise<T> => {
          if (chIndex >= sortedUnique.length) return fn();
          const active = activeRuns.get(sortedUnique[chIndex]!);
          if (active) {
            return active.commitChannel.runSerialized(() => acquireChannels(chIndex + 1));
          }
          return acquireChannels(chIndex + 1);
        };
        return acquireChannels(0);
      }
      return withRunControlLock(sortedUnique[index]!, () => acquireControl(index + 1));
    };
    return acquireControl(0);
  };

  const commitJournal = async (
    ctx: ActiveRunContext,
    entries: readonly JournalRecord["entry"][],
    commitOpts?: { readonly abortIf?: () => boolean },
  ): Promise<number> => {
    const res = await ctx.commitChannel.commitEntries(entries, {
      ...commitOpts,
      onCanonical: (item) => ctx.items.push(deepCloneAndFreeze(item)),
    });
    return res.version;
  };

  const isRunAborted = (ctx: ActiveRunContext): boolean =>
    ctx.cancelAccepted || ctx.deadlineExceeded || ctx.abortController.signal.aborted;

  const notifyCancelPendingWaiters = (ctx: ActiveRunContext): void => {
    if (ctx.cancelPendingWaiters.size === 0) return;
    const waiters = [...ctx.cancelPendingWaiters];
    ctx.cancelPendingWaiters.clear();
    for (const wake of waiters) {
      wake();
    }
  };

  const waitWhileCancelPending = (ctx: ActiveRunContext): Promise<void> => {
    if (
      ctx.cancelPendingCount <= 0 ||
      isRunAborted(ctx) ||
      ctx.closingTerminalParams !== undefined ||
      ctx.commitChannel.closed
    ) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const onAbort = (): void => {
        ctx.cancelPendingWaiters.delete(wake);
        resolve();
      };
      const wake = (): void => {
        ctx.abortController.signal.removeEventListener("abort", onAbort);
        resolve();
      };
      ctx.cancelPendingWaiters.add(wake);
      ctx.abortController.signal.addEventListener("abort", onAbort, { once: true });
    });
  };

  async function approvalDecision(
    ctx: ActiveRunContext, ticket: ApprovalTicketSpec, signal: AbortSignal, bufferedOnly: true,
  ): Promise<ApprovalWaitOutcome | undefined>;
  async function approvalDecision(
    ctx: ActiveRunContext, ticket: ApprovalTicketSpec, signal: AbortSignal, bufferedOnly?: false,
  ): Promise<ApprovalWaitOutcome>;
  async function approvalDecision(
    ctx: ActiveRunContext, ticket: ApprovalTicketSpec, signal: AbortSignal, bufferedOnly = false,
  ): Promise<ApprovalWaitOutcome | undefined> {
    const result = await withRunControlLock(ctx.runId, async () => {
      const buffered = ctx.bufferedApprovals.get(ticket.requestId);
      if (bufferedOnly && !buffered) return { outcome: undefined };
      if (signal.aborted) return { outcome: { decision: "cancelled" } as ApprovalWaitOutcome };
      if (ticket.deadlineMs > 0 && ticket.deadlineMs <= Date.now()) return { outcome: { decision: "expired" } as ApprovalWaitOutcome };
      const pending = new Promise<ApprovalWaitOutcome>((resolve, reject) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
  
        const close = (): boolean => {
          if (settled) return false;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          ctx.approvalWaiters.delete(ticket.requestId);
          return true;
        };
        const finish = (outcome: ApprovalWaitOutcome) => { if (close()) resolve(outcome); };
  
        const onAbort = (): void => {
          finish({ decision: "cancelled" });
        };
  
        signal.addEventListener("abort", onAbort, { once: true });
        ctx.approvalWaiters.set(ticket.requestId, {
          registeredAtVersion: ctx.commitChannel.version,
          resolve: finish,
          reject: error => { if (close()) reject(error); },
        });
  
        if (Number.isFinite(ticket.deadlineMs) && ticket.deadlineMs > 0) {
          const delayMs = Math.max(0, ticket.deadlineMs - Date.now());
          timer = setTimeout(() => {
            finish({
              decision: "expired",
              reason: `Approval request "${ticket.requestId}" expired.`,
            });
          }, delayMs);
        }
      });
      if (buffered) await durableControlPlane.consumeBufferedApprovalLocked(ctx, ticket.requestId);
      return { outcome: pending };
    });
    return result.outcome;
  }

  const MAX_TRANSIENT_SEAL_RETRIES = 2;

  /** Must be called while holding `withRunControlLock(ctx.runId, ...)`. */
  const sealAndCloseTerminalLocked = async (
    ctx: ActiveRunContext,
    params: SealTerminalParams,
    opts?: { readonly irrevocable?: boolean },
  ): Promise<RunTerminal> => {
    if (ctx.terminal) return ctx.terminal;

    const isIrrevocable = opts?.irrevocable !== false;
    if (isIrrevocable && !ctx.closingTerminalParams) {
      ctx.closingTerminalParams = params;
    }
    const effectiveParams = isIrrevocable ? (ctx.closingTerminalParams ?? params) : params;

    let unconsumedInputs: UnconsumedInputRecord[] = [];
    let draftTerminal!: RunTerminal;
    let terminalSeq = 0;
    let finalVersion = 0;
    let observed: JournalRunSnapshot | undefined;
    const maxExternalResealRetries = isIrrevocable ? 4 : 0;

    for (let resealAttempt = 0; resealAttempt <= maxExternalResealRetries; resealAttempt++) {
      await ctx.commitChannel.flushPendingOutcomes();
      unconsumedInputs = isIrrevocable ? ctx.inbox.closeWindowsAndPeekUnconsumedLocked() : [];

      const status = resolveTerminalStatus({
        unconfirmedEffects: ctx.unconfirmedEffects,
        cancelAccepted: ctx.cancelAccepted,
        nominalStatus: effectiveParams.nominalStatus,
      });
      terminalSeq = ctx.commitChannel.nextSeq();
      draftTerminal = {
        runId: ctx.runId,
        terminalSeq,
        version: 0,
        status,
        cancelAccepted: ctx.cancelAccepted,
        finalOutputText: effectiveParams.finalOutputText,
        settlements: [...ctx.settlements],
        unconfirmedEffects: [...ctx.unconfirmedEffects],
        unconsumedInputs,
        usage: ctx.totalUsage,
        ...(effectiveParams.error ? { error: effectiveParams.error } : {}),
        ...(effectiveParams.durabilityRequired
          ? { durabilityRequired: effectiveParams.durabilityRequired }
          : {}),
      };

      const terminalFact: FactEvent = {
        channel: "fact",
        runId: ctx.runId,
        seq: terminalSeq,
        version: 0,
        type: "run_terminal",
        terminal: draftTerminal,
      };

      const entries: JournalRecord["entry"][] = [];
      const ephemeral = autoIds.has(ctx.runId);
      const hasWriter = ephemeral && writerLiveness.hasActiveHolders(ctx.runId);
      if (ephemeral && !hasWriter) entries.push({ kind: "release_ephemeral" });
      entries.push({ kind: "fact", event: terminalFact });
      try {
        finalVersion = await commitJournal(ctx, entries);
      } catch (err) {
        if (
          err instanceof ExternalStateInvalidatedTerminalError &&
          isIrrevocable &&
          resealAttempt < maxExternalResealRetries
        ) {
          continue;
        }
        // An append can commit and lose its acknowledgment. Only the authoritative terminal can close this attempt.
        try { observed = await journal.snapshot(ctx.runId); } catch { throw err; }
        if (!observed?.closed || !observed.terminal) throw err;
        ctx.eventHub.catchUpAuthoritativeFacts(observed.facts, observed.version);
      }
      if (hasWriter) retainedAutoSlots.set(ctx.runId, ctx.commitChannel.writerEpoch);
      break;
    }

    ctx.commitChannel.markClosed();
    ctx.inbox.finalizeSealedInboxLocked();
    for (const [, waiter] of ctx.approvalWaiters) {
      waiter.resolve({ decision: "cancelled" });
    }
    ctx.approvalWaiters.clear();
    ctx.activeScheduler = undefined;
    notifyCancelPendingWaiters(ctx);
    try {
      ctx.spec.contextTransform?.onRunClosed?.({ runId: ctx.runId, branchId: ctx.branchId });
    } catch {
      // Strategy cleanup errors cannot disrupt terminal sealing.
    }

    const terminal: RunTerminal = deepCloneAndFreeze(observed?.terminal ?? {
      ...draftTerminal,
      terminalSeq: Math.max(terminalSeq, ctx.commitChannel.nextSeqValue),
      version: finalVersion,
    });
    ctx.terminal = terminal;
    receipts.markSealedUnconsumed(ctx.runId, terminal.unconsumedInputs, terminal.terminalSeq);

    closedRunOrder.add(ctx.runId);
    ctx.commitChannel.detachEventHub();
    if (observed) durableControlPlane.finalizeParkedWaiterOnClosedRun(ctx.runId, observed.facts, observed.version, terminal);
    else parkedWaiters.delete(ctx.runId);
    if (activeRuns.get(ctx.runId) === ctx) {
      activeRuns.delete(ctx.runId);
      recoveryOrchestrator.releaseRun(ctx.runId);
    }
    if (
      closedRunOrder.size > maxRetainedClosedRuns ||
      compactedClosedRunOrder.size > Math.max(2, maxRetainedClosedRuns * 2)
    ) {
      pruneRetainedClosedRuns();
    }

    ctx.resolveTerminal(terminal);
    return terminal;
  };

  const rehomeForegroundDescendants = (
    parentRunId: string,
    parentDetachedLease: BudgetLease,
    transferId?: string,
  ): void => {
    runTree.rehomeForegroundDescendantsBudget({
      parentRunId,
      parentDetachedLease,
      ...(transferId !== undefined ? { transferId } : {}),
      wrapLease: (lease) => wrapWithSharedJournalRootBudget(lease, journal, budgetCoordinator),
      onDescendantRehomed: (descRunId, rehomedLease, tid) => {
        const activeDesc = activeRuns.get(descRunId);
        if (activeDesc) {
          if (tid !== undefined && !activeDesc.preDetachBudgetLeaseByTransferId.has(tid)) {
            activeDesc.preDetachBudgetLeaseByTransferId.set(tid, activeDesc.budgetLease);
          }
          activeDesc.budgetLease = rehomedLease;
          if (tid !== undefined) {
            activeDesc.appliedDetachedTransferId = tid;
          }
        }
        const parkedDesc = parkedWaiters.get(descRunId);
        if (parkedDesc) {
          parkedDesc.budgetLease = rehomedLease;
          if (tid !== undefined) {
            parkedDesc.appliedDetachedTransferId = tid;
          }
        }
      },
    });
  };

  const wakeLocalPark = async (runId: string, parkedEpoch: number): Promise<void> => {
    if (parkedWaiters.get(runId)?.writerEpoch !== parkedEpoch) return;
    const snap = await journal.snapshot(runId);
    if (snap?.parked && isCurrentWriter(snap, parkedEpoch)) {
      await surface.resume(runId, { writerEpoch: parkedEpoch + 1 });
    }
  };
  const durableControlPlane = new DurableControlPlane({
    externalWritesPossible: sharedJournal,
    hasPendingWriter: (id) => writerLiveness.hasActiveHolders(id),
    journal,
    modelPort: options.modelPort,
    activeRuns,
    parkedWaiters,
    closedRunOrder,
    receipts,
    runTree,
    recoveryOrchestrator,
    budgetCoordinator,
    autoResumeParked,
    defaultMaxInputQueueSize: options.defaultLimits?.maxInputQueueSize ?? DEFAULT_MAX_INPUT_QUEUE,
    withRunControlLock,
    commitJournal: (ctx, entries) => commitJournal(ctx, entries),
    sealAndCloseTerminalLocked,
    notifyCancelPendingWaiters,
    rehomeForegroundDescendants,
    resumeRun: wakeLocalPark,
    submitCancelToChild: (childRunId, cmdId, reason) =>
      surface.submit(childRunId, cmdId, { type: "cancel", reason }),
  });

  const teardownForegroundChildren = (ctx: ActiveRunContext, reason: string): Promise<void> =>
    runTree.teardownBeforeParentTerminal({
      parentRunId: ctx.runId,
      reason,
      knownForegroundChildIds: ctx.knownForegroundChildIds,
      unconfirmedEffects: ctx.unconfirmedEffects,
      cancelChild: (childRunId, cmdId, cancelReason) =>
        surface.submit(childRunId, cmdId, { type: "cancel", reason: cancelReason }),
      waitForChildTerminal: async (childRunId) => {
        const activeChild = activeRuns.get(childRunId);
        if (activeChild) return activeChild.terminalPromise;
        const parkedChild = parkedWaiters.get(childRunId);
        if (parkedChild) return parkedChild.terminalPromise;
        const snap = await journal.snapshot(childRunId);
        return snap?.terminal;
      },
    });

  const sealIrrevocableTerminal = async (
    ctx: ActiveRunContext,
    params: SealTerminalParams,
  ): Promise<RunTerminal> => {
    if (!ctx.closingTerminalParams) {
      ctx.closingTerminalParams = params;
    }
    const teardownReason = ctx.cancelAccepted
      ? (ctx.cancelReason ?? "Parent run cancelled")
      : ctx.deadlineExceeded
        ? "Parent run deadline exceeded"
        : `Parent run exiting (${params.nominalStatus})`;
    await teardownForegroundChildren(ctx, teardownReason);
    let lastErr: unknown;
    for (let attempt = 0; attempt <= MAX_TRANSIENT_SEAL_RETRIES; attempt++) {
      try {
        return await withRunControlLock(ctx.runId, () =>
          sealAndCloseTerminalLocked(ctx, ctx.closingTerminalParams!, { irrevocable: true }),
        );
      } catch (err) {
        lastErr = err;
        if (ctx.terminal) return ctx.terminal;
        if (attempt < MAX_TRANSIENT_SEAL_RETRIES) {
          await Promise.resolve();
        }
      }
    }
    throw lastErr;
  };

  const { executeRunLoop } = createRunStepDriver({
    modelPort: options.modelPort,
    journal,
    spillPort: options.spillPort,
    defaultLimits: options.defaultLimits,
    activeRuns,
    parkedWaiters,
    activeDrivers,
    receipts,
    budgetCoordinator,
    runTree,
    recoveryOrchestrator,
    durableControlPlane,
    withRunControlLock,
    commitJournal,
    isRunAborted,
    notifyCancelPendingWaiters,
    waitWhileCancelPending,
    tryBufferedApproval: (ctx, ticket, signal) => approvalDecision(ctx, ticket, signal, true),
    waitForApprovalDecision: approvalDecision,
    sealAndCloseTerminalLocked,
    teardownForegroundChildren,
    sealIrrevocableTerminal,
  });

  const resolveRunId = (handleOrRunId: RunHandle | string): string =>
    typeof handleOrRunId === "string" ? handleOrRunId : handleOrRunId.runId;

  async function* journalSnapshots(runId: string, signal?: AbortSignal): AsyncGenerator<JournalRunSnapshot> {
    let version = -1;
    let delay = 10;
    while (!signal?.aborted) {
      const hint = version < 0 ? undefined : await journal.peekRunVersionHint?.(runId);
      if (hint === undefined || hint > version) {
        const snapshot = await journal.snapshot(runId);
        if (!snapshot || signal?.aborted) return;
        if (snapshot.version > version) {
          version = snapshot.version;
          delay = 10;
          yield snapshot;
        }
        if (snapshot.closed) return;
      }
      try { await waitMs(delay, undefined, { signal }); }
      catch (err) { if (signal?.aborted) return; throw err; }
      delay = Math.min(100, delay * 2);
    }
  }

  function sealedHandle(runId: string, inputId: string, terminal: RunTerminal, created = false): RunHandle {
    return { runId, inputId, created, getSnapshot: () => journal.snapshot(runId), waitForTerminal: () => Promise.resolve(terminal) };
  }

  function attachHandle(runId: string, inputId: string, initial: JournalRunSnapshot): RunHandle {
    if (initial.terminal) return sealedHandle(runId, initial.openInputId ?? inputId, initial.terminal);
    let waiting: Promise<RunTerminal> | undefined;
    const getSnapshot = () => journal.snapshot(runId);
    const wait = async (): Promise<RunTerminal> => {
      for await (const snapshot of journalSnapshots(runId)) {
        if (snapshot.terminal) return snapshot.terminal;
      }
      throw new Error(`Run "${runId}" is unavailable.`);
    };
    return {
      runId, inputId: initial.openInputId ?? inputId, created: false, getSnapshot,
      waitForTerminal: () => (waiting ??= wait().catch((err) => { waiting = undefined; throw err; })),
    };
  }

  function localRunHandle(ctx: ActiveRunContext, created: boolean, attached?: JournalRunSnapshot): RunHandle {
    const { runId, inputId, eventHub, resolveTerminal, terminalPromise } = ctx;
    if (ctx.terminal) return sealedHandle(runId, inputId, ctx.terminal, created);
    let waiting: Promise<RunTerminal> | undefined;
    return {
      runId, inputId, created,
      waitForTerminal: () => {
        if (ownedMemoryJournal) return terminalPromise;
        if (!waiting) {
          const release = durableControlPlane.followCommittedResult(runId, { eventHub, resolveTerminal });
          waiting = terminalPromise.finally(release);
          if (attached) waiting = waiting.catch(error => {
            if (!(error instanceof StaleWriterEpochError)) throw error;
            return attachHandle(runId, inputId, attached).waitForTerminal();
          });
        }
        return waiting;
      },
      getSnapshot: () => journal.snapshot(runId),
    };
  }

  async function activeHandle(ctx: ActiveRunContext, attached?: JournalRunSnapshot): Promise<RunHandle> {
    if (!ctx.commitChannel.closed && ctx.closingTerminalParams !== undefined && ctx.driverExited) {
      await sealAndCloseTerminalLocked(ctx, ctx.closingTerminalParams, { irrevocable: true });
    }
    return localRunHandle(ctx, false, attached);
  }

  async function isRecoverable(snapshot: JournalRunSnapshot): Promise<boolean> {
    if (snapshot.openingPending || snapshot.version === 0) return false;
    if (hasOpeningData(snapshot)) return true;
    // An older port may expose an imported dispatch checkpoint only through read().
    return (await journal.read(snapshot.runId, 0)).some(record => record.entry.kind === "dispatch_intent");
  }

  async function readClaimedRecovery(runId: string, writerEpoch: number) {
    for (let attempt = 0; ; attempt++) {
      const initial = await budgetCoordinator.readLineageSnapshot(runId, true);
      if (!initial) throw new Error(`Run "${runId}" disappeared during recovery.`);
      if (!initial.closed && initial.writerEpoch !== writerEpoch) {
        throw new StaleWriterEpochError(runId, writerEpoch, initial.writerEpoch);
      }
      const lineage = await budgetCoordinator.readCommittedLineage(initial);
      const state = await recoveryOrchestrator.reconstructRunState(runId);
      if (!state) throw new Error(`Run "${runId}" disappeared during recovery.`);
      if (!state.closed && state.writerEpoch !== writerEpoch) {
        throw new StaleWriterEpochError(runId, writerEpoch, state.writerEpoch);
      }
      if (state.version === lineage.snap.version && state.writerEpoch === lineage.snap.writerEpoch) {
        const parent = lineage.ancestors[0];
        if (state.closed || state.cancelAccepted || !parent?.cancelAccepted) return { state, lineage };

        // This child's version fences detachment. Once its direct parent accepted cancellation, a new detach cannot win.
        const reason = parent.facts.findLast(f => f.type === "cancel_accepted")?.reason ?? "Parent run cancelled";
        const commandId = `cascade-cancel:${parent.runId}:${runId}`;
        const seq = state.nextSeq + 1;
        try {
          await journal.append(runId, state.version, writerEpoch, [
            { kind: "fact", event: { channel: "fact", runId, seq, version: state.version + 1, type: "cancel_accepted", commandId, reason } },
            { kind: "command_receipt", commandId, digest: sha256Hex(canonicalJsonStringify({ type: "cancel", reason })),
              receipt: { runId, commandId, status: "consumed", acceptedSeq: seq } },
          ]);
        } catch (error) {
          const current = await budgetCoordinator.readLineageSnapshot(runId, true);
          if (!current || attempt >= 7 || (current.version === state.version && current.writerEpoch === writerEpoch)) throw error;
        }
        continue;
      }
      if (attempt >= 7) throw new VersionConflictError(runId, lineage.snap.version, state.version);
    }
  }

  // An epoch fences a driver. The claim ID distinguishes concurrent attempts to acquire that same epoch.
  async function acquireWriter(runId: string, previousEpoch: number, version: number, requestedEpoch?: number) {
    const nextEpoch = requestedEpoch ?? previousEpoch + 1;
    const claimId = crypto.randomUUID();
    for (let retry = 0; ; retry++) {
      try {
        if (journal.claimRun) return await journal.claimRun(runId, nextEpoch, claimId);
        const committed = await journal.append(runId, version, nextEpoch, [
          { kind: "writer_claim", previousWriterEpoch: previousEpoch, claimId },
        ]);
        return { version: committed.version, writerEpoch: nextEpoch, closed: false };
      } catch (error) {
        // Read-only retries keep the same claim ID. A lost observation cannot authorize a new claim.
        const observed = await confirmWriterClaim(runId, version, nextEpoch, claimId, error);
        const snapshot = observed.snapshot;
        if (snapshot.closed && requestedEpoch === undefined) return { version: snapshot.version, writerEpoch: snapshot.writerEpoch, closed: true };
        if (snapshot.writerEpoch > nextEpoch || observed.owner === "other") throw new StaleWriterEpochError(runId, nextEpoch, snapshot.writerEpoch);
        if (observed.owner === "self") return { version: snapshot.version, writerEpoch: nextEpoch, closed: snapshot.closed };
        if (snapshot.writerEpoch === nextEpoch) {
          if (error instanceof StaleWriterEpochError) throw error;
          throw new Error(`Cannot establish ownership of writer epoch ${nextEpoch} for "${runId}" after an unconfirmed claim.`, { cause: error });
        }
        if (!(error instanceof VersionConflictError) || snapshot.writerEpoch !== previousEpoch || retry >= 7) throw error;
        version = snapshot.version;
      }
    }
  }

  async function confirmWriterClaim(runId: string, base: number, wanted: number, id: string, failure: unknown) {
    let cause = failure;
    for (let read = 0; read < 3; read++) {
      try {
        let snapshot = await journal.snapshot(runId);
        if (!snapshot) continue;
        if (snapshot.writerEpoch !== wanted) return { snapshot, owner: undefined };
        const witness = (await journal.read(runId, base)).find(r => r.writerEpoch === wanted && r.entry.kind === "writer_claim")?.entry;
        snapshot = await journal.snapshot(runId);
        if (!snapshot) continue;
        const owner = snapshot.writerEpoch === wanted && witness?.kind === "writer_claim" ? (witness.claimId === id ? "self" : "other") : undefined;
        return { snapshot, owner };
      } catch (err) { cause = err; }
    }
    throw new Error(`Cannot verify the committed writer claim for "${runId}".`, { cause });
  }

  type OpenRequest = Parameters<JournalPort["openRun"]>[0];
  const openRunHandle = async (
    runId: string,
    spec: EngineRunSpec,
    inputId: string,
    bind?: (
      request: OpenRequest,
      verify: () => ReturnType<JournalPort["openRun"]>,
    ) => Promise<Awaited<ReturnType<JournalPort["openRun"]>> | undefined>,
    childRequest?: { readonly contextMode: "isolated" | "fork_prefix"; readonly allowedTools?: readonly string[]; readonly budgetSlice?: SubRunSpec["budgetSlice"] },
  ): Promise<RunHandle> => {
    const rawTools = spec.tools ?? [];
    for (const tool of rawTools) {
      assertSupportedToolSchema(tool.schema);
    }
    const frozenTools = rawTools.map(freezeToolSpecData);
    const rawNormalizedParts: readonly InputPart[] =
      typeof spec.input === "string" ? [{ type: "text", text: spec.input }] : spec.input;
    const frozenParts = deepCloneAndFreeze(rawNormalizedParts);
    const frozenSpec = freezeRunSpecData(spec, frozenParts, frozenTools);

    const descriptors = frozenTools.map((t) => ({
        name: t.name,
        description: t.description ?? "",
        version: t.version ?? "",
        effectClass: t.effectClass ?? "external",
        conflictDomain: t.conflictDomain ?? "*",
        durabilityRequirement: t.durabilityRequirement ?? "memory_ok",
        executionMode: t.executionMode ?? "inline",
        deferLoading: t.deferLoading === true,
        maxOutputBytes: t.maxOutputBytes ?? null,
        timeoutMs: t.timeoutMs ?? null,
        schema: normalizeJsonSchemaDeterministically(t.schema),
    }));
    const legacyRequest = () => ({
      target: frozenSpec.target,
      systemPrompt: frozenSpec.systemPrompt ?? "",
      input: frozenParts,
      catalogRev: frozenSpec.catalogRev ?? "catalog-rev-1",
      maxOutputTokens: frozenSpec.maxOutputTokens ?? null,
      temperature: frozenSpec.temperature ?? null,
      stopSequences: frozenSpec.stopSequences ?? null,
      pricing: frozenSpec.pricing ?? null,
      pricingKnown: frozenSpec.pricingKnown ?? frozenSpec.pricing !== undefined,
      lossyModalityPolicy: frozenSpec.lossyModalityPolicy ?? "reject",
      exposeRawReasoningProgress: frozenSpec.exposeRawReasoningProgress === true,
      initialContext: frozenSpec.initialContext ?? null,
      limits: frozenSpec.limits ?? null,
      branchId: frozenSpec.branchId ?? "main",
      metadata: frozenSpec.metadata ?? null,
      toolVisibilityStrategyId: frozenSpec.toolVisibilityStrategy?.id ?? null,
      contextTransformId: frozenSpec.contextTransform?.id ?? null,
      tools: descriptors,
    });
    const settings = runSpecSettings(frozenSpec);
    const history = (frozenSpec.initialHistoryItems ?? []).map((item, n) => ({ ...item, seq: n + 2 }));
    const payloadDigest = "engine-open-v2:" + sha256Hex(canonicalJsonStringify({
      ...settings,
      systemPrompt: settings.systemPrompt ?? "", branchId: settings.branchId ?? "main",
      catalogRev: settings.catalogRev ?? "catalog-rev-1",
      pricingKnown: settings.pricingKnown ?? (settings.pricing !== undefined),
      lossyModalityPolicy: settings.lossyModalityPolicy ?? "reject",
      exposeRawReasoningProgress: settings.exposeRawReasoningProgress === true,
      ...(childRequest ? { childRequest } : {}),
      // A fork asks for the parent's prefix at creation. Its committed entries own the content thereafter.
      input: frozenParts, ...(!childRequest ? { history } : {}), toolVisibilityStrategyId: frozenSpec.toolVisibilityStrategy?.id ?? null,
      contextTransformId: frozenSpec.contextTransform?.id ?? null,
      tools: descriptors.map((d, index) => ({ ...d,
        supportsIdempotentReplay: frozenTools[index]!.supportsIdempotentReplay === true,
        supportsCasPrecondition: frozenTools[index]!.supportsCasPrecondition === true,
        isBatchWrapper: frozenTools[index]!.isBatchWrapper === true,
      })),
    }));
    const batchLimit = settings.codeModeMaxCalls;

    const autoGrantStrategyMetaTools =
      frozenSpec.governance?.policyGate === undefined &&
      options.defaultGovernance?.policyGate === undefined;
    const baseGate =
      frozenSpec.governance?.policyGate ??
      options.defaultGovernance?.policyGate ??
      new DefaultPolicyGate({ allowedTools: frozenTools.map((t) => t.name) });
    const defaultGate = frozenSpec.unattendedPolicy
      ? wrapPolicyGateWithUnattendedPolicy(baseGate, frozenSpec.unattendedPolicy)
      : baseGate;
    const defaultBudget =
      frozenSpec.governance?.budgetLease ??
      options.defaultGovernance?.budgetLease ??
      new InMemoryBudgetLease({ hardBudget: false });
    const effectiveOpenBudget = wrapWithSharedJournalRootBudget(
      defaultBudget,
      journal,
      budgetCoordinator,
    );

    const effectiveDeadlineMs = frozenSpec.limits?.deadlineMs ?? options.defaultLimits?.deadlineMs;
    let persistedSpecForOpen: ReturnType<typeof serializeRunSpecHeader> | undefined;
    if (journal.isDurable) {
      let persistedAllowedTools: readonly string[] | undefined;
      let policyAuthorityRequired = false;
      if (baseGate instanceof DefaultPolicyGate) {
        persistedAllowedTools = baseGate.getAllowedTools();
        policyAuthorityRequired = baseGate.hasApprovalOrTerminateRules();
      } else if (baseGate instanceof IntersectedSubRunPolicyGate) {
        persistedAllowedTools = baseGate.getStaticAllowedTools();
        policyAuthorityRequired = baseGate.requiresExternalAuthority();
      } else {
        policyAuthorityRequired = true;
      }
      const budgetSnapForSpec = defaultBudget.snapshot();
      const innerDefaultBudget = unwrapInMemoryBudgetLease(defaultBudget);
      const rootBudgetInfo = innerDefaultBudget?.getRootBudgetInfo();
      const lineageScopesForSpec = innerDefaultBudget?.getLineageScopes();
      const persistedBudgetSpec: PersistedBudgetSpec = {
        hardBudget: budgetSnapForSpec.hardBudget,
        ...(budgetSnapForSpec.maxTotalTokens !== undefined
          ? { maxTotalTokens: budgetSnapForSpec.maxTotalTokens }
          : {}),
        ...(budgetSnapForSpec.maxCostMicros !== undefined
          ? { maxCostMicros: budgetSnapForSpec.maxCostMicros }
          : {}),
        ...(rootBudgetInfo
          ? {
              rootLeaseId: rootBudgetInfo.rootLeaseId,
              ...(rootBudgetInfo.rootMaxTotalTokens !== undefined
                ? { rootMaxTotalTokens: rootBudgetInfo.rootMaxTotalTokens }
                : {}),
              ...(rootBudgetInfo.rootMaxCostMicros !== undefined
                ? { rootMaxCostMicros: rootBudgetInfo.rootMaxCostMicros }
                : {}),
              ...(lineageScopesForSpec && lineageScopesForSpec.length > 0
                ? { lineageScopes: lineageScopesForSpec }
                : {}),
            }
          : { externalAuthorityRequired: true }),
      };
      const effectiveLimitsForHeader =
        frozenSpec.limits?.deadlineMs !== undefined ||
        options.defaultLimits?.deadlineMs === undefined
          ? frozenSpec.limits
          : { ...frozenSpec.limits, deadlineMs: options.defaultLimits.deadlineMs };
      persistedSpecForOpen = serializeRunSpecHeader(frozenSpec, {
        ...(persistedAllowedTools !== undefined ? { allowedTools: persistedAllowedTools } : {}),
        policyAuthorityRequired,
        autoGrantStrategyMetaTools,
        budgetSpec: persistedBudgetSpec,
        ...(effectiveLimitsForHeader ? { effectiveLimits: effectiveLimitsForHeader } : {}),
      });
    } else if (frozenSpec.parentRunId !== undefined || effectiveDeadlineMs !== undefined) {
      persistedSpecForOpen = {
        target: {
          provider: frozenSpec.target.provider,
          endpoint: frozenSpec.target.endpoint,
          authDomain: frozenSpec.target.authDomain,
          protocol: frozenSpec.target.protocol,
          model: frozenSpec.target.model,
        },
        policyAuthorityRequired: false,
        autoGrantStrategyMetaTools,
        ...(frozenSpec.parentRunId ? { parentRunId: frozenSpec.parentRunId } : {}),
        ...(effectiveDeadlineMs !== undefined
          ? { limits: { deadlineMs: effectiveDeadlineMs } }
          : {}),
      };
    }

    const openedFact: Extract<FactEvent, { type: "run_opened" }> = {
      channel: "fact", runId, seq: 1, version: 1, type: "run_opened", inputId, initialHistoryLength: history.length,
    };
    const initialEntries: import("./contracts.js").RunOpeningEntry[] = [
      { kind: "fact", event: openedFact },
      ...history.map(item => ({ kind: "canonical" as const, item })),
      { kind: "canonical", item: { kind: "user_input", seq: history.length + 2, commandId: inputId, parts: frozenParts,
        ...(frozenSpec.metadata ? { metadata: frozenSpec.metadata } : {}) } },
    ];
    for (const [key, value] of Object.entries(frozenSpec.initialContext ?? {}).sort(([a], [b]) => a.localeCompare(b, "en-US"))) {
      initialEntries.push({ kind: "canonical", item: { kind: "context_delta", seq: initialEntries.length + 1,
        key, value, digest: sha256Hex(`${key}=${value}`) } });
    }
    const request: OpenRequest = {
      runId,
      inputId,
      payloadDigest,
      ...((journal.isDurable || isDirectMemoryJournal(journal) || bind) ? { initialEntries } : {}),
      // A ready, unclaimed opening can be started even if its creation acknowledgement was lost.
      writerEpoch: options.journal !== undefined || bind ? 0 : 1,
      ...(persistedSpecForOpen ? { persistedSpec: persistedSpecForOpen } : {}),
      ...(autoIds.has(runId) ? { ephemeral: true } : {}),
    };
    const verifyOpen = async () => {
      try {
        return await journal.openRun(request);
      } catch (error) {
        if (!(error instanceof IdempotencyConflictError) && (error as { code?: string } | null)?.code !== "idempotency_conflict") throw error;
        const snap = await journal.snapshot(runId);
        if (!snap || snap.openInputId !== inputId || snap.openPayloadDigest?.startsWith("engine-open-v2:")) throw error;
        const known = snap.persistedSpec;
        const equal = (a: unknown, b: unknown) => canonicalJsonStringify(a ?? null) === canonicalJsonStringify(b ?? null);
        if (!equal(known?.unattendedPolicy, frozenSpec.unattendedPolicy) ||
            !equal(known?.parentRunId, frozenSpec.parentRunId) || !equal(known?.subRunDepth, frozenSpec.subRunDepth) ||
            !equal(known?.target.toolCallIdPatternSource, settings.target.toolCallIdPatternSource) ||
            !equal(known?.target.toolCallIdPatternFlags, settings.target.toolCallIdPatternFlags)) throw error;
        const priorHistory = openingHistory(snap);
        if (!childRequest) {
          if (priorHistory === undefined) throw new IdempotencyConflictError(inputId, "Idempotency conflict: the legacy opening history cannot be verified.");
          if (!equal(priorHistory, history)) throw error;
        }
        if (!known && !activeRuns.has(runId) && !parkedWaiters.has(runId)) throw error;
        if (childRequest?.budgetSlice) {
          if ((childRequest.budgetSlice.maxTotalTokens !== undefined && known?.budgetSpec?.maxTotalTokens !== childRequest.budgetSlice.maxTotalTokens) ||
              (childRequest.budgetSlice.maxCostMicros !== undefined && known?.budgetSpec?.maxCostMicros !== childRequest.budgetSlice.maxCostMicros)) throw error;
        }
        if (frozenTools.some(t => t.supportsIdempotentReplay || t.supportsCasPrecondition || t.isBatchWrapper)) throw error;
        const knownLimit = known?.codeModeMaxCalls ?? codeModeMaxCalls((activeRuns.get(runId)?.spec ?? parkedWaiters.get(runId)?.spec)?.toolVisibilityStrategy);
        if (knownLimit !== batchLimit) throw error;
        const old = legacyRequest();
        if (snap.openPayloadDigest !== undefined) {
          const hashes = [sha256Hex(canonicalJsonStringify(old))];
          if (batchLimit !== undefined) hashes.push(sha256Hex(canonicalJsonStringify({ ...old, codeModeMaxCalls: batchLimit })));
          if (!hashes.includes(snap.openPayloadDigest)) throw error;
          return journal.openRun({ ...request, payloadDigest: snap.openPayloadDigest });
        }
        const verifyDigest = (data: unknown) => journal.openRun({ ...request, payloadDigest: sha256Hex(canonicalJsonStringify(data)) });
        if (batchLimit !== undefined) {
          try { return await verifyDigest({ ...old, codeModeMaxCalls: batchLimit }); }
          catch (err) { if (!(err instanceof IdempotencyConflictError) && (err as { code?: string })?.code !== "idempotency_conflict") throw err; }
        }
        return verifyDigest(old);
      }
    };
    const bound = bind ? await bind(request, verifyOpen) : undefined;
    return withRunControlLock(runId, async (): Promise<RunHandle> => {
      let opened = bound && !activeRuns.has(runId) ? bound : await verifyOpen();
      const existing = activeRuns.get(runId);
      if (!opened.created && existing && ownedMemoryJournal) return activeHandle(existing);
      let stored = !opened.created || (opened.version > 0 && !opened.initialEntriesCommitted) ? await journal.snapshot(runId) : undefined;
      if (!opened.created) {
        if (!stored) throw new Error(`Opening "${runId}" disappeared.`);
        if (existing && isCurrentWriter(stored, existing.commitChannel.writerEpoch)) {
          return activeHandle(existing, stored);
        }
      }
      let published = opened.initialEntriesCommitted === true || (stored !== undefined && await isRecoverable(stored));
      if (!opened.created && stored && published && (opened.writerEpoch !== 0 || stored.closed)) {
        if (stored.terminal) durableControlPlane.finalizeParkedWaiterOnClosedRun(runId, stored.facts, stored.version, stored.terminal);
        return attachHandle(runId, inputId, stored);
      }

      // Legacy adapters reserve the identity first. Publish the entire opening with one CAS.
      for (let retry = 0; !published; retry++) {
        if (stored?.items.length) throw new Error(`Cannot complete "${runId}" over unverified opening history.`);
        const base = stored?.version ?? opened.version;
        const offset = stored ? Math.max(stored.items.reduce((n, item) => Math.max(n, item.seq), 0),
          stored.facts.reduce((n, f) => Math.max(n, f.seq), 0)) : 0;
        const entries = base === 0 ? initialEntries : initialEntries.map(e => e.kind === "fact"
          ? { ...e, event: { ...e.event, seq: e.event.seq + offset, version: base + 1 } }
          : { ...e, item: { ...e.item, seq: e.item.seq + offset } });
        try {
          const published = await journal.append(runId, base, opened.writerEpoch, entries);
          opened = { ...opened, version: published.version, created: true };
          stored = base > 0 ? await journal.snapshot(runId) : undefined;
          break;
        } catch (err) {
          stored = await journal.snapshot(runId);
          if (!stored) throw err;
          published = await isRecoverable(stored);
          if (published) {
            opened = { ...opened, version: stored.version, writerEpoch: stored.writerEpoch };
            if (stored.writerEpoch === 0) break;
            return attachHandle(runId, inputId, stored);
          }
          if (!(err instanceof VersionConflictError) || retry === 7) throw err;
          opened = { ...opened, version: stored.version, writerEpoch: stored.writerEpoch };
        }
      }

      if (opened.writerEpoch === 0) {
        try {
          const claimed = await acquireWriter(runId, 0, opened.version);
          if (claimed.version !== opened.version || claimed.closed) stored = await journal.snapshot(runId);
          if (claimed.closed && !stored?.terminal) throw new Error(`Run "${runId}" is closed but its terminal is unavailable.`);
          if (stored && (stored.writerEpoch > claimed.writerEpoch || stored.terminal)) return attachHandle(runId, inputId, stored);
          opened = { ...claimed, created: true };
        } catch (err) {
          if (!(err instanceof StaleWriterEpochError)) throw err;
          const winner = await journal.snapshot(runId);
          if (!winner || winner.writerEpoch === 0) throw err;
          return attachHandle(runId, inputId, winner);
        }
      }
      if (stored?.terminal) return attachHandle(runId, inputId, stored);

      let resolveTerminalFn!: (terminal: RunTerminal) => void;
      let rejectTerminalFn!: (err: unknown) => void;
      const terminalPromise = new Promise<RunTerminal>((resolve, reject) => {
        resolveTerminalFn = resolve;
        rejectTerminalFn = reject;
      });
      void terminalPromise.catch(() => undefined);

      const eventHub = new DualSpeedEventHub({
        maxProgressBufferSize:
          frozenSpec.limits?.maxProgressBufferSize ??
          options.defaultLimits?.maxProgressBufferSize ??
          DEFAULT_MAX_PROGRESS_BUFFER,
        maxProgressEventBytes:
          frozenSpec.limits?.maxProgressEventBytes ?? options.defaultLimits?.maxProgressEventBytes,
        maxProgressBufferBytes:
          frozenSpec.limits?.maxProgressBufferBytes ??
          options.defaultLimits?.maxProgressBufferBytes,
      });

      const runControlLock = <T>(fn: () => Promise<T>): Promise<T> => withRunControlLock(runId, fn);
      const commitChannel = new RunCommitChannel(
        runId,
        journal,
        opened.writerEpoch,
        opened.version,
        eventHub,
        runControlLock,
      );
      const items: CanonicalItem[] = [];
      const maxInputQueueSize =
        frozenSpec.limits?.maxInputQueueSize ??
        options.defaultLimits?.maxInputQueueSize ??
        DEFAULT_MAX_INPUT_QUEUE;
      const inbox = new RunInboxCoordinator(
        runId,
        maxInputQueueSize,
        commitChannel,
        receipts,
        runControlLock,
        (item) => items.push(deepCloneAndFreeze(item)),
        sharedJournal,
      );

      const ctx: ActiveRunContext = {
        runId,
        inputId,
        spec: frozenSpec,
        branchId: frozenSpec.branchId ?? "main",
        eventHub,
        abortController: new AbortController(),
        lockCoordinator: sharedLocks,
        slotLimiter: new ExecutionSlotLimiter(
          frozenSpec.limits?.maxConcurrentTools ??
            options.defaultLimits?.maxConcurrentTools ??
            DEFAULT_MAX_CONCURRENT_TOOLS,
        ),
        policyGate: defaultGate,
        autoGrantStrategyMetaTools,
        ...(autoGrantStrategyMetaTools && baseGate instanceof DefaultPolicyGate
          ? { autoGrantDefaultGate: baseGate }
          : {}),
        budgetLease: effectiveOpenBudget,
        preDetachBudgetLeaseByTransferId: new Map(),
        knownForegroundChildIds: new Set(),
        depth: frozenSpec.subRunDepth ?? 0,
        ...(frozenSpec.parentRunId ? { parentRunId: frozenSpec.parentRunId } : {}),
        projector: new SendViewProjector(),
        commitChannel,
        inbox,
        writerLiveness: writerLiveness.forRun(runId),
        discoveredTools: new Set(),
        trackedContextValues: new Map(),
        bufferedApprovals: new Map(),
        consumedApprovalIds: new Set(),
        approvalWaiters: new Map(),
        revokedTools: new Set(),
        allToolsRevoked: false,
        catalog: frozenTools,
        catalogRev: frozenSpec.catalogRev ?? "catalog-rev-1",
        currentStep: 0,
        cancelAccepted: false,
        cancelPendingCount: 0,
        cancelPendingWaiters: new Set(),
        deadlineExceeded: false,
        items,
        settlements: [],
        unconfirmedEffects: [],
        totalUsage: emptyNormalizedUsage(),
        driverExited: false,
        terminalPromise,
        resolveTerminal: resolveTerminalFn,
        rejectTerminal: rejectTerminalFn,
      };

      durableControlPlane.attachExternalRecordSync(ctx);

      if (stored) {
        const nextSeq = Math.max(stored.items.reduce((n, item) => Math.max(n, item.seq), 0),
          stored.facts.reduce((n, f) => Math.max(n, f.seq), 0));
        commitChannel.restoreCounters({ version: stored.version, writerEpoch: opened.writerEpoch, nextSeq });
        items.push(...stored.items);
        for (const fact of stored.facts) eventHub.publishFact(fact);
        durableControlPlane.reconcileExternalStateLocked(ctx, [], stored);
      } else {
        commitChannel.restoreCounters({ version: opened.version, writerEpoch: opened.writerEpoch, nextSeq: initialEntries.length });
        for (const entry of initialEntries) {
          if (entry.kind === "canonical") items.push(deepCloneAndFreeze(entry.item));
          else eventHub.publishFact(entry.event);
        }
      }
      for (const item of items) if (item.kind === "context_delta") ctx.trackedContextValues.set(item.key, item.value);

      if (frozenSpec.parentRunId) {
        const parentNow = activeRuns.get(frozenSpec.parentRunId);
        const stopReasonFromTree = runTree.isPendingSpawnStopped(frozenSpec.parentRunId, runId);
        const parentAlreadyStopping =
          stopReasonFromTree !== undefined ||
          !parentNow ||
          parentNow.commitChannel.closed ||
          parentNow.cancelAccepted ||
          parentNow.deadlineExceeded ||
          parentNow.closingTerminalParams !== undefined;
        if (parentAlreadyStopping) {
          const cancelReason =
            stopReasonFromTree ?? "Parent run stopped before foreground sub-run started";
          ctx.cancelAccepted = true;
          ctx.cancelReason = cancelReason;
          ctx.abortController.abort(new DOMException(cancelReason, "AbortError"));
          await commitJournal(ctx, [
            {
              kind: "fact",
              event: {
                channel: "fact",
                runId,
                seq: commitChannel.nextSeq(),
                version: 0,
                type: "cancel_accepted",
                commandId: `cascade-cancel:${frozenSpec.parentRunId}:${runId}`,
                reason: cancelReason,
              },
            },
          ]);
        }
      }

      activeRuns.set(runId, ctx);
      queueMicrotask(() => {
        void executeRunLoop(ctx);
      });

      return localRunHandle(ctx, true);
    });
  };

  const surface: EngineControlSurface = {
    open: (runId,spec,inputId) => openRunHandle(runId,spec,inputId),

    async run(spec: EngineRunSpec): Promise<RunTerminal> {
      const autoId = `run-${crypto.randomUUID()}`;
      if (!journal.isDurable) autoIds.add(autoId);
      try {
        const handle = await surface.open(autoId, spec, `input-${autoId}`);
        const terminal = await handle.waitForTerminal();
        if (!journal.isDurable) {
          await withRunControlLock(autoId, async () => {
            completedAutoIds.add(autoId);
          });
        }
        return terminal;
      } finally {
        autoIds.delete(autoId);
      }
    },

    async submit(
      handleOrRunId: RunHandle | string,
      commandId: string,
      command: EngineCommand,
    ): Promise<CommandReceipt> {
      const runId = resolveRunId(handleOrRunId);
      const frozenCommand = deepCloneAndFreeze(command);
      const digest = sha256Hex(canonicalJsonStringify(frozenCommand));
      return durableControlPlane.submitCommand(runId, commandId, frozenCommand, digest);
    },

    async resume(runId: string, claimOpts?: ResumeRunOptions): Promise<RunHandle> {
      return withRunControlLock(runId, async () => {
        const existing = activeRuns.get(runId);
        const requested = claimOpts?.writerEpoch;
        if (existing && requested === undefined && ownedMemoryJournal) return activeHandle(existing);
        const snap = await journal.snapshot(runId);
        if (!snap) throw new Error(`Run "${runId}" not found.`);
        if (requested !== undefined && requested <= snap.writerEpoch) {
          throw new StaleWriterEpochError(runId, requested, snap.writerEpoch);
        }
        if (snap.terminal && requested === undefined) {
          durableControlPlane.finalizeParkedWaiterOnClosedRun(runId, snap.facts, snap.version, snap.terminal);
          return attachHandle(runId, snap.openInputId ?? runId, snap);
        }
        const current = existing && isCurrentWriter(snap, existing.commitChannel.writerEpoch) ? existing : undefined;
        if (current && requested === undefined) return activeHandle(current, snap);
        if (!current) {
          if (!snap.closed && snap.items.length && snap.facts.some(f => f.type === "run_opened") &&
              openingInputIndex(snap, undefined, false) === undefined) {
            openingInputIndex(snap, await journal.read(runId, 0));
          }
          if (!(await isRecoverable(snap))) {
            throw new Error(`Run "${runId}" is awaiting its original open request and cannot yet be resumed.`);
          }
        }
        const claim = await acquireWriter(runId, snap.writerEpoch, snap.version, requested);
        const claimedEpoch = claim.writerEpoch;
        if (claim.closed) {
          const sealed = await journal.snapshot(runId);
          if (sealed?.terminal) {
            durableControlPlane.finalizeParkedWaiterOnClosedRun(runId, sealed.facts, sealed.version, sealed.terminal);
            return attachHandle(runId, sealed.openInputId ?? runId, sealed);
          }
        }
        if (current && !claim.closed) {
          current.commitChannel.advanceWriterEpoch(claimedEpoch);
          await durableControlPlane.syncActiveRunWithExternalJournalAlreadyLocked(current);
          return activeHandle(current);
        }

        const { state: reconstructed, lineage } = await readClaimedRecovery(runId, claimedEpoch);
        if (reconstructed.closed && reconstructed.terminal) {
          recoveryOrchestrator.releaseRun(runId);
          const t = reconstructed.terminal;
          durableControlPlane.finalizeParkedWaiterOnClosedRun(runId, reconstructed.facts, undefined, t);
          return sealedHandle(runId, reconstructed.openInputId, t);
        }

        const claimedVersion = reconstructed.version;
        const waiter = parkedWaiters.get(runId);
        const rawTools =
          claimOpts?.tools ??
          waiter?.spec.tools ??
          options.defaultTools ??
          [];
        for (const t of rawTools) {
          assertSupportedToolSchema(t.schema);
        }
        const frozenTools = rawTools.map(freezeToolSpecData);

        const target: ModelTargetDescriptor =
          waiter?.spec.target ??
          (reconstructed.persistedSpec
            ? deserializeModelTarget(reconstructed.persistedSpec.target)
            : {
                provider: "recovered",
                endpoint: "recovered",
                authDomain: "recovered",
                protocol: "recovered",
                model: "recovered",
              });

        let baseSpec: EngineRunSpec = waiter?.spec ?? {
          target,
          ...(reconstructed.persistedSpec?.systemPrompt !== undefined
            ? { systemPrompt: reconstructed.persistedSpec.systemPrompt }
            : {}),
          input: [],
          tools: frozenTools,
          ...(reconstructed.persistedSpec?.catalogRev !== undefined
            ? { catalogRev: reconstructed.persistedSpec.catalogRev }
            : {}),
          ...(reconstructed.persistedSpec?.maxOutputTokens !== undefined
            ? { maxOutputTokens: reconstructed.persistedSpec.maxOutputTokens }
            : {}),
          ...(reconstructed.persistedSpec?.temperature !== undefined
            ? { temperature: reconstructed.persistedSpec.temperature }
            : {}),
          ...(reconstructed.persistedSpec?.stopSequences !== undefined
            ? { stopSequences: reconstructed.persistedSpec.stopSequences }
            : {}),
          ...(reconstructed.persistedSpec?.pricing !== undefined
            ? { pricing: reconstructed.persistedSpec.pricing }
            : {}),
          ...(reconstructed.persistedSpec?.pricingKnown !== undefined
            ? { pricingKnown: reconstructed.persistedSpec.pricingKnown }
            : {}),
          ...(reconstructed.persistedSpec?.lossyModalityPolicy !== undefined
            ? { lossyModalityPolicy: reconstructed.persistedSpec.lossyModalityPolicy }
            : {}),
          ...(reconstructed.persistedSpec?.exposeRawReasoningProgress !== undefined
            ? { exposeRawReasoningProgress: reconstructed.persistedSpec.exposeRawReasoningProgress }
            : {}),
          ...(reconstructed.persistedSpec?.limits !== undefined
            ? { limits: reconstructed.persistedSpec.limits }
            : {}),
          ...(claimOpts?.limits
            ? { limits: { ...reconstructed.persistedSpec?.limits, ...claimOpts.limits } }
            : {}),
          ...(reconstructed.persistedSpec?.branchId !== undefined
            ? { branchId: reconstructed.persistedSpec.branchId }
            : {}),
          ...(reconstructed.persistedSpec?.metadata !== undefined
            ? { metadata: reconstructed.persistedSpec.metadata }
            : {}),
          ...(reconstructed.persistedSpec?.initialContext ? { initialContext: reconstructed.persistedSpec.initialContext } : {}),
          ...(reconstructed.persistedSpec?.unattendedPolicy !== undefined
            ? { unattendedPolicy: reconstructed.persistedSpec.unattendedPolicy }
            : {}),
          ...(reconstructed.persistedSpec?.parentRunId !== undefined
            ? { parentRunId: reconstructed.persistedSpec.parentRunId }
            : {}),
          ...(reconstructed.persistedSpec?.subRunDepth !== undefined
            ? { subRunDepth: reconstructed.persistedSpec.subRunDepth }
            : {}),
          ...(claimOpts?.toolVisibilityStrategy
            ? { toolVisibilityStrategy: claimOpts.toolVisibilityStrategy }
            : {}),
          ...(claimOpts?.contextTransform ? { contextTransform: claimOpts.contextTransform } : {}),
        };

        const knownForegroundChildIds = new Set<string>();
        let promotedFact:
          | Extract<FactEvent, { readonly type: "subrun_promoted_to_background" }>
          | undefined;
        const detachedOutFacts: Extract<
          FactEvent,
          { readonly type: "subrun_detached_from_parent" }
        >[] = [];
        for (const f of reconstructed.facts) {
          if (f.type === "subrun_detached_from_parent") {
            detachedOutFacts.push(f);
          } else if (f.type === "subrun_promoted_to_background") {
            promotedFact = f;
          }
        }
        for (const [id, relation] of childMembership(reconstructed.facts)) {
          if (relation === "foreground") knownForegroundChildIds.add(id);
        }

        const restoredRevokedTools = new Set<string>([
          ...(waiter?.revokedTools ?? []),
          ...reconstructed.revokedTools,
        ]);
        let restoredAllToolsRevoked =
          Boolean(waiter?.allToolsRevoked) || reconstructed.allToolsRevoked;
        const restoredCancelAccepted = reconstructed.cancelAccepted;

        for (const parent of lineage.ancestors) {
          for (const name of parent.revokedTools ?? []) restoredRevokedTools.add(name);
          if (parent.allToolsRevoked) restoredAllToolsRevoked = true;
        }

        const suppliedGate =
          claimOpts?.governance?.policyGate ??
          waiter?.policyGate ??
          options.defaultGovernance?.policyGate;
        const autoGrantStrategyMetaTools =
          suppliedGate === undefined &&
          reconstructed.persistedSpec?.autoGrantStrategyMetaTools === true &&
          reconstructed.persistedSpec?.policyAuthorityRequired !== true;
        let rawBaseGate: PolicyGate;
        if (suppliedGate) {
          rawBaseGate = suppliedGate;
        } else if (reconstructed.persistedSpec?.policyAuthorityRequired === true) {
          rawBaseGate = new DefaultPolicyGate({ allowedTools: [] });
        } else if (reconstructed.persistedSpec?.allowedTools !== undefined) {
          rawBaseGate = new DefaultPolicyGate({
            allowedTools: reconstructed.persistedSpec.allowedTools,
          });
        } else {
          rawBaseGate = new DefaultPolicyGate({
            allowedTools: frozenTools.map((t) => t.name),
          });
        }

        let narrowedGate: PolicyGate = rawBaseGate;
        if (!waiter && (suppliedGate !== undefined || promotedFact?.allowedTools !== undefined)) {
          const persistedCeiling = reconstructed.persistedSpec?.allowedTools;
          const promotedCeiling = promotedFact?.allowedTools;
          const ceilingTools =
            persistedCeiling && promotedCeiling
              ? persistedCeiling.filter((t) => promotedCeiling.includes(t))
              : (promotedCeiling ?? persistedCeiling);
          if (ceilingTools !== undefined) {
            narrowedGate = new IntersectedSubRunPolicyGate({
              parentPolicyGate: rawBaseGate,
              childAllowedTools: ceilingTools,
            });
          }
        }
        const effectiveGate =
          !waiter && baseSpec.unattendedPolicy
            ? wrapPolicyGateWithUnattendedPolicy(narrowedGate, baseSpec.unattendedPolicy)
            : narrowedGate;
        const maxCalls = reconstructed.persistedSpec?.codeModeMaxCalls;
        if (!baseSpec.toolVisibilityStrategy && maxCalls !== undefined) {
          const { createCodeModeOrchestrationStrategy } = await import("./strategies.js");
          baseSpec = {...baseSpec,toolVisibilityStrategy:createCodeModeOrchestrationStrategy({
            policyGate: effectiveGate, maxNestedCallsPerBatch: maxCalls,
          })};
        }
        for (const rt of restoredRevokedTools) {
          effectiveGate.revokeTool?.(rt);
        }
        if (restoredAllToolsRevoked) {
          effectiveGate.revokeTool?.();
        }

        const enclosingPromotedFact = lineage.ancestors.at(-1)?.facts.findLast(f => f.type === "subrun_promoted_to_background");

        const persistedBudgetSpec = reconstructed.persistedSpec?.budgetSpec;
        let budgetAuthorityMissing = false;
        let effectiveBudget: BudgetLease;
        let hydratedDetachedTransferId: string | undefined =
          promotedFact?.transferId ?? enclosingPromotedFact?.transferId;

        const canReuseWaiterBudget =
          waiter !== undefined && waiter.writerEpoch === snap.writerEpoch &&
          (hydratedDetachedTransferId === undefined ||
            waiter.appliedDetachedTransferId === hydratedDetachedTransferId);
        const defaultBudgetCandidate =
          promotedFact === undefined && enclosingPromotedFact === undefined
            ? options.defaultGovernance?.budgetLease
            : undefined;
        const resolvedDefaultBudget = ((): {
          readonly exact?: BudgetLease;
          readonly sharedRoot?: InMemoryBudgetLease;
        } => {
          if (!defaultBudgetCandidate) return {};
          if (!persistedBudgetSpec) {
            return baseSpec.parentRunId === undefined ? { exact: defaultBudgetCandidate } : {};
          }
          const candInner = unwrapInMemoryBudgetLease(defaultBudgetCandidate);
          if (persistedBudgetSpec.externalAuthorityRequired === true) {
            return candInner === undefined ? { exact: defaultBudgetCandidate } : {};
          }
          if (persistedBudgetSpec.rootLeaseId !== undefined) {
            if (!candInner) return {};
            const targetScopeIds: readonly string[] =
              persistedBudgetSpec.lineageScopes && persistedBudgetSpec.lineageScopes.length > 0
                ? persistedBudgetSpec.lineageScopes.map((s) => s.scopeId)
                : baseSpec.parentRunId === undefined
                  ? [persistedBudgetSpec.rootLeaseId]
                  : [persistedBudgetSpec.rootLeaseId, `run:${runId}`];
            const match = candInner.findMatchingAncestorForScopes(targetScopeIds);
            if (!match) return {};
            if (match.isExactScope) {
              return { exact: match.node };
            }
            const nodeScopes = match.node.getLineageScopes();
            if (
              nodeScopes.length === 1 &&
              nodeScopes[0]?.scopeId === persistedBudgetSpec.rootLeaseId
            ) {
              return { sharedRoot: match.node };
            }
            return {};
          }
          return baseSpec.parentRunId === undefined ? { exact: defaultBudgetCandidate } : {};
        })();

        const suppliedBudget =
          claimOpts?.governance?.budgetLease ??
          (canReuseWaiterBudget ? waiter?.budgetLease : undefined) ??
          resolvedDefaultBudget.exact;

        if (suppliedBudget) {
          effectiveBudget = suppliedBudget;
          const innerSupplied = unwrapInMemoryBudgetLease(effectiveBudget);
          if (innerSupplied) {
            const preDetachSet = attemptsBeforeLocalPromotion(promotedFact?.version,
              promotedFact?.preDetachAttemptIds ?? enclosingPromotedFact?.preDetachAttemptIds, reconstructed.budgetIntents);
            const postDetachOutFacts =
              promotedFact !== undefined
                ? detachedOutFacts.filter((dt) => dt.version >= promotedFact.version)
                : detachedOutFacts;
            const restoreIntents =
              promotedFact !== undefined || enclosingPromotedFact !== undefined
                ? reconstructed.budgetIntents.filter((b) => !preDetachSet.has(b.attemptId))
                : reconstructed.budgetIntents;
            for (const dt of postDetachOutFacts) {
              innerSupplied.applyPersistedTransferOut(
                dt.transferredTokens,
                dt.transferredCostMicros,
                dt.transferId,
              );
            }
            innerSupplied.restorePersistedAttempts(restoreIntents);
          }
          effectiveBudget = wrapWithSharedJournalRootBudget(
            effectiveBudget,
            journal,
            budgetCoordinator,
          );
        } else if (
          persistedBudgetSpec?.externalAuthorityRequired === true &&
          promotedFact === undefined &&
          enclosingPromotedFact === undefined
        ) {
          budgetAuthorityMissing = true;
          effectiveBudget = new InMemoryBudgetLease({
            hardBudget: true,
            maxTotalTokens: 0,
            maxCostMicros: 0,
          });
        } else {
          const hydrated = await budgetCoordinator.hydrateRunBudgetLease({
            runId,
            snap: lineage.snap,
            ...(resolvedDefaultBudget.sharedRoot
              ? { defaultSharedRoot: resolvedDefaultBudget.sharedRoot }
              : {}),
          }, lineage);
          effectiveBudget = hydrated.budgetLease;
          if (hydrated.enclosingTransferId !== undefined) {
            hydratedDetachedTransferId = hydrated.enclosingTransferId;
          }
        }

        let resolveTerminalFn!: (terminal: RunTerminal) => void;
        let rejectTerminalFn!: (err: unknown) => void;
        const terminalPromise =
          waiter?.terminalPromise ??
          new Promise<RunTerminal>((resolve, reject) => {
            resolveTerminalFn = resolve;
            rejectTerminalFn = reject;
          });
        if (waiter) {
          resolveTerminalFn = waiter.resolveTerminal;
          rejectTerminalFn = waiter.rejectTerminal;
        } else {
          void terminalPromise.catch(() => undefined);
        }

        const eventHub =
          waiter?.eventHub ??
          new DualSpeedEventHub({
            maxProgressBufferSize:
              baseSpec.limits?.maxProgressBufferSize ??
              options.defaultLimits?.maxProgressBufferSize ??
              DEFAULT_MAX_PROGRESS_BUFFER,
          });
        if (waiter) {
          eventHub.catchUpAuthoritativeFacts(reconstructed.facts, claimedVersion);
        } else {
          for (const f of reconstructed.facts) {
            eventHub.publishFact(f);
          }
        }

        const runControlLock = <T>(fn: () => Promise<T>): Promise<T> =>
          withRunControlLock(runId, fn);
        const commitChannel = new RunCommitChannel(
          runId,
          journal,
          claimedEpoch,
          claimedVersion,
          eventHub,
          runControlLock,
        );
        commitChannel.restoreCounters({
          version: claimedVersion,
          writerEpoch: claimedEpoch,
          nextSeq: reconstructed.nextSeq,
        });

        const items: CanonicalItem[] = [...reconstructed.items];
        const maxInputQueueSize =
          baseSpec.limits?.maxInputQueueSize ??
          options.defaultLimits?.maxInputQueueSize ??
          DEFAULT_MAX_INPUT_QUEUE;
        const inbox = new RunInboxCoordinator(
          runId,
          maxInputQueueSize,
          commitChannel,
          receipts,
          runControlLock,
          (item) => items.push(deepCloneAndFreeze(item)),
          sharedJournal,
        );

        const abortController = new AbortController();
        if (restoredCancelAccepted) {
          abortController.abort(new DOMException("Run cancelled before resume", "AbortError"));
        }

        const restoredDiscoveredTools = new Set<string>();
        for (const s of reconstructed.settlements) {
          ingestDiscoveredToolsFromSettlement(s, restoredDiscoveredTools);
        }

        const ctx: ActiveRunContext = {
          runId,
          inputId: reconstructed.openInputId,
          spec: baseSpec,
          branchId: baseSpec.branchId ?? "main",
          eventHub,
          abortController,
          lockCoordinator: sharedLocks,
          slotLimiter: new ExecutionSlotLimiter(
            baseSpec.limits?.maxConcurrentTools ??
              options.defaultLimits?.maxConcurrentTools ??
              DEFAULT_MAX_CONCURRENT_TOOLS,
          ),
          policyGate: effectiveGate,
          autoGrantStrategyMetaTools,
          ...(autoGrantStrategyMetaTools &&
          rawBaseGate instanceof DefaultPolicyGate &&
          promotedFact?.allowedTools === undefined
            ? { autoGrantDefaultGate: rawBaseGate }
            : {}),
          budgetLease: effectiveBudget,
          preDetachBudgetLeaseByTransferId: new Map(),
          ...(budgetAuthorityMissing ? { budgetAuthorityMissing: true } : {}),
          ...(hydratedDetachedTransferId ?? waiter?.appliedDetachedTransferId
            ? {
                appliedDetachedTransferId:
                  hydratedDetachedTransferId ?? waiter?.appliedDetachedTransferId,
              }
            : {}),
          knownForegroundChildIds,
          depth: waiter?.depth ?? baseSpec.subRunDepth ?? 0,
          ...(baseSpec.parentRunId ? { parentRunId: baseSpec.parentRunId } : {}),
          projector: new SendViewProjector(),
          commitChannel,
          inbox,
          writerLiveness: writerLiveness.forRun(runId),
          discoveredTools: restoredDiscoveredTools,
          trackedContextValues: new Map(items.flatMap(item => item.kind === "context_delta" ? [[item.key, item.value] as const] : [])),
          bufferedApprovals: new Map(),
          consumedApprovalIds: new Set(),
          approvalWaiters: new Map(),
          revokedTools: restoredRevokedTools,
          allToolsRevoked: restoredAllToolsRevoked,
          catalog: frozenTools,
          catalogRev: baseSpec.catalogRev ?? "catalog-rev-1",
          currentStep: reconstructed.currentStep,
          cancelAccepted: restoredCancelAccepted,
          cancelPendingCount: 0,
          cancelPendingWaiters: new Set(),
          deadlineExceeded: false,
          items,
          settlements: [...reconstructed.settlements],
          unconfirmedEffects: [...reconstructed.unconfirmedEffects],
          totalUsage: reconstructed.totalUsage,
          driverExited: false,
          terminalPromise,
          resolveTerminal: resolveTerminalFn,
          rejectTerminal: rejectTerminalFn,
        };

        if (reconstructed.unconsumedAcceptedInputs.length > 0) {
          inbox.rehydrateQueuedInputs(reconstructed.unconsumedAcceptedInputs);
        }

        durableControlPlane.attachExternalRecordSync(ctx);

        activeRuns.set(runId, ctx);
        queueMicrotask(() => {
          void executeRunLoop(ctx, reconstructed);
        });

        return localRunHandle(ctx, false);
      });
    },

    async scanRunnable(nowMs = Date.now(), cursor = 0) {
      const merged = new Set<string>();
      if (!journal.scanRunnable) {
        for (const ctx of activeRuns.values()) {
          if (ctx.commitChannel.closed || ctx.closingTerminalParams !== undefined) continue;
          if (options.journal) {
            const snap = await journal.snapshot(ctx.runId);
            if (!snap || snap.closed || (snap.parked && !isCurrentWriter(snap, ctx.commitChannel.writerEpoch))) continue;
          }
          merged.add(ctx.runId);
        }
      } else {
        let pageCursor: number | undefined = 0;
        const visited = new Set<number>();
        do {
          if (visited.has(pageCursor)) throw new Error("Journal returned a repeated runnable cursor.");
          visited.add(pageCursor);
          const page = await journal.scanRunnable(nowMs, pageCursor);
          for (const id of page.runIds) merged.add(id);
          pageCursor = page.nextCursor;
        } while (pageCursor !== undefined);
      }
      const sorted = [...merged].sort((a, b) => a.localeCompare(b, "en-US"));
      const start = Math.max(0, Math.floor(cursor));
      return {
        runIds: sorted.slice(start),
      };
    },

    observe(handleOrRunId: RunHandle | string, cursor = 0): AsyncIterable<ObservedEventEnvelope> {
      const runId = resolveRunId(handleOrRunId);
      const reader = activeRuns.get(runId) ?? parkedWaiters.get(runId);
      if (reader) {
        const hub = reader.eventHub;
        const local = hub.observe(cursor);
        if (ownedMemoryJournal) return local;
        return {
          [Symbol.asyncIterator]() {
            const iter = local[Symbol.asyncIterator]();
            let primed: Promise<void> | undefined;
            let release: (() => void) | undefined;
            return {
              async next() {
                try {
                  if (!primed) {
                    release = durableControlPlane.followCommittedResult(runId, reader);
                    primed = journal.snapshot(runId).then(snap => {
                      if (snap) hub.catchUpAuthoritativeFacts(snap.facts, snap.version);
                    });
                  }
                  await primed;
                  const item = await iter.next();
                  if (item.done) release?.();
                  return item;
                } catch (error) {
                  release?.();
                  await iter.return?.();
                  throw error;
                }
              },
              return() {
                primed ??= Promise.resolve();
                release?.();
                return iter.return!();
              },
            };
          },
        };
      }
      return {
        [Symbol.asyncIterator]() {
          const stop = new AbortController();
          const events = (async function* () {
            let offset = Math.max(0, Math.floor(cursor));
            for await (const snap of journalSnapshots(runId, stop.signal)) {
              while (offset < snap.facts.length) {
                const event = snap.facts[offset++]!;
                yield { cursor: offset, event };
              }
            }
          })();
          return {
            next: () => events.next(),
            return: () => {
              stop.abort();
              return events.return(undefined);
            },
          };
        },
      };
    },

    updateToolCatalog(
      runId: string,
      tools: readonly EngineToolSpec[],
      catalogRev: string,
    ): void {
      for (const tool of tools) {
        assertSupportedToolSchema(tool.schema);
      }
      const frozenTools = tools.map(freezeToolSpecData);
      const ctx = activeRuns.get(runId);
      if (!ctx || ctx.commitChannel.closed || ctx.closingTerminalParams !== undefined) return;
      ctx.catalog = frozenTools;
      ctx.catalogRev = catalogRev;
    },

    async spawnSubRun(parentRunId: string, subSpec: SubRunSpec, inputId: string): Promise<RunHandle> {
      if (subSpec.runId === parentRunId) throw new Error("A run cannot spawn itself.");
      if (!journal.commitMultiRun)
        throw new Error("Sub-run creation requires an atomic multi-run journal.");
      const prepared = await withRunControlLock(parentRunId, async () => {
        const pending = runTree.pendingSpawn(parentRunId, subSpec.runId);
        if (pending) return { pending };
        const parent = activeRuns.get(parentRunId);
        if (
          !parent ||
          parent.commitChannel.closed ||
          parent.cancelAccepted ||
          parent.deadlineExceeded ||
          parent.closingTerminalParams !== undefined
        ) {
          throw new Error(
            `Cannot spawn sub-run "${subSpec.runId}": parent run "${parentRunId}" is not active.`,
          );
        }
        const parentAccessor = {
          runId: parent.runId,
          depth: parent.depth,
          spec: parent.spec,
          limits: { ...options.defaultLimits, ...parent.spec.limits },
          policyGate: parent.policyGate,
          budgetLease: parent.budgetLease,
          isToolRevoked: (toolName: string) =>
            parent.allToolsRevoked || parent.revokedTools.has(toolName),
          getCommittedItemsSnapshot: () => parent.items,
          getVersionAndEpoch: () => ({
            version: parent.commitChannel.version,
            writerEpoch: parent.commitChannel.writerEpoch,
            closed: parent.commitChannel.closed,
            cancelAccepted: parent.cancelAccepted,
          }),
          nextSeq: () => parent.commitChannel.nextSeq(),
          syncCommittedVersion: (newVersion: number, fact: FactEvent) =>
            parent.commitChannel.syncExternalCommit(newVersion, [fact]),
          reconcileExternalSnapshot: (snap: JournalRunSnapshot) =>
            durableControlPlane.syncActiveRunWithExternalJournalAlreadyLocked(parent, snap),
        };
  
        if (journal.isDurable || !isDirectMemoryJournal(journal)) {
          const parentSnap = await journal.snapshot(parentRunId);
          if (
            !parentSnap ||
            parentSnap.closed ||
            parentSnap.cancelAccepted ||
            parentSnap.writerEpoch !== parent.commitChannel.writerEpoch
          ) {
            throw new Error("The parent cannot reserve a foreground child.");
          }
          await durableControlPlane.syncActiveRunWithExternalJournalAlreadyLocked(parent, parentSnap);
          for (const [id, relation] of childMembership(parentSnap.facts)) {
            if (relation === "foreground") parent.knownForegroundChildIds.add(id);
            else parent.knownForegroundChildIds.delete(id);
          }
        }
        let unverifiedChild: string | undefined;
        // Cold membership comes from committed spawn/detach facts. Recheck cold children
        // before charging a slot; a different engine can have sealed or detached them.
        for (const id of parent.knownForegroundChildIds) {
          if (runTree.getSubRunLink(id)) continue;
          const child = await journal.snapshot(id);
          const owner = recordedParent(child);
          if (!child || !owner) unverifiedChild ??= id;
          if (
            (owner !== undefined && owner !== parentRunId) ||
            child?.closed ||
            child?.facts.some((f) => f.type === "subrun_promoted_to_background")
          ) {
            parent.knownForegroundChildIds.delete(id);
          }
        }
        let reservation: ReturnType<RunTreeCoordinator["reserveSpawnSlot"]>;
        try {
          reservation = runTree.reserveSpawnSlot(
            parentAccessor,
            subSpec.runId,
            options.defaultLimits,
            parent.knownForegroundChildIds,
          );
        } catch (error) {
          if (
            unverifiedChild &&
            error instanceof SubRunLimitExceededError &&
            error.limitKind === "max_active_subruns"
          ) {
            throw new Error(
              `Cannot verify the earlier spawn of "${unverifiedChild}" while reserving the last child slot.`,
              { cause: error },
            );
          }
          throw error;
        }
        try {
          const priorChild = subSpec.contextMode === "fork_prefix" && subSpec.allowForkPrefix
            ? await journal.snapshot(subSpec.runId) : undefined;
          const originalPrefix = priorChild && priorChild.openInputId === inputId &&
            recordedParent(priorChild) === parentRunId
            ? openingHistory(priorChild) ?? (priorChild.closed ? [] : undefined) : undefined;
          if (priorChild?.openingPending && originalPrefix === undefined && priorChild.openInputId === inputId)
            throw new Error("The original child opening does not contain a verifiable fork prefix.");
          const built = runTree.buildChildRunSpec({
            parent: parentAccessor,
            subSpec,
            nextDepth: reservation.nextDepth,
            originalPrefix,
          });
          for (const t of built.childRunSpec.tools ?? []) {
            assertSupportedToolSchema(t.schema);
          }
          return { parent, parentAccessor, reservation, ...built };
        } catch (err) {
          reservation.releaseReservation();
          throw err;
        }
      });
  
      if (prepared.pending) {
        await prepared.pending;
        return surface.spawnSubRun!(parentRunId, subSpec, inputId);
      }
      const {
        parent,
        parentAccessor,
        reservation,
        childRunSpec,
        intersectedGate,
        childLease,
        contextMode,
      } = prepared;
      try {
        let alreadyDetached = false;
        const handle = await openRunHandle(
          subSpec.runId,
          childRunSpec,
          inputId,
          async (request, verify) => {
            return withOrderedRunLocks([parentRunId, subSpec.runId], async () => {
              const binding = await runTree.commitForegroundCreation(
                parentAccessor,
                { ...request, runId: subSpec.runId },
                { depth: reservation.nextDepth, contextMode },
                () =>
                  Boolean(
                    reservation.isParentStopping() ||
                      parent.cancelAccepted ||
                      parent.deadlineExceeded ||
                      parent.closingTerminalParams,
                  ),
                verify,
              );
              alreadyDetached = binding.detached;
              if (!binding.detached) parent.knownForegroundChildIds.add(subSpec.runId);
              reservation.markCommitted();
              return binding.created
                ? { created: true, version: request.initialEntries?.length ?? 0, writerEpoch: request.writerEpoch, initialEntriesCommitted: true }
                : undefined;
            });
          },
          { contextMode, ...(subSpec.allowedTools ? { allowedTools: [...new Set(subSpec.allowedTools)].sort() } : {}),
            ...(subSpec.budgetSlice ? { budgetSlice: subSpec.budgetSlice } : {}) },
        );
        const activeLink = runTree.getSubRunLink(subSpec.runId);
        if (alreadyDetached || activeLink?.parentRunId === parentRunId) return handle;
        const foregroundIds = parent.knownForegroundChildIds;
        runTree.registerForegroundChild(
          {
            parentRunId: parent.runId,
            childRunId: subSpec.runId,
            depth: reservation.nextDepth,
            intersectedGate,
            childLease,
            ...(subSpec.budgetSlice ? { ownBudgetSlice: subSpec.budgetSlice } : {}),
            handle,
            detached: false,
          },
          () => foregroundIds.delete(subSpec.runId),
        );
        const stopReason =
          reservation.isParentStopping() ??
          (parent.commitChannel.closed ||
          parent.cancelAccepted ||
          parent.deadlineExceeded ||
          parent.closingTerminalParams !== undefined
            ? "Parent run stopped while foreground sub-run was opening"
            : undefined);
        if (stopReason !== undefined) {
          await surface
            .submit(subSpec.runId, `cascade-cancel:${parent.runId}:${subSpec.runId}`, {
              type: "cancel",
              reason: stopReason,
            })
            .catch(() => undefined);
        }
        return handle;
      } finally {
        reservation.releaseReservation();
      }
    },

    async detachSubRun(req: DetachSubRunRequest): Promise<DetachSubRunReceipt> {
      const unverifiedDefaultBudgetLease = options.defaultGovernance?.budgetLease;
      return runTree.detachSubRun({
        req,
        withOrderedRunLocks,
        getBudgetLeaseAt(id, epoch) {
          const active = activeRuns.get(id);
          if (active && !active.commitChannel.closed && active.commitChannel.writerEpoch === epoch) return active.budgetLease;
          const parked = parkedWaiters.get(id);
          return parked?.writerEpoch === epoch ? parked.budgetLease : undefined;
        },
        ...(unverifiedDefaultBudgetLease ? { unverifiedDefaultBudgetLease } : {}),
        getParent: () => {
          const p = activeRuns.get(req.parentRunId);
          if (!p) return undefined;
          return {
            runId: p.runId,
            depth: p.depth,
            spec: p.spec,
            limits: p.spec.limits,
            policyGate: p.policyGate,
            budgetLease: p.budgetLease,
            isToolRevoked: (toolName: string) => p.allToolsRevoked || p.revokedTools.has(toolName),
            getCommittedItemsSnapshot: () => p.items,
            getVersionAndEpoch: () => ({
              version: p.commitChannel.version,
              writerEpoch: p.commitChannel.writerEpoch,
              closed: p.commitChannel.closed,
              cancelAccepted: p.cancelAccepted,
            }),
            nextSeq: () => p.commitChannel.nextSeq(),
            syncCommittedVersion: (newVersion: number, fact: FactEvent) =>
              p.commitChannel.syncExternalCommit(newVersion, [fact]),
            reconcileExternalSnapshot: (snap: JournalRunSnapshot) =>
              durableControlPlane.syncActiveRunWithExternalJournalAlreadyLocked(p, snap),
          };
        },
        getChild: () => {
          const c = activeRuns.get(req.childRunId);
          if (!c) {
            return undefined;
          }
          return {
            runId: c.runId,
            getVersionAndEpoch: () => ({
              version: c.commitChannel.version,
              writerEpoch: c.commitChannel.writerEpoch,
              closed: c.commitChannel.closed,
            }),
            nextSeq: () => c.commitChannel.nextSeq(),
            syncCommittedVersion: (newVersion: number, fact: FactEvent) =>
              c.commitChannel.syncExternalCommit(newVersion, [fact]),
            reconcileExternalSnapshot: (snap: JournalRunSnapshot) =>
              durableControlPlane.syncActiveRunWithExternalJournalAlreadyLocked(c, snap),
            applyDetachedBudgetLease: (lease, backgroundDeadlineMs, transferId) => {
              if (transferId !== undefined && c.appliedDetachedTransferId === transferId) {
                rehomeForegroundDescendants(c.runId, lease, transferId);
                return;
              }
              if (transferId !== undefined) {
                if (!c.preDetachBudgetLeaseByTransferId.has(transferId)) {
                  c.preDetachBudgetLeaseByTransferId.set(transferId, c.budgetLease);
                }
                c.appliedDetachedTransferId = transferId;
              }
              c.budgetLease =
                lease instanceof InMemoryBudgetLease
                  ? wrapWithSharedJournalRootBudget(lease, journal, budgetCoordinator)
                  : lease;
              rehomeForegroundDescendants(c.runId, lease, transferId);
              if (backgroundDeadlineMs !== undefined && Number.isFinite(backgroundDeadlineMs)) {
                const nextDeadlineAtMs = Date.now() + Math.max(0, backgroundDeadlineMs);
                c.overrideDeadlineAtMs = nextDeadlineAtMs;
                c.rearmDeadlineTimer?.(nextDeadlineAtMs);
              }
            },
          };
        },
        onParkedChildDetached: (lease, fact, childSnap) => {
          const transferId =
            fact.type === "subrun_promoted_to_background" ? fact.transferId : undefined;
          const w = parkedWaiters.get(req.childRunId);
          if (w) {
            if (w.writerEpoch === childSnap?.writerEpoch && (transferId === undefined || w.appliedDetachedTransferId !== transferId)) {
              if (transferId !== undefined) w.appliedDetachedTransferId = transferId;
              w.budgetLease =
                lease instanceof InMemoryBudgetLease
                  ? wrapWithSharedJournalRootBudget(lease, journal, budgetCoordinator)
                  : lease;
            }
            if (childSnap) w.eventHub.catchUpAuthoritativeFacts(childSnap.facts, fact.version - 1);
            w.eventHub.publishFact(fact);
          }
          rehomeForegroundDescendants(req.childRunId, lease, transferId);
        },
      });
    },

    getActiveDriverCount(): number {
      return activeDrivers.size;
    },
  };

  return surface;
}

/** Ergonomic single-call helper wrapping `createAgentEngine` + `run(spec)` with zero boilerplate. */
export async function runAgent(
  modelPort: ModelPort,
  spec: EngineRunSpec,
  options?: Omit<CreateAgentEngineOptions, "modelPort">,
): Promise<RunTerminal> {
  const engine = createAgentEngine({ ...options, modelPort });
  return engine.run(spec);
}

function sha256Hex(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}
