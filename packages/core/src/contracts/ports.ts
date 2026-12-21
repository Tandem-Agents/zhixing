import type {
  AdvancementSnapshot,
  AuthorityError,
  Message,
  TaskListState,
} from "./foundation.js";
import type {
  AdvancementReviewRunInput,
  AdvancementReviewRunOutcome,
} from "../advancement/review.js";
import type {
  AssignmentActivationProof,
  AssignmentReservationRequest,
  AssignmentResourceLease,
  AuthorityCapability,
  ExecutionKind,
  ImmediateRootResourceLease,
  ImmediateRootWorkload,
  OwnerControlGrant,
  ResourceLease,
  SystemJobReservationRequest,
  SystemJobResourceLease,
  UsageReport,
} from "./authorization.js";
import type {
  DeferredGlobalIntent,
  GlobalControlMutation,
  GlobalControlMutationResult,
  GlobalQuery,
  GlobalReadResult,
  GlobalStagedMutation,
  GlobalStagedMutationResult,
  AssignmentStagedReceipt,
  JobGlobalStagedMutation,
  SessionControlMutation,
  SessionMeta,
  SessionStagedMutation,
  TranscriptCursor,
  TranscriptPage,
} from "./state.js";
import type {
  CapabilityDescriptor,
  DispatchEnvelope,
  EvidenceBundle,
  EvidenceRequest,
  ExecutorVersionInventory,
  IngressContext,
  SealedBundle,
} from "./protocol.js";
import type {
  AssignmentRecord,
  CancelProofBody,
  DispatchConflictProof,
  DispatchRejectionProof,
  InteractionSettlementStreamProof,
  InteractionMirrorBatch,
  SupersedeProof,
} from "./records.js";
import type {
  DispatchConflictError,
  Digest,
  IsoTime,
  Signature,
} from "./foundation.js";
import type { WireSchemaV1 } from "../types/distributed.js";
import { ExecutionStartRefusedError } from "@zhixing-ai/agent-engine/contracts";
import { modelConsumption } from "../types/llm.js";

export type AuthorityPrincipal =
  | { kind: "assignment"; capability: AuthorityCapability }
  | { kind: "surface"; surfacePrincipal: string; connectionId: string }
  | { kind: "host"; component: string }
  | { kind: "owner-control"; grant: OwnerControlGrant }
  | { kind: "usage-reporter"; executorId: string };

export interface AuthorityCallContext {
  principal: AuthorityPrincipal;
  requestId: string;
  expectedRevision?: number;
  deadlineAt: IsoTime;
}

export interface SessionStatePort {
  readSessionMeta(
    conversationId: string,
    ctx: AuthorityCallContext,
  ): Promise<SessionMeta>;
  readTranscriptTail(
    conversationId: string,
    ctx: AuthorityCallContext,
    cursor?: TranscriptCursor,
    limit?: number,
  ): Promise<TranscriptPage>;
  readTaskList(
    conversationId: string,
    ctx: AuthorityCallContext,
  ): Promise<TaskListState>;
  /**
   * 读取该对话折叠后的推进头状态：open（awaiting / active）会话优先，
   * 否则最新的终态会话；对话无任何推进历史时返回 null。
   */
  readAdvancementState(
    conversationId: string,
    ctx: AuthorityCallContext,
    sessionId?: string,
  ): Promise<AdvancementSnapshot | null>;
  readAdvancementSubmission(conversationId: string, identity: { readonly surfacePrincipal: string; readonly submissionId: string },
    ctx: AuthorityCallContext): Promise<import("../advancement/submission.js").AdvancementSubmissionReceipt | null>;
  listPendingAdvancementOriginalTasks(
    conversationId: string, ctx: AuthorityCallContext, after?: string,
  ): Promise<{ readonly sessionIds: readonly string[]; readonly next?: string }>;
  /** 已提交、尚未被推进应用接受或拒绝的提议运行，带原始输入身份与从运行记录还原的原任务。 */
  listPendingAdvancementProposals(
    conversationId: string, ctx: AuthorityCallContext,
  ): Promise<readonly {
    readonly runId: string;
    readonly originalTurnId: string;
    readonly originalUserTask: import("../types/user-input.js").UserTurnInput;
  }[]>;
  mutate(
    conversationId: string,
    mutation: SessionControlMutation | SessionStagedMutation,
    ctx: AuthorityCallContext,
  ): Promise<{ revision: number }>;
}

export interface GlobalStatePort {
  read(q: GlobalQuery, ctx: GlobalReadCallContext): Promise<GlobalReadResult>;
  mutate<M extends GlobalControlMutation>(
    mutation: M,
    ctx: GlobalControlCallContext,
  ): Promise<GlobalControlMutationResult<M>>;
  mutate<M extends GlobalStagedMutation>(
    mutation: M,
    ctx: GlobalStagedCallContext,
  ): Promise<GlobalStagedMutationResult<M>>;
  mutate(
    mutation: GlobalControlMutation | GlobalStagedMutation,
    ctx: AuthorityCallContext,
  ): Promise<
    | GlobalControlMutationResult<GlobalControlMutation>
    | GlobalStagedMutationResult<GlobalStagedMutation>
  >;
}

export type AssignmentMutationRequest =
  | {
      readonly domain: "session";
      readonly mutation: SessionStagedMutation;
      readonly operationId: string;
    }
  | {
      readonly domain: "global";
      readonly mutation: GlobalStagedMutation | JobGlobalStagedMutation;
      readonly operationId: string;
    };

/** The local transaction has ended, but its authority could not confirm whether it committed. */
export class UnconfirmedAssignmentMutationError extends Error {
  readonly effectFailedCleanly = false;
  readonly writerStopped = true;
  readonly noExternalJob = true;
}

export interface AssignmentMutationOverlayRecord {
  readonly recordSeq: number;
  readonly domain: "session" | "global";
  readonly mutation:
    | SessionStagedMutation
    | GlobalStagedMutation
    | JobGlobalStagedMutation;
  readonly requestId: string;
  readonly mutationDigest: Digest;
}

/**
 * The only run-internal authoritative write surface. Descendant agents and
 * orchestration nodes inherit the same instance, so they contribute to the
 * parent's immutable MutationBatch rather than creating another fact source.
 */
export interface AssignmentMutationPort {
  readonly assignmentId: string;
  readonly execution: ExecutionKind;
  stage(input: AssignmentMutationRequest): Promise<AssignmentStagedReceipt>;
  readOverlay(): Promise<readonly AssignmentMutationOverlayRecord[]>;
}

/** Path-free, read-only global authority facade for runtime consumers. */
export interface AssignmentGlobalQueryPort {
  read(query: GlobalQuery): Promise<GlobalReadResult>;
}

export interface GlobalAuthorityFence {
  readonly domain: "global";
  readonly anchorEpoch: number;
}

export type GlobalReadCallContext = AuthorityCallContext & {
  readonly authority: GlobalAuthorityFence;
};

export type GlobalControlCallContext = AuthorityCallContext & {
  principal: Extract<AuthorityPrincipal, { kind: "surface" | "host" }>;
  readonly authority: GlobalAuthorityFence;
  /** Digest of the caller's original mutation intent for durable replay checks. */
  readonly operationDigest?: string;
  /** Authenticated product ingress retained when a global mutation creates provenance. */
  readonly ingress?: IngressContext;
};

export type GlobalStagedCallContext = AuthorityCallContext & {
  principal: Extract<AuthorityPrincipal, { kind: "assignment" }>;
  readonly authority: GlobalAuthorityFence;
};

export interface DeferredGlobalIntentPort {
  record(
    conversationId: string,
    mutation: DeferredGlobalIntent["mutation"],
    timeSensitive: boolean,
    ctx: AuthorityCallContext,
  ): Promise<{ intentId: string }>;
  list(
    conversationId: string,
    ctx: AuthorityCallContext,
  ): Promise<DeferredGlobalIntent[]>;
  decide(
    intentId: string,
    decision: "confirmed" | "discarded",
    ctx: AuthorityCallContext,
  ): Promise<void>;
}

export interface EnvironmentPort {
  resolveWorkspace(
    bindingRef: string,
  ): Promise<{ absolutePath: string; workspaceBindingRevision: number }>;
  probePath(
    path: string,
  ): Promise<
    "directory" | "missing" | "non_directory" | "inaccessible" | "error"
  >;
  capabilitySnapshot(): Promise<CapabilityDescriptor>;
  versionInventory(): Promise<ExecutorVersionInventory>;
}

export interface LocalWorkspaceBinding {
  bindingRef: string;
  revision: number;
  displayName: string;
  absolutePath: string;
  workspaceBindingRevision: number;
}

export interface LocalEnvironmentControlContext {
  requestId: string;
  lease: ImmediateRootResourceLease;
  abort: AbortSignal;
}

export interface LocalEnvironmentRecoveryContext
  extends LocalEnvironmentControlContext {
  confirmation: {
    kind: "workspace-binding-reset";
    token: string;
    requestId: string;
    catalogGeneration: string;
    issuedAt: IsoTime;
  };
}

export interface WorkspaceBindingResetReceipt {
  requestId: string;
  confirmationDigest: Digest;
  previousCatalogGeneration: string;
  catalogGeneration: string;
  logId: string;
  capabilityRevision: number;
  preparedAt: IsoTime;
}

export interface WorkspaceBindingResetReservation {
  requestId: string;
  confirmationDigest: Digest;
  previousCatalogGeneration: string;
  catalogGeneration: string;
  preparedAt: IsoTime;
}

export interface WorkspaceBindingRootManifest {
  catalogGeneration: string;
  logId: string;
  capabilityRevision: number;
  state: "healthy" | "degraded";
  degradedReason?: string;
  pendingReset?: WorkspaceBindingResetReservation;
}

export type WorkspaceBindingPatch =
  | { displayName: string; absolutePath?: string }
  | { absolutePath: string; displayName?: string };

/** 绑定权威按稳定 requestId 记下的请求结果：创建与修改留下绑定，移除留下被移除的引用与修订。 */
export interface WorkspaceBindingRequestOutcome {
  readonly binding?: LocalWorkspaceBinding;
  readonly removed?: {
    readonly bindingRef: string;
    readonly previousRevision: number;
  };
}

export interface WorkspaceBindingAdminPort {
  list(
    control: LocalEnvironmentControlContext,
  ): Promise<LocalWorkspaceBinding[]>;
  /** 读取 control.requestId 已记录的结果；该请求从未生效时返回 undefined。 */
  requestOutcome(
    control: LocalEnvironmentControlContext,
  ): Promise<WorkspaceBindingRequestOutcome | undefined>;
  create(
    input: { displayName: string; absolutePath: string },
    control: LocalEnvironmentControlContext,
  ): Promise<LocalWorkspaceBinding>;
  update(
    bindingRef: string,
    patch: WorkspaceBindingPatch,
    expectedRevision: number,
    control: LocalEnvironmentControlContext,
  ): Promise<LocalWorkspaceBinding>;
  remove(
    bindingRef: string,
    expectedRevision: number,
    control: LocalEnvironmentControlContext,
  ): Promise<void>;
}

export interface WorkspaceBindingRecoveryPort {
  status(): Promise<{
    state: "healthy" | "degraded";
    catalogGeneration: string;
    reason?: string;
  }>;
  beginReset(
    input: { expectedCatalogGeneration: string },
    control: LocalEnvironmentRecoveryContext,
  ): Promise<WorkspaceBindingResetReservation>;
  completeReset(
    requestId: string,
    abort: AbortSignal,
  ): Promise<WorkspaceBindingResetReceipt>;
}

export interface WorkspaceBindingMigrationPort {
  importLegacy(
    input: {
      migrationId: string;
      sourceSnapshotToken: string;
      displayName: string;
      absolutePath: string;
    },
    abort: AbortSignal,
  ): Promise<LocalWorkspaceBinding>;
  activateLegacy(
    input: {
      migrationId: string;
      sourceSnapshotToken: string;
    },
    abort: AbortSignal,
  ): Promise<void>;
  abandonLegacy(
    input: {
      migrationId: string;
      sourceSnapshotToken: string;
      reason: string;
    },
    abort: AbortSignal,
  ): Promise<void>;
}

export type ReservationOrigin =
  | { admissionClass: "interactive"; entry: "conversation-input" }
  | { admissionClass: "interactive"; entry: "environment-control" }
  | { admissionClass: "advancement"; entry: "advancement-control" }
  | { admissionClass: "scheduler"; entry: "schedule-trigger" }
  | { admissionClass: "orchestration"; entry: "orchestration" };

export type SystemJobReservationOrigin = Extract<
  ReservationOrigin,
  { entry: "schedule-trigger" }
>;

export type ImmediateRootReservationInspection =
  | { readonly kind: "absent" }
  | { readonly kind: "queued"; readonly reservationId: string }
  | {
      readonly kind: "dequeued";
      readonly reason: "cancelled" | "failed" | "expired";
    }
  | {
      readonly kind: "reservation";
      readonly state: "active" | "settled" | "released" | "reclaimed";
      readonly lease: ImmediateRootResourceLease;
    };

/** acquireRoot 对已出队或已终态稳定身份的显式分类，调用方不得把它当新请求。 */
export class ImmediateRootReplayTerminalError extends Error {
  constructor(readonly inspection: Exclude<
    ImmediateRootReservationInspection,
    { readonly kind: "absent" | "queued" }
  >) {
    super(`Immediate resource root is ${
      inspection.kind === "dequeued" ? "dequeued" : inspection.state
    }`);
    this.name = "ImmediateRootReplayTerminalError";
  }
}

export interface ResourceReservationPort {
  enqueueRoot(
    reservationId: string,
    workload: import("./authorization.js").RootResourceWorkload,
    origin: ReservationOrigin,
    ctx: AuthorityCallContext,
  ): Promise<void>;
  prepareAssignmentRoot<E extends ExecutionKind>(
    request: AssignmentReservationRequest<E>,
    origin: ReservationOrigin,
    ctx: AuthorityCallContext,
  ): Promise<AssignmentResourceLease<E>>;
  prepareSystemJobRoot(
    request: SystemJobReservationRequest,
    origin: SystemJobReservationOrigin,
    ctx: AuthorityCallContext,
  ): Promise<SystemJobResourceLease>;
  acquireRoot(
    workload: ImmediateRootWorkload,
    budget: ResourceLease["budget"],
    origin: ReservationOrigin,
    ctx: AuthorityCallContext,
    audience?: { readonly executorId: string },
    scopeBinding?: ResourceLease["scopeBinding"],
    delegation?: ResourceLease["delegation"],
  ): Promise<ImmediateRootResourceLease>;
  inspectImmediateRoot(
    workload: ImmediateRootWorkload,
  ): Promise<ImmediateRootReservationInspection>;
  acquireChild(
    parent: ResourceLease,
    workload: import("./authorization.js").ChildResourceLease["workload"],
    budget: ResourceLease["budget"],
    ctx: AuthorityCallContext,
  ): Promise<import("./authorization.js").ChildResourceLease>;
  reserveUsage(
    lease: ResourceLease,
    usage: {
      usageId: string;
      tokens?: number;
      calls?: number;
      costMinor?: number;
    },
    ctx: AuthorityCallContext,
  ): Promise<void>;
  consume(
    lease: ResourceLease,
    usage: {
      usageId: string;
      modelUsage?: import("../types/llm.js").TokenUsage;
      tokens?: number;
      calls?: number;
      costMinor?: number;
    },
    ctx: AuthorityCallContext,
  ): Promise<void>;
  settle(lease: ResourceLease, ctx: AuthorityCallContext): Promise<void>;
  release(lease: ResourceLease, ctx: AuthorityCallContext): Promise<void>;
  /** 仅在无法形成可核验 usage 水位时使用；正常业务终结仍须 settle/release。 */
  reclaim?(lease: ResourceLease): Promise<void>;
}

/** executor 取证入口的封闭结果；typed-stale 由签名 bundle 的观测令牌导出。 */
export type EvidenceExecutionResult =
  | { readonly kind: "bundle"; readonly bundle: EvidenceBundle }
  | { readonly kind: "capability-gap" };

/** owner 到目标 executor 的取证传输端口；进程内与 mesh 共享同一合同。 */
export interface EvidenceClientPort {
  collect(
    request: EvidenceRequest,
    abort: AbortSignal,
  ): Promise<EvidenceExecutionResult>;
}

/** executor 侧唯一受限取证入口，不创建 assignment，也不复用 run dispatch。 */
export interface EvidenceHandlerPort extends EvidenceClientPort {}

export interface ControlCompletionPort {
  complete(request: {
    role: "main" | "light";
    messages: Message[];
    schemaToolName?: string;
    lease: ResourceLease;
    abort: AbortSignal;
    deadlineAt: IsoTime;
  }): Promise<
    | {
        ok: true;
        text: string;
        toolCall?: { name: string; input: object };
        /** Omitted when the provider has not confirmed usage. */
        usage?: { inputTokens: number; outputTokens: number };
      }
    | { ok: false; error: AuthorityError }
  >;
}

export interface AdvancementReviewerPort {
  /**
   * 推进侧裁判调用——输入是 advancement 模块的唯一领域合同（被审 run、
   * 确认版 Rubric、既往 review、推进窗口与 owner 已验真 canonical
   * evidence）；返回结论或挂起分流，不直接写任何权威状态。
   */
  review(
    input: AdvancementReviewRunInput,
    lease: ResourceLease,
    abort: AbortSignal,
  ): Promise<AdvancementReviewRunOutcome>;
}

export interface LedgerSnapshot extends WireSchemaV1<"LedgerSnapshot"> {
  /** Read from the engine of the bound started assignment. No outcome is inferred from a missing receipt. */
  execution?:
    | {readonly inputDigest: Digest; readonly status:"active"|"recoverable"|"terminal"|"missing"}
    | {readonly inputDigest: Digest; readonly status:"uncertain"; readonly terminalSeq:number};
  assignmentId: string;
  lastSeq: number;
  phase:
    | "unknown"
    | "received"
    | "dispatch-rejected"
    | "supersede-fenced"
    | "started"
    | "halted"
    | "failed"
    | "sealed"
    | "acked";
  sealedBundleRef?: import("./foundation.js").ArtifactRef;
  acknowledgedCommitRevision?: number;
  rejection?: Extract<DispatchResult, { outcome: "rejected-before-received" }>;
  cancelProof?: CancelProofBody;
  failure?: {
    reason: string;
    usageFinal: { reportDigest: Digest; upToUsageSeq: number };
  };
}

export interface LedgerEvidencePage
  extends WireSchemaV1<"LedgerEvidencePage"> {
  assignmentId: string;
  fromSeq: number;
  toSeq: number;
  entries: Array<{
    recordSeq: number;
    body: AssignmentRecord | { ref: import("./foundation.js").ArtifactRef };
  }>;
  chainDigest: Digest;
  executorId: string;
  signature: Signature;
}

export type DispatchResult = WireSchemaV1<"DispatchResult"> &
  (
    | { accepted: true }
    | {
        accepted: false;
        outcome: "rejected-before-received";
        error: AuthorityError;
        proof: DispatchRejectionProof;
      }
    | {
        accepted: false;
        outcome: "conflicting-redelivery";
        error: DispatchConflictError;
        proof: DispatchConflictProof;
      }
  );

export type RunDispatchArguments = {
  [E in ExecutionKind]: [
    envelope: Extract<DispatchEnvelope, { execution: E }>,
    activation: AssignmentActivationProof<E>,
    ctx: AuthorityCallContext,
  ];
}[ExecutionKind];

export interface RunExecutorPort {
  readToolOutput?(
    assignmentId: string,
    page: import("./records.js").ToolOutputPage & {
      readonly runId: string;
      readonly activation: AssignmentActivationProof<"conversation"> | AssignmentActivationProof<"job">;
      readonly capability: AuthorityCapability;
    },
    context: AuthorityCallContext,
  ): Promise<Uint8Array>;
  /** Verify the writer scope of the existing assignment without issuing new work. */
  verifyWriterStop?(
    assignmentId: string,
    proof: {readonly runId: string; readonly openFactDigest: string},
    context: AuthorityCallContext,
  ): Promise<void>;
  dispatch(...args: RunDispatchArguments): Promise<DispatchResult>;
  cancel(
    assignmentId: string,
    fence: { fenceSeq: number; requestId: string },
    ctx: AuthorityCallContext,
  ): Promise<void>;
  supersede(
    assignmentId: string,
    fence: { fenceSeq: number; requestId: string },
    ctx: AuthorityCallContext,
  ): Promise<SupersedeProof>;
  queryLedger(
    assignmentId: string,
    ctx: AuthorityCallContext,
    range?: { fromSeq: number; limit: number },
  ): Promise<LedgerSnapshot | LedgerEvidencePage>;
}

export interface RunSubmissionPort {
  reportStarted(
    assignmentId: string,
    ctx: AuthorityCallContext,
  ): Promise<void>;
  submitBundle(
    bundle: SealedBundle,
    ctx: AuthorityCallContext,
  ): Promise<
    | { committed: true; commitRevision: number }
    | { committed: false; error: AuthorityError }
  >;
  submitCancelProof(
    assignmentId: string,
    proof: CancelProofBody,
    ctx: AuthorityCallContext,
  ): Promise<void>;
  mirrorInteractions(
    assignmentId: string,
    batch: InteractionMirrorBatch,
    ctx: AuthorityCallContext,
  ): Promise<{ mirroredUpTo: number; ordinal: number; mirrorDigest: Digest }>;
}

/**
 * Job-only audit settlement after an abort-ticket leaves a verified executor
 * prefix whose interaction projections still need to converge.
 */
export interface JobInteractionSettlementPort {
  completeInteractionSettlement(
    assignmentId: string,
    proof: InteractionSettlementStreamProof | undefined,
    ctx: AuthorityCallContext,
  ): Promise<void>;
}

export interface ResourceUsageIntake {
  submitUsageReport(
    report: UsageReport,
    ctx: AuthorityCallContext,
  ): Promise<{ ackedThroughSeq: number }>;
}

/**
 * 当前租约在本次调用前已知的资源预算快照（零值精确表示 0 额度，绝不视为缺省）。
 * 最终准入仍以 ResourceGovernor 的原子 reserveUsage 为唯一权威。
 */
export interface ModelCallBudgetSnapshot {
  readonly leaseMaxTokens: number;
  readonly leaseMaxCalls: number;
  readonly leaseMaxCostMinor: number;
  readonly committedTokens: number;
  /** Included in committedTokens until confirmed or withdrawn. */
  readonly pendingTokens?: number;
  readonly committedCalls: number;
  readonly maxReservableTokens: number;
  readonly maxReservableCalls: number;
}

type MeterBill = { readonly tokens: number; readonly modelUsage?: import("../types/llm.js").TokenUsage; readonly provisional?: true };

export interface LeaseBudgetTracker {
  snapshot(): ModelCallBudgetSnapshot;
  pendingReservations(): Iterable<readonly [string, number, MeterBill["modelUsage"]?]>;
  recordBill?(usageId: string, bill: MeterBill): void;
  recordReserved(usageId: string, tokenUpperBound: number): void;
  recordConsumed(usageId: string, tokens: number): void;
}

/**
 * 基于真实分派的 `ResourceLease["budget"]` 跟踪本进程内已知挂起预占与实际结算量，
 * 与 `ResourceGovernor.budgetAsUsage`（缺省维度即 0 许可）保持同口径。
 */
export function createLeaseBudgetTracker(
  budget: ResourceLease["budget"],
): LeaseBudgetTracker {
  const leaseMaxTokens =
    typeof budget.maxTokens === "number" &&
    Number.isSafeInteger(budget.maxTokens) &&
    budget.maxTokens >= 0
      ? budget.maxTokens
      : 0;
  const leaseMaxCalls =
    typeof budget.maxCalls === "number" &&
    Number.isSafeInteger(budget.maxCalls) &&
    budget.maxCalls >= 0
      ? budget.maxCalls
      : 0;
  const leaseMaxCostMinor =
    typeof budget.maxCostMinor === "number" &&
    Number.isSafeInteger(budget.maxCostMinor) &&
    budget.maxCostMinor >= 0
      ? budget.maxCostMinor
      : 0;
  const pending = new Map<string, number | MeterBill>();
  const consumedUsageIds = new Set<string>();
  let consumedTokens = 0;
  let consumedCalls = 0;

  return {
    *pendingReservations() {
      for (const [id, hold] of pending) yield typeof hold === "number"
        ? [id, hold] as const : [id, hold.tokens, hold.modelUsage] as const;
    },
    recordBill(usageId, bill) {
      const current = pending.get(usageId);
      if (current === undefined) return;
      if (typeof current === "number" || current.provisional) {
        if (!bill.provisional || bill.tokens > (typeof current === "number" ? current : current.tokens))
          pending.set(usageId, bill);
      } else if (current.tokens !== bill.tokens) throw new TypeError("Conflicting outstanding model bill");
    },
    snapshot(): ModelCallBudgetSnapshot {
      let pendingTokens = 0;
      for (const hold of pending.values()) {
        pendingTokens += typeof hold === "number" ? hold : hold.tokens;
      }
      const committedTokens = consumedTokens + pendingTokens;
      const committedCalls = consumedCalls + pending.size;
      return {
        leaseMaxTokens,
        leaseMaxCalls,
        leaseMaxCostMinor,
        committedTokens,
        ...(pendingTokens > 0 && { pendingTokens }),
        committedCalls,
        maxReservableTokens: Math.max(0, leaseMaxTokens - committedTokens),
        maxReservableCalls: Math.max(0, leaseMaxCalls - committedCalls),
      };
    },
    recordReserved(usageId: string, tokenUpperBound: number): void {
      if (consumedUsageIds.has(usageId) || pending.has(usageId)) {
        return;
      }
      pending.set(usageId, tokenUpperBound);
    },
    recordConsumed(usageId: string, tokens: number): void {
      if (consumedUsageIds.has(usageId)) return;
      consumedUsageIds.add(usageId);
      pending.delete(usageId);
      consumedTokens += tokens;
      consumedCalls += 1;
    },
  };
}

function usageKey(scope: string, attemptId: string | number): string {
  return `usage:${scope}:${attemptId}`;
}

export function modelAttemptUsageId(assignmentId: string, attemptId: string): string {
  return usageKey(assignmentId + ":model", attemptId);
}

/** Recovered attempts keep their identity even when a new provider client is bound. */
export interface ModelCallResourceMeter {
  readonly budgetSnapshot?: () => ModelCallBudgetSnapshot;
  reserve(input: {
    readonly tokenUpperBound: number;
    readonly maxOutputTokens?: number;
    readonly minOutputTokens?: number;
    readonly signal?: AbortSignal;
  } & (
    | { readonly callIndex: number; readonly attemptId?: string }
    | { readonly callIndex?: never; readonly attemptId: string }
  )): Promise<{
    readonly usageId: string;
    readonly maxOutputTokens?: number;
    readonly observer?: import("@zhixing-ai/agent-engine/contracts").ModelChargeObserver;
    readonly enter?: <T>(begin: () => Promise<T>) => Promise<T>;
    readonly close?: (usage?: import("../types/llm.js").ModelUsageReading | "undelivered") => Promise<void>;
  }>;
  consume(input: {
    readonly usageId: string;
    readonly tokens: number;
    readonly modelUsage?: import("../types/llm.js").TokenUsage;
  }): Promise<void>;
}

// Different clients can receive separate copies of the same signed lease.
// Its live commitments must be visible even before a correction is payable.
const liveLeases = new Map<string, WeakRef<LeaseBudgetTracker>>();
const retiredLeases = new FinalizationRegistry<string>(digest => {
  if (!liveLeases.get(digest)?.deref()) liveLeases.delete(digest);
});

function trackerFor(lease: ResourceLease, supplied?: LeaseBudgetTracker) {
  const key = lease.digest;
  if (key) {
    const active = liveLeases.get(key)?.deref();
    if (active) return active;
  }
  const tracker = supplied ?? createLeaseBudgetTracker(lease.budget);
  if (key) {
    liveLeases.set(key, new WeakRef(tracker));
    retiredLeases.register(tracker, key);
  }
  return tracker;
}

/** A confirmed reservation and its bill share one key. Only the lease authority acknowledges a charge. */
export function bindLeaseMeter(
  lease: ResourceLease,
  scope: string,
  post: (
    method: "reserveUsage" | "consume",
    usage: { usageId: string; tokens?: number; calls: number; modelUsage?: import("../types/llm.js").TokenUsage },
  ) => Promise<void>,
  supplied?: LeaseBudgetTracker,
) {
  const tracker = trackerFor(lease, supplied);
  let index = 0;
  // The payer may still see the smaller reservation until it acknowledges
  // a correction. Guard both a new reservation and an already queued start.
  function checkOutstanding(usageId: string, extraTokens = 0) {
    const budget = tracker.snapshot();
    if (budget.committedTokens + extraTokens <= budget.leaseMaxTokens) return;
    for (const [id, , bill] of tracker.pendingReservations()) {
      if (!bill || id === usageId) continue;
      const message = "Resource cumulative usage tokens exceeds budget";
      if (!extraTokens) throw new ExecutionStartRefusedError("budget_exceeded", "cancelled", message);
      throw new TypeError(message);
    }
  }
  const meter: ModelCallResourceMeter = {
    budgetSnapshot: () => tracker.snapshot(),
    async reserve(input) {
      const id = input.attemptId ?? input.callIndex;
      if (id === undefined) throw new TypeError("Missing model attempt identity");
      const usageId = usageKey(scope, id);
      checkOutstanding(usageId, input.tokenUpperBound);
      await post("reserveUsage", { usageId, tokens: input.tokenUpperBound, calls: 1 });
      tracker.recordReserved(usageId, input.tokenUpperBound);
      return {
        usageId,
        observer: { observe(reading) {
          const extra = modelConsumption({ ...reading, authoritative: false }, input.tokenUpperBound);
          if (extra) tracker.recordBill?.(usageId, { ...extra, provisional: true });
        } },
        enter(begin) { checkOutstanding(usageId); return begin(); },
      };
    },
    async consume({ usageId, tokens, modelUsage }) {
      // Keep a reported amount separate from acknowledgement. On a lost
      // reply the original id, bill and payer are the only valid retry.
      tracker.recordBill?.(usageId, { tokens, modelUsage });
      const usage = { usageId, ...(tokens === 0 ? {} : { tokens }), calls: 1, ...(modelUsage && { modelUsage }) };
      try { await post("consume", usage); }
      catch (error) {
        if (error instanceof TypeError) throw error;
        await post("consume", usage);
      }
      tracker.recordConsumed(usageId, tokens);
    },
  };
  return { meter, nextCallIndex: () => ++index };
}
