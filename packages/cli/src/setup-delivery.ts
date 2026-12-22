/**
 * 投递基础设施组装 — serve 和 repl 共用
 *
 * 职责：
 * - 创建 OutboxRegistry（顺序层，per-target FIFO）
 * - 组装 conversation 使用的权威 delivery 生产链
 * - 两条链路共享 per-target FIFO Outbox
 *
 * 不关心通道具体类型（飞书/Slack/...），只依赖 Delivery 拥有的有限发送效果端口。
 * 不关心运行模式（REPL/serve），两端调用方式一样。
 */

import { type RuntimeExecutionProfile, createEventBus } from "@zhixing-ai/core";
import { artifactReadCapacity, projectionReadCapacity } from "./serve/artifact-read-capacity.js";
import { createConversationAuthorityVerifier, type ConversationAuthorityVerifier } from './serve/conversation-authority-verifier.js';
import { type PermissionRule } from "@zhixing-ai/core/security";
import {
  AuthorityDeliveryPipeline,
  DeliveryAuthority,
  DeliveryTransportRegistry,
  DEFAULT_AUTHORITY_DELIVERY_CONFIG,
  type AuthorityDeliveryEventMap,
  type AuthorityDeliveryStats,
  type DeliveryStatusNotice,
  type DeliveryStatusPage,
  type DeliverySubjectCursor,
  type OutboxEvent,
  type OutboxRegistry,
} from "@zhixing-ai/core/delivery";
import {
  createChannelDeliveryEffect,
  type ChannelDeliveryEffectSource,
} from "@zhixing-ai/core/delivery/channel-effect";
import type {
  AuthorityError,
  CapabilityDescriptor,
  CredentialBindingDescriptor,
  CrossDeviceModelSelectionIntent,
  DeviceIdentity,
  EnvironmentPort,
  EnvironmentRequirement,
  ExecutionAssetBundle,
  ExecutionManifest,
  ExplicitEnvironmentSelection,
  GlobalStatePort,
  JobExecutionInstruction,
  SecretStorePort,
  TrustRuleSnapshot,
  WorksceneAppliedResult,
  WorkspaceBindingAdminPort,
  WorkspaceBindingMigrationPort,
  WorkspaceBindingRecoveryPort,
} from "@zhixing-ai/core/contracts";
import {
  canonicalize,
  createSignedCapabilityDescriptor,
  createSignedExecutorVersionInventory,
  compareCanonicalStrings,
  createAuthorityPrincipalMethodGuard,
  EXECUTION_PROTOCOL_VERSION,
  ExecutorCapabilityDirectory,
  matchManifest,
  MODEL_EXECUTION_PROTOCOL_VERSION,
  normalizeTrustRulesForSnapshot,
  protocolDigest,
  type ExecutorCapabilitySnapshot,
  type ProtocolSignatureVerifier,
  type ProtocolSigner,
} from "@zhixing-ai/core/protocol";
import { SerialTaskQueue } from "@zhixing-ai/core/persistence";
import {
  runInMaintenanceContext,
  StorageMaintenanceTaskRunner,
  type DeviceCapacityArbiterPort,
  type StorageMaintenanceGovernorPort,
} from "@zhixing-ai/core/resources";
import {
  deriveEnvironmentRequirement,
  executionProfileForEnvironment,
  EnvironmentProbeOwner,
  ExecutorSelectionRequiredError,
  preflightWorkspaceRequirement,
  selectExecutorForEnvironment,
  WorkspaceBindingCatalog,
  workspaceCatalogGenerationStorageKey,
  WorkspaceProbeHandler,
  type WorkspaceProbePort,
} from "@zhixing-ai/core/environment";
import { AnchorRubricGlobalStateAdapter } from "@zhixing-ai/core/rubrics";
import { AnchorSkillGlobalStateAdapter, SkillCatalogChangeRelay } from "@zhixing-ai/core/skills/global-state";
import { AnchorWorksceneGlobalStateAdapter, isWorksceneDeletedAt, WORKSCENE_AUTHORITY_PROJECTION_ID } from "@zhixing-ai/core/workscene";
import { parseConversationId } from "@zhixing-ai/core/conversation";
import {
  DeliveryUncertainResolutionApplicationService,
  type DeliveryUncertainResolutionApplication,
} from "@zhixing-ai/core/delivery/application";
import type { AdvancementRubricArtifactPort } from "@zhixing-ai/core/advancement/application";
import {
  FileArtifactStore,
  FileAuthorityCommitLog,
  type SurfaceAssetCoordinator,
} from "@zhixing-ai/core/authority";
import type { ControlAdmissionJournal } from "@zhixing-ai/owner-kernel/control-admission";
import type { AnchorResourceGovernor } from "@zhixing-ai/owner-kernel/resource-governor";
import type {
  ConversationAssignmentCredentialPolicy,
} from "@zhixing-ai/owner-kernel/conversation-assignment-authority";
import type { JobAssignmentCredentialPolicy } from "@zhixing-ai/owner-kernel/job-assignment-authority";
import type {
  GlobalMutationCommitParticipant,
} from "@zhixing-ai/owner-kernel/global-mutation-participant";
import {
  createOwnerDeliveryLifecycleBinding,
  createOwnerDeliveryParticipant,
  type OwnerDeliveryLifecycleBinding,
  type OwnerDeliveryParticipant,
} from "@zhixing-ai/owner-kernel/delivery";
import type { ExecutorResourceGovernor } from "@zhixing-ai/executor";
import {
  DeviceKey,
  deviceIdFromPublicKey,
  enrollDeviceIdentity,
} from "@zhixing-ai/mesh/device-identity";

import * as fsp from "node:fs/promises";
import path from "node:path";
import {
  FileExecutionSnapshotVersionStore,
  FileExecutorCapabilityDirectoryStore,
  FileTrustRuleSnapshotCatalog,
} from "./executor-snapshot-version-store.js";
import { loadOrCreateDeviceKey } from "./serve/mesh-device-key.js";
import {
  createSurfaceAssetAuthority,
  rebindSurfaceAssetAuthority,
} from "./serve/surface-asset-authority.js";
import { openHomeAuthoritySources, type HomeAuthoritySourcesLease } from "./serve/home-authority-sources.js";
import { beginLogPhase, logFailureEvidence, observeLogPhase } from "@zhixing-ai/core/logging";
import { unavailableJobTools } from "./serve/job-runtime-tool-selection.js";
import { SchedulerCapabilityGapError } from "./serve/scheduler-capability-gap.js";
import { CredentialExposureAuthority } from "./serve/credential-exposure-authority.js";
import {
  StartupRollback,
  type StartupCleanupHandle,
} from "./serve/startup-rollback.js";
import {
  FileExecutionAssetCache,
  type ExecutionAssetCatalogPort,
  type ExecutionAssetV2SyncSource,
} from "./serve/execution-asset-cache.js";
import {
  createExecutionAssetV2SyncHandler,
  type ExecutionSnapshotV2SyncHandler,
} from "./serve/execution-snapshot-v2-sync.js";
import { executorSupportsCrossDeviceV2 } from "./serve/workscene-runtime-projection.js";
import type { InstalledAuthorityGeneration } from "./serve/planned-anchor-transfer.js";
import { FileWorkspaceProbePersistence } from "./serve/workspace-probe-persistence.js";
import { FileWorkspaceBindingGenerationPersistenceFactory } from "./serve/workspace-binding-generation-persistence.js";
import { FileWorkspaceBindingCatalogPersistence } from "./serve/workspace-binding-catalog-persistence.js";

/** 状态发现与 uncertain 列表的每页条数。 */
const DELIVERY_STATUS_PAGE_SIZE = 64;

export const INSTALLED_AUTHORITY_GENERATION_PARTICIPANTS = Object.freeze([
  "runtime-epoch",
  "delivery-authority",
  "control-admission",
  "resource-governor",
  "surface-assets",
  "workscene-global-state",
  "skill-global-state",
  "rubric-global-state",
] as const);

export interface InstalledAuthorityGenerationReceipt {
  readonly generation: InstalledAuthorityGeneration;
  readonly participants: typeof INSTALLED_AUTHORITY_GENERATION_PARTICIPANTS;
}

export interface PlannedAnchorReadySnapshot {
  readonly configuredCapabilities: {
    readonly providers: readonly string[];
    readonly mcpServers: readonly string[];
    readonly channels: readonly string[];
  };
  readonly protocolRevision: string;
  readonly assetRevision: string;
  readonly serviceRevision: string;
  readonly credentialRevision: string;
}

export interface PlannedAnchorReadinessPort {
  snapshot(): Promise<PlannedAnchorReadySnapshot>;
  reserve(input: {
    readonly transferId: string;
    readonly expiresAt: string;
  }): Promise<PlannedAnchorReadySnapshot>;
  release(transferId: string): Promise<void>;
}

export function createProductionAnchorReadySnapshot(input: {
  readonly configurationSnapshot: unknown;
  readonly assetRevision: string;
  readonly credentialRevision: string;
  readonly anchorEnabled: boolean;
  readonly executorEnabled: boolean;
}): PlannedAnchorReadySnapshot {
  const configured = plannedAnchorCapabilities(input.configurationSnapshot);
  return Object.freeze({
    configuredCapabilities: configured.capabilities,
    protocolRevision: protocolDigest("PlannedAnchorProtocolRevision", 1, {
      executableVersion: configured.executableVersion,
      executionProtocolVersion: EXECUTION_PROTOCOL_VERSION,
    }),
    assetRevision: input.assetRevision,
    serviceRevision: protocolDigest("PlannedAnchorServiceRevision", 1, {
      capabilities: configured.capabilities,
      anchor: input.anchorEnabled,
      executor: input.executorEnabled,
    }),
    credentialRevision: input.credentialRevision,
  });
}

export function createPlannedAnchorReadinessCoordinator(
  snapshot: () => Promise<PlannedAnchorReadySnapshot>,
): {
  readonly port: PlannedAnchorReadinessPort;
  runRevisionChange<T>(operation: () => Promise<T>): Promise<T>;
} {
  const operations = new SerialTaskQueue();
  let reservation: {
    readonly transferId: string;
    readonly expiresAt: string;
  } | undefined;
  const port: PlannedAnchorReadinessPort = Object.freeze({
    snapshot: () => operations.run(snapshot),
    reserve: (input: {
      readonly transferId: string;
      readonly expiresAt: string;
    }) => operations.run(async () => {
      if (reservation && reservation.transferId !== input.transferId) {
        throw new Error("Another duty-device migration owns the readiness reservation");
      }
      const current = await snapshot();
      reservation = Object.freeze({ ...input });
      return current;
    }),
    release: (transferId: string) => operations.run(async () => {
      if (reservation?.transferId === transferId) reservation = undefined;
    }),
  });
  return Object.freeze({
    port,
    runRevisionChange: <T>(operation: () => Promise<T>) => operations.run(async () => {
      if (reservation) {
        throw new Error("Execution assets are reserved by a duty-device migration");
      }
      return operation();
    }),
  });
}

export interface AuthorityRuntimeStack {
  readonly conversationAuthority: ConversationAuthorityVerifier;
  readonly anchorEpoch: number;
  readonly localDomainId: string;
  readonly localOwnerEpoch: number;
  readonly localGovernorEpoch: number;
  readonly deviceId: string;
  readonly identityKey: DeviceKey;
  readonly identity: DeviceIdentity;
  readonly executorId: string;
  readonly signer: ProtocolSigner;
  readonly verifier: ProtocolSignatureVerifier;
  readonly authority: DeliveryAuthority;
  readonly deliveryLifecycle?: OwnerDeliveryLifecycleBinding;
  readonly authorityLog: FileAuthorityCommitLog;
  /** 技能目录结构变化的宿主级中继；Server 启动时订阅并投影为 skill.changed。非锚点宿主上没有适配器上报，不会发出。 */
  readonly skillCatalogEvents: SkillCatalogChangeRelay;
  readonly localExecutorEnabled: boolean;
  readonly executorLog: FileAuthorityCommitLog;
  readonly artifacts: FileArtifactStore;
  readonly rubricArtifacts: AdvancementRubricArtifactPort;
  readonly storageMaintenance?: StorageMaintenanceGovernorPort;
  readonly surfaceAssets: SurfaceAssetCoordinator;
  readonly checkpointRetention: import("@zhixing-ai/core/authority").ArtifactCheckpointRetentionPort;
  readonly participant: OwnerDeliveryParticipant;
  readonly controlAdmission: ControlAdmissionJournal;
  readonly localControlAdmission: ControlAdmissionJournal;
  readonly executorCapabilities: ExecutorCapabilityDirectory;
  /** 权威存储日志的工作计量端口（只记录），供同一宿主内的其他存储日志沿用。 */
  readonly storageRecords?: import("@zhixing-ai/core/logging").LogRecordPort;
  readonly resourceGovernor: AnchorResourceGovernor;
  readonly executorResourceGovernor: ExecutorResourceGovernor;
  readonly environment?: EnvironmentPort;
  readonly workspaceBindingAdmin?: WorkspaceBindingAdminPort;
  readonly workspaceBindingMigration?: WorkspaceBindingMigrationPort;
  readonly workspaceBindingRecovery?: WorkspaceBindingRecoveryPort;
  readonly workspaceProbe?: WorkspaceProbePort;
  readonly environmentProbeOwner?: EnvironmentProbeOwner;
  readonly globalState?: GlobalStatePort;
  readonly rubricGlobalState?: AnchorRubricGlobalStateAdapter;
  readonly globalMutationParticipants: readonly GlobalMutationCommitParticipant[];
  readonly installSchedulerGlobalState: (state: GlobalStatePort) => () => void;
  readonly rebindInstalledAuthority: (
    generation: InstalledAuthorityGeneration,
  ) => Promise<InstalledAuthorityGenerationReceipt>;
  readonly recoverWorksceneState: () => Promise<void>;
  readonly replayWorksceneMutation: (
    requestId: string,
  ) => Promise<WorksceneAppliedResult | null>;
  readonly installWorksceneCleanup: (
    cleanup: (
      sceneId: string,
      conversationIds: readonly string[],
      /** 场景内最后一步：会话都已移除，接着移除场景目录。 */
      final: boolean,
    ) => Promise<void>,
  ) => void;
  readonly workspaceCatalog: () => readonly {
    executorId: string;
    deviceId: string;
    deviceName: string;
    bindingRef: string;
    displayName: string;
    workspaceBindingRevision: number;
  }[];
  /** 按 digest 精确读权限快照（当前及在途租约引用的旧快照），不常驻全集。 */
  readonly permissionSnapshotFor: (
    digest: string,
  ) => Promise<TrustRuleSnapshot | undefined>;
  readonly latestPermissionSnapshot: () => Promise<TrustRuleSnapshot | undefined>;
  readonly executionAssetCatalog: ExecutionAssetCatalogPort;
  readonly currentExecutionAssetBundle: () => Promise<ExecutionAssetBundle | undefined>;
  readonly currentExecutionAssetSyncV2?: () => Promise<ExecutionAssetV2SyncSource | undefined>;
  readonly executionAssetsV2SyncHandler?: ExecutionSnapshotV2SyncHandler;
  readonly installExecutionAssetBundle: (
    bundle: ExecutionAssetBundle,
  ) => Promise<ExecutorCapabilitySnapshot>;
  readonly currentExecutorSnapshot: () => Promise<ExecutorCapabilitySnapshot>;
  readonly currentExecutionDigest: () => import("@zhixing-ai/core/contracts").Digest;
  readonly plannedAnchorReadiness: PlannedAnchorReadinessPort;
  readonly commitExtensionDecision: <T>(operation: () => Promise<T>) => Promise<T>;
  readonly installPermissionSnapshot: (
    snapshot: TrustRuleSnapshot,
  ) => Promise<ExecutorCapabilitySnapshot>;
  readonly acceptExecutorSnapshot: (
    snapshot: ExecutorCapabilitySnapshot,
  ) => Promise<void>;
  readonly refreshLocalExecutorSnapshot: (
    permissionSnapshotHighWater?: number,
  ) => Promise<{
    readonly snapshot: ExecutorCapabilitySnapshot;
    readonly deviceDigest: string;
  }>;
  readonly synchronizeExecutorBaseline?: (target: {
    readonly executorId: string;
    readonly synchronizePermission: (
      snapshot: TrustRuleSnapshot,
      executionAssets?: import("./serve/execution-snapshot-mesh.js").ExecutionAssetBundleProvider,
      executionAssetsV2?: ExecutionAssetV2SyncSource,
    ) => Promise<ExecutorCapabilitySnapshot>;
  }) => Promise<ExecutorCapabilitySnapshot>;
  readonly reconcileTrustedDevices: (
    identities: readonly DeviceIdentity[],
    authorizedDeviceIds: readonly string[],
  ) => void;
  readonly prepareConversationAssignment: (input: {
    readonly conversationId: string;
    readonly executionProfile: RuntimeExecutionProfile;
    readonly permissionRules: readonly PermissionRule[];
    readonly environment?: ExplicitEnvironmentSelection;
    readonly modelSelection?: CrossDeviceModelSelectionIntent;
    readonly allowLegacyV1FollowRole?: boolean;
    readonly requiresV2InputSources?: boolean;
    readonly recentExecutorId?: string;
    readonly targets?: readonly {
      readonly executorId: string;
      readonly deviceId: string;
      readonly synchronizePermission: (
        snapshot: TrustRuleSnapshot,
        executionAssets?: import("./serve/execution-snapshot-mesh.js").ExecutionAssetBundleProvider,
        executionAssetsV2?: ExecutionAssetV2SyncSource,
      ) => Promise<ExecutorCapabilitySnapshot>;
    }[];
  }) => Promise<PreparedConversationAssignmentAuthority>;
  readonly prepareLocalConversationAssignment: (input: {
    readonly conversationId: string;
    readonly executionProfile: RuntimeExecutionProfile;
    readonly permissionRules: readonly PermissionRule[];
    readonly environment?: ExplicitEnvironmentSelection;
    readonly modelSelection?: CrossDeviceModelSelectionIntent;
    readonly allowLegacyV1FollowRole?: boolean;
    readonly requiresV2InputSources?: boolean;
  }) => Promise<PreparedConversationAssignmentAuthority>;
  readonly prepareJobAssignment: (input: {
    readonly instruction: JobExecutionInstruction;
    readonly capabilities: {
      readonly tools: readonly string[];
      readonly mcpServers: readonly string[];
    };
    readonly modelSelection?: CrossDeviceModelSelectionIntent;
    readonly allowLegacyV1FollowRole?: boolean;
    /**
     * 按本次清单将写入的工作区要求与签发的工具集合给出冻结快照规则（范围推导见
     * jobRunTrustScopeInput，内置规则随工具集合）；不给时快照为空。
     */
    readonly permissionRulesFor?: (input: {
      readonly environment: Pick<EnvironmentRequirement, "workspace">;
      readonly tools: readonly string[];
    }) => readonly PermissionRule[];
    readonly targets?: readonly {
      readonly executorId: string;
      readonly deviceId: string;
      readonly synchronizePermission: (
        snapshot: TrustRuleSnapshot,
        executionAssets?: import("./serve/execution-snapshot-mesh.js").ExecutionAssetBundleProvider,
        executionAssetsV2?: ExecutionAssetV2SyncSource,
      ) => Promise<ExecutorCapabilitySnapshot>;
    }[];
  }) => Promise<{
    readonly executorId: string;
    readonly policy: JobAssignmentCredentialPolicy;
    readonly environment: EnvironmentRequirement;
  }>;
  readonly validateConversationRuntimeBinding: (input: {
    readonly assignmentId: string;
    readonly manifest: ExecutionManifest<"conversation">;
    readonly binding: ConversationRuntimeBinding;
  }) => Promise<AuthorityError | undefined>;
  readonly preflightLocalConversationEnvironment: (
    manifest: ExecutionManifest<"conversation">,
    assignmentId?: string,
  ) => Promise<{
    readonly workspaceRoot: string | null;
    readonly error?: AuthorityError;
  }>;
  readonly takeLocalConversationEnvironmentPreflight: (
    manifest: ExecutionManifest<"conversation">,
    assignmentId: string,
  ) => Promise<{
    readonly workspaceRoot: string | null;
    readonly error?: AuthorityError;
  }>;
  readonly releaseLocalConversationEnvironmentPreflight: (
    manifest: ExecutionManifest<"conversation">,
    assignmentId: string,
  ) => void;
  readonly validateLocalConversationManifest: (
    manifest: ExecutionManifest<"conversation">,
  ) => AuthorityError | undefined;
  readonly stopStorageMaintenance: () => Promise<void>;
  /**
   * 启动阶段的清理句柄:在任何资源取得之前注册进启动回滚事务,内部失败、外层
   * 启动失败与正常停机复用同一幂等 handle,维护任务恰一次停止。
   */
  readonly startupCleanup: StartupCleanupHandle;
}

export interface ConversationRuntimeBinding {
  readonly executionProfile: RuntimeExecutionProfile;
  readonly deviceDigest: string;
}

export interface PreparedConversationAssignmentAuthority {
  readonly executorId: string;
  readonly policy: ConversationAssignmentCredentialPolicy;
  readonly binding: ConversationRuntimeBinding;
  readonly environment: EnvironmentRequirement;
  readonly supportsCrossDeviceV2?: boolean;
}

export interface DeliveryStack {
  authorityDelivery: AuthorityDeliveryPipeline;
  /** Enables transport side effects after the RPC server is listening. */
  activate(): void;
  stats(): Promise<AuthorityDeliveryStats>;
  readonly lifecycle: DeliveryAcceptedWorkLifecyclePort;
  flush(): Promise<void>;
  quiesceForAuthorityTransfer(): Promise<void>;
  resumeAfterAuthorityTransfer(): Promise<void>;
  recoverInstalledAuthority(): Promise<void>;
  authority: DeliveryAuthority;
  authorityLog: FileAuthorityCommitLog;
  artifacts: FileArtifactStore;
  participant: OwnerDeliveryParticipant;
  controlAdmission: ControlAdmissionJournal;
  outboxRegistry: OutboxRegistry;
  /** 按主体精确补读：只读给出的条目各自修订号之后的那一段。 */
  subjectHistory: (
    cursors: readonly DeliverySubjectCursor[],
  ) => Promise<{ readonly notices: readonly DeliveryStatusNotice[]; readonly next: readonly DeliverySubjectCursor[] }>;
  /** 全局发现的一页：游标绑定日志与锚定代次，来源变了从头读并标明 reset。 */
  statusPage: (after: string | undefined) => Promise<DeliveryStatusPage>;
  /** 当前 uncertain 条目各自最新的通知：沿 uncertain 目录的有限一页，游标续读，来源变了从头读并标明 reset。 */
  uncertainNotices: (after: string | undefined) => Promise<DeliveryStatusPage>;
  onStatus: (
    listener: (notice: DeliveryStatusNotice) => void | Promise<void>,
  ) => () => void;
  resolutionApplication: DeliveryUncertainResolutionApplication;
  startupCleanup: StartupCleanupHandle;
  stop: () => Promise<void>;
}

export interface DeliveryAcceptedWorkLifecyclePort {
  capture(): Promise<readonly { readonly id: string; readonly revision: string }[]>;
  install(input: import("@zhixing-ai/core/delivery").DeliveryLifecycleAdmission): Promise<void>;
  restore(input: import("@zhixing-ai/core/delivery").DeliveryLifecycleRestoration): Promise<void>;
  seal(operationId: string): Promise<void>;
  release(operationId: string): Promise<void>;
  read(
    operationId: string,
  ): Promise<readonly { readonly id: string; readonly revision: string }[]>;
  close(): void;
  settle(input: {
    readonly operationId: string;
    readonly strategy: "immediate" | "drain" | "cancel";
    readonly timeoutMs: number;
  }): Promise<void>;
  resume(): Promise<void>;
}

export interface SetupDeliveryOptions {
  channels: ChannelDeliveryEffectSource;
  zhixingHome: string;
  authorityRuntime: AuthorityRuntimeStack;
  logger: {
    info: (msg: string) => void;
    warn: (msg: string) => void;
    error: (msg: string) => void;
    debug?: (msg: string) => void;
  };
  /** 可选：观测 Outbox 事件（测试/调试；生产留空由 logger 承接） */
  onOutboxEvent?: (event: OutboxEvent) => void;
  startupRollback?: StartupRollback;
}

export interface ExecutorReadiness {
  readonly tools: readonly string[];
  readonly mcpServers: readonly string[];
  readonly credentialBindings: readonly Omit<
    CredentialBindingDescriptor,
    "revision"
  >[];
  readonly deviceScopedCredentialBindingIds: readonly string[];
  /** Opaque SecretStore commit generation; never published on protocol surfaces. */
  readonly credentialGeneration: string | null;
  /** 可选 v2 按连接发布的模型就绪描述（含免密连接，绝不为免密连接造假 credentialBindings）。 */
  readonly modelConnections?: readonly import("@zhixing-ai/core").ModelConnectionReadinessDescriptor[];
  /** 可选 v2 就绪用途角色列表。 */
  readonly readyRoles?: readonly import("@zhixing-ai/core").ModelRoleId[];
}

export interface SetupAuthorityRuntimeOptions {
  readonly records?: import("@zhixing-ai/core/logging").LogRecordPort;
  /** 装配各步骤的子阶段记录（启动阶段来源）；只用于观测。 */
  readonly phaseRecords?: import("@zhixing-ai/core/logging").LogRecordPort;
  readonly extensionReadiness?: (log: FileAuthorityCommitLog) => Promise<{ channels: readonly string[]; revision: string }>;
  readonly zhixingHome: string;
  readonly secretStore: SecretStorePort;
  readonly deviceKey?: DeviceKey;
  readonly trustedIdentities?: readonly DeviceIdentity[];
  readonly authorizedDeviceIds?: readonly string[];
  readonly executorId?: string;
  readonly anchorEpoch?: number;
  readonly installedAuthorityGeneration?: InstalledAuthorityGeneration;
  readonly configurationSnapshot?: unknown;
  /**
   * Omit only for the target-device local workspace settings process. In that
   * mode the previously published non-secret readiness is preserved while the
   * workspace projection advances.
   */
  readonly executorReadiness?: ExecutorReadiness | (() => ExecutorReadiness);
  readonly defaultConversationPermissionRules?: () => readonly PermissionRule[];
  /** Product projection after selecting a device; authority still validates and freezes it. */
  readonly projectConversationCapabilities?: (input: {
    readonly profile: RuntimeExecutionProfile;
    readonly ownerDeviceId: string;
    readonly executorDeviceId: string;
    readonly supportsCrossDeviceV2?: boolean;
    readonly capabilities: { readonly tools: readonly string[]; readonly mcpServers: readonly string[] };
  }) => RuntimeExecutionProfile;
  readonly enableAnchor?: boolean;
  readonly enableLocalExecutor?: boolean;
  /**
   * 只由宿主进程开启（serve 宿主与执行端专用宿主，均在取得 home 端口单例之后调用）：执行帧须先打开
   * 执行作用域才能开始分配，已离开执行帧且执行端租约明确到期的分配根由业务恢复退休。独立命令不开启。
   */
  readonly lostExecutionRetirement?: boolean;
  readonly resourceCandidateTtlMs?: number;
  readonly clock?: () => string;
  readonly storageMaintenance?: StorageMaintenanceGovernorPort;
  readonly deviceCapacity?: DeviceCapacityArbiterPort;
  readonly startupRollback?: StartupRollback;
}

function projectAdvancementRubricArtifacts(
  artifacts: FileArtifactStore,
): AdvancementRubricArtifactPort {
  const projection: AdvancementRubricArtifactPort = {
    readByDigest: async (digest) => {
      const ref = await artifacts.referenceForDigest(digest);
      return ref ? artifacts.get(ref) : undefined;
    },
    put: (bytes) => artifacts.put(bytes),
  };
  return Object.freeze(projection);
}

/** 顺序子阶段：进入下一段即结束上一段；只记录，不改变执行顺序与失败语义。 */
/** 技能目录观察或通知失败的诊断：提交已经成功，这里只留证据，不改变任何结果。 */
function recordSkillCatalogObservationFailure(
  records: import("@zhixing-ai/core/logging").LogRecordPort | undefined,
  phase: "observe" | "listener",
  error: unknown,
): void {
  records?.record(() => ({
    event: "skillCatalogObservationFailed",
    result: "failure",
    data: { phase, failure: logFailureEvidence(error) },
  }));
}

function sequentialLogPhases(records: import("@zhixing-ai/core/logging").LogRecordPort | undefined) {
  let current: ReturnType<typeof beginLogPhase> | undefined;
  return {
    enter(phase: string): void {
      current?.finish();
      current = records ? beginLogPhase(records, phase) : undefined;
    },
    end(...failure: [] | [unknown]): void {
      const phase = current;
      current = undefined;
      if (failure.length) phase?.finish(failure[0]);
      else phase?.finish();
    },
  };
}

export async function setupAuthorityRuntime(
  options: SetupAuthorityRuntimeOptions,
): Promise<AuthorityRuntimeStack> {
  // 清理所有权先于任何资源取得建立:恢复与首次日志使用会在本函数中途启动维护
  // 义务与定时任务,等函数返回后再注册,"恢复后、返回前失败"的窗口里就没有任何
  // 人持有停止句柄。闭包读取下方逐步赋值的资源变量,未构造的部分停止即空操作,
  // 因此注册点不需要判断"第一个可能启动维护的步骤在哪"。
  let authoritySources: HomeAuthoritySourcesLease | undefined;
  let authorityLog: FileAuthorityCommitLog | undefined;
  let executorLog: FileAuthorityCommitLog | undefined;
  let surfaceAssets: ReturnType<typeof createSurfaceAssetAuthority> | undefined;
  let worksceneGlobalState: AnchorWorksceneGlobalStateAdapter | undefined;
  let skillGlobalState: AnchorSkillGlobalStateAdapter | undefined;
  // 初次与换代后的技能适配器共用同一中继，换代时只比较、不重设基线
  const skillCatalogEvents = new SkillCatalogChangeRelay({
    onListenerError: (error) => recordSkillCatalogObservationFailure(options.records, "listener", error),
  });
  let stopSkillCatalogObserver: (() => void) | undefined;
  let rubricGlobalState: AnchorRubricGlobalStateAdapter | undefined;
  let schedulerGlobalState: GlobalStatePort | undefined;
  let workspaceBindings: WorkspaceBindingCatalog | undefined;
  let workspaceProbe: WorkspaceProbeHandler | undefined;
  const stopStorageMaintenance = async () => {
    stopSkillCatalogObserver?.();
    stopSkillCatalogObserver = undefined;
    await workspaceProbe?.stopRetentionMaintenance();
    await surfaceAssets?.stopStorageMaintenance();
    await worksceneGlobalState?.stop();
    await workspaceBindings?.stop();
    // 日志由本进程该 home 的统一入口持有；最后一个使用者释放时才停止其维护。
    await authoritySources?.close();
  };
  const startupRollback = options.startupRollback ?? new StartupRollback();
  const startupCleanup = startupRollback.register(
    "authorityRuntime.stopStorageMaintenance",
    stopStorageMaintenance,
  );
  const phases = sequentialLogPhases(options.phaseRecords);
  try {
    const authorityRoot = path.join(options.zhixingHome, "distributed-runtime");
    // 统一 home 入口：同进程同 home 的权威日志、制品库与活验签器只有一个 owner，
    // 固定领域定义在任何写入前已登记。commit 时间戳与本 stack 其余组件必须同钟:
    // 租约活性等判定以 commit.at 与注入时钟做差,分裂时钟会产生假过期。
    phases.enter("authority-open-sources");
    authoritySources = await openHomeAuthoritySources({
      home: options.zhixingHome,
      secretStore: options.secretStore,
      records: options.records,
      storageMaintenance: options.storageMaintenance,
      deviceCapacity: options.deviceCapacity,
      ...(options.clock ? { clock: options.clock } : {}),
    });
    const sources = authoritySources.sources;
    const artifacts = sources.artifacts;
    const rubricArtifacts = projectAdvancementRubricArtifacts(artifacts);
    const anchorEnabled = options.enableAnchor ?? true;
    authorityLog = anchorEnabled ? sources.authority : undefined;
    const localExecutorEnabled = options.enableLocalExecutor ?? true;
    phases.enter("authority-load-runtime");
    const ownerRuntime = anchorEnabled || localExecutorEnabled
      ? await Promise.all([
          import("@zhixing-ai/owner-kernel/control-admission"),
          import("@zhixing-ai/owner-kernel/resource-governor"),
        ]).then(([controlAdmission, resourceGovernor]) => ({
          ControlAdmissionJournal: controlAdmission.ControlAdmissionJournal,
          AnchorResourceGovernor: resourceGovernor.AnchorResourceGovernor,
        }))
      : undefined;
    const executorRuntime = localExecutorEnabled
      ? await import("@zhixing-ai/executor")
      : undefined;
    executorLog = localExecutorEnabled ? sources.executor : undefined;
    let anchorEpoch = options.anchorEpoch ?? 1;
    if (
      options.installedAuthorityGeneration &&
      options.installedAuthorityGeneration.anchorEpoch !== anchorEpoch
    ) {
      throw new Error("Installed authority generation does not match the configured anchor epoch");
    }
    let installedAuthorityGeneration = options.installedAuthorityGeneration;
    let authority = authorityLog
      ? new DeliveryAuthority({ log: authorityLog, anchorEpoch })
      : undefined;
    let participant = authority
      ? createOwnerDeliveryParticipant({ authority })
      : undefined;
    let deliveryLifecycle = authority
      ? createOwnerDeliveryLifecycleBinding({ authority })
      : undefined;
    let controlAdmission = authorityLog
      ? new ownerRuntime!.ControlAdmissionJournal(authorityLog, artifacts)
      : undefined;
    const localControlAdmission = executorLog
      ? new ownerRuntime!.ControlAdmissionJournal(executorLog, artifacts)
      : undefined;
    const key =
      options.deviceKey ?? (await loadOrCreateDeviceKey(options.secretStore));
    const identity = enrollDeviceIdentity(key, {
      displayName: "local-anchor",
      platform:
        process.platform === "win32"
          ? "windows"
          : process.platform === "darwin"
            ? "macos"
            : "linux",
      enrolledAt: new Date().toISOString(),
    });
    const trustedIdentities = new Map(
      [identity, ...(options.trustedIdentities ?? [])].map((candidate) => [
        candidate.deviceId,
        candidate,
      ]),
    );
    const authorizedDeviceIds = new Set(
      options.authorizedDeviceIds ?? [...trustedIdentities.keys()],
    );
    authorizedDeviceIds.add(identity.deviceId);
    // 与 C8 一样始终可验本机与当前信任记录中的成员签名；其余历史身份由日志在操作边界精确补齐。
    sources.bindLocalIdentity(identity);
    for (const candidate of trustedIdentities.values()) sources.identities.remember(candidate, true);
    const verifier = sources.verifier;
    const clock = options.clock ?? (() => new Date().toISOString());
    surfaceAssets = authorityLog
      ? createSurfaceAssetAuthority({
          authorityRoot,
          log: authorityLog,
          retentionLogs: [authorityLog, ...(executorLog ? [executorLog] : [])],
          ownsLogs: false,
          shared: sources.assetLifecycle(),
          artifacts,
          signer: key,
          verifier,
          anchorEpoch,
          storageMaintenance: options.storageMaintenance,
          clock,
        })
      : undefined;
    // 启动恢复没有任何调用在等它,但它决定权威何时可用:按恢复档准入,既不与
    // 小时级回收同档竞争,也不冒充前台抢占正在服务的请求。
    const recoveringAssets = surfaceAssets;
    phases.enter("authority-asset-recovery");
    if (recoveringAssets) {
      await runInMaintenanceContext("recovery", () =>
        recoveringAssets.recover(),
      );
    }
    const executorId = options.executorId ?? "executor:local";
    const capabilityDirectoryStore = new FileExecutorCapabilityDirectoryStore(
      path.join(authorityRoot, "executor-capability-directory.json"),
    );
    phases.enter("authority-capability-directory");
    let capabilityDirectoryEstablished =
      (await capabilityDirectoryStore.load()) !== undefined;
    const versionStore = localExecutorEnabled
      ? new FileExecutionSnapshotVersionStore(
          path.join(authorityRoot, "executor-snapshot-version.json"),
          clock,
        )
      : undefined;
    await versionStore?.assertCapabilityDirectoryCoherence(
      capabilityDirectoryEstablished,
    );
    phases.enter("authority-permission-snapshots");
    const permissionSnapshots = await FileTrustRuleSnapshotCatalog.open(
      path.join(authorityRoot, "permission-snapshots"),
      verifier,
      { ...(sources.integrity ? { integrity: sources.integrity } : {}) },
    );
    const executionAssets = new FileExecutionAssetCache(
      path.join(authorityRoot, "execution-assets.json"),
      artifacts,
      verifier,
    );
    phases.enter("authority-executor-capabilities");
    const executorCapabilities = await ExecutorCapabilityDirectory.open({
      verifier,
      store: capabilityDirectoryStore,
      isDeviceAuthorized: (deviceKeyId) => authorizedDeviceIds.has(deviceKeyId),
      allowInitialize: !capabilityDirectoryEstablished,
    });
    const resourceGuard = createAuthorityPrincipalMethodGuard({
      "resource-governor": [
        "reservation.enqueueRoot",
        "reservation.prepareAssignmentRoot",
        "reservation.prepareSystemJobRoot",
        "reservation.acquireRoot",
        "reservation.acquireChild",
        "reservation.reserveUsage",
        "reservation.consume",
        "reservation.settle",
        "reservation.release",
      ],
      // control 类轻推理治理边界（llm.complete / turn 后台维护）——最小方法面
      "control-llm": [
        "reservation.acquireRoot",
        "reservation.reserveUsage",
        "reservation.consume",
        "reservation.settle",
        "reservation.release",
      ],
      // Advancement callers own roots; the completion adapter only meters them.
      "advancement-control": [
        "reservation.acquireRoot",
        "reservation.settle",
        "reservation.release",
      ],
      "control-completion": [
        "reservation.reserveUsage",
        "reservation.consume",
      ],
      "advancement-review": [
        "reservation.acquireRoot",
        "reservation.reserveUsage",
        "reservation.consume",
        "reservation.settle",
        "reservation.release",
      ],
      "advancement-evidence": [
        "reservation.acquireChild",
        "reservation.reserveUsage",
        "reservation.consume",
        "reservation.settle",
        "reservation.release",
      ],
    });
    let resourceGovernor = authorityLog
      ? new ownerRuntime!.AnchorResourceGovernor({
          log: authorityLog,
          ...(options.phaseRecords ? { records: options.phaseRecords } : {}),
          signer: key,
          verifier,
          guard: resourceGuard,
          anchorEpoch,
          localExecutorId: executorId,
          reporterKeyFor: (candidateExecutorId) =>
            executorCapabilities.snapshotFor(candidateExecutorId)?.descriptor
              .signature.keyId,
          ...(options.resourceCandidateTtlMs === undefined
            ? {}
            : { candidateTtlMs: options.resourceCandidateTtlMs }),
          clock,
        })
      : undefined;
    const localOwnerEpoch = 1;
    const localGovernorEpoch = 1;
    const localDomainId = `local:${key.deviceId}`;
    const conversationSigningSchemas = new Set(['AuthorityCapability', 'ControlLease', 'OwnerControlGrant', 'DispatchEnvelope', 'EvidenceRequest']);
    const runtimeSigner: ProtocolSigner = {
      sign(schemaId, version, payload) {
        if (version === 2 && conversationSigningSchemas.has(schemaId)) {
          const tenure = (payload as { anchorEpoch?: number }).anchorEpoch;
          const current = sources.knownAnchorTenure();
          if (!anchorEnabled || tenure !== anchorEpoch || sources.knowsTrustDomain() &&
              (!current || current.anchorEpoch !== tenure || current.deviceId !== key.deviceId)) {
            throw new TypeError('Cannot sign conversation authority outside the current anchor tenure');
          }
        }
        return key.sign(schemaId, version, payload);
      },
    };
    const conversationAuthority = createConversationAuthorityVerifier({ sources, deviceId: key.deviceId, localOwnerEpoch, executorLog,
      standaloneAnchorEpoch: () => anchorEnabled ? anchorEpoch : undefined });
    phases.enter("authority-anchor-authorization");
    if (anchorEnabled) {
      const current = await sources.currentAnchorAuthorization(key.deviceId);
      if ((installedAuthorityGeneration && !current.tenure) || current.tenure?.deviceId === key.deviceId &&
          current.tenure.anchorEpoch !== anchorEpoch) {
        throw new Error('Anchor runtime generation does not match the verified trust tenure');
      }
    }
    const executorResourceGovernor = executorLog
      ? new executorRuntime!.ExecutorResourceGovernor({
          log: executorLog,
          ...(options.phaseRecords ? { records: options.phaseRecords } : {}),
          signer: key,
          verifier,
          guard: resourceGuard,
          executorId,
          localDomainId,
          localGovernorEpoch,
          ...(options.resourceCandidateTtlMs === undefined
            ? {}
            : { candidateTtlMs: options.resourceCandidateTtlMs }),
          lostExecutionRetirement: options.lostExecutionRetirement === true,
          clock,
        })
      : undefined;
    const publicationQueue = new SerialTaskQueue();
    let publishedWorkspaces: CapabilityDescriptor["workspaces"] = [];
    let publishedWorkspaceCatalog = {
      catalogGeneration: "catalog-uninitialized",
      state: "degraded" as "healthy" | "degraded",
    };
    let latestLocalExecutorPublication:
      | {
          readonly snapshot: ExecutorCapabilitySnapshot;
          readonly deviceDigest: string;
        }
      | undefined;
    const readinessSource = () => {
      const configured = options.executorReadiness;
      if (configured !== undefined) {
        return normalizeExecutorReadiness(
          typeof configured === "function" ? configured() : configured,
          key.deviceId,
        );
      }
      const published =
        executorCapabilities.snapshotFor(executorId)?.descriptor;
      if (!published) {
        throw new Error(
          "Local workspace settings require an established executor capability snapshot",
        );
      }
      return {
        tools: [...published.tools],
        mcpServers: [...published.mcpServers],
        credentialBindings: published.credentialBindings.map(
          ({ revision: _revision, ...binding }) => binding,
        ),
        credentialGeneration: null,
        ...(published.modelConnections?.length
          ? { modelConnections: published.modelConnections.map((entry) => ({ ...entry })) }
          : {}),
        ...(published.readyRoles?.length ? { readyRoles: [...published.readyRoles] } : {}),
      } satisfies NormalizedExecutorReadiness;
    };
    const deviceDigestFor = (
      readiness: NormalizedExecutorReadiness,
      workspaces: CapabilityDescriptor["workspaces"] = publishedWorkspaces,
      workspaceCatalog = publishedWorkspaceCatalog,
    ) =>
      protocolDigest("LocalTransitionConfiguration", 1, {
        configuration: options.configurationSnapshot ?? { profile: "default" },
        executorReadiness: {
          tools: readiness.tools,
          mcpServers: readiness.mcpServers,
          credentialBindings: readiness.credentialBindings,
          credentialGeneration: readiness.credentialGeneration,
          evidenceCapabilities: ["artifact", "file-diff", "log"],
          ...(readiness.modelConnections?.length
            ? { modelConnections: readiness.modelConnections }
            : {}),
          ...(readiness.readyRoles?.length ? { readyRoles: readiness.readyRoles } : {}),
        },
        workspaceCatalog: {
          catalogGeneration: workspaceCatalog.catalogGeneration,
          state: workspaceCatalog.state,
          workspaces: [...workspaces]
            .map((workspace) => ({ ...workspace }))
            .sort((left, right) =>
              left.bindingRef.localeCompare(right.bindingRef, "en-US"),
            ),
        },
      });
    const publishLocalExecutorSnapshot = async (
      permissionSnapshotHighWater: number,
      readiness = readinessSource(),
      workspaces: CapabilityDescriptor["workspaces"] = publishedWorkspaces,
      workspaceCatalog = publishedWorkspaceCatalog,
    ): Promise<{
      readonly snapshot: ExecutorCapabilitySnapshot;
      readonly deviceDigest: string;
    }> => {
      if (!versionStore) {
        throw new Error("Local executor role is not enabled on this device");
      }
      const deviceDigest = deviceDigestFor(
        readiness,
        workspaces,
        workspaceCatalog,
      );
      // 各步只加观测阶段，不改顺序与失败语义。
      const phase = <T>(name: string, work: () => Promise<T>) => observeLogPhase(options.phaseRecords, `executor-snapshot.${name}`, work);
      const executionAssetSnapshot = await phase("assets", () => executionAssets.current().catch(() => undefined));
      const executionAssetV2Snapshot = await phase("assets-v2", () => executionAssets.currentV2().catch(() => undefined));
      const inventoryDigest = protocolDigest("LocalTransitionInventory", 1, {
        deviceDigest,
        permissionSnapshotHighWater,
        executionAssetDigest: executionAssetSnapshot?.digest ?? null,
        ...(executionAssetV2Snapshot ? { executionAssetV2Digest: executionAssetV2Snapshot.digest } : {}),
      });
      const versionResolution = await phase("version", () => versionStore.synchronize(
        executorId,
        deviceDigest,
        inventoryDigest,
        { allowInitialize: !capabilityDirectoryEstablished },
      ));
      const capabilityRevision = versionResolution.deviceRevision;
      const versionedCredentialBindings = readiness.credentialBindings.map(
        (binding) => ({
          ...binding,
          revision: capabilityRevision,
        }),
      );
      const descriptor = createSignedCapabilityDescriptor(
        {
          executorId,
          revision: capabilityRevision,
          protocolVersion: readiness.modelConnections?.length
            ? MODEL_EXECUTION_PROTOCOL_VERSION
            : EXECUTION_PROTOCOL_VERSION,
          workspaces: workspaces.map((workspace) => ({ ...workspace })),
          tools: [...readiness.tools],
          mcpServers: [...readiness.mcpServers],
          credentialBindings: versionedCredentialBindings,
          ...(readiness.modelConnections?.length
            ? { modelConnections: readiness.modelConnections.map((entry) => ({ ...entry })) }
            : {}),
          ...(readiness.readyRoles?.length ? { readyRoles: [...readiness.readyRoles] } : {}),
          evidenceCapabilities: ["artifact", "file-diff", "log"],
          at: versionResolution.deviceGeneratedAt,
        },
        key,
      );
      const effectiveAssetRevision =
        executionAssetV2Snapshot?.snapshotRevision ??
        executionAssetSnapshot?.snapshotRevision ??
        FileExecutionAssetCache.emptyRevision();
      const inventory = createSignedExecutorVersionInventory(
        {
          executorId,
          inventoryRevision: versionResolution.inventoryRevision,
          capabilityRevision,
          configVersions: {
            runtimeConfigRev: capabilityRevision,
            modelProfileRev: capabilityRevision,
            policyRev: capabilityRevision,
          },
          assetVersions: {
            skillsRev: effectiveAssetRevision,
            rubricsRev: effectiveAssetRevision,
            promptAssetsRev: effectiveAssetRevision,
          },
          permissionSnapshotHighWater,
          credentialBindingRevisions: versionedCredentialBindings.map(
            ({ bindingId, revision }) => ({ bindingId, revision }),
          ),
          at: versionResolution.inventoryGeneratedAt,
        },
        key,
      );
      const snapshotUpdate = await phase("accept", () => executorCapabilities.accept({
        descriptor,
        inventory,
      }));
      if (!snapshotUpdate.ok) {
        throw new Error(
          `Local executor capability snapshot rejected: ${snapshotUpdate.error.message}`,
        );
      }
      const exposureLog = authorityLog;
      if (exposureLog) {
        await phase("bindings", () => new CredentialExposureAuthority({
          deviceId: key.deviceId,
          log: exposureLog,
          secretStore: options.secretStore,
        }).ensureActiveBindings({
          bindings: descriptor.credentialBindings,
          markedAt: descriptor.at,
        }));
      }
      await phase("establish", () => versionStore.markCapabilityDirectoryEstablished({
        executorId,
        deviceDigest,
        deviceRevision: versionResolution.deviceRevision,
        inventoryDigest,
        inventoryRevision: versionResolution.inventoryRevision,
      }));
      capabilityDirectoryEstablished = true;
      const publication = {
        snapshot: snapshotUpdate.snapshot,
        deviceDigest,
      };
      latestLocalExecutorPublication = publication;
      return publication;
    };
    phases.enter("authority-local-executor");
    if (localExecutorEnabled) {
      if (!options.deviceCapacity) {
        // Library callers that only exercise authority protocols may omit the
        // device runtime. Production assembly always supplies it; the local
        // environment ports remain physically absent otherwise.
      } else {
        const bindingRoot = path.join(authorityRoot, "workspace-bindings");
        const bindingArtifacts = new FileArtifactStore(
          path.join(bindingRoot, "artifacts"),
          { runReadStep: artifactReadCapacity(options.deviceCapacity) },
        );
        const bindingGenerationPersistence =
          new FileWorkspaceBindingGenerationPersistenceFactory({
            zhixingHome: options.zhixingHome,
          });
        const initialWorkspaceBindingLog = executorLog!;
        workspaceBindings = new WorkspaceBindingCatalog({
          rootPersistence: new FileWorkspaceBindingCatalogPersistence({
            zhixingHome: options.zhixingHome,
          }),
          initialGeneration: {
            log: initialWorkspaceBindingLog,
            persistence: bindingGenerationPersistence.create(
              "catalog-initial",
              initialWorkspaceBindingLog,
            ),
          },
          createGeneration: (generation) => {
            const log = new FileAuthorityCommitLog(
              path.join(
                bindingRoot,
                "catalogs",
                workspaceCatalogGenerationStorageKey(generation),
              ),
              bindingArtifacts,
              {
                storageMaintenance: options.storageMaintenance,
                runProjectionReadStep: projectionReadCapacity(options.deviceCapacity),
                records: options.records,
                startupProofs: true,
                integrity: sources.integrity,
                clock,
              },
            );
            return {
              log,
              persistence: bindingGenerationPersistence.create(
                generation,
                log,
              ),
            };
          },
          service: {
            deviceId: key.deviceId,
            executorId,
            verifier,
            capacity: options.deviceCapacity,
            capabilitySnapshot: async (publication) => {
              const nextCatalog = {
                catalogGeneration: publication.catalogGeneration,
                state: publication.state,
              };
              const nextWorkspaces = publication.workspaces.map(
                (workspace) => ({
                  ...workspace,
                }),
              );
              return publicationQueue.run(async () => {
                const publication = await publishLocalExecutorSnapshot(
                  await permissionSnapshots.highWater(),
                  readinessSource(),
                  nextWorkspaces,
                  nextCatalog,
                );
                publishedWorkspaceCatalog = nextCatalog;
                publishedWorkspaces = nextWorkspaces;
                return publication.snapshot.descriptor;
              });
            },
            versionInventory: async () =>
              (
                await publicationQueue.run(async () =>
                  publishLocalExecutorSnapshot(
                    await permissionSnapshots.highWater(),
                    readinessSource(),
                    publishedWorkspaces,
                  ),
                )
              ).snapshot.inventory,
            clock,
          },
          recoveryRunner: new StorageMaintenanceTaskRunner(
            options.storageMaintenance,
          ),
          storageMaintenance: options.storageMaintenance,
          clock,
        });
        await workspaceBindings.initialize();
        workspaceProbe = new WorkspaceProbeHandler({
          executorId,
          environment: workspaceBindings,
          log: executorLog!,
          persistence: new FileWorkspaceProbePersistence({
            zhixingHome: options.zhixingHome,
            authorityLog: executorLog!,
          }),
          signer: key,
          verifier,
          capacity: options.deviceCapacity,
          storageMaintenance: options.storageMaintenance,
          clock,
        });
        workspaceProbe.startRetentionMaintenance();
      }
    }
    const environmentProbeOwner = anchorEnabled
      ? new EnvironmentProbeOwner({
          signer: key,
          verifier,
          clock,
        })
      : undefined;
    let worksceneCleanup:
      | ((sceneId: string, conversationIds: readonly string[], final: boolean) => Promise<void>)
      | undefined;
    worksceneGlobalState = authorityLog
      ? new AnchorWorksceneGlobalStateAdapter({
          log: authorityLog,
          anchorEpoch,
          removeScene: (sceneId, conversationIds, final) => {
            if (!worksceneCleanup) {
              throw new Error("Workscene cleanup owner is not installed");
            }
            return worksceneCleanup(sceneId, conversationIds, final);
          },
          storageMaintenance: options.storageMaintenance,
          clock,
        })
      : undefined;
    skillGlobalState = authorityLog
      ? new AnchorSkillGlobalStateAdapter({
          log: authorityLog,
          anchorEpoch,
          clock,
          catalogChanges: skillCatalogEvents,
          onCatalogObservationError: (error) => recordSkillCatalogObservationFailure(options.records, "observe", error),
        })
      : undefined;
    // 基线必须早于宿主开放服务与任何提交，首个结构变化才不会被当作基线吞掉
    await skillGlobalState?.primeCatalogObservation();
    rubricGlobalState = authorityLog
      ? new AnchorRubricGlobalStateAdapter({
          log: authorityLog,
          artifacts,
          anchorEpoch,
          clock,
        })
      : undefined;
    phases.enter("authority-workscene-staging");
    await worksceneGlobalState?.initializeStagedPublishing();
    const executionAssetPublishQueue = new SerialTaskQueue();
    let routedGlobalState: GlobalStatePort | undefined;
    const ensurePublishedExecutionAssets = async (): Promise<void> => {
      if (!anchorEnabled || !routedGlobalState) return;
      const targetState = routedGlobalState;
      await executionAssetPublishQueue.run(async () => {
        await executionAssets.publishFromAuthority({
          state: targetState,
          anchorEpoch,
          signer: key,
          generatedAt: canonicalTime(clock(), "Execution asset snapshot time"),
        });
      });
    };
    routedGlobalState = worksceneGlobalState && skillGlobalState && rubricGlobalState
      ? createGlobalStateRouter(
          () => worksceneGlobalState!,
          () => skillGlobalState!,
          () => schedulerGlobalState,
          () => rubricGlobalState!,
          () => ensurePublishedExecutionAssets(),
          (error) =>
            recordSkillCatalogObservationFailure(
              options.records,
              "observe",
              error,
            ),
        )
      : undefined;
    const refreshLocalExecutorSnapshot = async (
      permissionSnapshotHighWater?: number,
    ): Promise<{
      readonly snapshot: ExecutorCapabilitySnapshot;
      readonly deviceDigest: string;
    }> => {
      if (anchorEnabled && routedGlobalState) {
        await ensurePublishedExecutionAssets().catch((error) =>
          recordSkillCatalogObservationFailure(
            options.records,
            "observe",
            error,
          ),
        );
      } else {
        await ensurePublishedExecutionAssets();
      }
      if (workspaceBindings) {
        await observeLogPhase(options.phaseRecords, "executor-snapshot.workspaces", () => workspaceBindings!.capabilitySnapshot());
        return publicationQueue.run(async () => {
          const refreshed = executorCapabilities.snapshotFor(executorId);
          if (
            !refreshed ||
            !latestLocalExecutorPublication ||
            latestLocalExecutorPublication.snapshot.descriptor.revision !==
              refreshed.descriptor.revision
          ) {
            throw new Error(
              "Workspace capability publication did not establish the local executor snapshot",
            );
          }
          return latestLocalExecutorPublication;
        });
      }
      return publicationQueue.run(async () =>
        publishLocalExecutorSnapshot(
          permissionSnapshotHighWater ??
            (await permissionSnapshots.highWater()),
        ),
      );
    };
    const currentExecutorSnapshot = async () =>
      (await refreshLocalExecutorSnapshot()).snapshot;
    const plannedAnchorReadinessSnapshot = async (): Promise<PlannedAnchorReadySnapshot> => {
      const extensions = await options.extensionReadiness?.(authorityLog!);
      const assetSnapshot = await executionAssets.current().catch(() => undefined);
      const assetSnapshotV2 = await executionAssets.currentV2().catch(() => undefined);
      const snapshot = isPlainRecord(options.configurationSnapshot)
        ? options.configurationSnapshot
        : {};
      const ready = createProductionAnchorReadySnapshot({
        configurationSnapshot: options.configurationSnapshot,
        assetRevision: assetSnapshotV2
          ? protocolDigest("PlannedAnchorAssetRevisionV2", 1, {
              v1: assetSnapshot?.digest ?? null,
              v2: assetSnapshotV2.digest,
            })
          : assetSnapshot?.digest ??
            protocolDigest("PlannedAnchorAssetRevision", 1, { state: "empty" }),
        credentialRevision: protocolDigest("PlannedAnchorCredentialRevision", 1, {
          generation: typeof snapshot.credentialGeneration === "string"
            ? snapshot.credentialGeneration
            : null,
          capabilities: plannedAnchorCapabilities(options.configurationSnapshot).capabilities,
        }),
        anchorEnabled,
        executorEnabled: localExecutorEnabled,
      });
      return extensions ? {
        ...ready,
        configuredCapabilities: { ...ready.configuredCapabilities, channels: extensions.channels },
        assetRevision: protocolDigest("PlannedAnchorExtensionAssets", 1, { base: ready.assetRevision, revision: extensions.revision }),
      } : ready;
    };
    const plannedAnchorReadiness = createPlannedAnchorReadinessCoordinator(
      plannedAnchorReadinessSnapshot,
    );
    const installPermissionSnapshot = async (
      snapshot: TrustRuleSnapshot,
    ): Promise<ExecutorCapabilitySnapshot> => {
      await permissionSnapshots.publish(snapshot);
      return currentExecutorSnapshot();
    };
    const installExecutionAssetBundle = async (
      bundle: ExecutionAssetBundle,
    ): Promise<ExecutorCapabilitySnapshot> => plannedAnchorReadiness.runRevisionChange(async () => {
      await executionAssets.installBundle(bundle);
      return currentExecutorSnapshot();
    });
    const acceptExecutorSnapshot = async (
      snapshot: ExecutorCapabilitySnapshot,
    ): Promise<void> => {
      const accepted = await executorCapabilities.accept(snapshot);
      if (!accepted.ok) {
        throw new Error(
          `Remote executor capability snapshot rejected: ${accepted.error.message}`,
        );
      }
    };
    const synchronizeExecutorBaseline: NonNullable<
      AuthorityRuntimeStack["synchronizeExecutorBaseline"]
    > = async (target) => {
      if (!anchorEnabled) {
        throw new Error("Anchor authority role is not enabled on this device");
      }
      await ensurePublishedExecutionAssets();
      const permissionPublication = await permissionSnapshots.publishRules({
        rules: options.defaultConversationPermissionRules?.() ?? [],
        signer: key,
        generatedAt: canonicalTime(clock(), "Permission snapshot time"),
      });
      const synchronized = await target.synchronizePermission(
        permissionPublication.snapshot,
        () => executionAssets.bundle(),
        await executionAssets.syncSourceV2(),
      );
      if (synchronized.descriptor.executorId !== target.executorId) {
        throw new TypeError(
          "Synchronized executor snapshot belongs to another executor",
        );
      }
      await acceptExecutorSnapshot(synchronized);
      return synchronized;
    };
    const prepareConversationAssignment = async (input: {
      readonly conversationId: string;
      readonly executionProfile: RuntimeExecutionProfile;
      readonly permissionRules: readonly PermissionRule[];
      readonly environment?: ExplicitEnvironmentSelection;
      readonly modelSelection?: CrossDeviceModelSelectionIntent;
      readonly allowLegacyV1FollowRole?: boolean;
      readonly requiresV2InputSources?: boolean;
      readonly recentExecutorId?: string;
      readonly targets?: readonly {
        readonly executorId: string;
        readonly deviceId: string;
      readonly synchronizePermission: (
        snapshot: TrustRuleSnapshot,
        executionAssets?: import("./serve/execution-snapshot-mesh.js").ExecutionAssetBundleProvider,
        executionAssetsV2?: ExecutionAssetV2SyncSource,
      ) => Promise<ExecutorCapabilitySnapshot>;
      }[];
    }): Promise<PreparedConversationAssignmentAuthority> => {
      if (!anchorEnabled) {
        throw new Error("Anchor authority role is not enabled on this device");
      }
      const inputExecutionProfile = normalizeRuntimeExecutionProfile(
        input.executionProfile,
      );
      const parsedConversation = parseConversationId(input.conversationId);
      // 各步只加观测阶段（发送关键路径的细分账），不改顺序、校验与失败语义。
      const phase = <T>(name: string, work: () => Promise<T>) => observeLogPhase(options.phaseRecords, `assign.${name}`, work);
      const worksceneId = parsedConversation.scope.kind === "workscene" ? parsedConversation.scope.sceneId : undefined;
      const sceneState = worksceneGlobalState;
      const worksceneRead =
        worksceneId !== undefined && sceneState
          ? await phase("workscene", () => sceneState.read(
              {
                kind: "workscene-get",
                sceneId: worksceneId,
              },
              {
                principal: {
                  kind: "host",
                  component: "conversation-assignment-owner",
                },
                requestId: `workscene-get:${input.conversationId}`,
                authority: { domain: "global", anchorEpoch },
                deadlineAt: new Date(Date.now() + 30_000).toISOString(),
              },
            ))
          : undefined;
      const workscene =
        worksceneRead?.kind === "workscene-get"
          ? (worksceneRead.scene ?? undefined)
          : undefined;
      // 场景已删、会话墓碑尚待后台清理写入的窗口内，不派发该场景会话的运行。按场景删除 tombstone 精确读，
      // 与输入准入、会话删除查询同一口径：只继承删除约束，不把“注册表里没有”当成删除。
      const sceneLog = authorityLog;
      if (worksceneId !== undefined && worksceneGlobalState && sceneLog) {
        const sceneId = worksceneId;
        const deleted = (await phase("workscene-deletion", () => sceneLog.transactDurableProjection(WORKSCENE_AUTHORITY_PROJECTION_ID,
          async (view) => ({ kind: "return" as const, value: await isWorksceneDeletedAt(view, sceneId) })))).value;
        if (deleted) throw new Error("Conversation workscene has been durably deleted");
      }
      const environmentRequirement = deriveEnvironmentRequirement({
        ...(input.environment ? { explicit: input.environment } : {}),
        ...(workscene ? { workscene } : {}),
      });
      const environmentProfile = executionProfileForEnvironment(
        inputExecutionProfile,
        environmentRequirement,
      );
      const profileForTarget = (target: ExecutorCapabilitySnapshot): RuntimeExecutionProfile =>
        normalizeRuntimeExecutionProfile(options.projectConversationCapabilities?.({
          profile: environmentProfile,
          ownerDeviceId: key.deviceId,
          executorDeviceId: target.descriptor.signature.keyId,
          supportsCrossDeviceV2: executorSupportsCrossDeviceV2(target.descriptor),
          capabilities: target.descriptor,
        }) ?? environmentProfile);
      const permissionPublication = await phase("permission-rules", () => permissionSnapshots.publishRules({
        rules: input.permissionRules,
        signer: key,
        generatedAt: canonicalTime(clock(), "Permission snapshot time"),
      }));
      const prepareTarget = (
        target: ExecutorCapabilitySnapshot,
        deviceDigest: string,
        environment: EnvironmentRequirement,
      ): PreparedConversationAssignmentAuthority => {
        const effectiveSelection = resolveEffectiveTargetModelSelection(
          target,
          input.modelSelection,
          input.allowLegacyV1FollowRole,
        );
        const modelSelectionError = validateTargetModelSelection(
          target,
          effectiveSelection,
        );
        if (modelSelectionError) {
          throw new Error(modelSelectionError);
        }
        const executionProfile = profileForTarget(target);
        const requiredCredentialBindings = requiredBindingsForRuntime(
          executionProfile,
          target.descriptor.credentialBindings,
          target.descriptor.modelConnections,
          effectiveSelection,
        );
        assertRuntimeAvailable(executionProfile, {
          tools: target.descriptor.tools,
          mcpServers: target.descriptor.mcpServers,
          credentialBindings: target.descriptor.credentialBindings,
          credentialGeneration: null,
        });
        const frozenEnvironment: EnvironmentRequirement = {
          ...environment,
          credentialBindings: requiredCredentialBindings.map(
            ({ service, bindingId }) => ({ service, bindingId }),
          ),
        };
        return {
          executorId: target.descriptor.executorId,
          policy: {
            credentialTtlMs: 24 * 60 * 60 * 1_000,
            manifestRequires: {
              ...target.inventory.configVersions,
              ...target.inventory.assetVersions,
            },
            manifestCapabilities: {
              protocolVersion: effectiveSelection
                ? MODEL_EXECUTION_PROTOCOL_VERSION
                : target.descriptor.protocolVersion,
              tools: executionProfile.tools,
              mcpServers: executionProfile.mcpServers,
              credentialBindings: requiredCredentialBindings,
              ...(effectiveSelection
                ? { modelSelection: structuredClone(effectiveSelection) }
                : {}),
            },
            permissionSnapshot: permissionPublication.snapshot,
            budget: { maxCalls: 64, maxTokens: 256_000 },
          },
          binding: { executionProfile, deviceDigest },
          environment: frozenEnvironment,
          supportsCrossDeviceV2:
            target.descriptor.executorId === executorId ||
            executorSupportsCrossDeviceV2(target.descriptor),
        };
      };
      const candidateErrors: Error[] = [];
      const candidates: Array<{
        snapshot: ExecutorCapabilitySnapshot;
        deviceId: string;
        deviceDigest: string;
      }> = [];
      const matchingRemoteTargets = (input.targets ?? []).filter(
        (candidate) =>
          !environmentRequirement.workspace ||
          candidate.deviceId === environmentRequirement.workspace.deviceId,
      );
      if (matchingRemoteTargets.length > 0) {
        await ensurePublishedExecutionAssets();
        const syncSourceV2 = await executionAssets.syncSourceV2();
        await phase("remote-candidates", async () => { for (const candidate of matchingRemoteTargets) {
          try {
            const synchronized = await candidate.synchronizePermission(
              permissionPublication.snapshot,
              () => executionAssets.bundle(),
              syncSourceV2,
            );
          if (synchronized.descriptor.executorId !== candidate.executorId) {
            throw new TypeError(
              "Synchronized executor snapshot belongs to another executor",
            );
          }
          await acceptExecutorSnapshot(synchronized);
          const target = executorCapabilities.snapshotFor(candidate.executorId);
          if (!target)
            throw new Error(
              "Target executor capability snapshot is unavailable",
            );
          if (
            input.requiresV2InputSources === true &&
            !executorSupportsCrossDeviceV2(target.descriptor)
          ) {
            throw new Error("Target executor does not support v2 message input sources");
          }
          const effectiveSelection = resolveEffectiveTargetModelSelection(
            target,
            input.modelSelection,
            input.allowLegacyV1FollowRole,
          );
          const modelSelectionError = validateTargetModelSelection(
            target,
            effectiveSelection,
          );
          if (modelSelectionError) {
            throw new Error(modelSelectionError);
          }
          assertRuntimeAvailable(profileForTarget(target), {
            tools: target.descriptor.tools,
            mcpServers: target.descriptor.mcpServers,
            credentialBindings: target.descriptor.credentialBindings,
            credentialGeneration: null,
          });
          candidates.push({
            snapshot: target,
            deviceId: candidate.deviceId,
            deviceDigest: protocolDigest("ExecutorRuntimeBinding", 1, target),
          });
        } catch (error) {
          candidateErrors.push(
            error instanceof Error ? error : new Error(String(error)),
          );
        }
      } });
      }
      if (
        localExecutorEnabled &&
        (!environmentRequirement.workspace ||
          environmentRequirement.workspace.deviceId === key.deviceId)
      ) {
        const publication = await phase("local-executor", () => refreshLocalExecutorSnapshot(
          permissionPublication.highWater,
        ));
        const target = publication.snapshot;
        const effectiveSelection = resolveEffectiveTargetModelSelection(
          target,
          input.modelSelection,
          input.allowLegacyV1FollowRole,
        );
        const modelSelectionError = validateTargetModelSelection(
          target,
          effectiveSelection,
        );
        if (modelSelectionError) {
          candidateErrors.push(new Error(modelSelectionError));
        } else {
          candidates.push({
            snapshot: target,
            deviceId: key.deviceId,
            deviceDigest: publication.deviceDigest,
          });
        }
      }
      const selection = selectExecutorForEnvironment(
        environmentRequirement,
        candidates.map(({ snapshot, deviceId }) => ({
          executorId: snapshot.descriptor.executorId,
          deviceId,
          descriptor: snapshot.descriptor,
        })),
        input.recentExecutorId,
      );
      if (selection.kind === "queued") {
        throw new AggregateError(
          candidateErrors,
          `Conversation environment is queued: ${selection.reason}`,
        );
      }
      if (selection.kind === "selection-required") {
        throw new ExecutorSelectionRequiredError(selection.candidates);
      }
      const selected = candidates.find(
        ({ snapshot }) =>
          snapshot.descriptor.executorId === selection.executorId,
      );
      if (!selected) {
        throw new Error("Selected executor capability snapshot disappeared");
      }
      return prepareTarget(
        selected.snapshot,
        selected.deviceDigest,
        selection.environment,
      );
    };
    const prepareLocalConversationAssignment: AuthorityRuntimeStack["prepareLocalConversationAssignment"] =
      async (input) => {
        if (!localExecutorEnabled) {
          throw new Error("Local executor role is not enabled on this device");
        }
        // 各步只加观测阶段，不改顺序、校验与失败语义。
        const phase = <T>(name: string, work: () => Promise<T>) => observeLogPhase(options.phaseRecords, `assign.${name}`, work);
        const permissionSnapshot = await phase("permission-latest", () => permissionSnapshots.latest());
        if (!permissionSnapshot) {
          throw new SchedulerCapabilityGapError(
            "Local conversation is waiting for a synchronized permission snapshot",
            1,
          );
        }
        const requestedRules = normalizeTrustRulesForSnapshot(input.permissionRules);
        const cachedRules = normalizeTrustRulesForSnapshot(permissionSnapshot.rules);
        if (canonicalize(requestedRules) !== canonicalize(cachedRules)) {
          throw new SchedulerCapabilityGapError(
            "Local conversation permissions are not present in the synchronized cache",
            permissionSnapshot.snapshotVersion,
          );
        }
        const environment = deriveEnvironmentRequirement({
          ...(input.environment ? { explicit: input.environment } : {}),
        });
        if (
          environment.workspace &&
          environment.workspace.deviceId !== key.deviceId
        ) {
          throw new TypeError(
            "Local conversation workspace must belong to its birth device",
          );
        }
        const executionProfile = executionProfileForEnvironment(
          normalizeRuntimeExecutionProfile(input.executionProfile),
          environment,
        );
        const publication = await phase("local-executor", () => refreshLocalExecutorSnapshot());
        const target = publication.snapshot;
        const effectiveSelection = resolveEffectiveTargetModelSelection(
          target,
          input.modelSelection,
          input.allowLegacyV1FollowRole,
        );
        const modelSelectionError = validateTargetModelSelection(
          target,
          effectiveSelection,
        );
        if (modelSelectionError) {
          throw new SchedulerCapabilityGapError(
            modelSelectionError,
            permissionSnapshot.snapshotVersion,
          );
        }
        assertRuntimeAvailable(executionProfile, {
          tools: target.descriptor.tools,
          mcpServers: target.descriptor.mcpServers,
          credentialBindings: target.descriptor.credentialBindings,
          credentialGeneration: null,
        });
        const credentialBindings = requiredBindingsForRuntime(
          executionProfile,
          target.descriptor.credentialBindings,
          target.descriptor.modelConnections,
          effectiveSelection,
        );
        const frozenWorkspace = environment.workspace
          ? target.descriptor.workspaces.find(
              (workspace) =>
                workspace.bindingRef === environment.workspace!.bindingRef &&
                target.descriptor.signature.keyId === environment.workspace!.deviceId,
            )
          : undefined;
        if (environment.workspace && !frozenWorkspace) {
          throw new SchedulerCapabilityGapError(
            "Local conversation workspace binding is not present in the synchronized executor snapshot",
            permissionSnapshot.snapshotVersion,
          );
        }
        const frozenEnvironment: EnvironmentRequirement = {
          ...(environment.deviceId === undefined
            ? {}
            : { deviceId: environment.deviceId }),
          ...(environment.evidenceKinds === undefined
            ? {}
            : { evidenceKinds: environment.evidenceKinds }),
          ...(environment.workspace
            ? {
                workspace: {
                  deviceId: environment.workspace!.deviceId,
                  bindingRef: frozenWorkspace!.bindingRef,
                  workspaceBindingRevision:
                    frozenWorkspace!.workspaceBindingRevision,
                },
              }
            : {}),
          credentialBindings: credentialBindings.map(
            ({ service, bindingId }) => ({ service, bindingId }),
          ),
        };
        return {
          executorId,
          policy: {
            credentialTtlMs: 24 * 60 * 60 * 1_000,
            manifestRequires: {
              ...target.inventory.configVersions,
              ...target.inventory.assetVersions,
            },
            manifestCapabilities: {
              protocolVersion: effectiveSelection
                ? MODEL_EXECUTION_PROTOCOL_VERSION
                : target.descriptor.protocolVersion,
              tools: executionProfile.tools,
              mcpServers: executionProfile.mcpServers,
              credentialBindings,
              ...(effectiveSelection
                ? { modelSelection: structuredClone(effectiveSelection) }
                : {}),
            },
            permissionSnapshot,
            budget: { maxCalls: 64, maxTokens: 256_000 },
          },
          binding: {
            executionProfile,
            deviceDigest: publication.deviceDigest,
          },
          environment: frozenEnvironment,
          supportsCrossDeviceV2: true,
        };
      };
    const prepareJobAssignment: AuthorityRuntimeStack["prepareJobAssignment"] = async (
      input,
    ) => {
      if (!anchorEnabled) {
        throw new Error("Anchor authority role is not enabled on this device");
      }
      const requestedTools = input.instruction.tools
        ? [...new Set(input.instruction.tools)].sort()
        : [...new Set(input.capabilities.tools)].sort();
      const unavailable = unavailableJobTools(new Set(requestedTools), input.capabilities.tools);
      const requestedMcpServers = [...new Set(input.capabilities.mcpServers)].sort();
      // job 清单不带工作区要求：快照规则与写入清单的环境按同一份要求推导
      const workspaceRequirement: Pick<EnvironmentRequirement, "workspace"> = {};
      const permissionPublication = await permissionSnapshots.publishRules({
        rules: input.permissionRulesFor?.({ environment: workspaceRequirement, tools: requestedTools }) ?? [],
        signer: key,
        generatedAt: canonicalTime(clock(), "Permission snapshot time"),
      });
      const candidates: ExecutorCapabilitySnapshot[] = [];
      if (input.targets?.length) {
        await ensurePublishedExecutionAssets();
        const syncSourceV2 = await executionAssets.syncSourceV2();
        for (const candidate of input.targets) {
          try {
            const synchronized = await candidate.synchronizePermission(
              permissionPublication.snapshot,
              () => executionAssets.bundle(),
              syncSourceV2,
            );
            if (synchronized.descriptor.executorId !== candidate.executorId) {
              throw new TypeError(
                "Synchronized executor snapshot belongs to another executor",
              );
            }
            await acceptExecutorSnapshot(synchronized);
            const accepted = executorCapabilities.snapshotFor(candidate.executorId);
            if (accepted) candidates.push(accepted);
          } catch {
            // A disappearing remote candidate is a recoverable capability gap;
            // another compatible executor may still accept this occurrence.
          }
        }
      }
      if (localExecutorEnabled) {
        candidates.push(
          (await refreshLocalExecutorSnapshot(permissionPublication.highWater))
            .snapshot,
        );
      }
      const selected = candidates
        .filter((candidate) => {
          const effectiveSelection = resolveEffectiveTargetModelSelection(
            candidate,
            input.modelSelection,
            input.allowLegacyV1FollowRole,
          );
          return (
            unavailable.length === 0 &&
            requestedTools.every((tool) => candidate.descriptor.tools.includes(tool)) &&
            requestedMcpServers.every((server) =>
              candidate.descriptor.mcpServers.includes(server),
            ) &&
            validateTargetModelSelection(candidate, effectiveSelection) === undefined
          );
        })
        .sort((left, right) =>
          Number(right.descriptor.executorId === executorId) -
            Number(left.descriptor.executorId === executorId) ||
          left.descriptor.executorId.localeCompare(right.descriptor.executorId),
        )[0];
      if (!selected) {
        throw new SchedulerCapabilityGapError(
          "Scheduled job is queued because no compatible executor is available",
          Math.max(
            1,
            ...candidates.map((candidate) => candidate.inventory.capabilityRevision),
          ),
        );
      }
      const effectiveSelection = resolveEffectiveTargetModelSelection(
        selected,
        input.modelSelection,
        input.allowLegacyV1FollowRole,
      );
      const credentialBindings =
        effectiveSelection !== undefined && selected.descriptor.modelConnections !== undefined
          ? requiredBindingsForRuntime(
              {
                tools: requestedTools,
                mcpServers: requestedMcpServers,
                providerIds: [],
              },
              selected.descriptor.credentialBindings,
              selected.descriptor.modelConnections,
              effectiveSelection,
            )
          : selected.descriptor.credentialBindings
              .map((binding) => ({
                service: binding.service,
                bindingId: binding.bindingId,
                revision: binding.revision,
              }))
              .sort((left, right) =>
                left.service.localeCompare(right.service) ||
                left.bindingId.localeCompare(right.bindingId),
              );
      return {
        executorId: selected.descriptor.executorId,
        policy: {
          credentialTtlMs: 24 * 60 * 60 * 1_000,
          manifestRequires: {
            ...selected.inventory.configVersions,
            ...selected.inventory.assetVersions,
          },
          manifestCapabilities: {
            protocolVersion: effectiveSelection
              ? MODEL_EXECUTION_PROTOCOL_VERSION
              : selected.descriptor.protocolVersion,
            tools: requestedTools,
            mcpServers: requestedMcpServers,
            credentialBindings,
            ...(effectiveSelection
              ? { modelSelection: structuredClone(effectiveSelection) }
              : {}),
          },
          permissionSnapshot: permissionPublication.snapshot,
          budget: { maxCalls: 64, maxTokens: 256_000 },
        },
        environment: {
          ...workspaceRequirement,
          credentialBindings: credentialBindings.map(
            ({ service, bindingId }) => ({ service, bindingId }),
          ),
        },
      };
    };
    const performLocalConversationEnvironmentPreflight = async (
      manifest: ExecutionManifest<"conversation">,
    ): Promise<{
      readonly workspaceRoot: string | null;
      readonly error?: AuthorityError;
    }> => {
      if (!workspaceBindings) {
        return manifest.environment.workspace
          ? {
              workspaceRoot: null,
              error: {
                code: "capability-gap",
                message: "Local workspace environment is unavailable",
                retryable: true,
              },
            }
          : { workspaceRoot: null };
      }
      const result = await preflightWorkspaceRequirement(
        workspaceBindings,
        manifest.environment,
      );
      if (result.ok) {
        if (result.state === "missing" && result.absolutePath) {
          try {
            await fsp.mkdir(result.absolutePath, { recursive: true });
            if (
              (await workspaceBindings.probePath(result.absolutePath)) !==
              "directory"
            ) {
              throw new Error("created workspace did not become a directory");
            }
          } catch (error) {
            return {
              workspaceRoot: null,
              error: {
                code: "capability-gap",
                message: `Workspace creation failed: ${
                  error instanceof Error ? error.message : String(error)
                }`,
                retryable: true,
              },
            };
          }
        }
        return { workspaceRoot: result.absolutePath ?? null };
      }
      return {
        workspaceRoot: null,
        error: {
          code:
            result.reason === "revision-conflict"
              ? "revision-conflict"
              : "capability-gap",
          message: `Workspace execution preflight failed: ${result.reason}`,
          retryable: true,
        },
      };
    };
    const environmentPreflights = new Map<
      string,
      {
        readonly promise: Promise<{
          readonly workspaceRoot: string | null;
          readonly error?: AuthorityError;
        }>;
        claimed: boolean;
      }
    >();
    const createEnvironmentPreflight = (
      key: string,
      manifest: ExecutionManifest<"conversation">,
      claimed: boolean,
    ): {
      readonly promise: Promise<{
        readonly workspaceRoot: string | null;
        readonly error?: AuthorityError;
      }>;
      claimed: boolean;
    } => {
      let promise!: Promise<{
        readonly workspaceRoot: string | null;
        readonly error?: AuthorityError;
      }>;
      promise = performLocalConversationEnvironmentPreflight(manifest).then(
        (result) => {
          if (
            result.error &&
            environmentPreflights.get(key)?.promise === promise
          ) {
            environmentPreflights.delete(key);
          }
          return result;
        },
        (error) => {
          if (environmentPreflights.get(key)?.promise === promise) {
            environmentPreflights.delete(key);
          }
          throw error;
        },
      );
      const entry = { promise, claimed };
      environmentPreflights.set(key, entry);
      return entry;
    };
    const preflightLocalConversationEnvironment = (
      manifest: ExecutionManifest<"conversation">,
      assignmentId?: string,
    ): Promise<{
      readonly workspaceRoot: string | null;
      readonly error?: AuthorityError;
    }> => {
      if (assignmentId === undefined) {
        return performLocalConversationEnvironmentPreflight(manifest);
      }
      const key = `${assignmentId}\u0000${manifest.digest}`;
      const existing = environmentPreflights.get(key);
      if (existing) return existing.promise;
      const entry = createEnvironmentPreflight(key, manifest, false);
      return entry.promise;
    };
    const takeLocalConversationEnvironmentPreflight = async (
      manifest: ExecutionManifest<"conversation">,
      assignmentId: string,
    ): Promise<{
      readonly workspaceRoot: string | null;
      readonly error?: AuthorityError;
    }> => {
      const key = `${assignmentId}\u0000${manifest.digest}`;
      let entry = environmentPreflights.get(key);
      if (!entry) {
        entry = createEnvironmentPreflight(key, manifest, true);
      } else {
        if (entry.claimed) {
          throw new Error(
            "Local conversation environment preflight was already claimed",
          );
        }
        entry.claimed = true;
      }
      return entry.promise;
    };
    const releaseLocalConversationEnvironmentPreflight = (
      manifest: ExecutionManifest<"conversation">,
      assignmentId: string,
    ): void => {
      environmentPreflights.delete(`${assignmentId}\u0000${manifest.digest}`);
    };
    const validateConversationRuntimeBinding = async (input: {
      readonly assignmentId: string;
      readonly manifest: ExecutionManifest<"conversation">;
      readonly binding: ConversationRuntimeBinding;
    }): Promise<AuthorityError | undefined> => {
      try {
        const profile = normalizeRuntimeExecutionProfile(
          input.binding.executionProfile,
        );
        const readiness = readinessSource();
        assertRuntimeAvailable(profile, readiness);
        if (input.binding.deviceDigest !== deviceDigestFor(readiness)) {
          return {
            code: "revision-conflict",
            message:
              "Executor device generation changed before durable receipt",
            retryable: true,
          };
        }
        const versionedBindings = readiness.credentialBindings.map(
          (binding) => ({
            ...binding,
            revision: input.manifest.requires.runtimeConfigRev,
          }),
        );
        const expectedBindings = requiredBindingsForRuntime(
          profile,
          versionedBindings,
          readiness.modelConnections,
          input.manifest.modelSelection,
        );
        if (
          canonicalize(input.manifest.tools) !== canonicalize(profile.tools) ||
          canonicalize(input.manifest.mcpServers) !==
            canonicalize(profile.mcpServers) ||
          canonicalize(input.manifest.credentialBindings) !==
            canonicalize(expectedBindings)
        ) {
          return {
            code: "revision-conflict",
            message: "Execution manifest does not bind the assembled runtime",
            retryable: true,
          };
        }
        return (
          await preflightLocalConversationEnvironment(
            input.manifest,
            input.assignmentId,
          )
        ).error;
      } catch (error) {
        return {
          code: "capability-gap",
          message:
            error instanceof Error
              ? error.message
              : "Runtime readiness is unavailable",
          retryable: true,
        };
      }
    };
    const validateLocalConversationManifest = (
      manifest: ExecutionManifest<"conversation">,
    ): AuthorityError | undefined => {
      if (!localExecutorEnabled) {
        return {
          code: "capability-gap",
          message: "Local executor role is not enabled on this device",
          retryable: true,
        };
      }
      const snapshot = executorCapabilities.snapshotFor(executorId);
      if (!snapshot) {
        return {
          code: "capability-gap",
          message: "Local executor capability snapshot is unavailable",
          retryable: true,
        };
      }
      const result = matchManifest(
        manifest,
        snapshot.descriptor,
        snapshot.inventory,
      );
      return result.ok ? undefined : result.error;
    };
    const rebindInstalledAuthority = async (
      generation: InstalledAuthorityGeneration,
    ): Promise<InstalledAuthorityGenerationReceipt> => {
      if (!authorityLog || !ownerRuntime || !anchorEnabled || !routedGlobalState) {
        throw new Error("Installed authority generation requires the anchor runtime");
      }
      const currentTenure = (await sources.currentAnchorAuthorization(key.deviceId)).tenure;
      if (!currentTenure || currentTenure.anchorEpoch !== generation.anchorEpoch || currentTenure.deviceId !== key.deviceId) {
        throw new Error('Installed authority generation does not match the verified trust tenure');
      }
      if (
        installedAuthorityGeneration &&
        canonicalize(installedAuthorityGeneration) === canonicalize(generation)
      ) {
        return Object.freeze({
          generation: installedAuthorityGeneration,
          participants: INSTALLED_AUTHORITY_GENERATION_PARTICIPANTS,
        });
      }
      if (
        !Number.isSafeInteger(generation.anchorEpoch) ||
        generation.anchorEpoch <= anchorEpoch ||
        generation.trustEpoch <= 0 ||
        generation.installLsn <= 0
      ) {
        throw new Error("Installed authority generation is stale or invalid");
      }
      const targetOrigin = await authorityLog.originCheckpoint();
      if (targetOrigin.logId !== generation.targetLogId) {
        throw new Error("Installed authority generation targets another authority log");
      }

      await worksceneGlobalState?.stop();

      const nextAuthority = new DeliveryAuthority({
        log: authorityLog,
        anchorEpoch: generation.anchorEpoch,
      });
      const nextParticipant = createOwnerDeliveryParticipant({
        authority: nextAuthority,
      });
      const nextControlAdmission = new ownerRuntime.ControlAdmissionJournal(
        authorityLog,
        artifacts,
      );
      const nextSurfaceAssetOptions = {
        authorityRoot,
        log: authorityLog,
        retentionLogs: [authorityLog, ...(executorLog ? [executorLog] : [])],
        ownsLogs: false,
        // 重绑沿用同一个资产生命周期索引，不另起实例。
        shared: sources.assetLifecycle(),
        artifacts,
        signer: key,
        verifier,
        anchorEpoch: generation.anchorEpoch,
        storageMaintenance: options.storageMaintenance,
        clock,
      } satisfies Parameters<typeof createSurfaceAssetAuthority>[0];
      const nextResourceGovernor = new ownerRuntime.AnchorResourceGovernor({
        log: authorityLog,
        ...(options.phaseRecords ? { records: options.phaseRecords } : {}),
        signer: key,
        verifier,
        guard: resourceGuard,
        anchorEpoch: generation.anchorEpoch,
        localExecutorId: executorId,
        reporterKeyFor: (candidateExecutorId) =>
          executorCapabilities.snapshotFor(candidateExecutorId)?.descriptor
            .signature.keyId,
        ...(options.resourceCandidateTtlMs === undefined
          ? {}
          : { candidateTtlMs: options.resourceCandidateTtlMs }),
        clock,
      });
      const nextWorkscene = new AnchorWorksceneGlobalStateAdapter({
        log: authorityLog,
        anchorEpoch: generation.anchorEpoch,
        removeScene: (sceneId, conversationIds, final) => {
          if (!worksceneCleanup) {
            throw new Error("Workscene cleanup owner is not installed");
          }
          return worksceneCleanup(sceneId, conversationIds, final);
        },
        storageMaintenance: options.storageMaintenance,
        clock,
      });
      const nextSkill = new AnchorSkillGlobalStateAdapter({
        log: authorityLog,
        anchorEpoch: generation.anchorEpoch,
        clock,
        catalogChanges: skillCatalogEvents,
        onCatalogObservationError: (error) => recordSkillCatalogObservationFailure(options.records, "observe", error),
      });
      // 与现有水位比较：换代期间已提交但未被观察到的结构变化在此补发一次
      await nextSkill.primeCatalogObservation();
      const nextRubric = new AnchorRubricGlobalStateAdapter({
        log: authorityLog,
        artifacts,
        anchorEpoch: generation.anchorEpoch,
        clock,
      });

      try {
        await nextWorkscene.initializeStagedPublishing();
      } catch (error) {
        nextWorkscene.stop();
        throw error;
      }

      const nextGlobalState = createGlobalStateRouter(
        () => nextWorkscene,
        () => nextSkill,
        () => undefined,
        () => nextRubric,
      );
      try {
        await executionAssets.publishFromAuthority({
          state: nextGlobalState,
          anchorEpoch: generation.anchorEpoch,
          signer: key,
          generatedAt: canonicalTime(clock(), "Execution asset snapshot time"),
        });
      } catch (error) {
        nextWorkscene.stop();
        throw error;
      }

      const nextSurfaceAssets = await runInMaintenanceContext(
        "recovery",
        () => rebindSurfaceAssetAuthority(surfaceAssets!, nextSurfaceAssetOptions),
      );

      authority = nextAuthority;
      participant = nextParticipant;
      deliveryLifecycle = createOwnerDeliveryLifecycleBinding({ authority: nextAuthority });
      controlAdmission = nextControlAdmission;
      surfaceAssets = nextSurfaceAssets;
      resourceGovernor = nextResourceGovernor;
      worksceneGlobalState = nextWorkscene;
      skillGlobalState = nextSkill;
      rubricGlobalState = nextRubric;
      schedulerGlobalState = undefined;
      anchorEpoch = generation.anchorEpoch;
      installedAuthorityGeneration = Object.freeze(structuredClone(generation));
      return Object.freeze({
        generation: installedAuthorityGeneration,
        participants: INSTALLED_AUTHORITY_GENERATION_PARTICIPANTS,
      });
    };
    phases.enter("authority-execution-assets");
    if (routedGlobalState) {
      await ensurePublishedExecutionAssets();
      if (localExecutorEnabled) await refreshLocalExecutorSnapshot();
      stopSkillCatalogObserver = skillCatalogEvents.onChanged(() => {
        void ensurePublishedExecutionAssets()
          .then(() =>
            localExecutorEnabled ? refreshLocalExecutorSnapshot() : undefined,
          )
          .catch((error) =>
            recordSkillCatalogObservationFailure(
              options.records,
              "observe",
              error,
            ),
          );
      });
    }
    phases.end();
    return {
      get anchorEpoch() {
        return anchorEpoch;
      },
      conversationAuthority,
      localDomainId,
      localOwnerEpoch,
      localGovernorEpoch,
      deviceId: key.deviceId,
      identityKey: key,
      identity,
      executorId,
      localExecutorEnabled,
      signer: runtimeSigner,
      verifier,
      get authority() {
        if (!authority) throw new Error("Anchor authority role is not enabled");
        return authority;
      },
      get deliveryLifecycle() {
        return deliveryLifecycle;
      },
      get authorityLog() {
        if (!authorityLog)
          throw new Error("Anchor authority role is not enabled");
        return authorityLog;
      },
      skillCatalogEvents,
      get executorLog() {
        if (!executorLog) throw new Error("Local executor role is not enabled");
        return executorLog;
      },
      artifacts,
      rubricArtifacts,
      storageMaintenance: options.storageMaintenance,
      get surfaceAssets() {
        if (!surfaceAssets)
          throw new Error("Anchor authority role is not enabled");
        return surfaceAssets;
      },
      get checkpointRetention() {
        if (!surfaceAssets)
          throw new Error("Anchor authority role is not enabled");
        return surfaceAssets.checkpointRetention;
      },
      get participant() {
        if (!participant)
          throw new Error("Anchor authority role is not enabled");
        return participant;
      },
      get controlAdmission() {
        if (!controlAdmission)
          throw new Error("Anchor authority role is not enabled");
        return controlAdmission;
      },
      get localControlAdmission() {
        if (!localControlAdmission)
          throw new Error("Local executor role is not enabled");
        return localControlAdmission;
      },
      executorCapabilities,
      ...(options.records ? { storageRecords: options.records } : {}),
      get resourceGovernor() {
        if (!resourceGovernor)
          throw new Error("Anchor authority role is not enabled");
        return resourceGovernor;
      },
      get executorResourceGovernor() {
        if (!executorResourceGovernor) {
          throw new Error("Local executor role is not enabled");
        }
        return executorResourceGovernor;
      },
      environment: workspaceBindings,
      workspaceBindingAdmin: workspaceBindings,
      workspaceBindingMigration: workspaceBindings,
      workspaceBindingRecovery: workspaceBindings,
      workspaceProbe,
      environmentProbeOwner,
      globalState: routedGlobalState,
      get rubricGlobalState() {
        return rubricGlobalState;
      },
      get globalMutationParticipants() {
        return worksceneGlobalState && skillGlobalState
          ? [worksceneGlobalState, skillGlobalState]
          : [];
      },
      installSchedulerGlobalState: (state) => {
        if (schedulerGlobalState) {
          throw new Error("Scheduler global state owner is already installed");
        }
        schedulerGlobalState = state;
        return () => {
          if (schedulerGlobalState === state) schedulerGlobalState = undefined;
        };
      },
      rebindInstalledAuthority,
      // 启动只安装待删场景的后台续做：删除事实已使场景从目录与会话准入中消失，物理清理不在就绪
      // 等待链上排空。
      recoverWorksceneState: async () => {
        worksceneGlobalState?.startPendingDeletionRecovery();
      },
      replayWorksceneMutation: (requestId) =>
        worksceneGlobalState?.replayMutation(requestId) ?? Promise.resolve(null),
      installWorksceneCleanup: (cleanup) => {
        if (worksceneCleanup) {
          throw new Error("Workscene cleanup owner is already installed");
        }
        worksceneCleanup = cleanup;
      },
      workspaceCatalog: () =>
        executorCapabilities
          .activeSnapshots()
          .flatMap((snapshot) => {
            const deviceId = snapshot.descriptor.signature.keyId;
            const deviceName =
              trustedIdentities.get(deviceId)?.displayName ?? deviceId;
            return snapshot.descriptor.workspaces.map((workspace) => ({
              executorId: snapshot.descriptor.executorId,
              deviceId,
              deviceName,
              bindingRef: workspace.bindingRef,
              displayName: workspace.displayName,
              workspaceBindingRevision: workspace.workspaceBindingRevision,
            }));
          })
          .sort(
            (left, right) =>
              left.deviceName.localeCompare(right.deviceName) ||
              left.displayName.localeCompare(right.displayName) ||
              left.bindingRef.localeCompare(right.bindingRef),
          ),
      permissionSnapshotFor: (digest) =>
        permissionSnapshots.snapshot(digest),
      latestPermissionSnapshot: () => permissionSnapshots.latest(),
      executionAssetCatalog: executionAssets,
      currentExecutionAssetBundle: async () => {
        await ensurePublishedExecutionAssets();
        return executionAssets.bundle();
      },
      currentExecutionAssetSyncV2: async () => {
        await ensurePublishedExecutionAssets();
        return executionAssets.syncSourceV2();
      },
      executionAssetsV2SyncHandler: createExecutionAssetV2SyncHandler({
        zhixingHome: options.zhixingHome,
        artifacts,
        executionAssets,
        verifier,
        refreshCapability: currentExecutorSnapshot,
        runRevisionChange: plannedAnchorReadiness.runRevisionChange,
      }),
      plannedAnchorReadiness: plannedAnchorReadiness.port,
      commitExtensionDecision: plannedAnchorReadiness.runRevisionChange,
      installExecutionAssetBundle,
      currentExecutorSnapshot,
      currentExecutionDigest: () => deviceDigestFor(readinessSource()),
      installPermissionSnapshot,
      acceptExecutorSnapshot,
      ...(anchorEnabled ? { synchronizeExecutorBaseline } : {}),
      reconcileTrustedDevices: (identities, deviceIds) => {
        for (const candidate of identities) {
          if (
            deviceIdFromPublicKey(candidate.publicKey) !== candidate.deviceId
          ) {
            throw new TypeError(
              "Trusted device identity does not match its public key",
            );
          }
          const existing = trustedIdentities.get(candidate.deviceId);
          if (existing && canonicalize(existing) !== canonicalize(candidate)) {
            throw new TypeError(
              "Trusted device identity changed for an existing device id",
            );
          }
          trustedIdentities.set(candidate.deviceId, candidate);
          sources.identities.remember(candidate, deviceIds.includes(candidate.deviceId));
        }
        for (const key of trustedIdentities.keys()) {
          if (key !== identity.deviceId && !deviceIds.includes(key)) {
            trustedIdentities.delete(key);
            sources.identities.demote(key);
          }
        }
        authorizedDeviceIds.clear();
        authorizedDeviceIds.add(identity.deviceId);
        for (const deviceId of deviceIds) authorizedDeviceIds.add(deviceId);
      },
      prepareConversationAssignment,
      prepareLocalConversationAssignment,
      prepareJobAssignment,
      refreshLocalExecutorSnapshot,
      validateConversationRuntimeBinding,
      preflightLocalConversationEnvironment,
      takeLocalConversationEnvironmentPreflight,
      releaseLocalConversationEnvironmentPreflight,
      validateLocalConversationManifest,
      startupCleanup,
      stopStorageMaintenance,
    };
  } catch (error) {
    phases.end(error);
    // 失败即执行同一幂等 handle;handle 缓存执行结果,外层回滚事务再跑它只会
    // 复用同一次。原始失败优先上抛,清理自身的失败经外层回滚事务可观测。
    await startupCleanup.run().catch(() => undefined);
    throw error;
  }
}

function plannedAnchorCapabilities(input: unknown): {
  readonly executableVersion: string;
  readonly capabilities: {
    readonly providers: readonly string[];
    readonly mcpServers: readonly string[];
    readonly channels: readonly string[];
  };
} {
  const snapshot = isPlainRecord(input) ? input : {};
  const config = isPlainRecord(snapshot.config) ? snapshot.config : {};
  const llm = isPlainRecord(config.llm) ? config.llm : {};
  const providers = ["main", "light", "power"]
    .flatMap((role) => {
      const value = isPlainRecord(llm[role]) ? llm[role] : undefined;
      if (typeof value?.connectionId === "string") return [value.connectionId];
      return typeof value?.provider === "string" ? [value.provider] : [];
    });
  const mcp = isPlainRecord(config.mcp) ? config.mcp : {};
  const servers = isPlainRecord(mcp.servers) ? Object.keys(mcp.servers) : [];
  const messaging = isPlainRecord(config.messaging) ? Object.keys(config.messaging) : [];
  return {
    executableVersion:
      typeof snapshot.executableVersion === "string"
        ? snapshot.executableVersion
        : "unknown",
    capabilities: {
      providers: canonicalIdentifiers(providers),
      mcpServers: canonicalIdentifiers(servers),
      channels: canonicalIdentifiers(messaging),
    },
  };
}

function canonicalIdentifiers(values: readonly string[]): readonly string[] {
  return [...new Set(values)].sort((left, right) =>
    compareCanonicalStrings(left, right));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

interface NormalizedExecutorReadiness {
  readonly tools: readonly string[];
  readonly mcpServers: readonly string[];
  readonly credentialBindings: readonly Omit<
    CredentialBindingDescriptor,
    "revision"
  >[];
  readonly credentialGeneration: string | null;
  readonly modelConnections?: readonly import("@zhixing-ai/core").ModelConnectionReadinessDescriptor[];
  readonly readyRoles?: readonly import("@zhixing-ai/core").ModelRoleId[];
}

function createGlobalStateRouter(
  workscene: () => GlobalStatePort,
  skills: () => GlobalStatePort,
  scheduler: () => GlobalStatePort | undefined,
  rubrics: () => GlobalStatePort,
  onSkillMutated?: () => Promise<void>,
  onSkillMutatedError?: (error: unknown) => void,
): GlobalStatePort {
  const routeMutation = (
    mutation: Parameters<GlobalStatePort["mutate"]>[0],
  ): GlobalStatePort => {
    if (mutation.kind.startsWith("rubric-")) return rubrics();
    if (mutation.kind.startsWith("skill-")) return skills();
    if (!mutation.kind.startsWith("schedule-")) return workscene();
    const owner = scheduler();
    if (!owner) {
      throw new Error("Scheduler authority is not ready");
    }
    return owner;
  };
  return {
    read: (query, context) => {
      if (query.kind === "asset-index" && query.asset === "rubrics") {
        return rubrics().read(query, context);
      }
      if (
        query.kind === "skill-catalog" ||
        query.kind === "skill-get" ||
        query.kind === "skill-catalog-v2" ||
        query.kind === "skill-get-v2" ||
        (query.kind === "asset-index" && query.asset === "skills")
      ) {
        return skills().read(query, context);
      }
      if (query.kind !== "schedule-list") {
        return workscene().read(query, context);
      }
      const owner = scheduler();
      if (!owner) {
        throw new Error("Scheduler authority is not ready");
      }
      return owner.read(query, context);
    },
    mutate: (async (
      mutation:
        | import("@zhixing-ai/core/contracts").GlobalControlMutation
        | import("@zhixing-ai/core/contracts").GlobalStagedMutation,
      context: import("@zhixing-ai/core/contracts").AuthorityCallContext,
    ) => {
      const result = await routeMutation(mutation).mutate(
        mutation,
        context,
      );
      if (mutation.kind.startsWith("skill-") && onSkillMutated) {
        await onSkillMutated().catch((error) => {
          onSkillMutatedError?.(error);
        });
      }
      return result;
    }) as GlobalStatePort["mutate"],
  };
}

function normalizeExecutorReadiness(
  input: ExecutorReadiness,
  deviceId: string,
): NormalizedExecutorReadiness {
  const tools = normalizeIdentifiers(input.tools, "Executor tools");
  const mcpServers = normalizeIdentifiers(
    input.mcpServers,
    "Executor MCP servers",
  );
  const deviceScopedBindingIds = new Set(
    input.deviceScopedCredentialBindingIds,
  );
  const logicalBindingIds = new Set<string>();
  const scopedBindingIdMap = new Map<string, string>();
  const credentialBindings = input.credentialBindings
    .map((binding) => {
      requireIdentifier(binding.bindingId, "Executor credential binding id");
      requireIdentifier(binding.service, "Executor credential service");
      if (logicalBindingIds.has(binding.bindingId)) {
        throw new TypeError("Executor credential binding ids must be unique");
      }
      logicalBindingIds.add(binding.bindingId);
      const deviceScoped = deviceScopedBindingIds.delete(binding.bindingId);
      if (deviceScoped && binding.verification !== "user-alias") {
        throw new TypeError(
          "Only user-alias credential bindings can be device-scoped",
        );
      }
      const publishedBindingId = deviceScoped
        ? deviceScopedUserAliasBindingId(deviceId, binding.bindingId)
        : binding.bindingId;
      if (deviceScoped) {
        scopedBindingIdMap.set(binding.bindingId, publishedBindingId);
      }
      return {
        bindingId: publishedBindingId,
        service: binding.service,
        verification: binding.verification,
        ...(binding.resource === undefined
          ? {}
          : { resource: binding.resource }),
        ...(binding.principalFingerprint === undefined
          ? {}
          : { principalFingerprint: binding.principalFingerprint }),
        ...(binding.tenant === undefined ? {} : { tenant: binding.tenant }),
        ...(binding.scopes === undefined
          ? {}
          : { scopes: [...binding.scopes] }),
      } satisfies Omit<CredentialBindingDescriptor, "revision">;
    })
    .sort((left, right) =>
      compareCanonicalStrings(left.bindingId, right.bindingId),
    );
  if (deviceScopedBindingIds.size > 0) {
    throw new TypeError(
      "Device-scoped executor credential binding is not published",
    );
  }
  if (
    input.credentialGeneration !== null &&
    (typeof input.credentialGeneration !== "string" ||
      input.credentialGeneration.length === 0)
  ) {
    throw new TypeError("Executor credential generation is invalid");
  }
  return {
    tools,
    mcpServers,
    credentialBindings,
    credentialGeneration: input.credentialGeneration,
    ...(input.modelConnections?.length
      ? {
          modelConnections: input.modelConnections.map((entry) => ({
            ...entry,
            ...(entry.credentialBindingId && scopedBindingIdMap.has(entry.credentialBindingId)
              ? { credentialBindingId: scopedBindingIdMap.get(entry.credentialBindingId)! }
              : {}),
          })),
        }
      : {}),
    ...(input.readyRoles?.length
      ? { readyRoles: [...input.readyRoles].sort(compareCanonicalStrings) }
      : {}),
  };
}

function normalizeRuntimeExecutionProfile(
  input: RuntimeExecutionProfile,
): RuntimeExecutionProfile {
  return {
    tools: normalizeIdentifiers(input.tools, "Runtime tools"),
    mcpServers: normalizeIdentifiers(input.mcpServers, "Runtime MCP servers"),
    providerIds: normalizeIdentifiers(input.providerIds, "Runtime providers"),
  };
}

function assertRuntimeAvailable(
  profile: RuntimeExecutionProfile,
  readiness: NormalizedExecutorReadiness,
): void {
  const tools = new Set(readiness.tools);
  const mcpServers = new Set(readiness.mcpServers);
  if (profile.tools.some((tool) => !tools.has(tool))) {
    throw new Error("Assembled runtime requires an unavailable tool");
  }
  if (profile.mcpServers.some((server) => !mcpServers.has(server))) {
    throw new Error("Assembled runtime requires an unavailable MCP server");
  }
}

function resolveEffectiveTargetModelSelection(
  target: ExecutorCapabilitySnapshot,
  selection: CrossDeviceModelSelectionIntent | undefined,
  allowLegacyV1FollowRole?: boolean,
): CrossDeviceModelSelectionIntent | undefined {
  if (!selection) return undefined;
  const supportsV2 =
    BigInt(target.descriptor.protocolVersion) >= BigInt(MODEL_EXECUTION_PROTOCOL_VERSION) &&
    target.descriptor.modelConnections !== undefined;
  if (supportsV2) return selection;
  if (
    allowLegacyV1FollowRole === true &&
    selection.mode === "follow-role" &&
    selection.params === undefined &&
    selection.maxOutputPreference === undefined
  ) {
    return undefined;
  }
  return selection;
}

function validateTargetModelSelection(
  target: ExecutorCapabilitySnapshot,
  selection: CrossDeviceModelSelectionIntent | undefined,
): string | undefined {
  if (!selection) return undefined;
  if (BigInt(target.descriptor.protocolVersion) < BigInt(MODEL_EXECUTION_PROTOCOL_VERSION)) {
    return "Target executor protocol version is incompatible with structured modelSelection (requires v2)";
  }
  const connections = target.descriptor.modelConnections;
  if (!connections) {
    return "Target executor does not advertise model connection readiness";
  }
  if (selection.mode === "follow-role") {
    const readyRoles = target.descriptor.readyRoles;
    if (readyRoles && !readyRoles.includes(selection.role)) {
      return `Target executor does not have ready model binding for role "${selection.role}"`;
    }
    const hasBoundRoles = connections.some((entry) => entry.boundRoles !== undefined);
    const matchedConnections = hasBoundRoles
      ? connections.filter(
          (entry) => entry.ready && entry.boundRoles?.includes(selection.role),
        )
      : connections.filter((entry) => entry.ready);
    if (matchedConnections.length === 0) {
      return `Target executor has no ready model connection for role "${selection.role}"`;
    }
    for (const matched of matchedConnections) {
      if (matched.authMode !== "none") {
        const hasBinding =
          (matched.credentialBindingId !== undefined &&
            target.descriptor.credentialBindings.some(
              (binding) => binding.bindingId === matched.credentialBindingId,
            )) ||
          target.descriptor.credentialBindings.some(
            (binding) => binding.service === `provider-${matched.connectionId}`,
          );
        if (!hasBinding) {
          return `Target executor connection "${matched.connectionId}" for role "${selection.role}" lacks its required credential binding`;
        }
      }
    }
    return undefined;
  }
  const matched = connections.find(
    (entry) => entry.connectionId === selection.connectionId,
  );
  if (!matched || !matched.ready) {
    return `Target executor does not have ready model connection "${selection.connectionId}"`;
  }
  if (selection.adapter !== undefined && matched.adapter !== selection.adapter) {
    return `Target executor connection "${selection.connectionId}" uses adapter "${matched.adapter}", not "${selection.adapter}"`;
  }
  if (matched.authMode !== "none") {
    if (
      !matched.credentialBindingId ||
      !target.descriptor.credentialBindings.some(
        (binding) => binding.bindingId === matched.credentialBindingId,
      )
    ) {
      return `Target executor connection "${selection.connectionId}" lacks its required credential binding`;
    }
  }
  return undefined;
}

function requiredBindingsForRuntime(
  profile: RuntimeExecutionProfile,
  available: readonly CredentialBindingDescriptor[],
  modelConnections?: readonly import("@zhixing-ai/core").ModelConnectionReadinessDescriptor[],
  modelSelection?: CrossDeviceModelSelectionIntent,
): Array<{
  readonly service: string;
  readonly bindingId: string;
  readonly revision: number;
}> {
  const byService = new Map<string, CredentialBindingDescriptor>();
  const byBindingId = new Map<string, CredentialBindingDescriptor>();
  for (const binding of available) {
    if (byService.has(binding.service)) {
      throw new TypeError(
        `Executor publishes multiple bindings for service ${binding.service}`,
      );
    }
    byService.set(binding.service, binding);
    byBindingId.set(binding.bindingId, binding);
  }
  const connectionsById = new Map(
    (modelConnections ?? []).map((entry) => [entry.connectionId, entry]),
  );
  const required: CredentialBindingDescriptor[] = [];
  const seenBindingIds = new Set<string>();
  if (modelSelection !== undefined && modelConnections !== undefined) {
    // R2-C：存在结构化 modelSelection 时，模型凭据绑定严格按目标执行端自身连接与角色声明派生，
    // 不再用源设备的 profile.providerIds 要求目标具备源端同名连接。
    const selectedConnections: import("@zhixing-ai/core").ModelConnectionReadinessDescriptor[] = [];
    if (modelSelection.mode === "connection") {
      const matched = connectionsById.get(modelSelection.connectionId);
      if (!matched || !matched.ready) {
        throw new Error(`Resolved model connection is not ready: ${modelSelection.connectionId}`);
      }
      selectedConnections.push(matched);
    } else {
      const hasBoundRoles = modelConnections.some((entry) => entry.boundRoles !== undefined);
      const roleMatched = hasBoundRoles
        ? modelConnections.filter(
            (entry) => entry.ready && entry.boundRoles?.includes(modelSelection.role),
          )
        : modelConnections.filter((entry) => entry.ready);
      if (roleMatched.length === 0) {
        throw new Error(
          `Target executor has no ready model connection for role: ${modelSelection.role}`,
        );
      }
      selectedConnections.push(...roleMatched);
    }
    for (const conn of selectedConnections) {
      if (conn.authMode === "none") {
        // 免密连接（本地 Ollama/vLLM/自建无鉴权端点）无需也禁止造假 credentialBindings
        continue;
      }
      const bound =
        (conn.credentialBindingId ? byBindingId.get(conn.credentialBindingId) : undefined) ??
        byService.get(`provider-${conn.connectionId}`);
      if (bound === undefined) {
        throw new Error(
          `Resolved provider credential is not ready: ${conn.connectionId}`,
        );
      }
      if (!seenBindingIds.has(bound.bindingId)) {
        seenBindingIds.add(bound.bindingId);
        required.push(bound);
      }
    }
  } else {
    for (const providerId of profile.providerIds) {
      const conn = connectionsById.get(providerId);
      if (conn) {
        if (!conn.ready) {
          throw new Error(`Resolved model connection is not ready: ${providerId}`);
        }
        if (conn.authMode === "none") {
          continue;
        }
        const bound =
          (conn.credentialBindingId ? byBindingId.get(conn.credentialBindingId) : undefined) ??
          byService.get(`provider-${providerId}`);
        if (bound === undefined) {
          throw new Error(
            `Resolved provider credential is not ready: ${providerId}`,
          );
        }
        if (!seenBindingIds.has(bound.bindingId)) {
          seenBindingIds.add(bound.bindingId);
          required.push(bound);
        }
        continue;
      }
      const binding = byService.get(`provider-${providerId}`);
      if (binding === undefined) {
        throw new Error(
          `Resolved provider credential is not ready: ${providerId}`,
        );
      }
      if (!seenBindingIds.has(binding.bindingId)) {
        seenBindingIds.add(binding.bindingId);
        required.push(binding);
      }
    }
  }
  for (const serverId of profile.mcpServers) {
    const binding = byService.get(`mcp-${serverId}`);
    if (binding !== undefined && !seenBindingIds.has(binding.bindingId)) {
      seenBindingIds.add(binding.bindingId);
      required.push(binding);
    }
  }
  return required
    .map(({ service, bindingId, revision }) => ({
      service,
      bindingId,
      revision,
    }))
    .sort((left, right) =>
      compareCanonicalStrings(
        `${left.service}\u0000${left.bindingId}`,
        `${right.service}\u0000${right.bindingId}`,
      ),
    );
}

function normalizeIdentifiers(
  values: readonly string[],
  label: string,
): string[] {
  const normalized = new Set<string>();
  for (const value of values) {
    requireIdentifier(value, label);
    normalized.add(value);
  }
  return [...normalized].sort(compareCanonicalStrings);
}

function requireIdentifier(value: string, label: string): void {
  if (!value || value.length > 480 || /[\0\r\n]/u.test(value)) {
    throw new TypeError(`${label} contains an invalid identifier`);
  }
}

function canonicalTime(value: string, label: string): string {
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== value) {
    throw new TypeError(`${label} must be a canonical ISO timestamp`);
  }
  return value;
}

function deviceScopedUserAliasBindingId(
  deviceId: string,
  logicalBindingId: string,
): string {
  const bindingId = `user-alias:${deviceId}:${logicalBindingId}`;
  if (bindingId.length > 480) {
    throw new TypeError("Device-scoped credential binding id is too long");
  }
  return bindingId;
}

export async function setupDelivery(
  options: SetupDeliveryOptions,
): Promise<DeliveryStack> {
  const { channels, logger } = options;
  const { createDeliveryResolutionCorrectnessPort } =
    await import("@zhixing-ai/owner-kernel/delivery");

  // Delivery owns the effect contract; this concrete binding only combines
  // Channel readiness/send evidence with the shared per-target Outbox.
  const channelDelivery = createChannelDeliveryEffect(channels, {
      onEvent: options.onOutboxEvent,
      logger: {
        debug: logger.debug,
        info: (msg) => logger.info(msg),
        warn: (msg) => logger.warn(msg),
        error: (msg) => logger.error(msg),
      },
    });
  const { outboxRegistry } = channelDelivery;
  const statusListeners = new Set<
    (notice: DeliveryStatusNotice) => void | Promise<void>
  >();
  let authorityDelivery: AuthorityDeliveryPipeline | undefined;
  let activated = false;
  const startupRollback = options.startupRollback ?? new StartupRollback();
  const startupCleanup = startupRollback.register(
    "deliveryStack.stop",
    async () => {
      statusListeners.clear();
      await authorityDelivery?.stop();
      await outboxRegistry.dispose();
    },
  );

  try {
    const { artifacts, authorityLog } = options.authorityRuntime;

    const transports = new DeliveryTransportRegistry();
    transports.register(channelDelivery.transport);
    const eventBus = createEventBus<AuthorityDeliveryEventMap>();
    const publishNotice = async (notice: DeliveryStatusNotice) => {
      await Promise.allSettled(
        [...statusListeners].map(async (listener) => listener(notice)),
      );
    };
    eventBus.on("delivery:notice", ({ notice }) => publishNotice(notice));
    const resolutionApplication = new DeliveryUncertainResolutionApplicationService(
      createDeliveryResolutionCorrectnessPort({
        admission: options.authorityRuntime.controlAdmission,
        authority: options.authorityRuntime.authority,
        onResolved: (notice) => eventBus.emit("delivery:notice", { notice }),
      }),
    );
    const deliveryLifecycle = () => {
      const binding = options.authorityRuntime.deliveryLifecycle;
      if (!binding) {
        throw new Error("Delivery lifecycle application is unavailable without the Anchor role");
      }
      return binding;
    };

    // 权威 Pipeline 只消费已提交事实；conversation 生产入口在 owner commit。
    const buildAuthorityDelivery = async () => {
      const pipeline = new AuthorityDeliveryPipeline({
        application: deliveryLifecycle().application,
        projection: deliveryLifecycle().projection,
        artifacts,
        transport: transports,
        eventBus,
        config: {
          ...DEFAULT_AUTHORITY_DELIVERY_CONFIG,
        },
        logger: {
          debug: () => {},
          info: (msg: string) => logger.info(`[delivery] ${msg}`),
          warn: (msg: string) => logger.warn(`[delivery] ${msg}`),
          error: (msg: string) => logger.error(`[delivery] ${msg}`),
        },
      });
      try {
        await pipeline.prepare();
      } catch (error) {
        await pipeline.stop().catch(() => undefined);
        throw error;
      }
      if (activated) pipeline.activate();
      return pipeline;
    };
    authorityDelivery = await buildAuthorityDelivery();

    return {
      get authorityDelivery() {
        return authorityDelivery!;
      },
      activate: () => {
        authorityDelivery!.activate();
        activated = true;
      },
      stats: () => authorityDelivery!.stats(),
      lifecycle: Object.freeze({
        capture: () => deliveryLifecycle().application.captureAcceptedWork(),
        install: (input) => deliveryLifecycle().application.installAdmission(input),
        restore: (input) => deliveryLifecycle().application.restoreAdmission(input),
        seal: (operationId) => deliveryLifecycle().application.sealAdmission(operationId),
        release: (operationId) => deliveryLifecycle().application.releaseAdmission(operationId),
        read: (operationId) => deliveryLifecycle().application.acceptedWorkItems(operationId),
        close: () => deliveryLifecycle().application.closeAdmission(authorityDelivery!),
        settle: (input) => deliveryLifecycle().application.settleAcceptedWork({
          ...input,
          effects: authorityDelivery!,
        }),
        resume: () => deliveryLifecycle().application.resume(authorityDelivery!),
      } satisfies DeliveryAcceptedWorkLifecyclePort),
      flush: async () => {
        await authorityDelivery!.flush();
      },
      quiesceForAuthorityTransfer: () =>
        authorityDelivery!.quiesceForAuthorityTransfer(),
      resumeAfterAuthorityTransfer: () =>
        authorityDelivery!.resumeAfterAuthorityTransfer(),
      recoverInstalledAuthority: async () => {
        const previous = authorityDelivery!;
        const replacement = await buildAuthorityDelivery();
        authorityDelivery = replacement;
        await previous.stop();
      },
      get authority() {
        return options.authorityRuntime.authority;
      },
      authorityLog,
      artifacts,
      get participant() {
        return options.authorityRuntime.participant;
      },
      get controlAdmission() {
        return options.authorityRuntime.controlAdmission;
      },
      outboxRegistry,
      subjectHistory: (cursors) => options.authorityRuntime.authority.subjectHistory(cursors),
      statusPage: (after) => options.authorityRuntime.authority.statusPage(after, DELIVERY_STATUS_PAGE_SIZE),
      uncertainNotices: (after) => options.authorityRuntime.authority.uncertainNotices(after, DELIVERY_STATUS_PAGE_SIZE),
      onStatus: (listener) => {
        statusListeners.add(listener);
        return () => statusListeners.delete(listener);
      },
      resolutionApplication,
      startupCleanup,
      stop: () => startupCleanup.run(),
    };
  } catch (error) {
    await startupCleanup.run().catch(() => undefined);
    throw error;
  }
}
