import { codeModeMaxCalls } from "./code-mode-identity.js";
import {
  addNormalizedUsage,
  assistantTurnText,
  emptyNormalizedUsage,
  encodeNotificationSlotKey,
  getNotificationSlotRawId,
  type ApprovalTicketSpec,
  type ArtifactSpillPort,
  type AssistantTurnItem,
  type CanonicalItem,
  type DurabilityRequiredReason,
  type DurableInFlightTurnState,
  type DurableNestedBatchContinuation,
  type DurableParkedApprovalRecord,
  type DurableParkedDependentCallRecord,
  type DurableParkedExternalJobRecord,
  type DurableParkedRunState,
  type DurablePendingTerminalAfterTurn,
  type EngineRunSpec,
  type EngineToolSpec,
  type FactEvent,
  type FrozenStepToolSnapshot,
  type InputPart,
  type JournalPort,
  type AdmitStart,
  ExecutionStartRefusedError,
  type JournalRecord,
  type JournalRunSnapshot,
  type ModelTargetDescriptor,
  type NestedBatchItemResult,
  type NestedToolInvocationOutcome,
  type NestedBatchPlan,
  type ToolNestedBatchOutcome,
  type NormalizedResourceKey,
  type NormalizedTokenUsage,
  type NotificationSlotTarget,
  type PersistedBudgetIntentRecord,
  type PersistedBudgetSpec,
  type PersistedRunSpecHeader,
  type PolicyGate,
  type ReconcileResult,
  type RunTerminal,
  type ToolCallItem,
  type ToolCompletedOutcome,
  type ToolAcceptedOutcome,
  type ToolEffectClass,
  type ToolExecutionOutcome,
  type ToolSettlementItem,
  type UnconfirmedEffectRecord,
} from "./contracts.js";
import {
  applyJournalEntriesToState,
  createInitialReducedRunState,
  hasVerifiedWriterStop,
  readRunJournalView,
  snapshotOnlyNotifications,
  projectOpening,
  itemsAfterOpening,
  writersStopped,
} from "./journal-state-reducer.js";
import { resourceKeySetsOverlap, type ResourceLockCoordinator, type ResourceLockLease } from "./resource-lock.js";
import { validateToolArgsObject } from "./schema-validator.js";
import {
  applyCallTerminateBinding,
  bindInspectedResourceVersionToTicket,
  buildNestedBatchWrapperSettlement,
  computeArgsDigest,
  computeFrozenToolSnapshot,
  enforceToolMaxOutputBytes,
  limitSettlementOutput,
  evaluatePostAcquirePolicy,
  extractSettlementText,
  isApprovalTicketExpired,
  isNotStartedErrorFlag,
  resolveToolTargetResources,
  revalidateEditedApprovalArgs,
  runBoundedToolExecution,
  sameNormalizedResourceKeySet,
  toNestedBatchItemResult,
  verifyExpectedResourceVersionPrecondition,
  verifyLiveToolIntegrity,
} from "./tool-invocation-pipeline.js";
import {
  BoundedToolAbortError,
  type RunWriterLivenessGuard,
  type WriterLivenessTracker,
} from "./writer-liveness.js";

export { computeFrozenToolSnapshot };

export interface ReconstructedDispatchIntent {
  readonly dispatchPermit?: string;
  readonly dispatchVersion?: number;
  readonly batchPlan?: NestedBatchPlan;
  readonly incrementalBatchPlan?: true;
  readonly callKey: string;
  readonly providerCallId: string;
  readonly sourceIndex: number;
  readonly toolName: string;
  readonly toolVersion?: string;
  readonly effectClass: ToolEffectClass;
  readonly effectIdempotencyKey: string;
  readonly argsDigest: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly expectedResourceVersion?: string;
  readonly targetResources: readonly NormalizedResourceKey[];
  readonly conflictDomain: string;
  readonly writerEpoch: number;
  readonly isMetaWrapper?: boolean;
  readonly terminateAfterCall?: boolean;
  jobId?: string;
  effectOutcome: "pending" | "committed" | "failed" | "uncertain";
  writerLiveness: "alive" | "terminated_verified";
  finalCommitEpochFenced?: boolean;
  settledSnapshot?: ToolSettlementItem;
  recoveryAttemptCount: number;
}

export interface ReconstructedQueuedInput {
  readonly commandId: string;
  readonly seq: number;
  readonly kind: "append_input" | "steer";
  readonly parts: readonly InputPart[];
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly digest?: string;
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
  readonly lastAssistantText: string;
  readonly currentStep: number;
  readonly nextSeq: number;
  readonly parkedState: DurableParkedRunState | null;
  readonly inFlightTurn: DurableInFlightTurnState | null;
  readonly pendingTerminalAfterTurn: DurablePendingTerminalAfterTurn | null;
  readonly allIntentsByCallKey: ReadonlyMap<string, ReconstructedDispatchIntent>;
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
  readonly forbiddenEffectKeys: Set<string>;
  readonly unconsumedAcceptedInputs: readonly ReconstructedQueuedInput[];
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

function recordedParent(intents: ReadonlyMap<string, ReconstructedDispatchIntent>, call: {
  callKey: string;
  providerCallId: string;
  sourceIndex?: number;
}): ReconstructedDispatchIntent | undefined {
  const suffix = /:(?:item|nested):[0-9]+$/u.exec(call.callKey);
  if (!suffix) return undefined;
  const parent = intents.get(call.callKey.slice(0, suffix.index));
  if (
    parent &&
    (call.sourceIndex === undefined || call.sourceIndex === parent.sourceIndex) &&
    call.providerCallId === parent.providerCallId + suffix[0]
  )
    return parent;
  return undefined;
}

interface RecoveredExecutionScope {
  readonly hasPriorChild?: boolean;
  readonly slots?: import("./resource-lock.js").ExecutionSlotLimiter;
  readonly bindParent?: () => import("./tool-invocation-pipeline.js").ParentToolDelegation | undefined;
}

const DEFAULT_RECONCILE_TIMEOUT_MS = 3_000;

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
  readonly liveLocalWriterKeys: Set<string>;
}

const sharedCoordinatorRegistries = new WeakMap<
  ResourceLockCoordinator,
  Map<string, SharedReconstructedLockRegistry>
>();

function getSharedLockRegistry(
  coordinator: ResourceLockCoordinator,
  authorityKey: string,
): SharedReconstructedLockRegistry {
  let byAuthority = sharedCoordinatorRegistries.get(coordinator);
  if (!byAuthority) {
    byAuthority = new Map();
    sharedCoordinatorRegistries.set(coordinator, byAuthority);
  }
  let reg = byAuthority.get(authorityKey);
  if (!reg) {
    reg = {
      inFlightDomains: new Map(),
      acquiringWriterKeys: new Set(),
      heldLocksByWriterKey: new Map(),
      liveLocalWriterKeys: new Set(),
    };
    byAuthority.set(authorityKey, reg);
  }
  return reg;
}

export class DurableRecoveryOrchestrator {
  readonly admitStart: AdmitStart | undefined;
  private readonly forbiddenByRun = new Map<string, Set<string>>();
  private readonly authorityKey: string;
  private readonly registry: SharedReconstructedLockRegistry;

  constructor(
    private readonly journal: JournalPort,
    private readonly lockCoordinator: ResourceLockCoordinator,
    private readonly writerLiveness: WriterLivenessTracker,
    private readonly watchWriter?: (runId: string) => void,
  ) {
    this.admitStart = journal.admitStart?.bind(journal);
    this.authorityKey = journal.authorityId ?? "default-journal";
    this.registry = getSharedLockRegistry(lockCoordinator, this.authorityKey);
  }

  isEffectKeyForbidden(runId: string, key: string): boolean {
    return this.forbiddenByRun.get(runId)?.has(key) ?? false;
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
    this.registry.liveLocalWriterKeys.add(`${runId}::${callKey}`);
  }

  unmarkLocalWriterActive(runId: string, callKey: string): void {
    this.registry.liveLocalWriterKeys.delete(`${runId}::${callKey}`);
  }

  releaseVerifiedWriterLock(runId: string, callKey: string, jobId?: string, dispatchPermit?: string, dispatchVersion?: number): void {
    const holder = this.registry.heldLocksByWriterKey.get(runId + "::" + callKey);
    const proof = { callKey, jobId, dispatchPermit, dispatchVersion };
    holder?.tracker.markWriterTerminated(runId, proof);
    if (holder?.tracker !== this.writerLiveness) this.writerLiveness.markWriterTerminated(runId, proof);
  }

  private retainWriterLease(runId: string, callKey: string, conflictDomain: string, jobId: string | undefined, lease: ResourceLockLease): void {
    const key = runId + "::" + callKey;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (this.registry.heldLocksByWriterKey.get(key)?.release === release) this.registry.heldLocksByWriterKey.delete(key);
      lease.release();
    };
    this.registry.heldLocksByWriterKey.set(key, { release, lease, tracker: this.writerLiveness, runId, callKey, conflictDomain, targets: lease.keys, ...(jobId ? { jobId } : {}) });
    if (this.writerLiveness.registerLiveWriterLock(runId, callKey, release, jobId)) release();
    else this.watchWriter?.(runId);
  }

  private async withReplayResource(
    runId: string,
    intent: ReconstructedDispatchIntent,
    readOnly: boolean,
    signal: AbortSignal,
    scope: RecoveredExecutionScope | undefined,
    confirmedUnstarted: boolean,
    blocked: () => ReconciledIntentResolution,
    execute: (lease: ResourceLockLease | undefined) => Promise<ReconciledIntentResolution>,
  ): Promise<ReconciledIntentResolution> {
    const key = runId + "::" + intent.callKey;
    let releaseSlot: (() => void) | undefined;
    let acquired: ResourceLockLease | undefined;
    let transferred = false;
    if (confirmedUnstarted) {
      this.markLocalWriterActive(runId, intent.callKey);
      this.releaseVerifiedWriterLock(runId, intent.callKey, intent.jobId, intent.dispatchPermit);
    }
    try {
      await this.ensureDomainLocksReconstructed(intent.conflictDomain);
      const held = this.registry.heldLocksByWriterKey.get(key);
      if (
        held &&
        (confirmedUnstarted ||
          !sameNormalizedResourceKeySet(held.lease.keys, intent.targetResources) ||
          [...this.registry.heldLocksByWriterKey.entries()].some(
            ([other, holder]) =>
              other !== key && resourceKeySetsOverlap(holder.targets, intent.targetResources),
          ))
      )
        return blocked();
      if (held) {
        acquired = this.lockCoordinator.retain(held.lease);
        releaseSlot = await scope?.slots?.acquire(signal);
      } else {
        acquired = await this.lockCoordinator.acquire(
          intent.targetResources,
          readOnly ? "read" : "write",
          signal,
          scope?.slots
            ? {
                execution: {
                  slots: scope.slots,
                  granted: (release) => {
                    releaseSlot = release;
                  },
                },
              }
            : undefined,
        );
        if (scope?.slots && !releaseSlot)
          throw new ExecutionStartRefusedError(
            "execution_slot_unavailable",
            "denied",
            "The coordinator did not grant execution capacity.",
          );
      }
      const resolution = await execute(acquired);
      if (
        acquired &&
        !readOnly &&
        (this.writerLiveness.hasOutstandingPredecessor(runId, intent.callKey) ||
          (!resolution.writerVerifiedStopped && !resolution.finalCommitEpochFenced && (resolution.parkedJob || resolution.unconfirmed)))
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
      return resolution;
    } finally {
      if (!transferred) acquired?.release();
      releaseSlot?.();
      if (confirmedUnstarted) this.unmarkLocalWriterActive(runId, intent.callKey);
    }
  }

  private async recheckHolders(
    holders: readonly { runId: string; callKey: string; jobId?: string }[],
    observed?: JournalRunSnapshot,
  ): Promise<void> {
    const reduced = new Map<string, ReturnType<typeof createInitialReducedRunState>>();
    for (const holder of holders) {
      const { runId, callKey, jobId } = holder;
      const writerKey = runId + "::" + callKey;
      const registered = this.registry.heldLocksByWriterKey.get(writerKey);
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
            if (writersStopped(projectedWriter) && this.registry.heldLocksByWriterKey.get(writerKey) === registered) finish();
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
      if (stopped && this.registry.heldLocksByWriterKey.get(writerKey) === registered) {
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
    const coHolderGroup = `reconstructed:${this.authorityKey}`;
    for (const entry of entries) {
      if (entry.finalCommitEpochFenced === true) continue;
      if (
        conflictDomain !== "*" &&
        entry.conflictDomain !== conflictDomain &&
        entry.conflictDomain !== "*"
      ) {
        continue;
      }
      const writerKey = `${entry.runId}::${entry.callKey}`;
      activeWriterKeys.add(writerKey);
      if (
        this.registry.heldLocksByWriterKey.has(writerKey) ||
        this.registry.acquiringWriterKeys.has(writerKey) ||
        this.registry.liveLocalWriterKeys.has(writerKey) ||
        this.writerLiveness.hasActiveHolder(entry.runId, entry.callKey)
      ) {
        continue;
      }

      this.registry.acquiringWriterKeys.add(writerKey);
      try {
        const lease = await this.lockCoordinator.acquire(
          entry.targetResources,
          "write",
          undefined,
          { coHolderGroup },
        );
        if (entry.writerScope) this.writerLiveness.restoreWriter(entry.runId, entry.callKey, entry.writerScope);
        this.retainWriterLease(entry.runId, entry.callKey, entry.conflictDomain, entry.jobId, lease);
      } finally {
        this.registry.acquiringWriterKeys.delete(writerKey);
      }
    }

    const candidates = new Map<string,{runId:string;callKey:string;jobId?:string}>();
    for (const [key,holder] of this.registry.heldLocksByWriterKey) {
      if (!activeWriterKeys.has(key) && (conflictDomain === "*" || holder.conflictDomain === "*" || holder.conflictDomain === conflictDomain)) {
        candidates.set(key,holder);
      }
    }
    for (const holder of this.writerLiveness.listActiveHolders()) {
      const key = holder.runId+"::"+holder.callKey;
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
    const view = await readRunJournalView(this.journal, runId);
    if (!view) return undefined;
    const { snapshot: snap, records } = view;

    const items: CanonicalItem[] = [...snap.items];
    const { index: openingIndex, normalizedFacts } = projectOpening(snap, records);
    const facts = normalizedFacts ?? [...snap.facts];
    const settlements: ToolSettlementItem[] = [];
    const canonicalSettledCallKeys = new Set<string>();
    const settledCallKeys = new Set<string>();
    const settledFactsByCallKey = new Map<string, ToolSettlementItem>();
    const dispatchedFactsByCallKey = new Map<
      string,
      Extract<FactEvent, { readonly type: "tool_dispatched" }>
    >();
    const seenUserInputCommandIds = new Set<string>();
    const unconfirmedEffects: UnconfirmedEffectRecord[] = [];
    const unconfirmedKeys = new Set<string>();
    let totalUsage: NormalizedTokenUsage = emptyNormalizedUsage();
    let lastAssistantText = "";
    let currentStep = 0;
    let maxSeq = openingIndex !== undefined ? items[openingIndex]!.seq : 0;

    for (const item of itemsAfterOpening(items, openingIndex)) {
      if (item.seq > maxSeq) maxSeq = item.seq;
      if (item.kind === "user_input") {
        seenUserInputCommandIds.add(item.commandId);
      } else if (item.kind === "assistant_turn") {
        currentStep += 1;
        if (item.usage) {
          totalUsage = addNormalizedUsage(totalUsage, item.usage);
        }
        const text = assistantTurnText(item.blocks);
        if (text) lastAssistantText = text;
      } else if (item.kind === "tool_settlement") {
        settlements.push(item);
        canonicalSettledCallKeys.add(item.callKey);
        settledCallKeys.add(item.callKey);
      }
    }

    for (const fact of facts) {
      if (fact.seq > maxSeq) maxSeq = fact.seq;
      if (fact.type === "tool_dispatched") {
        dispatchedFactsByCallKey.set(fact.callKey, fact);
      } else if (fact.type === "tool_settled") {
        settledFactsByCallKey.set(fact.settlement.callKey, fact.settlement);
        settledCallKeys.add(fact.settlement.callKey);
      }
    }

    const reduced = createInitialReducedRunState({
      runId,
      inputId: snap.openInputId ?? runId,
      payloadDigest: "",
      writerEpoch: snap.writerEpoch,
      ...(snap.persistedSpec ? { persistedSpec: snap.persistedSpec } : {}),
      freezeSpec: false,
    });
    reduced.inFlightTurn = snap.inFlightTurn ?? null;
    reduced.pendingTerminalAfterTurn = snap.pendingTerminalAfterTurn ?? null;
    reduced.revokedTools = [...(snap.revokedTools ?? [])];
    reduced.allToolsRevoked = snap.allToolsRevoked === true;
    reduced.forbiddenEffectKeys = [...(snap.forbiddenEffectKeys ?? [])];
    reduced.notificationSlotByCommandId = { ...(snap.notificationSlotByCommandId ?? {}) };

    for (const fact of facts) {
      if (fact.type === "permission_revoked") {
        if (fact.toolName) {
          if (!reduced.revokedTools.includes(fact.toolName)) {
            reduced.revokedTools.push(fact.toolName);
          }
        } else {
          reduced.allToolsRevoked = true;
        }
      }
    }

    for (const { key, slotKey, entry } of snapshotOnlyNotifications(snap, records)) {
      reduced.bufferedNotifications[slotKey] = {
        requestId: key,
        ...(entry.commandId ? { commandId: entry.commandId } : {}),
        payload: entry.payload,
        version: entry.version ?? 0,
      };
      if (entry.commandId) {
        reduced.notificationSlotByCommandId[entry.commandId] = slotKey;
      }
    }

    for (const rec of records) {
      reduced.version = rec.version - 1;
      applyJournalEntriesToState(reduced, rec.writerEpoch, [rec.entry], {
        nowMs: rec.timestampMs,
        cloneAndFreezeEntries: false,
        storeRecords: false,
        skipItemsAndFactsPush: true,
        openingInputSeq: openingIndex !== undefined ? items[openingIndex]!.seq : undefined,
      });
    }

    for (const [callKey, writer] of Object.entries(snap.recoveredWriters ?? {})) {
      const current = reduced.intentStates[callKey];
      if (current) {
        current.writerLiveness = writer.writerLiveness;
        current.priorWriter = writer.priorWriter;
      }
    }
    const forbiddenEffectKeys = new Set<string>(reduced.forbiddenEffectKeys);
    for (const fk of forbiddenEffectKeys) {
      this.forbidEffectKey(runId, fk);
    }

    const intentsByCallKey = new Map<string, ReconstructedDispatchIntent>();
    for (const [ck, st] of Object.entries(reduced.intentStates)) {
      intentsByCallKey.set(ck, {
        callKey: st.callKey,
        dispatchPermit: st.dispatchPermit,
        dispatchVersion: st.dispatchVersion,
        providerCallId: st.providerCallId ?? st.callKey,
        sourceIndex: st.sourceIndex ?? 0,
        toolName: st.toolName,
        ...(st.toolVersion ? { toolVersion: st.toolVersion } : {}),
        effectClass: st.effectClass,
        effectIdempotencyKey: st.effectIdempotencyKey,
        argsDigest: st.argsDigest,
        args: st.args ?? {},
        ...(st.expectedResourceVersion !== undefined
          ? { expectedResourceVersion: st.expectedResourceVersion }
          : {}),
        targetResources: st.targetResources,
        conflictDomain: st.conflictDomain,
        writerEpoch: st.writerEpoch,
        ...(st.isMetaWrapper ? { isMetaWrapper: true } : {}),
        ...(st.terminateAfterCall ? { terminateAfterCall: true } : {}),
        ...(st.jobId ? { jobId: st.jobId } : {}),
        effectOutcome: st.effectOutcome,
        writerLiveness: st.writerLiveness,
        ...(st.finalCommitEpochFenced !== undefined
          ? { finalCommitEpochFenced: st.finalCommitEpochFenced }
          : {}),
        ...(st.batchPlan ? { batchPlan: st.batchPlan, incrementalBatchPlan:st.incrementalBatchPlan } : {}),
        ...(st.settledSnapshot ? { settledSnapshot: st.settledSnapshot } : {}),
        recoveryAttemptCount: st.recoveryAttemptCount,
      });
    }

    const parkedState = reduced.parkedState;
    const inFlightTurn = reduced.inFlightTurn ?? null;
    let pendingTerminalAfterTurn = reduced.pendingTerminalAfterTurn ?? null;

    if (parkedState) {
      if (parkedState.step > currentStep) {
        currentStep = parkedState.step;
      }
      if (parkedState.lastAssistantText.length > 0) {
        lastAssistantText = parkedState.lastAssistantText;
      }
      if (parkedState.usage) {
        totalUsage = addNormalizedUsage(totalUsage, parkedState.usage);
      }
      for (const s of parkedState.completedSettlements) {
        settledCallKeys.add(s.callKey);
      }
      for (const app of parkedState.pendingApprovals) {
        const cont = app.nestedBatchContinuation;
        if (cont) {
          for (let k = 0; k < cont.priorResults.length; k++) {
            settledCallKeys.add(`${cont.batchCallKey}:nested:${k}`);
            settledCallKeys.add(`${cont.batchCallKey}:item:${k}`);
          }
        }
      }
      for (const job of parkedState.pendingExternalJobs) {
        const cont = job.nestedBatchContinuation;
        if (cont) {
          for (let k = 0; k < cont.priorResults.length; k++) {
            settledCallKeys.add(`${cont.batchCallKey}:nested:${k}`);
            settledCallKeys.add(`${cont.batchCallKey}:item:${k}`);
          }
        }
      }
      for (const u of parkedState.unconfirmedEffects) {
        if (!unconfirmedKeys.has(u.callKey)) {
          unconfirmedKeys.add(u.callKey);
          unconfirmedEffects.push(u);
          forbiddenEffectKeys.add(u.effectIdempotencyKey);
          this.forbidEffectKey(runId, u.effectIdempotencyKey);
        }
      }
    } else if (inFlightTurn) {
      if (inFlightTurn.step > currentStep) {
        currentStep = inFlightTurn.step;
      }
      if (inFlightTurn.lastAssistantText.length > 0) {
        lastAssistantText = inFlightTurn.lastAssistantText;
      }
      if (inFlightTurn.usage) {
        totalUsage = addNormalizedUsage(totalUsage, inFlightTurn.usage);
      }
    }

    const metaWrapperCallKeys = new Set<string>();
    for (const intent of intentsByCallKey.values()) {
      if (intent.isMetaWrapper === true) {
        metaWrapperCallKeys.add(intent.callKey);
      }
    }
    for (const item of itemsAfterOpening(items, openingIndex)) {
      if (item.kind === "assistant_turn") {
        for (const blk of item.blocks) {
          if (blk.type === "tool_call" && blk.isMetaWrapper === true) {
            metaWrapperCallKeys.add(blk.callKey);
          }
        }
      } else if (item.kind === "tool_settlement" && item.isMetaWrapper === true) {
        metaWrapperCallKeys.add(item.callKey);
      }
    }
    for (const blk of parkedState?.assistantBlocks ?? []) {
      if (blk.type === "tool_call" && blk.isMetaWrapper === true) {
        metaWrapperCallKeys.add(blk.callKey);
      }
    }
    for (const blk of inFlightTurn?.assistantBlocks ?? []) {
      if (blk.type === "tool_call" && blk.isMetaWrapper === true) {
        metaWrapperCallKeys.add(blk.callKey);
      }
    }
    for (const s of parkedState?.completedSettlements ?? []) {
      if (s.isMetaWrapper === true) metaWrapperCallKeys.add(s.callKey);
    }
    for (const s of settledFactsByCallKey.values()) {
      if (s.isMetaWrapper === true) metaWrapperCallKeys.add(s.callKey);
    }
    for (const f of dispatchedFactsByCallKey.values()) {
      if (f.isMetaWrapper === true) metaWrapperCallKeys.add(f.callKey);
    }

    const settledMetaWrapperPrefixes: string[] = [];
    for (const wKey of metaWrapperCallKeys) {
      if (
        canonicalSettledCallKeys.has(wKey) ||
        (parkedState?.completedSettlements ?? []).some((s) => s.callKey === wKey)
      ) {
        settledMetaWrapperPrefixes.push(`${wKey}:nested:`, `${wKey}:item:`);
      }
    }
    if (settledMetaWrapperPrefixes.length > 0) {
      for (const intentKey of intentsByCallKey.keys()) {
        for (const pre of settledMetaWrapperPrefixes) {
          if (intentKey.startsWith(pre) && /^\d+$/.test(intentKey.slice(pre.length))) {
            settledCallKeys.add(intentKey);
            break;
          }
        }
      }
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
      const toolName = intent?.toolName ?? dispFact?.toolName ?? fallbackToolName;
      const effectIdempotencyKey =
        intent?.effectIdempotencyKey ?? dispFact?.effectIdempotencyKey ?? `${runId}:${callKey}`;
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

    const parkedBlockCallKeys = new Set(
      (parkedState?.assistantBlocks ?? [])
        .filter((b): b is ToolCallItem => b.type === "tool_call")
        .map((b) => b.callKey),
    );
    const orphanMetaWrapperMap = new Map<string, ReconstructedDispatchIntent>();
    if (!parkedState) {
      for (const intent of intentsByCallKey.values()) {
        if (
          intent.isMetaWrapper === true && !intent.jobId &&
          !canonicalSettledCallKeys.has(intent.callKey) &&
          !parkedBlockCallKeys.has(intent.callKey)
        ) {
          orphanMetaWrapperMap.set(intent.callKey, intent);
        }
      }
    }
    const orphanMetaWrappers = [...orphanMetaWrapperMap.values()].sort(
      (a, b) => a.sourceIndex - b.sourceIndex,
    );

    const parkedJobCallKeys = new Set(
      (parkedState?.pendingExternalJobs ?? []).map((j) => j.callKey),
    );
    const parkedApprovalCallKeys = new Set(
      (parkedState?.pendingApprovals ?? []).map((a) => a.callKey),
    );
    const unsettledIntents: ReconstructedDispatchIntent[] = [];
    for (const intent of intentsByCallKey.values()) {
      if (intent.isMetaWrapper === true && !intent.jobId) continue;
      if (intent.effectClass === "pure_read" && !parkedApprovalCallKeys.has(intent.callKey)) {
        const owner = recordedParent(intentsByCallKey, intent);
        if (!owner || owner.isMetaWrapper || settledCallKeys.has(owner.callKey)) continue;
      }
      if (settledCallKeys.has(intent.callKey)) continue;
      if (parkedJobCallKeys.has(intent.callKey)) continue;
      unsettledIntents.push(intent);
    }

    const bufferedNotifications = new Map<
      string,
      { readonly commandId?: string; readonly payload: Readonly<Record<string, unknown>> }
    >();
    for (const [sk, entry] of Object.entries(reduced.bufferedNotifications)) {
      if (!reduced.consumedNotifications[sk]) {
        bufferedNotifications.set(sk, {
          ...(entry.commandId ? { commandId: entry.commandId } : {}),
          payload: entry.payload,
        });
      }
    }
    const consumedNotificationIds = new Set<string>(Object.keys(reduced.consumedNotifications));

    const unconsumedAcceptedInputs: ReconstructedQueuedInput[] = [];
    for (const fact of facts) {
      if (fact.type === "input_accepted" && !seenUserInputCommandIds.has(fact.commandId)) {
        const inputSlot = encodeNotificationSlotKey({ kind: "input", commandId: fact.commandId });
        const payloadRec = bufferedNotifications.get(inputSlot);
        const payloadKind = payloadRec?.payload["notificationKind"];
        if (
          payloadRec &&
          (payloadKind === undefined || payloadKind === "queued_input") &&
          Array.isArray(payloadRec.payload["parts"])
        ) {
          unconsumedAcceptedInputs.push({
            commandId: fact.commandId,
            seq: fact.seq,
            kind: fact.kind,
            parts: payloadRec.payload["parts"] as readonly InputPart[],
            ...(typeof payloadRec.payload["digest"] === "string"
              ? { digest: payloadRec.payload["digest"] }
              : {}),
            ...(payloadRec.payload["metadata"] &&
            typeof payloadRec.payload["metadata"] === "object"
              ? {
                  metadata: payloadRec.payload["metadata"] as Readonly<Record<string, unknown>>,
                }
              : {}),
          });
        }
      }
    }

    const historicalJobCallKeys = new Map<string, Set<string>>();
    const noteHistoricalJob = (jobId: string, callKey: string): void => {
      let set = historicalJobCallKeys.get(jobId);
      if (!set) {
        set = new Set();
        historicalJobCallKeys.set(jobId, set);
      }
      set.add(callKey);
    };
    for (const [jobId, callKeys] of Object.entries(snap.historicalJobCallKeys ?? {})) {
      for (const ck of callKeys) noteHistoricalJob(jobId, ck);
    }
    for (const intent of intentsByCallKey.values()) {
      if (intent.jobId) noteHistoricalJob(intent.jobId, intent.callKey);
    }
    for (const j of parkedState?.pendingExternalJobs ?? []) {
      noteHistoricalJob(j.jobId, j.callKey);
    }

    if (
      !parkedState &&
      !inFlightTurn &&
      (unsettledIntents.length > 0 || orphanMetaWrappers.length > 0)
    ) {
      currentStep += 1;
    }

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
      ...(snap.parentRunId ? { parentRunId: snap.parentRunId } : {}),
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
      totalUsage,
      lastAssistantText,
      currentStep,
      nextSeq: maxSeq,
      parkedState,
      inFlightTurn,
      pendingTerminalAfterTurn,
      allIntentsByCallKey: intentsByCallKey,
      settledFactsByCallKey,
      orphanMetaWrappers,
      historicalJobCallKeys,
      unsettledIntents,
      budgetIntents: Object.values(snap.budgetIntents ?? reduced.budgetIntents),
      bufferedNotifications,
      consumedNotificationIds,
      forbiddenEffectKeys,
      unconsumedAcceptedInputs,
    };
  }

  async reconcileUnsettledIntent(input: {
    readonly runId: string;
    readonly intent: ReconstructedDispatchIntent;
    readonly firstExecution?: RecoveredExecutionScope;
    readonly toolSpec?: EngineToolSpec;
    readonly writerEpoch: number;
    readonly cancelAccepted: boolean;
    readonly deadlineExceeded: boolean;
    readonly isCancelAccepted?: () => boolean;
    readonly isDeadlineExceeded?: () => boolean;
    readonly isGovernanceAuthorityMissing?: () => boolean;
    readonly isHardBudgetExceeded?: () => boolean;
    readonly isToolRevoked: (toolName: string) => boolean;
    readonly expectedToolVersion?: string;
    readonly frozenToolSnapshot?: FrozenStepToolSnapshot;
    readonly approvedTicket?: ApprovalTicketSpec;
    readonly approvedTicketWasEdited?: boolean;
    readonly policyGate: PolicyGate;
    readonly nextSeq: () => number;
    readonly abortSignal: AbortSignal;
    readonly spillPort?: ArtifactSpillPort;
    readonly onToolProgress?: (callKey: string, delta: string) => void;
    readonly commitRecoveryAttempt?: (info: {
      readonly callKey: string;
      readonly dispatchPermit: string;
      readonly nextRecoveryAttemptCount: number;
      readonly previousWriterStopped?: true;
      readonly intent: ReconstructedDispatchIntent;
    }) => Promise<void>;
    readonly nowMs?: number;
    readonly getNowMs?: () => number;
  }): Promise<ReconciledIntentResolution> {
    const {
      runId,
      intent,
      toolSpec,
      writerEpoch,
      cancelAccepted,
      deadlineExceeded,
      isCancelAccepted,
      isDeadlineExceeded,
      isGovernanceAuthorityMissing,
      isHardBudgetExceeded,
      isToolRevoked,
      expectedToolVersion,
      frozenToolSnapshot,
      policyGate,
      nextSeq,
      abortSignal,
      spillPort,
      onToolProgress,
      commitRecoveryAttempt,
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
    const checkGovernanceMissing = (): boolean => isGovernanceAuthorityMissing?.() === true;
    const checkHardBudgetExceeded = (): boolean => isHardBudgetExceeded?.() === true;

    let rec: ReconcileResult = { state: "unknown", writerStopped: false };
    if (toolSpec?.reconcile) {
      try {
        rec = await raceTimeout(
          toolSpec.reconcile(intent.jobId ?? intent.callKey),
          DEFAULT_RECONCILE_TIMEOUT_MS,
          { state: "unknown", writerStopped: false },
        );
      } catch {
        rec = { state: "unknown", writerStopped: false };
      }
    }

    const isFencedOrStopped =
      rec.writerStopped === true ||
      rec.finalCommitEpochFenced === true ||
      intent.finalCommitEpochFenced === true ||
      intent.writerLiveness === "terminated_verified";

    if (rec.state === "committed") {
      const outcome = rec.outcome
        ? await enforceToolMaxOutputBytes(toolSpec, rec.outcome, spillPort)
        : undefined;
      const content: readonly InputPart[] =
        outcome === undefined
          ? [{ type: "text", text: `Reconciled committed effect for "${intent.toolName}".` }]
          : typeof outcome.content === "string"
            ? [{ type: "text", text: outcome.content }]
            : outcome.content;
      const isErr = outcome?.isError === true;
      const settlement: ToolSettlementItem = {
        kind: "tool_settlement",
        seq: nextSeq(),
        callKey: intent.callKey,
        providerCallId: intent.providerCallId,
        toolName: intent.toolName,
        status: isErr ? "error" : "ok",
        content,
        isError: isErr,
        ...(outcome?.writeReceipt ? { writeReceipt: outcome.writeReceipt } : {}),
        ...(outcome?.outputTruncated ? { outputTruncated: true } : {}),
        ...(outcome?.outputSha256 ? { outputSha256: outcome.outputSha256 } : {}),
        ...(outcome?.totalOutputBytes !== undefined
          ? { totalOutputBytes: outcome.totalOutputBytes }
          : {}),
        ...(outcome?.spillRef ? { spillRef: outcome.spillRef } : {}),
        ...(outcome?.spillStatus ? { spillStatus: outcome.spillStatus } : {}),
        ...(outcome?.spillError ? { spillError: outcome.spillError } : {}),
      };
      if (isFencedOrStopped) {
        this.releaseVerifiedWriterLock(runId, intent.callKey, rec.jobId ?? intent.jobId, intent.dispatchPermit);
      }
      return withTerminateStamp({
        intent,
        action: "settled",
        settlement,
        writerVerifiedStopped: isFencedOrStopped,
        finalCommitEpochFenced: rec.finalCommitEpochFenced === true,
        newEffectOutcome: isErr ? "failed" : "committed",
      });
    }

    if (
      intent.effectOutcome === "committed" ||
      (intent.effectOutcome === "failed" && intent.writerLiveness === "terminated_verified")
    ) {
      const isFailed = intent.effectOutcome === "failed";
      if (isFencedOrStopped) {
        this.releaseVerifiedWriterLock(runId, intent.callKey, rec.jobId ?? intent.jobId, intent.dispatchPermit);
      }
      const snap = intent.settledSnapshot;
      return withTerminateStamp({
        intent,
        action: "settled",
        settlement: snap
          ? { ...snap, seq: nextSeq() }
          : {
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

    if (rec.state === "running" && (rec.jobId ?? intent.jobId)) {
      const jobId = rec.jobId ?? intent.jobId!;
      const currentNowMs = getNowMs();
      const jobDeadline = rec.deadlineMs ?? currentNowMs + 60_000;
      const shouldStop =
        checkCancelled() ||
        checkDeadline() ||
        Date.now() >= jobDeadline ||
        currentNowMs >= jobDeadline;

      if (!shouldStop) {
        return {
          intent: effectiveIntent,
          action: "parked_external_job",
          parkedJob: {
            sourceIndex: effectiveIntent.sourceIndex,
            callKey: effectiveIntent.callKey,
            providerCallId: effectiveIntent.providerCallId,
            toolName: effectiveIntent.toolName,
            effectIdempotencyKey: effectiveIntent.effectIdempotencyKey,
            conflictDomain: effectiveIntent.conflictDomain,
            targetResources: effectiveIntent.targetResources,
            jobId,
            ownerEpoch: effectiveIntent.writerEpoch,
            deadlineMs: jobDeadline,
            ...(rec.finalCommitEpochFenced !== undefined
              ? { finalCommitEpochFenced: rec.finalCommitEpochFenced }
              : {}),
            ...(effectiveIntent.terminateAfterCall ? { terminateAfterCall: true } : {}),
          },
          writerVerifiedStopped: rec.finalCommitEpochFenced === true,
          finalCommitEpochFenced: rec.finalCommitEpochFenced === true,
          newEffectOutcome: "pending",
        };
      }

      let stoppedAfterCancel = rec.finalCommitEpochFenced === true;
      if (!stoppedAfterCancel && rec.controlHandle?.cancel) {
        try {
          const cancelRes = await raceTimeout(rec.controlHandle.cancel(), 500, undefined);
          if (
            cancelRes &&
            typeof cancelRes === "object" &&
            (cancelRes.writerStopped === true || cancelRes.finalCommitEpochFenced === true)
          ) {
            stoppedAfterCancel = true;
          }
        } catch {
          // keep conservative false
        }
      }
      if (stoppedAfterCancel) {
        this.releaseVerifiedWriterLock(runId, intent.callKey, jobId);
      }
      this.forbidEffectKey(runId, intent.effectIdempotencyKey);
      const reason = checkCancelled()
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
        writerVerifiedStopped: stoppedAfterCancel,
        finalCommitEpochFenced: rec.finalCommitEpochFenced === true,
        newEffectOutcome: "uncertain",
      });
    }

    if (intent.jobId !== undefined) {
      if (isFencedOrStopped) {
        this.releaseVerifiedWriterLock(runId, intent.callKey, intent.jobId, intent.dispatchPermit);
      }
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
    const confirmedUnstarted = verifiedAbsentEffect && !intent.jobId && !intent.settledSnapshot &&
      !this.writerLiveness.hasAcceptedJob(runId,intent.callKey);
    const noPriorMutation = (historicalPureRead && !executionScope?.hasPriorChild) || verifiedAbsentEffect;
    let activeApprovedTicket = input.approvedTicket;
    const checkTicketExpired = (): boolean =>
      isApprovalTicketExpired(activeApprovedTicket, getNowMs());
    const isBlockedNow = (): boolean =>
      checkCancelled() ||
      checkDeadline() ||
      checkGovernanceMissing() ||
      checkHardBudgetExceeded() ||
      checkTicketExpired() ||
      abortSignal.aborted ||
      isToolRevoked(intent.toolName) ||
      this.isEffectKeyForbidden(runId, intent.effectIdempotencyKey);

    const buildBlockedResolution = (
      unstartedPrefix: "skipped" | "aborted_at_gate" | "aborted_pre_exec",
      refusal?: ExecutionStartRefusedError,
    ): ReconciledIntentResolution => {
      if (noPriorMutation) {
        this.releaseVerifiedWriterLock(runId, intent.callKey, intent.jobId, intent.dispatchPermit);
        const isCancelOrDeadline = checkCancelled() || checkDeadline() || abortSignal.aborted;
        const isGovMissing = !isCancelOrDeadline && checkGovernanceMissing();
        const isRevoked = !isCancelOrDeadline && !isGovMissing && isToolRevoked(intent.toolName);
        const isBudgetBlocked =
          !isCancelOrDeadline && !isGovMissing && !isRevoked && checkHardBudgetExceeded();
        const isTicketExpired =
          !isCancelOrDeadline &&
          !isGovMissing &&
          !isRevoked &&
          !isBudgetBlocked &&
          checkTicketExpired();
        const text =
          unstartedPrefix === "aborted_at_gate"
            ? "Recovery aborted at final gate before dispatch."
            : unstartedPrefix === "aborted_pre_exec"
              ? "Recovery aborted immediately before tool execution."
              : isGovMissing
                ? `Recovery skipped unstarted tool "${intent.toolName}" because required governance authority is missing.`
                : isRevoked
                  ? `Recovery skipped unstarted tool "${intent.toolName}" because permission was revoked.`
                  : isBudgetBlocked
                    ? `Recovery skipped unstarted tool "${intent.toolName}" because hard budget is already exceeded.`
                    : isTicketExpired
                      ? `Approval request "${activeApprovedTicket!.requestId}" expired before execution.`
                      : `Recovery skipped unstarted tool "${intent.toolName}" after cancel/deadline.`;
        return withTerminateStamp({
          intent,
          action: "settled",
          settlement: {
            kind: "tool_settlement",
            seq: nextSeq(),
            callKey: intent.callKey,
            providerCallId: intent.providerCallId,
            toolName: intent.toolName,
            status: refusal?.status ?? (isGovMissing || isRevoked ? "denied" : "cancelled"),
            content: [{ type: "text", text: refusal?.message ?? text }],
            isError: true,
            notStartedReason: refusal ? refusal.reason : isGovMissing
              ? "governance_authority_missing"
              : isRevoked
                ? "permission_revoked"
                : isBudgetBlocked
                  ? "budget_exceeded"
                  : isTicketExpired
                    ? "approval_expired"
                    : "cancelled_before_dispatch",
          },
          writerVerifiedStopped: true,
          finalCommitEpochFenced: rec.finalCommitEpochFenced === true,
          newEffectOutcome: "failed",
        });
      }
      if (isFencedOrStopped) {
        this.releaseVerifiedWriterLock(runId, intent.callKey, intent.jobId, intent.dispatchPermit);
      }
      this.forbidEffectKey(runId, intent.effectIdempotencyKey);
      const reason = refusal?.message ?? (
        unstartedPrefix === "aborted_at_gate"
          ? `Recovery aborted at final gate before dispatch for "${intent.toolName}" (${intent.callKey}); prior effect unconfirmed.`
          : unstartedPrefix === "aborted_pre_exec"
            ? `Recovery aborted immediately before tool execution for "${intent.toolName}" (${intent.callKey}); prior effect unconfirmed.`
            : checkCancelled()
              ? `Recovery after cancel refused writable dispatch for "${intent.toolName}" (${intent.callKey}); prior effect unconfirmed.`
              : checkHardBudgetExceeded()
                ? `Recovery refused writable dispatch for "${intent.toolName}" (${intent.callKey}) because hard budget is already exceeded; prior effect unconfirmed.`
                : checkTicketExpired()
                  ? `Recovery refused writable dispatch for "${intent.toolName}" (${intent.callKey}) because approval expired; prior effect unconfirmed.`
                  : `Recovery refused writable dispatch for "${intent.toolName}" (${intent.callKey}) because tool is revoked or blocked; prior effect unconfirmed.`);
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
    };

    if (!this.admitStart) return buildBlockedResolution("skipped", ExecutionStartRefusedError.unavailable());
    if (isBlockedNow()) {
      return buildBlockedResolution("skipped");
    }

    const recordedVersion = expectedToolVersion ?? intent.toolVersion;
    const liveFrozenSnap = toolSpec ? computeFrozenToolSnapshot(toolSpec) : undefined;
    const toolVersionMatches =
      toolSpec !== undefined &&
      (frozenToolSnapshot
        ? toolSpec.version === frozenToolSnapshot.version &&
          liveFrozenSnap!.effectClass === frozenToolSnapshot.effectClass &&
          liveFrozenSnap!.conflictDomain === frozenToolSnapshot.conflictDomain &&
          liveFrozenSnap!.schemaDigest === frozenToolSnapshot.schemaDigest
        : (recordedVersion === undefined || toolSpec.version === recordedVersion) &&
          (toolSpec.effectClass ?? "external") === intent.effectClass);
    const argsValidation =
      toolSpec !== undefined ? validateToolArgsObject(intent.args, toolSpec.schema) : { ok: false };
    const eligibleForReplay =
      toolSpec !== undefined &&
      intent.effectOutcome === "pending" &&
      intent.recoveryAttemptCount < 1 &&
      toolVersionMatches &&
      argsValidation.ok &&
      (verifiedAbsentEffect ||
        toolSpec.supportsIdempotentReplay === true ||
        (historicalPureRead && currentSpecPureRead && !executionScope?.hasPriorChild));

    if (eligibleForReplay && toolSpec) {
      const previousVersion = !intent.dispatchPermit && !historicalPureRead && !isFencedOrStopped
        ? intent.dispatchVersion ?? (await this.journal.read(runId, 0)).findLast(r =>
            r.entry.kind === "dispatch_intent" && r.entry.callKey === intent.callKey &&
            r.entry.effectIdempotencyKey === intent.effectIdempotencyKey && r.writerEpoch === intent.writerEpoch)?.version
        : undefined;
      if (!historicalPureRead && !isFencedOrStopped && !intent.dispatchPermit && previousVersion === undefined) {
        return buildBlockedResolution("skipped", new ExecutionStartRefusedError(
          "missing_dispatch_record", "denied", "The prior writer has no retained dispatch record for this call."));
      }
      return this.withReplayResource(runId, intent, historicalPureRead && currentSpecPureRead, abortSignal, executionScope, confirmedUnstarted,
        () => buildBlockedResolution("skipped", new ExecutionStartRefusedError("conflicting_writer_unverified","denied",
          "Another unresolved writer holds the recorded resource.")), async (dataLease) => {
      const reauthEval = await evaluatePostAcquirePolicy({
        mode: input.approvedTicket
          ? {
              kind: "post_approval_acquire",
              approvedTicket: input.approvedTicket,
              wasEdited: input.approvedTicketWasEdited === true,
              isDurableJournal: true,
              getNowMs,
            }
          : {
              kind: "cold_unapproved_acquire",
              alreadyDispatchedBeforeCrash: true,
              allowParkOnApproval: false,
            },
        runId,
        callKey: effectiveIntent.callKey,
        writerEpoch,
        toolName: effectiveIntent.toolName,
        toolVersion: toolSpec.version,
        effectClass: effectiveIntent.effectClass,
        conflictDomain: effectiveIntent.conflictDomain,
        targetResources: effectiveIntent.targetResources,
        args: effectiveIntent.args,
        argsDigest: effectiveIntent.argsDigest,
        expectedResourceVersion: effectiveIntent.expectedResourceVersion,
        priorTerminateAfterCall: effectiveIntent.terminateAfterCall === true,
        policyGate,
      });

      if (!reauthEval.ok) {
        const reauthDenialReason =
          reauthEval.kind === "denied"
            ? reauthEval.text
            : `Recovery reauthorization required fresh approval (${reauthEval.ticket.requestId}).`;
        const notStartedReason =
          reauthEval.kind === "denied"
            ? reauthEval.notStartedReason
            : "reauthorization_requires_approval";
        const settlementStatus = reauthEval.kind === "denied" ? reauthEval.status : "denied";
        if (noPriorMutation) {
          this.releaseVerifiedWriterLock(runId, effectiveIntent.callKey, effectiveIntent.jobId, effectiveIntent.dispatchPermit);
          return withTerminateStamp({
            intent: effectiveIntent,
            action: "settled",
            settlement: {
              kind: "tool_settlement",
              seq: nextSeq(),
              callKey: effectiveIntent.callKey,
              providerCallId: effectiveIntent.providerCallId,
              toolName: effectiveIntent.toolName,
              status: settlementStatus,
              content: [{ type: "text", text: `Recovery denied on acquire: ${reauthDenialReason}` }],
              isError: true,
              notStartedReason,
            },
            writerVerifiedStopped: true,
            finalCommitEpochFenced: rec.finalCommitEpochFenced === true,
            newEffectOutcome: "failed",
          });
        }
        if (isFencedOrStopped) {
          this.releaseVerifiedWriterLock(runId, effectiveIntent.callKey, effectiveIntent.jobId, effectiveIntent.dispatchPermit);
        }
        this.forbidEffectKey(runId, effectiveIntent.effectIdempotencyKey);
        const reason = `Recovery reauthorization denied (${reauthDenialReason}); prior effect unconfirmed.`;
        return withTerminateStamp({
          intent: effectiveIntent,
          action: "settled",
          settlement: {
            kind: "tool_settlement",
            seq: nextSeq(),
            callKey: effectiveIntent.callKey,
            providerCallId: effectiveIntent.providerCallId,
            toolName: effectiveIntent.toolName,
            status: "uncertain",
            content: [{ type: "text", text: reason }],
            isError: true,
          },
          unconfirmed: {
            callKey: effectiveIntent.callKey,
            toolName: effectiveIntent.toolName,
            effectIdempotencyKey: effectiveIntent.effectIdempotencyKey,
            targetResources: effectiveIntent.targetResources,
            reason,
          },
          writerVerifiedStopped: isFencedOrStopped,
          finalCommitEpochFenced: rec.finalCommitEpochFenced === true,
          newEffectOutcome: "uncertain",
        });
      }

      if (reauthEval.effectiveApprovalTicket) {
        activeApprovedTicket = reauthEval.effectiveApprovalTicket;
      }
      if (
        (reauthEval.terminateAfterCall && !effectiveIntent.terminateAfterCall) ||
        (reauthEval.expectedResourceVersion !== undefined &&
          reauthEval.expectedResourceVersion !== effectiveIntent.expectedResourceVersion)
      ) {
        effectiveIntent = {
          ...effectiveIntent,
          ...(reauthEval.terminateAfterCall ? { terminateAfterCall: true } : {}),
          ...(reauthEval.expectedResourceVersion !== undefined
            ? { expectedResourceVersion: reauthEval.expectedResourceVersion }
            : {}),
        };
      }

      {
        const casPrecheck = await verifyExpectedResourceVersionPrecondition(
          toolSpec,
          effectiveIntent.effectClass,
          effectiveIntent.args,
          effectiveIntent.expectedResourceVersion,
        );
        if (!casPrecheck.ok) {
          if (noPriorMutation) {
            this.releaseVerifiedWriterLock(runId, effectiveIntent.callKey, effectiveIntent.jobId, effectiveIntent.dispatchPermit);
            return withTerminateStamp({
              intent: effectiveIntent,
              action: "settled",
              settlement: {
                kind: "tool_settlement",
                seq: nextSeq(),
                callKey: effectiveIntent.callKey,
                providerCallId: effectiveIntent.providerCallId,
                toolName: effectiveIntent.toolName,
                status: casPrecheck.status,
                content: [{ type: "text", text: casPrecheck.text }],
                isError: true,
                notStartedReason: casPrecheck.notStartedReason,
              },
              writerVerifiedStopped: true,
              finalCommitEpochFenced: rec.finalCommitEpochFenced === true,
              newEffectOutcome: "failed",
            });
          }
          if (isFencedOrStopped) {
            this.releaseVerifiedWriterLock(runId, effectiveIntent.callKey, effectiveIntent.jobId, effectiveIntent.dispatchPermit);
          }
          this.forbidEffectKey(runId, effectiveIntent.effectIdempotencyKey);
          const reason = `Recovery precondition check failed (${casPrecheck.text}); prior effect unconfirmed.`;
          return withTerminateStamp({
            intent: effectiveIntent,
            action: "settled",
            settlement: {
              kind: "tool_settlement",
              seq: nextSeq(),
              callKey: effectiveIntent.callKey,
              providerCallId: effectiveIntent.providerCallId,
              toolName: effectiveIntent.toolName,
              status: "uncertain",
              content: [{ type: "text", text: reason }],
              isError: true,
            },
            unconfirmed: {
              callKey: effectiveIntent.callKey,
              toolName: effectiveIntent.toolName,
              effectIdempotencyKey: effectiveIntent.effectIdempotencyKey,
              targetResources: effectiveIntent.targetResources,
              reason,
            },
            writerVerifiedStopped: isFencedOrStopped,
            finalCommitEpochFenced: rec.finalCommitEpochFenced === true,
            newEffectOutcome: "uncertain",
          });
        }
      }

      if (isBlockedNow()) {
        return buildBlockedResolution("aborted_at_gate");
      }

      const dispatchPermit = `permit-${writerEpoch}-${effectiveIntent.callKey}-recover-${effectiveIntent.recoveryAttemptCount + 1}`;
      if (commitRecoveryAttempt) {
        await commitRecoveryAttempt({
          callKey: effectiveIntent.callKey,
          dispatchPermit,
          nextRecoveryAttemptCount: effectiveIntent.recoveryAttemptCount + 1,
          ...(isFencedOrStopped && intent.writerLiveness !== "terminated_verified" && !intent.finalCommitEpochFenced
            ? { previousWriterStopped: true } : {}),
          intent: effectiveIntent,
        });
      }

      if (isBlockedNow()) {
        return buildBlockedResolution("aborted_pre_exec");
      }

      if (!confirmedUnstarted) this.markLocalWriterActive(runId, effectiveIntent.callKey);
      let invoked = false;
      try {
        const outcome = await runBoundedToolExecution({
          parentDelegation: executionScope?.bindParent?.(),
          dataLease,
          admitStart: this.admitStart,
          checkLocalStart: () => {
            if (isBlockedNow()) throw new ExecutionStartRefusedError("replay_blocked", "cancelled", "Recovery is blocked before execution.");
          },
          onAboutToInvoke: () => {
            const dispatch = { dispatchPermit, previousPermit: intent.dispatchPermit, previousVersion, previousWriterStopped: isFencedOrStopped || historicalPureRead };
            const owner = this.registry.heldLocksByWriterKey.get(runId + "::" + intent.callKey);
            owner?.tracker.beginRecoveryExecution(runId, intent.callKey, confirmedUnstarted, dispatch);
            if (owner?.tracker !== this.writerLiveness) this.writerLiveness.beginRecoveryExecution(runId, intent.callKey, confirmedUnstarted, dispatch);
            invoked = true;
          },
          runId,
          writerEpoch,
          spec: toolSpec,
          args: effectiveIntent.args,
          callKey: effectiveIntent.callKey,
          dispatchPermit,
          effectIdempotencyKey: effectiveIntent.effectIdempotencyKey,
          ...(effectiveIntent.expectedResourceVersion !== undefined
            ? { expectedResourceVersion: effectiveIntent.expectedResourceVersion }
            : {}),
          parentAbortSignal: abortSignal,
          ...(spillPort ? { spillPort } : {}),
          ...(onToolProgress ? { onToolProgress } : {}),
        });

        if (outcome.kind === "accepted") {
          return {
            intent: effectiveIntent,
            action: "parked_external_job",
            parkedJob: {
              sourceIndex: effectiveIntent.sourceIndex,
              callKey: effectiveIntent.callKey,
              providerCallId: effectiveIntent.providerCallId,
              toolName: effectiveIntent.toolName,
              effectIdempotencyKey: effectiveIntent.effectIdempotencyKey,
              conflictDomain: effectiveIntent.conflictDomain,
              targetResources: outcome.targetResources,
              jobId: outcome.jobId,
              ownerEpoch: outcome.ownerEpoch,
              deadlineMs: outcome.deadlineMs,
              ...(outcome.finalCommitEpochFenced !== undefined
                ? { finalCommitEpochFenced: outcome.finalCommitEpochFenced }
                : {}),
              ...(effectiveIntent.terminateAfterCall ? { terminateAfterCall: true } : {}),
            },
            writerVerifiedStopped: outcome.finalCommitEpochFenced === true,
            finalCommitEpochFenced: outcome.finalCommitEpochFenced === true,
            newEffectOutcome: "pending",
          };
        }

        const completedOutcome = outcome;

        this.releaseVerifiedWriterLock(runId, intent.callKey, intent.jobId, dispatchPermit);
        const content: readonly InputPart[] =
          typeof completedOutcome.content === "string"
            ? [{ type: "text", text: completedOutcome.content }]
            : completedOutcome.content;
        const isErr = completedOutcome.isError === true;
        return withTerminateStamp({
          intent,
          action: "settled",
          settlement: {
            kind: "tool_settlement",
            seq: nextSeq(),
            callKey: intent.callKey,
            providerCallId: intent.providerCallId,
            toolName: intent.toolName,
            status: isErr ? "error" : "ok",
            content,
            isError: isErr,
            ...(completedOutcome.writeReceipt
              ? { writeReceipt: completedOutcome.writeReceipt }
              : {}),
            ...(completedOutcome.outputTruncated ? { outputTruncated: true } : {}),
            ...(completedOutcome.outputSha256
              ? { outputSha256: completedOutcome.outputSha256 }
              : {}),
            ...(completedOutcome.totalOutputBytes !== undefined
              ? { totalOutputBytes: completedOutcome.totalOutputBytes }
              : {}),
            ...(completedOutcome.spillRef ? { spillRef: completedOutcome.spillRef } : {}),
            ...(completedOutcome.spillStatus ? { spillStatus: completedOutcome.spillStatus } : {}),
            ...(completedOutcome.spillError ? { spillError: completedOutcome.spillError } : {}),
          },
          writerVerifiedStopped: true,
          finalCommitEpochFenced: true,
          newEffectOutcome: isErr ? "failed" : "committed",
        });
      } catch (err) {
        if (!invoked && !(err instanceof ExecutionStartRefusedError)) throw err;
        if (!invoked && err instanceof ExecutionStartRefusedError) {
          return buildBlockedResolution("aborted_pre_exec", err.reason === "replay_blocked" ? undefined : err);
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (err instanceof BoundedToolAbortError && err.isStillRunning()) {
          void err.onExecOutcome.then((late) => {
            if (late.kind === "resolved") {
              if (
                typeof late.outcome === "string" ||
                late.outcome.kind === "completed" ||
                (late.outcome.kind === "accepted" && late.outcome.finalCommitEpochFenced === true)
              ) {
                this.releaseVerifiedWriterLock(runId, effectiveIntent.callKey, effectiveIntent.jobId, dispatchPermit);
              }
            } else {
              const lateMeta = late.error as {
                readonly writerStopped?: boolean;
                readonly finalCommitEpochFenced?: boolean;
              };
              if (lateMeta?.writerStopped === true || lateMeta?.finalCommitEpochFenced === true) {
                this.releaseVerifiedWriterLock(runId, effectiveIntent.callKey, effectiveIntent.jobId, dispatchPermit);
              }
            }
          });
        }
        const errMeta = err as {
          readonly effectNotStarted?: boolean;
          readonly effectFailedCleanly?: boolean;
          readonly writerStopped?: boolean;
          readonly finalCommitEpochFenced?: boolean;
        };
        const writerStoppedCleanly =
          !(err instanceof BoundedToolAbortError && err.isStillRunning()) &&
          (errMeta?.writerStopped === true || errMeta?.finalCommitEpochFenced === true);
        const failedCleanly =
          errMeta?.effectNotStarted === true || errMeta?.effectFailedCleanly === true;
        if (writerStoppedCleanly) {
          this.releaseVerifiedWriterLock(runId, intent.callKey, intent.jobId, dispatchPermit);
        }
        if (failedCleanly && writerStoppedCleanly && rec.state === "not_started") {
          return withTerminateStamp({
            intent,
            action: "settled",
            settlement: {
              kind: "tool_settlement",
              seq: nextSeq(),
              callKey: intent.callKey,
              providerCallId: intent.providerCallId,
              toolName: intent.toolName,
              status: "error",
              content: [{ type: "text", text: `Recovery execution failed cleanly: ${msg}` }],
              isError: true,
            },
            writerVerifiedStopped: true,
            finalCommitEpochFenced: false,
            newEffectOutcome: "failed",
          });
        }
        this.forbidEffectKey(runId, intent.effectIdempotencyKey);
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
            content: [{ type: "text", text: `Recovery execution failed: ${msg}` }],
            isError: true,
          },
          unconfirmed: {
            callKey: intent.callKey,
            toolName: intent.toolName,
            effectIdempotencyKey: intent.effectIdempotencyKey,
            targetResources: intent.targetResources,
            reason: `Recovery execution threw without verified clean outcome: ${msg}`,
          },
          writerVerifiedStopped: writerStoppedCleanly,
          finalCommitEpochFenced: false,
          newEffectOutcome: "uncertain",
        });
      } finally {
        if (!confirmedUnstarted) this.unmarkLocalWriterActive(runId, effectiveIntent.callKey);
      }
      });
    }

    if (isFencedOrStopped) {
      this.releaseVerifiedWriterLock(runId, intent.callKey, intent.jobId);
    }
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
}

export type CheckpointResumeResult =
  | {
      readonly kind: "nothing_pending";
    }
  | {
      readonly kind: "still_parked";
      readonly parkedState: DurableParkedRunState;
      readonly consumedNotifications: readonly ConsumedNotificationRecord[];
      readonly writerUpdates: readonly Extract<
        JournalRecord["entry"],
        { readonly kind: "writer_state_update" }
      >[];
      readonly extraFactEvents: readonly FactEvent[];
      readonly unconfirmedEffects: readonly UnconfirmedEffectRecord[];
    }
  | {
      readonly kind: "turn_settled";
      readonly assistantTurn?: AssistantTurnItem;
      readonly settlements: readonly ToolSettlementItem[];
      readonly unconfirmedEffects: readonly UnconfirmedEffectRecord[];
      readonly consumedNotifications: readonly ConsumedNotificationRecord[];
      readonly writerUpdates: readonly Extract<
        JournalRecord["entry"],
        { readonly kind: "writer_state_update" }
      >[];
      readonly extraFactEvents: readonly FactEvent[];
      readonly terminateAfterCallTriggered: boolean;
      readonly terminateCallFailed: boolean;
      readonly hadToolCalls: boolean;
      readonly isConvergenceStep: boolean;
      readonly hardBudgetExceededAfterSettle: boolean;
      readonly failedAfterTurnError?: string;
      readonly durabilityRequired?: {
        readonly reason: DurabilityRequiredReason;
        readonly callKey?: string;
      };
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
  readonly orchestrator: DurableRecoveryOrchestrator;
  readonly runId: string;
  readonly reconstructed: ReconstructedRunState;
  readonly writerEpoch: number;
  readonly catalogByName: ReadonlyMap<string, EngineToolSpec>;
  readonly metaToolNames?: ReadonlySet<string>;
  readonly metaBatchWrapperNames?: ReadonlySet<string>;
  readonly policyGate: PolicyGate;
  readonly lockCoordinator: ResourceLockCoordinator;
  readonly executionSlots?: import("./resource-lock.js").ExecutionSlotLimiter;
  readonly bindOrdinaryParent?: (identity:{callKey:string;providerCallId:string;sourceIndex:number},
    observer: import("./scheduler.js").NestedRecoveryObserver) =>
    ReturnType<import("./scheduler.js").CausalToolScheduler["bindNestedCalls"]>;
  readonly writerLivenessGuard: RunWriterLivenessGuard;
  readonly isCancelAccepted: () => boolean;
  readonly isDeadlineExceeded: () => boolean;
  readonly isToolRevoked: (toolName: string) => boolean;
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
  readonly commitRecoveryAttempt?: (info: {
    readonly callKey: string;
    readonly dispatchPermit: string;
    readonly nextRecoveryAttemptCount: number;
      readonly previousWriterStopped?: true;
    readonly intent: ReconstructedDispatchIntent;
  }) => Promise<void>;
  readonly commitPostCallOutcome?: (entries: readonly JournalRecord["entry"][]) => Promise<void>;
  readonly onFailureStateSnapshot?: (getter: () => RecoveryFailureMaterialization) => void;
  readonly isGovernanceAuthorityMissing?: () => boolean;
  readonly isHardBudgetExceeded?: () => boolean;
  readonly nowMs?: number;
}): Promise<CheckpointResumeResult> {
  const {
    orchestrator,
    runId,
    reconstructed,
    writerEpoch,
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
    commitRecoveryAttempt,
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
    if (pendingTerm) {
      return {
        kind: "turn_settled",
        settlements: [],
        unconfirmedEffects: [],
        consumedNotifications: [],
        writerUpdates: [],
        extraFactEvents: [],
        terminateAfterCallTriggered: pendingTerm.reason === "terminate_after_call",
        terminateCallFailed: pendingTerm.terminateCallFailed === true,
        hadToolCalls: false,
        isConvergenceStep: pendingTerm.reason === "convergence_step",
        hardBudgetExceededAfterSettle: pendingTerm.reason === "hard_budget_exceeded",
        ...(pendingTerm.reason === "failed_after_turn"
          ? { failedAfterTurnError: pendingTerm.errorMessage ?? "Run failed before terminal seal." }
          : {}),
        ...(pendingTerm.durabilityRequired
          ? { durabilityRequired: pendingTerm.durabilityRequired }
          : {}),
      };
    }
    return { kind: "nothing_pending" };
  }

  const activeStepToolSnapshots = parked?.stepToolSnapshots ?? inFlight?.stepToolSnapshots;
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
  const recordConsumedNotification = (slot: NotificationSlotTarget, commandId?: string): void => {
    const slotKey = encodeNotificationSlotKey(slot);
    if (!consumedSlotKeySet.has(slotKey)) {
      consumedSlotKeySet.add(slotKey);
      consumedNotifications.push({
        slot,
        ...(commandId ? { commandId } : {}),
      });
    }
  };
  const writerUpdates: Extract<JournalRecord["entry"], { readonly kind: "writer_state_update" }>[] =
    [];
  const verifiedTerminatedJobCallKeys = new Set<string>();
  const recordWriterUpdate = async (
    wsu: Extract<JournalRecord["entry"], { readonly kind: "writer_state_update" }>,
    opts?: { readonly deferToBatch?: boolean },
  ): Promise<void> => {
    if (wsu.writerLiveness === "terminated_verified") {
      verifiedTerminatedJobCallKeys.add(wsu.callKey);
    }
    if (commitPostCallOutcome && opts?.deferToBatch !== true) {
      await commitPostCallOutcome([wsu]);
      return;
    }
    writerUpdates.push(wsu);
  };
  async function recordAcceptedJob(
    base: Omit<DurableParkedExternalJobRecord, "jobId" | "ownerEpoch" | "deadlineMs">,
    outcome: ToolAcceptedOutcome,
    lock?: {releaseLockOnce: () => void; markRetainLock: () => void},
  ): Promise<DurableParkedExternalJobRecord> {
    const verified = await writerLivenessGuard.retainOrReleaseAcceptedJobLock({
      callKey: base.callKey,
      outcome,
      releaseLockOnce: lock?.releaseLockOnce ?? (() => undefined),
      hasLockLease: lock !== undefined,
      tryCancel: isCancelAccepted(),
    });
    if (!verified) lock?.markRetainLock();
    await recordWriterUpdate({
      kind: "writer_state_update", callKey: base.callKey, jobId: outcome.jobId, effectOutcome: "pending",
      writerLiveness: verified ? "terminated_verified" : "alive", finalCommitEpochFenced: outcome.finalCommitEpochFenced,
    });
    return {
      ...base, jobId: outcome.jobId, ownerEpoch: outcome.ownerEpoch, deadlineMs: outcome.deadlineMs,
      targetResources: outcome.targetResources.length ? outcome.targetResources : base.targetResources,
      finalCommitEpochFenced: outcome.finalCommitEpochFenced,
    };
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
  const orphanDeferredCalls: DurableParkedDependentCallRecord[] = [];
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
  const pendingDeferredMap = new Map<string, DurableParkedDependentCallRecord>(
    (parked?.deferredCalls ?? []).map((d) => [d.callKey, d]),
  );
  let failingCallKey: string | undefined;
  let terminateAfterCallTriggered = false;
  let terminateCallFailed = false;
  const observeSettledTermination = (s: ToolSettlementItem): void => {
    if (s.triggeredTerminateAfterCall === true) {
      terminateAfterCallTriggered = true;
      if (s.terminateCallFailed === true || s.status !== "ok") {
        terminateCallFailed = true;
      }
    }
  };
  for (const priorSettled of settlements) {
    observeSettledTermination(priorSettled);
  }
  if (!parked) {
    const activeTurnPrefix = inFlight ? `${inFlight.attemptId}:` : undefined;
    for (const settledFact of reconstructed.settledFactsByCallKey.values()) {
      if (activeTurnPrefix === undefined || settledFact.callKey.startsWith(activeTurnPrefix)) {
        observeSettledTermination(settledFact);
      }
    }
  }

  const emitNestedLeafFact = (leafSettlement: ToolSettlementItem): void => {
    observeSettledTermination(leafSettlement);
    if (!knownLeafSettlements.has(leafSettlement.callKey)) {
      knownLeafSettlements.set(leafSettlement.callKey, leafSettlement);
      extraFactEvents.push({
        channel: "fact",
        runId,
        seq: nextSeq(),
        version: 0,
        type: "tool_settled",
        settlement: leafSettlement,
      });
    }
  };

  const parkedApprovalByCallKey = new Map<string, DurableParkedApprovalRecord>(
    (parked?.pendingApprovals ?? []).map((a) => [a.callKey, a]),
  );

  const nestedBatchPrefixes: { readonly prefix: string; readonly batchCallKey: string }[] = [];
  const registeredBatchPrefixKeys = new Set<string>();
  const registerBatchPrefix = (bKey: string): void => {
    if (registeredBatchPrefixKeys.has(bKey)) return;
    registeredBatchPrefixKeys.add(bKey);
    nestedBatchPrefixes.push(
      { prefix: `${bKey}:item:`, batchCallKey: bKey },
      { prefix: `${bKey}:nested:`, batchCallKey: bKey },
    );
  };
  const nestedContinuationByBatchCallKey = new Map<string, DurableNestedBatchContinuation>();
  for (const app of parked?.pendingApprovals ?? []) {
    if (app.nestedBatchContinuation) {
      const bKey = app.nestedBatchContinuation.batchCallKey;
      registerBatchPrefix(bKey);
      nestedContinuationByBatchCallKey.set(bKey, app.nestedBatchContinuation);
    }
    if (app.isMetaWrapper === true) registerBatchPrefix(app.callKey);
  }
  for (const job of parked?.pendingExternalJobs ?? []) {
    if (job.nestedBatchContinuation) {
      const bKey = job.nestedBatchContinuation.batchCallKey;
      registerBatchPrefix(bKey);
      nestedContinuationByBatchCallKey.set(bKey, job.nestedBatchContinuation);
    }
  }
  for (const def of parked?.deferredCalls ?? []) {
    if (def.isMetaWrapper === true) registerBatchPrefix(def.callKey);
  }
  for (const blk of parked?.assistantBlocks ?? []) {
    if (blk.type === "tool_call" && blk.isMetaWrapper === true) registerBatchPrefix(blk.callKey);
  }
  for (const w of orphanMetaWrappers) registerBatchPrefix(w.callKey);
  for (const blk of inFlight?.assistantBlocks ?? []) {
    if (blk.type === "tool_call" && blk.isMetaWrapper === true) registerBatchPrefix(blk.callKey);
  }

  const unhandledOrphanWrappers = new Map<string, ReconstructedDispatchIntent>(
    orphanMetaWrappers.map((w) => [w.callKey, w]),
  );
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

  const parseNestedBatchItemOwner = (
    callKey: string,
  ): { readonly batchCallKey: string; readonly itemIndex: number } | undefined => {
    for (const { prefix, batchCallKey } of nestedBatchPrefixes) {
      if (callKey.startsWith(prefix)) {
        const suffix = callKey.slice(prefix.length);
        if (/^\d+$/.test(suffix)) {
          return { batchCallKey, itemIndex: Number(suffix) };
        }
      }
    }
    return undefined;
  };
  const isNestedBatchItemCallKey = (callKey: string): boolean =>
    parseNestedBatchItemOwner(callKey) !== undefined;

  const bindParent = (identity: { callKey: string; providerCallId: string; sourceIndex: number }) =>
    input.bindOrdinaryParent?.(identity, {
      unconfirmed: addUnconfirmed,
      settled: observeSettledTermination,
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
  const parentsWithProgress = new Set<string>();
  for (const history of [
    reconstructed.allIntentsByCallKey.values(),
    reconstructed.settledFactsByCallKey.values(),
    parked?.pendingApprovals ?? [],
    parked?.pendingExternalJobs ?? [],
    parked?.deferredCalls ?? [],
  ]) {
    for (const call of history) {
      const parent = recordedParent(reconstructed.allIntentsByCallKey, call);
      if (parent) parentsWithProgress.add(parent.callKey);
    }
  }
  const executionScopeFor = (intent: ReconstructedDispatchIntent): RecoveredExecutionScope => ({
    slots: input.executionSlots,
    hasPriorChild: parentsWithProgress.has(intent.callKey),
    ...(!recordedParent(reconstructed.allIntentsByCallKey, intent) &&
    !isNestedBatchItemCallKey(intent.callKey) &&
    !intent.isMetaWrapper
      ? { bindParent: () => bindParent(intent) }
      : {}),
  });

  const reconciledNestedByCallKey = new Map<string, ReconciledIntentResolution>();
  function nestedEvidence(parent: string, index: number) {
    const nested = `${parent}:nested:${index}`;
    const item = `${parent}:item:${index}`;
    const prior = knownLeafSettlements.get(nested) ?? knownLeafSettlements.get(item)
      ?? reconstructed.allIntentsByCallKey.get(nested)?.settledSnapshot ?? reconstructed.allIntentsByCallKey.get(item)?.settledSnapshot;
    const reconciled = reconciledNestedByCallKey.get(nested) ?? reconciledNestedByCallKey.get(item);
    const intent = reconstructed.allIntentsByCallKey.get(nested) ?? reconstructed.allIntentsByCallKey.get(item);
    return {prior, reconciled, intent, settled: prior ?? reconciled?.settlement, progressed: Boolean(prior || reconciled),
      consume() { reconciledNestedByCallKey.delete(nested); reconciledNestedByCallKey.delete(item); }};
  }
  const pendingNestedContinuations: {
    readonly cont: DurableNestedBatchContinuation;
    readonly firstRes: ReconciledIntentResolution;
  }[] = [];

  onFailureStateSnapshot?.(() => {
    const snapUnconfirmed: UnconfirmedEffectRecord[] = [
      ...(parked?.unconfirmedEffects ?? []),
      ...unconfirmedEffects,
    ];
    const seenUncKeys = new Set(snapUnconfirmed.map((u) => u.callKey));
    const snapSettlements: ToolSettlementItem[] = [...settlements];
    const seenSetKeys = new Set(snapSettlements.map((s) => s.callKey));
    const snapOrphanCalls: ToolCallItem[] = [...recoveredCallsForOrphanTurn];
    const seenOrphanKeys = new Set(snapOrphanCalls.map((c) => c.callKey));
    const snapWriterUpdates = [...writerUpdates];

    const mergedJobs: DurableParkedExternalJobRecord[] = [...stillPendingJobs];
    const seenJobKeys = new Set(mergedJobs.map((j) => j.callKey));
    for (const j of pendingJobMap.values()) {
      if (!seenJobKeys.has(j.callKey)) {
        seenJobKeys.add(j.callKey);
        mergedJobs.push(j);
      }
    }
    const mergedApprovals: DurableParkedApprovalRecord[] = [...stillPendingApprovals];
    const seenAppKeys = new Set(mergedApprovals.map((a) => a.callKey));
    for (const a of pendingApprovalMap.values()) {
      if (!seenAppKeys.has(a.callKey)) {
        seenAppKeys.add(a.callKey);
        mergedApprovals.push(a);
      }
    }

    for (const { cont, firstRes } of pendingNestedContinuations) {
      if (firstRes.action === "parked_external_job" && firstRes.parkedJob) {
        if (!seenJobKeys.has(firstRes.parkedJob.callKey)) {
          seenJobKeys.add(firstRes.parkedJob.callKey);
          mergedJobs.push({
            ...firstRes.parkedJob,
            nestedBatchContinuation: cont,
          });
        }
      } else if (firstRes.settlement && !seenSetKeys.has(cont.batchCallKey)) {
        const batchResults: NestedBatchItemResult[] = [
          ...cont.priorResults,
          toNestedBatchItemResult(firstRes.settlement.toolName, firstRes.settlement),
        ];
        for (let idx = 0; idx < cont.remainingCalls.length; idx++) {
          const rem = cont.remainingCalls[idx]!;
          const itemIndex = cont.priorResults.length + 1 + idx;
          const settled = nestedEvidence(cont.batchCallKey, itemIndex).settled;
          if (settled) {
            batchResults.push(toNestedBatchItemResult(rem.name, settled));
          } else {
            batchResults.push({
              name: rem.name,
              status: "cancelled",
              output: "Cancelled before dispatch due to infrastructure failure.",
              notStartedReason: "cancelled_before_dispatch",
            });
          }
        }
        seenSetKeys.add(cont.batchCallKey);
        snapSettlements.push(
          buildNestedBatchWrapperSettlement({
            seq: 0,
            callKey: cont.batchCallKey,
            providerCallId: cont.batchProviderCallId,
            batchToolName: cont.batchToolName,
            results: batchResults,
            forceFailedStatus: true,
          }).settlement,
        );
      }
    }

    for (const intent of unreconciledIntentMap.values()) {
      const matchingApp = parkedApprovalByCallKey.get(intent.callKey);
      const parsedOwner = parseNestedBatchItemOwner(intent.callKey);
      const nestedCont =
        matchingApp?.nestedBatchContinuation ??
        (parsedOwner ? nestedContinuationByBatchCallKey.get(parsedOwner.batchCallKey) : undefined);
      const isNested = nestedCont !== undefined || parsedOwner !== undefined;
      const interruptedMsg = `Tool "${intent.toolName}" reconciliation interrupted before outcome could be confirmed.`;
      if (!seenUncKeys.has(intent.callKey) && !seenSetKeys.has(intent.callKey)) {
        seenUncKeys.add(intent.callKey);
        snapUnconfirmed.push({
          callKey: intent.callKey,
          toolName: intent.toolName,
          effectIdempotencyKey: intent.effectIdempotencyKey,
          targetResources: intent.targetResources,
          reason: `In-flight dispatch_intent for "${intent.toolName}" did not finish reconciliation before recovery failure.`,
        });
        snapWriterUpdates.push({
          kind: "writer_state_update",
          callKey: intent.callKey,
          ...(intent.jobId ? { jobId: intent.jobId } : {}),
          effectOutcome: "uncertain",
          writerLiveness: intent.finalCommitEpochFenced ? "terminated_verified" : "alive",
          ...(intent.finalCommitEpochFenced !== undefined
            ? { finalCommitEpochFenced: intent.finalCommitEpochFenced }
            : {}),
        });
        if (!isNested && !seenSetKeys.has(intent.callKey)) {
          seenSetKeys.add(intent.callKey);
          snapSettlements.push({
            kind: "tool_settlement",
            seq: 0,
            callKey: intent.callKey,
            providerCallId: intent.providerCallId,
            toolName: intent.toolName,
            status: "uncertain",
            content: [{ type: "text", text: interruptedMsg }],
            isError: true,
          });
        } else if (nestedCont && !seenSetKeys.has(nestedCont.batchCallKey)) {
          seenSetKeys.add(nestedCont.batchCallKey);
          const batchResults: NestedBatchItemResult[] = [
            ...nestedCont.priorResults,
            {
              name: intent.toolName,
              status: "uncertain",
              output: interruptedMsg,
            },
            ...nestedCont.remainingCalls.map((rem) => ({
              name: rem.name,
              status: "cancelled",
              output: "Cancelled before dispatch due to infrastructure failure.",
              notStartedReason: "cancelled_before_dispatch",
            })),
          ];
          snapSettlements.push(
            buildNestedBatchWrapperSettlement({
              seq: 0,
              callKey: nestedCont.batchCallKey,
              providerCallId: nestedCont.batchProviderCallId,
              batchToolName: nestedCont.batchToolName,
              results: batchResults,
              forceFailedStatus: true,
            }).settlement,
          );
        }
      }
      if (!parked && !isNested && !seenOrphanKeys.has(intent.callKey)) {
        seenOrphanKeys.add(intent.callKey);
        snapOrphanCalls.push({
          type: "tool_call",
          callKey: intent.callKey,
          providerCallId: intent.providerCallId,
          sourceIndex: intent.sourceIndex,
          name: intent.toolName,
          args: intent.args,
          argsDigest: intent.argsDigest,
          effectIdempotencyKey: intent.effectIdempotencyKey,
        });
      }
    }

    for (const w of unhandledOrphanWrappers.values()) {
      if (!parked && !seenOrphanKeys.has(w.callKey)) {
        seenOrphanKeys.add(w.callKey);
        snapOrphanCalls.push({
          type: "tool_call",
          callKey: w.callKey,
          providerCallId: w.providerCallId,
          sourceIndex: w.sourceIndex,
          name: w.toolName,
          args: w.args,
          argsDigest: w.argsDigest,
          effectIdempotencyKey: w.effectIdempotencyKey,
        });
      }
      if (!seenSetKeys.has(w.callKey)) {
        seenSetKeys.add(w.callKey);
        const rawCalls = batchPlans.get(w.callKey) ?? catalogByName.get(w.toolName)?.describeBatch?.(w.args) ?? [];
        const batchResults: NestedBatchItemResult[] = [];
        for (let k = 0; k < rawCalls.length; k++) {
          const entry = rawCalls[k]!;
          const settledLeaf = nestedEvidence(w.callKey, k).settled;
          if (settledLeaf) {
            batchResults.push(toNestedBatchItemResult(entry.name, settledLeaf));
          } else {
            batchResults.push({
              name: entry.name,
              status: "cancelled",
              output: "Cancelled before dispatch due to infrastructure failure.",
              notStartedReason: "cancelled_before_dispatch",
            });
          }
        }
        snapSettlements.push(
          buildNestedBatchWrapperSettlement({
            seq: 0,
            callKey: w.callKey,
            providerCallId: w.providerCallId,
            batchToolName: w.toolName,
            results: batchResults,
            forceFailedStatus: true,
          }).settlement,
        );
      }
    }
    snapOrphanCalls.sort((a, b) => (a.sourceIndex ?? 0) - (b.sourceIndex ?? 0));

    const failureParkedState: DurableParkedRunState = parked
      ? {
          ...parked,
          completedSettlements: deduplicateSettlementsByCallKey(snapSettlements),
          unconfirmedEffects: snapUnconfirmed,
          pendingApprovals: mergedApprovals,
          pendingExternalJobs: mergedJobs,
          deferredCalls: [...pendingDeferredMap.values()],
        }
      : inFlight
        ? {
            step: inFlight.step,
            attemptId: inFlight.attemptId,
            lastAssistantText: inFlight.lastAssistantText,
            origin: inFlight.origin,
            stopReason: inFlight.stopReason,
            assistantBlocks: inFlight.assistantBlocks,
            ...(inFlight.usage ? { usage: inFlight.usage } : {}),
            ...(inFlight.continuationToken ? { continuationToken: inFlight.continuationToken } : {}),
            completedSettlements: deduplicateSettlementsByCallKey(snapSettlements),
            unconfirmedEffects: snapUnconfirmed,
            pendingApprovals: mergedApprovals,
            pendingExternalJobs: mergedJobs,
            deferredCalls: [...orphanDeferredCalls],
            isConvergenceStep: inFlight.isConvergenceStep,
            hardBudgetExceededAfterSettle: inFlight.hardBudgetExceededAfterSettle,
            stepToolSnapshots: inFlight.stepToolSnapshots,
          }
        : {
            step: Math.max(1, reconstructed.currentStep),
            attemptId: `${runId}:recovered`,
            lastAssistantText: reconstructed.lastAssistantText,
            origin: resolveRecoveredOrigin(reconstructed),
            stopReason: "interrupted",
            assistantBlocks: snapOrphanCalls,
            completedSettlements: deduplicateSettlementsByCallKey(snapSettlements),
            unconfirmedEffects: snapUnconfirmed,
            pendingApprovals: mergedApprovals,
            pendingExternalJobs: mergedJobs,
            deferredCalls: [],
          };

    const extraEntries: JournalRecord["entry"][] = [
      ...consumedNotifications.map((c) => ({
        kind: "notification_consumed" as const,
        requestId: getNotificationSlotRawId(c.slot),
        slot: c.slot,
        ...(c.commandId ? { commandId: c.commandId } : {}),
      })),
      ...snapWriterUpdates,
      ...extraFactEvents.map((event) => ({ kind: "fact" as const, event })),
    ];
    const consumedCommandIds = [
      ...new Set(
        consumedNotifications
          .map((c) => c.commandId)
          .filter((id): id is string => typeof id === "string" && id.length > 0),
      ),
    ];
    return {
      batchPlans,
      parkedState: failureParkedState,
      extraEntries,
      consumedCommandIds,
      ...(failingCallKey !== undefined ? { failingCallKey } : {}),
      verifiedTerminatedJobCallKeys,
    };
  });

  type SingleExecResult =
    | {
        readonly kind: "settled";
        readonly settlement: ToolSettlementItem;
        readonly unconfirmed?: UnconfirmedEffectRecord;
      }
    | { readonly kind: "parked_approval"; readonly record: DurableParkedApprovalRecord }
    | { readonly kind: "parked_external_job"; readonly record: DurableParkedExternalJobRecord };

  type AdmittedCallPlan =
    | { readonly kind: "early"; readonly result: SingleExecResult }
    | {
        readonly kind: "admitted";
        readonly spec: EngineToolSpec;
        readonly execArgs: Readonly<Record<string, unknown>>;
        readonly execEffectClass: ToolEffectClass;
        readonly execConflictDomain: string;
        readonly execTargets: readonly NormalizedResourceKey[];
        readonly bindTerminate: boolean;
        readonly effectiveExpectedVersion?: string;
        readonly activeApprovedTicket?: ApprovalTicketSpec;
      };

  const evaluateLivePreDispatchStage = (
    toolName: string,
    effectClass: ToolEffectClass,
    ticket: ApprovalTicketSpec | undefined,
    phase: "pre_acquire" | "on_acquire" | "pre_commit" | "post_commit",
  ):
    | { readonly blocked: false }
    | {
        readonly blocked: true;
        readonly status: "cancelled" | "denied";
        readonly notStartedReason: NonNullable<ToolSettlementItem["notStartedReason"]>;
        readonly text: string;
      } => {
    if (!orchestrator.admitStart) {
      const error = ExecutionStartRefusedError.unavailable();
      return { blocked: true, status: error.status, notStartedReason: error.reason, text: error.message };
    }
    const cancelOrDeadline = isCancelAccepted() || isDeadlineExceeded() || abortSignal.aborted;
    const revoked = !cancelOrDeadline && isToolRevoked(toolName);
    const ticketExpired = !cancelOrDeadline && !revoked && isApprovalTicketExpired(ticket, getNowMs());
    const budgetBlocked =
      !cancelOrDeadline &&
      !revoked &&
      !ticketExpired &&
      effectClass !== "pure_read" &&
      checkHardBudgetExceeded();
    if (!cancelOrDeadline && !revoked && !ticketExpired && !budgetBlocked) {
      return { blocked: false };
    }
    const suffix =
      phase === "on_acquire"
        ? " on acquire"
        : phase === "pre_commit"
          ? " before dispatch"
          : phase === "post_commit"
            ? " immediately before execution"
            : "";
    return {
      blocked: true,
      status: revoked ? "denied" : "cancelled",
      notStartedReason: revoked
        ? "permission_revoked"
        : ticketExpired
          ? "approval_expired"
          : budgetBlocked
            ? "budget_exceeded"
            : "cancelled_before_dispatch",
      text: revoked
        ? `Permission revoked for tool "${toolName}"${suffix}.`
        : ticketExpired
          ? `Approval request "${ticket!.requestId}" expired${phase === "on_acquire" ? " on acquire" : ""} before execution.`
          : budgetBlocked
            ? `Tool call was not started${phase === "on_acquire" ? " on acquire" : phase === "post_commit" ? " immediately before execution" : ""} because hard budget was already exceeded.`
            : phase === "on_acquire"
              ? "Cancelled on acquire before dispatch."
              : phase === "post_commit"
                ? "Cancelled immediately before execution."
                : "Cancelled before dispatch.",
    };
  };

  /**
   * Single unified admission gate shared by leaf calls, unstarted batch wrappers,
   * and approved batch wrappers in recovery.
   */
  const admitRecoveryCallPreLockAndPolicy = async (
    call: {
      readonly sourceIndex: number;
      readonly callKey: string;
      readonly providerCallId: string;
      readonly toolName: string;
      readonly toolVersion?: string;
      readonly frozenSnapshot?: FrozenStepToolSnapshot;
      readonly args: Readonly<Record<string, unknown>>;
      readonly argsDigest: string;
      readonly effectClass: ToolEffectClass;
      readonly conflictDomain: string;
      readonly targetResources: readonly NormalizedResourceKey[];
      readonly approvedRequestId?: string;
      readonly approvedTicket?: ApprovalTicketSpec;
      readonly expectedResourceVersion?: string;
      readonly terminateAfterCall?: boolean;
      readonly wasEdited?: boolean;
      readonly consumeNotificationSlot?: NotificationSlotTarget;
      readonly consumeNotificationCommandId?: string;
      readonly allowParkOnApproval?: boolean;
      readonly isMetaWrapper?: boolean;
      readonly initialAuthorizeDenyReason?: "policy_denied" | "policy_denied_on_acquire";
      readonly nestedBatchContinuation?: DurableNestedBatchContinuation;
    },
    withHeldLock: <T>(
      execTargets: readonly NormalizedResourceKey[],
      execEffectClass: ToolEffectClass,
      execConflictDomain: string,
      fn: (lockCtrl: {
        readonly releaseLockOnce: () => void;
        readonly lease?: ResourceLockLease; readonly markRetainLock: () => void;
      }) => Promise<T>,
    ) => Promise<T>,
    executeAdmitted?: (
      admitted: Extract<AdmittedCallPlan, { readonly kind: "admitted" }>,
      lockCtrl: { readonly releaseLockOnce: () => void; readonly lease?: ResourceLockLease; readonly markRetainLock: () => void },
    ) => Promise<SingleExecResult>,
  ): Promise<AdmittedCallPlan | SingleExecResult> => {
    const isMetaWrapper = call.isMetaWrapper === true;
    const isNested = call.nestedBatchContinuation !== undefined;
    const mkSettlement = (
      fields: Omit<ToolSettlementItem, "kind" | "seq" | "callKey" | "providerCallId" | "toolName">,
    ): ToolSettlementItem => ({
      kind: "tool_settlement",
      seq: nextSeq(),
      callKey: call.callKey,
      providerCallId: call.providerCallId,
      toolName: call.toolName,
      ...(isMetaWrapper ? { isMetaWrapper: true } : {}),
      ...fields,
    });
    const consumeSlotIfPresent = (): void => {
      if (call.consumeNotificationSlot) {
        recordConsumedNotification(call.consumeNotificationSlot, call.consumeNotificationCommandId);
      }
    };

    if (isGovernanceAuthorityMissing?.() === true) {
      consumeSlotIfPresent();
      return {
        kind: "early",
        result: {
          kind: "settled",
          settlement: mkSettlement({
            status: "denied",
            content: [
              {
                type: "text",
                text: `Refused recovery dispatch for "${call.toolName}": external governance/budget authority is required on cold resume.`,
              },
            ],
            isError: true,
            notStartedReason: "governance_authority_missing",
          }),
        },
      };
    }

    if (isMetaWrapper && checkHardBudgetExceeded()) {
      consumeSlotIfPresent();
      return {
        kind: "early",
        result: {
          kind: "settled",
          settlement: mkSettlement({
            status: "cancelled",
            content: [
              {
                type: "text",
                text: "Tool call was not started because hard budget was already exceeded.",
              },
            ],
            isError: true,
            notStartedReason: "budget_exceeded",
          }),
        },
      };
    }

    const integrity = verifyLiveToolIntegrity({
      toolName: call.toolName,
      spec: catalogByName.get(call.toolName),
      frozenSnapshot: call.frozenSnapshot,
      activeStepToolSnapshots,
      expectedVersion:
        call.toolVersion ?? reconstructed.persistedSpec?.toolVersions?.[call.toolName],
      isNested,
      expectMetaWrapper: isMetaWrapper,
      metaToolNames,
      metaBatchWrapperNames,
    });
    if (!integrity.ok) {
      consumeSlotIfPresent();
      return {
        kind: "early",
        result: {
          kind: "settled",
          settlement: mkSettlement({
            status: integrity.status,
            content: [{ type: "text", text: integrity.text }],
            isError: true,
            notStartedReason: integrity.notStartedReason,
          }),
        },
      };
    }
    const spec = integrity.spec;

    const validatedArgs = validateToolArgsObject(call.args, spec.schema);
    if (!validatedArgs.ok || !validatedArgs.value) {
      consumeSlotIfPresent();
      return {
        kind: "early",
        result: {
          kind: "settled",
          settlement: mkSettlement({
            status: "error",
            content: [
              {
                type: "text",
                text:
                  validatedArgs.error ??
                  (isMetaWrapper
                    ? "Batch wrapper arguments failed JSON Schema validation on resume."
                    : "Arguments failed JSON Schema validation on resume."),
              },
            ],
            isError: true,
            notStartedReason: call.wasEdited ? "edited_args_schema_invalid" : "args_schema_invalid",
          }),
        },
      };
    }
    const execArgs = validatedArgs.value;
    const execEffectClass = spec.effectClass ?? call.effectClass;
    const execConflictDomain = spec.conflictDomain ?? call.conflictDomain;
    const liveTargets = await resolveToolTargetResources(
      spec,
      execArgs,
      execConflictDomain,
      "propagate_error",
    );

    if (
      !call.wasEdited &&
      (call.approvedRequestId !== undefined || (isMetaWrapper && call.approvedTicket !== undefined)) &&
      call.targetResources.length > 0 &&
      !sameNormalizedResourceKeySet(call.targetResources, liveTargets)
    ) {
      consumeSlotIfPresent();
      return {
        kind: "early",
        result: {
          kind: "settled",
          settlement: mkSettlement({
            status: "denied",
            content: [
              {
                type: "text",
                text: `Resolved target resources changed for "${call.toolName}" while parked; refused pre-dispatch.`,
              },
            ],
            isError: true,
            notStartedReason: "resource_identity_changed",
          }),
        },
      };
    }
    const execTargets = liveTargets;

    const preAcquireGate = evaluateLivePreDispatchStage(
      spec.name,
      execEffectClass,
      call.approvedTicket,
      "pre_acquire",
    );
    if (preAcquireGate.blocked) {
      consumeSlotIfPresent();
      return {
        kind: "early",
        result: {
          kind: "settled",
          settlement: mkSettlement({
            status: preAcquireGate.status,
            content: [{ type: "text", text: preAcquireGate.text }],
            isError: isNotStartedErrorFlag(preAcquireGate.notStartedReason),
            notStartedReason: preAcquireGate.notStartedReason,
          }),
        },
      };
    }

    return withHeldLock(execTargets, execEffectClass, execConflictDomain, async (lockCtrl) => {
      if (!isMetaWrapper) {
        const onAcquireGate = evaluateLivePreDispatchStage(
          spec.name,
          execEffectClass,
          call.approvedTicket,
          "on_acquire",
        );
        if (onAcquireGate.blocked) {
          consumeSlotIfPresent();
          const res: SingleExecResult = {
            kind: "settled",
            settlement: mkSettlement({
              status: onAcquireGate.status,
              content: [{ type: "text", text: onAcquireGate.text }],
              isError: isNotStartedErrorFlag(onAcquireGate.notStartedReason),
              notStartedReason: onAcquireGate.notStartedReason,
            }),
          };
          return executeAdmitted ? res : ({ kind: "early", result: res } as const);
        }
      }

      let bindTerminate = call.terminateAfterCall === true;
      let effectiveExpectedVersion = call.expectedResourceVersion;
      let activeApprovedTicket = call.approvedTicket;
      const postAcquirePolicy = await evaluatePostAcquirePolicy({
        mode: activeApprovedTicket
          ? {
              kind: "post_approval_acquire",
              approvedTicket: activeApprovedTicket,
              wasEdited: call.wasEdited === true,
              isDurableJournal: true,
              getNowMs,
            }
          : {
              kind: "cold_unapproved_acquire",
              alreadyDispatchedBeforeCrash: false,
              allowParkOnApproval: call.allowParkOnApproval === true,
              ...(call.initialAuthorizeDenyReason
                ? { initialAuthorizeDenyReason: call.initialAuthorizeDenyReason }
                : {}),
            },
        runId,
        callKey: call.callKey,
        writerEpoch,
        toolName: spec.name,
        toolVersion: spec.version,
        effectClass: execEffectClass,
        conflictDomain: execConflictDomain,
        targetResources: execTargets,
        args: execArgs,
        argsDigest: call.argsDigest,
        expectedResourceVersion: effectiveExpectedVersion,
        priorTerminateAfterCall: bindTerminate,
        policyGate,
      });

      if (!postAcquirePolicy.ok) {
        if (postAcquirePolicy.kind === "park_approval") {
          const ticket = await bindInspectedResourceVersionToTicket(
            spec,
            execArgs,
            postAcquirePolicy.ticket,
          );
          extraFactEvents.push({
            channel: "fact",
            runId,
            seq: nextSeq(),
            version: 0,
            type: "approval_requested",
            ticket,
          });
          const parkRes: SingleExecResult = {
            kind: "parked_approval",
            record: {
              sourceIndex: call.sourceIndex,
              callKey: call.callKey,
              providerCallId: call.providerCallId,
              toolName: spec.name,
              ...(spec.version ? { toolVersion: spec.version } : {}),
              args: execArgs,
              argsDigest: call.argsDigest,
              effectClass: execEffectClass,
              conflictDomain: execConflictDomain,
              targetResources: execTargets,
              ticket,
              ...(postAcquirePolicy.terminateAfterCall ? { terminateAfterCall: true } : {}),
              ...(isMetaWrapper ? { isMetaWrapper: true } : {}),
              ...(call.nestedBatchContinuation
                ? { nestedBatchContinuation: call.nestedBatchContinuation }
                : {}),
            },
          };
          return executeAdmitted ? parkRes : ({ kind: "early", result: parkRes } as const);
        }
        consumeSlotIfPresent();
        const denyRes: SingleExecResult = {
          kind: "settled",
          settlement: mkSettlement({
            status: postAcquirePolicy.status,
            content: [{ type: "text", text: postAcquirePolicy.text }],
            isError: true,
            notStartedReason: postAcquirePolicy.notStartedReason,
          }),
        };
        return executeAdmitted ? denyRes : ({ kind: "early", result: denyRes } as const);
      }

      bindTerminate = postAcquirePolicy.terminateAfterCall;
      effectiveExpectedVersion = postAcquirePolicy.expectedResourceVersion;
      if (postAcquirePolicy.effectiveApprovalTicket) {
        activeApprovedTicket = postAcquirePolicy.effectiveApprovalTicket;
      }

      {
        const casPrecheck = await verifyExpectedResourceVersionPrecondition(
          spec,
          execEffectClass,
          execArgs,
          effectiveExpectedVersion,
        );
        if (!casPrecheck.ok) {
          consumeSlotIfPresent();
          const casRes: SingleExecResult = {
            kind: "settled",
            settlement: mkSettlement({
              status: casPrecheck.status,
              content: [{ type: "text", text: casPrecheck.text }],
              isError: true,
              notStartedReason: casPrecheck.notStartedReason,
            }),
          };
          return executeAdmitted ? casRes : ({ kind: "early", result: casRes } as const);
        }
      }

      const preCommitGate = evaluateLivePreDispatchStage(
        spec.name,
        execEffectClass,
        activeApprovedTicket,
        "pre_commit",
      );
      if (preCommitGate.blocked) {
        consumeSlotIfPresent();
        const gateRes: SingleExecResult = {
          kind: "settled",
          settlement: mkSettlement({
            status: preCommitGate.status,
            content: [{ type: "text", text: preCommitGate.text }],
            isError: isNotStartedErrorFlag(preCommitGate.notStartedReason),
            notStartedReason: preCommitGate.notStartedReason,
          }),
        };
        return executeAdmitted ? gateRes : ({ kind: "early", result: gateRes } as const);
      }

      const admittedPlan: Extract<AdmittedCallPlan, { readonly kind: "admitted" }> = {
        kind: "admitted",
        spec,
        execArgs,
        execEffectClass,
        execConflictDomain,
        execTargets,
        bindTerminate,
        ...(effectiveExpectedVersion !== undefined ? { effectiveExpectedVersion } : {}),
        ...(activeApprovedTicket ? { activeApprovedTicket } : {}),
      };
      return executeAdmitted ? executeAdmitted(admittedPlan, lockCtrl) : admittedPlan;
    });
  };

  const executeApprovedOrDeferredCall = async (call: {
    readonly scopeSignal?: AbortSignal;
    readonly sourceIndex: number;
    readonly callKey: string;
    readonly providerCallId: string;
    readonly toolName: string;
    readonly toolVersion?: string;
    readonly frozenSnapshot?: FrozenStepToolSnapshot;
    readonly args: Readonly<Record<string, unknown>>;
    readonly argsDigest: string;
    readonly effectClass: ToolEffectClass;
    readonly conflictDomain: string;
    readonly targetResources: readonly NormalizedResourceKey[];
    readonly approvedRequestId?: string;
    readonly approvedTicket?: ApprovalTicketSpec;
    readonly expectedResourceVersion?: string;
    readonly terminateAfterCall?: boolean;
    readonly wasEdited?: boolean;
    readonly consumeNotificationSlot?: NotificationSlotTarget;
    readonly consumeNotificationCommandId?: string;
    readonly allowParkOnApproval?: boolean;
    readonly nestedBatchContinuation?: DurableNestedBatchContinuation;
  }): Promise<SingleExecResult> => {
    const abortSignal = call.scopeSignal ?? input.abortSignal;
    const effectIdempotencyKey = `${runId}:${call.callKey}`;
    const mkSettlement = (
      fields: Omit<ToolSettlementItem, "kind" | "seq" | "callKey" | "providerCallId" | "toolName">,
    ): ToolSettlementItem => ({
      kind: "tool_settlement",
      seq: nextSeq(),
      callKey: call.callKey,
      providerCallId: call.providerCallId,
      toolName: call.toolName,
      ...fields,
    });

    const outcome = await admitRecoveryCallPreLockAndPolicy(
      call,
      async (execTargets, execEffectClass, execConflictDomain, fn) => {
        await orchestrator.ensureDomainLocksReconstructed(execConflictDomain);
        let releaseSlot: (()=>void) | undefined;
        const lockLease = await lockCoordinator.acquire(
          execTargets,
          execEffectClass === "pure_read" ? "read" : "write",
          abortSignal,
          input.executionSlots ? {execution:{slots:input.executionSlots,granted:(release)=>{releaseSlot=release;}}} : undefined,
        );
        if (input.executionSlots && !releaseSlot) {
          lockLease.release();
          throw new ExecutionStartRefusedError("execution_slot_unavailable","denied","The coordinator did not grant execution capacity.");
        }
        let lockReleased = false;
        let retainLock = false;
        const releaseLockOnce = (): void => {
          if (lockReleased) return;
          lockReleased = true;
          lockLease.release();
        };
        try {
          return await fn({
            lease:lockLease,
            releaseLockOnce,
            markRetainLock: () => {
              retainLock = true;
            },
          });
        } finally {
          releaseSlot?.();
          if (!retainLock) {
            releaseLockOnce();
          }
        }
      },
      async (admitted, lockCtrl) => {
        const {
          spec,
          execArgs,
          execEffectClass,
          execConflictDomain,
          execTargets,
          bindTerminate,
          effectiveExpectedVersion,
          activeApprovedTicket,
        } = admitted;
        const dispatchPermit = `permit-${writerEpoch}-${call.callKey}`;
        if (execEffectClass !== "pure_read") {
          writerLivenessGuard.markDispatchedUnbound(call.callKey, dispatchPermit);
        }

        const preCommitExtras: JournalRecord["entry"][] = [];
        let newlyAddedConsumedSlotKey: string | undefined;
        if (call.consumeNotificationSlot) {
          const consumedSlotKey = encodeNotificationSlotKey(call.consumeNotificationSlot);
          if (!consumedSlotKeySet.has(consumedSlotKey)) {
            consumedSlotKeySet.add(consumedSlotKey);
            newlyAddedConsumedSlotKey = consumedSlotKey;
            preCommitExtras.push({
              kind: "notification_consumed",
              requestId: getNotificationSlotRawId(call.consumeNotificationSlot),
              slot: call.consumeNotificationSlot,
              ...(call.consumeNotificationCommandId
                ? { commandId: call.consumeNotificationCommandId }
                : {}),
            });
          }
        }

        try {
          await commitDispatchIntent(
            {
              kind: "dispatch_intent",
              callKey: call.callKey,
              providerCallId: call.providerCallId,
              sourceIndex: call.sourceIndex,
              toolName: spec.name,
              ...(spec.version ? { toolVersion: spec.version } : {}),
              effectClass: execEffectClass,
              effectIdempotencyKey,
              argsDigest: call.argsDigest,
              args: execArgs,
              ...(effectiveExpectedVersion !== undefined
                ? { expectedResourceVersion: effectiveExpectedVersion }
                : {}),
              dispatchPermit,
              ...(bindTerminate ? { terminateAfterCall: true } : {}),
              targetResources: execTargets,
              conflictDomain: execConflictDomain,
              effectOutcome: "pending",
              writerLiveness: "alive",
            },
            {
              channel: "fact",
              runId,
              seq: nextSeq(),
              version: 0,
              type: "tool_dispatched",
              dispatchPermit,
              callKey: call.callKey,
              toolName: spec.name,
              effectClass: execEffectClass,
              targetResources: execTargets,
              writerEpoch,
              effectIdempotencyKey,
            },
            preCommitExtras,
          );
        } catch (commitErr) {
          if (newlyAddedConsumedSlotKey !== undefined) {
            consumedSlotKeySet.delete(newlyAddedConsumedSlotKey);
          }
          if (execEffectClass !== "pure_read") {
            writerLivenessGuard.recordLocalStoppedNoJob(call.callKey);
          }
          throw commitErr;
        }

        let execOutcome: ToolExecutionOutcome;
        let invoked = false;
        const delegation = !call.nestedBatchContinuation ? bindParent(call) : undefined;
        orchestrator.markLocalWriterActive(runId, call.callKey);
        try {
          execOutcome = await runBoundedToolExecution({
            parentDelegation:delegation,dataLease:lockCtrl.lease,
            admitStart: orchestrator.admitStart,
            checkLocalStart: () => {
              const gate = evaluateLivePreDispatchStage(spec.name, execEffectClass, activeApprovedTicket, "post_commit");
              if (gate.blocked) throw new ExecutionStartRefusedError(gate.notStartedReason, gate.status, gate.text);
            },
            onAboutToInvoke: () => { invoked = true; },
            runId,
            writerEpoch,
            spec,
            args: execArgs,
            callKey: call.callKey,
            dispatchPermit,
            effectIdempotencyKey,
            ...(effectiveExpectedVersion !== undefined
              ? { expectedResourceVersion: effectiveExpectedVersion }
              : {}),
            parentAbortSignal: abortSignal,
            ...(spillPort ? { spillPort } : {}),
            ...(onToolProgress ? { onToolProgress } : {}),
          });
        } catch (err) {
          if (!invoked && !(err instanceof ExecutionStartRefusedError)) throw err;
          if (!invoked && err instanceof ExecutionStartRefusedError) {
            const gateSettlement = mkSettlement({
              status: err.status,
              content: [{ type: "text", text: err.message }],
              isError: isNotStartedErrorFlag(err.reason),
              notStartedReason: err.reason,
            });
            if (execEffectClass !== "pure_read") {
              writerLivenessGuard.recordLocalStoppedNoJob(call.callKey);
              await recordWriterUpdate({
                kind: "writer_state_update",
                callKey: call.callKey,
                effectOutcome: "failed",
                writerLiveness: "terminated_verified",
                settledSnapshot: gateSettlement,
              });
            }
            return {
              kind: "settled",
              settlement: gateSettlement,
            };
          }
          const msg = err instanceof Error ? err.message : String(err);
          const isNonReadWriter = execEffectClass !== "pure_read";
          let isMutationUncertain = false;
          let retainLock = false;
          if (isNonReadWriter && err instanceof BoundedToolAbortError && err.isStillRunning()) {
            isMutationUncertain = true;
            retainLock = true;
            lockCtrl.markRetainLock();
            writerLivenessGuard.retainLockForLateWriter({
              callKey: call.callKey,
              err,
              releaseLockOnce: lockCtrl.releaseLockOnce,
              shouldTryCancelAccepted: () => abortSignal.aborted || isCancelAccepted(),
            });
          } else {
            const reconciled = writerLivenessGuard.reconcileRejectedWriter({
              callKey: call.callKey,
              err,
              isNonReadWriter,
              isMetaBatchWrapper: false,
              toolExecuteInvoked: true,
              lockLeaseHeld: true,
              releaseLockOnce: lockCtrl.releaseLockOnce,
              holderAlreadyRegistered: false,
            });
            isMutationUncertain = reconciled.isMutationUncertain;
            retainLock = reconciled.retainLockUntilWriterStops;
            if (retainLock) lockCtrl.markRetainLock();
          }
          let unconfirmed: UnconfirmedEffectRecord | undefined;
          if (isMutationUncertain) {
            orchestrator.forbidEffectKey(runId, effectIdempotencyKey);
            unconfirmed = {
              callKey: call.callKey,
              toolName: spec.name,
              effectIdempotencyKey,
              targetResources: execTargets,
              reason: `Resumed execution failed without verified clean outcome: ${msg}`,
            };
          }
          const errSettlement = applyCallTerminateBinding(
            mkSettlement({
              status: isMutationUncertain ? "uncertain" : "error",
              content: [{ type: "text", text: msg }],
              isError: true,
            }),
            bindTerminate,
          );
          observeSettledTermination(errSettlement);
          await recordWriterUpdate({
            kind: "writer_state_update",
            callKey: call.callKey,
            effectOutcome: isMutationUncertain ? "uncertain" : "failed",
            writerLiveness: retainLock ? "alive" : "terminated_verified",
            settledSnapshot: errSettlement,
          });
          return {
            kind: "settled",
            settlement: errSettlement,
            ...(unconfirmed ? { unconfirmed } : {}),
          };
        } finally {
          orchestrator.unmarkLocalWriterActive(runId, call.callKey);
        }

        if (execOutcome.kind === "accepted") {
          const record = await recordAcceptedJob({
            sourceIndex: call.sourceIndex, callKey: call.callKey, providerCallId: call.providerCallId, toolName: spec.name, effectIdempotencyKey,
            conflictDomain: execConflictDomain, targetResources: execTargets,
            ...(bindTerminate ? {terminateAfterCall: true} : {}),
            ...(call.nestedBatchContinuation ? {nestedBatchContinuation: call.nestedBatchContinuation} : {}),
          }, execOutcome, lockCtrl);
          return {kind: "parked_external_job", record};
        }

        const completedOutcome = execOutcome;
        const isErr = completedOutcome.isError === true;
        const content: readonly InputPart[] =
          typeof completedOutcome.content === "string"
            ? [{ type: "text", text: completedOutcome.content }]
            : completedOutcome.content;
        const okSettlement = applyCallTerminateBinding(
          mkSettlement({
            status: isErr ? "error" : "ok",
            content,
            isError: isErr,
            ...(completedOutcome.writeReceipt
              ? { writeReceipt: completedOutcome.writeReceipt }
              : {}),
            ...(completedOutcome.outputTruncated ? { outputTruncated: true } : {}),
            ...(completedOutcome.outputSha256
              ? { outputSha256: completedOutcome.outputSha256 }
              : {}),
            ...(completedOutcome.totalOutputBytes !== undefined
              ? { totalOutputBytes: completedOutcome.totalOutputBytes }
              : {}),
            ...(completedOutcome.spillRef ? { spillRef: completedOutcome.spillRef } : {}),
            ...(completedOutcome.spillStatus ? { spillStatus: completedOutcome.spillStatus } : {}),
            ...(completedOutcome.spillError ? { spillError: completedOutcome.spillError } : {}),
          }),
          bindTerminate,
        );
        observeSettledTermination(okSettlement);
        if (execEffectClass !== "pure_read") {
          writerLivenessGuard.recordLocalStoppedNoJob(call.callKey);
          await recordWriterUpdate({
            kind: "writer_state_update",
            callKey: call.callKey,
            effectOutcome: isErr ? "failed" : "committed",
            writerLiveness: "terminated_verified",
            settledSnapshot: okSettlement,
          });
        }
        return {
          kind: "settled",
          settlement: okSettlement,
        };
      },
    );

    if ("result" in outcome && outcome.kind === "early") {
      return outcome.result;
    }
    return outcome as SingleExecResult;
  };

  const failNestedBatchAndCancelRemainder = (
    cont: DurableNestedBatchContinuation,
    failedToolName: string,
    failedCallKey: string,
    failedProviderCallId: string,
    errMsg: string,
    startItemIndex: number,
    priorBatchResults: readonly NestedBatchItemResult[],
    remainingAfterFailed: readonly {
      readonly name: string;
      readonly args: Readonly<Record<string, unknown>>;
    }[],
    keyStyle: "item" | "nested",
  ): void => {
    emitNestedLeafFact({
      kind: "tool_settlement",
      seq: nextSeq(),
      callKey: failedCallKey,
      providerCallId: failedProviderCallId,
      toolName: failedToolName,
      status: "error",
      content: [{ type: "text", text: errMsg }],
      isError: true,
      notStartedReason: "dispatch_failed",
    });
    const batchResults: NestedBatchItemResult[] = [
      ...priorBatchResults,
      {
        name: failedToolName,
        status: "error",
        output: errMsg,
        notStartedReason: "dispatch_failed",
      },
    ];
    for (let rIdx = 0; rIdx < remainingAfterFailed.length; rIdx++) {
      const rest = remainingAfterFailed[rIdx]!;
      const idx = startItemIndex + rIdx;
      const restCallKey = `${cont.batchCallKey}:${keyStyle}:${idx}`;
      const restProviderCallId = `${cont.batchProviderCallId}:${keyStyle}:${idx}`;
      const evidence = nestedEvidence(cont.batchCallKey, idx);
      const recRest = evidence.settled;
      if (recRest) {
        evidence.consume();
        emitNestedLeafFact(recRest);
        batchResults.push(toNestedBatchItemResult(rest.name, recRest));
      } else {
        const cancelText = "Cancelled before dispatch due to infrastructure failure.";
        emitNestedLeafFact({
          kind: "tool_settlement",
          seq: nextSeq(),
          callKey: restCallKey,
          providerCallId: restProviderCallId,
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
  }, keyStyle: "item" | "nested", wrapperTriggeredTerminate: boolean, priorLeaf?: (index: number) => NestedBatchPlan[number] | undefined) {
    function verifyIdentity(index: number, entry: NestedBatchPlan[number]) {
      const evidence = nestedEvidence(w.callKey, index);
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
      k: number, remaining: NestedBatchPlan, batchResults: readonly NestedBatchItemResult[]): Promise<NestedToolInvocationOutcome> {
      const entry = { name, args };
      const nestedKey = `${w.callKey}:${keyStyle}:${k}`;
      const evidence = verifyIdentity(k, entry);
      const settledLeaf = evidence.prior;
      if (settledLeaf) {
        evidence.consume();
        emitNestedLeafFact(settledLeaf);
        if (settledLeaf.triggeredTerminateAfterCall === true) {
          terminateAfterCallTriggered = true;
          wrapperTriggeredTerminate = true;
          if (settledLeaf.terminateCallFailed) terminateCallFailed = true;
        }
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

      const frozenLeaf = activeStepToolSnapshots?.[entry.name];
      if (
        (activeStepToolSnapshots !== undefined &&
          (frozenLeaf === undefined || frozenLeaf.isMetaTool === true)) ||
        metaToolNames?.has(entry.name) === true
      ) {
        const missingMsg = `Unknown or unavailable nested tool "${entry.name}".`;
        const settlement: ToolSettlementItem = {
          kind: "tool_settlement",
          seq: nextSeq(),
          callKey: nestedKey,
          providerCallId: `${w.providerCallId}:${keyStyle}:${k}`,
          toolName: entry.name,
          status: "error",
          content: [{ type: "text", text: missingMsg }],
          isError: true,
          notStartedReason: "tool_removed",
        };
        emitNestedLeafFact(settlement);
        return { kind: "settled", settlement };
      }
      const leafEffectClass =
        frozenLeaf?.effectClass ?? catalogByName.get(entry.name)?.effectClass ?? "external";
      const leafBudgetBlocked = checkHardBudgetExceeded() && leafEffectClass !== "pure_read";
      const leafMutationsLocked =
        (inFlight !== null && !inFlight.mutationsUnlocked && leafEffectClass !== "pure_read") ||
        leafBudgetBlocked;
      const hasPriorUncertain =
        batchResults.some((r) => r.status === "uncertain") ||
        reconstructed.unconfirmedEffects.length > 0 ||
        unconfirmedEffects.length > 0;
      if (
        leafMutationsLocked ||
        hasPriorUncertain ||
        isCancelAccepted() ||
        isDeadlineExceeded() ||
        terminateAfterCallTriggered ||
        scopeSignal.aborted
      ) {
        const skipReason = leafMutationsLocked
          ? leafBudgetBlocked || inFlight?.hardBudgetExceededAfterSettle
            ? "budget_exceeded"
            : "truncated_before_turn_end"
          : hasPriorUncertain
            ? "predecessor_uncertain"
            : terminateAfterCallTriggered
              ? "terminated_by_peer_call"
              : "cancelled_before_dispatch";
        const skipText = leafMutationsLocked
          ? leafBudgetBlocked || inFlight?.hardBudgetExceededAfterSettle
            ? "Tool call was not started because hard budget was already exceeded on this turn."
            : "Tool call was not executed because the model turn did not complete cleanly."
          : hasPriorUncertain
            ? "Paused/skipped because predecessor effect is uncertain."
            : terminateAfterCallTriggered
              ? "Not started because a peer call triggered terminateAfterCall."
              : "Cancelled before dispatch.";
        const settlement: ToolSettlementItem = {
          kind: "tool_settlement",
          seq: nextSeq(),
          callKey: nestedKey,
          providerCallId: `${w.providerCallId}:${keyStyle}:${k}`,
          toolName: entry.name,
          status: "cancelled",
          content: [{ type: "text", text: skipText }],
          isError: isNotStartedErrorFlag(skipReason),
          notStartedReason: skipReason,
        };
        emitNestedLeafFact(settlement);
        return { kind: "settled", settlement };
      }

      let execRes: SingleExecResult;
      try {
        const remSpec = catalogByName.get(entry.name);
        const remDigest = computeArgsDigest(entry.args);
        const remDomain = frozenLeaf?.conflictDomain ?? remSpec?.conflictDomain ?? "*";
        const remTargets = remSpec
          ? await resolveToolTargetResources(remSpec, entry.args, remDomain, "propagate_error")
          : [`domain:${remDomain}:*`];
        execRes = await executeApprovedOrDeferredCall({
          scopeSignal,
          sourceIndex: w.sourceIndex,
          callKey: nestedKey,
          providerCallId: `${w.providerCallId}:${keyStyle}:${k}`,
          toolName: entry.name,
          ...(frozenLeaf ? { frozenSnapshot: frozenLeaf } : {}),
          args: entry.args,
          argsDigest: remDigest,
          effectClass: leafEffectClass,
          conflictDomain: remDomain,
          targetResources: remTargets,
          allowParkOnApproval: true,
          nestedBatchContinuation: nextCont,
        });
      } catch (nestedErr) {
        failingCallKey = nestedKey;
        const errMsg = nestedErr instanceof Error ? nestedErr.message : String(nestedErr);
        unhandledOrphanWrappers.delete(w.callKey);
        failNestedBatchAndCancelRemainder(
          nextCont,
          entry.name,
          nestedKey,
          `${w.providerCallId}:${keyStyle}:${k}`,
          errMsg,
          k + 1,
          batchResults,
          remaining,
          keyStyle,
        );
        throw nestedErr;
      }

      if (execRes.kind === "parked_approval") {
        stillPendingApprovals.push(execRes.record);
        unhandledOrphanWrappers.delete(w.callKey);
        return { kind: "parked_approval", record: execRes.record, ticket: execRes.record.ticket };
      }
      if (execRes.kind === "parked_external_job") {
        stillPendingJobs.push(execRes.record);
        unhandledOrphanWrappers.delete(w.callKey);
        return { kind: "parked_external_job", record: execRes.record };
      }
      if (execRes.unconfirmed) addUnconfirmed(execRes.unconfirmed);
      emitNestedLeafFact(execRes.settlement);
      if (execRes.settlement.triggeredTerminateAfterCall === true) {
        wrapperTriggeredTerminate = true;
      }
      return { kind: "settled", settlement: execRes.settlement };
    }

    async function finishBatch(result: ToolNestedBatchOutcome | ToolCompletedOutcome): Promise<void> {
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
          leafTerminateFailed: terminateCallFailed,
        });
        if (built.terminateTriggered) {
          terminateAfterCallTriggered = true;
          if (built.terminateFailed) terminateCallFailed = true;
        }
        let settlement = built.settlement;
        if (result.kind === "completed") {
          const { kind: _kind, content, ...metadata } = result;
          settlement = { ...settlement, ...metadata, content: typeof content === "string" ? [{ type: "text", text: content }] : content };
        }
        settlement = await limitSettlementOutput(settlement,
          activeStepToolSnapshots?.[w.toolName]?.maxOutputBytes ?? catalogByName.get(w.toolName)?.maxOutputBytes, spillPort);
        await recordWriterUpdate({          
kind: "writer_state_update", callKey: w.callKey, effectOutcome: settlement.isError ? "failed" : "committed",
          writerLiveness: "terminated_verified", settledSnapshot: settlement        
});
        settlements.push(settlement);
      }
    }
    return { invokeLeaf, finishBatch, verifyIdentity };
  }

  const advanceNestedBatchContinuation = async (
    cont: DurableNestedBatchContinuation, settledItem: ToolSettlementItem,
  ): Promise<void> => {
    emitNestedLeafFact(settledItem);
    // The program already returned this typed continuation before releasing its stack.
    const results = [...cont.priorResults, toNestedBatchItemResult(settledItem.toolName, settledItem)];
    const driver = recoveredBatchDriver({
      callKey: cont.batchCallKey, providerCallId: cont.batchProviderCallId, sourceIndex: cont.batchSourceIndex,
      toolName: cont.batchToolName, wrapperTerminateAfterCall: cont.wrapperTerminateAfterCall,
    }, "item", settledItem.triggeredTerminateAfterCall === true, index => cont.remainingCalls[index - cont.priorResults.length - 1]);
    for (const [offset, call] of cont.remainingCalls.entries()) {
      const nested = await driver.invokeLeaf(call.name, call.args, abortSignal, results.length, cont.remainingCalls.slice(offset + 1), results);
      if (nested.kind !== "settled") return;
      results.push(toNestedBatchItemResult(call.name, nested.settlement));
    }
    await driver.finishBatch({ kind: "nested_batch", results });
  };

  // 1A. Reconcile ALL unsettled `dispatch_intent`s (Cutpoint 2) FIRST before advancing any nested batch suffix!
  // Resolve each admitted child's own effect before its ordinary parent can request it again.
  const ordinaryChildren = new Map<string, ReconstructedDispatchIntent[]>();
  for (const intent of unsettled) {
    const owner = recordedParent(reconstructed.allIntentsByCallKey, intent);
    if (!owner || owner.isMetaWrapper) continue;
    const children = ordinaryChildren.get(owner.callKey) ?? [];
    children.push(intent);
    ordinaryChildren.set(owner.callKey, children);
  }
  for (const intent of unsettled.flatMap(intent => [...(ordinaryChildren.get(intent.callKey) ?? []), intent])) {
    if (handledCallKeys.has(intent.callKey)) continue;
    handledCallKeys.add(intent.callKey);

    const matchingParkedApproval = parkedApprovalByCallKey.get(intent.callKey);
    if (matchingParkedApproval) {
      const appSlot: NotificationSlotTarget = {
        kind: "approval",
        requestId: matchingParkedApproval.ticket.requestId,
      };
      const appSlotKey = encodeNotificationSlotKey(appSlot);
      recordConsumedNotification(
        appSlot,
        reconstructed.bufferedNotifications.get(appSlotKey)?.commandId,
      );
    }

    const toolSpec = catalogByName.get(intent.toolName);
    const effectiveReconcileIntent =
      matchingParkedApproval?.terminateAfterCall === true && !intent.terminateAfterCall
        ? { ...intent, terminateAfterCall: true }
        : intent;
    let res: ReconciledIntentResolution;
    try {
      res = await orchestrator.reconcileUnsettledIntent({
        runId,
        intent: effectiveReconcileIntent,
        firstExecution: executionScopeFor(effectiveReconcileIntent),
        toolSpec,
        writerEpoch,
        cancelAccepted: isCancelAccepted(),
        deadlineExceeded: isDeadlineExceeded(),
        isCancelAccepted,
        isDeadlineExceeded,
        isGovernanceAuthorityMissing,
        isHardBudgetExceeded: checkHardBudgetExceeded,
        isToolRevoked,
        expectedToolVersion:
          intent.toolVersion ??
          matchingParkedApproval?.toolVersion ??
          reconstructed.persistedSpec?.toolVersions?.[intent.toolName],
        ...(activeStepToolSnapshots?.[intent.toolName]
          ? { frozenToolSnapshot: activeStepToolSnapshots[intent.toolName] }
          : {}),
        ...(matchingParkedApproval
          ? {
              approvedTicket:
                matchingParkedApproval.argsDigest !== intent.argsDigest
                  ? {
                      ...matchingParkedApproval.ticket,
                      argsDigest: intent.argsDigest,
                      targetResources: intent.targetResources,
                      ...(intent.expectedResourceVersion !== undefined
                        ? { expectedResourceVersion: intent.expectedResourceVersion }
                        : {}),
                    }
                  : matchingParkedApproval.ticket,
              approvedTicketWasEdited: matchingParkedApproval.argsDigest !== intent.argsDigest,
            }
          : {}),
        policyGate,
        nextSeq,
        abortSignal,
        spillPort,
        onToolProgress,
        commitRecoveryAttempt,
        getNowMs,
      });
    } catch (recErr) {
      failingCallKey = intent.callKey;
      throw recErr;
    }

    await recordWriterUpdate({
      kind: "writer_state_update",
      callKey: intent.callKey,
      ...(res.parkedJob?.jobId ?? intent.jobId
        ? { jobId: res.parkedJob?.jobId ?? intent.jobId }
        : {}),
      effectOutcome: res.newEffectOutcome,
      writerLiveness: res.writerVerifiedStopped ? "terminated_verified" : "alive",
      ...(res.finalCommitEpochFenced ? { finalCommitEpochFenced: true } : {}),
      ...(res.settlement ? { settledSnapshot: res.settlement } : {}),
    });

    unreconciledIntentMap.delete(intent.callKey);
    if (matchingParkedApproval) {
      pendingApprovalMap.delete(matchingParkedApproval.callKey);
    }
    if (res.settlement) {
      observeSettledTermination(res.settlement);
    }

    const owner = recordedParent(reconstructed.allIntentsByCallKey, intent);
    if (owner && !owner.isMetaWrapper && !isNestedBatchItemCallKey(intent.callKey)) {
      if (res.unconfirmed) addUnconfirmed(res.unconfirmed);
      if (res.parkedJob) stillPendingJobs.push(res.parkedJob);
      if (res.settlement) emitNestedLeafFact(res.settlement);
      continue;
    }

    const isNestedItem =
      matchingParkedApproval?.nestedBatchContinuation !== undefined ||
      isNestedBatchItemCallKey(intent.callKey);

    if (isNestedItem) {
      if (res.unconfirmed) addUnconfirmed(res.unconfirmed);
      reconciledNestedByCallKey.set(intent.callKey, res);
      if (matchingParkedApproval?.nestedBatchContinuation) {
        pendingNestedContinuations.push({
          cont: matchingParkedApproval.nestedBatchContinuation,
          firstRes: res,
        });
      }
      continue;
    }

    if (!parked) {
      recoveredCallsForOrphanTurn.push({
        type: "tool_call",
        callKey: intent.callKey,
        providerCallId: intent.providerCallId,
        sourceIndex: intent.sourceIndex,
        name: intent.toolName,
        args: intent.args,
        argsDigest: intent.argsDigest,
        effectIdempotencyKey: intent.effectIdempotencyKey,
      });
    }

    if (res.action === "parked_external_job" && res.parkedJob) {
      stillPendingJobs.push(res.parkedJob);
    } else if (res.settlement) {
      if (res.unconfirmed) addUnconfirmed(res.unconfirmed);
      settlements.push(res.settlement);
    }
  }

  const executeOrphanBatchWrapper = async (w: {
    readonly callKey: string;
    readonly providerCallId: string;
    readonly sourceIndex: number;
    readonly toolName: string;
    readonly args: Readonly<Record<string, unknown>>;
    readonly argsDigest: string;
    readonly effectIdempotencyKey: string;
    readonly persistWrapperIntentFirst?: boolean;
    readonly wrapperTerminateAfterCall?: boolean;
    readonly approvedTicket?: ApprovalTicketSpec;
    readonly consumeNotificationSlot?: NotificationSlotTarget;
    readonly consumeNotificationCommandId?: string;
  }): Promise<void> => {
    if (handledCallKeys.has(w.callKey)) {
      unhandledOrphanWrappers.delete(w.callKey);
      return;
    }
    if (!parked && !inFlight) {
      recoveredCallsForOrphanTurn.push({
        type: "tool_call",
        callKey: w.callKey,
        providerCallId: w.providerCallId,
        sourceIndex: w.sourceIndex,
        name: w.toolName,
        args: w.args,
        argsDigest: w.argsDigest,
        effectIdempotencyKey: w.effectIdempotencyKey,
        isMetaWrapper: true,
      });
    }
    const existingWrapperIntent = reconstructed.allIntentsByCallKey.get(w.callKey);
    if (existingWrapperIntent?.settledSnapshot) {
      handledCallKeys.add(w.callKey);
      unhandledOrphanWrappers.delete(w.callKey);
      const adopted = {
        ...existingWrapperIntent.settledSnapshot,
        seq: nextSeq(),
      };
      observeSettledTermination(adopted);
      settlements.push(adopted);
      return;
    }
    if (w.persistWrapperIntentFirst && !existingWrapperIntent) {
      const preCommitExtras: JournalRecord["entry"][] = [];
      let newlyAddedConsumedSlotKey: string | undefined;
      if (w.consumeNotificationSlot) {
        const consumedSlotKey = encodeNotificationSlotKey(w.consumeNotificationSlot);
        if (!consumedSlotKeySet.has(consumedSlotKey)) {
          consumedSlotKeySet.add(consumedSlotKey);
          newlyAddedConsumedSlotKey = consumedSlotKey;
          preCommitExtras.push({
            kind: "notification_consumed",
            requestId: getNotificationSlotRawId(w.consumeNotificationSlot),
            slot: w.consumeNotificationSlot,
            ...(w.consumeNotificationCommandId
              ? { commandId: w.consumeNotificationCommandId }
              : {}),
          });
        }
      }
      try {
        await commitDispatchIntent(
          {
            kind: "dispatch_intent",
            callKey: w.callKey,
            providerCallId: w.providerCallId,
            sourceIndex: w.sourceIndex,
            toolName: w.toolName,
            effectClass: "external",
            effectIdempotencyKey: w.effectIdempotencyKey,
            argsDigest: w.argsDigest,
            args: w.args,
            targetResources: ["domain:*:*"],
            conflictDomain: "*",
            isMetaWrapper: true,
            ...(w.wrapperTerminateAfterCall ? { terminateAfterCall: true } : {}),
            effectOutcome: "committed",
            writerLiveness: "terminated_verified",
          },
          {
            channel: "fact",
            runId,
            seq: nextSeq(),
            version: 0,
            type: "tool_dispatched",
            callKey: w.callKey,
            toolName: w.toolName,
            isMetaWrapper: true,
            effectClass: "external",
            targetResources: ["domain:*:*"],
            writerEpoch,
            effectIdempotencyKey: w.effectIdempotencyKey,
          },
          preCommitExtras,
        );
      } catch (wrapperCommitErr) {
        if (newlyAddedConsumedSlotKey !== undefined) {
          consumedSlotKeySet.delete(newlyAddedConsumedSlotKey);
        }
        failingCallKey = w.callKey;
        throw wrapperCommitErr;
      }
    }

    const spec = catalogByName.get(w.toolName);
    const recordedPlan = batchPlans.get(w.callKey);
    const driver = recoveredBatchDriver(w, "nested", false, index => recordedPlan?.[index]);
    let wrapperStarted = false;
    try {
      const integrity = verifyLiveToolIntegrity({
        toolName: w.toolName, spec, frozenSnapshot: activeStepToolSnapshots?.[w.toolName], activeStepToolSnapshots,
        expectedVersion: existingWrapperIntent?.toolVersion, isNested: false, expectMetaWrapper: true, metaToolNames, metaBatchWrapperNames,
      });
      if (!integrity.ok) throw new ExecutionStartRefusedError(integrity.notStartedReason, "denied", integrity.text);
      if (!spec?.isBatchWrapper || !metaToolNames?.has(w.toolName)) {
        throw new ExecutionStartRefusedError("tool_removed", "denied", "The declarative batch strategy is unavailable.");
      }
      const result = await runBoundedToolExecution({
        admitStart: orchestrator.admitStart, runId, writerEpoch, spec, callKey: w.callKey, args: w.args,
        effectIdempotencyKey: w.effectIdempotencyKey, dispatchPermit: `permit-${writerEpoch}-${w.callKey}`,
        parentAbortSignal: abortSignal, isMetaBatchWrapper: true,
        checkLocalStart: () => {
          const gate = evaluateLivePreDispatchStage(w.toolName, "external", w.approvedTicket, "post_commit");
          if (gate.blocked) throw new ExecutionStartRefusedError(gate.notStartedReason, gate.status, gate.text);
        },
        onAboutToInvoke: () => { wrapperStarted = true; },
        nestedPlan: batchPlans.get(w.callKey),
        incrementalBatchPlan: existingWrapperIntent?.incrementalBatchPlan,
        persistPlan: async (calls, incremental) => {
          calls.forEach((entry, index) => driver.verifyIdentity(index, entry));
          await input.persistBatchPlan?.(w.callKey, calls, incremental);
          batchPlans.set(w.callKey, calls);
        },
        invokeNestedToolWithPark: driver.invokeLeaf,
      });
      if (result.kind === "accepted") {
        const job = await recordAcceptedJob({
          sourceIndex:w.sourceIndex,callKey:w.callKey,providerCallId:w.providerCallId,toolName:w.toolName,effectIdempotencyKey:w.effectIdempotencyKey,
          conflictDomain:spec.conflictDomain ?? "*",targetResources:["domain:*:*"],terminateAfterCall:w.wrapperTerminateAfterCall,
        },result);
        stillPendingJobs.push(job);
        unhandledOrphanWrappers.delete(w.callKey);
        return;
      }
      await driver.finishBatch(result);
    } catch (err) {
      if (wrapperStarted || !(err instanceof ExecutionStartRefusedError)) throw err;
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
      await recordWriterUpdate({
        kind: "writer_state_update",
        callKey: w.callKey,
        effectOutcome: "failed",
        writerLiveness: "terminated_verified",
        settledSnapshot: wrapperGateSettlement,
      });
      settlements.push(wrapperGateSettlement);
    }


  };

  const admitAndExecuteBatchWrapper = async (call: {
    readonly sourceIndex: number;
    readonly callKey: string;
    readonly providerCallId: string;
    readonly toolName: string;
    readonly toolVersion?: string;
    readonly args: Readonly<Record<string, unknown>>;
    readonly argsDigest: string;
    readonly effectIdempotencyKey: string;
    readonly targetResources?: readonly NormalizedResourceKey[];
    readonly approvedTicket?: ApprovalTicketSpec;
    readonly expectedResourceVersion?: string;
    readonly terminateAfterCall?: boolean;
    readonly wasEdited?: boolean;
    readonly allowParkOnApproval?: boolean;
    readonly consumeNotificationSlot?: NotificationSlotTarget;
    readonly consumeNotificationCommandId?: string;
  }): Promise<
    | { readonly kind: "executed" }
    | { readonly kind: "parked" }
    | { readonly kind: "rejected"; readonly settlement: ToolSettlementItem }
  > => {
    let admitted: AdmittedCallPlan | SingleExecResult;
    try {
      admitted = await admitRecoveryCallPreLockAndPolicy(
        {
          sourceIndex: call.sourceIndex,
          callKey: call.callKey,
          providerCallId: call.providerCallId,
          toolName: call.toolName,
          ...(call.toolVersion ? { toolVersion: call.toolVersion } : {}),
          args: call.args,
          argsDigest: call.argsDigest,
          effectClass: "external",
          conflictDomain: "*",
          targetResources: call.targetResources ?? [],
          ...(call.approvedTicket
            ? {
                approvedRequestId: call.approvedTicket.requestId,
                approvedTicket: call.approvedTicket,
              }
            : {}),
          ...(call.expectedResourceVersion !== undefined
            ? { expectedResourceVersion: call.expectedResourceVersion }
            : {}),
          ...(call.terminateAfterCall ? { terminateAfterCall: true } : {}),
          ...(call.wasEdited ? { wasEdited: true } : {}),
          ...(call.allowParkOnApproval ? { allowParkOnApproval: true } : {}),
          isMetaWrapper: true,
          initialAuthorizeDenyReason: "policy_denied",
          ...(call.consumeNotificationSlot
            ? { consumeNotificationSlot: call.consumeNotificationSlot }
            : {}),
          ...(call.consumeNotificationCommandId
            ? { consumeNotificationCommandId: call.consumeNotificationCommandId }
            : {}),
        },
        async (_targets, _eff, _dom, fn) =>
          fn({
            releaseLockOnce: () => {},
            markRetainLock: () => {},
          }),
      );
    } catch (err) {
      failingCallKey = call.callKey;
      throw err;
    }

    if ("result" in admitted && admitted.kind === "early") {
      if (admitted.result.kind === "parked_approval") {
        stillPendingApprovals.push(admitted.result.record);
        return { kind: "parked" };
      }
      if (admitted.result.kind === "settled") {
        return { kind: "rejected", settlement: admitted.result.settlement };
      }
    }

    if ("spec" in admitted && admitted.kind === "admitted") {
      await executeOrphanBatchWrapper({
        callKey: call.callKey,
        providerCallId: call.providerCallId,
        sourceIndex: call.sourceIndex,
        toolName: admitted.spec.name,
        args: admitted.execArgs,
        argsDigest: call.argsDigest,
        effectIdempotencyKey: call.effectIdempotencyKey,
        persistWrapperIntentFirst: true,
        ...(admitted.activeApprovedTicket
          ? { approvedTicket: admitted.activeApprovedTicket }
          : {}),
        ...(admitted.bindTerminate ? { wrapperTerminateAfterCall: true } : {}),
        ...(call.consumeNotificationSlot
          ? { consumeNotificationSlot: call.consumeNotificationSlot }
          : {}),
        ...(call.consumeNotificationCommandId
          ? { consumeNotificationCommandId: call.consumeNotificationCommandId }
          : {}),
      });
    }
    return { kind: "executed" };
  };

  // 1C. Recover orphan meta-wrappers whose `dispatch_intent` was persisted before crash.
  for (const w of orphanMetaWrappers) {
    await executeOrphanBatchWrapper({
      ...w,
      ...(w.terminateAfterCall ? { wrapperTerminateAfterCall: true } : {}),
    });
  }

  // 1D. Process closed `inFlightTurn` tool calls in exact `sourceIndex` order.
  if (inFlight) {
    for (const blk of inFlight.assistantBlocks) {
      if (blk.type !== "tool_call") continue;
      if (
        handledCallKeys.has(blk.callKey) ||
        stillPendingApprovals.some((a) => a.callKey === blk.callKey) ||
        stillPendingJobs.some((j) => j.callKey === blk.callKey)
      ) {
        continue;
      }

      const priorSettled = reconstructed.settledFactsByCallKey.get(blk.callKey);
      if (priorSettled) {
        handledCallKeys.add(blk.callKey);
        if (priorSettled.triggeredTerminateAfterCall === true) {
          terminateAfterCallTriggered = true;
          if (priorSettled.terminateCallFailed) terminateCallFailed = true;
        }
        settlements.push(priorSettled);
        continue;
      }

      const parseErr = inFlight.invalidCallErrors?.[blk.callKey];
      if (parseErr !== undefined) {
        handledCallKeys.add(blk.callKey);
        if (!inFlight.mutationsUnlocked || checkHardBudgetExceeded()) {
          const skipReason =
            inFlight.hardBudgetExceededAfterSettle || checkHardBudgetExceeded()
              ? "budget_exceeded"
              : "truncated_before_turn_end";
          settlements.push({
            kind: "tool_settlement",
            seq: nextSeq(),
            callKey: blk.callKey,
            providerCallId: blk.providerCallId,
            toolName: blk.name,
            status: "cancelled",
            ...(blk.isMetaWrapper ? { isMetaWrapper: true } : {}),
            content: [
              {
                type: "text",
                text:
                  skipReason === "budget_exceeded"
                    ? "Tool call was not started because hard budget was already exceeded on this turn."
                    : "Tool call was not executed because the model turn did not complete cleanly.",
              },
            ],
            isError: true,
            notStartedReason: skipReason,
          });
        } else {
          settlements.push({
            kind: "tool_settlement",
            seq: nextSeq(),
            callKey: blk.callKey,
            providerCallId: blk.providerCallId,
            toolName: blk.name,
            status: "error",
            ...(blk.isMetaWrapper ? { isMetaWrapper: true } : {}),
            content: [{ type: "text", text: parseErr }],
            isError: true,
            ...(parseErr.startsWith("protocol_conflict:")
              ? { notStartedReason: "protocol_conflict" }
              : {}),
          });
        }
        continue;
      }

      if (blk.isMetaWrapper === true) {
        const persistedInFlightWrapper = reconstructed.allIntentsByCallKey.get(blk.callKey);
        if (persistedInFlightWrapper) {
          await executeOrphanBatchWrapper({
            callKey: blk.callKey,
            providerCallId: blk.providerCallId,
            sourceIndex: blk.sourceIndex,
            toolName: persistedInFlightWrapper.toolName || blk.name,
            args: persistedInFlightWrapper.args ?? blk.args,
            argsDigest: persistedInFlightWrapper.argsDigest || blk.argsDigest,
            effectIdempotencyKey:
              persistedInFlightWrapper.effectIdempotencyKey || blk.effectIdempotencyKey,
            ...(persistedInFlightWrapper.terminateAfterCall
              ? { wrapperTerminateAfterCall: true }
              : {}),
          });
          continue;
        }
        if (!inFlight.mutationsUnlocked || checkHardBudgetExceeded()) {
          handledCallKeys.add(blk.callKey);
          const skipReason =
            inFlight.hardBudgetExceededAfterSettle || checkHardBudgetExceeded()
              ? "budget_exceeded"
              : "truncated_before_turn_end";
          settlements.push({
            kind: "tool_settlement",
            seq: nextSeq(),
            callKey: blk.callKey,
            providerCallId: blk.providerCallId,
            toolName: blk.name,
            status: "cancelled",
            isMetaWrapper: true,
            content: [
              {
                type: "text",
                text:
                  skipReason === "budget_exceeded"
                    ? "Tool call was not started because hard budget was already exceeded on this turn."
                    : "Tool call was not executed because the model turn did not complete cleanly.",
              },
            ],
            isError: true,
            notStartedReason: skipReason,
          });
          continue;
        }
        if (
          (stillPendingApprovals.length > 0 || stillPendingJobs.length > 0) &&
          !terminateAfterCallTriggered &&
          !isCancelAccepted() &&
          !isDeadlineExceeded() &&
          !abortSignal.aborted
        ) {
          orphanDeferredCalls.push({
            sourceIndex: blk.sourceIndex,
            callKey: blk.callKey,
            providerCallId: blk.providerCallId,
            toolName: blk.name,
            args: blk.args,
            argsDigest: blk.argsDigest,
            effectClass: "external",
            conflictDomain: "*",
            targetResources: ["domain:*:*"],
            isMetaWrapper: true,
          });
          continue;
        }
        const hasUncertainPredecessorForBatch =
          reconstructed.unconfirmedEffects.length > 0 ||
          unconfirmedEffects.length > 0 ||
          settlements.some((s) => s.status === "uncertain");
        if (terminateAfterCallTriggered || hasUncertainPredecessorForBatch) {
          const skipReason = terminateAfterCallTriggered
            ? "terminated_by_peer_call"
            : "predecessor_uncertain";
          handledCallKeys.add(blk.callKey);
          settlements.push({
            kind: "tool_settlement",
            seq: nextSeq(),
            callKey: blk.callKey,
            providerCallId: blk.providerCallId,
            toolName: blk.name,
            status: "cancelled",
            isMetaWrapper: true,
            content: [
              {
                type: "text",
                text: terminateAfterCallTriggered
                  ? "Not started because a peer call triggered terminateAfterCall."
                  : "Paused/skipped because predecessor effect is uncertain.",
              },
            ],
            isError: isNotStartedErrorFlag(skipReason),
            notStartedReason: skipReason,
          });
          continue;
        }
        const admRes = await admitAndExecuteBatchWrapper({
          sourceIndex: blk.sourceIndex,
          callKey: blk.callKey,
          providerCallId: blk.providerCallId,
          toolName: blk.name,
          args: blk.args,
          argsDigest: blk.argsDigest,
          effectIdempotencyKey: blk.effectIdempotencyKey,
          allowParkOnApproval: true,
        });
        if (admRes.kind === "rejected") {
          handledCallKeys.add(blk.callKey);
          settlements.push(admRes.settlement);
        }
        continue;
      }

      const frozenSnap = activeStepToolSnapshots?.[blk.name];
      const liveSpec = catalogByName.get(blk.name);
      const tcEffectClass = frozenSnap?.effectClass ?? liveSpec?.effectClass ?? "external";
      const tcConflictDomain = frozenSnap?.conflictDomain ?? liveSpec?.conflictDomain ?? "*";

      if ((!inFlight.mutationsUnlocked || checkHardBudgetExceeded()) && tcEffectClass !== "pure_read") {
        handledCallKeys.add(blk.callKey);
        const skipReason =
          inFlight.hardBudgetExceededAfterSettle || checkHardBudgetExceeded()
            ? "budget_exceeded"
            : "truncated_before_turn_end";
        settlements.push({
          kind: "tool_settlement",
          seq: nextSeq(),
          callKey: blk.callKey,
          providerCallId: blk.providerCallId,
          toolName: blk.name,
          status: "cancelled",
          content: [
            {
              type: "text",
              text:
                skipReason === "budget_exceeded"
                  ? "Tool call was not started because hard budget was already exceeded on this turn."
                  : "Tool call was not executed because the model turn did not complete cleanly.",
            },
          ],
          isError: true,
          notStartedReason: skipReason,
        });
        continue;
      }

      if (activeStepToolSnapshots !== undefined && frozenSnap === undefined) {
        handledCallKeys.add(blk.callKey);
        settlements.push({
          kind: "tool_settlement",
          seq: nextSeq(),
          callKey: blk.callKey,
          providerCallId: blk.providerCallId,
          toolName: blk.name,
          status: "error",
          content: [{ type: "text", text: `Unknown tool "${blk.name}".` }],
          isError: true,
          notStartedReason: "tool_removed",
        });
        continue;
      }

      let tcTargets: readonly NormalizedResourceKey[];
      try {
        tcTargets = liveSpec
          ? await resolveToolTargetResources(liveSpec, blk.args, tcConflictDomain, "propagate_error")
          : [`domain:${tcConflictDomain}:*`];
      } catch (resErr) {
        failingCallKey = blk.callKey;
        throw resErr;
      }

      if (
        (stillPendingApprovals.length > 0 || stillPendingJobs.length > 0) &&
        !terminateAfterCallTriggered &&
        !isCancelAccepted() &&
        !isDeadlineExceeded() &&
        !abortSignal.aborted
      ) {
        orphanDeferredCalls.push({
          sourceIndex: blk.sourceIndex,
          callKey: blk.callKey,
          providerCallId: blk.providerCallId,
          toolName: blk.name,
          args: blk.args,
          argsDigest: blk.argsDigest,
          effectClass: tcEffectClass,
          conflictDomain: tcConflictDomain,
          targetResources: tcTargets,
        });
        continue;
      }

      handledCallKeys.add(blk.callKey);
      const hasUncertainPredecessor =
        reconstructed.unconfirmedEffects.length > 0 ||
        unconfirmedEffects.length > 0 ||
        settlements.some((s) => s.status === "uncertain");
      if (terminateAfterCallTriggered || hasUncertainPredecessor) {
        const skipReason = terminateAfterCallTriggered
          ? "terminated_by_peer_call"
          : "predecessor_uncertain";
        settlements.push({
          kind: "tool_settlement",
          seq: nextSeq(),
          callKey: blk.callKey,
          providerCallId: blk.providerCallId,
          toolName: blk.name,
          status: "cancelled",
          content: [
            {
              type: "text",
              text: terminateAfterCallTriggered
                ? "Not started because a peer call triggered terminateAfterCall."
                : "Paused/skipped because predecessor effect is uncertain.",
            },
          ],
          isError: isNotStartedErrorFlag(skipReason),
          notStartedReason: skipReason,
        });
        continue;
      }

      let inFlightRes: SingleExecResult;
      try {
        inFlightRes = await executeApprovedOrDeferredCall({
          sourceIndex: blk.sourceIndex,
          callKey: blk.callKey,
          providerCallId: blk.providerCallId,
          toolName: blk.name,
          ...(frozenSnap ? { frozenSnapshot: frozenSnap } : {}),
          args: blk.args,
          argsDigest: blk.argsDigest,
          effectClass: tcEffectClass,
          conflictDomain: tcConflictDomain,
          targetResources: tcTargets,
          allowParkOnApproval: true,
        });
      } catch (inFlightErr) {
        failingCallKey = blk.callKey;
        throw inFlightErr;
      }

      if (inFlightRes.kind === "parked_approval") {
        stillPendingApprovals.push(inFlightRes.record);
      } else if (inFlightRes.kind === "parked_external_job") {
        stillPendingJobs.push(inFlightRes.record);
      } else {
        if (inFlightRes.unconfirmed) addUnconfirmed(inFlightRes.unconfirmed);
        settlements.push(inFlightRes.settlement);
      }
    }
  }

  recoveredCallsForOrphanTurn.sort((a, b) => (a.sourceIndex ?? 0) - (b.sourceIndex ?? 0));

  // 1B. Advance nested batch continuations AFTER all persisted nested intents have reconciled!
  while (pendingNestedContinuations.length > 0) {
    const { cont, firstRes } = pendingNestedContinuations.shift()!;
    reconciledNestedByCallKey.delete(firstRes.intent.callKey);
    if (firstRes.action === "parked_external_job" && firstRes.parkedJob) {
      stillPendingJobs.push({
        ...firstRes.parkedJob,
        nestedBatchContinuation: cont,
      });
    } else if (firstRes.settlement) {
      if (firstRes.unconfirmed) addUnconfirmed(firstRes.unconfirmed);
      await advanceNestedBatchContinuation(cont, firstRes.settlement);
    }
  }

  // 2. Process parked approvals (Cutpoint 3).
  if (parked) {
    const isApprovalDecisionPayload = (payload: Readonly<Record<string, unknown>>): boolean => {
      const kind = payload["notificationKind"];
      if (kind === "approval_decision") return true;
      return kind === undefined && typeof payload["approved"] === "boolean";
    };
    const lookupApprovalNotification = (
      requestId: string,
    ):
      | {
          readonly slot: NotificationSlotTarget;
          readonly entry: {
            readonly commandId?: string;
            readonly payload: Readonly<Record<string, unknown>>;
          };
        }
      | undefined => {
      const slot: NotificationSlotTarget = { kind: "approval", requestId };
      const approvalSlot = encodeNotificationSlotKey(slot);
      const approvalEntry = reconstructed.bufferedNotifications.get(approvalSlot);
      if (
        approvalEntry &&
        isApprovalDecisionPayload(approvalEntry.payload) &&
        (approvalEntry.payload["approvalRequestId"] === undefined ||
          approvalEntry.payload["approvalRequestId"] === requestId)
      ) {
        return { slot, entry: approvalEntry };
      }
      return undefined;
    };

    for (const app of parked.pendingApprovals) {
      const matchedApproval = lookupApprovalNotification(app.ticket.requestId);
      const emitApprovalSettlement = async (
        settlement: ToolSettlementItem,
        unconfirmed?: UnconfirmedEffectRecord,
      ): Promise<void> => {
        observeSettledTermination(settlement);
        if (unconfirmed) addUnconfirmed(unconfirmed);
        if (app.nestedBatchContinuation) {
          await advanceNestedBatchContinuation(app.nestedBatchContinuation, settlement);
        } else {
          settlements.push(
            app.isMetaWrapper && settlement.isMetaWrapper !== true
              ? { ...settlement, isMetaWrapper: true }
              : settlement,
          );
        }
      };

      if (!handledCallKeys.has(app.callKey)) {
        const priorSettledApp =
          reconstructed.settledFactsByCallKey.get(app.callKey) ??
          reconstructed.allIntentsByCallKey.get(app.callKey)?.settledSnapshot;
        if (priorSettledApp) {
          handledCallKeys.add(app.callKey);
          pendingApprovalMap.delete(app.callKey);
          if (matchedApproval) {
            recordConsumedNotification(matchedApproval.slot, matchedApproval.entry.commandId);
          }
          if (priorSettledApp.triggeredTerminateAfterCall === true) {
            terminateAfterCallTriggered = true;
            if (priorSettledApp.terminateCallFailed) terminateCallFailed = true;
          }
          await emitApprovalSettlement(priorSettledApp);
          continue;
        }
      }

      if (
        !handledCallKeys.has(app.callKey) &&
        app.isMetaWrapper === true &&
        !app.nestedBatchContinuation &&
        reconstructed.allIntentsByCallKey.has(app.callKey)
      ) {
        if (matchedApproval) {
          recordConsumedNotification(matchedApproval.slot, matchedApproval.entry.commandId);
        }
        pendingApprovalMap.delete(app.callKey);
        const persistedWrapper = reconstructed.allIntentsByCallKey.get(app.callKey)!;
        await executeOrphanBatchWrapper({
          callKey: app.callKey,
          providerCallId: app.providerCallId,
          sourceIndex: app.sourceIndex,
          toolName: persistedWrapper.toolName || app.toolName,
          args: persistedWrapper.args ?? app.args,
          argsDigest: persistedWrapper.argsDigest || app.argsDigest,
          effectIdempotencyKey: persistedWrapper.effectIdempotencyKey || `${runId}:${app.callKey}`,
          persistWrapperIntentFirst: false,
          approvedTicket: app.ticket,
          ...(persistedWrapper.terminateAfterCall === true || app.terminateAfterCall === true
            ? { wrapperTerminateAfterCall: true }
            : {}),
        });
        continue;
      }

      if (handledCallKeys.has(app.callKey) || reconstructed.allIntentsByCallKey.has(app.callKey)) {
        if (matchedApproval) {
          recordConsumedNotification(matchedApproval.slot, matchedApproval.entry.commandId);
        }
        pendingApprovalMap.delete(app.callKey);
        continue;
      }

      if (
        isCancelAccepted() ||
        isDeadlineExceeded() ||
        terminateAfterCallTriggered ||
        abortSignal.aborted
      ) {
        const skipReason = terminateAfterCallTriggered
          ? "terminated_by_peer_call"
          : "cancelled_before_dispatch";
        handledCallKeys.add(app.callKey);
        pendingApprovalMap.delete(app.callKey);
        await emitApprovalSettlement({
          kind: "tool_settlement",
          seq: nextSeq(),
          callKey: app.callKey,
          providerCallId: app.providerCallId,
          toolName: app.toolName,
          status: "cancelled",
          content: [
            { type: "text", text: `Approval request "${app.ticket.requestId}" was cancelled.` },
          ],
          isError: isNotStartedErrorFlag(skipReason),
          notStartedReason: skipReason,
        });
        continue;
      }

      const buffered = matchedApproval?.entry;
      const matchedApprovalSlot = matchedApproval?.slot;
      const expired = isApprovalTicketExpired(app.ticket, getNowMs());

      if (buffered && matchedApprovalSlot) {
        const approved = buffered.payload["approved"] === true;
        const reason =
          typeof buffered.payload["reason"] === "string" ? buffered.payload["reason"] : undefined;
        const editedArgs =
          buffered.payload["editedArgs"] &&
          typeof buffered.payload["editedArgs"] === "object" &&
          !Array.isArray(buffered.payload["editedArgs"])
            ? (buffered.payload["editedArgs"] as Readonly<Record<string, unknown>>)
            : undefined;

        if (!approved) {
          handledCallKeys.add(app.callKey);
          pendingApprovalMap.delete(app.callKey);
          recordConsumedNotification(matchedApprovalSlot, buffered.commandId);
          await emitApprovalSettlement({
            kind: "tool_settlement",
            seq: nextSeq(),
            callKey: app.callKey,
            providerCallId: app.providerCallId,
            toolName: app.toolName,
            status: "denied",
            content: [
              {
                type: "text",
                text: reason ?? `Approval request "${app.ticket.requestId}" was denied.`,
              },
            ],
            isError: true,
            notStartedReason: "approval_denied",
          });
          continue;
        }

        if (expired) {
          handledCallKeys.add(app.callKey);
          pendingApprovalMap.delete(app.callKey);
          recordConsumedNotification(matchedApprovalSlot, buffered.commandId);
          await emitApprovalSettlement({
            kind: "tool_settlement",
            seq: nextSeq(),
            callKey: app.callKey,
            providerCallId: app.providerCallId,
            toolName: app.toolName,
            status: "cancelled",
            content: [
              {
                type: "text",
                text: `Approval request "${app.ticket.requestId}" expired before decision took effect.`,
              },
            ],
            isError: true,
            notStartedReason: "approval_expired",
          });
          continue;
        }

        const appEffectClassForBudget = app.isMetaWrapper
          ? "external"
          : (catalogByName.get(app.toolName)?.effectClass ?? app.effectClass);
        if (checkHardBudgetExceeded() && appEffectClassForBudget !== "pure_read") {
          handledCallKeys.add(app.callKey);
          pendingApprovalMap.delete(app.callKey);
          recordConsumedNotification(matchedApprovalSlot, buffered.commandId);
          await emitApprovalSettlement({
            kind: "tool_settlement",
            seq: nextSeq(),
            callKey: app.callKey,
            providerCallId: app.providerCallId,
            toolName: app.toolName,
            ...(app.isMetaWrapper ? { isMetaWrapper: true } : {}),
            status: "cancelled",
            content: [
              {
                type: "text",
                text: "Tool call was not started because hard budget was already exceeded.",
              },
            ],
            isError: true,
            notStartedReason: "budget_exceeded",
          });
          continue;
        }

        let execArgs = app.args;
        let execDigest = app.argsDigest;
        let execTargets = app.targetResources;
        const wasEdited = editedArgs !== undefined;
        let editedTerminateAfterCall = false;
        let effectiveAppTicket: ApprovalTicketSpec = app.ticket;
        let effectiveAppExpectedVersion = app.ticket.expectedResourceVersion;

        if (editedArgs !== undefined) {
          const spec = catalogByName.get(app.toolName);
          if (!spec) {
            handledCallKeys.add(app.callKey);
            pendingApprovalMap.delete(app.callKey);
            recordConsumedNotification(matchedApprovalSlot, buffered.commandId);
            await emitApprovalSettlement({
              kind: "tool_settlement",
              seq: nextSeq(),
              callKey: app.callKey,
              providerCallId: app.providerCallId,
              toolName: app.toolName,
              status: "denied",
              content: [
                { type: "text", text: `Tool "${app.toolName}" unavailable for edited args.` },
              ],
              isError: true,
              notStartedReason: "tool_removed",
            });
            continue;
          }
          try {
            const revalidated = await revalidateEditedApprovalArgs({
              runId,
              callKey: app.callKey,
              writerEpoch,
              spec,
              editedArgs,
              conflictDomain: app.conflictDomain,
              effectClass: app.effectClass,
              policyGate,
              approvedTicket: app.ticket,
              previousTargetResources: app.targetResources,
              previousExpectedResourceVersion: app.ticket.expectedResourceVersion,
              resolveResourcesMode: "propagate_error",
            });
            if (!revalidated.ok) {
              handledCallKeys.add(app.callKey);
              pendingApprovalMap.delete(app.callKey);
              recordConsumedNotification(matchedApprovalSlot, buffered.commandId);
              await emitApprovalSettlement({
                kind: "tool_settlement",
                seq: nextSeq(),
                callKey: app.callKey,
                providerCallId: app.providerCallId,
                toolName: app.toolName,
                status: revalidated.status,
                content: [{ type: "text", text: revalidated.text }],
                isError: true,
                notStartedReason: revalidated.notStartedReason,
              });
              continue;
            }
            execArgs = revalidated.args;
            execDigest = revalidated.argsDigest;
            execTargets = revalidated.targetResources;
            effectiveAppExpectedVersion = revalidated.expectedResourceVersion;
            effectiveAppTicket = revalidated.refreshedApprovedTicket ?? app.ticket;
            if (revalidated.terminateAfterCall) {
              editedTerminateAfterCall = true;
            }
          } catch (editPrepErr) {
            handledCallKeys.add(app.callKey);
            failingCallKey = app.callKey;
            if (app.nestedBatchContinuation) {
              pendingApprovalMap.delete(app.callKey);
              const errMsg =
                editPrepErr instanceof Error ? editPrepErr.message : String(editPrepErr);
              const cont = app.nestedBatchContinuation;
              failNestedBatchAndCancelRemainder(
                cont,
                app.toolName,
                app.callKey,
                app.providerCallId,
                errMsg,
                cont.priorResults.length + 1,
                cont.priorResults,
                cont.remainingCalls,
                "item",
              );
            }
            throw editPrepErr;
          }
        }

        if (app.isMetaWrapper === true && !app.nestedBatchContinuation) {
          pendingApprovalMap.delete(app.callKey);
          const wrapRes = await admitAndExecuteBatchWrapper({
            sourceIndex: app.sourceIndex,
            callKey: app.callKey,
            providerCallId: app.providerCallId,
            toolName: app.toolName,
            ...(app.toolVersion ? { toolVersion: app.toolVersion } : {}),
            args: execArgs,
            argsDigest: execDigest,
            effectIdempotencyKey: `${runId}:${app.callKey}`,
            targetResources: execTargets,
            approvedTicket: effectiveAppTicket,
            ...(effectiveAppExpectedVersion !== undefined
              ? { expectedResourceVersion: effectiveAppExpectedVersion }
              : {}),
            terminateAfterCall: app.terminateAfterCall === true || editedTerminateAfterCall,
            wasEdited,
            allowParkOnApproval: false,
            consumeNotificationSlot: matchedApprovalSlot,
            ...(buffered.commandId ? { consumeNotificationCommandId: buffered.commandId } : {}),
          });
          if (wrapRes.kind === "rejected") {
            handledCallKeys.add(app.callKey);
            await emitApprovalSettlement(wrapRes.settlement);
          }
          continue;
        }

        handledCallKeys.add(app.callKey);
        let execRes: SingleExecResult;
        try {
          execRes = await executeApprovedOrDeferredCall({
            sourceIndex: app.sourceIndex,
            callKey: app.callKey,
            providerCallId: app.providerCallId,
            toolName: app.toolName,
            ...(app.toolVersion ? { toolVersion: app.toolVersion } : {}),
            args: execArgs,
            argsDigest: execDigest,
            effectClass: app.effectClass,
            conflictDomain: app.conflictDomain,
            targetResources: execTargets,
            approvedRequestId: effectiveAppTicket.requestId,
            approvedTicket: effectiveAppTicket,
            ...(effectiveAppExpectedVersion !== undefined
              ? { expectedResourceVersion: effectiveAppExpectedVersion }
              : {}),
            terminateAfterCall: app.terminateAfterCall === true || editedTerminateAfterCall,
            wasEdited,
            consumeNotificationSlot: matchedApprovalSlot,
            ...(buffered.commandId ? { consumeNotificationCommandId: buffered.commandId } : {}),
            ...(app.nestedBatchContinuation
              ? { nestedBatchContinuation: app.nestedBatchContinuation }
              : {}),
          });
        } catch (appExecErr) {
          failingCallKey = app.callKey;
          if (app.nestedBatchContinuation) {
            pendingApprovalMap.delete(app.callKey);
            const errMsg = appExecErr instanceof Error ? appExecErr.message : String(appExecErr);
            const cont = app.nestedBatchContinuation;
            failNestedBatchAndCancelRemainder(
              cont,
              app.toolName,
              app.callKey,
              app.providerCallId,
              errMsg,
              cont.priorResults.length + 1,
              cont.priorResults,
              cont.remainingCalls,
              "item",
            );
          }
          throw appExecErr;
        }
        pendingApprovalMap.delete(app.callKey);
        if (execRes.kind === "parked_external_job") {
          stillPendingJobs.push(execRes.record);
        } else if (execRes.kind === "parked_approval") {
          stillPendingApprovals.push(execRes.record);
        } else {
          await emitApprovalSettlement(execRes.settlement, execRes.unconfirmed);
        }
        continue;
      }

      if (expired) {
        handledCallKeys.add(app.callKey);
        pendingApprovalMap.delete(app.callKey);
        await emitApprovalSettlement({
          kind: "tool_settlement",
          seq: nextSeq(),
          callKey: app.callKey,
          providerCallId: app.providerCallId,
          toolName: app.toolName,
          status: "cancelled",
          content: [
            {
              type: "text",
              text: `Approval request "${app.ticket.requestId}" expired before decision.`,
            },
          ],
          isError: true,
          notStartedReason: "approval_expired",
        });
        continue;
      }

      const unbufferedAppEffectClass = app.isMetaWrapper
        ? "external"
        : (catalogByName.get(app.toolName)?.effectClass ?? app.effectClass);
      if (checkHardBudgetExceeded() && unbufferedAppEffectClass !== "pure_read") {
        handledCallKeys.add(app.callKey);
        pendingApprovalMap.delete(app.callKey);
        await emitApprovalSettlement({
          kind: "tool_settlement",
          seq: nextSeq(),
          callKey: app.callKey,
          providerCallId: app.providerCallId,
          toolName: app.toolName,
          ...(app.isMetaWrapper ? { isMetaWrapper: true } : {}),
          status: "cancelled",
          content: [
            {
              type: "text",
              text: "Tool call was not started because hard budget was already exceeded.",
            },
          ],
          isError: true,
          notStartedReason: "budget_exceeded",
        });
        continue;
      }

      pendingApprovalMap.delete(app.callKey);
      stillPendingApprovals.push(app);
    }

    // 3. Process parked external jobs (Cutpoint 2/3, joint `(callKey, jobId)` match & bare-jobId ambiguity guard).
    const pendingJobIdCounts = new Map<string, number>();
    const historicalCallKeysByJobId = new Map<string, Set<string>>();
    const registerJobOwner = (jobId: string, callKey: string): void => {
      let set = historicalCallKeysByJobId.get(jobId);
      if (!set) {
        set = new Set();
        historicalCallKeysByJobId.set(jobId, set);
      }
      set.add(callKey);
    };
    for (const [jobId, callKeys] of reconstructed.historicalJobCallKeys.entries()) {
      for (const callKey of callKeys) registerJobOwner(jobId, callKey);
    }
    for (const intent of reconstructed.allIntentsByCallKey.values()) {
      if (intent.jobId) registerJobOwner(intent.jobId, intent.callKey);
    }
    for (const j of parked.pendingExternalJobs) {
      registerJobOwner(j.jobId, j.callKey);
      if (!handledCallKeys.has(j.callKey)) {
        pendingJobIdCounts.set(j.jobId, (pendingJobIdCounts.get(j.jobId) ?? 0) + 1);
      }
    }
    for (const job of parked.pendingExternalJobs) {
      if (handledCallKeys.has(job.callKey)) {
        pendingJobMap.delete(job.callKey);
        continue;
      }
      const priorSettledJob =
        reconstructed.settledFactsByCallKey.get(job.callKey) ??
        reconstructed.allIntentsByCallKey.get(job.callKey)?.settledSnapshot;
      if (priorSettledJob) {
        handledCallKeys.add(job.callKey);
        pendingJobMap.delete(job.callKey);
        observeSettledTermination(priorSettledJob);
        if (job.nestedBatchContinuation) {
          await advanceNestedBatchContinuation(job.nestedBatchContinuation, priorSettledJob);
        } else {
          settlements.push(priorSettledJob);
        }
        continue;
      }
      handledCallKeys.add(job.callKey);

      const isExternalJobPayload = (payload: Readonly<Record<string, unknown>>): boolean => {
        const kind = payload["notificationKind"];
        return (
          payload["outcome"] !== undefined && (kind === "external_job_result" || kind === undefined)
        );
      };
      const keyedTarget: NotificationSlotTarget = {
        kind: "extjob_keyed",
        callKey: job.callKey,
        jobId: job.jobId,
      };
      const keyedSlot = encodeNotificationSlotKey(keyedTarget);
      const bareTarget: NotificationSlotTarget = { kind: "extjob_bare", jobId: job.jobId };
      const bareSlot = encodeNotificationSlotKey(bareTarget);
      let matchedNotificationSlot: NotificationSlotTarget | undefined;
      let bufferedJob:
        | { readonly commandId?: string; readonly payload: Readonly<Record<string, unknown>> }
        | undefined;

      const keyedCand = reconstructed.bufferedNotifications.get(keyedSlot);
      if (
        keyedCand &&
        isExternalJobPayload(keyedCand.payload) &&
        (keyedCand.payload["callKey"] === undefined ||
          keyedCand.payload["callKey"] === job.callKey) &&
        (keyedCand.payload["jobId"] === undefined || keyedCand.payload["jobId"] === job.jobId)
      ) {
        bufferedJob = keyedCand;
        matchedNotificationSlot = keyedTarget;
      }

      if (!bufferedJob) {
        const bareCand = reconstructed.bufferedNotifications.get(bareSlot);
        if (
          bareCand &&
          isExternalJobPayload(bareCand.payload) &&
          bareCand.payload["callKey"] === undefined &&
          (bareCand.payload["jobId"] === undefined || bareCand.payload["jobId"] === job.jobId)
        ) {
          const ambiguousAtArrival = bareCand.payload["ambiguousAtArrival"] === true;
          const historicalOwnerCount = historicalCallKeysByJobId.get(job.jobId)?.size ?? 0;
          const isUnambiguousBareMatch =
            !ambiguousAtArrival &&
            historicalOwnerCount <= 1 &&
            (pendingJobIdCounts.get(job.jobId) ?? 0) === 1 &&
            !consumedSlotKeySet.has(bareSlot);
          if (isUnambiguousBareMatch) {
            bufferedJob = bareCand;
            matchedNotificationSlot = bareTarget;
          }
        }
      }

      const jobBindTerminate =
        job.terminateAfterCall === true ||
        reconstructed.allIntentsByCallKey.get(job.callKey)?.terminateAfterCall === true;
      const toolSpec = catalogByName.get(job.toolName);

      if (bufferedJob && matchedNotificationSlot && bufferedJob.payload["outcome"]) {
        recordConsumedNotification(matchedNotificationSlot, bufferedJob.commandId);
        const rawJobOutcome = bufferedJob.payload["outcome"] as ToolCompletedOutcome;
        const outcome = await enforceToolMaxOutputBytes(toolSpec, rawJobOutcome, spillPort);
        const writerStopped =
          bufferedJob.payload["writerStopped"] === true || job.finalCommitEpochFenced === true;
        const content: readonly InputPart[] =
          typeof outcome.content === "string"
            ? [{ type: "text", text: outcome.content }]
            : outcome.content;
        const jobSettlement: ToolSettlementItem = applyCallTerminateBinding(
          {
            kind: "tool_settlement",
            seq: nextSeq(),
            callKey: job.callKey,
            providerCallId: job.providerCallId,
            toolName: job.toolName,
            status: outcome.isError ? "error" : "ok",
            content,
            isError: outcome.isError === true,
            ...(outcome.writeReceipt ? { writeReceipt: outcome.writeReceipt } : {}),
            ...(outcome.outputTruncated ? { outputTruncated: true } : {}),
            ...(outcome.outputSha256 ? { outputSha256: outcome.outputSha256 } : {}),
            ...(outcome.totalOutputBytes !== undefined
              ? { totalOutputBytes: outcome.totalOutputBytes }
              : {}),
            ...(outcome.spillRef ? { spillRef: outcome.spillRef } : {}),
            ...(outcome.spillStatus ? { spillStatus: outcome.spillStatus } : {}),
            ...(outcome.spillError ? { spillError: outcome.spillError } : {}),
          },
          jobBindTerminate,
        );
        observeSettledTermination(jobSettlement);
        const deferJobWsuToBatch =
          !job.nestedBatchContinuation &&
          parked.deferredCalls.length === 0 &&
          parked.pendingExternalJobs.every(
            (other) =>
              other.callKey === job.callKey ||
              handledCallKeys.has(other.callKey) ||
              !catalogByName.get(other.toolName)?.reconcile,
          );
        if (writerStopped) {
          writerLivenessGuard.recordLocalOutcome(job.callKey, {
            writerStopped: true,
            jobOutcome: "no_job",
          });
          orchestrator.releaseVerifiedWriterLock(runId, job.callKey, job.jobId);
          await recordWriterUpdate(
            {
              kind: "writer_state_update",
              callKey: job.callKey,
              jobId: job.jobId,
              effectOutcome: outcome.isError ? "failed" : "committed",
              writerLiveness: "terminated_verified",
              settledSnapshot: jobSettlement,
            },
            { deferToBatch: deferJobWsuToBatch },
          );
        } else {
          await recordWriterUpdate(
            {
              kind: "writer_state_update",
              callKey: job.callKey,
              jobId: job.jobId,
              effectOutcome: outcome.isError ? "failed" : "committed",
              writerLiveness: "alive",
              settledSnapshot: jobSettlement,
            },
            { deferToBatch: deferJobWsuToBatch },
          );
        }
        pendingJobMap.delete(job.callKey);
        if (job.nestedBatchContinuation) {
          await advanceNestedBatchContinuation(job.nestedBatchContinuation, jobSettlement);
        } else {
          settlements.push(jobSettlement);
        }
        continue;
      }

      const currentJobNowMs = getNowMs();
      const jobDeadlineExceeded =
        isDeadlineExceeded() ||
        (Number.isFinite(job.deadlineMs) && job.deadlineMs > 0 && currentJobNowMs >= job.deadlineMs);
      if (!toolSpec?.reconcile && !isCancelAccepted() && !jobDeadlineExceeded) {
        pendingJobMap.delete(job.callKey);
        stillPendingJobs.push(job);
        continue;
      }
      const reconciledJob = await orchestrator.reconcileUnsettledIntent({
        runId,
        firstExecution: {hasPriorChild:parentsWithProgress.has(job.callKey)},
        intent: {
          callKey: job.callKey,
          providerCallId: job.providerCallId,
          sourceIndex: job.sourceIndex,
          toolName: job.toolName,
          effectClass: "external",
          effectIdempotencyKey: job.effectIdempotencyKey,
          argsDigest: "",
          args: {},
          targetResources: job.targetResources,
          conflictDomain: job.conflictDomain,
          writerEpoch: job.ownerEpoch,
          jobId: job.jobId,
          effectOutcome: "pending",
          writerLiveness: job.finalCommitEpochFenced ? "terminated_verified" : "alive",
          finalCommitEpochFenced: job.finalCommitEpochFenced,
          ...(jobBindTerminate ? { terminateAfterCall: true } : {}),
          recoveryAttemptCount: 0,
        },
        toolSpec,
        writerEpoch,
        cancelAccepted: isCancelAccepted(),
        deadlineExceeded: jobDeadlineExceeded,
        isCancelAccepted,
        isDeadlineExceeded,
        isGovernanceAuthorityMissing,
        isHardBudgetExceeded: checkHardBudgetExceeded,
        isToolRevoked,
        policyGate,
        nextSeq,
        abortSignal,
        spillPort,
        onToolProgress,
        getNowMs,
      });

      pendingJobMap.delete(job.callKey);
      if (reconciledJob.action === "parked_external_job" && reconciledJob.parkedJob) {
        stillPendingJobs.push({
          ...reconciledJob.parkedJob,
          ...(jobBindTerminate ? { terminateAfterCall: true } : {}),
          ...(job.nestedBatchContinuation
            ? { nestedBatchContinuation: job.nestedBatchContinuation }
            : {}),
        });
      } else if (reconciledJob.settlement) {
        observeSettledTermination(reconciledJob.settlement);
        await recordWriterUpdate({
          kind: "writer_state_update",
          callKey: job.callKey,
          jobId: job.jobId,
          effectOutcome: reconciledJob.newEffectOutcome,
          writerLiveness: reconciledJob.writerVerifiedStopped ? "terminated_verified" : "alive",
          ...(reconciledJob.finalCommitEpochFenced ? { finalCommitEpochFenced: true } : {}),
          settledSnapshot: reconciledJob.settlement,
        });
        if (reconciledJob.unconfirmed) addUnconfirmed(reconciledJob.unconfirmed);
        if (job.nestedBatchContinuation) {
          await advanceNestedBatchContinuation(
            job.nestedBatchContinuation,
            reconciledJob.settlement,
          );
        } else {
          settlements.push(reconciledJob.settlement);
        }
      }
    }
  }

  if (stillPendingApprovals.length > 0 || stillPendingJobs.length > 0) {
    const nextParkedState: DurableParkedRunState = parked
      ? {
          ...parked,
          completedSettlements: deduplicateSettlementsByCallKey(settlements),
          unconfirmedEffects: [...parked.unconfirmedEffects, ...unconfirmedEffects],
          pendingApprovals: stillPendingApprovals,
          pendingExternalJobs: stillPendingJobs,
        }
      : inFlight
        ? {
            step: inFlight.step,
            attemptId: inFlight.attemptId,
            lastAssistantText: inFlight.lastAssistantText,
            origin: inFlight.origin,
            stopReason: inFlight.stopReason,
            assistantBlocks: inFlight.assistantBlocks,
            ...(inFlight.usage ? { usage: inFlight.usage } : {}),
            ...(inFlight.continuationToken ? { continuationToken: inFlight.continuationToken } : {}),
            completedSettlements: deduplicateSettlementsByCallKey(settlements),
            unconfirmedEffects,
            pendingApprovals: stillPendingApprovals,
            pendingExternalJobs: stillPendingJobs,
            deferredCalls: orphanDeferredCalls,
            isConvergenceStep: inFlight.isConvergenceStep,
            hardBudgetExceededAfterSettle: inFlight.hardBudgetExceededAfterSettle,
            stepToolSnapshots: inFlight.stepToolSnapshots,
          }
        : {
            step: Math.max(1, reconstructed.currentStep),
            attemptId: `${runId}:recovered`,
            lastAssistantText: reconstructed.lastAssistantText,
            origin: resolveRecoveredOrigin(reconstructed),
            stopReason: "tool_use",
            assistantBlocks: recoveredCallsForOrphanTurn,
            completedSettlements: deduplicateSettlementsByCallKey(settlements),
            unconfirmedEffects,
            pendingApprovals: stillPendingApprovals,
            pendingExternalJobs: stillPendingJobs,
            deferredCalls: [],
          };

    return {
      kind: "still_parked",
      parkedState: nextParkedState,
      consumedNotifications,
      writerUpdates,
      extraFactEvents,
      unconfirmedEffects,
    };
  }

  // 4. All parked items resolved! Execute deferred dependent sibling calls in source order.
  if (parked && parked.deferredCalls.length > 0) {
    for (const def of parked.deferredCalls) {
      if (handledCallKeys.has(def.callKey)) {
        pendingDeferredMap.delete(def.callKey);
        continue;
      }
      const priorSettledDef =
        reconstructed.settledFactsByCallKey.get(def.callKey) ??
        reconstructed.allIntentsByCallKey.get(def.callKey)?.settledSnapshot;
      if (priorSettledDef) {
        handledCallKeys.add(def.callKey);
        pendingDeferredMap.delete(def.callKey);
        observeSettledTermination(priorSettledDef);
        settlements.push(priorSettledDef);
        continue;
      }
      handledCallKeys.add(def.callKey);

      if (def.isMetaWrapper === true && reconstructed.allIntentsByCallKey.has(def.callKey)) {
        handledCallKeys.delete(def.callKey);
        const persistedDefWrapper = reconstructed.allIntentsByCallKey.get(def.callKey)!;
        await executeOrphanBatchWrapper({
          callKey: def.callKey,
          providerCallId: def.providerCallId,
          sourceIndex: def.sourceIndex,
          toolName: persistedDefWrapper.toolName || def.toolName,
          args: persistedDefWrapper.args ?? def.args,
          argsDigest: persistedDefWrapper.argsDigest || def.argsDigest,
          effectIdempotencyKey:
            persistedDefWrapper.effectIdempotencyKey || `${runId}:${def.callKey}`,
          persistWrapperIntentFirst: false,
          ...(persistedDefWrapper.terminateAfterCall ? { wrapperTerminateAfterCall: true } : {}),
        });
        pendingDeferredMap.delete(def.callKey);
        if (stillPendingApprovals.length > 0 || stillPendingJobs.length > 0) {
          return {
            kind: "still_parked",
            parkedState: {
              ...parked,
              completedSettlements: deduplicateSettlementsByCallKey(settlements),
              unconfirmedEffects: [...parked.unconfirmedEffects, ...unconfirmedEffects],
              pendingApprovals: stillPendingApprovals,
              pendingExternalJobs: stillPendingJobs,
              deferredCalls: [...pendingDeferredMap.values()],
            },
            consumedNotifications,
            writerUpdates,
            extraFactEvents,
            unconfirmedEffects,
          };
        }
        continue;
      }

      const defEffectClass = def.isMetaWrapper
        ? "external"
        : (catalogByName.get(def.toolName)?.effectClass ?? def.effectClass);
      const defBudgetBlocked = checkHardBudgetExceeded() && defEffectClass !== "pure_read";
      const hasUncertainPredecessor =
        unconfirmedEffects.length > 0 || settlements.some((s) => s.status === "uncertain");
      if (defBudgetBlocked || terminateAfterCallTriggered || hasUncertainPredecessor) {
        pendingDeferredMap.delete(def.callKey);
        const skipReason = defBudgetBlocked
          ? "budget_exceeded"
          : terminateAfterCallTriggered
            ? "terminated_by_peer_call"
            : "predecessor_uncertain";
        settlements.push({
          kind: "tool_settlement",
          seq: nextSeq(),
          callKey: def.callKey,
          providerCallId: def.providerCallId,
          toolName: def.toolName,
          status: "cancelled",
          ...(def.isMetaWrapper ? { isMetaWrapper: true } : {}),
          content: [
            {
              type: "text",
              text: defBudgetBlocked
                ? "Tool call was not started because hard budget was already exceeded."
                : terminateAfterCallTriggered
                  ? "Not started because a peer call triggered terminateAfterCall."
                  : "Paused/skipped because predecessor effect is uncertain.",
            },
          ],
          isError: isNotStartedErrorFlag(skipReason),
          notStartedReason: skipReason,
        });
        continue;
      }

      if (def.isMetaWrapper === true) {
        handledCallKeys.delete(def.callKey);
        const batchAdm = await admitAndExecuteBatchWrapper({
          sourceIndex: def.sourceIndex,
          callKey: def.callKey,
          providerCallId: def.providerCallId,
          toolName: def.toolName,
          args: def.args,
          argsDigest: def.argsDigest,
          effectIdempotencyKey: `${runId}:${def.callKey}`,
          allowParkOnApproval: true,
        });
        pendingDeferredMap.delete(def.callKey);
        if (batchAdm.kind === "rejected") {
          handledCallKeys.add(def.callKey);
          settlements.push(batchAdm.settlement);
        }
        if (
          batchAdm.kind === "parked" ||
          stillPendingApprovals.length > 0 ||
          stillPendingJobs.length > 0
        ) {
          return {
            kind: "still_parked",
            parkedState: {
              ...parked,
              completedSettlements: deduplicateSettlementsByCallKey(settlements),
              unconfirmedEffects: [...parked.unconfirmedEffects, ...unconfirmedEffects],
              pendingApprovals: stillPendingApprovals,
              pendingExternalJobs: stillPendingJobs,
              deferredCalls: [...pendingDeferredMap.values()],
            },
            consumedNotifications,
            writerUpdates,
            extraFactEvents,
            unconfirmedEffects,
          };
        }
        continue;
      }

      let defRes: SingleExecResult;
      try {
        defRes = await executeApprovedOrDeferredCall({
          sourceIndex: def.sourceIndex,
          callKey: def.callKey,
          providerCallId: def.providerCallId,
          toolName: def.toolName,
          args: def.args,
          argsDigest: def.argsDigest,
          effectClass: def.effectClass,
          conflictDomain: def.conflictDomain,
          targetResources: def.targetResources,
          allowParkOnApproval: true,
        });
      } catch (defErr) {
        failingCallKey = def.callKey;
        throw defErr;
      }
      pendingDeferredMap.delete(def.callKey);
      if (defRes.kind === "parked_approval" || defRes.kind === "parked_external_job") {
        if (defRes.kind === "parked_approval") stillPendingApprovals.push(defRes.record);
        else stillPendingJobs.push(defRes.record);
        return {
          kind: "still_parked",
          parkedState: {
            ...parked,
            completedSettlements: deduplicateSettlementsByCallKey(settlements),
            unconfirmedEffects: [...parked.unconfirmedEffects, ...unconfirmedEffects],
            pendingApprovals: stillPendingApprovals,
            pendingExternalJobs: stillPendingJobs,
            deferredCalls: [...pendingDeferredMap.values()],
          },
          consumedNotifications,
          writerUpdates,
          extraFactEvents,
          unconfirmedEffects,
        };
      }
      if (defRes.unconfirmed) addUnconfirmed(defRes.unconfirmed);
      observeSettledTermination(defRes.settlement);
      settlements.push(defRes.settlement);
    }
  }

  const orderedSourceBlocks = parked?.assistantBlocks ?? inFlight?.assistantBlocks;
  const dedupedSettlements = deduplicateSettlementsByCallKey(settlements);
  const finalSettlements: ToolSettlementItem[] = orderedSourceBlocks
    ? (() => {
        const byCallKey = new Map(dedupedSettlements.map((s) => [s.callKey, s]));
        const orderedOut: ToolSettlementItem[] = [];
        for (const blk of orderedSourceBlocks) {
          if (blk.type === "tool_call") {
            const match = byCallKey.get(blk.callKey);
            if (match) {
              orderedOut.push(match);
              byCallKey.delete(blk.callKey);
            }
          }
        }
        for (const rem of byCallKey.values()) {
          orderedOut.push(rem);
        }
        return orderedOut;
      })()
    : dedupedSettlements;

  let assistantTurn: AssistantTurnItem | undefined;
  if (parked) {
    assistantTurn = {
      kind: "assistant_turn",
      seq: nextSeq(),
      attemptId: parked.attemptId,
      origin: parked.origin,
      blocks: parked.assistantBlocks,
      stopReason: parked.stopReason,
      ...(parked.usage ? { usage: parked.usage } : {}),
      ...(parked.continuationToken ? { continuationToken: parked.continuationToken } : {}),
    };
  } else if (inFlight) {
    assistantTurn = {
      kind: "assistant_turn",
      seq: nextSeq(),
      attemptId: inFlight.attemptId,
      origin: inFlight.origin,
      blocks: inFlight.assistantBlocks,
      stopReason: inFlight.stopReason,
      ...(inFlight.usage ? { usage: inFlight.usage } : {}),
      ...(inFlight.continuationToken ? { continuationToken: inFlight.continuationToken } : {}),
    };
  } else if (recoveredCallsForOrphanTurn.length > 0) {
    assistantTurn = {
      kind: "assistant_turn",
      seq: nextSeq(),
      attemptId: `${runId}:recovered`,
      origin: resolveRecoveredOrigin(reconstructed),
      blocks: recoveredCallsForOrphanTurn,
      stopReason: "interrupted",
    };
  }

  return {
    kind: "turn_settled",
    ...(assistantTurn ? { assistantTurn } : {}),
    settlements: finalSettlements,
    unconfirmedEffects,
    consumedNotifications,
    writerUpdates,
    extraFactEvents,
    terminateAfterCallTriggered,
    terminateCallFailed,
    hadToolCalls:
      finalSettlements.length > 0 ||
      Boolean(assistantTurn?.blocks.some((b) => b.type === "tool_call")),
    isConvergenceStep: parked?.isConvergenceStep === true || inFlight?.isConvergenceStep === true,
    hardBudgetExceededAfterSettle:
      parked?.hardBudgetExceededAfterSettle === true ||
      inFlight?.hardBudgetExceededAfterSettle === true ||
      observedHardBudgetExceeded ||
      checkHardBudgetExceeded(),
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

function deduplicateSettlementsByCallKey(
  items: readonly ToolSettlementItem[],
): ToolSettlementItem[] {
  const seen = new Set<string>();
  const out: ToolSettlementItem[] = [];
  for (const s of items) {
    if (seen.has(s.callKey)) continue;
    seen.add(s.callKey);
    out.push(s);
  }
  return out;
}

export function runSpecSettings(spec: EngineRunSpec): PersistedRunSpecHeader {
  const { toolCallIdPattern, ...restTarget } = spec.target;
  const maxCalls = codeModeMaxCalls(spec.toolVisibilityStrategy);
  return {
    ...(maxCalls !== undefined ? {codeModeMaxCalls:maxCalls} : {}),
    target: {
      ...restTarget,
      ...(toolCallIdPattern
        ? {
            toolCallIdPatternSource: toolCallIdPattern.source,
            toolCallIdPatternFlags: toolCallIdPattern.flags,
          }
        : {}),
    },
    ...(spec.systemPrompt !== undefined ? { systemPrompt: spec.systemPrompt } : {}),
    ...(spec.catalogRev !== undefined ? { catalogRev: spec.catalogRev } : {}),
    ...(spec.maxOutputTokens !== undefined ? { maxOutputTokens: spec.maxOutputTokens } : {}),
    ...(spec.temperature !== undefined ? { temperature: spec.temperature } : {}),
    ...(spec.stopSequences !== undefined ? { stopSequences: [...spec.stopSequences] } : {}),
    ...(spec.pricing !== undefined ? { pricing: spec.pricing } : {}),
    ...(spec.pricingKnown !== undefined ? { pricingKnown: spec.pricingKnown } : {}),
    ...(spec.lossyModalityPolicy !== undefined
      ? { lossyModalityPolicy: spec.lossyModalityPolicy }
      : {}),
    ...(spec.exposeRawReasoningProgress !== undefined
      ? { exposeRawReasoningProgress: spec.exposeRawReasoningProgress }
      : {}),
    ...(spec.initialContext !== undefined ? { initialContext: spec.initialContext } : {}),
    ...(spec.limits !== undefined ? { limits: spec.limits } : {}),
    ...(spec.branchId !== undefined ? { branchId: spec.branchId } : {}),
    ...(spec.metadata !== undefined ? { metadata: spec.metadata } : {}),
    ...(spec.unattendedPolicy !== undefined ? { unattendedPolicy: spec.unattendedPolicy } : {}),
    ...(spec.parentRunId !== undefined ? { parentRunId: spec.parentRunId } : {}),
    ...(spec.subRunDepth !== undefined ? { subRunDepth: spec.subRunDepth } : {}),
  };
}

export function serializeRunSpecHeader(
  spec: EngineRunSpec,
  extras?: {
    readonly allowedTools?: readonly string[];
    readonly policyAuthorityRequired?: boolean;
    readonly autoGrantStrategyMetaTools?: boolean;
    readonly budgetSpec?: PersistedBudgetSpec;
    readonly effectiveLimits?: EngineRunSpec["limits"];
  },
): PersistedRunSpecHeader {
  const toolVersions: Record<string, string> = {};
  for (const t of spec.tools ?? []) {
    if (t.version !== undefined) {
      toolVersions[t.name] = t.version;
    }
  }
  return {
    ...runSpecSettings(spec),
    ...(extras?.effectiveLimits !== undefined ? { limits: extras.effectiveLimits } : {}),
    ...(extras?.allowedTools !== undefined ? { allowedTools: [...extras.allowedTools] } : {}),
    ...(extras?.policyAuthorityRequired !== undefined
      ? { policyAuthorityRequired: extras.policyAuthorityRequired }
      : {}),
    ...(extras?.autoGrantStrategyMetaTools !== undefined
      ? { autoGrantStrategyMetaTools: extras.autoGrantStrategyMetaTools }
      : {}),
    ...(Object.keys(toolVersions).length > 0 ? { toolVersions } : {}),
    ...(extras?.budgetSpec !== undefined ? { budgetSpec: extras.budgetSpec } : {}),
  };
}

export function deserializeModelTarget(
  headerTarget: PersistedRunSpecHeader["target"],
): ModelTargetDescriptor {
  const { toolCallIdPatternSource, toolCallIdPatternFlags, ...rest } = headerTarget;
  return {
    ...rest,
    ...(toolCallIdPatternSource !== undefined
      ? { toolCallIdPattern: new RegExp(toolCallIdPatternSource, toolCallIdPatternFlags ?? "") }
      : {}),
  };
}

async function raceTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  fallback: T,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
