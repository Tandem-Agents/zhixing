import type {
  ArtifactRef,
  AuthorityError,
  ConversationRunState,
  Digest,
  IsoTime,
  JsonValue,
  InteractionDisplay,
  JobRunState,
  Signature,
  TurnSource,
  WireContractV1,
} from "./foundation.js";
import type {
  WireSchemaIdentity,
  WireSchemaV1,
} from "../types/distributed.js";
import type {
  AssignmentActivationProof,
  AuthorityEpochRef,
  ControlLease,
  DataPlaneTicket,
  InteractionAnswerAuthority,
  ReservableResourceLease,
  RootResourceWorkload,
  SurfaceAssetGrant,
} from "./authorization.js";
import type {
  AnchorTransferAbort,
  AnchorTransferCommit,
  AuthorityCatalog,
  DisasterRecoveryAbort,
  DisasterRecoveryCommand,
  ConversationTransferAbort,
  ConversationTransferCommit,
  HomeTrustEventBody,
  HomeTrustEventWithBody,
  ReadyProof,
  SourceFreezeProof,
} from "./identity.js";
import type {
  DeferredGlobalIntent,
  GlobalStagedMutation,
  JobGlobalStagedMutation,
  SessionStagedMutation,
  WorksceneAppliedResult,
} from "./state.js";
import type { ControlEnvelope, IngressContext } from "./protocol.js";

export type UncertainResolutionTargetState = "queued" | "cancelled" | "failed";

export type ControlResultBody =
  | { t: "input"; runId: string; queuedPosition: number }
  | { t: "cancel"; runState: ConversationRunState }
  | {
      // 冻结的有序批次:候选选择与逐 run 终态在同一权威决定内定格,
      // 重放消费该结果而不重新枚举候选。
      t: "cancel-batch";
      conversationId: string;
      runs: Array<{
        runId: string;
        runState: ConversationRunState;
        source: TurnSource;
        ingressId: string;
      }>;
    }
  | { t: "session-write"; revision: number }
  | { t: "session-create"; conversationId: string }
  | { t: "global-write"; revision: number }
  | { t: "job-run"; jobRunId: string }
  | { t: "job-cancel"; runState: JobRunState }
  | {
      t: "uncertain-resolve";
      state: UncertainResolutionTargetState | "uncertain";
      factDigest: Digest;
    }
  | { t: "delivery-resolve"; applied: boolean };

export type ControlResult = WireSchemaV1<"ControlResult"> &
  (
    | { status: "ok"; body: ControlResultBody }
    | { status: "rejected"; error: AuthorityError }
  );

export type ControlRecord =
  | {
      t: "received";
      requestId: string;
      envelope: ControlEnvelope | { ref: ArtifactRef };
      ingress?: IngressContext;
    }
  | {
      t: "applied";
      requestId: string;
      result: ControlResult | { ref: ArtifactRef };
      authorityRevision: number;
    }
  | {
      t: "asset-grant-issued";
      grant: SurfaceAssetGrant;
    }
  | {
      t: "asset-grant-revoked";
      grantId: string;
      reason: "session-deleted" | "surface-revoked" | "superseded";
    }
  | {
      t: "authority-time-frontier";
      frontier: IsoTime;
    };

/** Latest-wins snapshot in one conversation-owned deferred-intent stream. */
export type IntentStreamRecord = {
  t: "intent";
  intent: DeferredGlobalIntent;
};

export interface DispatchRejectionProof
  extends WireSchemaV1<"DispatchRejectionProof"> {
  assignmentId: string;
  executorId: string;
  dispatchDigest: Digest;
  error: AuthorityError;
  lastRecordSeq: number;
  ledgerDigest: Digest;
  signature: Signature;
}

export interface DispatchConflictProof
  extends WireSchemaV1<"DispatchConflictProof"> {
  assignmentId: string;
  executorId: string;
  acceptedDispatchRef: ArtifactRef;
  conflictingDispatchRef: ArtifactRef;
  acceptedActivationDigest: Digest;
  conflictingActivationDigest: Digest;
  receivedRecordSeq: number;
  receivedLedgerDigest: Digest;
  error: { code: "idempotency-conflict"; retryable: false };
  signature: Signature;
}

export type DispatchConflictPayload = Omit<
  DispatchConflictProof,
  "signature"
>;

export type SupersedeProof = WireSchemaV1<"SupersedeProof"> &
  (
    | {
        assignmentId: string;
        executorId: string;
        fence: { fenceSeq: number; requestId: string };
        decision: "not-started-fenced";
        lastRecordSeq: number;
        ledgerDigest: Digest;
        signature: Signature;
      }
    | {
        assignmentId: string;
        executorId: string;
        fence: { fenceSeq: number; requestId: string };
        decision: "already-started";
        lastRecordSeq: number;
        ledgerDigest: Digest;
        signature: Signature;
      }
  );

export type CancelProofCommon = WireContractV1 & {
  assignmentId: string;
  executorId: string;
  authority: AuthorityEpochRef;
  lastRecordSeq: number;
  usageFinal: { reportDigest: Digest; upToUsageSeq: number };
  ledgerDigest: Digest;
  issuedAt: IsoTime;
  signature: Signature;
};

export type CancelProofCause =
  | {
      cause: "owner-fence";
      fence: { fenceSeq: number; requestId: string };
      ticketDigest?: never;
      surfacePrincipal?: never;
    }
  | {
      cause: "abort-ticket";
      ticketDigest: Digest;
      surfacePrincipal: string;
      fence?: never;
    };

export type CancelProofDecision =
  | { decision: "not-started"; lastEffectSeq?: never }
  | { decision: "halted"; lastEffectSeq: number };

export type NotStartedCancelProof = CancelProofCommon &
  CancelProofCause &
  Extract<CancelProofDecision, { decision: "not-started" }>;

export type HaltedCancelProof = CancelProofCommon &
  CancelProofCause &
  Extract<CancelProofDecision, { decision: "halted" }>;

export type CancelProofBody = WireSchemaV1<"CancelProofBody"> &
  (NotStartedCancelProof | HaltedCancelProof);

export type AssignmentTerminationProof =
  | DispatchRejectionProof
  | Extract<SupersedeProof, { decision: "not-started-fenced" }>
  | NotStartedCancelProof;

export interface InteractionAnswerMirrorEntry {
  ordinal: number;
  seq: number;
  requestId: string;
  kind: "allow-once";
  outcome:
    | {
        t: "answered";
        authority: InteractionAnswerAuthority;
        decision: { allowed: boolean; reason?: string };
        decisionDigest: Digest;
        by: string;
      }
    | {
        t: "auto-resolved";
        decision: "denied";
        reason: "no-interactive-surface" | "policy-fail-closed";
      }
    | {
        t: "cancelled";
        via: "cancel-fence" | "abort-ticket" | "run-end" | "backpressure";
      }
    | { t: "expired" };
  at: IsoTime;
}

/**
 * 执行端运行时在本指派里累计达阈值的信任沉淀事实（不是交互）。随交互镜像回到 owner，
 * 由 owner 按已认证清单推导范围、核对模式与贡献后接纳为 context 规则。
 */
export interface TrustSedimentFact {
  pattern: { tool: string; argument: string };
  riskLevel: "low" | "medium" | "high";
  /** 触发沉淀的那次操作；owner 据此核对模式是它的代表建议模式。 */
  operation: { tool: string; arguments: Record<string, JsonValue> };
  /** 贡献时间线；用户贡献带产生它的确认请求 id。 */
  contributors: Array<{ origin: "user" | "steward"; timestamp: number; requestId?: string }>;
}

export interface TrustSedimentMirrorEntry {
  ordinal: number;
  seq: number;
  /** 沉淀在本指派内的身份（`trust-sediment:<序号>`），与交互请求 id 不冲突。 */
  requestId: string;
  kind: "trust-sediment";
  sediment: TrustSedimentFact;
  at: IsoTime;
}

/**
 * 执行端安全评价选出的一条持久用户规则（context/global）的命中事实：只说明哪条规则被匹配，
 * 不改变授权结论。随交互镜像回到 owner，由规则权威按指派已认证范围核对后累计。
 */
export interface TrustRuleHitFact {
  ruleId: string;
}

export interface TrustRuleHitMirrorEntry {
  ordinal: number;
  seq: number;
  /** 命中在本指派内的身份（`trust-rule-hit:<序号>`），与交互请求、沉淀 id 不冲突。 */
  requestId: string;
  kind: "trust-rule-hit";
  hit: TrustRuleHitFact;
  at: IsoTime;
}

export type InteractionMirrorEntry =
  | InteractionAnswerMirrorEntry
  | TrustSedimentMirrorEntry
  | TrustRuleHitMirrorEntry;

export interface InteractionMirrorBatchPayload
  extends WireSchemaV1<"InteractionMirrorBatch"> {
  assignmentId: string;
  executorId: string;
  previousDigest: Digest;
  entries: InteractionMirrorEntry[];
  mirrorDigest: Digest;
}

export type InteractionMirrorBatch = InteractionMirrorBatchPayload & {
  signature: Signature;
};

export interface InteractionSettlementStreamProof {
  readonly v: 2;
  readonly assignmentId: string;
  readonly executorId: string;
  readonly ticketDigest: Digest;
  readonly sourceLastSeq: number;
  readonly sourceChainDigest: Digest;
  readonly targetInteractionRecordSeq: number;
  readonly projectedRecordSeq: number;
  readonly upToRecordSeq: number;
  readonly lastStreamSeq: number;
  readonly streamDigest: Digest;
  readonly ledgerChainDigest: Digest;
  readonly signature: Signature;
}

/** Local execution address. The signed dispatch and live leases still authorize all work. */
export interface AssignmentEngineBinding {
  readonly v: 1;
  readonly runId: string;
  readonly inputDigest: Digest;
  readonly authorityId: string;
  readonly deviceDigest: Digest;
  readonly providerIds: readonly string[];
}

export interface AssignmentEngineRun {
  /** The original authority may retain a synchronous check for the physical start. */
  readonly authorize?: () => Promise<void | (() => void)>;
  readonly binding: AssignmentEngineBinding;
  readonly mode: "open" | "resume" | "deliver";
  readonly readApproval: (requestId: string) => Promise<{
    readonly approved: boolean;
    readonly reason?: string;
    /** Snapshot of the original approved edit. Schema and permissions still require revalidation. */
    readonly editedArgs?: Record<string, JsonValue>;
  } | undefined>;
}

export interface ToolOutputRequest {
  readonly run: import("./authorization.js").ExecutionRef;
  readonly index: number;
  /** Omit the page to inspect the selected published reference. */
  readonly page?: ToolOutputPage;
}

export type ToolOutputView = import("../types/messages.js").PublishedToolOutput & {
  readonly count: number;
  readonly bytes?: Uint8Array;
}

export interface ToolOutputPage {
  readonly ref: import("../types/messages.js").ToolOutputRef;
  readonly offset: number;
  readonly limit: number;
}

export interface AssignmentEngineAuthority {
  readToolOutput?(binding: AssignmentEngineBinding, page: ToolOutputPage): Promise<Uint8Array>;
  readonly id: string;
  /** Expiry cannot conservatively charge a known, still-unacknowledged bill. */
  unpaidAttempts?(binding: AssignmentEngineBinding): Promise<readonly string[]>;
  cancelAndCheck?(binding: AssignmentEngineBinding, payer?: () => Promise<{
    readonly assignmentId: string;
    readonly modelCallResourceMeter: import("./ports.js").ModelCallResourceMeter;
  }>): Promise<boolean>;
  verifyWriterStop?(binding: AssignmentEngineBinding, openFactDigest: string): Promise<void>;
  inspect(binding: AssignmentEngineBinding): Promise<"missing" | "active" | "recoverable" | "terminal" | {readonly status:"uncertain"; readonly terminalSeq:number}>;
}

type AssignmentRecordV1Body =
  (
    | {
        t: "received";
        envelope: { ref: ArtifactRef };
        activation: AssignmentActivationProof;
      }
    | {
        t: "dispatch-rejected";
        dispatchDigest: Digest;
        reason: AuthorityError;
      }
    | { t: "control-lease-renewed"; lease: ControlLease }
    | { t: "supersede-fenced"; fenceSeq: number; requestId: string }
    | { t: "started"; engine?: AssignmentEngineBinding }
    | {
        t: "interaction-requested";
        requestId: string;
        kind: "allow-once";
        toolName: string;
        display: InteractionDisplay;
        issuedAt: IsoTime;
        ttlMs: number;
        expiresAt: IsoTime;
      }
    | {
        t: "interaction-finished";
        requestId: string;
        /** A manual job needs its signed admission proof on local replay, even after ticket retirement. */
        jobTicket?: DataPlaneTicket;
        /** Local data bound to decisionDigest. Keep edits out of the public mirror. */
        approval?: Exclude<import("../confirmation/types.js").ConfirmationDecision,
          { kind: "allow-once" | "deny" | "expired" | "cancelled" }>;
        kind: "allow-once";
        outcome:
          | {
              t: "answered";
              authority: InteractionAnswerAuthority;
              decision: { allowed: boolean; reason?: string };
              decisionDigest: Digest;
              by: string;
            }
          | {
              t: "auto-resolved";
              decision: "denied";
              reason: "no-interactive-surface" | "policy-fail-closed";
            }
          | {
              t: "cancelled";
              via:
                | "cancel-fence"
                | "abort-ticket"
                | "run-end"
                | "backpressure";
            }
          | { t: "expired" };
      }
    | {
        t: "trust-sediment";
        requestId: string;
        sediment: TrustSedimentFact;
      }
    | {
        t: "trust-rule-hit";
        requestId: string;
        hit: TrustRuleHitFact;
      }
    | {
        t: "staged-mutation";
        seq: number;
        domain: "session" | "global";
        mutation:
          | SessionStagedMutation
          | GlobalStagedMutation
          | JobGlobalStagedMutation;
        requestId: string;
        expected?: { anchorEpoch: number };
      }
    | {
        t: "side-effect-started";
        effectSeq: number;
        kind: "tool-mutation" | "external-call";
        toolName: string;
        summary: string;
        target: "workspace-file" | "external-service" | "device-system";
      }
    | {
        t: "side-effect-completed";
        effectSeq: number;
        status: "ok" | "failed" | "aborted";
        resultDigest?: Digest;
      }
    | {
        t: "abort-requested";
        via: "owner-fence";
        refId: string;
      }
    | {
        t: "abort-requested";
        via: "abort-ticket";
        refId: string;
        surfacePrincipal: string;
      }
    | { t: "halted"; proof: CancelProofBody }
    | {
        t: "execution-failed";
        reason: string;
        usageFinal: { reportDigest: Digest; upToUsageSeq: number };
      }
    | {
        t: "bundle_sealed";
        bundle: { ref: ArtifactRef };
        mutationBatch?: { ref: ArtifactRef };
      }
    | { t: "acked"; commitRevision: number }
    | { t: "mirrored"; upTo: number; ordinal: number; mirrorDigest: Digest }
  );

type AssignmentRecordV1 = AssignmentRecordV1Body extends infer RecordBody
  ? RecordBody extends object
    ? RecordBody & { readonly v: 1 }
    : never
  : never;

type AssignmentRecordV2 =
  | {
      readonly v: 2;
      readonly t: "interaction-stream-projection-enabled";
      readonly legacyUpToRecordSeq: number;
    }
  | {
      readonly v: 2;
      readonly t: "interaction-stream-projected";
      readonly assignmentId: string;
      readonly upToRecordSeq: number;
      readonly lastStreamSeq: number;
      readonly streamDigest: Digest;
    }
  | {
      readonly v: 2;
      readonly t: "cancel-proof-owner-accepted";
    }
  | {
      readonly v: 2;
      readonly t: "interaction-settlement-owner-accepted";
      readonly assignmentId: string;
      readonly ticketDigest: Digest;
      readonly settlementVersion: 1;
    }
  | {
      readonly v: 2;
      readonly t: "interaction-settlement-owner-accepted";
      readonly assignmentId: string;
      readonly ticketDigest: Digest;
      readonly settlementVersion: 2;
      /**
       * 结算前缀里有启用投影之后的交互结果时必带；只有沉淀等非交互镜像条目时，流投影
       * 义务为空、不带（由同一已验证前缀推导，不由请求方选择）。
       */
      readonly streamProof?: InteractionSettlementStreamProof;
    };

type AssignmentRecordV3 =
  (Extract<AssignmentRecordV1Body, { t: "received" | "control-lease-renewed" }>) & {
    readonly v: 3;
    readonly effectiveAcceptedAt: IsoTime;
  };

export type AssignmentRecord = WireSchemaIdentity<"AssignmentRecord"> &
  (AssignmentRecordV1 | AssignmentRecordV2 | AssignmentRecordV3);

export interface AssignmentEntry {
  recordSeq: number;
  body: AssignmentRecord;
}

export interface MutationBatch extends WireSchemaV1<"MutationBatch"> {
  assignmentId: string;
  records: Array<Extract<AssignmentRecord, { t: "staged-mutation" }>>;
  count: number;
  digest: Digest;
}

export type PublishRecord =
  | {
      t: "publish-decision";
      assignmentId: string;
      batch: { ref: ArtifactRef };
      sessionCount: number;
      globalCount: number;
      outcomes: Array<{
        seq: number;
        outcome:
          | {
              t: "granted";
              targetRevision: number;
              appliedResult?: WorksceneAppliedResult;
            }
          | { t: "conflicted"; error: AuthorityError };
      }>;
    }
  | {
      t: "publish-progress";
      assignmentId: string;
      domain: "session" | "global";
      upToSeq: number;
      state: "pending" | "settled";
    };

export type GovernorRecord =
  | {
      t: "queued";
      reservationId: string;
      admissionClass: import("./authorization.js").AdmissionClass;
      workload: RootResourceWorkload;
    }
    | {
        t: "dequeue";
        workload: RootResourceWorkload;
        reason: "cancelled" | "failed" | "expired";
      }
  | { t: "reserve"; lease: ReservableResourceLease }
  | {
      t: "usage-reserved";
      rootReservationId: string;
      reservationId: string;
      usageId: string;
      tokens?: number;
      calls?: number;
      costMinor?: number;
    }
  | {
      t: "consume";
      /** Actual metering for a model response that exceeded the per-request estimate. */
      modelUsage?: import("../types/llm.js").TokenUsage;
      usageSeq: number;
      rootReservationId: string;
      reservationId: string;
      usageId: string;
      tokens?: number;
      calls?: number;
      costMinor?: number;
    }
  | { t: "settle" | "release" | "reclaim"; reservationId: string };

export interface FinalOutboxRecord {
  t: "final";
  conversationId: string;
  runId: string;
  commitRevision: number;
  digest: Digest;
  state: "pending" | "published" | "expired";
}

export type TransferRecord = WireSchemaV1<"TransferRecord"> &
  (
    | {
        t: "prepared";
        requestId: string;
        transferId: string;
        sourceDeviceId: string;
        targetDeviceId: string;
        conversationId: string;
        sourceOwnerEpoch: number;
        nextOwnerEpoch: number;
      }
    | {
        t: "frozen";
        transferId: string;
        manifest: ArtifactRef;
        proof: SourceFreezeProof;
      }
    | {
        t: "imported";
        transferId: string;
        manifestDigest: Digest;
        importedRecordBase: ArtifactRef;
      }
    | {
        t: "committed";
        transferId: string;
        commit: ConversationTransferCommit;
      }
    | {
        t: "tombstoned";
        transferId: string;
        commitDigest: Digest;
        at: IsoTime;
      }
    | {
        t: "aborted";
        transferId: string;
        abort: ConversationTransferAbort;
      }
    | {
        t: "anchor-prepared";
        mode: "planned";
        requestId: string;
        transferId: string;
        sourceDeviceId: string;
        targetDeviceId: string;
        sourceAnchorEpoch: number;
        nextAnchorEpoch: number;
        readyProof: ReadyProof;
        trustTransition: HomeTrustEventWithBody<
          Extract<HomeTrustEventBody, { t: "issuer-transition"; reason: "migration" }>
        >;
      }
    | {
        t: "anchor-fenced";
        mode: "planned";
        transferId: string;
        sourceAnchorEpoch: number;
        recoveryCheckpointDigest: Digest;
        at: IsoTime;
      }
    | {
        t: "anchor-frozen";
        mode: "planned";
        transferId: string;
        checkpoint: ArtifactRef;
        catalog: AuthorityCatalog;
        catalogRef: ArtifactRef;
        proof: SourceFreezeProof;
      }
    | {
        t: "anchor-imported";
        mode: "planned";
        transferId: string;
        checkpointDigest: Digest;
        authorityCatalogDigest: Digest;
      }
    | {
        t: "anchor-committed";
        mode: "planned";
        transferId: string;
        commit: Extract<AnchorTransferCommit, { mode: "planned" }>;
      }
    | {
        t: "anchor-tombstoned";
        mode: "planned";
        transferId: string;
        commitDigest: Digest;
        at: IsoTime;
      }
    | {
        t: "anchor-aborted";
        mode: "planned";
        transferId: string;
        abort: AnchorTransferAbort;
      }
    | {
        t: "anchor-prepared";
        mode: "disaster-recovery";
        transferId: string;
        prepare: Extract<DisasterRecoveryCommand, { op: "prepare" }>;
      }
    | {
        t: "anchor-imported";
        mode: "disaster-recovery";
        transferId: string;
        imported: Extract<DisasterRecoveryCommand, { op: "import" }>;
      }
    | {
        t: "anchor-committed";
        mode: "disaster-recovery";
        transferId: string;
        commit: Extract<AnchorTransferCommit, { mode: "disaster-recovery" }>;
      }
    | {
        t: "anchor-tombstoned";
        mode: "disaster-recovery";
        transferId: string;
        commitDigest: Digest;
        at: IsoTime;
      }
    | {
        t: "anchor-aborted";
        mode: "disaster-recovery";
        transferId: string;
        abort: DisasterRecoveryAbort;
      }
  );
