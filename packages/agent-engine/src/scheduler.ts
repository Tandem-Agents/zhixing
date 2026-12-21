import { dispatchStop, refusal, startBlock } from "./start-admission.js";
import { decideCall } from "./attempt-actions.js";
import { acceptedJobBinding, JOB_QUERY_LIMIT_MS, parkJob, shouldStopJob, unconfirmedJob, type JobInspector } from "./job-actions.js";
import { activeToolTimeout, ModelStreamLimitError, scheduleDeadline } from "./run-limits.js";
import {
  DurabilityRequiredError,
  toolOperation,
  type JournalPort, type ReconcileResult,
  ExecutionStartRefusedError,
  type ApprovalTicketSpec,
  type ApprovalWaitOutcome,
  type ArtifactSpillPort,
  type DurabilityRequiredReason,
  type DurableParkedApprovalRecord,
  type DurableParkedDependentCallRecord,
  type DurableParkedExternalJobRecord,
  type EngineToolSpec,
  type ForegroundPort,
  StaleWriterEpochError,
  type FrozenStepToolSnapshot,
  type NestedBatchItemResult,
  type NestedBatchPlan,
  type NestedToolInvocationOutcome,
  type NormalizedResourceKey,
  type ToolCallItem,
  type ToolEffectClass,
  type ToolExecutionOutcome,
  type ToolSettlementItem,
  type UnconfirmedEffectRecord,
} from "./contracts.js";
import {
  acquireExecution,
  ExecutionSlotLimiter,
  type ResourceLockLease,
  ResourceLockCoordinator,
  localLockKeys,
  resourceKeySetsOverlap,
} from "./resource-lock.js";
import {
  decodeToolArgs,
  validateToolArgsObject,
} from "./schema-validator.js";
import {
  applyCallTerminateBinding,
  coversApprovalScope,
  applyUncertainOverridesToBatchResults,
  interruptedForeground,
  readForeground,
  bindInspectedResourceVersionToTicket,
  buildNestedBatchWrapperSettlement,
  dispatchApproval,
  type DispatchInfo,
  computeFrozenToolSnapshot,
  FirstApprovalRequired,
  toolAdmission,
  type ToolStartControl,
  type StartBlock,
  toNestedBatchItemResult,
  withdrawnStart,
  refusedFields,
  verifyLiveToolIntegrity,
  computeArgsDigest, queryEffect, finishInterruptedJob,
  extractSettlementText, locateToolTarget, ownerSerializes,
  revalidateEditedApprovalArgs,
  sha256Hex,
} from "./tool-invocation-pipeline.js";
import { deepCloneAndFreeze, deepFreezeInPlace, isEffectWriter, JournalOperationFailure } from "./journal-state-reducer.js";
import { effectKey, modelCall, nestedCall, type CallIdentity as SlotIdentity } from "./call-identity.js";
import { readWhileActive } from "./stream-consumer.js";
import {
  committedOutcome, completedFields,
  effectOutcomeOf,
  WriterLivenessTracker,
  type RunWriterLivenessGuard,
  type WriterLocalOutcomeFacts, type WriterUpdate,
} from "./writer-liveness.js";
import { finishToolOutput } from "./tool-output.js";

export type { WriterLocalOutcomeFacts };

export interface NestedRecoveryObserver {
  unconfirmed(effect: UnconfirmedEffectRecord): void;
  settled(settlement: ToolSettlementItem): void;
  recover?(identity: SlotIdentity, toolName: string, args: Readonly<Record<string, unknown>>): NestedToolInvocationOutcome | undefined;
}

type Position = { readonly sourceIndex: number; readonly nested?: SlotIdentity["nested"] };

/** Only settled effects can restrict a later start. Keep their real targets after releasing a writer. */
export class StepEffects {
  terminating = false;
  terminateFailed = false;
  hardBudgetExceeded = false;
  dispatchFailure?: Error;
  durabilityBlock?: StepScheduleOutcome["durabilityRequired"];

  /** First starts and recovered starts share local stop decisions and the caller's live gates. */
  control(external: ToolStartControl): ToolStartControl {
    return {
      ...external,
      get mutationsLocked() { return external.mutationsLocked; },
      isDispatchFenced: () => external.isDispatchFenced?.() || !!this.dispatchFailure,
      isTerminating: () => this.terminating || external.isTerminating?.() === true,
      isDurabilityBlocked: () => !!this.durabilityBlock || external.isDurabilityBlocked?.() === true,
      isHardBudgetExceeded: () => this.hardBudgetExceeded ||= external.isHardBudgetExceeded?.() === true,
    };
  }
  private readonly waiting = new Set<() => void>();
  private readonly active = new Map<string, AbortController>();
  private unknown?: Map<string, Position & { targets: readonly NormalizedResourceKey[] }>;

  observe(settlement: ToolSettlementItem): void {
    if (settlement.notStartedReason === "budget_exceeded") this.hardBudgetExceeded = true;
    if (settlement.fatalDispatchFailure) this.dispatchFailure ??= new Error(extractSettlementText(settlement));
    if (!settlement.triggeredTerminateAfterCall) return;
    this.terminating = true;
    this.terminateFailed ||= settlement.terminateCallFailed === true ||
      (!settlement.isMetaWrapper && settlement.status !== "ok");
    for (const check of this.waiting) check();
    // The caller still needs the terminating leaf's result to settle its own call.
    for (const [key, controller] of this.active) {
      if (key !== settlement.callKey && key !== settlement.nested?.parentCallKey)
        controller.abort(new DOMException("Terminated by peer terminateAfterCall", "AbortError"));
    }
  }

  follow(key: string, controller: AbortController) {
    this.active.set(key, controller);
    return () => { this.active.delete(key); };
  }

  unconfirmed({ sourceIndex, nested }: Position, effect: Pick<UnconfirmedEffectRecord, "callKey" | "targetResources">): void {
    const { callKey, targetResources: targets } = effect;
    (this.unknown ??= new Map()).set(callKey, { sourceIndex, nested, targets: targets.length ? targets : ["domain:*:*"] });
    for (const check of this.waiting) check();
  }

  /** Resource lookup can use the tool limit. Queueing, authorization and journal I/O
   * have their own bounded wait and must not spend the execution allowance. */
  watch(control: ToolStartControl, parent: AbortSignal, name: string, blockedByPredecessor: () => boolean, locationTimeoutMs?: number) {
    const controller = new AbortController();
    const start = () => scheduleDeadline(Date.now() + activeToolTimeout(locationTimeoutMs), () =>
      controller.abort(new ExecutionStartRefusedError("tool_timeout", "cancelled", "Tool preparation timed out.")));
    let preparation = start();
    let expire: (() => void) | undefined;
    let expiresAt = Infinity;
    const limitApproval = (ticket?: ApprovalTicketSpec) => {
      if (!ticket || !(ticket.deadlineMs > 0 && ticket.deadlineMs < expiresAt)) return;
      expiresAt = ticket.deadlineMs;
      expire?.();
      const withdraw = () => controller.abort(refusal(startBlock("approval_expired")));
      const remaining = expiresAt - (control.getNowMs?.() ?? Date.now());
      if (remaining <= 0) withdraw();
      else expire = scheduleDeadline(control.getNowMs ? Date.now() + remaining : expiresAt, withdraw);
    };
    const check = () => {
      const stop = withdrawnStart(control, name, blockedByPredecessor);
      if (stop) controller.abort(refusal(stop));
    };
    let unsubscribe = this.onChange(control, check);
    check();
    const release = () => { preparation(); expire?.(); unsubscribe(); };
    const entered = () => {
      release();
      const stop = () => {
        if (control.isToolRevoked?.(name)) controller.abort(new DOMException("Tool permission revoked", "AbortError"));
      };
      unsubscribe = control.onRevocation?.(stop) ?? (() => {});
      stop();
    };
    return { signal: AbortSignal.any([parent, controller.signal]), limitApproval, entered, release,
      pause() { preparation(); }, resume() { preparation = start(); } };
  }

  onChange(control: ToolStartControl, check: () => void) {
    this.waiting.add(check);
    const unsubscribe = control.onRevocation?.(check);
    return () => { if (this.waiting.delete(check)) unsubscribe?.(); };
  }

  blocks(position: Position, effect: ToolEffectClass, targets: readonly NormalizedResourceKey[]): boolean {
    if (!this.unknown) return false;
    for (const prior of this.unknown.values()) {
      if (prior.sourceIndex > position.sourceIndex) continue;
      if (prior.sourceIndex === position.sourceIndex &&
          (!prior.nested || (position.nested && prior.nested.index >= position.nested.index))) continue;
      if (effect !== "pure_read" || (targets.length && resourceKeySetsOverlap(prior.targets, targets))) return true;
    }
    return false;
  }
}

export interface RestoredApproval {
  readonly record: DurableParkedApprovalRecord;
  readonly decision?: ApprovalWaitOutcome;
}

type RestoredOutcome = Pick<RestoredSlot, "prior" | "parkedApproval" | "job">;

export interface RestoredSlot {
  readonly call: ToolCallItem;
  readonly resume?: {
    readonly targetResources: readonly NormalizedResourceKey[];
    readonly effectClass: ToolEffectClass;
    readonly follow?: boolean;
    readonly editing?: boolean;
    readonly check?: {
      readonly terminating: boolean;
      readonly inspect: () => Promise<RestoredOutcome | void>;
    };
    readonly run: (signal: AbortSignal) => Promise<RestoredOutcome>;
  };
  readonly deferred?: DurableParkedDependentCallRecord;
  readonly prior?: ToolSettlementItem;
  readonly approval?: RestoredApproval;
  readonly parkedApproval?: DurableParkedApprovalRecord;
  readonly job?: DurableParkedExternalJobRecord;
  readonly invalidArgs?: string;
}

interface ValidatedToolInvocation extends SlotIdentity {
  readonly approval?: RestoredApproval;
  readonly targetError?: Error;
  readonly toolName: string;
  readonly toolSpec: EngineToolSpec;
  readonly isMetaTool: boolean;
  readonly args: Readonly<Record<string, unknown>>;
  readonly argsDigest: string;
  readonly effectClass: ToolEffectClass;
  readonly conflictDomain: string;
  readonly targetResources: readonly NormalizedResourceKey[];
}

interface SlotRetransmissionState {
  readonly toolName?: string;
  argsBuffer: string;
}

interface ScheduledSlotState {
  readonly sourceIndex: number;
  identity?: SlotIdentity;
  toolName?: string;
  toolSpec?: EngineToolSpec;
  isMetaTool: boolean;
  incomingApproval?: RestoredApproval;
  isMetaBatchWrapper: boolean;
  repairedFromText?: boolean;
  argsBuffer: string;
  call?: ToolCallItem;
  readyInvocation?: ValidatedToolInvocation;
  resume?: RestoredSlot["resume"];
  parseError?: string;
  effectClass: ToolEffectClass;
  conflictDomain: string;
  resourcesResolved: boolean;
  recheckOrder?: () => void;
  targetResources: readonly NormalizedResourceKey[];
  status:
    | "checking"
    | "placeholder"
    | "ready"
    | "running"
    | "parked_approval"
    | "parked_external_job"
    | "settled"
    | "skipped";
  settlement?: ToolSettlementItem;
  parkedApprovalRecord?: DurableParkedApprovalRecord;
  parkedExternalJobRecord?: DurableParkedExternalJobRecord;
  preview?: AbortController;
  slotAbort?: AbortController;
  pendingStart?: { readonly callKey: string; readonly signal: AbortSignal };
  executionStarted: boolean;
  retransmission?: SlotRetransmissionState;
  unconfirmed?: UnconfirmedEffectRecord[];
  fatalError?: Error;
  acceptedJobVerifiedSafe?: boolean;
  nextNestedItemIndex: number;
}

export interface StepScheduleOutcome {
  readonly toolCalls: readonly ToolCallItem[];
  readonly settlements: readonly ToolSettlementItem[];
  readonly unconfirmedEffects: readonly UnconfirmedEffectRecord[];
  readonly terminateAfterCallTriggered: boolean;
  readonly terminateCallFailed: boolean;
  readonly hardBudgetExceeded?: boolean;
  readonly fatalDispatchError?: unknown;
  readonly durabilityRequired?: {
    readonly reason: DurabilityRequiredReason;
    readonly callKey?: string;
  };
  readonly parkedApprovalTicket?: ApprovalTicketSpec;
  readonly parkedApprovals?: readonly DurableParkedApprovalRecord[];
  readonly parkedExternalJobs?: readonly DurableParkedExternalJobRecord[];
  readonly deferredCalls?: readonly DurableParkedDependentCallRecord[];
}

export interface CausalSchedulerContext extends ToolStartControl {
  readonly priorToolActivity?: import("./contracts.js").ToolActivity;
  readonly foreground?: ForegroundPort;
  readonly effects?: StepEffects;
  readonly approvalOwners?: Map<string, string>;
  readonly restoreApproval?: (identity: SlotIdentity) => RestoredApproval | undefined;
  readonly observeApprovals?: (wake: (approval: RestoredApproval) => void) => (() => void) | undefined;
  readonly stepToolSnapshots?: Readonly<Record<string, FrozenStepToolSnapshot>>;
  readonly hasChangedBinding?: (name: string) => boolean;
  readonly toolVersions?: Readonly<Record<string, string | undefined>>;
  readonly onDispatchFailed?: (callKey: string) => void;
  readonly tryAcquireExecutionSlot?: JournalPort["tryAcquireExecutionSlot"];
  readonly runId: string;
  readonly attemptId: string;
  readonly restoredChild?: (parent: SlotIdentity, index: number) => SlotIdentity;
  readonly writerEpoch: number;
  readonly catalogByName: ReadonlyMap<string, EngineToolSpec>;
  readonly metaToolNames?: ReadonlySet<string>;
  readonly metaBatchWrapperNames?: ReadonlySet<string>;
  readonly lockCoordinator: ResourceLockCoordinator;
  readonly slotLimiter: ExecutionSlotLimiter;
  readonly spillPort?: ArtifactSpillPort;
  readonly abortSignal: AbortSignal;
  readonly nextSeq: () => number;
  readonly writerLiveness?: RunWriterLivenessGuard;
  readonly ensureDomainLocksReconstructed?: (conflictDomain: string) => Promise<void>;
  readonly tryConsumeBufferedApproval?: (
    requestId: string, ticket?: ApprovalTicketSpec, signal?: AbortSignal,
  ) => Promise<ApprovalWaitOutcome | undefined> | ApprovalWaitOutcome | undefined;
  readonly onToolDispatched?: (info: DispatchInfo) => Promise<void | false> | void;
  readonly persistBatchPlan?: (callKey: string, plan: import("./contracts.js").NestedBatchPlan, incremental?: true) => Promise<void>;
  readonly inspectJob?: JobInspector;
  readonly reconcileTool?: (name: string, callKey: string) => EngineToolSpec | undefined;
  readonly onLocalWriterActive?: (callKey: string) => void;
  readonly onLocalWriterExited?: (callKey: string) => void;
  readonly onWriterStateUpdated?: (update: WriterUpdate) => Promise<void | false> | void;
  readonly onToolSettled?: (settlement: ToolSettlementItem) => Promise<void> | void;
  readonly onNestedToolSettled?: (settlement: ToolSettlementItem) => Promise<void> | void;
  readonly onToolProgress?: (callKey: string, delta: string) => void;
  readonly onApprovalRequested?: (ticket: ApprovalTicketSpec, record: DurableParkedApprovalRecord) => Promise<void> | void;
  readonly onRunParked?: (info: {
    readonly reason: "awaiting_approval" | "awaiting_external_job";
    readonly requestIdOrJobId: string;
  }) => Promise<void> | void;
  readonly waitForApprovalDecision?: (
    ticket: ApprovalTicketSpec,
    signal: AbortSignal,
  ) => Promise<ApprovalWaitOutcome>;
}

interface InvocationExecutionMode {
  readonly isNested: boolean;
  readonly canPark?: boolean;
  readonly finalLeaf?: boolean;
  readonly readOnlyParent?: boolean;
  readonly sourceIndex: number;
  readonly abortSignal: AbortSignal;
  readonly execSlots?: ExecutionSlotLimiter;
  readonly parentDataLease?: ResourceLockLease;
  readonly parentDelegation?: import("./tool-invocation-pipeline.js").ParentToolDelegation;
  readonly acquireResourceLock: boolean;
  readonly isMetaBatchWrapper: boolean;
  readonly onApprovalParked?: (
    ticket: ApprovalTicketSpec,
    record?: DurableParkedApprovalRecord,
  ) => Promise<void> | void;
  readonly onExternalJobParked?: (
    record: DurableParkedExternalJobRecord,
    verifiedSafe?: boolean,
  ) => Promise<void> | void;
  readonly onNestedPark?: (
    outcome: Exclude<NestedToolInvocationOutcome, { readonly kind: "settled" }>,
  ) => void;
  readonly onInlineSettlement?: (result: ToolSettlementItem) => void;
  readonly onApprovalResumed?: () => void;
  readonly onAfterEarlyExit?: () => Promise<void>;
  readonly onExecutionStarted?: () => void;
  readonly onUnconfirmedEffect: (record: UnconfirmedEffectRecord) => void;
  readonly recordSettlement: (settlement: ToolSettlementItem) => Promise<void>;
  readonly onAfterUnlock?: () => Promise<void>;

}

/**
 * Out-of-order closure safe source-order causal tool scheduler (§4.2 3.1, 3.3).
 */
export class CausalToolScheduler {
  private readonly slots = new Map<number, ScheduledSlotState>();
  private readonly providerCallIdToSourceIndex = new Map<string, number>();
  private readonly launchedCallKeys = new Set<string>();
  private readonly nestedUnconfirmedEffects: UnconfirmedEffectRecord[] = [];
  private readonly nestedUnconfirmedMeta: {
    readonly parentSlotSourceIndex: number;
    readonly batchItemIndex: number;
    readonly reason: string;
  }[] = [];
  private readonly nestedTriggeredTerminateSlots = new Map<number, { readonly failed: boolean }>();
  private readonly writerLiveness: RunWriterLivenessGuard;
  private streamFinishedCleanly = false;
  private readonly startControl: ToolStartControl;
  private readonly effects: StepEffects;
  private readonly approvalOwners: Map<string, string>;
  private get terminatingAfterCall() { return this.effects.terminating || this.ctx.isTerminating?.() === true; }
  private get durabilityBlock() { return this.effects.durabilityBlock; }
  private readonly externalDispatches: Promise<void>[] = [];
  private readonly activeNestedInvocations: Promise<unknown>[] = [];
  private readonly knownResults = new Set<Promise<void | false>>();
  private pendingCancelWakeupArmed = false;
  private fatalDispatchError?: { readonly error: unknown };

  constructor(private readonly ctx: CausalSchedulerContext) {
    const hasIsCancelPending = ctx.isCancelPending !== undefined;
    const hasWaitForPendingCancel = ctx.waitForPendingCancel !== undefined;
    if (hasIsCancelPending !== hasWaitForPendingCancel) {
      throw new Error(
        "Invalid CausalSchedulerContext: isCancelPending and waitForPendingCancel must both be provided together or both omitted.",
      );
    }
    if (
      (hasIsCancelPending && typeof ctx.isCancelPending !== "function") ||
      (hasWaitForPendingCancel && typeof ctx.waitForPendingCancel !== "function")
    ) {
      throw new TypeError(
        "Invalid CausalSchedulerContext: isCancelPending and waitForPendingCancel must be functions.",
      );
    }
    this.writerLiveness = ctx.writerLiveness ?? new WriterLivenessTracker().forRun(ctx.runId);
    this.effects = ctx.effects ?? new StepEffects();
    this.approvalOwners = ctx.approvalOwners ?? new Map();
    const scheduler = this;
    this.startControl = this.effects.control({
      ...ctx,
      attemptView: ctx.attemptView ?? (() => ({
        attemptId: ctx.attemptId, priorToolActivity: this.priorToolActivity,
        closedCalls: this.orderedSlots().flatMap(({ call }) => call ? [{ callKey: call.callKey, name: call.name }] : []),
      })),
      get mutationsLocked() { return !scheduler.streamFinishedCleanly || ctx.mutationsLocked === true; },
    });
  }

  get priorToolActivity() {
    return this.ctx.priorToolActivity ?? this.ctx.attemptView?.()?.priorToolActivity ?? "unknown";
  }

  get hasActiveSlots(): boolean {
    return this.slots.size > 0;
  }

  notifyPendingGateCleared(): void {
    void this.evaluateDispatchableSlots();
  }

  onToolCallStart(
    sourceIndex: number,
    providerCallId: string,
    name: string,
    opts?: { readonly repairedFromText?: boolean },
  ): void {
    const slot = this.ensurePlaceholdersUpTo(sourceIndex);
    this.bindProviderCallId(slot, providerCallId);
    if (slot.toolName !== undefined && slot.toolName !== name) {
      const conflictMsg = `protocol_conflict: duplicate callKey "${slot.identity?.callKey ?? providerCallId}" retransmitted with conflicting toolName "${name}" (expected "${slot.toolName}").`;
      this.poisonSlotForProtocolConflict(slot, conflictMsg);
      throw new Error(conflictMsg);
    }
    if (slot.call) {
      slot.retransmission = { toolName: name, argsBuffer: "" };
      return;
    }
    const spec = this.ctx.catalogByName.get(name);
    this.ensureSlotIdentity(slot, providerCallId, opts?.repairedFromText);
    slot.toolName = name;
    slot.toolSpec = spec;
    slot.isMetaTool = this.ctx.metaToolNames?.has(name) === true;
    slot.isMetaBatchWrapper =
      slot.isMetaTool &&
      (this.ctx.metaBatchWrapperNames?.has(name) === true || spec?.isBatchWrapper === true);
    if (opts?.repairedFromText) {
      slot.repairedFromText = true;
    }
    slot.effectClass = spec?.effectClass ?? "external";
    slot.conflictDomain = spec?.conflictDomain ?? "*";
    void this.evaluateDispatchableSlots();
  }

  closeCalls() {
    const toolCalls: ToolCallItem[] = [];
    const invalidCallErrors: Record<string, string> = {};
    let complete = true;
    for (const slot of this.orderedSlots()) {
      if (!slot.call || slot.retransmission || slot.parseError?.startsWith("protocol_conflict:")) complete = false;
      if (!slot.call) continue;
      this.finishRetransmission(slot);
      toolCalls.push(slot.call);
      if (slot.parseError) invalidCallErrors[slot.call.callKey] = slot.parseError;
    }
    return { toolCalls, invalidCallErrors, complete };
  }

  private finishRetransmission(slot: ScheduledSlotState): void {
    if (!slot.call || !slot.retransmission) return;
    this.poisonSlotForProtocolConflict(
      slot,
      `protocol_conflict: duplicate callKey "${slot.call.callKey}" received incomplete post-close retransmission.`,
    );
    slot.retransmission = undefined;
  }

  onToolCallDelta(sourceIndex: number, providerCallId: string, argsFragment: string): void {
    const slot = this.ensurePlaceholdersUpTo(sourceIndex);
    this.bindProviderCallId(slot, providerCallId);
    if (slot.call) {
      if (!slot.retransmission && argsFragment.length === 0) return;
      if (!slot.retransmission) {
        slot.retransmission = { argsBuffer: argsFragment };
      } else {
        slot.retransmission.argsBuffer += argsFragment;
      }
      return;
    }
    this.ensureSlotIdentity(slot, providerCallId);
    slot.argsBuffer += argsFragment;
  }

  async onToolCallEnd(sourceIndex: number, providerCallId: string, release?: "after_turn"): Promise<void> {
    const slot = this.ensurePlaceholdersUpTo(sourceIndex);
    this.bindProviderCallId(slot, providerCallId);
    const identity = this.ensureSlotIdentity(slot, providerCallId);
    if (slot.call && !slot.retransmission) return;
    const raw = slot.retransmission?.argsBuffer ?? slot.argsBuffer;
    const decoded = decodeToolArgs(raw);
    const argsDigest = decoded.value ? computeArgsDigest(decoded.value) : sha256Hex(raw);
    if (slot.call) {
      slot.retransmission = undefined;
      if (slot.call.argsDigest === argsDigest) return;
      const conflictMsg = `protocol_conflict: duplicate callKey "${identity.callKey}" closed with conflicting arguments digest.`;
      this.poisonSlotForProtocolConflict(slot, conflictMsg);
      if (!this.launchedCallKeys.has(identity.callKey) && !slot.settlement) {
        await this.recordSlotSettlement(
          slot,
          this.buildSettlement(identity, slot.toolName ?? "unknown", {
            status: "error",
            content: [{ type: "text", text: conflictMsg }],
            isError: true,
          }),
        );
      }
      throw new Error(conflictMsg);
    }

    const spec = slot.toolSpec;
    if (slot.toolName === undefined) return;
    const args = decoded.value ?? {};
    slot.call = deepFreezeInPlace<ToolCallItem>({
      type: "tool_call", callKey: identity.callKey, providerCallId: identity.providerCallId,
      sourceIndex, name: slot.toolName, args, argsDigest, effectIdempotencyKey: effectKey(this.ctx.runId, identity),
      ...(release ? { release } : {}),
      ...(!decoded.value ? { invalidArgsJson: raw } : {}),
      ...(spec?.maxOutputBytes !== undefined ? { maxOutputBytes: spec.maxOutputBytes } : {}),
      ...(slot.isMetaBatchWrapper ? { isMetaWrapper: true } : {}),
      ...(slot.repairedFromText ? { repairedFromText: true } : {}),
    });
    slot.argsBuffer = "";
    if (slot.status === "skipped") return;
    slot.parseError = decoded.error ?? (spec
      ? validateToolArgsObject(args, spec.schema).error
      : `Unknown tool "${slot.toolName}".`);
    if (!spec || slot.parseError) {
      slot.resourcesResolved = true;
      slot.targetResources = [];
      slot.status = "ready";
      await this.evaluateDispatchableSlots();
      return;
    }

    slot.effectClass = toolOperation(spec, args).effectClass;
    slot.readyInvocation = {
      callKey: identity.callKey,
      providerCallId: identity.providerCallId,
      toolName: spec.name,
      toolSpec: spec,
      isMetaTool: slot.isMetaTool,
      args,
      argsDigest,
      effectClass: slot.effectClass,
      conflictDomain: slot.conflictDomain,
      targetResources: [],
    };
    slot.status = "ready";
    await this.evaluateDispatchableSlots();
  }

  /** An unreleased proposal can narrow its source barrier, never decide a settlement.
   * A new admission resolves the current target, just as after a claim. */
  private resolveSlotResources(slot: ScheduledSlotState, preview: boolean): void {
    const invocation = slot.readyInvocation!;
    const { toolSpec, args, conflictDomain } = invocation;
    if (preview && !toolSpec.resolveResources) return;
    const controller = new AbortController();
    if (preview) slot.preview = controller;
    else slot.slotAbort = controller;
    const wait = this.effects.watch(this.startControl, AbortSignal.any([this.ctx.abortSignal, controller.signal]),
      toolSpec.name, () => this.effects.blocks(slot, invocation.effectClass, []), toolSpec.timeoutMs);
    const { signal } = wait;
    const work = readWhileActive(signal, () => locateToolTarget(toolSpec, args, conflictDomain)).then(async located => {
      if (slot.status !== "ready" || controller.signal.aborted) return;
      if (located && !signal.aborted) {
        if (preview && located.targetError) return;
        slot.resourcesResolved = true;
        slot.targetResources = located.targetResources;
        if (!preview) slot.readyInvocation = { ...invocation, ...located };
      } else if (!preview && signal.reason instanceof ExecutionStartRefusedError && signal.reason.reason === "tool_timeout") {
        await this.recordSlotSettlement(slot, this.buildSettlement(invocation, toolSpec.name, {
          status: "cancelled", notStartedReason: signal.reason.reason, isError: true,
          content: [{ type: "text", text: signal.reason.message }],
        }));
      } else return;
      await this.evaluateDispatchableSlots();
    }).catch(error => { this.fatalDispatchError ??= { error }; }).finally(wait.release);
    this.externalDispatches.push(work);
  }

  collectUnconfirmedEffects(ordered = this.orderedSlots()): readonly UnconfirmedEffectRecord[] {
    const collected: UnconfirmedEffectRecord[] = [...this.nestedUnconfirmedEffects];
    for (const slot of ordered) {
      if (slot.unconfirmed) for (const record of slot.unconfirmed) collected.push(record);
    }
    return collected;
  }

  async flushKnownResults(): Promise<void> {
    while (this.knownResults.size) await Promise.all(this.knownResults);
  }

  private prepareCall(
    identity: SlotIdentity, toolName: string, rawArgs: Readonly<Record<string, unknown>>,
    nested: boolean, batch: boolean, approval?: RestoredApproval,
  ): ValidatedToolInvocation | ToolSettlementItem {
    approval ??= this.ctx.restoreApproval?.(identity);
    if (approval && (approval.record.toolName !== toolName || approval.record.providerCallId !== identity.providerCallId ||
        approval.record.argsDigest !== computeArgsDigest(rawArgs))) {
      throw new Error("Approval does not match the original tool call: " + identity.callKey);
    }
    const integrity = verifyLiveToolIntegrity({
      toolName, spec: this.ctx.catalogByName.get(toolName), activeStepToolSnapshots: this.ctx.stepToolSnapshots,
      changedBinding: this.ctx.hasChangedBinding?.(toolName),
      expectedVersion: approval?.record.toolVersion ?? this.ctx.toolVersions?.[toolName],
      expectedEffectClass: approval?.record.effectClass, args: rawArgs, isNested: nested, expectMetaWrapper: batch,
      metaToolNames: this.ctx.metaToolNames, metaBatchWrapperNames: this.ctx.metaBatchWrapperNames,
    });
    if (!integrity.ok) {
      return this.buildSettlement(identity, toolName, {
        ...refusedFields(integrity), ...(batch ? { isMetaWrapper: true } : {}),
        ...(integrity.notStartedReason === "tool_removed" && !this.ctx.catalogByName.has(toolName) && nested ? { status: "error" as const } : {}),
      });
    }
    const spec = integrity.spec;
    const validated = validateToolArgsObject(rawArgs, spec.schema);
    if (!validated.ok || !validated.value) {
      return this.buildSettlement(identity, toolName, {
        status: "error", isError: true, notStartedReason: "args_schema_invalid",
        content: [{ type: "text", text: validated.error ?? "Invalid tool arguments." }],
      });
    }
    const args = validated.value;
    const conflictDomain = spec.conflictDomain ?? "*";
    return {
      ...identity, toolName, toolSpec: spec,
      isMetaTool: this.ctx.metaToolNames?.has(toolName) === true,
      effectClass: toolOperation(spec, args).effectClass, conflictDomain, args, argsDigest: computeArgsDigest(args),
      targetResources: [], approval,
    };
  }

  /** Rebuild only causal slots. The same ready queue drives fresh, approved and deferred work. */
  async restoreSlots(records: readonly RestoredSlot[], failure?: {
    readonly message: string;
    readonly failingCallKey?: string;
    readonly batchPlans?: ReadonlyMap<string, NestedBatchPlan>;
    readonly verifiedTerminatedJobCallKeys?: ReadonlySet<string>;
  }, permitted = true): Promise<void> {
    let implicit = !failure?.failingCallKey && !records.some(row => row.parkedApproval || row.job);
    for (const { call, prior, resume, approval, deferred, parkedApproval, job, invalidArgs } of records) {
      const slot = this.ensurePlaceholdersUpTo(call.sourceIndex);
      const { callKey, providerCallId, name } = call;
      slot.identity = { callKey, providerCallId, effectIdempotencyKey: call.effectIdempotencyKey };
      slot.repairedFromText = call.repairedFromText;
      slot.call = call;
      slot.toolName = name;
      slot.toolSpec = this.ctx.catalogByName.get(name);
      slot.isMetaBatchWrapper = call.isMetaWrapper === true;
      slot.isMetaTool = this.ctx.metaToolNames?.has(name) === true;
      slot.effectClass = toolOperation(this.ctx.stepToolSnapshots?.[name] ?? slot.toolSpec, call.args).effectClass;
      slot.conflictDomain = slot.toolSpec?.conflictDomain ?? "*";
      slot.resourcesResolved = true;
      if (resume) {
        slot.status = resume.check ? "checking" : "ready";
        slot.resume = resume;
        slot.resourcesResolved = !resume.editing;
        slot.targetResources = resume.targetResources;
        slot.effectClass = resume.effectClass;
        continue;
      }
      const next = decideCall({ call, prior, effectClass: slot.effectClass, complete: false, predecessor: false });
      if (next.action === "settled") {
        slot.status = "settled";
        slot.settlement = next.result;
        this.effects.observe(next.result);
        continue;
      }
      if (failure && !job) {
        // Only a call which could not be admitted fails. A deferred sibling
        // is cancelled and must never enter resource resolution or execution.
        const failed = parkedApproval ? !failure.failingCallKey || parkedApproval.callKey === failure.failingCallKey
          : failure.failingCallKey === callKey || (!!implicit && !deferred);
        if (failed) implicit = false;
        slot.parkedApprovalRecord = parkedApproval;
        await this.rejectBeforeDispatch(slot, failed ? failure.message : undefined,
          parkedApproval?.nestedBatchContinuation, failure.batchPlans?.get(callKey));
        continue;
      }
      if (job || parkedApproval) {
        if (job && failure?.verifiedTerminatedJobCallKeys?.has(job.callKey)) slot.acceptedJobVerifiedSafe = true;
        slot.status = job ? "parked_external_job" : "parked_approval";
        slot.parkedExternalJobRecord = job;
        slot.parkedApprovalRecord = parkedApproval;
        slot.targetResources = slot.isMetaBatchWrapper ? ["domain:*:*"] :
          job?.targetResources ?? parkedApproval!.targetResources;
        continue;
      }
      // Stopped turns still own prior dispatches and receipts. No new
      // invocation can consult a later catalog or resolve a fresh target.
      if (!permitted || this.terminatingAfterCall || this.effects.dispatchFailure) {
        slot.status = "skipped";
        continue;
      }
      slot.status = "ready";
      if (invalidArgs !== undefined || call.invalidArgsJson !== undefined) {
        slot.parseError = invalidArgs ?? "Invalid tool arguments.";
        slot.targetResources = [];
        continue;
      }
      const prepared = this.prepareCall(slot.identity, name, approval?.record.args ?? call.args,
        false, slot.isMetaBatchWrapper, approval);
      if ("kind" in prepared) {
        await this.recordSlotSettlement(slot, prepared);
        continue;
      }
      const recorded = prepared.approval?.record.targetResources ?? deferred?.targetResources;
      if (recorded?.length) {
        slot.targetResources = recorded;
        slot.readyInvocation = { ...prepared, targetResources: recorded };
        slot.resourcesResolved = !prepared.approval?.decision?.editedArgs;
      } else {
        slot.readyInvocation = prepared;
        slot.resourcesResolved = false;
      }
    }
  }

  private acceptOutcome(slot: ScheduledSlotState, { prior, job, parkedApproval }: RestoredOutcome) {
    if (!parkedApproval) slot.resume = undefined;
    if (prior) {
      slot.settlement = prior;
      slot.status = "settled";
      this.effects.observe(prior);
    } else if (job) {
      slot.parkedExternalJobRecord = job;
      slot.status = "parked_external_job";
    } else if (parkedApproval) {
      slot.parkedApprovalRecord = parkedApproval;
      slot.status = "parked_approval";
    } else throw new Error("Recovered tool has no settlement or wait: " + slot.call!.callKey);
  }

  /** Read receipts without occupying an execution permit or waiting for a sibling's target.
   * A query can settle its slot or return it to normal admission, never start the tool. */
  private checkOutstandingCalls() {
    const queue = this.orderedSlots().filter(slot => slot.status === "checking");
    const worker = async () => {
      for (let slot = queue.shift(); slot; slot = queue.shift()) {
        try {
          const known = await slot.resume!.check!.inspect();
          if (known) this.acceptOutcome(slot, known);
          else slot.status = "ready";
          if (this.streamFinishedCleanly) await this.evaluateDispatchableSlots();
        } catch (error) {
          this.fatalDispatchError ??= { error };
          this.abortUnstartedSiblingSlots(slot.sourceIndex, error instanceof Error ? error : new Error(String(error)));
        }
      }
    };
    const width = Math.min(this.ctx.slotLimiter.maxSlots, queue.length);
    for (let i = 0; i < width; i++) this.externalDispatches.push(worker());
  }

  async finalizeStep(
    cleanCompletion: boolean,
    skipReason?: string,
  ): Promise<StepScheduleOutcome> {
    for (const slot of this.slots.values()) {
      if (slot.preview) {
        slot.preview.abort();
        slot.preview = undefined;
        slot.resourcesResolved = false;
        slot.targetResources = ["domain:*:*"];
      }
      if (slot.status === "placeholder" && slot.identity) cleanCompletion = false;
      this.finishRetransmission(slot);
    }
    this.streamFinishedCleanly = cleanCompletion;
    this.checkOutstandingCalls();
    const stopBeforeStart = (): StartBlock | undefined => {
      const fence = dispatchStop(this.ctx, this.ctx.abortSignal);
      if (fence || cleanCompletion) return fence;
      if (skipReason === "dispatch_failed" || skipReason === "budget_exceeded" || skipReason === "context_overflow")
        return startBlock(skipReason);
      return {
        blocked: true, status: "cancelled", notStartedReason: skipReason ?? "truncated_before_turn_end",
        text: "Tool call was not executed because the model turn did not complete cleanly (truncation, content filter, or interruption shield).",
      };
    };
    if (cleanCompletion) {
      await this.waitWhileCancelPending();
    }
    if (
      cleanCompletion &&
      !this.fatalDispatchError &&
      !this.ctx.abortSignal.aborted &&
      !this.ctx.isDispatchFenced?.()
    ) {
      for (const slot of this.orderedSlots()) {
        if (slot.status === "placeholder" && !slot.identity) {
          slot.status = "skipped";
        }
      }
      await this.evaluateDispatchableSlots();
    } else {
      const blocked = stopBeforeStart();
      const stop = blocked && refusal(blocked);
      for (const slot of this.orderedSlots()) {
        if (slot.status === "placeholder" || slot.status === "ready") slot.status = "skipped";
        // A scheduled read can still be waiting on a target, permission or
        // capacity. Only a real entry or a prior dispatch owns a result.
        if (!slot.executionStarted && !slot.resume) slot.slotAbort?.abort(stop);
      }
    }

    // A revoked source barrier can be holding up a valid sibling even if no tool has returned.
    const recheck = () => {
      if (!cleanCompletion || this.fatalDispatchError) return;
      const check = this.withdrawInvalidTickets()
        .then(() => this.evaluateDispatchableSlots())
        .then(() => undefined, error => { this.fatalDispatchError ??= { error }; });
      this.externalDispatches.push(check);
    };
    const unsubscribe = this.effects.onChange(this.startControl, recheck);
    const stopApprovals = this.ctx.observeApprovals?.(approval => {
      const slot = this.slots.get(approval.record.sourceIndex);
      if (!slot) return;
      slot.incomingApproval = approval;
      recheck();
    });
    try {
      while (true) {
        if (this.externalDispatches.length > 0) {
          const batch = this.externalDispatches.splice(0);
          await Promise.allSettled(batch);
        }
        if (!this.fatalDispatchError && (!cleanCompletion || this.terminatingAfterCall || this.durabilityBlock ||
            this.ctx.abortSignal.aborted || this.ctx.isDispatchFenced?.())) {
          // A prior intent still needs its receipt even when no new attempt is allowed.
          for (const slot of this.slots.values()) {
            if (!slot.resume || (slot.status !== "ready" && slot.status !== "skipped")) continue;
            slot.status = "running";
            const blocked = stopBeforeStart();
            (slot.slotAbort ??= new AbortController()).abort(blocked && refusal(blocked));
            await this.dispatchSlot(slot);
          }
        }
        if (cleanCompletion && !this.fatalDispatchError) await this.withdrawInvalidTickets();
        if (
          cleanCompletion &&
          !this.fatalDispatchError &&
          !this.terminatingAfterCall &&
          !this.durabilityBlock &&
          !this.ctx.abortSignal.aborted &&
          !this.ctx.isDispatchFenced?.()
        ) {
          if (this.ctx.isCancelPending?.()) {
            await this.waitWhileCancelPending();
            continue;
          }
          const launched = await this.evaluateDispatchableSlots();
          if (launched > 0 || this.externalDispatches.length > 0) {
            continue;
          }
        }
        if (this.externalDispatches.length === 0) break;
      }
    } finally {
      stopApprovals?.();
      unsubscribe();
    }
    while (this.activeNestedInvocations.length > 0) {
      const pendingNested = this.activeNestedInvocations.splice(0);
      await Promise.allSettled(pendingNested);
    }

    if (this.fatalDispatchError && [...this.slots.values()].some(slot => slot.status === "checking"))
      throw this.fatalDispatchError.error;
    const ordered = this.orderedSlots();
    // A real lookup failure stops its suffix. Earlier admitted calls still own their results.
    const failed = this.effects.dispatchFailure ?? ordered.find(slot => slot.fatalError)?.fatalError;
    if (failed) this.fatalDispatchError ??= { error: failed };
    const reconcileUntil = Date.now() + JOB_QUERY_LIMIT_MS;
    const parkedApprovals: DurableParkedApprovalRecord[] = [];
    const parkedExternalJobs: DurableParkedExternalJobRecord[] = [];
    const deferredCalls: DurableParkedDependentCallRecord[] = [];
    const closing = () => !cleanCompletion || !!this.fatalDispatchError || this.terminatingAfterCall ||
      !!this.durabilityBlock || this.ctx.abortSignal.aborted || !!this.ctx.isDispatchFenced?.();
    // A later job may be the terminating call. In that case even earlier
    // waits must close, while final pairing still follows declaration order.
    const closeJobs = async () => {
      for (const slot of ordered) {
        const job = slot.parkedExternalJobRecord;
        if (slot.status !== "parked_external_job" || !job || !slot.identity || !slot.call) continue;
        const interrupted = closing() || slot.fatalError !== undefined || (job.foregroundChildId === undefined &&
          shouldStopJob(job, Date.now(), !!this.ctx.isToolRevoked?.(job.toolName)));
        if (!interrupted) continue;
        const cont = job.nestedBatchContinuation;
        const identity = cont ? (this.ctx.restoredChild ?? nestedCall)(slot.identity, cont.priorResults.length) : slot.identity;
        let result = job.foregroundChildId !== undefined
          ? this.buildSettlement(identity, job.toolName, interruptedForeground(job.foregroundChildId))
          : await this.settleAccepted(job, identity, slot.acceptedJobVerifiedSafe, record => {
            this.effects.unconfirmed(slot, record);
            (slot.unconfirmed ??= []).push(record);
          }, reconcileUntil);
        if (!result) throw new Error("Interrupted job did not settle.");
        if (cont) {
          await this.ctx.onNestedToolSettled?.(result);
          const results = [...cont.priorResults, toNestedBatchItemResult(job.toolName, result),
            ...cont.remainingCalls.map(entry => ({
              name: entry.name, status: "cancelled" as const,
              output: "Cancelled before dispatch.", notStartedReason: "cancelled_before_dispatch",
            }))];
          result = { ...buildNestedBatchWrapperSettlement({
            seq: this.ctx.nextSeq(), ...slot.identity, batchToolName: cont.batchToolName, results,
            wrapperTerminateAfterCall: cont.wrapperTerminateAfterCall,
            leafTriggeredTerminate: result.triggeredTerminateAfterCall, leafTerminateFailed: result.terminateCallFailed,
          }).settlement, executionStarted: true };
          this.effects.observe(result);
        }
        await this.recordSlotSettlement(slot, result);
      }
    };
    const wasClosing = closing();
    await closeJobs();
    if (!wasClosing && closing()) await closeJobs();
    if (!closing()) await this.withdrawInvalidTickets();
    const hasAnyParkedSlot = !closing() &&
      ordered.some(s => s.status === "parked_approval" || s.status === "parked_external_job");

    for (const slot of ordered) {
      if (slot.status === "settled") continue;
      if (slot.status === "parked_approval" && slot.parkedApprovalRecord && !closing() && !slot.fatalError) {
        parkedApprovals.push(slot.parkedApprovalRecord);
        continue;
      }
      if (slot.status === "parked_external_job" && slot.parkedExternalJobRecord) {
        parkedExternalJobs.push(slot.parkedExternalJobRecord);
        continue;
      }
      if (!slot.call || !slot.identity) continue;
      const identity = slot.identity;
      const toolName = slot.toolName ?? "unknown";

      if (
        hasAnyParkedSlot &&
        slot.status === "ready" &&
        (slot.readyInvocation || slot.resume) &&
        !this.terminatingAfterCall &&
        !this.durabilityBlock &&
        !this.ctx.abortSignal.aborted &&
        !this.ctx.isDispatchFenced?.() &&
        cleanCompletion
      ) {
        const pending = slot.readyInvocation ?? slot.call;
        deferredCalls.push({
          sourceIndex: slot.sourceIndex,
          callKey: pending.callKey,
          providerCallId: pending.providerCallId,
          toolName,
          args: pending.args,
          argsDigest: pending.argsDigest,
          effectClass: slot.effectClass,
          conflictDomain: slot.conflictDomain,
          // A failed lookup supplies no binding to carry across a park.
          targetResources: slot.readyInvocation?.targetError ? [] : slot.targetResources,
          ...(slot.isMetaBatchWrapper ? { isMetaWrapper: true } : {}),
        });
        continue;
      }

      if (slot.parseError?.startsWith("protocol_conflict:")) {
        await this.recordSlotSettlement(slot, this.buildSettlement(identity, toolName,
          refusedFields({ status: "error", notStartedReason: "protocol_conflict", text: slot.parseError })));
      } else if (slot.fatalError !== undefined) {
        await this.rejectBeforeDispatch(slot, slot.fatalError.message, slot.parkedApprovalRecord?.nestedBatchContinuation);
      } else {
        const stop = withdrawnStart(this.startControl, toolName) ?? stopBeforeStart();
        if (stop) {
          await this.recordSlotSettlement(slot, this.buildSettlement(identity, toolName, refusedFields(stop)));
        } else if (this.fatalDispatchError) {
          await this.rejectBeforeDispatch(slot, undefined, slot.parkedApprovalRecord?.nestedBatchContinuation);
        }
      }
    }

    const toolCalls: ToolCallItem[] = [];
    const settlements: ToolSettlementItem[] = [];
    for (const slot of ordered) {
      if (!slot.call) continue;
      toolCalls.push(slot.call);
      if (slot.settlement) {
        settlements.push(slot.settlement);
      }
    }

    return {
      toolCalls,
      settlements,
      unconfirmedEffects: this.collectUnconfirmedEffects(ordered),
      terminateAfterCallTriggered: this.terminatingAfterCall,
      terminateCallFailed: this.effects.terminateFailed,
      ...(this.effects.hardBudgetExceeded ? { hardBudgetExceeded: true } : {}),
      ...(this.durabilityBlock ? { durabilityRequired: this.durabilityBlock } : {}),
      ...(parkedApprovals.length > 0 ? { parkedApprovals, parkedApprovalTicket: parkedApprovals[0]!.ticket } : {}),
      ...(parkedExternalJobs.length > 0 ? { parkedExternalJobs } : {}),
      ...(deferredCalls.length > 0 ? { deferredCalls } : {}),
      ...(this.fatalDispatchError ? { fatalDispatchError: this.fatalDispatchError.error } : {}),
    };
  }

  private observeOutcome(result: ToolSettlementItem, sourceIndex: number) {
    this.effects.observe(result);
    if (result.nested && result.triggeredTerminateAfterCall) {
      const previous = this.nestedTriggeredTerminateSlots.get(sourceIndex);
      this.nestedTriggeredTerminateSlots.set(sourceIndex, {
        failed: !!(previous?.failed || result.terminateCallFailed),
      });
    }
  }

  private async settleAccepted(
    job: DurableParkedExternalJobRecord, identity: SlotIdentity, stopped: boolean | undefined,
    unconfirmed: (record: UnconfirmedEffectRecord) => void, until?: number,
  ): Promise<ToolSettlementItem | undefined> {
    const { callKey, jobId, toolName } = job;
    const tool = this.ctx.reconcileTool ? this.ctx.reconcileTool(toolName, callKey) : this.ctx.catalogByName.get(toolName);
    // A live job may only consume an already delivered receipt. Never turn
    // lack of a notification into an early stop or an extra external query.
    const decision = await this.ctx.inspectJob?.(callKey, jobId, undefined, until !== undefined && !!tool?.reconcile);
    const active = this.writerLiveness.controlFor(callKey, jobId);
    const issued = decision?.kind === "stop" ? decision.dispatch : undefined;
    let receipt = decision?.kind === "receipt" ? decision : undefined;
    if (!receipt && until === undefined) return;
    let proof: ReconcileResult | undefined;
    if (issued) {
      const read = await queryEffect(tool, issued, this.writerLiveness, {
        frozen: this.ctx.stepToolSnapshots?.[toolName], until, inspect: this.ctx.inspectJob,
      });
      proof = read.result;
      receipt = read.receipt;
    }
    const verified = proof?.writerStopped === true || receipt?.writerStopped === true;
    const dispatch = issued ?? (active && { ...active, writerEpoch: job.ownerEpoch });
    if (verified) this.writerLiveness.confirmJobStopped(callKey, jobId, dispatch?.dispatchPermit, dispatch?.dispatchVersion);
    let result: ToolSettlementItem;
    if (receipt || proof?.state === "committed") {
      result = this.buildSettlement(identity, toolName, completedFields(committedOutcome(toolName, receipt?.outcome ?? proof?.outcome)));
    } else {
      const reattached = proof?.state === "running" && proof.controlHandle && issued
        ? { dispatchPermit: issued.dispatchPermit, dispatchVersion: issued.dispatchVersion,
            outcome: { ...job, kind: "accepted" as const, controlHandle: proof.controlHandle } } : undefined;
      const control = active ?? reattached;
      const safe = verified || stopped || control &&
        await this.writerLiveness.retainOrReleaseAcceptedJobLock({ callKey, ...control, tryCancel: true });
      const missing = unconfirmedJob(job, jobId);
      result = applyCallTerminateBinding(this.buildSettlement(identity, toolName, missing.fields), !!job.terminateAfterCall);
      if (this.ctx.inspectJob) {
        const { settlement, stopped } = await finishInterruptedJob(this.writerLiveness, dispatch, this.ctx.inspectJob, result, {
          callKey, jobId, writerLiveness: safe ? "terminated_verified" : "alive",
          finalCommitEpochFenced: job.finalCommitEpochFenced || proof?.finalCommitEpochFenced,
        }, {
          signal: this.ctx.abortSignal, deadline: job.deadlineMs, port: this.ctx.spillPort,
          limit: (this.ctx.stepToolSnapshots?.[toolName] ?? tool)?.maxOutputBytes,
          attach: settledSnapshot => this.ctx.onWriterStateUpdated?.({ callKey, settledSnapshot }),
        });
        if (stopped) this.writerLiveness.confirmJobStopped(callKey, jobId, dispatch?.dispatchPermit, dispatch?.dispatchVersion);
        if (settlement.status === "uncertain") unconfirmed(missing.effect);
        this.observeOutcome(settlement, job.sourceIndex);
        return settlement;
      }
      unconfirmed(missing.effect);
      stopped = !!safe;
    }
    result = applyCallTerminateBinding(result, !!job.terminateAfterCall);
    this.observeOutcome(result, job.sourceIndex);
    return this.finishOutput(result, this.ctx.abortSignal, {
      deadline: job.deadlineMs,
      persist: settledSnapshot => this.writerLiveness.publish(dispatch, {
        callKey, jobId, settledSnapshot, effectOutcome: effectOutcomeOf(settledSnapshot),
        writerLiveness: verified || stopped ? "terminated_verified" : "alive",
        finalCommitEpochFenced: job.finalCommitEpochFenced || proof?.finalCommitEpochFenced,
      }, receipt?.commit ?? this.ctx.onWriterStateUpdated),
      attach: settledSnapshot => this.ctx.onWriterStateUpdated?.({ callKey, settledSnapshot }),
    });
  }

  private async rejectBeforeDispatch(
    slot: ScheduledSlotState, failure?: string,
    continuation?: DurableParkedApprovalRecord["nestedBatchContinuation"], plan?: NestedBatchPlan,
  ) {
    const failed = failure !== undefined;
    const output = failure ?? startBlock("cancelled_before_dispatch").text;
    const status = failed ? "error" as const : "cancelled" as const;
    const notStartedReason = failed ? "dispatch_failed" : "cancelled_before_dispatch";
    const invocation = slot.call!;
    const remaining = continuation?.remainingCalls ?? plan ??
      (slot.isMetaBatchWrapper ? slot.toolSpec?.describeBatch?.(invocation.args) : undefined);
    let content: ToolSettlementItem["content"] = [{ type: "text", text: output }];
    let uncertain = false;
    if (remaining) {
      const results: NestedBatchItemResult[] = [...(continuation?.priorResults ?? [])];
      const pending = continuation ? [slot.parkedApprovalRecord?.toolName ?? slot.toolName!, ...remaining.map(r => r.name)]
        : remaining.map(r => r?.name ?? "unknown");
      for (const [index, name] of pending.entries()) results.push(index === 0
        ? { name, status, output, notStartedReason }
        : { name, status: "cancelled", output: "Cancelled before dispatch.", notStartedReason: "cancelled_before_dispatch" });
      const wrapper = buildNestedBatchWrapperSettlement({
        seq: 0, ...slot.identity!, batchToolName: invocation.name, results, forceFailedStatus: true,
      }).settlement;
      content = wrapper.content;
      uncertain = wrapper.status === "uncertain";
    }
    await this.recordSlotSettlement(slot, this.buildSettlement(slot.identity!, invocation.name, {
      status: uncertain ? "uncertain" : status, isError: true, content,
      ...(!uncertain && { notStartedReason }), ...(failed && { fatalDispatchFailure: true }),
    }));
  }

  private async withdrawInvalidTickets() {
    for (const slot of this.slots.values()) {
      const app = slot.parkedApprovalRecord;
      if (slot.status !== "parked_approval" || !app) continue;
      const cont = app.nestedBatchContinuation;
      const stop = withdrawnStart(this.startControl, app.toolName, () => this.effects.blocks({
        sourceIndex: app.sourceIndex,
        nested: cont && { parentCallKey: cont.batchCallKey, index: cont.priorResults.length },
      }, app.effectClass, app.targetResources));
      if (stop) await this.withdrawApproval(slot, app, stop);
    }
  }

  private async withdrawApproval(slot: ScheduledSlotState, app: DurableParkedApprovalRecord, stop: StartBlock) {
    const cont = app.nestedBatchContinuation;
    slot.status = "running";
    slot.parkedApprovalRecord = undefined;
    if (!cont) {
      await this.recordSlotSettlement(slot, this.buildSettlement(app, app.toolName, refusedFields(stop)));
      return;
    }

    // This wrapper already ran. Pair its suspended leaf and continue the ordered suffix
    // under the same gates, including any independent reads that are still allowed.
    const parent = slot.identity!;
    const child = this.ctx.restoredChild ?? nestedCall;
    const results = [...cont.priorResults];
    const first = this.buildSettlement(child(parent, results.length), app.toolName, refusedFields(stop));
    await this.ctx.onNestedToolSettled?.(first);
    results.push(toNestedBatchItemResult(app.toolName, first));
    let terminated = false;
    for (const [index, entry] of cont.remainingCalls.entries()) {
      const next = await this.resumeNested(child(parent, results.length), slot.sourceIndex, results.length,
        entry.name, entry.args, this.ctx.abortSignal, undefined, true, index === cont.remainingCalls.length - 1);
      if (next.kind === "settled") {
        terminated ||= !!next.settlement.triggeredTerminateAfterCall;
        results.push(toNestedBatchItemResult(entry.name, next.settlement));
        continue;
      }
      const nestedBatchContinuation = { ...cont, priorResults: results, remainingCalls: cont.remainingCalls.slice(index + 1) };
      slot.status = next.kind;
      if (next.kind === "parked_approval") slot.parkedApprovalRecord = { ...next.record, nestedBatchContinuation };
      else slot.parkedExternalJobRecord = { ...next.record, nestedBatchContinuation };
      return;
    }
    const { settlement } = buildNestedBatchWrapperSettlement({
      seq: this.ctx.nextSeq(), ...parent, batchToolName: cont.batchToolName, results,
      wrapperTerminateAfterCall: cont.wrapperTerminateAfterCall, leafTriggeredTerminate: terminated,
      leafTerminateFailed: terminated && this.effects.terminateFailed,
    });
    this.effects.observe(settlement);
    await this.recordSlotSettlement(slot, { ...settlement, executionStarted: true });
  }

  private ensurePlaceholdersUpTo(sourceIndex: number): ScheduledSlotState {
    if (!Number.isSafeInteger(sourceIndex) || sourceIndex < 0) throw new RangeError("Invalid tool call index.");
    if (sourceIndex >= 4096) throw new ModelStreamLimitError("Tool call index outside the 4096 slots of one step.");
    for (let i = this.slots.size; i <= sourceIndex; i++) {
      this.slots.set(i, {
        sourceIndex: i,
        isMetaTool: false,
        isMetaBatchWrapper: false,
        argsBuffer: "",
        effectClass: "external",
        conflictDomain: "*",
        resourcesResolved: false,
        targetResources: ["domain:*:*"],
        status: "placeholder",
        executionStarted: false,
        nextNestedItemIndex: 0,
      });
    }
    return this.slots.get(sourceIndex)!;
  }

  private ensureSlotIdentity(slot: ScheduledSlotState, providerCallId: string, repaired?: boolean): SlotIdentity {
    return slot.identity ??= modelCall(this.ctx.attemptId, providerCallId, slot.sourceIndex, repaired);
  }

  private orderedSlots(): ScheduledSlotState[] {
    return [...this.slots.values()].sort((a, b) => a.sourceIndex - b.sourceIndex);
  }

  private poisonSlotForProtocolConflict(slot: ScheduledSlotState, message: string): void {
    slot.readyInvocation = undefined;
    slot.parseError = message;
    slot.resourcesResolved = true;
    slot.targetResources = [];
    if (slot.status === "placeholder" || slot.status === "ready") {
      slot.status = "skipped";
    }
    slot.slotAbort?.abort(new Error(message));
  }

  private bindProviderCallId(slot: ScheduledSlotState, providerCallId: string): void {
    if (!providerCallId) return;
    const existingIndex = this.providerCallIdToSourceIndex.get(providerCallId);
    if (existingIndex !== undefined && existingIndex !== slot.sourceIndex) {
      const msg = `protocol_conflict: duplicate providerCallId "${providerCallId}" assigned to sourceIndex ${slot.sourceIndex} (already bound to ${existingIndex}).`;
      const origSlot = this.slots.get(existingIndex);
      if (origSlot) {
        this.poisonSlotForProtocolConflict(origSlot, msg);
      }
      this.poisonSlotForProtocolConflict(slot, msg);
      throw new Error(msg);
    }
    if (slot.identity && slot.identity.providerCallId !== providerCallId) {
      const msg = `protocol_conflict: sourceIndex ${slot.sourceIndex} already bound to providerCallId "${slot.identity.providerCallId}", cannot rebind to "${providerCallId}".`;
      this.poisonSlotForProtocolConflict(slot, msg);
      throw new Error(msg);
    }
    this.providerCallIdToSourceIndex.set(providerCallId, slot.sourceIndex);
  }

  private triggerDurabilityBlock(
    triggerSourceIndex: number,
    reason: DurabilityRequiredReason,
    callKey: string,
  ): void {
    this.effects.durabilityBlock ??= { reason, callKey };
    this.abortUnstartedSiblingSlots(
      triggerSourceIndex,
      new DOMException(`Aborted due to sibling durability_required (${reason})`, "AbortError"),
    );
  }

  private abortUnstartedSiblingSlots(triggerSourceIndex: number, reason: Error, laterOnly = false): void {
    for (const other of this.slots.values()) {
      if (other.sourceIndex === triggerSourceIndex) continue;
      if (laterOnly && (other.sourceIndex < triggerSourceIndex || other.pendingStart !== undefined)) continue;
      // An append failure on a later call cannot revoke an earlier intent already in the commit queue.
      if (this.fatalDispatchError && !this.durabilityBlock && other.sourceIndex < triggerSourceIndex && (other.executionStarted || other.pendingStart !== undefined)) continue;
      if (other.status === "placeholder" || other.status === "ready") {
        other.status = "skipped";
      }
      if (!other.executionStarted) {
        other.slotAbort?.abort(reason);
      }
    }
  }

  private armPendingCancelWakeup(): void {
    if (this.pendingCancelWakeupArmed || !this.ctx.waitForPendingCancel) return;
    this.pendingCancelWakeupArmed = true;
    let settledWithRejection = false;
    const p = Promise.resolve()
      .then(() => readWhileActive(this.ctx.abortSignal, this.ctx.waitForPendingCancel!))
      .catch(() => {
        settledWithRejection = true;
      })
      .then(async () => {
        if (settledWithRejection && this.ctx.isCancelPending?.()) {
          await Promise.resolve();
        }
        this.pendingCancelWakeupArmed = false;
        if (
          !this.fatalDispatchError &&
          !this.terminatingAfterCall &&
          !this.durabilityBlock &&
          !this.ctx.abortSignal.aborted &&
          !this.ctx.isDispatchFenced?.() &&
          (!settledWithRejection || !this.ctx.isCancelPending?.())
        ) {
          await this.evaluateDispatchableSlots();
        }
      })
      .catch(() => {
        this.pendingCancelWakeupArmed = false;
      });
    this.externalDispatches.push(p);
  }

  private async evaluateDispatchableSlots(): Promise<number> {
    for (const slot of this.slots.values()) slot.recheckOrder?.();
    if (
      this.fatalDispatchError ||
      this.terminatingAfterCall ||
      this.durabilityBlock ||
      this.ctx.abortSignal.aborted ||
      this.ctx.isDispatchFenced?.()
    ) {
      return 0;
    }
    if (this.ctx.isCancelPending?.()) {
      this.armPendingCancelWakeup();
      return 0;
    }
    let launched = 0;
    const ordered = this.orderedSlots();
    // A recovered terminating call may have closed the step before the interruption.
    if (ordered.some(slot => slot.status === "checking" && slot.resume?.check?.terminating)) return 0;
    let priorEffectPending = false;
    for (const slot of ordered) {
      const approval = slot.incomingApproval;
      if (approval && slot.status === "parked_approval" && !slot.slotAbort &&
          slot.parkedApprovalRecord?.ticket.requestId === approval.record.ticket.requestId) {
        // This call has only parked. Its original arguments, inspection and ticket still guard the first start.
        if (slot.readyInvocation) slot.readyInvocation = { ...slot.readyInvocation, approval };
        if (slot.resume) slot.resume = { ...slot.resume, editing: !!approval.decision?.editedArgs };
        if (approval.decision?.editedArgs) slot.resourcesResolved = false;
        slot.incomingApproval = undefined;
        slot.parkedApprovalRecord = undefined;
        this.launchedCallKeys.delete(slot.identity!.callKey);
        slot.status = "ready";
      }
      if (slot.status === "checking" && slot.effectClass !== "pure_read") priorEffectPending = true;
      if (slot.status !== "ready" || priorEffectPending && slot.effectClass !== "pure_read") continue;
      const withdrawn = slot.identity && slot.toolName && !slot.parseError
        ? withdrawnStart(this.startControl, slot.toolName,
            () => this.effects.blocks(slot, slot.effectClass, slot.resourcesResolved ? slot.targetResources : []))
        : undefined;
      // A continuation can contain independent leaves and prior effects.
      // Its individual starts use the same live gate; it cannot be denied as a unit.
      if (withdrawn && !slot.resume && slot.identity && slot.toolName) {
        slot.slotAbort?.abort();
        await this.recordSlotSettlement(slot, this.buildSettlement(slot.identity, slot.toolName, refusedFields(withdrawn)));
        launched++;
        continue;
      }
      const invocation = slot.readyInvocation;
      const editing = slot.resume?.editing || !!invocation?.approval?.decision?.editedArgs;
      const decision = decideCall({
        call: slot.call!, effectClass: slot.effectClass, complete: this.streamFinishedCleanly,
        needsTarget: !slot.resourcesResolved && !editing,
        predecessor: slot.resourcesResolved && !withdrawn && !editing && !slot.resume?.follow && !!this.blockingPredecessor(slot),
      });
      if (decision.action === "preview" || decision.action === "locate") {
        if (invocation && !slot.slotAbort && !slot.preview)
          this.resolveSlotResources(slot, decision.action === "preview");
        continue;
      }

      if (!slot.resume && (slot.parseError || !slot.readyInvocation)) {
        if (!this.streamFinishedCleanly || !slot.identity) continue;
        await this.recordSlotSettlement(
          slot,
          this.buildSettlement(slot.identity, slot.toolName ?? "unknown", {
            status: "error",
            content: [{ type: "text", text: slot.parseError ?? "Invalid tool invocation." }],
            isError: true,
            notStartedReason: slot.parseError?.startsWith("protocol_conflict:") ? "protocol_conflict" : "invalid_arguments",
          }),
        );
        launched += 1;
        continue;
      }

      if (decision.action !== "admit" || this.launchedCallKeys.has(decision.callKey)) continue;
      this.launchedCallKeys.add(decision.callKey);
      slot.status = "running";
      launched += 1;
      this.externalDispatches.push(this.dispatchSlot(slot, invocation));
    }

    return launched;
  }

  private blockingPredecessor(target: ScheduledSlotState): ScheduledSlotState | undefined {
    for (const prev of this.slots.values()) {
      if (prev.sourceIndex >= target.sourceIndex) break;
      if (prev.status === "settled" || prev.status === "skipped") continue;
      // Two trusted foreground calls grant scopes, not writes to those
      // entire scopes. Each actual child tool competes for its own targets.
      const unresolved = !prev.resourcesResolved || prev.readyInvocation?.targetError || target.readyInvocation?.targetError;
      if (!unresolved && prev.toolSpec?.executionMode === "foreground" && target.toolSpec?.executionMode === "foreground") continue;
      if (prev.effectClass === "pure_read" && target.effectClass === "pure_read") {
        continue;
      }
      if (unresolved) {
        if (
          prev.conflictDomain !== "*" &&
          target.conflictDomain !== "*" &&
          prev.conflictDomain !== target.conflictDomain
        ) {
          continue;
        }
        return prev;
      }
      if (resourceKeySetsOverlap(prev.targetResources, target.targetResources)) {
        return prev;
      }
    }
  }

  /** An edit can add a predecessor after the original authorization. Never wait on it
   * inside a data lease. A durable wait ahead must also release this call's stack. */
  private waitForOrder(slot: ScheduledSlotState, signal: AbortSignal): Promise<boolean> {
    return new Promise(resolve => {
      const check = () => {
        let prior = this.blockingPredecessor(slot);
        while (prior && !signal.aborted) {
          if (prior.parkedApprovalRecord || prior.parkedExternalJobRecord) break;
          if (prior.status !== "ready" && !prior.recheckOrder) return;
          const earlier = this.blockingPredecessor(prior);
          if (!earlier) return;
          prior = earlier;
        }
        slot.recheckOrder = undefined;
        signal.removeEventListener("abort", check);
        resolve(!prior);
      };
      slot.recheckOrder = check;
      signal.addEventListener("abort", check, { once: true });
      check();
    });
  }

  private async waitWhileCancelPending(abortSignal = this.ctx.abortSignal): Promise<void> {
    let rejectedPendingWaits = 0;
    while (
      this.ctx.isCancelPending?.() &&
      !this.terminatingAfterCall &&
      !this.durabilityBlock &&
      !abortSignal.aborted &&
      !this.ctx.isDispatchFenced?.()
    ) {
      let waitRejected = false;
      try {
        await readWhileActive(abortSignal, this.ctx.waitForPendingCancel!);
      } catch {
        waitRejected = true;
      }
      if (waitRejected && this.ctx.isCancelPending?.()) {
        rejectedPendingWaits += 1;
        if (rejectedPendingWaits > 8) break;
        await Promise.resolve();
      } else {
        rejectedPendingWaits = 0;
      }
    }
  }

  private async dispatchSlot(
    slot: ScheduledSlotState,
    invocation?: ValidatedToolInvocation,
  ): Promise<void> {
    const slotAbort = slot.slotAbort ??= new AbortController();
    const unfollow = this.effects.follow(slot.identity!.callKey, slotAbort);
    const forwardParentAbort = (): void => slotAbort.abort(this.ctx.abortSignal.reason);
    this.ctx.abortSignal.addEventListener("abort", forwardParentAbort, { once: true });
    if (this.ctx.abortSignal.aborted) {
      slotAbort.abort(this.ctx.abortSignal.reason);
    }

    try {
      if (slot.resume) {
        this.acceptOutcome(slot, await slot.resume.run(slotAbort.signal));
        await this.evaluateDispatchableSlots();
        return;
      }
      if (!invocation) throw new Error("Missing scheduled tool invocation.");
      const isMetaBatchWrapper = slot.isMetaBatchWrapper;
      await this.executeValidatedInvocation(invocation, {
        isNested: false,
        sourceIndex: slot.sourceIndex,
        abortSignal: slotAbort.signal,
        execSlots: isMetaBatchWrapper ? undefined : this.ctx.slotLimiter,
        parentDelegation: this.bindNestedCalls(slot),
        acquireResourceLock: !isMetaBatchWrapper,
        isMetaBatchWrapper,
        onApprovalParked: async (_ticket, record) => {
          slot.status = "parked_approval";
          if (record) {
            slot.parkedApprovalRecord = record;
          }
        },
        onExternalJobParked: async (record, verifiedSafe) => {
          slot.status = "parked_external_job";
          slot.parkedExternalJobRecord = record;
          slot.acceptedJobVerifiedSafe = verifiedSafe === true;
        },
        onInlineSettlement: snapshot => {
          slot.settlement = snapshot;
          slot.status = "settled";
        },
        onApprovalResumed: () => {
          slot.status = "running";
        },
        onAfterEarlyExit: async () => {
          await this.evaluateDispatchableSlots();
        },
        onExecutionStarted: () => {
          slot.executionStarted = true;
        },
        onUnconfirmedEffect: (record) => {
          (slot.unconfirmed ??= []).push(record);
        },
        recordSettlement: async settlement => {
          slot.status = "settled";
          slot.settlement = settlement;
          await this.ctx.onToolSettled?.(settlement);
        },
        onAfterUnlock: async () => {
          if (!this.terminatingAfterCall && !this.durabilityBlock) {
            await this.evaluateDispatchableSlots();
          }
        },
      });
    } catch (err) {
      slot.fatalError = err instanceof Error ? err : new Error(String(err));
      if (!this.fatalDispatchError) {
        this.fatalDispatchError = { error: err };
      }
      this.abortUnstartedSiblingSlots(
        slot.sourceIndex,
        err instanceof Error ? err : new Error(String(err)),
      );
    } finally {
      unfollow();
      this.ctx.abortSignal.removeEventListener("abort", forwardParentAbort);
      if (slot.status === "parked_approval") {
        slot.slotAbort = undefined;
        if (slot.incomingApproval) await this.evaluateDispatchableSlots();
      }
    }
  }

  bindNestedCalls(
    parent: Pick<
      ScheduledSlotState,
      "sourceIndex" | "identity" | "nextNestedItemIndex" | "isMetaBatchWrapper"
    >,
    observe?: NestedRecoveryObserver,
  ) {
    const children = new Set<Promise<unknown>>();
    let delegated: ExecutionSlotLimiter | undefined;
    const trackNestedTask = <T>(p: Promise<T>): Promise<T> => {
      children.add(p);
      void p.then(
        () => children.delete(p),
        () => children.delete(p),
      );
      this.activeNestedInvocations.push(
        p.catch((err) => {
          if (!this.fatalDispatchError) {
            this.fatalDispatchError = { error: err };
          }
          this.abortUnstartedSiblingSlots(
            parent.sourceIndex,
            err instanceof Error ? err : new Error(String(err)),
          );
          return undefined;
        }),
      );
      return p;
    };

    return {
      drain: async () => {
        await Promise.allSettled(children);
      },
      invoke: (
        name: string,
        args: Readonly<Record<string, unknown>>,
        signal: AbortSignal,
        parentLease?: ResourceLockLease,
        declaredBatch?: boolean,
        finalLeaf?: boolean,
      ) =>
        trackNestedTask(
          this.invokeNestedToolWithParkFromSlot(
            parent,
            name,
            args,
            signal,
            parent.isMetaBatchWrapper
              ? this.ctx.slotLimiter
              : (delegated ??= new ExecutionSlotLimiter(1)),
            parentLease,
            observe,
            undefined,
            parent.isMetaBatchWrapper && declaredBatch,
            finalLeaf,
          ),
        ),
    };
  }

  resumeNested(
    identity: SlotIdentity, sourceIndex: number, index: number, toolName: string,
    args: Readonly<Record<string, unknown>>, signal: AbortSignal, approval?: RestoredApproval,
    declaredBatch = true, finalLeaf = false,
  ): Promise<NestedToolInvocationOutcome> {
    return this.invokeNestedToolWithParkFromSlot(
      { identity, sourceIndex, nextNestedItemIndex: index }, toolName, args, signal, this.ctx.slotLimiter,
      undefined, undefined, { identity, approval }, declaredBatch, finalLeaf,
    );
  }

  private async invokeNestedToolWithParkFromSlot(
    parentSlot: Pick<ScheduledSlotState,"sourceIndex"|"identity"|"nextNestedItemIndex">,
    toolName: string,
    rawArgs: Readonly<Record<string, unknown>>,
    parentAbortSignal: AbortSignal,
    execSlots: ExecutionSlotLimiter,
    parentDataLease?: ResourceLockLease,
    observe?: NestedRecoveryObserver,
    restored?: { identity: SlotIdentity; approval?: RestoredApproval },
    declaredBatch = false,
    finalLeaf = false,
  ): Promise<NestedToolInvocationOutcome> {
    const nestedIndex = parentSlot.nextNestedItemIndex++;
    if (!parentSlot.identity) throw new Error("Missing parent call identity.");
    const identity = restored?.identity ?? (this.ctx.restoredChild ?? nestedCall)(parentSlot.identity, nestedIndex);
    const prior = observe?.recover?.(identity, toolName, rawArgs);
    if (prior) return prior;

    const emitNestedSettlement = async (raw: ToolSettlementItem): Promise<NestedToolInvocationOutcome> => {
      const settlement = await this.finishOutput(raw, parentAbortSignal);
      await this.ctx.onNestedToolSettled?.(settlement);
      return { kind: "settled", settlement };
    };

    const invocation = this.prepareCall(identity, toolName, rawArgs, true, false, restored?.approval);
    if ("kind" in invocation) return emitNestedSettlement(invocation);
    const spec = invocation.toolSpec;
    let recorded: ToolSettlementItem | undefined;
    let nestedParked:
      | Exclude<NestedToolInvocationOutcome, { readonly kind: "settled" }>
      | undefined;
    const settled = await this.executeValidatedInvocation(invocation, {
      isNested: true,
      canPark: declaredBatch,
      finalLeaf,
      sourceIndex: parentSlot.sourceIndex,
      abortSignal: parentAbortSignal,
      readOnlyParent: parentDataLease?.mode === "read",
      execSlots,
      parentDataLease,
      acquireResourceLock: true,
      isMetaBatchWrapper: false,
      onNestedPark: (parked) => {
        nestedParked = parked;
      },
      onUnconfirmedEffect: (record) => {
        observe?.unconfirmed(record);
        this.nestedUnconfirmedEffects.push(record);
        this.nestedUnconfirmedMeta.push({
          parentSlotSourceIndex: parentSlot.sourceIndex,
          batchItemIndex: nestedIndex,
          reason: record.reason,
        });
      },
      recordSettlement: async (settlement) => {
        recorded = settlement;
        observe?.settled(settlement);
        await this.ctx.onNestedToolSettled?.(settlement);
      },
    });

    if (nestedParked) {
      return nestedParked;
    }

    return {
      kind: "settled",
      settlement:
        settled ??
        recorded ??
        this.buildSettlement(identity, spec.name, {
          status: "cancelled",
          content: [{ type: "text", text: "Nested tool did not settle." }],
          isError: true,
          notStartedReason: "cancelled_before_dispatch",
        }),
    };
  }

  private async executeValidatedInvocation(
    invocation: ValidatedToolInvocation,
    mode: InvocationExecutionMode,
    requestedOnAcquire?: { ticket: ApprovalTicketSpec; terminateAfterCall: boolean },
  ): Promise<ToolSettlementItem | undefined> {
    const position = { sourceIndex: mode.sourceIndex, nested: invocation.nested };
    let targets = invocation.approval?.decision?.editedArgs ? [] : invocation.targetResources;
    const blocked = () => this.effects.blocks(position, invocation.effectClass, targets);
    const wait = this.effects.watch(this.startControl, mode.abortSignal, invocation.toolName, blocked);
    const sibling = mode.isNested ? new AbortController() : undefined;
    const unfollow = sibling && this.effects.follow(invocation.callKey, sibling);
    try {
      return await this.runInvocation(invocation, {
        ...mode,
        abortSignal: sibling ? AbortSignal.any([wait.signal, sibling.signal]) : wait.signal,
        onApprovalParked: (ticket, record) => {
          wait.pause();
          return mode.onApprovalParked?.(ticket, record);
        },
        onApprovalResumed: () => { wait.resume(); mode.onApprovalResumed?.(); },
        onExecutionStarted: () => { wait.entered(); mode.onExecutionStarted?.(); },
      }, next => { targets = next; }, wait.limitApproval, requestedOnAcquire);
    } finally {
      unfollow?.();
      wait.release();
    }
  }

  private async runInvocation(
    invocation: ValidatedToolInvocation,
    mode: InvocationExecutionMode,
    setTargets: (targets: readonly NormalizedResourceKey[]) => void,
    limitApproval: (ticket?: ApprovalTicketSpec) => void,
    requestedOnAcquire?: { ticket: ApprovalTicketSpec; terminateAfterCall: boolean },
  ): Promise<ToolSettlementItem | undefined> {
    const {
      callKey,
      providerCallId,
      toolSpec: spec,
      isMetaTool,
      effectClass,
      conflictDomain,
    } = invocation;
    let args = invocation.args;
    let argsDigest = invocation.argsDigest;
    let { targetResources, targetError } = invocation;
    const identity = invocation;
    const effectIdempotencyKey = effectKey(this.ctx.runId, identity);
    const position = { sourceIndex: mode.sourceIndex, nested: identity.nested };
    const unconfirmed = (record: UnconfirmedEffectRecord) => {
      // A delegated writer keeps its own identity and targets at the delegating call's position.
      this.effects.unconfirmed(position, record);
      mode.onUnconfirmedEffect(record);
    };
    const foreground = spec.executionMode === "foreground";
    const ownsWriter = isEffectWriter({ effectClass, isMetaWrapper: mode.isMetaBatchWrapper, foreground });

    const settle = async (
      fields: Omit<ToolSettlementItem, "kind" | "seq" | "callKey" | "providerCallId" | "toolName">,
    ): Promise<ToolSettlementItem> => {
      const settlement = await this.finishOutput(this.buildSettlement(identity, spec.name, {
        ...(mode.isMetaBatchWrapper ? { isMetaWrapper: true } : {}),
        ...fields,
      }), mode.abortSignal);
      this.effects.observe(settlement);
      await mode.recordSettlement(settlement);
      return settlement;
    };

    const restored = invocation.approval;
    // Ordinary children run inside their parent's declared scope. A declarative
    // batch may narrow its source barrier once its last leaf is known.
    const source = !mode.isNested || mode.canPark ? this.slots.get(mode.sourceIndex) : undefined;
    const publishTargets = () => {
      setTargets(targetResources);
      if (!source) return;
      if (!mode.isNested || mode.finalLeaf) {
        source.targetResources = targetResources;
        source.conflictDomain = conflictDomain;
        source.effectClass = effectClass;
      }
      source.resourcesResolved = true;
      return this.evaluateDispatchableSlots();
    };
    const park = async (record: DurableParkedApprovalRecord) => {
      if (mode.isNested) {
        mode.onNestedPark?.({ kind: "parked_approval", ticket: record.ticket, record });
      } else {
        await mode.onApprovalParked?.(record.ticket, record);
        await mode.onAfterEarlyExit?.();
      }
      return undefined;
    };
    const refuse = async (block: Parameters<typeof refusedFields>[0]) => {
      const result = await settle(refusedFields(block));
      await mode.onAfterEarlyExit?.();
      return result;
    };
    const ordinaryChild = mode.isNested && !mode.canPark;
    const admissionFor = (signal: AbortSignal) => toolAdmission(this.startControl, spec, signal, {
      ordinaryChild, limitApproval, effectClass,
      isMetaTool, isMetaBatchWrapper: mode.isMetaBatchWrapper, readOnlyParent: mode.readOnlyParent,
      blockedByPredecessor: () => this.effects.blocks(position, effectClass, unresolvedEdit ? [] : targetResources),
    });
    let unresolvedEdit = !!restored?.decision?.editedArgs;
    const admission = admissionFor(mode.abortSignal);
    const gate = admission.wait;
    const interrupted = async () => {
      const stopped = await gate();
      return refuse(stopped.blocked ? stopped : startBlock("cancelled_before_dispatch"));
    };
    const preAuthGate = await gate();
    if (preAuthGate.blocked) {
      if (preAuthGate.notStartedReason === "durability_required" && preAuthGate.status === "denied") {
        const reason = spec.executionMode === "background_job" ? "background_handoff" : "non_replayable_durable_write";
        this.triggerDurabilityBlock(mode.sourceIndex, reason, callKey);
        return refuse({ ...preAuthGate, text: new DurabilityRequiredError(reason, callKey).message });
      }
      return refuse(preAuthGate);
    }
    if (mode.isNested && restored?.record.targetResources.length) {
      targetResources = restored.record.targetResources;
    } else if (mode.isNested && !requestedOnAcquire) {
      const resolved = await readWhileActive(mode.abortSignal, () => locateToolTarget(spec, args, conflictDomain));
      if (!resolved) return interrupted();
      ({ targetResources, targetError } = resolved);
      const afterResolution = await gate();
      if (afterResolution.blocked) return refuse(afterResolution);
    }
    if (!unresolvedEdit) {
      if (mode.finalLeaf) await publishTargets();
      else setTargets(targetResources);
    }
    if (foreground && (!this.ctx.foreground || mode.isMetaBatchWrapper)) return refuse({
      status: "denied", notStartedReason: "foreground_unavailable",
      text: "Foreground delegation is unavailable for this tool.",
    });

    const presented = { runId: this.ctx.runId, callKey, writerEpoch: this.ctx.writerEpoch,
      conflictDomain, targetResources, args, argsDigest };
    const requested = restored?.record ?? requestedOnAcquire;
    const grant = requested
      ? { blocked: false as const, authorization: {
          decision: "require_approval" as const, ticket: requested.ticket, terminateAfterCall: requested.terminateAfterCall,
        } }
      : await admission.prepare(presented);
    if (grant.blocked) return refuse(grant);
    const failTarget = (error: Error) => {
      this.ctx.onDispatchFailed?.(callKey);
      this.abortUnstartedSiblingSlots(mode.sourceIndex, error, true);
      if (mode.isNested || !source) return settle({
        ...refusedFields({ status: "error", notStartedReason: "dispatch_failed", text: error.message }),
        fatalDispatchFailure: true,
      });
      source.status = "skipped";
      source.fatalError = error;
    };
    if (targetError && effectClass !== "pure_read") return failTarget(targetError);
    const authDecision = grant.authorization;

    let terminateAfterCall = effectClass !== "pure_read" && authDecision.terminateAfterCall === true;
    let approvedTicket: ApprovalTicketSpec | undefined;
    let approvalRecord: DurableParkedApprovalRecord | undefined;
    let expectedResourceVersion: string | undefined;
    if (authDecision.decision === "require_approval") {
      if (
        !this.ctx.isDurableJournal &&
        authDecision.ticket.requiresCrossRestartDurability !== false
      ) {
        this.triggerDurabilityBlock(mode.sourceIndex, "cross_restart_approval", callKey);
        return settle({
          status: "denied",
          content: [
            {
              type: "text",
              text: new DurabilityRequiredError("cross_restart_approval", callKey).message,
            },
          ],
          isError: true,
          notStartedReason: "durability_required",
        });
      }

      if (ordinaryChild) return refuse({
        status: "denied", notStartedReason: "approval_required",
        text: "A nested approval requires a declared batch.",
      });
      const requestedTicket = authDecision.ticket;
      if (!coversApprovalScope({
        ...requestedTicket, toolName: spec.name, toolVersion: spec.version, effectClass, argsDigest, targetResources,
      }, requestedTicket)) return refuse({
        status: "denied", notStartedReason: "reauthorization_requires_approval",
        text: "The approval ticket does not cover this invocation.",
      });
      const boundTicket = restored?.record.ticket ?? await readWhileActive(mode.abortSignal, () =>
        bindInspectedResourceVersionToTicket(spec, args, requestedTicket));
      if (!boundTicket || mode.abortSignal.aborted) return interrupted();
      if ("notStartedReason" in boundTicket) return refuse(boundTicket);
      const owner = this.approvalOwners.get(boundTicket.requestId);
      if (owner !== undefined && owner !== callKey) return refuse({
        status: "denied", notStartedReason: "approval_request_conflict",
        text: "This approval request belongs to another invocation.",
      });
      this.approvalOwners.set(boundTicket.requestId, callKey);
      expectedResourceVersion = boundTicket.expectedResourceVersion;
      const parkedRecord: DurableParkedApprovalRecord = restored?.record ?? {
        sourceIndex: mode.sourceIndex, callKey, providerCallId, toolName: spec.name,
        ...(spec.version !== undefined ? { toolVersion: spec.version } : {}),
        args, argsDigest, effectClass, conflictDomain, targetResources, ticket: boundTicket,
        ...(terminateAfterCall ? { terminateAfterCall: true } : {}),
        ...(mode.isMetaBatchWrapper ? { isMetaWrapper: true } : {}),
      };
      if (!restored) await this.ctx.onApprovalRequested?.(boundTicket, parkedRecord);
      let decision = restored ? restored.decision :
        await this.ctx.tryConsumeBufferedApproval?.(boundTicket.requestId, boundTicket, mode.abortSignal);
      if (!decision) {
        // Publish the first durable wait even when publication consumed its short deadline.
        // The expiry wakes that wait immediately. A resumed ticket must never park again after expiry.
        const beforePark = await gate(restored || !this.ctx.isDurableJournal ? boundTicket : undefined);
        if (beforePark.blocked) return refuse(beforePark);
      }
      if (!decision && (this.ctx.isDurableJournal || !this.ctx.waitForApprovalDecision)) {
        return park(parkedRecord);
      }
      if (!decision) {
        await mode.onApprovalParked?.(boundTicket);
        await this.ctx.onRunParked?.({
          reason: "awaiting_approval",
          requestIdOrJobId: boundTicket.requestId,
        });
        await mode.onAfterEarlyExit?.();

        const waitForDecision = this.ctx.waitForApprovalDecision!;
        decision = await readWhileActive(mode.abortSignal, () => waitForDecision(boundTicket, mode.abortSignal));
        if (!decision) return interrupted();
        mode.onApprovalResumed?.();
      }
      if (decision.decision !== "approved") {
        const denied = decision.decision === "denied";
        const reason = denied ? "approval_denied" : decision.decision === "expired" ? "approval_expired" :
          this.terminatingAfterCall ? "terminated_by_peer_call" : this.durabilityBlock ? "durability_required" : "cancelled_before_dispatch";
        return refuse({
          status: denied ? "denied" : "cancelled", notStartedReason: reason,
          text: decision.reason ?? `Approval request "${boundTicket.requestId}" was ${decision.decision}.`,
        });
      }
      approvedTicket = boundTicket;
      approvalRecord = parkedRecord;
      if (decision.editedArgs !== undefined) {
        unresolvedEdit = true;
        setTargets([]);
        if (source) {
          source.resourcesResolved = false;
          for (const later of this.slots.values()) {
            if (later.sourceIndex > source.sourceIndex) later.recheckOrder?.();
          }
        }
      }
      limitApproval(approvedTicket);
      const postApproval = await gate(approvedTicket);
      if (postApproval.blocked) return refuse(postApproval);
      if (decision.editedArgs !== undefined) {
        const editedArgs = decision.editedArgs;
        const checked = await readWhileActive(mode.abortSignal, () => revalidateEditedApprovalArgs({
          attempt: this.startControl.attemptView?.(),
          signal: mode.abortSignal,
          runId: this.ctx.runId, callKey, writerEpoch: this.ctx.writerEpoch,
          spec, editedArgs, conflictDomain, effectClass,
          policyGate: this.ctx.policyGate, approvedTicket, isDurableJournal: this.ctx.isDurableJournal,
          previousTargetResources: targetResources, previousExpectedResourceVersion: expectedResourceVersion,
        }));
        if (!checked || mode.abortSignal.aborted) return interrupted();
        if ("targetError" in checked) return failTarget(checked.targetError);
        if (!checked.ok) return refuse(checked);
        args = checked.args;
        argsDigest = checked.argsDigest;
        targetResources = checked.targetResources;
        expectedResourceVersion = checked.expectedResourceVersion;
        approvedTicket = checked.refreshedApprovedTicket ?? approvedTicket;
        limitApproval(approvedTicket);
        terminateAfterCall ||= checked.terminateAfterCall;
        approvalRecord = { ...parkedRecord, args, argsDigest, targetResources, ticket: approvedTicket, terminateAfterCall };
        unresolvedEdit = false;
        await publishTargets();
      }
    }

    const ownerSerialized = ownerSerializes(spec, args);
    const lockKeys = localLockKeys({ targetResources, ownerSerialized, foreground });
    const unwatchOrder = () => { if (source) source.recheckOrder = undefined; };
    type SettlementFields = Omit<
      ToolSettlementItem,
      "kind" | "seq" | "callKey" | "providerCallId" | "toolName"
    >;
    let releaseExecSlot: (() => void | Promise<void>) | undefined;
    let lockLease: ResourceLockLease | undefined;
    let lockReleased = false;
    let localWriterMarked = false;
    const writerEpoch = this.ctx.writerEpoch;
    const dispatchPermit = `permit-${writerEpoch}-${callKey}`;
    const issued = { writerEpoch, dispatchPermit };
    const unmarkLocalWriterOnce = (): void => {
      if (!localWriterMarked) return;
      localWriterMarked = false;
      this.ctx.onLocalWriterExited?.(callKey);
    };
    const releaseLockOnce = (): void => {
      if (lockReleased) return;
      lockReleased = true;
      lockLease?.release();
      unmarkLocalWriterOnce();
    };
    let retainLockUntilWriterStops = false;
    let toolExecuteInvoked = false;
    let deadline: number | undefined;
    let released = false;
    const releaseExecution = async () => {
      if (released) return;
      released = true;
      if (!retainLockUntilWriterStops || !lockKeys.length) releaseLockOnce();
      await releaseExecSlot?.();
      await mode.onAfterUnlock?.();
    };
    try {
      let pendingSettlementFields: SettlementFields | undefined;
      let parkedExternalJobRecord: DurableParkedExternalJobRecord | undefined;
      let nestedBatchParkedOutcome:
        | {
            readonly outcome: Exclude<NestedToolInvocationOutcome, { readonly kind: "settled" }>;
            readonly priorResults: readonly NestedBatchItemResult[];
            readonly remainingCalls: readonly {
              readonly name: string;
              readonly args: Readonly<Record<string, unknown>>;
            }[];
          }
        | undefined;
      let acceptedJobVerifiedSafe = false;
      let completion: Pick<WriterUpdate, "noExternalJob" | "finalCommitEpochFenced"> | undefined;
      let dispatched = false;
      let committingIntent = false;
      let executionResult: Parameters<RunWriterLivenessGuard["finishExecution"]>[0] | undefined;

      try {
        // Retrying resource acquisition does not consume or replace an issued
        // permit. The aborted grant can no longer call beginAtAuthority.
        const start = async (reorder?: AbortController): Promise<ToolExecutionOutcome> => {
          const startSignal = reorder ? AbortSignal.any([mode.abortSignal, reorder.signal]) : mode.abortSignal;
          if (source && reorder) source.recheckOrder = () => {
            if (this.blockingPredecessor(source)) reorder.abort();
          };
          if (mode.acquireResourceLock) {
            if (mode.parentDataLease && (mode.parentDataLease.mode === "write" || effectClass !== "pure_read") &&
                resourceKeySetsOverlap(mode.parentDataLease.keys, lockKeys)) {
              throw new ExecutionStartRefusedError("parent_resource_conflict","denied","The parent invocation holds a conflicting resource.");
            }
            const execution = await acquireExecution(
              this.ctx.lockCoordinator, lockKeys, effectClass === "pure_read" ? "read" : "write", startSignal,
              {
                runId: this.ctx.runId, callKey, writerEpoch: this.ctx.writerEpoch, toolName: spec.name,
                slots: mode.execSlots, parentLease: mode.parentDataLease, conflictDomain,
                // A ticket already covers admission. If it would have to wait for
                // capacity, check it before queuing; an immediate grant rechecks it on acquisition.
                beforeWait: approvedTicket && (async () => {
                  const current = await admissionFor(startSignal).prepare({
                    ...presented, args, argsDigest, targetResources, expectedResourceVersion,
                  }, { approvedTicket });
                  if (current.blocked) throw new ExecutionStartRefusedError(
                    current.notStartedReason, current.status, current.text,
                  );
                  terminateAfterCall ||= effectClass !== "pure_read" && current.authorization.terminateAfterCall === true;
                }),
                prepare: this.ctx.ensureDomainLocksReconstructed ? () => this.ctx.ensureDomainLocksReconstructed!(conflictDomain) : undefined,
                tryAcquireExecutionSlot: this.ctx.tryAcquireExecutionSlot,
                ownsPendingStart: key => {
                  for (const { pendingStart } of this.slots.values()) {
                    if (pendingStart?.callKey === key && pendingStart.signal.aborted) return true;
                  }
                  return false;
                },
              },
            );
            lockLease = execution.lease;
            releaseExecSlot = execution.releaseSlot;
          }

          if (spec.projectForegroundResult) args = deepCloneAndFreeze(args);
          return (reorder ? admissionFor(startSignal) : admission).start({
            runId: this.ctx.runId,
            writerEpoch,
            args,
            callKey,
            dispatchPermit,
            effectIdempotencyKey,
            ...(expectedResourceVersion !== undefined ? { expectedResourceVersion } : {}),
            ...(this.ctx.spillPort ? { spillPort: this.ctx.spillPort } : {}),
            ...(this.ctx.onToolProgress ? { onToolProgress: this.ctx.onToolProgress } : {}),
            onAboutToInvoke: expires => {
              unwatchOrder();
              if (source) source.pendingStart = undefined;
              deadline = expires;
              toolExecuteInvoked = true;
              mode.onExecutionStarted?.();
            },
            persistPlan: this.ctx.persistBatchPlan ? (plan, incremental) => this.ctx.persistBatchPlan!(callKey, plan, incremental) : undefined,
            parentDelegation: mode.parentDelegation,
            dataLease: lockLease,
          }, { argsDigest, targetResources, conflictDomain, terminateAfterCall, approvedTicket }, async (decision, shouldAbort) => {
            if (shouldAbort()) return false;
            if (dispatched) {
              if (decision.terminateAfterCall !== terminateAfterCall || decision.expectedResourceVersion !== expectedResourceVersion) {
                throw new ExecutionStartRefusedError("dispatch_superseded", "denied", "The approved dispatch binding changed.");
              }
              return;
            }
            terminateAfterCall = decision.terminateAfterCall;
            expectedResourceVersion = decision.expectedResourceVersion;
            approvedTicket = decision.effectiveApprovalTicket;
            if (ownsWriter && !localWriterMarked) {
              localWriterMarked = true;
              this.ctx.onLocalWriterActive?.(callKey);
            }
            if (effectClass !== "pure_read" && this.knownResults.size) await this.flushKnownResults();
            if (shouldAbort()) return false;
            committingIntent = true;
            if (source) source.pendingStart = { callKey, signal: startSignal };
            const committed = await this.ctx.onToolDispatched?.({
              writerEpoch,
              callKey,
              providerCallId,
              ...(identity.nested ? { nested: identity.nested } : {}),
              sourceIndex: mode.sourceIndex,
              toolName: spec.name,
              ...(spec.version !== undefined ? { toolVersion: spec.version } : {}),
              ...(mode.isMetaBatchWrapper ? { isMetaWrapper: true } : {}),
              ...(spec.executionMode === "background_job" && { executionMode: spec.executionMode }),
              ...(ownerSerialized && { ownerSerialized: true }),
              ...(spec.supportsIdempotentReplay && { supportsIdempotentReplay: true }),
              ...(foreground ? { foreground: true } : {}),
              ...(foreground && effectClass === "pure_read" ? {
                foregroundSnapshot: computeFrozenToolSnapshot(spec, { isMetaTool }),
              } : {}),
              ...(terminateAfterCall ? { terminateAfterCall: true } : {}),
              effectClass,
              targetResources,
              effectIdempotencyKey,
              args,
              argsDigest,
              conflictDomain,
              ...(approvedTicket ? { approval: dispatchApproval(approvedTicket) } : {}),
              ...(expectedResourceVersion !== undefined ? { expectedResourceVersion } : {}),
              dispatchPermit,
              abortSignal: mode.abortSignal,
              shouldAbort,
            });
            committingIntent = false;
            dispatched = committed !== false;
            // The physical lease covers publication. A withdrawn preparation
            // has no execution identity and cannot prove a later writer stopped.
            if (dispatched && ownsWriter) this.writerLiveness.markDispatchedUnbound(callKey, dispatchPermit);
            return committed;
          });
        };
        let outcome: ToolExecutionOutcome;
        for (;;) {
          while (source && this.blockingPredecessor(source)) {
            if (await this.waitForOrder(source, mode.abortSignal)) continue;
            if (mode.abortSignal.aborted) throw refusal(startBlock("cancelled_before_dispatch"));
            if (approvalRecord) return park(approvalRecord);
            if (mode.isNested) return refuse({ status: "cancelled", notStartedReason: "predecessor_pending",
              text: "A preceding call must settle before this nested invocation." });
            source.status = "ready";
            this.launchedCallKeys.delete(callKey);
            return;
          }
          const reorder = source && mode.sourceIndex > 0 ? new AbortController() : undefined;
          try {
            outcome = await start(reorder);
            break;
          } catch (error) {
            if (!source || !reorder?.signal.aborted || mode.abortSignal.aborted || toolExecuteInvoked || committingIntent) throw error;
            unwatchOrder();
            lockLease?.release();
            lockLease = undefined;
            await releaseExecSlot?.();
            releaseExecSlot = undefined;
          }
        }

        if (outcome.kind === "delegate") {
          if (!foreground || !this.ctx.foreground) throw new Error("Unauthorized foreground delegation.");
          // Keep the causal slot until the child settles, but retire the entire parent execution segment.
          releaseLockOnce();
          await releaseExecSlot?.();
          releaseExecSlot = undefined;
          const beforeSpawn = await gate(approvedTicket);
          if (beforeSpawn.blocked) throw refusal(beforeSpawn);
          const port = this.ctx.foreground;
          const childRunId = await port.spawn(this.ctx.runId, this.ctx.writerEpoch, callKey,
            outcome, targetResources, effectClass === "pure_read", spec.foregroundSystemPrompt);
          const child = await readForeground(port, this.ctx.runId, this.ctx.writerEpoch, {
            sourceIndex: mode.sourceIndex, callKey, providerCallId, toolName: spec.name, effectIdempotencyKey,
            conflictDomain, targetResources, terminateAfterCall, args,
          }, childRunId, mode.abortSignal, unconfirmed, spec.projectForegroundResult);
          if (child.job) parkedExternalJobRecord = child.job;
          else pendingSettlementFields = child.fields;
        } else if (outcome.kind === "nested_batch") {
          if (outcome.parked) {
            nestedBatchParkedOutcome = {
              outcome: outcome.parked.outcome,
              priorResults: outcome.results,
              remainingCalls: outcome.parked.remainingCalls,
            };
          } else {
            const uncertain = new Map(this.nestedUnconfirmedMeta
              .filter(m => m.parentSlotSourceIndex === mode.sourceIndex)
              .map(m => [m.batchItemIndex, m.reason]));
            const nestedTerm = this.nestedTriggeredTerminateSlots.get(mode.sourceIndex);
            const built = buildNestedBatchWrapperSettlement({
              seq: 0,
              callKey,
              providerCallId,
              batchToolName: spec.name,
              results: applyUncertainOverridesToBatchResults(outcome.results, uncertain),
              wrapperError: outcome.wrapperError,
              wrapperTerminateAfterCall: terminateAfterCall,
              leafTriggeredTerminate: nestedTerm !== undefined,
              leafTerminateFailed: nestedTerm?.failed === true,
            });
            pendingSettlementFields = {
              status: built.settlement.status, executionStarted: true,
              content: built.settlement.content,
              isError: built.settlement.isError,
              ...(built.terminateTriggered
                ? {
                    triggeredTerminateAfterCall: true,
                    ...(built.terminateFailed ? { terminateCallFailed: true } : {}),
                  }
                : {}),
            };
          }
        } else {
          executionResult = outcome;
        }
      } catch (err) {
        unwatchOrder();
        if (!toolExecuteInvoked && !dispatched && err instanceof FirstApprovalRequired) {
          // Approval publication and waiting happen outside the execution segment.
          releaseLockOnce();
          await releaseExecSlot?.();
          releaseExecSlot = undefined;
          return this.executeValidatedInvocation({ ...invocation, targetResources }, mode, err.request);
        }
        if (committingIntent || (foreground && (err instanceof JournalOperationFailure || err instanceof StaleWriterEpochError)) ||
          (dispatched && !toolExecuteInvoked && !(err instanceof ExecutionStartRefusedError))) {
          this.ctx.onDispatchFailed?.(callKey);
          throw err;
        }
        const reason = mode.abortSignal.reason;
        const error = !toolExecuteInvoked && reason instanceof ExecutionStartRefusedError ? reason : err;
        if (!toolExecuteInvoked && error instanceof ExecutionStartRefusedError && error.reason === "budget_exceeded")
          this.effects.hardBudgetExceeded = true;
        executionResult = { kind: "rejected", error };
      }
      if (executionResult) {
        // Durable jobs close against their recorded notification after all started peers drain.
        const tryCancel = () => ordinaryChild || !this.ctx.isDurableJournal;
        const decision = this.writerLiveness.finishExecution(executionResult, {
          callKey, dispatchPermit, effectIdempotencyKey, writer: ownsWriter, invoked: toolExecuteInvoked,
          executionMode: spec.executionMode, inspectJob: this.ctx.inspectJob, writerEpoch, targetResources,
          aborted: mode.abortSignal.aborted, peerTerminated: this.terminatingAfterCall && !terminateAfterCall,
          durabilityBlocked: !!this.durabilityBlock, tryCancel,
          // Only a verified holder can release a retained lease. Its evidence
          // belongs to the original permit, even if acceptance is still in flight.
          releaseLockOnce: lockLease?.keys.length ? jobId => {
            if (retainLockUntilWriterStops && jobId !== undefined)
              void this.writerLiveness.relayProof({ ...issued, callKey, jobId }, { writerStopped: true });
            releaseLockOnce();
          } : undefined,
        });
        if (decision.kind === "accepted") {
          const { outcome } = decision;
          if (!this.ctx.isDurableJournal) this.triggerDurabilityBlock(mode.sourceIndex, "background_handoff", callKey);
          acceptedJobVerifiedSafe = await decision.stopped || lockReleased;
          retainLockUntilWriterStops = !!lockLease && !acceptedJobVerifiedSafe;
          const pending = this.ctx.isDurableJournal && !ordinaryChild;
          const job = parkJob({
            sourceIndex: mode.sourceIndex, callKey, providerCallId, toolName: spec.name,
            effectIdempotencyKey, conflictDomain, targetResources, terminateAfterCall,
          }, outcome, outcome.controlHandle?.cancel ? writerEpoch : undefined);
          await this.writerLiveness.publish(issued, {
            callKey, jobId: job.jobId, acceptedJob: acceptedJobBinding(job), effectOutcome: pending ? "pending" : "uncertain",
            writerLiveness: acceptedJobVerifiedSafe ? "terminated_verified" : "alive",
            finalCommitEpochFenced: job.finalCommitEpochFenced,
          }, this.ctx.onWriterStateUpdated);
          if (pending) parkedExternalJobRecord = job;
          else {
            const reason = ordinaryChild ? `Nested tool "${spec.name}" accepted job "${job.jobId}" without a resumable batch. Its effect is unconfirmed.`
              : new DurabilityRequiredError("background_handoff", callKey).message;
            unconfirmed({ callKey, toolName: spec.name, effectIdempotencyKey, targetResources: job.targetResources, reason });
            pendingSettlementFields = { status: "uncertain", executionStarted: true, isError: true, content: [{ type: "text", text: reason }] };
          }
        } else {
          completion = {
            ...(decision.noExternalJob && { noExternalJob: true }),
            ...(decision.finalCommitEpochFenced && { finalCommitEpochFenced: true }),
          };
          retainLockUntilWriterStops = !decision.writerStopped && !lockReleased;
          pendingSettlementFields = decision.fields;
          if (decision.fields.status === "uncertain") {
            unconfirmed({
              callKey, toolName: spec.name, effectIdempotencyKey, targetResources,
              reason: `In-flight ${mode.isNested ? "nested " : ""}${effectClass} call failed or interrupted without verified writer-stopped/outcome receipt: ${decision.fields.content[0]?.type === "text" ? decision.fields.content[0].text.slice(0, 512) : spec.name}`,
            });
          }
        }
      }

      if (nestedBatchParkedOutcome) {
        const continuation = {
          batchCallKey: callKey,
          batchProviderCallId: providerCallId,
          batchSourceIndex: mode.sourceIndex,
          batchToolName: spec.name,
          ...(terminateAfterCall ? { wrapperTerminateAfterCall: true } : {}),
          priorResults: nestedBatchParkedOutcome.priorResults,
          remainingCalls: nestedBatchParkedOutcome.remainingCalls,
        };
        if (nestedBatchParkedOutcome.outcome.kind === "parked_approval") {
          await mode.onApprovalParked?.(nestedBatchParkedOutcome.outcome.ticket, {
            ...nestedBatchParkedOutcome.outcome.record,
            nestedBatchContinuation: continuation,
          });
        } else {
          await mode.onExternalJobParked?.(
            {
              ...nestedBatchParkedOutcome.outcome.record,
              nestedBatchContinuation: continuation,
            },
            nestedBatchParkedOutcome.outcome.verifiedSafe === true,
          );
        }
        await mode.onAfterEarlyExit?.();
        return undefined;
      }

      if (parkedExternalJobRecord) {
        if (parkedExternalJobRecord.foregroundChildId === undefined) {
          const due = shouldStopJob(parkedExternalJobRecord, Date.now(), mode.abortSignal.aborted);
          if (due || terminateAfterCall) {
            const closed = await this.settleAccepted(parkedExternalJobRecord, identity, acceptedJobVerifiedSafe,
              unconfirmed, due ? Date.now() + JOB_QUERY_LIMIT_MS : undefined);
            if (closed) {
              await mode.recordSettlement(closed);
              return closed;
            }
          }
        }
        if (mode.isNested) {
          mode.onNestedPark?.({
            kind: "parked_external_job",
            record: parkedExternalJobRecord,
            verifiedSafe: acceptedJobVerifiedSafe,
          });
          return undefined;
        }
        await mode.onExternalJobParked?.(parkedExternalJobRecord, acceptedJobVerifiedSafe);
        return undefined;
      }

      const terminate = terminateAfterCall && pendingSettlementFields?.executionStarted === true;
      const nestedTerm = mode.isMetaBatchWrapper && this.nestedTriggeredTerminateSlots.get(mode.sourceIndex);
      const nestedUnknown = mode.isMetaBatchWrapper && this.nestedUnconfirmedMeta.some(m => m.parentSlotSourceIndex === mode.sourceIndex);
      const result = applyCallTerminateBinding(this.buildSettlement(identity, spec.name, {
        ...(isMetaTool ? { isMetaTool: true } : {}),
        ...(mode.isMetaBatchWrapper ? { isMetaWrapper: true } : {}),
        ...pendingSettlementFields!,
        ...(nestedUnknown ? { status: "uncertain", isError: true } : {}),
        ...(nestedTerm ? { triggeredTerminateAfterCall: true, ...(nestedTerm.failed ? { terminateCallFailed: true } : {}) } : {}),
      }), terminate);
      this.observeOutcome(result, mode.sourceIndex);
      const final = await this.finishOutput(result, mode.abortSignal, {
        deadline,
        persist: dispatched ? async settledSnapshot => {
          const published = this.writerLiveness.publish(issued, {
            callKey, settledSnapshot, effectOutcome: effectOutcomeOf(settledSnapshot),
            ...completion,
            writerLiveness: retainLockUntilWriterStops && !lockReleased ? "alive" : "terminated_verified",
          }, this.ctx.onWriterStateUpdated);
          this.knownResults.add(published);
          try { return await published; } finally { this.knownResults.delete(published); }
        } : undefined,
        release: async snapshot => {
          mode.onInlineSettlement?.(snapshot);
          await releaseExecution();
        },
        attach: dispatched ? settledSnapshot => this.ctx.onWriterStateUpdated?.({ callKey, settledSnapshot }) : undefined,
      });
      await mode.recordSettlement(final);
      return final;
    } finally {
      unwatchOrder();
      if (source) source.pendingStart = undefined;
      await releaseExecution();
    }
  }

  private buildSettlement(
    identity: SlotIdentity,
    toolName: string,
    fields: Omit<ToolSettlementItem, "kind" | "seq" | "callKey" | "providerCallId" | "toolName">,
  ): ToolSettlementItem {
    return {
      kind: "tool_settlement",
      seq: this.ctx.nextSeq(),
      callKey: identity.callKey,
      providerCallId: identity.providerCallId,
      ...(identity.nested ? { nested: identity.nested } : {}),
      toolName,
      ...fields,
    };
  }

  private finishOutput(
    result: ToolSettlementItem, signal: AbortSignal,
    options?: Pick<Parameters<typeof finishToolOutput>[1], "deadline" | "release" | "persist" | "attach">,
  ) {
    const spec = this.ctx.stepToolSnapshots?.[result.toolName] ?? this.ctx.catalogByName.get(result.toolName);
    return finishToolOutput(result, { ...options, signal, limit: spec?.maxOutputBytes, port: this.ctx.spillPort });
  }

  private async recordSlotSettlement(slot: ScheduledSlotState, settlement: ToolSettlementItem): Promise<void> {
    slot.status = "settled";
    slot.settlement = await this.finishOutput(
      slot.isMetaBatchWrapper ? { ...settlement, isMetaWrapper: true } : settlement,
      slot.slotAbort?.signal ?? this.ctx.abortSignal,
    );
    await this.ctx.onToolSettled?.(slot.settlement);
  }
}

