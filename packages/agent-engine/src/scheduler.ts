import {
  DurabilityRequiredError,
  type AdmitStart,
  ExecutionStartRefusedError,
  type ApprovalTicketSpec,
  type ArtifactSpillPort,
  type DurabilityRequiredReason,
  type DurableParkedApprovalRecord,
  type DurableParkedDependentCallRecord,
  type DurableParkedExternalJobRecord,
  type EngineToolSpec,
  type InputPart,
  type NestedBatchItemResult,
  type NestedToolInvocationOutcome,
  type NormalizedResourceKey,
  type PolicyDecision,
  type PolicyGate,
  type ToolCallItem,
  type ToolEffectClass,
  type ToolExecutionOutcome,
  type ToolSettlementItem,
  type UnconfirmedEffectRecord,
} from "./contracts.js";
import {
  ExecutionSlotLimiter,
  type ResourceLockLease,
  ResourceLockCoordinator,
  resourceKeySetsOverlap,
} from "./resource-lock.js";
import {
  canonicalJsonStringify,
  parseAndValidateToolArgs,
  validateToolArgsObject,
} from "./schema-validator.js";
import {
  applyUncertainOverridesToBatchResults,
  bindInspectedResourceVersionToTicket,
  buildNestedBatchWrapperSettlement,
  checkLiveCatalogSpecUnchanged,
  computeArgsDigest,
  evaluatePostAcquirePolicy,
  isApprovalTicketExpired,
  isNotStartedErrorFlag,
  resolveToolTargetResources,
  revalidateEditedApprovalArgs,
  runBoundedToolExecution,
  limitSettlementOutput,
  sha256Hex,
  summarizeNestedBatchResults,
  verifyExpectedResourceVersionPrecondition,
} from "./tool-invocation-pipeline.js";
import {
  BoundedToolAbortError,
  WriterLivenessTracker,
  type RunWriterLivenessGuard,
  type WriterLocalOutcomeFacts,
} from "./writer-liveness.js";

export type { WriterLocalOutcomeFacts };

export interface ApprovalWaitOutcome {
  readonly decision: "approved" | "denied" | "expired" | "cancelled";
  readonly reason?: string;
  readonly editedArgs?: Readonly<Record<string, unknown>>;
}

interface SlotIdentity {
  readonly providerCallId: string;
  readonly callKey: string;
}

export interface NestedRecoveryObserver {
  unconfirmed(effect: UnconfirmedEffectRecord): void;
  settled(settlement: ToolSettlementItem): void;
  recover?(identity: SlotIdentity, toolName: string, args: Readonly<Record<string, unknown>>): NestedToolInvocationOutcome | undefined;
}

interface ValidatedToolInvocation {
  readonly callKey: string;
  readonly providerCallId: string;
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
  isMetaBatchWrapper: boolean;
  repairedFromText?: boolean;
  argsBuffer: string;
  closed: boolean;
  readyInvocation?: ValidatedToolInvocation;
  parseError?: string;
  effectClass: ToolEffectClass;
  conflictDomain: string;
  resourcesResolved: boolean;
  targetResources: readonly NormalizedResourceKey[];
  status:
    | "placeholder"
    | "ready"
    | "running"
    | "parked_approval"
    | "parked_external_job"
    | "settled"
    | "skipped";
  settlement?: ToolSettlementItem;
  nestedBatchResults?: readonly NestedBatchItemResult[];
  parkedTicket?: ApprovalTicketSpec;
  parkedApprovalRecord?: DurableParkedApprovalRecord;
  parkedExternalJobRecord?: DurableParkedExternalJobRecord;
  slotAbort?: AbortController;
  executionStarted: boolean;
  retransmission?: SlotRetransmissionState;
  promise?: Promise<void>;
  unconfirmed?: UnconfirmedEffectRecord;
  fatalError?: string;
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
  readonly unparkedAcceptedJobs?: readonly {
    readonly record: DurableParkedExternalJobRecord;
    readonly verifiedSafe: boolean;
    readonly provisionalNestedSettlement?: ToolSettlementItem;
    readonly parentBatchResults?: readonly NestedBatchItemResult[];
    readonly parentBatchCallKey?: string;
    readonly batchItemIndex?: number;
  }[];
}

export interface CausalSchedulerContext {
  readonly admitStart?: AdmitStart;
  readonly runId: string;
  readonly attemptId: string;
  readonly writerEpoch: number;
  readonly isDurableJournal: boolean;
  readonly catalogByName: ReadonlyMap<string, EngineToolSpec>;
  readonly metaToolNames?: ReadonlySet<string>;
  readonly metaBatchWrapperNames?: ReadonlySet<string>;
  readonly getLiveToolSpec?: (toolName: string) => EngineToolSpec | undefined;
  readonly isToolRevoked?: (toolName: string) => boolean;
  readonly isDispatchFenced?: () => boolean;
  readonly isHardBudgetExceeded?: () => boolean;
  readonly isCancelPending?: () => boolean;
  readonly waitForPendingCancel?: () => Promise<void>;
  readonly policyGate: PolicyGate;
  readonly lockCoordinator: ResourceLockCoordinator;
  readonly slotLimiter: ExecutionSlotLimiter;
  readonly spillPort?: ArtifactSpillPort;
  readonly abortSignal: AbortSignal;
  readonly nextSeq: () => number;
  readonly writerLiveness?: RunWriterLivenessGuard;
  readonly ensureDomainLocksReconstructed?: (conflictDomain: string) => Promise<void>;
  readonly releaseStackOnDurablePark?: boolean;
  readonly tryConsumeBufferedApproval?: (
    requestId: string,
  ) => Promise<ApprovalWaitOutcome | undefined> | ApprovalWaitOutcome | undefined;
  readonly onToolDispatched?: (info: {
    readonly callKey: string;
    readonly providerCallId?: string;
    readonly sourceIndex?: number;
    readonly toolName: string;
    readonly toolVersion?: string;
    readonly isMetaWrapper?: boolean;
    readonly terminateAfterCall?: boolean;
    readonly effectClass: ToolEffectClass;
    readonly targetResources: readonly NormalizedResourceKey[];
    readonly effectIdempotencyKey: string;
    readonly args?: Readonly<Record<string, unknown>>;
    readonly argsDigest?: string;
    readonly conflictDomain?: string;
    readonly expectedResourceVersion?: string;
    readonly dispatchPermit?: string;
    readonly abortSignal?: AbortSignal;
    readonly shouldAbort?: () => boolean;
  }) => Promise<void> | void;
  readonly persistBatchPlan?: (callKey: string, plan: import("./contracts.js").NestedBatchPlan, incremental?: true) => Promise<void>;
  readonly onLocalWriterActive?: (callKey: string) => void;
  readonly onLocalWriterExited?: (callKey: string) => void;
  readonly onWriterStateUpdated?: (update: {
    readonly callKey: string;
    readonly jobId?: string;
    readonly effectOutcome?: "pending" | "committed" | "failed" | "uncertain";
    readonly writerLiveness?: "alive" | "terminated_verified";
    readonly finalCommitEpochFenced?: boolean;
    readonly settledSnapshot?: ToolSettlementItem;
  }) => Promise<void> | void;
  readonly onToolSettled?: (settlement: ToolSettlementItem) => Promise<void> | void;
  readonly onNestedToolSettled?: (settlement: ToolSettlementItem) => Promise<void> | void;
  readonly onToolProgress?: (callKey: string, delta: string) => void;
  readonly onApprovalRequested?: (ticket: ApprovalTicketSpec) => Promise<void> | void;
  readonly onRunParked?: (info: {
    readonly reason: "awaiting_approval" | "awaiting_external_job";
    readonly requestIdOrJobId: string;
  }) => Promise<void> | void;
  readonly waitForApprovalDecision?: (
    ticket: ApprovalTicketSpec,
    signal: AbortSignal,
  ) => Promise<ApprovalWaitOutcome>;
}

type StageGateResult =
  | { readonly blocked: false }
  | {
      readonly blocked: true;
      readonly status: "cancelled" | "denied";
      readonly notStartedReason: string;
      readonly text: string;
    };

interface InvocationExecutionMode {
  readonly isNested: boolean;
  readonly sourceIndex: number;
  readonly parentBatchCallKey?: string;
  readonly batchItemIndex?: number;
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
  readonly onNestedBatchResults?: (results: readonly NestedBatchItemResult[]) => void;
  readonly onApprovalResumed?: () => void;
  readonly onNoApprovalWaiter: (
    ticket: ApprovalTicketSpec,
  ) => Promise<ToolSettlementItem | undefined>;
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
  private readonly closedCallDigests = new Map<string, string>();
  private readonly launchedCallKeys = new Set<string>();
  private readonly nestedUnconfirmedEffects: UnconfirmedEffectRecord[] = [];
  private readonly nestedUnconfirmedMeta: {
    readonly callKey: string;
    readonly parentSlotSourceIndex: number;
    readonly parentBatchCallKey: string;
    readonly batchItemIndex: number;
    readonly reason: string;
  }[] = [];
  private readonly nestedTriggeredTerminateSlots = new Map<number, { readonly failed: boolean }>();
  private readonly writerLiveness: RunWriterLivenessGuard;
  private streamFinishedCleanly = false;
  private terminatingAfterCall = false;
  private terminateCallFailed = false;
  private hardBudgetExceededObserved = false;
  private durabilityBlock?: { readonly reason: DurabilityRequiredReason; readonly callKey?: string };
  private parkedApproval?: ApprovalTicketSpec;
  private readonly externalDispatches: Promise<void>[] = [];
  private readonly activeNestedInvocations: Promise<unknown>[] = [];
  private readonly acceptedNonParkedJobs: {
    readonly slotSourceIndex: number;
    readonly isNested: boolean;
    readonly record: DurableParkedExternalJobRecord;
    readonly verifiedSafe: boolean;
    readonly parentBatchCallKey?: string;
    readonly batchItemIndex?: number;
    provisionalNestedSettlement?: ToolSettlementItem;
  }[] = [];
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
    if (slot.closed) {
      if (slot.toolName !== undefined && slot.toolName !== name) {
        const conflictMsg = `protocol_conflict: duplicate callKey "${slot.identity?.callKey ?? providerCallId}" retransmitted with conflicting toolName "${name}" (expected "${slot.toolName}").`;
        this.poisonSlotForProtocolConflict(slot, conflictMsg);
        throw new Error(conflictMsg);
      }
      slot.retransmission = { toolName: name, argsBuffer: "" };
      return;
    }
    const spec = this.ctx.catalogByName.get(name);
    this.ensureSlotIdentity(slot, providerCallId);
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

  peekClosedTurnCallsSnapshot(): {
    readonly toolCalls: readonly ToolCallItem[];
    readonly invalidCallErrors: Readonly<Record<string, string>>;
    readonly hasNonPureReadCalls: boolean;
  } {
    const toolCalls: ToolCallItem[] = [];
    const invalidCallErrors: Record<string, string> = {};
    let hasNonPureReadCalls = false;
    for (const slot of this.orderedSlots()) {
      if (slot.closed && slot.retransmission && slot.identity) {
        invalidCallErrors[slot.identity.callKey] =
          `protocol_conflict: duplicate callKey "${slot.identity.callKey}" received incomplete post-close retransmission.`;
      }
      if (!slot.closed || !slot.identity || !slot.toolName) {
        continue;
      }
      if (slot.parseError && invalidCallErrors[slot.identity.callKey] === undefined) {
        invalidCallErrors[slot.identity.callKey] = slot.parseError;
      }
      if (
        slot.effectClass !== "pure_read" ||
        slot.isMetaBatchWrapper ||
        slot.parseError !== undefined
      ) {
        hasNonPureReadCalls = true;
      }
      let fallbackArgs: Readonly<Record<string, unknown>> = {};
      if (!slot.readyInvocation && slot.argsBuffer.length > 0) {
        try {
          const parsed: unknown = JSON.parse(slot.argsBuffer);
          if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
            fallbackArgs = parsed as Readonly<Record<string, unknown>>;
          }
        } catch {
          // keep {} alongside invalidCallErrors[callKey]
        }
      }
      toolCalls.push({
        type: "tool_call",
          ...(slot.toolSpec?.maxOutputBytes !== undefined ? { maxOutputBytes: slot.toolSpec.maxOutputBytes } : {}),
        callKey: slot.identity.callKey,
        providerCallId: slot.identity.providerCallId,
        sourceIndex: slot.sourceIndex,
        name: slot.toolName,
        args: slot.readyInvocation?.args ?? fallbackArgs,
        argsDigest: slot.readyInvocation?.argsDigest ?? sha256Hex(slot.argsBuffer),
        effectIdempotencyKey: `${this.ctx.runId}:${slot.identity.callKey}`,
        ...(slot.isMetaBatchWrapper ? { isMetaWrapper: true } : {}),
        ...(slot.repairedFromText ? { repairedFromText: true } : {}),
      });
    }
    return { toolCalls, invalidCallErrors, hasNonPureReadCalls };
  }

  onToolCallDelta(sourceIndex: number, providerCallId: string, argsFragment: string): void {
    const slot = this.ensurePlaceholdersUpTo(sourceIndex);
    this.bindProviderCallId(slot, providerCallId);
    if (slot.closed) {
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

  async onToolCallEnd(sourceIndex: number, providerCallId: string): Promise<void> {
    const slot = this.ensurePlaceholdersUpTo(sourceIndex);
    this.bindProviderCallId(slot, providerCallId);
    const identity = this.ensureSlotIdentity(slot, providerCallId);
    const prevDigest = this.closedCallDigests.get(identity.callKey);
    const retransmission = slot.closed ? slot.retransmission : undefined;
    const rawArgsForDigest = retransmission ? retransmission.argsBuffer : slot.argsBuffer;
    const comparableDigest = computeComparableCallArgsDigest(rawArgsForDigest);
    if (retransmission) {
      slot.retransmission = undefined;
    }

    if (slot.closed || prevDigest !== undefined) {
      if (prevDigest === comparableDigest) {
        return;
      }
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

    this.closedCallDigests.set(identity.callKey, comparableDigest);
    slot.closed = true;

    const spec = slot.toolSpec;
    if (!spec) {
      slot.parseError = `Unknown tool "${slot.toolName ?? ""}".`;
      slot.resourcesResolved = true;
      slot.targetResources = [];
      slot.status = "ready";
      await this.evaluateDispatchableSlots();
      return;
    }

    const validated = parseAndValidateToolArgs(slot.argsBuffer, spec.schema);
    if (!validated.ok || !validated.value) {
      slot.parseError = validated.error ?? "Invalid tool arguments.";
      slot.resourcesResolved = true;
      slot.targetResources = [];
      slot.status = "ready";
      await this.evaluateDispatchableSlots();
      return;
    }

    const args = validated.value;
    const argsDigest = computeArgsDigest(args);
    const targetResources = await resolveToolTargetResources(spec, args, slot.conflictDomain);
    slot.targetResources = targetResources;
    slot.resourcesResolved = true;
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
      targetResources,
    };
    slot.status = "ready";

    await this.evaluateDispatchableSlots();
  }

  collectUnconfirmedEffects(): readonly UnconfirmedEffectRecord[] {
    const collected: UnconfirmedEffectRecord[] = [...this.nestedUnconfirmedEffects];
    for (const slot of this.orderedSlots()) {
      if (slot.unconfirmed) {
        collected.push(slot.unconfirmed);
      }
    }
    return collected;
  }

  async finalizeStep(
    cleanCompletion: boolean,
    skipReason?: string,
    isConvergenceStep = false,
  ): Promise<StepScheduleOutcome> {
    this.streamFinishedCleanly = cleanCompletion;
    for (const slot of this.orderedSlots()) {
      if (slot.closed && slot.retransmission && slot.identity) {
        this.poisonSlotForProtocolConflict(
          slot,
          `protocol_conflict: duplicate callKey "${slot.identity.callKey}" received incomplete post-close retransmission.`,
        );
        slot.retransmission = undefined;
      }
    }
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
      for (const slot of this.orderedSlots()) {
        if (slot.status === "placeholder" || slot.status === "ready") {
          slot.status = "skipped";
        }
      }
    }

    while (true) {
      if (this.externalDispatches.length > 0) {
        const batch = this.externalDispatches.splice(0);
        await Promise.allSettled(batch);
      }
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

    while (this.activeNestedInvocations.length > 0) {
      const pendingNested = this.activeNestedInvocations.splice(0);
      await Promise.allSettled(pendingNested);
    }

    const ordered = this.orderedSlots();
    const parkedApprovals: DurableParkedApprovalRecord[] = [];
    const parkedExternalJobs: DurableParkedExternalJobRecord[] = [];
    const deferredCalls: DurableParkedDependentCallRecord[] = [];
    const hasAnyParkedSlot =
      !this.fatalDispatchError &&
      ordered.some((s) => s.status === "parked_approval" || s.status === "parked_external_job");

    for (const slot of ordered) {
      if (slot.status === "settled") continue;
      if (slot.status === "parked_approval" && slot.parkedApprovalRecord) {
        if (
          this.fatalDispatchError ||
          slot.fatalError !== undefined ||
          this.terminatingAfterCall ||
          this.durabilityBlock ||
          this.ctx.abortSignal.aborted ||
          this.ctx.isDispatchFenced?.()
        ) {
          // Fall through to settle below.
        } else {
          parkedApprovals.push(slot.parkedApprovalRecord);
          continue;
        }
      }
      if (slot.status === "parked_external_job" && slot.parkedExternalJobRecord) {
        if (
          this.fatalDispatchError ||
          slot.fatalError !== undefined ||
          this.terminatingAfterCall ||
          this.durabilityBlock ||
          this.ctx.abortSignal.aborted ||
          this.ctx.isDispatchFenced?.()
        ) {
          if (!slot.identity || !slot.closed) continue;
          const jobRec = slot.parkedExternalJobRecord;
          const verifiedSafe =
            slot.acceptedJobVerifiedSafe === true || jobRec.finalCommitEpochFenced === true;
          if (!slot.unconfirmed) {
            slot.unconfirmed = {
              callKey: jobRec.callKey,
              toolName: jobRec.toolName,
              effectIdempotencyKey: jobRec.effectIdempotencyKey,
              targetResources: jobRec.targetResources,
              reason: `Accepted external job "${jobRec.jobId}" for tool "${jobRec.toolName}" remains unconfirmed without verified job outcome when step terminated before durable park.`,
            };
          }
          await this.ctx.onWriterStateUpdated?.({
            callKey: jobRec.callKey,
            jobId: jobRec.jobId,
            effectOutcome: "uncertain",
            writerLiveness: verifiedSafe ? "terminated_verified" : "alive",
            ...(jobRec.finalCommitEpochFenced !== undefined
              ? { finalCommitEpochFenced: jobRec.finalCommitEpochFenced }
              : {}),
          });
          const msg = verifiedSafe
            ? `Accepted external job "${jobRec.jobId}" writer stopped/fenced before step termination, but job outcome remains unconfirmed without external_job_result.`
            : `Accepted external job "${jobRec.jobId}" remains unconfirmed because step terminated before durable park.`;
          if (jobRec.nestedBatchContinuation) {
            await this.ctx.onNestedToolSettled?.({
              kind: "tool_settlement",
              seq: this.ctx.nextSeq(),
              callKey: jobRec.callKey,
              providerCallId: jobRec.providerCallId,
              toolName: jobRec.toolName,
              status: "uncertain",
              content: [{ type: "text", text: msg }],
              isError: true,
            });
          }
          await this.recordSlotSettlement(
            slot,
            this.buildSettlement(slot.identity, slot.toolName ?? jobRec.toolName, {
              status: "uncertain",
              content: [{ type: "text", text: msg }],
              isError: true,
            }),
          );
          continue;
        }
        parkedExternalJobs.push(slot.parkedExternalJobRecord);
        continue;
      }
      if (!slot.closed || !slot.identity) continue;
      const identity = slot.identity;
      const toolName = slot.toolName ?? "unknown";

      if (
        hasAnyParkedSlot &&
        slot.status === "ready" &&
        slot.readyInvocation &&
        !this.terminatingAfterCall &&
        !this.durabilityBlock &&
        !this.ctx.abortSignal.aborted &&
        !this.ctx.isDispatchFenced?.() &&
        cleanCompletion
      ) {
        deferredCalls.push({
          sourceIndex: slot.sourceIndex,
          callKey: slot.readyInvocation.callKey,
          providerCallId: slot.readyInvocation.providerCallId,
          toolName: slot.readyInvocation.toolName,
          args: slot.readyInvocation.args,
          argsDigest: slot.readyInvocation.argsDigest,
          effectClass: slot.readyInvocation.effectClass,
          conflictDomain: slot.readyInvocation.conflictDomain,
          targetResources: slot.readyInvocation.targetResources,
          ...(slot.isMetaBatchWrapper ? { isMetaWrapper: true } : {}),
        });
        continue;
      }

      if (slot.parseError?.startsWith("protocol_conflict:")) {
        await this.recordSlotSettlement(
          slot,
          this.buildSettlement(identity, toolName, {
            status: "error",
            content: [{ type: "text", text: slot.parseError }],
            isError: true,
            notStartedReason: "protocol_conflict",
          }),
        );
      } else if (slot.fatalError !== undefined) {
        await this.recordSlotSettlement(
          slot,
          this.buildSettlement(identity, toolName, {
            status: "error",
            content: [{ type: "text", text: slot.fatalError }],
            isError: true,
            notStartedReason: "dispatch_failed",
          }),
        );
      } else if (this.terminatingAfterCall) {
        await this.recordSlotSettlement(
          slot,
          this.buildSettlement(identity, toolName, {
            status: "cancelled",
            content: [
              {
                type: "text",
                text: "Not started because a sibling call triggered terminateAfterCall convergence.",
              },
            ],
            isError: false,
            notStartedReason: "terminated_by_peer_call",
          }),
        );
      } else if (this.durabilityBlock) {
        await this.recordSlotSettlement(
          slot,
          this.buildSettlement(identity, toolName, {
            status: "cancelled",
            content: [
              {
                type: "text",
                text: "Not started because a sibling call encountered durability_required.",
              },
            ],
            isError: true,
            notStartedReason: "durability_required",
          }),
        );
      } else if (
        (this.ctx.abortSignal.aborted ||
          this.ctx.isDispatchFenced?.() ||
          this.fatalDispatchError) &&
        cleanCompletion
      ) {
        await this.recordSlotSettlement(
          slot,
          this.buildSettlement(identity, toolName, {
            status: "cancelled",
            content: [
              {
                type: "text",
                text: this.fatalDispatchError
                  ? "Cancelled before dispatch due to sibling infrastructure error."
                  : "Cancelled before dispatch.",
              },
            ],
            isError: true,
            notStartedReason: "cancelled_before_dispatch",
          }),
        );
      } else if (!cleanCompletion) {
        const reasonCode = skipReason ?? "truncated_before_turn_end";
        await this.recordSlotSettlement(
          slot,
          this.buildSettlement(identity, toolName, {
            status: "cancelled",
            content: [
              {
                type: "text",
                text:
                  reasonCode === "budget_exceeded"
                    ? "Tool call was not started because hard budget was already exceeded on this turn."
                    : "Tool call was not executed because the model turn did not complete cleanly (truncation, content filter, or interruption shield).",
              },
            ],
            isError: isNotStartedErrorFlag(reasonCode),
            notStartedReason: reasonCode,
          }),
        );
      }
    }

    const stepCannotContinue =
      !cleanCompletion ||
      isConvergenceStep ||
      Boolean(this.fatalDispatchError) ||
      this.terminatingAfterCall ||
      Boolean(this.durabilityBlock) ||
      this.ctx.abortSignal.aborted ||
      Boolean(this.ctx.isDispatchFenced?.());
    if (stepCannotContinue && this.acceptedNonParkedJobs.length > 0) {
      for (const entry of this.acceptedNonParkedJobs) {
        const jobRec = entry.record;
        const verifiedSafe = entry.verifiedSafe || jobRec.finalCommitEpochFenced === true;
        const msg = `Accepted external job "${jobRec.jobId}" for tool "${jobRec.toolName}" remains unconfirmed because step terminated without recoverable durable park.`;
        await this.ctx.onWriterStateUpdated?.({
          callKey: jobRec.callKey,
          jobId: jobRec.jobId,
          effectOutcome: "uncertain",
          writerLiveness: verifiedSafe ? "terminated_verified" : "alive",
          ...(jobRec.finalCommitEpochFenced !== undefined
            ? { finalCommitEpochFenced: jobRec.finalCommitEpochFenced }
            : {}),
        });
        if (entry.isNested) {
          if (!this.nestedUnconfirmedEffects.some((u) => u.callKey === jobRec.callKey)) {
            this.nestedUnconfirmedEffects.push({
              callKey: jobRec.callKey,
              toolName: jobRec.toolName,
              effectIdempotencyKey: jobRec.effectIdempotencyKey,
              targetResources: jobRec.targetResources,
              reason: msg,
            });
            if (entry.parentBatchCallKey !== undefined && entry.batchItemIndex !== undefined) {
              this.nestedUnconfirmedMeta.push({
                callKey: jobRec.callKey,
                parentSlotSourceIndex: entry.slotSourceIndex,
                parentBatchCallKey: entry.parentBatchCallKey,
                batchItemIndex: entry.batchItemIndex,
                reason: msg,
              });
            }
          }
          await this.ctx.onNestedToolSettled?.({
            kind: "tool_settlement",
            seq: this.ctx.nextSeq(),
            callKey: jobRec.callKey,
            providerCallId: jobRec.providerCallId,
            toolName: jobRec.toolName,
            status: "uncertain",
            content: [{ type: "text", text: msg }],
            isError: true,
          });
        } else {
          const tSlot = this.slots.get(entry.slotSourceIndex);
          if (tSlot?.identity && tSlot.closed) {
            if (!tSlot.unconfirmed) {
              tSlot.unconfirmed = {
                callKey: jobRec.callKey,
                toolName: jobRec.toolName,
                effectIdempotencyKey: jobRec.effectIdempotencyKey,
                targetResources: jobRec.targetResources,
                reason: msg,
              };
            }
            await this.recordSlotSettlement(
              tSlot,
              this.buildSettlement(tSlot.identity, tSlot.toolName ?? jobRec.toolName, {
                status: "uncertain",
                content: [{ type: "text", text: msg }],
                isError: true,
              }),
            );
          }
        }
      }
    }

    for (const slot of ordered) {
      if (slot.isMetaBatchWrapper && slot.identity && slot.settlement) {
        const matchingNestedUncertain = this.nestedUnconfirmedMeta.filter(
          (m) => m.parentSlotSourceIndex === slot.sourceIndex,
        );
        const nestedTerm = this.nestedTriggeredTerminateSlots.get(slot.sourceIndex);
        let nextContent = slot.settlement.content;
        let nextStatus = slot.settlement.status;
        let nextIsError = slot.settlement.isError;
        if (matchingNestedUncertain.length > 0) {
          const uncertainItemsByIndex = new Map<number, string>();
          for (const m of matchingNestedUncertain) {
            uncertainItemsByIndex.set(m.batchItemIndex, m.reason);
          }
          if (slot.nestedBatchResults) {
            const upgraded = applyUncertainOverridesToBatchResults(
              slot.nestedBatchResults,
              uncertainItemsByIndex,
            );
            slot.nestedBatchResults = upgraded;
            nextContent = summarizeNestedBatchResults(upgraded).content;
          }
          nextStatus = "uncertain";
          nextIsError = true;
        }
        const needsTerminateStamp =
          nestedTerm !== undefined && slot.settlement.triggeredTerminateAfterCall !== true;
        if (
          nextStatus !== slot.settlement.status ||
          nextContent !== slot.settlement.content ||
          slot.settlement.isMetaWrapper !== true ||
          needsTerminateStamp
        ) {
          await this.recordSlotSettlement(
            slot,
            this.buildSettlement(slot.identity, slot.toolName ?? slot.settlement.toolName, {
              status: nextStatus,
              content: nextContent,
              isError: nextIsError,
              isMetaWrapper: true,
              ...(nestedTerm
                ? {
                    triggeredTerminateAfterCall: true,
                    ...(nestedTerm.failed ? { terminateCallFailed: true } : {}),
                  }
                : slot.settlement.triggeredTerminateAfterCall
                  ? {
                      triggeredTerminateAfterCall: true,
                      ...(slot.settlement.terminateCallFailed ? { terminateCallFailed: true } : {}),
                    }
                  : {}),
            }),
          );
        }
      }
    }

    const toolCalls: ToolCallItem[] = [];
    const settlements: ToolSettlementItem[] = [];
    const unconfirmedEffects: UnconfirmedEffectRecord[] = [...this.nestedUnconfirmedEffects];
    for (const slot of ordered) {
      if (!slot.closed || !slot.identity || !slot.toolName) {
        continue;
      }
      if (
        slot.settlement ||
        slot.status === "parked_approval" ||
        slot.status === "parked_external_job" ||
        deferredCalls.some((d) => d.callKey === slot.identity?.callKey)
      ) {
        toolCalls.push({
          type: "tool_call",
          ...(slot.toolSpec?.maxOutputBytes !== undefined ? { maxOutputBytes: slot.toolSpec.maxOutputBytes } : {}),
          callKey: slot.identity.callKey,
          providerCallId: slot.identity.providerCallId,
          sourceIndex: slot.sourceIndex,
          name: slot.toolName,
          args: slot.readyInvocation?.args ?? {},
          argsDigest: slot.readyInvocation?.argsDigest ?? sha256Hex(slot.argsBuffer),
          effectIdempotencyKey: `${this.ctx.runId}:${slot.identity.callKey}`,
          ...(slot.isMetaBatchWrapper ? { isMetaWrapper: true } : {}),
          ...(slot.repairedFromText ? { repairedFromText: true } : {}),
        });
      }
      if (slot.settlement) {
        settlements.push(slot.settlement);
      }
      if (slot.unconfirmed) {
        unconfirmedEffects.push(slot.unconfirmed);
      }
    }

    return {
      toolCalls,
      settlements,
      unconfirmedEffects,
      terminateAfterCallTriggered: this.terminatingAfterCall,
      terminateCallFailed: this.terminateCallFailed,
      ...(this.hardBudgetExceededObserved ? { hardBudgetExceeded: true } : {}),
      ...(this.durabilityBlock ? { durabilityRequired: this.durabilityBlock } : {}),
      ...(this.parkedApproval ? { parkedApprovalTicket: this.parkedApproval } : {}),
      ...(parkedApprovals.length > 0 ? { parkedApprovals } : {}),
      ...(parkedExternalJobs.length > 0 ? { parkedExternalJobs } : {}),
      ...(deferredCalls.length > 0 ? { deferredCalls } : {}),
      ...(this.fatalDispatchError ? { fatalDispatchError: this.fatalDispatchError.error } : {}),
      ...(!stepCannotContinue && this.acceptedNonParkedJobs.length > 0
        ? {
            unparkedAcceptedJobs: this.acceptedNonParkedJobs.map((e) => ({
              record: e.record,
              verifiedSafe: e.verifiedSafe,
              ...(e.provisionalNestedSettlement
                ? { provisionalNestedSettlement: e.provisionalNestedSettlement }
                : {}),
              ...(e.parentBatchCallKey !== undefined
                ? {
                    parentBatchCallKey: e.parentBatchCallKey,
                    parentBatchResults: this.slots.get(e.slotSourceIndex)?.nestedBatchResults,
                  }
                : {}),
              ...(e.batchItemIndex !== undefined ? { batchItemIndex: e.batchItemIndex } : {}),
            })),
          }
        : {}),
    };
  }

  private ensurePlaceholdersUpTo(sourceIndex: number): ScheduledSlotState {
    for (let i = 0; i <= sourceIndex; i++) {
      if (!this.slots.has(i)) {
        this.slots.set(i, {
          sourceIndex: i,
          isMetaTool: false,
          isMetaBatchWrapper: false,
          argsBuffer: "",
          closed: false,
          effectClass: "external",
          conflictDomain: "*",
          resourcesResolved: false,
          targetResources: ["domain:*:*"],
          status: "placeholder",
          executionStarted: false,
          nextNestedItemIndex: 0,
        });
      }
    }
    return this.slots.get(sourceIndex)!;
  }

  private ensureSlotIdentity(slot: ScheduledSlotState, providerCallId: string): SlotIdentity {
    if (!slot.identity) {
      slot.identity = {
        providerCallId,
        callKey: `${this.ctx.attemptId}:${providerCallId || String(slot.sourceIndex)}`,
      };
    }
    return slot.identity;
  }

  private orderedSlots(): ScheduledSlotState[] {
    return [...this.slots.values()].sort((a, b) => a.sourceIndex - b.sourceIndex);
  }

  private poisonSlotForProtocolConflict(slot: ScheduledSlotState, message: string): void {
    slot.closed = true;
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
    if (!this.durabilityBlock) {
      this.durabilityBlock = { reason, callKey };
    }
    this.abortUnstartedSiblingSlots(
      triggerSourceIndex,
      new DOMException(`Aborted due to sibling durability_required (${reason})`, "AbortError"),
    );
  }

  private abortUnstartedSiblingSlots(triggerSourceIndex: number, reason: Error): void {
    for (const other of this.slots.values()) {
      if (other.sourceIndex === triggerSourceIndex) continue;
      if (other.status === "placeholder" || other.status === "ready") {
        other.status = "skipped";
      }
      if (!other.executionStarted) {
        other.slotAbort?.abort(reason);
      }
    }
  }

  private abortSiblingSlots(triggerSourceIndex: number, reason: Error): void {
    for (const other of this.slots.values()) {
      if (other.sourceIndex === triggerSourceIndex) continue;
      if (other.status === "placeholder" || other.status === "ready") {
        other.status = "skipped";
      }
      other.slotAbort?.abort(reason);
    }
  }

  private armPendingCancelWakeup(): void {
    if (this.pendingCancelWakeupArmed || !this.ctx.waitForPendingCancel) return;
    this.pendingCancelWakeupArmed = true;
    let settledWithRejection = false;
    const p = Promise.resolve()
      .then(() => this.ctx.waitForPendingCancel!())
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

    for (const slot of ordered) {
      if (slot.status !== "ready") continue;

      if (slot.parseError || !slot.readyInvocation) {
        if (!this.streamFinishedCleanly || !slot.identity) continue;
        await this.recordSlotSettlement(
          slot,
          this.buildSettlement(slot.identity, slot.toolName ?? "unknown", {
            status: "error",
            content: [{ type: "text", text: slot.parseError ?? "Invalid tool invocation." }],
            isError: true,
          }),
        );
        launched += 1;
        continue;
      }

      const invocation = slot.readyInvocation;
      const isPureRead = invocation.effectClass === "pure_read";
      if (!isPureRead && !this.streamFinishedCleanly) {
        continue;
      }

      if (this.isBlockedByPredecessor(slot, ordered)) {
        continue;
      }

      if (this.launchedCallKeys.has(invocation.callKey)) {
        continue;
      }
      this.launchedCallKeys.add(invocation.callKey);
      slot.status = "running";
      launched += 1;
      const runPromise = this.dispatchSlot(slot, invocation);
      slot.promise = runPromise;
      this.externalDispatches.push(runPromise);
    }

    return launched;
  }

  private isBlockedByPredecessor(
    target: ScheduledSlotState,
    ordered: readonly ScheduledSlotState[],
  ): boolean {
    for (const prev of ordered) {
      if (prev.sourceIndex >= target.sourceIndex) break;
      if (prev.status === "settled" || prev.status === "skipped") {
        if (
          prev.settlement?.status === "uncertain" &&
          prev.effectClass !== "pure_read" &&
          resourceKeySetsOverlap(prev.targetResources, target.targetResources)
        ) {
          return true;
        }
        continue;
      }
      if (prev.effectClass === "pure_read" && target.effectClass === "pure_read") {
        continue;
      }
      if (!prev.resourcesResolved) {
        if (
          prev.conflictDomain !== "*" &&
          target.conflictDomain !== "*" &&
          prev.conflictDomain !== target.conflictDomain
        ) {
          continue;
        }
        return true;
      }
      if (resourceKeySetsOverlap(prev.targetResources, target.targetResources)) {
        return true;
      }
    }
    return false;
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
        await this.ctx.waitForPendingCancel!();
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

  private async evaluateStageGateAfterPendingCancel(
    spec: EngineToolSpec,
    isMetaTool: boolean,
    abortSignal: AbortSignal,
    isNested: boolean,
    revocationContext: "before_authorize" | "on_acquire" | "before_execution",
    approvalTicket?: ApprovalTicketSpec,
  ): Promise<StageGateResult> {
    await this.waitWhileCancelPending(abortSignal);
    return this.evaluateStageGate(
      spec,
      isMetaTool,
      abortSignal,
      isNested,
      revocationContext,
      approvalTicket,
    );
  }

  private evaluateStageGate(
    spec: EngineToolSpec,
    isMetaTool: boolean,
    abortSignal: AbortSignal,
    isNested: boolean,
    revocationContext: "before_authorize" | "on_acquire" | "before_execution",
    approvalTicket?: ApprovalTicketSpec,
  ): StageGateResult {
    if (
      this.terminatingAfterCall ||
      this.durabilityBlock ||
      abortSignal.aborted ||
      this.ctx.isDispatchFenced?.()
    ) {
      return {
        blocked: true,
        status: "cancelled",
        notStartedReason: this.terminatingAfterCall
          ? "terminated_by_peer_call"
          : this.durabilityBlock
            ? "durability_required"
            : "cancelled_before_dispatch",
        text: this.durabilityBlock
          ? isNested
            ? "Nested tool not started because a sibling call encountered durability_required."
            : "Not started because a sibling call encountered durability_required."
          : isNested
            ? "Nested tool cancelled before dispatch."
            : "Cancelled before tool execution started.",
      };
    }
    if (this.ctx.isToolRevoked?.(spec.name)) {
      const suffix =
        revocationContext === "on_acquire"
          ? " on acquire"
          : revocationContext === "before_execution"
            ? " before execution"
            : "";
      return {
        blocked: true,
        status: "denied",
        notStartedReason: "permission_revoked",
        text: `Permission revoked for tool "${spec.name}"${suffix}.`,
      };
    }
    if (!isMetaTool && this.ctx.getLiveToolSpec) {
      const liveCheck = checkLiveCatalogSpecUnchanged(
        spec,
        this.ctx.getLiveToolSpec(spec.name),
        isMetaTool,
      );
      if (!liveCheck.ok) {
        return {
          blocked: true,
          status: "denied",
          notStartedReason: liveCheck.code,
          text: liveCheck.reason,
        };
      }
    }
    if (isApprovalTicketExpired(approvalTicket)) {
      return {
        blocked: true,
        status: "cancelled",
        notStartedReason: "approval_expired",
        text: `Approval request "${approvalTicket!.requestId}" expired before execution.`,
      };
    }
    if ((spec.effectClass ?? "external") !== "pure_read" && this.ctx.isHardBudgetExceeded?.()) {
      this.hardBudgetExceededObserved = true;
      return {
        blocked: true,
        status: "cancelled",
        notStartedReason: "budget_exceeded",
        text: isNested
          ? "Nested tool call was not started because hard budget was already exceeded."
          : "Tool call was not started because hard budget was already exceeded.",
      };
    }
    if (!this.ctx.admitStart) {
      const error = ExecutionStartRefusedError.unavailable();
      return { blocked: true, status: error.status, notStartedReason: error.reason, text: error.message };
    }
    return { blocked: false };
  }

  private async dispatchSlot(
    slot: ScheduledSlotState,
    invocation: ValidatedToolInvocation,
  ): Promise<void> {
    const slotAbort = new AbortController();
    slot.slotAbort = slotAbort;
    const forwardParentAbort = (): void => slotAbort.abort(this.ctx.abortSignal.reason);
    this.ctx.abortSignal.addEventListener("abort", forwardParentAbort, { once: true });
    if (this.ctx.abortSignal.aborted) {
      slotAbort.abort(this.ctx.abortSignal.reason);
    }

    const delegation=this.bindNestedCalls(slot);

    try {
      const isMetaBatchWrapper = slot.isMetaBatchWrapper;
      await this.executeValidatedInvocation(invocation, {
        isNested: false,
        sourceIndex: slot.sourceIndex,
        abortSignal: slotAbort.signal,
        execSlots: isMetaBatchWrapper ? undefined : this.ctx.slotLimiter,
        parentDelegation: delegation,
        acquireResourceLock: !isMetaBatchWrapper,
        isMetaBatchWrapper,
        onApprovalParked: async (ticket, record) => {
          slot.status = "parked_approval";
          slot.parkedTicket = ticket;
          if (record) {
            slot.parkedApprovalRecord = record;
          }
        },
        onExternalJobParked: async (record, verifiedSafe) => {
          slot.status = "parked_external_job";
          slot.parkedExternalJobRecord = record;
          slot.acceptedJobVerifiedSafe = verifiedSafe === true;
        },
        onNestedBatchResults: (results) => {
          slot.nestedBatchResults = results;
        },
        onApprovalResumed: () => {
          slot.status = "running";
        },
        onNoApprovalWaiter: async () => undefined,
        onAfterEarlyExit: async () => {
          await this.evaluateDispatchableSlots();
        },
        onExecutionStarted: () => {
          slot.executionStarted = true;
        },
        onUnconfirmedEffect: (record) => {
          slot.unconfirmed = record;
        },
        recordSettlement: (settlement) => this.recordSlotSettlement(slot, settlement),
        onAfterUnlock: async () => {
          if (!this.terminatingAfterCall && !this.durabilityBlock) {
            await this.evaluateDispatchableSlots();
          }
        },
      });
    } catch (err) {
      slot.fatalError = err instanceof Error ? err.message : String(err);
      if (!this.fatalDispatchError) {
        this.fatalDispatchError = { error: err };
      }
      this.abortUnstartedSiblingSlots(
        slot.sourceIndex,
        err instanceof Error ? err : new Error(String(err)),
      );
    } finally {
      this.ctx.abortSignal.removeEventListener("abort", forwardParentAbort);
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
          ),
        ),
    };
  }

  private async invokeNestedToolWithParkFromSlot(
    parentSlot: Pick<ScheduledSlotState,"sourceIndex"|"identity"|"nextNestedItemIndex">,
    toolName: string,
    rawArgs: Readonly<Record<string, unknown>>,
    parentAbortSignal: AbortSignal,
    execSlots: ExecutionSlotLimiter,
    parentDataLease?: ResourceLockLease,
    observe?: NestedRecoveryObserver,
  ): Promise<NestedToolInvocationOutcome> {
    const nestedIndex = parentSlot.nextNestedItemIndex++;
    const parentIdentity = parentSlot.identity ?? {
      callKey: `${this.ctx.attemptId}:${parentSlot.sourceIndex}`,
      providerCallId: String(parentSlot.sourceIndex),
    };
    const identity: SlotIdentity = {
      callKey: `${parentIdentity.callKey}:nested:${nestedIndex}`,
      providerCallId: `${parentIdentity.providerCallId}:nested:${nestedIndex}`,
    };

    const prior = observe?.recover?.(identity, toolName, rawArgs);
    if (prior) return prior;

    const emitNestedSettlement = async (
      settlement: ToolSettlementItem,
    ): Promise<NestedToolInvocationOutcome> => {
      await this.ctx.onNestedToolSettled?.(settlement);
      return { kind: "settled", settlement };
    };

    await this.waitWhileCancelPending(parentAbortSignal);
    if (
      this.terminatingAfterCall ||
      this.durabilityBlock ||
      parentAbortSignal.aborted ||
      this.ctx.isDispatchFenced?.()
    ) {
      const reason = this.terminatingAfterCall
        ? "terminated_by_peer_call"
        : this.durabilityBlock
          ? "durability_required"
          : "cancelled_before_dispatch";
      return emitNestedSettlement(
        this.buildSettlement(identity, toolName, {
          status: "cancelled",
          content: [{ type: "text", text: "Nested tool cancelled before dispatch." }],
          isError: isNotStartedErrorFlag(reason),
          notStartedReason: reason,
        }),
      );
    }

    const spec = this.ctx.catalogByName.get(toolName);
    if (!spec || this.ctx.metaToolNames?.has(toolName)) {
      return emitNestedSettlement(
        this.buildSettlement(identity, toolName, {
          status: "error",
          content: [{ type: "text", text: `Unknown or unavailable nested tool "${toolName}".` }],
          isError: true,
          notStartedReason: "tool_removed",
        }),
      );
    }

    const validated = validateToolArgsObject(rawArgs, spec.schema);
    if (!validated.ok || !validated.value) {
      return emitNestedSettlement(
        this.buildSettlement(identity, spec.name, {
          status: "error",
          content: [{ type: "text", text: validated.error ?? "Invalid nested tool arguments." }],
          isError: true,
        }),
      );
    }

    const args = validated.value;
    const argsDigest = computeArgsDigest(args);
    const effectClass = spec.effectClass ?? "external";
    const conflictDomain = spec.conflictDomain ?? "*";
    const targetResources = await resolveToolTargetResources(spec, args, conflictDomain);

    const invocation: ValidatedToolInvocation = {
      callKey: identity.callKey,
      providerCallId: identity.providerCallId,
      toolName: spec.name,
      toolSpec: spec,
      isMetaTool: false,
      args,
      argsDigest,
      effectClass,
      conflictDomain,
      targetResources,
    };

    let recorded: ToolSettlementItem | undefined;
    let nestedParked:
      | Exclude<NestedToolInvocationOutcome, { readonly kind: "settled" }>
      | undefined;
    const settled = await this.executeValidatedInvocation(invocation, {
      isNested: true,
      sourceIndex: parentSlot.sourceIndex,
      parentBatchCallKey: parentIdentity.callKey,
      batchItemIndex: nestedIndex,
      abortSignal: parentAbortSignal,
      execSlots,
      parentDataLease,
      acquireResourceLock: true,
      isMetaBatchWrapper: false,
      onNestedPark: (parked) => {
        nestedParked = parked;
      },
      onNoApprovalWaiter: async (ticket) => {
        const s = this.buildSettlement(identity, spec.name, {
          status: "denied",
          content: [{ type: "text", text: `Requires approval (${ticket.requestId})` }],
          isError: true,
          notStartedReason: "approval_required",
        });
        await this.ctx.onNestedToolSettled?.(s);
        return s;
      },
      onUnconfirmedEffect: (record) => {
        observe?.unconfirmed(record);
        this.nestedUnconfirmedEffects.push(record);
        this.nestedUnconfirmedMeta.push({
          callKey: record.callKey,
          parentSlotSourceIndex: parentSlot.sourceIndex,
          parentBatchCallKey: parentIdentity.callKey,
          batchItemIndex: nestedIndex,
          reason: record.reason,
        });
      },
      recordSettlement: async (settlement) => {
        recorded = settlement;
        observe?.settled(settlement);
        const deferredEntry = this.acceptedNonParkedJobs.find(
          (e) => e.isNested && e.record.callKey === settlement.callKey,
        );
        if (deferredEntry) {
          deferredEntry.provisionalNestedSettlement = settlement;
          return;
        }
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
    let targetResources = invocation.targetResources;
    const identity: SlotIdentity = { callKey, providerCallId };
    const effectIdempotencyKey = `${this.ctx.runId}:${callKey}`;

    const settle = async (
      fields: Omit<ToolSettlementItem, "kind" | "seq" | "callKey" | "providerCallId" | "toolName">,
    ): Promise<ToolSettlementItem> => {
      const settlement = this.buildSettlement(identity, spec.name, {
        ...(mode.isMetaBatchWrapper ? { isMetaWrapper: true } : {}),
        ...fields,
      });
      await mode.recordSettlement(settlement);
      return settlement;
    };

    if (
      !this.ctx.isDurableJournal &&
      (spec.durabilityRequirement === "durable_journal_required" ||
        spec.executionMode === "background_job")
    ) {
      const reason: DurabilityRequiredReason =
        spec.executionMode === "background_job"
          ? "background_handoff"
          : "non_replayable_durable_write";
      this.triggerDurabilityBlock(mode.sourceIndex, reason, callKey);
      return settle({
        status: "denied",
        content: [{ type: "text", text: new DurabilityRequiredError(reason, callKey).message }],
        isError: true,
        notStartedReason: "durability_required",
      });
    }

    const preAuthGate = await this.evaluateStageGateAfterPendingCancel(
      spec,
      isMetaTool,
      mode.abortSignal,
      mode.isNested,
      "before_authorize",
    );
    if (preAuthGate.blocked) {
      const s = await settle({
        status: preAuthGate.status,
        content: [{ type: "text", text: preAuthGate.text }],
        isError: isNotStartedErrorFlag(preAuthGate.notStartedReason),
        notStartedReason: preAuthGate.notStartedReason,
      });
      await mode.onAfterEarlyExit?.();
      return s;
    }

    let authDecision: PolicyDecision;
    try {
      authDecision = await this.ctx.policyGate.authorize({
        runId: this.ctx.runId,
        callKey,
        toolName: spec.name,
        toolVersion: spec.version,
        effectClass,
        conflictDomain,
        targetResources,
        args,
        argsDigest,
        writerEpoch: this.ctx.writerEpoch,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const s = await settle({
        status: "denied",
        content: [{ type: "text", text: `Policy gate error: ${msg}` }],
        isError: true,
        notStartedReason: "policy_gate_error",
      });
      await mode.onAfterEarlyExit?.();
      return s;
    }

    if (authDecision.decision === "deny") {
      const s = await settle({
        status: "denied",
        content: [{ type: "text", text: `Permission denied: ${authDecision.reason}` }],
        isError: true,
        notStartedReason: "policy_denied",
      });
      await mode.onAfterEarlyExit?.();
      return s;
    }

    let approvedTicket: ApprovalTicketSpec | undefined;
    let approvalWasEdited = false;
    let editedTerminateAfterCall = false;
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

      const boundTicket = await bindInspectedResourceVersionToTicket(
        spec,
        args,
        authDecision.ticket,
      );
      expectedResourceVersion = boundTicket.expectedResourceVersion;

      const earlyOutcome = await this.ctx.tryConsumeBufferedApproval?.(boundTicket.requestId);
      if (earlyOutcome) {
        await this.ctx.onApprovalRequested?.(boundTicket);
        if (earlyOutcome.decision !== "approved") {
          const isDenied = earlyOutcome.decision === "denied";
          const notStartedReason = isDenied
            ? "approval_denied"
            : earlyOutcome.decision === "expired"
              ? "approval_expired"
              : this.terminatingAfterCall
                ? "terminated_by_peer_call"
                : "cancelled_before_dispatch";
          const s = await settle({
            status: isDenied ? "denied" : "cancelled",
            content: [
              {
                type: "text",
                text:
                  earlyOutcome.reason ??
                  (isDenied
                    ? `Approval request "${boundTicket.requestId}" was denied.`
                    : `Approval request "${boundTicket.requestId}" did not approve execution.`),
              },
            ],
            isError: isNotStartedErrorFlag(notStartedReason),
            notStartedReason,
          });
          await mode.onAfterEarlyExit?.();
          return s;
        }
        approvedTicket = boundTicket;
        const postEarlyApprovalGate = await this.evaluateStageGateAfterPendingCancel(
          spec,
          isMetaTool,
          mode.abortSignal,
          mode.isNested,
          "before_authorize",
          approvedTicket,
        );
        if (postEarlyApprovalGate.blocked) {
          const s = await settle({
            status: postEarlyApprovalGate.status,
            content: [{ type: "text", text: postEarlyApprovalGate.text }],
            isError: isNotStartedErrorFlag(postEarlyApprovalGate.notStartedReason),
            notStartedReason: postEarlyApprovalGate.notStartedReason,
          });
          await mode.onAfterEarlyExit?.();
          return s;
        }
        if (earlyOutcome.editedArgs !== undefined) {
          approvalWasEdited = true;
          const revalidated = await revalidateEditedApprovalArgs({
            runId: this.ctx.runId,
            callKey,
            writerEpoch: this.ctx.writerEpoch,
            spec,
            editedArgs: earlyOutcome.editedArgs,
            conflictDomain,
            effectClass,
            policyGate: this.ctx.policyGate,
            approvedTicket,
            isDurableJournal: this.ctx.isDurableJournal,
            previousTargetResources: targetResources,
            previousExpectedResourceVersion: expectedResourceVersion,
          });
          if (!revalidated.ok) {
            const s = await settle({
              status: revalidated.status,
              content: [{ type: "text", text: revalidated.text }],
              isError: true,
              notStartedReason: revalidated.notStartedReason,
            });
            await mode.onAfterEarlyExit?.();
            return s;
          }
          args = revalidated.args;
          argsDigest = revalidated.argsDigest;
          targetResources = revalidated.targetResources;
          expectedResourceVersion = revalidated.expectedResourceVersion;
          approvedTicket = revalidated.refreshedApprovedTicket ?? approvedTicket;
          if (revalidated.terminateAfterCall) {
            editedTerminateAfterCall = true;
          }
        }
      } else if (this.ctx.releaseStackOnDurablePark && this.ctx.isDurableJournal) {
        const parkedRecord: DurableParkedApprovalRecord = {
          sourceIndex: mode.sourceIndex,
          callKey,
          providerCallId,
          toolName: spec.name,
          ...(spec.version !== undefined ? { toolVersion: spec.version } : {}),
          args,
          argsDigest,
          effectClass,
          conflictDomain,
          targetResources,
          ticket: boundTicket,
          ...(mode.isMetaBatchWrapper ? { isMetaWrapper: true } : {}),
        };
        this.parkedApproval = boundTicket;
        if (mode.isNested) {
          await this.ctx.onApprovalRequested?.(boundTicket);
          mode.onNestedPark?.({
            kind: "parked_approval",
            ticket: boundTicket,
            record: parkedRecord,
          });
          return undefined;
        }
        await mode.onApprovalParked?.(boundTicket, parkedRecord);
        await this.ctx.onApprovalRequested?.(boundTicket);
        await mode.onAfterEarlyExit?.();
        return undefined;
      } else {
        this.parkedApproval = boundTicket;
        await mode.onApprovalParked?.(boundTicket);
        await this.ctx.onApprovalRequested?.(boundTicket);
        await this.ctx.onRunParked?.({
          reason: "awaiting_approval",
          requestIdOrJobId: boundTicket.requestId,
        });
        await mode.onAfterEarlyExit?.();

        if (!this.ctx.waitForApprovalDecision) {
          return mode.onNoApprovalWaiter(boundTicket);
        }

        const approvalOutcome = await this.ctx.waitForApprovalDecision(
          boundTicket,
          mode.abortSignal,
        );
        if (approvalOutcome.decision !== "approved") {
          const isDenied = approvalOutcome.decision === "denied";
          const notStartedReason = isDenied
            ? "approval_denied"
            : approvalOutcome.decision === "expired"
              ? "approval_expired"
              : this.terminatingAfterCall
                ? "terminated_by_peer_call"
                : this.durabilityBlock
                  ? "durability_required"
                  : "cancelled_before_dispatch";
          const s = await settle({
            status: isDenied ? "denied" : "cancelled",
            content: [
              {
                type: "text",
                text:
                  approvalOutcome.reason ??
                  (isDenied
                    ? `Approval request "${boundTicket.requestId}" was denied.`
                    : approvalOutcome.decision === "expired"
                      ? `Approval request "${boundTicket.requestId}" expired before decision.`
                      : `Approval request "${boundTicket.requestId}" was cancelled.`),
              },
            ],
            isError: isNotStartedErrorFlag(notStartedReason),
            notStartedReason,
          });
          await mode.onAfterEarlyExit?.();
          return s;
        }

        approvedTicket = boundTicket;
        const postWaitApprovalGate = await this.evaluateStageGateAfterPendingCancel(
          spec,
          isMetaTool,
          mode.abortSignal,
          mode.isNested,
          "before_authorize",
          approvedTicket,
        );
        if (postWaitApprovalGate.blocked) {
          const s = await settle({
            status: postWaitApprovalGate.status,
            content: [{ type: "text", text: postWaitApprovalGate.text }],
            isError: isNotStartedErrorFlag(postWaitApprovalGate.notStartedReason),
            notStartedReason: postWaitApprovalGate.notStartedReason,
          });
          await mode.onAfterEarlyExit?.();
          return s;
        }
        if (approvalOutcome.editedArgs !== undefined) {
          approvalWasEdited = true;
          const revalidated = await revalidateEditedApprovalArgs({
            runId: this.ctx.runId,
            callKey,
            writerEpoch: this.ctx.writerEpoch,
            spec,
            editedArgs: approvalOutcome.editedArgs,
            conflictDomain,
            effectClass,
            policyGate: this.ctx.policyGate,
            approvedTicket,
            isDurableJournal: this.ctx.isDurableJournal,
            previousTargetResources: targetResources,
            previousExpectedResourceVersion: expectedResourceVersion,
          });
          if (!revalidated.ok) {
            const s = await settle({
              status: revalidated.status,
              content: [{ type: "text", text: revalidated.text }],
              isError: true,
              notStartedReason: revalidated.notStartedReason,
            });
            await mode.onAfterEarlyExit?.();
            return s;
          }
          args = revalidated.args;
          argsDigest = revalidated.argsDigest;
          targetResources = revalidated.targetResources;
          expectedResourceVersion = revalidated.expectedResourceVersion;
          approvedTicket = revalidated.refreshedApprovedTicket ?? approvedTicket;
          if (revalidated.terminateAfterCall) {
            editedTerminateAfterCall = true;
          }
        }
        mode.onApprovalResumed?.();
      }
    }

    let terminateAfterCall =
      editedTerminateAfterCall ||
      (authDecision.decision === "allow" &&
        authDecision.terminateAfterCall === true &&
        effectClass !== "pure_read");

    type SettlementFields = Omit<
      ToolSettlementItem,
      "kind" | "seq" | "callKey" | "providerCallId" | "toolName"
    >;
    let releaseExecSlot: (() => void) | undefined;
    let lockLease: ResourceLockLease | undefined;
    let lockReleased = false;
    let localWriterMarked = false;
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
    let requestingStart = false;

    try {
      let pendingSettlementFields: SettlementFields | undefined;
      let pendingParkedJobId: string | undefined;
      let acceptedNonParkedRecord: DurableParkedExternalJobRecord | undefined;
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
      let writerStateUpdateToPersist:
        | {
            readonly callKey: string;
            readonly jobId?: string;
            readonly effectOutcome?: "pending" | "committed" | "failed" | "uncertain";
            readonly writerLiveness?: "alive" | "terminated_verified";
            readonly finalCommitEpochFenced?: boolean;
            readonly settledSnapshot?: ToolSettlementItem;
          }
        | undefined;
      let triggerTerminateAfterCall = false;
      let markTerminateFailed = false;

      try {
        if (mode.acquireResourceLock && this.ctx.ensureDomainLocksReconstructed) {
          await this.ctx.ensureDomainLocksReconstructed(conflictDomain);
        }
        if (mode.acquireResourceLock) {
          if (mode.parentDataLease && (mode.parentDataLease.mode === "write" || effectClass !== "pure_read") &&
              resourceKeySetsOverlap(mode.parentDataLease.keys, targetResources)) {
            throw new ExecutionStartRefusedError("parent_resource_conflict","denied","The parent invocation holds a conflicting resource.");
          }
          lockLease = await this.ctx.lockCoordinator.acquire(
            targetResources,
            effectClass === "pure_read" ? "read" : "write",
            mode.abortSignal,
            { parentLease: mode.parentDataLease, ...(mode.execSlots ? {execution: {slots:mode.execSlots,granted:(release)=>{releaseExecSlot=release;}}} : {}) },
          );
          if (mode.execSlots && !releaseExecSlot) throw new ExecutionStartRefusedError("execution_slot_unavailable","denied",
            "The resource coordinator did not grant execution capacity.");
        } else if (mode.execSlots) {
          releaseExecSlot = await mode.execSlots.acquire(mode.abortSignal);
        }

        const postAcquireGate = await this.evaluateStageGateAfterPendingCancel(
          spec,
          isMetaTool,
          mode.abortSignal,
          mode.isNested,
          "on_acquire",
          approvedTicket,
        );
        if (postAcquireGate.blocked) {
          pendingSettlementFields = {
            status: postAcquireGate.status,
            content: [{ type: "text", text: postAcquireGate.text }],
            isError: isNotStartedErrorFlag(postAcquireGate.notStartedReason),
            notStartedReason: postAcquireGate.notStartedReason,
          };
        }

        if (!pendingSettlementFields) {
          const postAcquirePolicy = await evaluatePostAcquirePolicy({
            mode: approvedTicket
              ? {
                  kind: "post_approval_acquire",
                  approvedTicket,
                  wasEdited: approvalWasEdited,
                  isDurableJournal: this.ctx.isDurableJournal,
                }
              : { kind: "post_allow_acquire" },
            runId: this.ctx.runId,
            callKey,
            writerEpoch: this.ctx.writerEpoch,
            toolName: spec.name,
            toolVersion: spec.version,
            effectClass,
            conflictDomain,
            targetResources,
            args,
            argsDigest,
            expectedResourceVersion,
            priorTerminateAfterCall: terminateAfterCall,
            policyGate: this.ctx.policyGate,
          });
          if (!postAcquirePolicy.ok) {
            if (postAcquirePolicy.kind === "denied") {
              pendingSettlementFields = {
                status: postAcquirePolicy.status,
                content: [{ type: "text", text: postAcquirePolicy.text }],
                isError: true,
                notStartedReason: postAcquirePolicy.notStartedReason,
              };
            }
          } else {
            terminateAfterCall = postAcquirePolicy.terminateAfterCall;
            expectedResourceVersion = postAcquirePolicy.expectedResourceVersion;
            if (postAcquirePolicy.effectiveApprovalTicket) {
              approvedTicket = postAcquirePolicy.effectiveApprovalTicket;
            }
          }
        }

        if (!pendingSettlementFields) {
          const preDispatchGate = await this.waitPendingCancelThenEvaluateGate(
            spec,
            isMetaTool,
            mode.abortSignal,
            mode.isNested,
            approvedTicket,
          );
          if (preDispatchGate.blocked) {
            pendingSettlementFields = {
              status: preDispatchGate.status,
              content: [{ type: "text", text: preDispatchGate.text }],
              isError: isNotStartedErrorFlag(preDispatchGate.notStartedReason),
              notStartedReason: preDispatchGate.notStartedReason,
            };
          }
        }

        if (!pendingSettlementFields) {
          const casPrecheck = await verifyExpectedResourceVersionPrecondition(
            spec,
            effectClass,
            args,
            expectedResourceVersion,
          );
          if (!casPrecheck.ok) {
            pendingSettlementFields = {
              status: casPrecheck.status,
              content: [{ type: "text", text: casPrecheck.text }],
              isError: true,
              notStartedReason: casPrecheck.notStartedReason,
            };
          }
        }

        const dispatchPermit = `permit-${this.ctx.writerEpoch}-${callKey}`;
        if (!pendingSettlementFields) {
          if (!mode.isMetaBatchWrapper && effectClass !== "pure_read") {
            localWriterMarked = true;
            this.ctx.onLocalWriterActive?.(callKey);
          }
          await this.ctx.onToolDispatched?.({
            callKey,
            providerCallId,
            sourceIndex: mode.sourceIndex,
            toolName: spec.name,
            ...(spec.version !== undefined ? { toolVersion: spec.version } : {}),
            ...(mode.isMetaBatchWrapper ? { isMetaWrapper: true } : {}),
            ...(terminateAfterCall ? { terminateAfterCall: true } : {}),
            effectClass,
            targetResources,
            effectIdempotencyKey,
            args,
            argsDigest,
            conflictDomain,
            ...(expectedResourceVersion !== undefined ? { expectedResourceVersion } : {}),
            dispatchPermit,
            abortSignal: mode.abortSignal,
            shouldAbort: () =>
              this.evaluateStageGate(
                spec,
                isMetaTool,
                mode.abortSignal,
                mode.isNested,
                "before_execution",
                approvedTicket,
              ).blocked,
          });
        }

        if (!pendingSettlementFields) {
          let syncGate = this.evaluateStageGate(
            spec,
            isMetaTool,
            mode.abortSignal,
            mode.isNested,
            "before_execution",
            approvedTicket,
          );
          while (!syncGate.blocked && this.ctx.isCancelPending?.()) {
            syncGate = await this.waitPendingCancelThenEvaluateGate(
              spec,
              isMetaTool,
              mode.abortSignal,
              mode.isNested,
              approvedTicket,
            );
            if (!syncGate.blocked) {
              syncGate = this.evaluateStageGate(
                spec,
                isMetaTool,
                mode.abortSignal,
                mode.isNested,
                "before_execution",
                approvedTicket,
              );
            }
          }
          if (syncGate.blocked) {
            if (effectClass !== "pure_read") {
              this.writerLiveness.recordLocalStoppedNoJob(callKey);
              writerStateUpdateToPersist = {
                callKey,
                effectOutcome: "failed",
                writerLiveness: "terminated_verified",
              };
            }
            pendingSettlementFields = {
              status: syncGate.status,
              content: [{ type: "text", text: syncGate.text }],
              isError: isNotStartedErrorFlag(syncGate.notStartedReason),
              notStartedReason: syncGate.notStartedReason,
            };
          } else {
            requestingStart = true;
            const outcome: ToolExecutionOutcome = await runBoundedToolExecution({
              admitStart: this.ctx.admitStart,
              checkLocalStart: () => {
                const gate = this.evaluateStageGate(spec, isMetaTool, mode.abortSignal, mode.isNested, "before_execution", approvedTicket);
                if (gate.blocked) throw new ExecutionStartRefusedError(gate.notStartedReason, gate.status, gate.text);
              },
              runId: this.ctx.runId,
              writerEpoch: this.ctx.writerEpoch,
              spec,
              args,
              callKey,
              dispatchPermit,
              effectIdempotencyKey,
              ...(expectedResourceVersion !== undefined ? { expectedResourceVersion } : {}),
              parentAbortSignal: mode.abortSignal,
              isPeerTerminating: () => this.terminatingAfterCall,
              ...(this.ctx.spillPort ? { spillPort: this.ctx.spillPort } : {}),
              isMetaBatchWrapper: mode.isMetaBatchWrapper,
              ...(this.ctx.onToolProgress ? { onToolProgress: this.ctx.onToolProgress } : {}),
              onAboutToInvoke: () => {
                toolExecuteInvoked = true;
                mode.onExecutionStarted?.();
              },
              persistPlan: this.ctx.persistBatchPlan ? (plan, incremental) => this.ctx.persistBatchPlan!(callKey, plan, incremental) : undefined,
              parentDelegation: mode.parentDelegation,
              dataLease: lockLease,
            });

            if (outcome.kind === "nested_batch") {
              if (outcome.parked) {
                nestedBatchParkedOutcome = {
                  outcome: outcome.parked.outcome,
                  priorResults: outcome.results,
                  remainingCalls: outcome.parked.remainingCalls,
                };
              } else {
                mode.onNestedBatchResults?.(outcome.results);
                const nestedTerm = this.nestedTriggeredTerminateSlots.get(mode.sourceIndex);
                const built = buildNestedBatchWrapperSettlement({
                  seq: 0,
                  callKey,
                  providerCallId,
                  batchToolName: spec.name,
                  results: outcome.results,
                  wrapperError: outcome.wrapperError,
                  wrapperTerminateAfterCall: terminateAfterCall,
                  leafTriggeredTerminate: nestedTerm !== undefined,
                  leafTerminateFailed: nestedTerm?.failed === true,
                });
                if (effectClass !== "pure_read") {
                  this.writerLiveness.recordLocalStoppedNoJob(callKey);
                  writerStateUpdateToPersist = {
                    callKey,
                    effectOutcome: built.settlement.isError ? "failed" : "committed",
                    writerLiveness: "terminated_verified",
                  };
                }
                if (terminateAfterCall) {
                  triggerTerminateAfterCall = true;
                  markTerminateFailed = built.settlement.isError;
                }
                pendingSettlementFields = {
                  status: built.settlement.status,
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
            } else if (outcome.kind === "accepted") {
              if (!this.ctx.isDurableJournal) {
                this.triggerDurabilityBlock(mode.sourceIndex, "background_handoff", callKey);
                const verifiedSafe = await this.writerLiveness.retainOrReleaseAcceptedJobLock({
                  callKey,
                  outcome,
                  releaseLockOnce,
                  hasLockLease: lockLease !== undefined,
                  tryCancel: true,
                });
                if (!verifiedSafe && lockLease) {
                  retainLockUntilWriterStops = true;
                }
                acceptedJobVerifiedSafe = verifiedSafe;
                mode.onUnconfirmedEffect({
                  callKey,
                  toolName: spec.name,
                  effectIdempotencyKey,
                  targetResources,
                  reason: `${mode.isNested ? "Nested tool" : "Tool"} "${spec.name}" returned background job handoff (${outcome.jobId}) on non-durable MemoryJournal after starting; cancellation was attempted but external effect is unconfirmed.`,
                });
                pendingSettlementFields = {
                  status: "uncertain",
                  content: [
                    {
                      type: "text",
                      text: new DurabilityRequiredError("background_handoff", callKey).message,
                    },
                  ],
                  isError: true,
                };
              } else {
                const stepAlreadyCannotContinue =
                  Boolean(this.fatalDispatchError) ||
                  this.terminatingAfterCall ||
                  Boolean(this.durabilityBlock) ||
                  mode.abortSignal.aborted ||
                  this.ctx.abortSignal.aborted ||
                  Boolean(this.ctx.isDispatchFenced?.());
                const verifiedSafe = await this.writerLiveness.retainOrReleaseAcceptedJobLock({
                  callKey,
                  outcome,
                  releaseLockOnce,
                  hasLockLease: lockLease !== undefined,
                  tryCancel: stepAlreadyCannotContinue,
                });
                if (!verifiedSafe && lockLease) {
                  retainLockUntilWriterStops = true;
                }
                acceptedJobVerifiedSafe = verifiedSafe;
                const acceptedJobRec: DurableParkedExternalJobRecord = {
                  sourceIndex: mode.sourceIndex,
                  callKey,
                  providerCallId,
                  toolName: spec.name,
                  effectIdempotencyKey,
                  conflictDomain,
                  targetResources:
                    outcome.targetResources.length > 0 ? outcome.targetResources : targetResources,
                  jobId: outcome.jobId,
                  ownerEpoch: outcome.ownerEpoch,
                  deadlineMs: outcome.deadlineMs,
                  ...(outcome.finalCommitEpochFenced !== undefined
                    ? { finalCommitEpochFenced: outcome.finalCommitEpochFenced }
                    : {}),
                  ...(terminateAfterCall ? { terminateAfterCall: true } : {}),
                };
                if (this.ctx.releaseStackOnDurablePark) {
                  writerStateUpdateToPersist = {
                    callKey,
                    jobId: outcome.jobId,
                    effectOutcome: "pending",
                    writerLiveness: verifiedSafe ? "terminated_verified" : "alive",
                    ...(outcome.finalCommitEpochFenced !== undefined
                      ? { finalCommitEpochFenced: outcome.finalCommitEpochFenced }
                      : {}),
                  };
                  parkedExternalJobRecord = acceptedJobRec;
                } else if (stepAlreadyCannotContinue) {
                  const unconfirmedReason = `Accepted external job "${outcome.jobId}" for tool "${spec.name}" remains unconfirmed because step terminated without recoverable park.`;
                  writerStateUpdateToPersist = {
                    callKey,
                    jobId: outcome.jobId,
                    effectOutcome: "uncertain",
                    writerLiveness: verifiedSafe ? "terminated_verified" : "alive",
                    ...(outcome.finalCommitEpochFenced !== undefined
                      ? { finalCommitEpochFenced: outcome.finalCommitEpochFenced }
                      : {}),
                  };
                  mode.onUnconfirmedEffect({
                    callKey,
                    toolName: spec.name,
                    effectIdempotencyKey,
                    targetResources: acceptedJobRec.targetResources,
                    reason: unconfirmedReason,
                  });
                  pendingSettlementFields = {
                    status: "uncertain",
                    content: [{ type: "text", text: unconfirmedReason }],
                    isError: true,
                    ...(terminateAfterCall
                      ? { triggeredTerminateAfterCall: true, terminateCallFailed: true }
                      : {}),
                  };
                  if (terminateAfterCall) {
                    triggerTerminateAfterCall = true;
                    markTerminateFailed = true;
                  }
                } else {
                  writerStateUpdateToPersist = {
                    callKey,
                    jobId: outcome.jobId,
                    effectOutcome: "pending",
                    writerLiveness: verifiedSafe ? "terminated_verified" : "alive",
                    ...(outcome.finalCommitEpochFenced !== undefined
                      ? { finalCommitEpochFenced: outcome.finalCommitEpochFenced }
                      : {}),
                  };
                  pendingParkedJobId = outcome.jobId;
                  acceptedNonParkedRecord = acceptedJobRec;
                  pendingSettlementFields = {
                    status: "ok",
                    content: [{ type: "text", text: `Accepted external job ${outcome.jobId}` }],
                    isError: false,
                  };
                }
              }
            } else {
              const isErr = outcome.isError === true;
              if (effectClass !== "pure_read") {
                this.writerLiveness.recordLocalStoppedNoJob(callKey);
                writerStateUpdateToPersist = {
                  callKey,
                  effectOutcome: isErr ? "failed" : "committed",
                  writerLiveness: "terminated_verified",
                };
              }
              const contentParts: readonly InputPart[] =
                typeof outcome.content === "string"
                  ? [{ type: "text", text: outcome.content }]
                  : outcome.content;
              pendingSettlementFields = {
                status: isErr ? "error" : "ok",
                content: contentParts,
                isError: isErr,
                ...(outcome.outputTruncated !== undefined
                  ? { outputTruncated: outcome.outputTruncated }
                  : {}),
                ...(outcome.outputSha256 ? { outputSha256: outcome.outputSha256 } : {}),
                ...(outcome.totalOutputBytes !== undefined
                  ? { totalOutputBytes: outcome.totalOutputBytes }
                  : {}),
                ...(outcome.spillRef ? { spillRef: outcome.spillRef } : {}),
                ...(outcome.spillStatus ? { spillStatus: outcome.spillStatus } : {}),
                ...(outcome.spillError ? { spillError: outcome.spillError } : {}),
                ...(outcome.writeReceipt ? { writeReceipt: outcome.writeReceipt } : {}),
              };
              if (terminateAfterCall) {
                triggerTerminateAfterCall = true;
                markTerminateFailed = isErr;
                pendingSettlementFields = {
                  ...pendingSettlementFields,
                  triggeredTerminateAfterCall: true,
                  ...(isErr ? { terminateCallFailed: true } : {}),
                };
              }
            }
          }
        }
      } catch (err) {
        if (requestingStart && !toolExecuteInvoked && !(err instanceof ExecutionStartRefusedError)) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        const isBoundedTimeout = err instanceof BoundedToolAbortError && err.kind === "timeout";
        const isPeerTerminated =
          (err instanceof BoundedToolAbortError && err.kind === "peer_terminated") ||
          (this.terminatingAfterCall && !terminateAfterCall);
        const isAbort =
          err instanceof BoundedToolAbortError ||
          (err instanceof Error && err.name === "AbortError") ||
          mode.abortSignal.aborted;
        const isNonReadWriter = effectClass !== "pure_read";

        let isMutationUncertain = false;
        let treatAsNotStarted = !toolExecuteInvoked;

        if (
          isNonReadWriter &&
          err instanceof BoundedToolAbortError &&
          err.isStillRunning() &&
          lockLease
        ) {
          isMutationUncertain = !mode.isMetaBatchWrapper;
          treatAsNotStarted = false;
          retainLockUntilWriterStops = true;
          this.writerLiveness.retainLockForLateWriter({
            callKey,
            err,
            releaseLockOnce,
            shouldTryCancelAccepted: () =>
              !this.ctx.isDurableJournal || this.ctx.abortSignal.aborted,
          });
        } else {
          const reconciled = this.writerLiveness.reconcileRejectedWriter({
            callKey,
            err,
            isNonReadWriter,
            isMetaBatchWrapper: mode.isMetaBatchWrapper,
            toolExecuteInvoked,
            lockLeaseHeld: lockLease !== undefined,
            releaseLockOnce,
            holderAlreadyRegistered: false,
          });
          isMutationUncertain = reconciled.isMutationUncertain;
          treatAsNotStarted = reconciled.treatAsNotStarted;
          retainLockUntilWriterStops = reconciled.retainLockUntilWriterStops;
        }

        if (isMutationUncertain) {
          mode.onUnconfirmedEffect({
            callKey,
            toolName: spec.name,
            effectIdempotencyKey,
            targetResources,
            reason: `In-flight ${mode.isNested ? "nested " : ""}${effectClass} call failed or interrupted without verified writer-stopped/outcome receipt: ${msg}`,
          });
        }

        const refused = !toolExecuteInvoked && err instanceof ExecutionStartRefusedError ? err : undefined;
        const status = refused ? refused.status : isMutationUncertain
          ? "uncertain"
          : isBoundedTimeout
            ? "error"
            : isAbort || isPeerTerminated
              ? "cancelled"
              : "error";

        const notStartedReason = refused ? refused.reason : treatAsNotStarted
          ? isPeerTerminated
            ? "terminated_by_peer_call"
            : !toolExecuteInvoked && this.durabilityBlock
              ? "durability_required"
              : isAbort
                ? "cancelled_before_dispatch"
                : "dispatch_failed"
          : undefined;

        pendingSettlementFields = {
          status,
          content: [{ type: "text", text: msg }],
          isError: notStartedReason !== undefined ? isNotStartedErrorFlag(notStartedReason) : true,
          ...(notStartedReason !== undefined ? { notStartedReason } : {}),
        };

        if (isNonReadWriter && toolExecuteInvoked) {
          writerStateUpdateToPersist = {
            callKey,
            effectOutcome: isMutationUncertain ? "uncertain" : "failed",
            writerLiveness: retainLockUntilWriterStops ? "alive" : "terminated_verified",
          };
        }

        if (terminateAfterCall) {
          triggerTerminateAfterCall = true;
          markTerminateFailed = true;
          pendingSettlementFields = {
            ...pendingSettlementFields,
            triggeredTerminateAfterCall: true,
            terminateCallFailed: true,
          };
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
            nestedBatchParkedOutcome.outcome.verifiedSafe === true ||
              nestedBatchParkedOutcome.outcome.record.finalCommitEpochFenced === true,
          );
        }
        await mode.onAfterEarlyExit?.();
        return undefined;
      }

      if (writerStateUpdateToPersist) {
        const snapshotForWsu: ToolSettlementItem | undefined =
          pendingSettlementFields && !parkedExternalJobRecord && pendingParkedJobId === undefined
            ? {
                kind: "tool_settlement",
                seq: 0,
                callKey,
                providerCallId,
                toolName: spec.name,
                ...(mode.isMetaBatchWrapper ? { isMetaWrapper: true } : {}),
                ...pendingSettlementFields,
              }
            : undefined;
        await this.ctx.onWriterStateUpdated?.(
          snapshotForWsu
            ? { ...writerStateUpdateToPersist, settledSnapshot: snapshotForWsu }
            : writerStateUpdateToPersist,
        );
      }
      if (parkedExternalJobRecord) {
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
      if (pendingParkedJobId !== undefined) {
        if (acceptedNonParkedRecord) {
          this.acceptedNonParkedJobs.push({
            slotSourceIndex: mode.sourceIndex,
            isNested: mode.isNested,
            record: acceptedNonParkedRecord,
            verifiedSafe: acceptedJobVerifiedSafe,
            ...(mode.parentBatchCallKey !== undefined
              ? { parentBatchCallKey: mode.parentBatchCallKey }
              : {}),
            ...(mode.batchItemIndex !== undefined ? { batchItemIndex: mode.batchItemIndex } : {}),
          });
        }
        await this.ctx.onRunParked?.({
          reason: "awaiting_external_job",
          requestIdOrJobId: pendingParkedJobId,
        });
      }
      const finalSettlement = await settle(pendingSettlementFields!);
      if (triggerTerminateAfterCall) {
        this.terminatingAfterCall = true;
        if (markTerminateFailed) this.terminateCallFailed = true;
        if (mode.isNested) {
          const prevTerm = this.nestedTriggeredTerminateSlots.get(mode.sourceIndex);
          this.nestedTriggeredTerminateSlots.set(mode.sourceIndex, {
            failed: Boolean(prevTerm?.failed || markTerminateFailed),
          });
        }
        this.abortSiblingSlots(
          mode.sourceIndex,
          new DOMException("Terminated by peer terminateAfterCall", "AbortError"),
        );
      }
      return finalSettlement;
    } finally {
      if (!retainLockUntilWriterStops) {
        releaseLockOnce();
        unmarkLocalWriterOnce();
      }
      releaseExecSlot?.();
      await mode.onAfterUnlock?.();
    }
  }

  private async waitPendingCancelThenEvaluateGate(
    spec: EngineToolSpec,
    isMetaTool: boolean,
    abortSignal: AbortSignal,
    isNested: boolean,
    approvalTicket?: ApprovalTicketSpec,
  ): Promise<StageGateResult> {
    let rejectedPendingWaits = 0;
    while (true) {
      const gate = this.evaluateStageGate(
        spec,
        isMetaTool,
        abortSignal,
        isNested,
        "before_execution",
        approvalTicket,
      );
      if (gate.blocked) return gate;
      if (!this.ctx.isCancelPending?.()) return gate;
      let waitRejected = false;
      try {
        await this.ctx.waitForPendingCancel!();
      } catch {
        waitRejected = true;
      }
      if (waitRejected && this.ctx.isCancelPending?.()) {
        rejectedPendingWaits += 1;
        if (rejectedPendingWaits > 8) {
          return {
            blocked: true,
            status: "cancelled",
            notStartedReason: "cancelled_before_dispatch",
            text: "Pending cancel notification failed while cancel remained pending.",
          };
        }
        await Promise.resolve();
      } else {
        rejectedPendingWaits = 0;
      }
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
      toolName,
      ...fields,
    };
  }

  private async recordSlotSettlement(
    slot: ScheduledSlotState,
    settlement: ToolSettlementItem,
  ): Promise<void> {
    slot.status = "settled";
    const cap = slot.toolSpec?.maxOutputBytes;
    slot.settlement = cap === undefined ? settlement : await limitSettlementOutput(settlement, cap, this.ctx.spillPort);
    await this.ctx.onToolSettled?.(slot.settlement);
  }
}

function computeComparableCallArgsDigest(rawArgs: string): string {
  try {
    const parsed: unknown = JSON.parse(rawArgs);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return `canon:${sha256Hex(canonicalJsonStringify(parsed))}`;
    }
  } catch {
    // Fall back to raw digest for malformed/truncated JSON frames.
  }
  return `raw:${sha256Hex(rawArgs)}`;
}
