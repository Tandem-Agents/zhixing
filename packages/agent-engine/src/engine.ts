import { effectiveLimits, narrowLimits, RUN_LIMITS, scheduleDeadline } from "./run-limits.js";
import { releaseForeground } from "./foreground.js";
import { recordedVisibility, restoreVisibility, textActionBinding } from "./strategy-binding.js";
import {
  acceptedGovernance, openingGovernance, policyDeclaration, bindPolicy, catalogVersions, deserializeModelTarget, freezeRunSpecData, freezeToolSpecData,
  ForegroundPolicy, claimPolicy, idleWarningRatio, enforceRecordedRules, matchBudgetAuthority, requireRunHeader, runSpecSettings, serializeRunSpecHeader, verifiedPricing,
} from "./run-spec.js";
import { recordedParent, isCurrentWriter, childMembership, hasOpeningData, openingInputIndex, JournalOperationFailure } from "./journal-state-reducer.js";
import crypto from "node:crypto";
import { setTimeout as waitMs } from "node:timers/promises";
import type { SharedBudgetLineageCoordinator } from "./budget-lineage.js";
import {
  ExternalStateInvalidatedTerminalError,
  RunCommitChannel,
} from "./commit-channel.js";
import {
  StaleWriterEpochError,
  VersionConflictError,
  IdempotencyConflictError,
  ExecutionStartRefusedError,
  emptyNormalizedUsage,
  assistantTurnText,
  resolveTerminalStatus,
  type ApprovalTicketSpec,
  type ArtifactSpillPort,
  type BudgetLease, type PolicyGate,
  type CanonicalItem,
  type CommandReceipt,
  type DetachSubRunReceipt,
  type DetachSubRunRequest,
  type EngineCommand,
  type EngineControlSurface,
  type EngineRunSpec,
  type EngineToolSpec,
  type FactEvent,
  type ForegroundPort,
  type ForegroundScope,
  type GovernancePort,
  type InputPart,
  type JournalPort,
  type JournalRecord,
  type JournalRunSnapshot,
  type ModelPort,
  type ObservedEventEnvelope,
  type ResumeRunOptions,
  type RunHandle,
  type RunTerminal,
  type SubRunSpec,
  type UnconsumedInputRecord,
} from "./contracts.js";
import {
  type ActiveRunContext,
  DurableControlPlane, syncCommittedDeadline,
  type ParkedRunWaiter,
  type SealTerminalParams,
} from "./durable-control-plane.js";
import { DualSpeedEventHub, serializeObservation, MemoryJournal, deepCloneAndFreeze, isDirectMemoryJournal } from "./memory-journal.js";
import { openingItems, SendViewProjector } from "./projector.js";
import type { DurableRecoveryOrchestrator } from "./recovery-orchestrator.js";
import { journalAuthority, journalResources, lockCoordinatorId, RunExecutionSlots, ResourceLockCoordinator } from "./resource-lock.js";
import {
  bindOpeningBudget,
  DefaultPolicyGate,
  ExternalBudgetLease,
  freezeBudgetSlice,
  InMemoryBudgetLease,
  wrapWithSharedJournalRootBudget,
} from "./retry-and-budget.js";
import { CommandReceiptStore, RunInboxCoordinator } from "./run-inbox.js";
import type { RunTreeCoordinator } from "./run-tree.js";
import type { ApprovalWaitOutcome } from "./contracts.js";
import {
  assertSupportedToolSchema,
  canonicalJsonStringify,
  normalizeJsonSchemaDeterministically,
} from "./schema-validator.js";
import { createRunStepDriver, ingestDiscoveredToolsFromSettlement } from "./step-driver.js";
import { WriterLivenessTracker } from "./writer-liveness.js";

const DEFAULT_MAX_RETAINED_CLOSED_RUNS = 256;

function driverControl(journal: JournalPort, channel: RunCommitChannel): Pick<ActiveRunContext,
  "onRevocation" | "notifyRevocation" | "admitStart" | "tryAcquireExecutionSlot"> {
  let checks: Set<() => void> | undefined;
  // A hot claim can overtake a pending slot probe or the interval between an
  // intent and its start. Only a local claim keeps this driver authoritative.
  const hotClaim = async (err: unknown) => {
    if (!(err instanceof StaleWriterEpochError)) throw err;
    await channel.flushPendingOutcomes();
    if (channel.writerEpoch !== err.currentEpoch || err.suppliedEpoch >= err.currentEpoch) throw err;
  };
  return {
    admitStart: journal.admitStart && ((request, begin) => {
      const rejected = async (err: unknown) => {
        if (request.kind === "model" && request.attemptId &&
            !(err instanceof ExecutionStartRefusedError || err instanceof StaleWriterEpochError)) {
          // A lost acknowledgment cannot undo a pull that entered at this cut.
          const state = await channel.snapshot();
          if (state?.writerEpoch === request.writerEpoch && state.modelAdmission?.attemptId === request.attemptId) return;
        }
        await hotClaim(err);
        throw new ExecutionStartRefusedError(
          "writer_replaced_before_dispatch", "cancelled", "The original dispatch permit was superseded before startup.");
      };
      // A synchronous adapter returning without a start closes the permit immediately.
      try { return journal.admitStart!(request, begin)?.catch(rejected); }
      catch (err) { if (!(err instanceof StaleWriterEpochError)) throw err; return rejected(err); }
    }),
    tryAcquireExecutionSlot: journal.tryAcquireExecutionSlot && (async request => {
      try { return await journal.tryAcquireExecutionSlot!(request); }
      catch (err) {
        await hotClaim(err);
        throw new ExecutionStartRefusedError(
          "writer_replaced_before_dispatch", "cancelled", "The original slot request was superseded before startup.");
      }
    }),
    onRevocation(check: () => void) {
      (checks ??= new Set()).add(check);
      return () => checks!.delete(check);
    },
    notifyRevocation() { checks?.forEach(check => check()); },
  };
}

export interface CreateAgentEngineOptions {
  readonly modelPort: ModelPort;
  /** Defaults to zero-I/O `MemoryJournal` when omitted. */
  readonly journal?: JournalPort;
  readonly spillPort?: ArtifactSpillPort;
  /** A local-only journal authority binds a single host coordinator across its engines. */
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

function toolDeclaration(t: EngineToolSpec) {
  return {
    name: t.name,
    description: t.description ?? "",
    version: t.version ?? "",
    effectClass: t.effectClass ?? "external",
    conflictDomain: t.conflictDomain ?? "*",
    durabilityRequirement: t.durabilityRequirement ?? "memory_ok",
    executionMode: t.executionMode ?? "inline",
    ...(t.projectForegroundResult ? { projectsForegroundResult: true } : {}),
    ...(t.foregroundSystemPrompt !== undefined && { foregroundPromptDigest: sha256Hex(t.foregroundSystemPrompt) }),
    deferLoading: t.deferLoading === true,
    maxOutputBytes: t.maxOutputBytes ?? null,
    timeoutMs: t.timeoutMs ?? null,
    schema: normalizeJsonSchemaDeterministically(t.schema),
  };
}

function toolIdentity(tool: EngineToolSpec, declaration = toolDeclaration(tool)): string {
  return sha256Hex(canonicalJsonStringify({
    ...declaration,
    supportsIdempotentReplay: tool.supportsIdempotentReplay === true,
    supportsCasPrecondition: tool.supportsCasPrecondition === true,
    isBatchWrapper: tool.isBatchWrapper === true,
  }));
}

function freezeCatalog(tools: readonly EngineToolSpec[]): readonly EngineToolSpec[] {
  const seen = new Set<string>();
  return Object.freeze(tools.map(tool => {
    if (seen.has(tool.name)) throw new TypeError(`Duplicate tool name "${tool.name}".`);
    seen.add(tool.name);
    assertSupportedToolSchema(tool.schema);
    return freezeToolSpecData(tool);
  }));
}

function catalogIdentities(tools: readonly EngineToolSpec[], declarations?: ReturnType<typeof toolDeclaration>[]) {
  return Object.fromEntries(tools.map((tool, i) => [tool.name, toolIdentity(tool, declarations?.[i])]));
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
  let locks = options.lockCoordinator;
  function bindAuthority(authorityId?: string) {
    if (!sharedJournal) return;
    const resources = journalResources(journal, authorityId);
    (resources.policies ??= new Set()).add(policyReader);
    resources.locks ??= locks ?? new ResourceLockCoordinator();
    if (locks && !journal.tryAcquireExecutionSlot && resources.locks !== locks)
      throw new TypeError("This journal authority is already bound to another resource lock coordinator.");
    locks ??= resources.locks;
  }
  const sharedLocks = () => locks ??= new ResourceLockCoordinator();
  const activeRuns = new Map<string, ActiveRunContext>();
  const parkedWaiters = new Map<string, ParkedRunWaiter>();
  const localPolicy = (id: string) => {
    const owner = activeRuns.get(id) ?? parkedWaiters.get(id);
    return owner && parentView(owner);
  };
  const policyReader = new WeakRef(localPolicy);
  if (locks && journal.authorityId !== undefined) bindAuthority();
  const currentPolicy = (id: string) => {
    let newest = localPolicy(id);
    const readers = sharedJournal && journalResources(journal).policies;
    if (readers) for (const ref of readers) {
      const read = ref.deref();
      if (!read) { readers.delete(ref); continue; }
      if (read === localPolicy) continue;
      const other = read(id);
      if (other && (!newest || other.writerEpoch > newest.writerEpoch)) newest = other;
    }
    return newest;
  };
  // Without a live parent, accept only its own verified binding or a
  // recorded static ceiling. Never borrow the child's authorization.
  const inheritPolicy = (gate: PolicyGate, parentId?: string, ancestors: readonly JournalRunSnapshot[] = []): PolicyGate => {
    if (parentId === undefined) return gate;
    const parents = ancestors.map(s => ({
      id: s.runId, epoch: s.writerEpoch, header: s.persistedSpec,
      revoked: s.revokedTools, all: s.allToolsRevoked,
    }));
    const lookup = (id: string, index: number): (() => ReturnType<typeof parentView> | undefined) => {
      const source = parents[index];
      const next = parents[index + 1];
      const header = source?.id === id ? source.header : undefined;
      const configured = options.defaultGovernance?.policyGate;
      const local = header && (!header.policyAuthorityRequired
        ? new DefaultPolicyGate(header)
        : header.policyAuthorityId !== undefined && configured?.authorityId === header.policyAuthorityId
          ? configured : undefined);
      let known: ReturnType<typeof parentView> | undefined;
      if (local && source) known = {
        runId: id, writerEpoch: source.epoch,
        gate: new ForegroundPolicy(enforceRecordedRules(local, header), next ? lookup(next.id, index + 1) : undefined),
        revoked: tool => !!source.all || !!source.revoked?.includes(tool),
      };
      const refresh = () => {
        const live = currentPolicy(id);
        if (live && (!known || live.writerEpoch >= known.writerEpoch)) known = live;
        return known;
      };
      refresh();
      return refresh;
    };
    return new ForegroundPolicy(gate, lookup(parentId, 0));
  };
  const parentView = (owner: ActiveRunContext | ParkedRunWaiter) => {
    const { runId, policyGate: gate, allToolsRevoked, revokedTools } = owner;
    return { runId, gate,
      writerEpoch: "commitChannel" in owner ? owner.commitChannel.writerEpoch : owner.writerEpoch,
      revoked: (tool: string) => allToolsRevoked || revokedTools.has(tool),
    };
  };
  const activeDrivers = new Set<ActiveRunContext>();
  const closedRunOrder = new Set<string>();
  const compactedClosedRunOrder = new Set<string>();
  const runControlQueues = new Map<string, { control: (() => void)[]; ordinary: (() => void)[] }>();
  const receipts = new CommandReceiptStore();
  type DropConsumer = () => boolean;
  const autoIds = new Map<string, DropConsumer | undefined>();
  const completedAutoIds = new Map<string, DropConsumer | undefined>();
  const autoResumeParked = options.autoResumeParked !== false;
  // Cross-writer and tree services are loaded at their first asynchronous entry.
  // No asynchronous module resolution is allowed inside the final start permit.
  let budgetCoordinator: SharedBudgetLineageCoordinator | undefined;
  let runTree: RunTreeCoordinator | undefined;
  let recoveryOrchestrator: DurableRecoveryOrchestrator | undefined;
  const tree = () => runTree!;
  const budgets = () => budgetCoordinator!;
  const recovery = () => recoveryOrchestrator!;
  async function prepareCoordination() {
    const [{ SharedBudgetLineageCoordinator }, { RunTreeCoordinator }] = await Promise.all([
      import("./budget-lineage.js"), import("./run-tree.js"),
    ]);
    budgetCoordinator ??= new SharedBudgetLineageCoordinator(journal, ownedMemoryJournal);
    runTree ??= new RunTreeCoordinator(journal, budgetCoordinator);
  }
  async function prepareRecovery() {
    const [{ DurableRecoveryOrchestrator }] = await Promise.all([
      import("./recovery-orchestrator.js"), runTree ? undefined : prepareCoordination(),
    ]);
    if (sharedJournal) budgets().bindAuthority();
    recoveryOrchestrator ??= new DurableRecoveryOrchestrator(journal, sharedLocks(), writerLiveness, undefined,
      sharedJournal ? async (runId, callKey, dispatchPermit, dispatchVersion?: number) => {
        if (dispatchPermit !== undefined && !journal.isDurable) {
          const job = writerLiveness.acceptedJobForPermit(runId, callKey, dispatchPermit);
          if (job !== undefined && journalResources(journal).confirmLateJob?.(runId, callKey, dispatchPermit, job)) return;
        }
        if (await journal.isWriterVerifiedTerminated?.(runId, callKey)) return;
        await surface.submit(runId, crypto.randomUUID(), {
          type: "writer_termination_proof", callKey, dispatchPermit, dispatchVersion, evidence: "Local execution verified writer termination.",
        });
      } : undefined);
  }
  async function prepareColdControl(snapshot: JournalRunSnapshot) {
    bindAuthority(snapshot.authorityId);
    if (!recoveryOrchestrator) await prepareRecovery();
  }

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
        budgetCoordinator?.evictClosedRun(evictedId, isRunStillReferenced);
      }
    }
    memoryJournalInstance?.pruneClosedRuns(maxRetainedClosedRuns, canEvictClosedRunMetadata);
  };

  const releaseCompletedAutoRun = async (runId: string): Promise<void> => {
    if (!completedAutoIds.has(runId) || runControlQueues.has(runId) || writerLiveness.hasActiveHolders(runId)) return;
    const drop = completedAutoIds.get(runId);
    completedAutoIds.delete(runId);
    if (drop?.()) {
      // The caller that observed the terminal may belong to an older epoch.
      // Only the current sealed version can authorize removing the tree.
      let opening: string | undefined;
      for (let retry = 0; ; retry++) {
        try {
          const snap = await journal.snapshot(runId);
          if (!snap) break;
          if (!snap.terminal || (opening !== undefined && snap.openInputId !== opening)) return;
          opening = snap.openInputId;
          const receipt = await journal.append(runId, snap.version, snap.writerEpoch, [{ kind: "release_ephemeral" }]);
          // A deferred release belongs to the journal. Local metadata has its own guards.
          if (receipt.released !== undefined) break;
          const after = await journal.snapshot(runId);
          if (!after) break;
          if (after.version !== snap.version || retry >= MAX_TRANSIENT_SEAL_RETRIES) return;
        } catch {
          // Failure to confirm retirement must never replace a confirmed terminal.
          if (retry >= MAX_TRANSIENT_SEAL_RETRIES) return;
        }
      }
    }
    if (!canEvictClosedRunMetadata(runId)) return;
    closedRunOrder.delete(runId);
    compactedClosedRunOrder.delete(runId);
    receipts.deleteRun(runId);
    writerLiveness.deleteRun(runId);
    budgetCoordinator?.evictClosedRun(runId, isRunStillReferenced);
  };

  const writerLiveness = new WriterLivenessTracker((changedHolderRunId) => {
    // A committed proof can become applicable when the holder learns its job ID, without a new journal version.
    if (changedHolderRunId !== undefined) durableControlPlane.watchReconstructedWriter(changedHolderRunId);
    for (const runId of completedAutoIds.keys()) void releaseCompletedAutoRun(runId).catch(() => undefined);
    if (
      closedRunOrder.size > maxRetainedClosedRuns ||
      compactedClosedRunOrder.size > Math.max(2, maxRetainedClosedRuns * 2)
    ) {
      pruneRetainedClosedRuns();
    }
  });
  // An in-flight transaction keeps its turn. Withdrawals take the next one,
  // before any ordinary inputs which have not begun their admission.
  const withRunControlLock = async <T>(runId: string, fn: () => Promise<T>, control = false): Promise<T> => {
    let queue = runControlQueues.get(runId);
    if (queue) {
      const wait = control ? queue.control : queue.ordinary;
      await new Promise<void>(resolve => wait.push(resolve));
    } else {
      queue = { control: [], ordinary: [] };
      runControlQueues.set(runId, queue);
    }
    try {
      return await fn();
    } finally {
      const next = queue.control.shift() ?? queue.ordinary.shift();
      if (next) next();
      else {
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
    // The lock table keys by exact strings, including distinct Unicode spellings.
    const sortedUnique = [...new Set(runIds)].sort();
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
    commitOpts?: { readonly abortIf?: () => boolean; readonly validateAdmission?: () => void },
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
        let cancelExpiry: (() => void) | undefined;
  
        const close = (): boolean => {
          if (settled) return false;
          settled = true;
          cancelExpiry?.();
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
          cancelExpiry = scheduleDeadline(ticket.deadlineMs, () => {
            finish({
              decision: "expired",
              reason: `Approval request "${ticket.requestId}" expired.`,
            });
          });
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
      // A delegate hands back its final answer. A tool preamble is only
      // partial output, not an answer when the closing assistant is empty.
      const answer = ctx.spec.foregroundScope && status === "completed"
        ? ctx.items.findLast(item => item.kind === "assistant_turn") : undefined;
      terminalSeq = ctx.commitChannel.nextSeq();
      draftTerminal = {
        runId: ctx.runId,
        terminalSeq,
        version: 0,
        status,
        cancelAccepted: ctx.cancelAccepted,
        finalOutputText: answer ? assistantTurnText(answer.blocks) : effectiveParams.finalOutputText,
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
        ...(ctx.spec.foregroundScope ? { sealedAtMs: Date.now() } : {}),
        terminal: draftTerminal,
      };

      const entries: JournalRecord["entry"][] = [];
      const privateAuto = ownedMemoryJournal && autoIds.has(ctx.runId);
      const releaseAfterSeal = privateAuto && writerLiveness.hasActiveHolders(ctx.runId);
      if (privateAuto && !releaseAfterSeal) entries.push({ kind: "release_ephemeral" });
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
      if (releaseAfterSeal) autoIds.set(ctx.runId, () => true);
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
    ctx.resolveTerminal(terminal);
    if (
      closedRunOrder.size > maxRetainedClosedRuns ||
      compactedClosedRunOrder.size > Math.max(2, maxRetainedClosedRuns * 2)
    ) {
      pruneRetainedClosedRuns();
    }

    return terminal;
  };

  const rehomeForegroundDescendants = (
    parentRunId: string,
    parentDetachedLease: BudgetLease,
    transferId?: string,
  ): void => {
    tree().rehomeForegroundDescendantsBudget({
      parentRunId,
      parentDetachedLease,
      ...(transferId !== undefined ? { transferId } : {}),
      wrapLease: (lease, descRunId, tid) => {
        const owner = activeRuns.get(descRunId) ?? parkedWaiters.get(descRunId);
        const budgetLease = wrapWithSharedJournalRootBudget(lease, journal, budgets());
        return owner ? budgets().applyTransfer(owner, { budgetLease, enclosingTransferId: tid }) : budgetLease;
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
  // While the driver is draining its children, only it can account for
  // their effects. A later caller may finish a seal abandoned on exit.
  async function retryExitedSealLocked(ctx: ActiveRunContext): Promise<void> {
    if (ctx.driverExited && !ctx.commitChannel.closed && ctx.closingTerminalParams) {
      await sealAndCloseTerminalLocked(ctx, ctx.closingTerminalParams, { irrevocable: true });
    }
  }

  const durableControlPlane = new DurableControlPlane({
    externalWritesPossible: sharedJournal,
    hasPendingWriter: (id) => writerLiveness.hasActiveHolders(id),
    controlBusy: id => runControlQueues.has(id),
    journal,
    modelPort: options.modelPort,
    activeRuns,
    parkedWaiters,
    closedRunOrder,
    receipts,
    get runTree() { return tree(); },
    get recoveryOrchestrator() { return recovery(); },
    get budgetCoordinator() { return budgets(); },
    autoResumeParked,
    withRunControlLock,
    commitJournal: (ctx, entries) => commitJournal(ctx, entries),
    retryExitedSealLocked,
    notifyCancelPendingWaiters,
    rehomeForegroundDescendants,
    resumeRun: wakeLocalPark,
  });

  const teardownForegroundChildren = (ctx: ActiveRunContext, reason: string): Promise<void> =>
    !ctx.knownForegroundChildIds.size && !runTree?.hasPendingSpawns(ctx.runId)
      ? Promise.resolve()
      : tree().teardownBeforeParentTerminal({
          parent: ctx,
          reason,
          cancelChild: childId => durableControlPlane.cancelForegroundChild(
            ctx.runId, childId, reason, ctx.commitChannel.writerEpoch,
          ),
          observeChild: childId => durableControlPlane.observeChild(childId),
        });

  const sealIrrevocableTerminal = async (
    ctx: ActiveRunContext,
    params: SealTerminalParams,
  ): Promise<RunTerminal> => {
    if (ctx.superseded) throw ctx.superseded;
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

  const delegateIds = (parent: string, callKey: string) => {
    const digest = sha256Hex(JSON.stringify([parent, callKey]));
    return { runId: `subrun-${digest}`, inputId: `input-${digest}` };
  };
  const foregroundTerminal = (child: JournalRunSnapshot, terminal: RunTerminal) => {
    const opened = child.facts.find(f => f.type === "run_opened")?.openedAtMs;
    const sealed = child.facts.findLast(f => f.type === "run_terminal")?.sealedAtMs;
    return opened !== undefined && sealed !== undefined && sealed >= opened
      ? { ...terminal, durationMs: sealed - opened } : terminal;
  };
  const foreground: ForegroundPort = {
    async spawn(parentId, writerEpoch, callKey, request, resources, readOnly, systemPrompt) {
      const { runId, inputId } = delegateIds(parentId, callKey);
      const { input, allowedTools, limits, budgetSlice } = request;
      await spawnSubRun(parentId, deepCloneAndFreeze({ runId, input, allowedTools, limits, budgetSlice, systemPrompt }), inputId,
        { writerEpoch, callKey, scope: deepCloneAndFreeze({ resources, readOnly }) });
      return runId;
    },
    async inspect(parentId, callKey, childId, signal) {
      const { runId, inputId } = delegateIds(parentId, callKey);
      try {
        const parent = await journal.snapshot(parentId);
        const matches = parent?.facts.filter(f => f.type === "subrun_spawned" &&
          (f.parentCallKey === callKey || f.childRunId === childId));
        const binding = matches?.[0];
        if (runId !== childId || matches?.length !== 1 || binding?.type !== "subrun_spawned" || binding.parentCallKey !== callKey ||
            binding.childRunId !== childId || binding.childInputId !== inputId) {
          throw new Error("The delegated call has no matching child binding.");
        }
        for (;;) {
          // Subscribe before reading. Driver exit, promotion and fencing only signal a re-read.
          const active = activeRuns.get(childId);
          const end = active && (active.foregroundEnd ??= new AbortController());
          const child = await journal.snapshot(childId);
          if (!child || recordedParent(child) !== parentId || child.openInputId !== inputId)
            throw new Error("The delegated child does not match its parent's opening.");
          const promotion = child.facts.find(f => f.type === "subrun_promoted_to_background");
          if (promotion) {
            const latest = await journal.snapshot(parentId);
            if (promotion.parentRunId !== parentId || !latest?.facts.some(f => f.type === "subrun_detached_from_parent" &&
                f.childRunId === childId && f.transferId === promotion.transferId))
              throw new Error("The foreground transfer has no matching parent receipt.");
            return "detached";
          }
          if (child.terminal) return foregroundTerminal(child, child.terminal);
          if (child.closed) throw new Error("The delegated child closed without a terminal.");
          if (signal?.aborted) return "waiting";
          if (!active || !end || active.driverExited || !isCurrentWriter(child, active.commitChannel.writerEpoch)) {
            if (journal.isDurable) return "waiting";
            if (ownedMemoryJournal) {
              if (activeRuns.get(childId) !== active) continue;
              throw new Error("A private foreground driver exited without a terminal.");
            }
            for await (const next of journalSnapshots(childId, signal)) {
              if (next.terminal) return foregroundTerminal(next, next.terminal);
            }
            return "waiting";
          }
          const stopped = signal ? AbortSignal.any([signal, end.signal]) : end.signal;
          if (!stopped.aborted) await waitLocally(childId, active.eventHub, new Promise<void>(resolve => {
            stopped.addEventListener("abort", () => resolve(), { once: true });
          }));
        }
      } catch (cause) {
        throw new JournalOperationFailure(cause);
      }
    },
  };
  const { executeRunLoop } = createRunStepDriver({
    foreground,
    modelPort: options.modelPort,
    journal,
    ownedMemoryJournal,
    spillPort: options.spillPort,
    sharedJournal,
    activeRuns,
    parkedWaiters,
    activeDrivers,
    receipts,
    get budgetCoordinator() { return budgets(); },
    get runTree() { return runTree; },
    get recoveryOrchestrator() { return recovery(); },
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

  function startDriver(
    ctx: ActiveRunContext,
    state?: Parameters<typeof executeRunLoop>[1],
    ancestors?: readonly JournalRunSnapshot[],
    reconnectChildren?: () => Promise<void>,
  ): void {
    // A remote promotion can change an intermediate ancestor without notifying this driver.
    // When the journal accounts for ancestry, only queue the local run's own ceiling here.
    ctx.slotLimiter = ctx.slotLimiter.enter(ctx.parentRunId, journal.tryAcquireExecutionSlot ? [] : ancestors);
    activeRuns.set(ctx.runId, ctx);
    queueMicrotask(() => {
      void executeRunLoop(ctx, state, reconnectChildren).finally(() => {
        ctx.foregroundEnd?.abort();
        ctx.slotLimiter.leave();
      });
    });
  }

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

  // Both the local seal and an observed peer seal complete the same logical
  // handle. The old driver can still be waiting for a journal reply. It no
  // longer owns the active slot, even if the anonymous row retires first.
  function terminalDelivery(runId: string, hub: DualSpeedEventHub, drop?: DropConsumer) {
    let resolveTerminal!: (terminal: RunTerminal) => void;
    let rejectTerminal!: (error: unknown) => void;
    let terminalPromise = new Promise<RunTerminal>((resolve, reject) => {
      resolveTerminal = terminal => {
        const active = activeRuns.get(runId);
        if (active?.eventHub === hub) {
          active.terminal = terminal;
          activeRuns.delete(runId);
          recoveryOrchestrator?.releaseRun(runId);
        }
        resolve(terminal);
      };
      rejectTerminal = reject;
    });
    if (drop) terminalPromise = terminalPromise.finally(() => withRunControlLock(runId, async () => {
      completedAutoIds.set(runId, drop);
    }));
    void terminalPromise.catch(() => undefined);
    return { terminalPromise, resolveTerminal, rejectTerminal };
  }

  function waitLocally<T>(runId: string, hub: DualSpeedEventHub, pending: Promise<T>): Promise<T> {
    const active = activeRuns.get(runId);
    const release = active?.eventHub === hub ? active.retainDeadline?.() : undefined;
    if (release) void pending.then(release, release);
    return pending;
  }

  function localRunHandle(ctx: ActiveRunContext, created: boolean, attached?: JournalRunSnapshot): RunHandle {
    const { runId, inputId, eventHub, resolveTerminal, terminalPromise } = ctx;
    if (ctx.terminal) return sealedHandle(runId, inputId, ctx.terminal, created);
    let waiting: Promise<RunTerminal> | undefined;
    return {
      runId, inputId, created,
      waitForTerminal: () => {
        if (ownedMemoryJournal) return waiting ??= waitLocally(runId, eventHub, terminalPromise);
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
    if (ctx.closingTerminalParams) await retryExitedSealLocked(ctx);
    return localRunHandle(ctx, false, attached);
  }

  async function isRecoverable(snapshot: JournalRunSnapshot): Promise<boolean> {
    if (snapshot.openingPending || snapshot.version === 0) return false;
    if (hasOpeningData(snapshot)) return true;
    // An older port may expose an imported dispatch checkpoint only through read().
    return (await journal.read(snapshot.runId, 0)).some(record => record.entry.kind === "dispatch_intent");
  }

  async function attachSealed(snap: JournalRunSnapshot, claimOpts?: ResumeRunOptions): Promise<RunHandle> {
    const { runId, terminal } = snap;
    if (!terminal) throw new Error("Closed run is missing its terminal.");
    // Reattaching the original payer may acknowledge a failed or lost
    // payment. No driver, new claim or replacement terminal is needed.
    const header = snap.persistedSpec;
    const payer = claimOpts?.governance?.budgetLease ?? options.defaultGovernance?.budgetLease;
    if (!claimOpts?.reconnect?.cancelOnly && header?.budgetSpec?.externalAuthorityRequired && payer) {
      const { reconcileAttempts } = await import("./attempt-budget.js");
      const { paymentAction } = await import("./attempt-state.js");
      const pending = Object.values(snap.budgetIntents ?? {}).filter(hold => paymentAction(hold) !== "none");
      if (pending.length) {
        const { lease } = matchBudgetAuthority(header.budgetSpec, payer);
        if (!lease) throw new Error("Cannot reconcile payment without the original budget authority.");
        const { budgetLease } = await budgets().hydrateRunBudgetLease({ runId, snap, externalPayer: lease });
        const channel = new RunCommitChannel(runId, journal, snap.writerEpoch, snap.version,
          new DualSpeedEventHub(RUN_LIMITS), fn => withRunControlLock(runId, fn));
        channel.restoreCounters({ writerEpoch: snap.writerEpoch, version: snap.version, nextSeq: terminal.terminalSeq });
        const refusal = await reconcileAttempts(budgetLease, pending, { items: snap.items }, channel,
          new AbortController().signal, () => RUN_LIMITS.budgetRevocationGraceMs, verifiedPricing(header));
        if (refusal) throw refusal.failure;
      }
    }
    durableControlPlane.finalizeParkedWaiterOnClosedRun(runId, snap.facts, snap.version, terminal);
    return attachHandle(runId, snap.openInputId ?? runId, snap);
  }

  async function readClaimedRecovery(runId: string, writerEpoch: number) {
    for (let attempt = 0; ; attempt++) {
      const initial = await budgets().readLineageSnapshot(runId, true);
      if (!initial) throw new Error(`Run "${runId}" disappeared during recovery.`);
      if (!initial.closed && initial.writerEpoch !== writerEpoch) {
        throw new StaleWriterEpochError(runId, writerEpoch, initial.writerEpoch);
      }
      const lineage = await budgets().readCommittedLineage(initial);
      const state = await recovery().reconstructRunState(runId);
      if (!state) throw new Error(`Run "${runId}" disappeared during recovery.`);
      if (!state.closed && state.writerEpoch !== writerEpoch) {
        throw new StaleWriterEpochError(runId, writerEpoch, state.writerEpoch);
      }
      if (state.version === lineage.snap.version && state.writerEpoch === lineage.snap.writerEpoch) {
        const parent = lineage.ancestors[0];
        if (state.closed || state.cancelAccepted || !parent?.cancelAccepted) return { state, lineage };

        const reason = parent.facts.findLast(f => f.type === "cancel_accepted")?.reason ?? "Parent run cancelled";
        await tree().cancelForegroundChild(parent.runId, runId, reason, parent.writerEpoch);
        continue;
      }
      if (attempt >= 7) throw new VersionConflictError(runId, lineage.snap.version, state.version);
    }
  }

  type WriterClaim = Awaited<ReturnType<NonNullable<JournalPort["claimRun"]>>>;
  // An epoch fences a driver. The claim ID distinguishes concurrent attempts to acquire that same epoch.
  function confirmedClaimResult(
    runId: string, epoch: number, explicitEpoch: boolean, observed: Awaited<ReturnType<typeof confirmWriterClaim>>,
  ) {
    const { snapshot, owner } = observed;
    if (snapshot.closed && !explicitEpoch) return snapshot;
    if (snapshot.writerEpoch > epoch || owner === "other") throw new StaleWriterEpochError(runId, epoch, snapshot.writerEpoch);
    if (owner === "self") return snapshot;
    return undefined;
  }

  async function acquireWriter(
    runId: string, previousEpoch: number, version: number, requestedEpoch?: number,
    claimId = crypto.randomUUID(), maxInputQueueSize?: number, live = false,
    constraints?: Pick<Extract<JournalRecord["entry"], { kind: "writer_claim" }>, "runDeadlineAtMs" | "limits" | "policy">,
    owner?: ActiveRunContext,
  ): Promise<WriterClaim> {
    const nextEpoch = requestedEpoch ?? previousEpoch + 1;
    for (let retry = 0; ; retry++) {
      try {
        // The narrow claimRun shortcut cannot carry an absolute cutoff.
        if (!owner && !live && !constraints && maxInputQueueSize === undefined && journal.claimRun)
          return await journal.claimRun(runId, nextEpoch, claimId);
        const entries = [{ kind: "writer_claim" as const, previousWriterEpoch: previousEpoch, claimId, maxInputQueueSize, ...constraints }];
        if (owner) {
          const parent = await journal.snapshot(owner.runId);
          if (!journal.commitMultiRun || !parent || !isCurrentWriter(parent, owner.commitChannel.writerEpoch) ||
              childMembership(parent.facts).get(runId) !== "foreground")
            throw new Error("The child no longer belongs to this foreground owner.");
          // Detach and reconnect compete at the same two versions. A stale
          // parent cannot bump a promoted child's epoch even after lost ACK.
          await journal.commitMultiRun([
            { runId: owner.runId, writerEpoch: parent.writerEpoch, expectedVersion: parent.version, entries: [] },
            { runId, writerEpoch: nextEpoch, expectedVersion: version, entries },
          ]);
          return { version: version + entries.length, writerEpoch: nextEpoch, closed: false };
        }
        const committed = await journal.append(runId, version, nextEpoch, entries);
        return { version: committed.version, writerEpoch: nextEpoch, closed: false };
      } catch (error) {
        // Read-only retries keep the same claim ID. A lost observation cannot authorize a new claim.
        const observed = await confirmWriterClaim(runId, version, nextEpoch, claimId, error);
        const snapshot = observed.snapshot;
        const result = confirmedClaimResult(runId, nextEpoch, requestedEpoch !== undefined, observed);
        if (result) return result;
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

  interface RecoveryHandoff {
    waiter: ParkedRunWaiter;
    epoch: number;
  }

  // A failed activation cannot leave a live handle attached to a claim with no driver.
  async function deliverActivationFailure(runId: string, handoff: RecoveryHandoff, error: unknown): Promise<void> {
    await withRunControlLock(runId, async () => {
      if (parkedWaiters.get(runId) !== handoff.waiter || (error instanceof StaleWriterEpochError && error.currentEpoch > handoff.epoch)) return;
      const driver = activeRuns.get(runId);
      if (driver && !driver.driverExited && driver.commitChannel.writerEpoch >= handoff.epoch) return;
      try {
        const snap = await journal.snapshot(runId);
        if (snap?.terminal) {
          durableControlPlane.finalizeParkedWaiterOnClosedRun(runId, snap.facts, snap.version, snap.terminal);
          return;
        }
        // Another confirmed writer owns the logical outcome. Its terminal can still reach this handle.
        if (snap && snap.writerEpoch > handoff.epoch) return;
      } catch { /* With no readable handoff, report the original failure and keep durable recovery available. */ }
      if (parkedWaiters.get(runId) === handoff.waiter) {
        parkedWaiters.delete(runId);
        handoff.waiter.rejectTerminal(error);
      }
    });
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
    privateCall = false,
    childRequest?: { readonly policy?: ReturnType<typeof policyDeclaration>; readonly contextMode: "isolated" | "fork_prefix"; readonly allowedTools?: readonly string[]; readonly budgetSlice?: SubRunSpec["budgetSlice"] },
    parentEpoch?: number,
  ): Promise<RunHandle> => {
    const frozenTools = freezeCatalog(spec.tools ?? []);
    const rawNormalizedParts: readonly InputPart[] =
      typeof spec.input === "string" ? [{ type: "text", text: spec.input }] : spec.input;
    const frozenParts = deepCloneAndFreeze(rawNormalizedParts);
    const frozenSpec = freezeRunSpecData(spec, frozenParts, frozenTools, effectiveLimits(options.defaultLimits, spec.limits));
    if (!bind && (frozenSpec.parentRunId !== undefined || frozenSpec.foregroundScope !== undefined ||
        (frozenSpec.subRunDepth ?? 0) !== 0)) {
      throw new TypeError("A foreground child can only be created by spawnSubRun.");
    }
    const descriptors = privateCall ? [] : frozenTools.map(toolDeclaration);
    const policy = bindPolicy(frozenSpec, spec.governance?.policyGate ?? options.defaultGovernance?.policyGate);
    const defaultBudget = bindOpeningBudget(spec.governance?.budgetLease ?? options.defaultGovernance?.budgetLease ??
      InMemoryBudgetLease.forRun());
    const history = openingItems(frozenSpec.initialHistoryItems ?? []);
    const accepted = sharedJournal || (!privateCall && frozenSpec.governance)
      ? acceptedGovernance(policy.baseGate, defaultBudget) : undefined;
    // Child identities bind only the explicit child request. The live parent intersection
    // still governs each start and is stored in the accepted header.
    const governance = !childRequest && accepted && frozenSpec.governance
      ? openingGovernance(frozenSpec.governance, accepted) : undefined;
    const persistedSpecForOpen = sharedJournal ? serializeRunSpecHeader(frozenSpec, {
      ...accepted,
      autoGrantStrategyMetaTools: policy.autoGrantStrategyMetaTools,
      toolIdentities: catalogIdentities(frozenTools, descriptors),
    }) : frozenSpec.parentRunId !== undefined || frozenSpec.limits?.deadlineMs !== undefined
      ? { target: frozenSpec.target, parentRunId: frozenSpec.parentRunId, limits: frozenSpec.limits,
          ...(frozenSpec.foregroundScope ? { foregroundScope: frozenSpec.foregroundScope } : {}) }
      : undefined;

    // Hash the caller's request, not the receiving engine's defaults or the lease instance.
    const openingPayload = () => {
      const { toolVisibility, ...settings } = runSpecSettings({ ...frozenSpec, limits: spec.limits });
      return {
        ...settings,
        toolVisibility,
        ...(frozenSpec.toolVisibilityStrategy?.policyGate &&
          frozenSpec.toolVisibilityStrategy.policyGate !== frozenSpec.governance?.policyGate && {
            visibilityPolicy: policyDeclaration(frozenSpec.toolVisibilityStrategy.policyGate, true),
          }),
        systemPrompt: settings.systemPrompt ?? "", branchId: settings.branchId ?? "main",
        catalogRev: settings.catalogRev ?? "catalog-rev-1",
        pricingKnown: settings.pricingKnown ?? (settings.pricing !== undefined),
        lossyModalityPolicy: settings.lossyModalityPolicy ?? "reject",
        exposeRawReasoningProgress: settings.exposeRawReasoningProgress === true,
        ...(childRequest ? { childRequest } : {}),
        ...(governance && Object.keys(governance).length ? { governance } : {}),
        // The parent's prefix is fixed by the first committed fork.
        input: frozenParts, ...(!childRequest ? { history } : {}), toolVisibilityStrategyId: toolVisibility?.id ?? null,
        contextTransformId: frozenSpec.contextTransform?.id ?? null,
        tools: descriptors.map((d, index) => ({ ...d,
          supportsIdempotentReplay: frozenTools[index]!.supportsIdempotentReplay === true,
          supportsCasPrecondition: frozenTools[index]!.supportsCasPrecondition === true,
          isBatchWrapper: frozenTools[index]!.isBatchWrapper === true,
        })),
      };
    };
    const payloadDigest = privateCall ? inputId : "engine-open-v2:" + sha256Hex(canonicalJsonStringify(openingPayload()));

    const openedFact: Extract<FactEvent, { type: "run_opened" }> = {
      channel: "fact", runId, seq: 1, version: 1, type: "run_opened", inputId, initialHistoryLength: history.length,
      ...(frozenSpec.foregroundScope ? { openedAtMs: Date.now() } : {}),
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
      ...(sharedJournal && !journal.isDurable && options.lockCoordinator
        ? { localLockId: lockCoordinatorId(options.lockCoordinator) } : {}),
      ...(sharedJournal && journal.authorityId !== undefined
        ? { expectedAuthorityId: journal.authorityId } : {}),
      ...((journal.isDurable || isDirectMemoryJournal(journal) || bind) ? { initialEntries } : {}),
      // A ready, unclaimed opening can be started even if its creation acknowledgement was lost.
      writerEpoch: options.journal !== undefined || bind ? 0 : 1,
      ...(persistedSpecForOpen ? { persistedSpec: persistedSpecForOpen } : {}),
      ...(autoIds.has(runId) ? { ephemeral: true } : {}),
    };
    const verifyOpen = async (): ReturnType<JournalPort["openRun"]> => {
      try {
        return await journal.openRun(request);
      } catch (error) {
        const conflict = error instanceof IdempotencyConflictError || (error as { code?: string } | null)?.code === "idempotency_conflict";
        if (!conflict && ownedMemoryJournal) throw error;
        const snap = await journal.snapshot(runId).catch(() => { throw error; });
        if (!snap || snap.openInputId !== inputId) throw error;
        if (!conflict) {
          // The opening may have committed before its acknowledgement was lost.
          if (snap.openPayloadDigest !== payloadDigest) throw error;
          return { created: false, version: snap.version, writerEpoch: snap.writerEpoch, authorityId: snap.authorityId };
        }
        if (ownedMemoryJournal || snap.persistedSpec?.toolIdentities) throw error;
        const { verifyStoredOpening } = await import("./journal-legacy.js");
        return verifyStoredOpening({
          journal, request, snapshot: snap, active: (activeRuns.get(runId) ?? parkedWaiters.get(runId))?.spec,
          spec: { ...frozenSpec, limits: spec.limits }, history, priorHistory: openingHistory(snap),
          child: childRequest, current: openingPayload(), descriptors, error,
        });
      }
    };
    const bound = bind ? await bind(request, verifyOpen) : undefined;
    const handle = await withRunControlLock(runId, async (): Promise<RunHandle | undefined> => {
      let opened = bound && !activeRuns.has(runId) ? bound : await verifyOpen();
      const existing = activeRuns.get(runId);
      if (!opened.created && existing && ownedMemoryJournal) return activeHandle(existing);
      let stored = !opened.created || (opened.version > 0 && !opened.initialEntriesCommitted) ||
        (sharedJournal && !bound && opened.authorityId === undefined) ? await journal.snapshot(runId) : undefined;
      if (sharedJournal) {
        bindAuthority(opened.authorityId ?? stored?.authorityId);
        if (stored?.authorityId !== undefined && stored.authorityId !== opened.authorityId) bindAuthority(stored.authorityId);
        if (request.ephemeral) autoIds.set(runId, journalResources(journal).retainEphemeral?.(runId) ?? (() => true));
        if (!recoveryOrchestrator) await prepareRecovery();
      } else if (frozenSpec.parentRunId !== undefined && !runTree) await prepareCoordination();
      if (!opened.created) {
        if (!stored) throw new Error(`Opening "${runId}" disappeared.`);
        if (existing && isCurrentWriter(stored, existing.commitChannel.writerEpoch)) {
          return activeHandle(existing, stored);
        }
      }
      const takeOverOpening = !opened.created && sharedJournal && opened.writerEpoch === 0;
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
        const shifted = offset ? openingItems(history, offset + 2) : history;
        const entries = base === 0 ? initialEntries : initialEntries.map((e, i) => e.kind === "fact"
          ? { ...e, event: { ...e.event, seq: e.event.seq + offset, version: base + 1 } }
          : { ...e, item: shifted[i - 1] ?? { ...e.item, seq: e.item.seq + offset } });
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

      if (takeOverOpening && opened.writerEpoch === 0) return undefined;
      const effectiveOpenBudget = sharedJournal
        ? wrapWithSharedJournalRootBudget(defaultBudget, journal, budgets()) : defaultBudget;
      if (opened.writerEpoch === 0) {
        try {
          const claimed = await acquireWriter(runId, 0, opened.version);
          if (claimed.authorityId !== undefined) bindAuthority(claimed.authorityId);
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
      if (!stored && sharedJournal && frozenSpec.limits?.deadlineMs !== undefined) stored = await journal.snapshot(runId);
      if (stored?.terminal) return attachHandle(runId, inputId, stored);

      const eventHub = new DualSpeedEventHub(frozenSpec.limits);

      const runControlLock = <T>(fn: () => Promise<T>): Promise<T> => withRunControlLock(runId, fn);
      const commitChannel = new RunCommitChannel(
        runId,
        journal,
        opened.writerEpoch,
        opened.version,
        eventHub,
        runControlLock,
        listener => durableControlPlane.observeRun(runId, listener),
      );
      const items: CanonicalItem[] = [];
      const maxInputQueueSize = frozenSpec.limits?.maxInputQueueSize ?? RUN_LIMITS.maxInputQueueSize;
      const inbox = new RunInboxCoordinator(
        runId,
        maxInputQueueSize,
        commitChannel,
        receipts,
        runControlLock,
        (item) => items.push(deepCloneAndFreeze(item)),
        sharedJournal,
      );

      const parentNow = frozenSpec.parentRunId === undefined ? undefined : activeRuns.get(frozenSpec.parentRunId);
      const ctx: ActiveRunContext = {
        runId,
        inputId,
        spec: frozenSpec,
        branchId: frozenSpec.branchId ?? "main",
        eventHub,
        abortController: new AbortController(),
        lockCoordinator: sharedLocks(),
        slotLimiter: new RunExecutionSlots(journalAuthority(journal), runId, frozenSpec.limits?.maxConcurrentTools),
        policyGate: inheritPolicy(policy.policyGate, frozenSpec.parentRunId),
        autoGrantStrategyMetaTools: policy.autoGrantStrategyMetaTools,
        budgetLease: effectiveOpenBudget,
        preDetachBudgetLeaseByTransferId: new Map(),
        knownForegroundChildIds: new Set(),
        depth: frozenSpec.subRunDepth ?? 0,
        ...(frozenSpec.parentRunId !== undefined ? { parentRunId: frozenSpec.parentRunId } : {}),
        projector: new SendViewProjector(history.length),
        commitChannel,
        inbox,
        writerLiveness: writerLiveness.forRun(runId),
        discoveredTools: new Set(),
        trackedContextValues: new Map(),
        approvalCalls: new Map(),
        bufferedApprovals: new Map(),
        consumedApprovalIds: new Set(),
        approvalWaiters: new Map(),
        ...driverControl(journal, commitChannel),
        revokedTools: new Set(parentNow?.revokedTools),
        allToolsRevoked: parentNow?.allToolsRevoked ?? false,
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
        ...terminalDelivery(runId, eventHub),
      };

      durableControlPlane.attachExternalRecordSync(ctx);

      if (stored) {
        const nextSeq = Math.max(stored.items.reduce((n, item) => Math.max(n, item.seq), 0),
          stored.facts.reduce((n, f) => Math.max(n, f.seq), 0));
        commitChannel.restoreCounters({ version: stored.version, writerEpoch: opened.writerEpoch, nextSeq });
        items.push(...stored.items);
        for (const fact of stored.facts) eventHub.publishFact(fact);
        durableControlPlane.reconcileExternalStateLocked(ctx, [], stored, 0);
      } else {
        commitChannel.restoreCounters({ version: opened.version, writerEpoch: opened.writerEpoch, nextSeq: initialEntries.length });
        for (const entry of initialEntries) {
          if (entry.kind === "canonical") items.push(deepCloneAndFreeze(entry.item));
          else eventHub.publishFact(entry.event);
        }
      }
      for (const item of items) if (item.kind === "context_delta") ctx.trackedContextValues.set(item.key, item.value);

      if (frozenSpec.parentRunId !== undefined) {
        const stopReasonFromTree = tree().isPendingSpawnStopped(frozenSpec.parentRunId, runId);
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
          await tree().cancelForegroundChild(frozenSpec.parentRunId, runId, cancelReason,
            parentEpoch ?? parentNow?.commitChannel.writerEpoch ?? -1);
          await durableControlPlane.syncActiveRunWithExternalJournalAlreadyLocked(ctx);
        }
      }

      startDriver(ctx);

      return localRunHandle(ctx, true);
    });
    if (handle) return handle;
    // A prior creator committed the identity but lost its acknowledgement. Bind to its accepted terms.
    try {
      const first = await surface.resume(runId, {
        writerEpoch: 1, tools: frozenTools, governance: spec.governance,
        modelIdleWarnThresholdRatio: frozenSpec.modelIdleWarnThresholdRatio,
        toolVisibilityStrategy: spec.toolVisibilityStrategy, contextTransform: spec.contextTransform,
      });
      // Only the first writer can complete a reservation left unpublished by the creator.
      return { ...first, created: true };
    } catch (error) {
      if (!(error instanceof StaleWriterEpochError)) throw error;
      const winner = await journal.snapshot(runId);
      if (!winner || winner.writerEpoch === 0) throw error;
      return attachHandle(runId, inputId, winner);
    }
  };

  async function resumeRun(runId: string, claimOpts?: ResumeRunOptions, owner?: ActiveRunContext): Promise<RunHandle> {
      const reconnect = claimOpts?.reconnect;
      const warnRatio = idleWarningRatio(claimOpts?.modelIdleWarnThresholdRatio);
      let handoff: RecoveryHandoff | undefined;
      return withRunControlLock(runId, async () => {
        const existing = activeRuns.get(runId);
        const requested = claimOpts?.writerEpoch;
        const hasBindings = claimOpts?.tools !== undefined || claimOpts?.governance !== undefined ||
          claimOpts?.toolVisibilityStrategy !== undefined || claimOpts?.contextTransform !== undefined;
        const hasLimits = !!claimOpts?.limits && Object.keys(claimOpts.limits).length > 0;
        const attachOnly = requested === undefined && !hasBindings && !hasLimits;
        const claimedAt = Date.now();
        if (!reconnect && existing && attachOnly && ownedMemoryJournal) return activeHandle(existing);
        const snap = await journal.snapshot(runId);
        if (!snap) throw new Error(`Run "${runId}" not found.`);
        if (reconnect) {
          if (!reconnect.inputId || snap.openInputId !== reconnect.inputId || snap.openingPending ||
              recordedParent(snap) !== owner?.runId)
            throw new IdempotencyConflictError(reconnect.inputId, "Cannot reconnect an unrelated opening.");
          if (reconnect.cancelOnly && !snap.terminal && !snap.cancelAccepted)
            throw new Error("Cancellation must be committed before control-only recovery.");
        }
        bindAuthority(snap.authorityId);
        if (!recoveryOrchestrator) await prepareRecovery();
        if (existing) durableControlPlane.retireSuperseded(existing, snap.writerEpoch);
        if (requested !== undefined && requested <= snap.writerEpoch) {
          throw new StaleWriterEpochError(runId, requested, snap.writerEpoch);
        }
        if (snap.terminal) return attachSealed(snap, claimOpts);
        const current = existing && isCurrentWriter(snap, existing.commitChannel.writerEpoch) ? existing : undefined;
        if (current && (attachOnly || reconnect)) return activeHandle(current, snap);
        if (!current) {
          if (!snap.closed && snap.items.length && snap.facts.some(f => f.type === "run_opened") &&
              openingInputIndex(snap, undefined, false) === undefined) {
            openingInputIndex(snap, await journal.read(runId, 0));
          }
          if (!(await isRecoverable(snap))) {
            throw new Error(`Run "${runId}" is awaiting its original open request and cannot yet be resumed.`);
          }
        }
        const waiter = parkedWaiters.get(runId);
        if (!current && !waiter && !snap.closed) requireRunHeader(snap.persistedSpec);
        // Reject invalid local inputs before claiming the writer, even when the
        // previous epoch is live. Catalog identity is checked at the claimed cut.
        const held = current?.spec.limits ?? waiter?.spec.limits;
        const committed = snap.persistedSpec?.limits;
        const limits = narrowLimits(held && committed ? narrowLimits(held, committed) : held ?? committed, claimOpts?.limits);
        const retained = current ?? (waiter?.writerEpoch === snap.writerEpoch ? waiter : undefined);
        const peer = !retained && waiter ? currentPolicy(runId) : undefined;
        const original = retained?.policyGate ?? (peer?.writerEpoch === snap.writerEpoch ? peer.gate : undefined);
        const suppliedGate = claimOpts?.governance?.policyGate ?? (retained ? undefined : options.defaultGovernance?.policyGate);
        const requestedStrategy = snap.persistedSpec?.toolIdentities && !snap.persistedSpec.toolVisibility ? undefined :
          claimOpts?.toolVisibilityStrategy ?? retained?.spec.toolVisibilityStrategy;
        const requestedPolicy = claimPolicy(snap.persistedSpec, original, suppliedGate, claimOpts?.toolVisibilityStrategy?.policyGate);
        const constraints = requestedPolicy || Object.keys(claimOpts?.limits ?? {}).some(k => k !== "maxInputQueueSize") ? {
          limits, policy: requestedPolicy,
          ...(claimOpts?.limits?.deadlineMs !== undefined && limits.deadlineMs !== undefined
            ? { runDeadlineAtMs: claimedAt + Math.max(0, limits.deadlineMs) } : {}),
        } : undefined;
        const capacity = limits.maxInputQueueSize !== (committed?.maxInputQueueSize ?? RUN_LIMITS.maxInputQueueSize)
          ? limits.maxInputQueueSize : undefined;
        // A claim that replaces captured bindings needs the same reconstruction
        // as a peer claim. A pure epoch bump can retain the active attempt.
        const rebind = current && (hasBindings || constraints !== undefined);
        if (rebind) {
          if (ownedMemoryJournal) throw new Error("Rebinding a private live run requires a recoverable journal.");
          requireRunHeader(snap.persistedSpec);
        }
        const bindings = (current && !rebind) || snap.closed ? [] :
          freezeCatalog(claimOpts?.tools ?? current?.spec.tools ?? waiter?.spec.tools ?? options.defaultTools ?? []);
        const wanted = requested ?? snap.writerEpoch + 1;
        if (!Number.isSafeInteger(wanted)) throw new RangeError("A writer epoch must be a safe integer.");
        const claimId = crypto.randomUUID();
        if (current && !rebind) {
          // Serialize with intent and settlement writes. Reusing the live stack
          // is legal only if no other writer took ownership in between.
          await current.commitChannel.runSerialized(async () => {
            const claim = await acquireWriter(runId, snap.writerEpoch, current.commitChannel.version, requested, claimId, capacity, true);
            current.commitChannel.advanceWriterEpoch(claim.writerEpoch);
            if (capacity !== undefined) {
              current.inbox.narrowCapacity(capacity);
              current.spec = Object.freeze({ ...current.spec, limits: { ...current.spec.limits, maxInputQueueSize: capacity } });
            }
            await durableControlPlane.syncActiveRunWithExternalJournalAlreadyLocked(current);
          });
          return activeHandle(current);
        }
        const claim = await acquireWriter(runId, snap.writerEpoch, snap.version, requested, claimId, capacity, false, constraints, owner).catch(async error => {
          if (!waiter || error instanceof StaleWriterEpochError) throw error;
          // Keep the original request identity when the claim reply and its first observations were unavailable.
          const observed = await confirmWriterClaim(runId, snap.version, wanted, claimId, error).catch(() => undefined);
          if (observed) {
            if (observed.snapshot.terminal)
              durableControlPlane.finalizeParkedWaiterOnClosedRun(runId, observed.snapshot.facts, observed.snapshot.version, observed.snapshot.terminal);
            const result = confirmedClaimResult(runId, wanted, requested !== undefined, observed);
            if (result) return result;
          }
          if (!observed || (observed.snapshot.writerEpoch === wanted && !observed.owner)) {
            if (parkedWaiters.get(runId) === waiter) {
              parkedWaiters.delete(runId);
              waiter.rejectTerminal(error);
            }
          }
          throw error;
        });
        if (claim.authorityId !== undefined) bindAuthority(claim.authorityId);
        const claimedEpoch = claim.writerEpoch;
        if (current) durableControlPlane.retireSuperseded(current, claimedEpoch);
        if (waiter && !claim.closed) handoff = { waiter, epoch: claimedEpoch };
        if (claim.closed) {
          const sealed = await journal.snapshot(runId);
          if (sealed?.terminal) return attachSealed(sealed, claimOpts);
        }
        // Retry only authoritative reconstruction of the same confirmed generation. No second claim or tool execution.
        const recover = () => readClaimedRecovery(runId, claimedEpoch);
        const { state: reconstructed, lineage } = await recover().catch(error => {
          if (error instanceof StaleWriterEpochError || error instanceof VersionConflictError) throw error;
          return recover();
        });
        if (reconstructed.closed && reconstructed.terminal) {
          recoveryOrchestrator?.releaseRun(runId);
          return attachSealed(lineage.snap, claimOpts);
        }

        const claimedVersion = reconstructed.version;
        const header = reconstructed.persistedSpec;
        // Callbacks can service an old effect without being eligible for a new declaration or start.
        const identities = header?.toolIdentities;
        const checkpointBindings = new Map(waiter?.jobTools);
        const frozenTools = Object.freeze(bindings.filter(tool => {
          if (!identities || identities[tool.name] === toolIdentity(tool)) return true;
          // A versioned catalog is authoritative, including omissions. An unversioned
          // host may introduce a new binding for a future step within its original
          // policy ceiling. A known name with a changed identity is never a new tool.
          const known = Object.hasOwn(identities, tool.name);
          if (!known && header?.catalogRev === undefined &&
              (header?.allowedTools?.includes(tool.name) ?? header?.policyAuthorityRequired)) return true;
          if (known || tool.reconcile) checkpointBindings.set(tool.name, tool);
          return false;
        }));
        const inputIndex = openingInputIndex(reconstructed, undefined, false);
        const opening = inputIndex === undefined
          ? reconstructed.items.find(item => item.kind === "user_input" && item.commandId === reconstructed.openInputId)
          : reconstructed.items[inputIndex];
        const source: EngineRunSpec = waiter?.spec ?? {
          ...requireRunHeader(header),
          target: deserializeModelTarget(header!.target),
          input: opening?.kind === "user_input" ? opening.parts : [],
        };
        const suppliedTransform = claimOpts?.contextTransform ?? current?.spec.contextTransform ?? waiter?.spec.contextTransform;
        const contextTransform = suppliedTransform && header?.contextTransformId === suppliedTransform.id &&
            header.textActionBinding === textActionBinding(suppliedTransform) ? suppliedTransform : undefined;
        const knownForegroundChildIds = new Set<string>();
        const promotedFact = reconstructed.facts.findLast(f => f.type === "subrun_promoted_to_background");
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

        if (original && promotedFact) ForegroundPolicy.promote(original, promotedFact);
        const policy = bindPolicy({ ...source, tools: frozenTools,
          toolVisibilityStrategy: requestedStrategy }, suppliedGate, header, promotedFact?.allowedTools,
          original, retained?.autoGrantStrategyMetaTools);
        const visibility = await restoreVisibility(recordedVisibility(header), requestedStrategy, policy.policyGate);
        const baseSpec = freezeRunSpecData(
          { ...source, catalogRev: header?.catalogRev ?? source.catalogRev, toolVisibilityStrategy: visibility, contextTransform,
            modelIdleWarnThresholdRatio: warnRatio ?? retained?.spec.modelIdleWarnThresholdRatio },
          typeof source.input === "string" ? [{ type: "text", text: source.input }] : source.input,
          frozenTools, limits,
        );
        const enclosingPromotedFact = lineage.ancestors.at(-1)?.facts.findLast(f => f.type === "subrun_promoted_to_background");

        const promotion = promotedFact ?? enclosingPromotedFact;
        const hydratedDetachedTransferId = promotion?.transferId;
        const currentBudget = waiter && waiter.writerEpoch === snap.writerEpoch &&
          waiter.appliedDetachedTransferId === hydratedDetachedTransferId
          ? waiter.budgetLease : undefined;
        const candidate = reconnect?.cancelOnly ? undefined :
          claimOpts?.governance?.budgetLease ?? current?.budgetLease ?? options.defaultGovernance?.budgetLease;
        const binding = hydratedDetachedTransferId === undefined
          ? matchBudgetAuthority(header?.budgetSpec, candidate) : {};
        const external = hydratedDetachedTransferId === undefined && header?.budgetSpec?.externalAuthorityRequired === true;
        // A waiter can retain the fail-closed placeholder from an earlier unbound claim.
        const reusable = external
          ? matchBudgetAuthority(header?.budgetSpec, currentBudget).lease
          : currentBudget;
        const supplied = external && (claimOpts?.governance?.budgetLease || reconnect?.cancelOnly)
          ? binding.lease : reusable ?? binding.lease;
        const budgetAuthorityMissing = external && !supplied;
        const effectiveBudget = budgetAuthorityMissing
          ? new InMemoryBudgetLease({ hardBudget: true, maxTotalTokens: 0, maxCostMicros: 0 })
          : supplied && (!external || supplied instanceof ExternalBudgetLease) ? supplied
          : (await budgets().hydrateRunBudgetLease({
              runId, snap: lineage.snap, defaultSharedRoot: binding.root, externalPayer: supplied,
            }, lineage)).budgetLease;

        const eventHub = waiter?.eventHub ?? new DualSpeedEventHub(limits);
        // An independent takeover needs its own consumer until terminal readback.
        const { terminalPromise, resolveTerminal, rejectTerminal } = waiter ?? terminalDelivery(
          runId, eventHub, !journal.isDurable && !autoIds.has(runId)
            ? journalResources(journal).retainEphemeral?.(runId) : undefined,
        );
        if (waiter) {
          eventHub.tightenProgressLimits(limits);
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
          listener => durableControlPlane.observeRun(runId, listener),
        );
        commitChannel.restoreCounters({
          version: claimedVersion,
          writerEpoch: claimedEpoch,
          nextSeq: reconstructed.nextSeq,
        });

        const items: CanonicalItem[] = [...reconstructed.items];
        const maxInputQueueSize = limits.maxInputQueueSize ?? RUN_LIMITS.maxInputQueueSize;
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
          ingestDiscoveredToolsFromSettlement(s, restoredDiscoveredTools, baseSpec.toolVisibilityStrategy);
        }

        const ctx: ActiveRunContext = {
          runId,
          inputId: reconstructed.openInputId,
          spec: baseSpec,
          branchId: baseSpec.branchId ?? "main",
          eventHub,
          abortController,
          lockCoordinator: sharedLocks(),
          slotLimiter: new RunExecutionSlots(journalAuthority(journal), runId, limits.maxConcurrentTools),
          policyGate: inheritPolicy(policy.policyGate, promotedFact ? undefined : baseSpec.parentRunId, lineage.ancestors),
          ...(checkpointBindings.size ? { checkpointBindings } : {}),
          autoGrantStrategyMetaTools: policy.autoGrantStrategyMetaTools,
          budgetLease: effectiveBudget,
          preDetachBudgetLeaseByTransferId: new Map(),
          ...(budgetAuthorityMissing ? { budgetAuthorityMissing: true } : {}),
          ...(hydratedDetachedTransferId !== undefined && { appliedDetachedTransferId: hydratedDetachedTransferId }),
          knownForegroundChildIds,
          depth: waiter?.depth ?? baseSpec.subRunDepth ?? 0,
          ...(baseSpec.parentRunId !== undefined ? { parentRunId: baseSpec.parentRunId } : {}),
          projector: new SendViewProjector(inputIndex),
          commitChannel,
          inbox,
          writerLiveness: writerLiveness.forRun(runId),
          discoveredTools: restoredDiscoveredTools,
          trackedContextValues: new Map(items.flatMap(item => item.kind === "context_delta" ? [[item.key, item.value] as const] : [])),
          approvalCalls: new Map(),
          bufferedApprovals: new Map(),
          consumedApprovalIds: new Set(),
          approvalWaiters: new Map(),
          ...driverControl(journal, commitChannel),
          revokedTools: restoredRevokedTools,
          allToolsRevoked: restoredAllToolsRevoked,
          currentStep: reconstructed.currentStep,
          cancelAccepted: restoredCancelAccepted,
          cancelPendingCount: 0,
          cancelPendingWaiters: new Set(),
          deadlineExceeded: false,
          items,
          reportedCalls: new Set(reconstructed.settledFactsByCallKey.keys()),
          settlements: [...reconstructed.settlements],
          unconfirmedEffects: [...reconstructed.unconfirmedEffects],
          totalUsage: reconstructed.totalUsage,
          driverExited: false,
          terminalPromise,
          resolveTerminal,
          rejectTerminal,
        };

        for (const fact of reconstructed.facts) {
          if (fact.type === "approval_requested" && fact.record)
            ctx.approvalCalls.set(fact.ticket.requestId, fact.record.callKey);
        }
        inbox.restore(reconstructed);
        durableControlPlane.restoreApprovals(ctx, reconstructed.bufferedNotifications, reconstructed.consumedNotificationIds);

        durableControlPlane.attachExternalRecordSync(ctx);

        if (promotion) RunExecutionSlots.promote(journal, promotion.runId);
        startDriver(ctx, reconstructed, lineage.ancestors,
          reconnect && knownForegroundChildIds.size ? () => reconnectForeground(ctx, reconstructed.facts, claimOpts?.governance?.budgetLease) : undefined);

        return localRunHandle(ctx, false);
      }).catch(async error => {
        if (handoff) await deliverActivationFailure(runId, handoff, error);
        throw error;
      });
  }

  async function reconnectForeground(parent: ActiveRunContext, facts: readonly FactEvent[], payer?: BudgetLease) {
    await Promise.all([...parent.knownForegroundChildIds].map(async id => {
      const binding = facts.findLast(f => f.type === "subrun_spawned" && f.childRunId === id);
      if (binding?.type !== "subrun_spawned" || !binding.childInputId)
        throw new Error("Missing foreground opening identity.");
      const child = await journal.snapshot(id);
      if (!child || child.openInputId !== binding.childInputId || recordedParent(child) !== parent.runId)
        throw new Error("Inconsistent foreground opening.");
      if (child.terminal || child.facts.some(f => f.type === "subrun_promoted_to_background")) return;
      if (parent.cancelAccepted) {
        const result = await durableControlPlane.cancelForegroundChild(
          parent.runId, id, parent.cancelReason ?? "Parent cancelled", parent.commitChannel.writerEpoch,
        );
        if (result !== "cancelled") return;
      }
      if (activeRuns.has(id)) return;
      try {
        // The live parent supplies the outer policy. The child's own accepted
        // tools, prompt, limits and policy ceiling come from its opening.
        await resumeRun(id, {
          tools: parent.spec.tools, ...(payer && { governance: { budgetLease: payer } }),
          reconnect: { inputId: binding.childInputId, cancelOnly: parent.cancelAccepted },
        }, parent);
      } catch (error) {
        const latest = await journal.snapshot(parent.runId);
        if (!latest || childMembership(latest.facts).get(id) !== "detached") throw error;
      }
    }));
  }

  const surface: EngineControlSurface = {
    open: (runId,spec,inputId) => openRunHandle(runId,spec,inputId),

    async run(spec: EngineRunSpec): Promise<RunTerminal> {
      const autoId = `run-${crypto.randomUUID()}`;
      if (!journal.isDurable) autoIds.set(autoId, undefined);
      try {
        const handle = await openRunHandle(autoId, spec, `input-${autoId}`, undefined, !!ownedMemoryJournal);
        return await handle.waitForTerminal();
      } finally {
        const drop = autoIds.get(autoId);
        if (autoIds.delete(autoId)) await withRunControlLock(autoId, async () => {
          completedAutoIds.set(autoId, drop);
        });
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
      if (!sharedJournal && !recoveryOrchestrator && (frozenCommand.type === "writer_termination_proof" ||
          frozenCommand.type === "late_reconciliation_receipt" || frozenCommand.type === "external_job_result")) await prepareRecovery();
      return durableControlPlane.submitCommand(runId, commandId, frozenCommand, digest,
        sharedJournal && !recoveryOrchestrator ? prepareColdControl : undefined);
    },

    resume: (id, opts) => resumeRun(id, opts),

    async scanRunnable(nowMs = Date.now(), cursor = 0) {
      if (sharedJournal) budgetCoordinator?.closeExpiredUnreconciled(nowMs);
      const merged = new Set<string>();
      if (!journal.scanRunnable) {
        for (const ctx of activeRuns.values()) {
          if (ctx.commitChannel.closed || ctx.closingTerminalParams !== undefined) continue;
          if (options.journal) {
            const snap = await journal.snapshot(ctx.runId);
            if (!isCurrentWriter(snap, ctx.commitChannel.writerEpoch)) continue;
          }
          merged.add(ctx.runId);
        }
        for (const waiter of parkedWaiters.values()) {
          if (activeRuns.has(waiter.runId)) continue;
          const snap = await journal.snapshot(waiter.runId);
          if (!snap?.parked || !isCurrentWriter(snap, waiter.writerEpoch)) continue;
          const at = await durableControlPlane.parkedWakeAt(snap, waiter);
          if (at !== null && at <= nowMs) merged.add(waiter.runId);
          else for (const id of waiter.waitingFor ?? []) {
            if ((await journal.snapshot(id))?.terminal) { merged.add(waiter.runId); break; }
          }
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
        if (ownedMemoryJournal) {
          if (!activeRuns.get(runId)?.retainDeadline) return local;
          return {
            [Symbol.asyncIterator]() {
              const iter = local[Symbol.asyncIterator]();
              return {
                next: () => waitLocally(runId, hub, iter.next()),
                return: () => iter.return!(),
              };
            },
          };
        }
        return {
          [Symbol.asyncIterator]() {
            const iter = local[Symbol.asyncIterator]();
            let offset = Math.max(0, Math.floor(cursor));
            let finalCut: readonly FactEvent[] | undefined;
            let release: (() => void) | undefined;
            return serializeObservation({
              async next() {
                if (!release) {
                  release = durableControlPlane.followCommittedResult(runId, reader);
                  const snap = await journal.snapshot(runId);
                  if (snap) hub.catchUpAuthoritativeFacts(snap.facts, snap.version);
                }
                if (!finalCut) {
                  const item = await iter.next();
                  if (!item.done) {
                    offset = item.value.cursor;
                    return item;
                  }
                  // A proof can land after a peer sealed the run. Drain one authoritative final cut.
                  if (!finalCut)
                    finalCut = await withRunControlLock(runId, async () => (await journal.snapshot(runId))?.facts ?? []);
                }
                if (offset >= finalCut.length) return { done: true, value: undefined };
                const event = finalCut[offset++]!;
                return { done: false, value: { cursor: offset, event } };
              },
              return() {
                finalCut = [];
                release?.();
                return iter.return!();
              },
            });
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
          return serializeObservation({
            next: () => events.next(),
            return: () => {
              stop.abort();
              return events.return(undefined);
            },
          });
        },
      };
    },

    updateToolCatalog(
      runId: string,
      tools: readonly EngineToolSpec[],
      catalogRev: string,
    ): void | Promise<void> {
      const frozenTools = freezeCatalog(tools);
      const run = activeRuns.get(runId) ?? parkedWaiters.get(runId);
      if (!run || ("commitChannel" in run && (run.commitChannel.closed || run.closingTerminalParams))) return;
      const replace = () => {
        run.spec = Object.freeze({ ...run.spec, tools: frozenTools, catalogRev });
      };
      if (!sharedJournal) return replace();
      const entry = { kind: "tool_catalog" as const, catalogRev, toolIdentities: catalogIdentities(frozenTools),
        toolVersions: catalogVersions(frozenTools), confirmOutcome: true as const };
      // Queue synchronously so dispatch, parking and terminal commits drain a failed write first.
      if ("commitChannel" in run) replace();
      const confirmed = "commitChannel" in run ? run.commitChannel.commitKnownOutcome([entry]).then(() => undefined)
        : withRunControlLock(runId, async () => {
          const snap = await journal.snapshot(runId);
          if (!snap || parkedWaiters.get(runId) !== run || !isCurrentWriter(snap, run.writerEpoch)) {
            throw new StaleWriterEpochError(runId, run.writerEpoch, snap?.writerEpoch ?? -1);
          }
          const channel = new RunCommitChannel(runId, journal, run.writerEpoch, snap.version, run.eventHub,
            fn => withRunControlLock(runId, fn));
          await channel.commitEntries([entry], { onCommitted: replace });
        });
      // Legacy callers ignore the return value. An awaiting caller still receives the original rejection.
      void confirmed.catch(() => undefined);
      return confirmed;
    },

    spawnSubRun: (parentId, spec, inputId) => spawnSubRun(parentId, spec, inputId),

    async detachSubRun(req: DetachSubRunRequest): Promise<DetachSubRunReceipt> {
      req = { ...req, backgroundLimits: req.backgroundLimits && deepCloneAndFreeze(req.backgroundLimits) };
      if (!runTree) await prepareCoordination();
      const unverifiedDefaultBudgetLease = options.defaultGovernance?.budgetLease;
      const receipt = await tree().detachSubRun({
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
            syncCommittedVersion: (newVersion: number, fact: FactEvent) => {
              releaseForeground(p, req.childRunId);
              p.commitChannel.syncExternalCommit(newVersion, [fact]);
            },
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
            syncCommittedVersion: (newVersion, fact, committed) => {
              c.commitChannel.syncExternalCommit(newVersion, [fact]);
              if (committed) syncCommittedDeadline(c, committed);
              ForegroundPolicy.promote(c.policyGate, fact);
            },
            reconcileExternalSnapshot: (snap: JournalRunSnapshot) =>
              durableControlPlane.syncActiveRunWithExternalJournalAlreadyLocked(c, snap),
            applyDetachedBudgetLease: (lease, transferId) => {
              const bound = budgets().applyTransfer(c, { budgetLease: lease, enclosingTransferId: transferId },
                tree().getSubRunLink(c.runId));
              rehomeForegroundDescendants(c.runId, bound, transferId);
            },
          };
        },
        onParkedChildDetached: (lease, fact, childSnap) => {
          const transferId =
            fact.type === "subrun_promoted_to_background" ? fact.transferId : undefined;
          const w = parkedWaiters.get(req.childRunId);
          if (w) {
            ForegroundPolicy.promote(w.policyGate, fact);
            if (w.writerEpoch === childSnap?.writerEpoch)
              lease = budgets().applyTransfer(w, { budgetLease: lease, enclosingTransferId: transferId },
                tree().getSubRunLink(req.childRunId));
            if (childSnap) w.eventHub.catchUpAuthoritativeFacts(childSnap.facts, fact.version - 1);
            w.eventHub.publishFact(fact);
          }
          rehomeForegroundDescendants(req.childRunId, lease, transferId);
        },
      });
      if (receipt.detached) {
        activeRuns.get(receipt.childRunId)?.foregroundEnd?.abort();
        RunExecutionSlots.promote(journal, receipt.childRunId);
        const parked = parkedWaiters.get(receipt.childRunId);
        if (parked) durableControlPlane.scheduleParkWake(receipt.childRunId, parked.writerEpoch);
      }
      return receipt;
    },

    getActiveDriverCount(): number {
      return activeDrivers.size;
    },
  };

  async function spawnSubRun(
    parentRunId: string, subSpec: SubRunSpec, inputId: string,
    delegation?: { readonly writerEpoch: number; readonly callKey: string; readonly scope: ForegroundScope },
  ): Promise<RunHandle> {
    if (subSpec.runId === parentRunId) throw new Error("A run cannot spawn itself.");
    if (subSpec.budgetSlice !== undefined) subSpec = { ...subSpec, budgetSlice: freezeBudgetSlice(subSpec.budgetSlice) };
    if (!journal.commitMultiRun)
      throw new Error("Sub-run creation requires an atomic multi-run journal.");
    const prepared = await withRunControlLock(parentRunId, async () => {
      const pending = runTree?.pendingSpawn(parentRunId, subSpec.runId);
      if (pending) return { pending };
      const parent = activeRuns.get(parentRunId);
      if (delegation && parent && delegation.writerEpoch !== parent.commitChannel.writerEpoch)
        throw new StaleWriterEpochError(parentRunId, delegation.writerEpoch, parent.commitChannel.writerEpoch);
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
      if (!runTree) await prepareCoordination();
      const parentAccessor = {
        runId: parent.runId,
        knownForegroundChildIds: parent.knownForegroundChildIds,
        unconfirmedEffects: parent.unconfirmedEffects,
        depth: parent.depth,
        get spec() { return parent.spec; },
        limits: parent.spec.limits,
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
        if (parentSnap) bindAuthority(parentSnap.authorityId);
        if (
          !parentSnap ||
          parentSnap.closed ||
          parentSnap.cancelAccepted ||
          parentSnap.writerEpoch !== parent.commitChannel.writerEpoch
        ) {
          throw new Error("The parent cannot reserve a foreground child.");
        }
        await durableControlPlane.syncActiveRunWithExternalJournalAlreadyLocked(parent, parentSnap);
      }
      const reservation = await tree().reserveSpawnSlot(parentAccessor, subSpec.runId);
      try {
        const priorChild = subSpec.contextMode === "fork_prefix" && subSpec.allowForkPrefix
          ? await journal.snapshot(subSpec.runId) : undefined;
        const originalPrefix = priorChild && priorChild.openInputId === inputId &&
          recordedParent(priorChild) === parentRunId
          ? openingHistory(priorChild) ?? (priorChild.closed ? [] : undefined) : undefined;
        if (priorChild?.openingPending && originalPrefix === undefined && priorChild.openInputId === inputId)
          throw new Error("The original child opening does not contain a verifiable fork prefix.");
        const built = tree().buildChildRunSpec({
          parent: parentAccessor,
          subSpec,
          nextDepth: reservation.nextDepth,
          originalPrefix,
          delegateScope: delegation?.scope,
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
      return spawnSubRun(parentRunId, subSpec, inputId, delegation);
    }
    const {
      parent,
      parentAccessor,
      reservation,
      childRunSpec,
      childLease,
      contextMode,
    } = prepared;
    try {
      let observe = false;
      const handle = await openRunHandle(
        subSpec.runId,
        childRunSpec,
        inputId,
        async (request, verify) => {
          return withOrderedRunLocks([parentRunId, subSpec.runId], async () => {
            if (delegation && parent.commitChannel.writerEpoch !== delegation.writerEpoch)
              throw new StaleWriterEpochError(parentRunId, delegation.writerEpoch, parent.commitChannel.writerEpoch);
            const binding = await tree().commitForegroundCreation(
              parentAccessor,
              { ...request, runId: subSpec.runId },
              { depth: reservation.nextDepth, contextMode, ...(delegation ? { parentCallKey: delegation.callKey } : {}) },
              () =>
                Boolean(
                  reservation.isParentStopping() ||
                    activeRuns.get(parentRunId) !== parent ||
                    parent.cancelAccepted ||
                    parent.deadlineExceeded ||
                    parent.closingTerminalParams,
                ),
              verify,
            );
            observe = binding.observe;
            reservation.markCommitted();
            return binding.created
              ? { created: true, version: request.initialEntries?.length ?? 0, writerEpoch: request.writerEpoch, initialEntriesCommitted: true }
              : undefined;
          });
        },
        false,
        { contextMode, ...(subSpec.policyGate ? { policy: policyDeclaration(subSpec.policyGate, true) } : {}),
          ...(subSpec.allowedTools ? { allowedTools: [...new Set(subSpec.allowedTools)].sort() } : {}),
          ...(subSpec.budgetSlice ? { budgetSlice: subSpec.budgetSlice } : {}) },
        parent.commitChannel.writerEpoch,
      );
      const activeLink = tree().getSubRunLink(subSpec.runId);
      if (!observe || !parent.knownForegroundChildIds.has(subSpec.runId) || activeLink?.parentRunId === parentRunId) return handle;
      // A committed opening may return after its parent's bounded drain has already ended.
      if (!parent.commitChannel.closed && !parent.driverExited && activeRuns.get(parentRunId) === parent) tree().registerForegroundChild(
        {
          parentRunId: parent.runId,
          childRunId: subSpec.runId,
          depth: reservation.nextDepth,
          childLease,
          ...(subSpec.budgetSlice ? { ownBudgetSlice: subSpec.budgetSlice } : {}),
          observation: durableControlPlane.observeChild(subSpec.runId),
          detached: false,
        },
        { runId: parent.runId, knownForegroundChildIds: parent.knownForegroundChildIds, unconfirmedEffects: parent.unconfirmedEffects },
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
        await durableControlPlane.cancelForegroundChild(parentRunId, subSpec.runId, stopReason,
          parent.commitChannel.writerEpoch).catch(() => undefined);
      }
      return handle;
    } catch (error) {
      if (delegation && parent.knownForegroundChildIds.has(subSpec.runId) &&
          !(error instanceof StaleWriterEpochError || error instanceof IdempotencyConflictError || error instanceof JournalOperationFailure)) {
        throw new JournalOperationFailure(error);
      }
      throw error;
    } finally {
      reservation.releaseReservation();
    }
  }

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
