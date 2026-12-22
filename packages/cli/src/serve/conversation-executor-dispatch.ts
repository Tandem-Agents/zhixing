import { randomUUID } from "node:crypto";
import type { AgentYield, RunResult } from "@zhixing-ai/core/types";
import { parseConversationId } from "@zhixing-ai/core/conversation";
import { observeLogPhase, type LogRecordPort } from "@zhixing-ai/core/logging";
import { isWorksceneSupportConversation } from "@zhixing-ai/core/workscene/application";
import type { IConfirmationBroker } from "@zhixing-ai/core/confirmation";
import type {
  AssignmentEngineBinding,
  AssignmentMutationPort,
  AuthorityCallContext,
  DispatchEnvelope,
  DispatchResult,
  ExecutionManifest,
  SealedBundle,
  RunDispatchArguments,
  RunExecutorPort,
  SupersedeProof,
  TrustRuleSnapshot,
} from "@zhixing-ai/core/contracts";
import {
  canonicalize,
  dispatchEnvelopeDigest,
  MAX_CONTROL_LEASE_TTL_MS,
  StreamDigestChain,
  type ExecutorCapabilitySnapshot,
  type StreamFrameProducer,
} from "@zhixing-ai/core/protocol";
import {
  ConversationRunJournal,
  InProcessConversationDispatcher,
  type InProcessDispatchContextFactory,
  type InProcessBundleSubmission,
} from "@zhixing-ai/owner-kernel/conversation-assignment";
import { type RuntimeFactory, type SessionRuntime } from "@zhixing-ai/owner-kernel/types";
import {
  ConversationAssignmentLedger,
  InProcessAssignmentSubmission,
} from "@zhixing-ai/executor";
import type { ConversationOwnerRuntimeStack } from "./conversation-owner-runtime.js";
import type { ExecutionAssetV2SyncSource } from "./execution-asset-cache.js";
import type { ExecutionAssetBundleProvider } from "./execution-snapshot-mesh.js";
import type { ConversationRuntimeBinding } from "../setup-delivery.js";
import {
  ASSIGNMENT_RECORD_V2_WRITES_ENABLED,
  createConversationExecutorLedger,
} from "./conversation-executor-ledger.js";
import {
  createAssignmentMutationPort,
} from "./assignment-global-state-ports.js";
import type {
  DurableConversationInteractionObserver,
  DurableInteractionBinding,
} from "./durable-conversation-interactions.js";
import { isRetryableMeshFailure } from "./remote-obligation-failure.js";
import { closeAssignmentOutput, conversationStreamRef } from "./assignment-worker-obligations.js";
import { ConversationKernelExecution } from "./conversation-kernel-execution.js";

const CONTROL_RENEWAL_INTERVAL_MS = Math.floor(MAX_CONTROL_LEASE_TTL_MS / 3);

export type ConversationExecutorRequirement =
  | { readonly placement: "current-device" }
  | { readonly placement: "authorized-device" };

export interface ConversationExecutorTopologyTarget {
  readonly executorId: string;
  readonly deviceId: string;
  readonly executor: RunExecutorPort;
  synchronizePermission(
    snapshot: TrustRuleSnapshot,
    executionAssets?: ExecutionAssetBundleProvider,
    executionAssetsV2?: ExecutionAssetV2SyncSource,
  ): Promise<ExecutorCapabilitySnapshot>;
}

export interface ConversationExecutorTopologyDirectory {
  candidates(): Promise<readonly ConversationExecutorTopologyTarget[]>;
  forExecutor(executorId: string): ConversationExecutorTopologyTarget | undefined;
}

export const NO_REMOTE_CONVERSATION_EXECUTORS: ConversationExecutorTopologyDirectory =
  Object.freeze({
    candidates: async () => Object.freeze([]),
    forExecutor: () => undefined,
  });

export interface ConversationAssignmentArtifactAuthorityReader {
  read(assignmentId: string): {
    readonly capability: import("@zhixing-ai/core/contracts").AuthorityCapability<"conversation">;
    readonly activation: import("@zhixing-ai/core/contracts").AssignmentActivationProof<"conversation">;
  };
}

export interface ConversationAssignmentArtifactAuthorityIndex
  extends ConversationAssignmentArtifactAuthorityReader {
  find(assignmentId: string): ReturnType<ConversationAssignmentArtifactAuthorityReader["read"]> | undefined;
  install(
    assignmentId: string,
    capability: import("@zhixing-ai/core/contracts").AuthorityCapability<"conversation">,
    activation: import("@zhixing-ai/core/contracts").AssignmentActivationProof<"conversation">,
  ): void;
  remove(assignmentId: string): void;
}

export function createConversationAssignmentArtifactAuthorityIndex():
  ConversationAssignmentArtifactAuthorityIndex {
  const assignments = new Map<string, {
    readonly capability: import("@zhixing-ai/core/contracts").AuthorityCapability<"conversation">;
    readonly activation: import("@zhixing-ai/core/contracts").AssignmentActivationProof<"conversation">;
  }>();
  const index: ConversationAssignmentArtifactAuthorityIndex = {
    install(assignmentId, capability, activation) {
      assignments.set(assignmentId, Object.freeze({ capability, activation }));
    },
    remove(assignmentId) {
      assignments.delete(assignmentId);
    },
    find(assignmentId) {
      return assignments.get(assignmentId);
    },
    read(assignmentId) {
      const authority = assignments.get(assignmentId);
      if (!authority) throw new Error(`Unknown conversation assignment ${assignmentId}`);
      return authority;
    },
  };
  return Object.freeze(index);
}

export interface ConversationExecutorApplicationPlanInput {
  readonly conversationId: string;
  readonly requirement: ConversationExecutorRequirement;
  readonly executionProfile: Parameters<
    ConversationOwnerRuntimeStack["prepareConversationAssignment"]
  >[0]["executionProfile"];
  readonly permissionRules: Parameters<
    ConversationOwnerRuntimeStack["prepareConversationAssignment"]
  >[0]["permissionRules"];
  readonly recentExecutorId?: string;
  readonly environment?: Parameters<
    ConversationOwnerRuntimeStack["prepareConversationAssignment"]
  >[0]["environment"];
  readonly modelSelection?: Parameters<
    ConversationOwnerRuntimeStack["prepareConversationAssignment"]
  >[0]["modelSelection"];
  readonly allowLegacyV1FollowRole?: boolean;
  readonly requiresV2InputSources?: boolean;
}

type PreparedAssignment = Awaited<
  ReturnType<ConversationOwnerRuntimeStack["prepareConversationAssignment"]>
>;

type ConversationEnvelope = Extract<DispatchEnvelope, { execution: "conversation" }>;

export type RecoveredConversationExecution =
  | "missing" | "active" | "unavailable"
  | {
      readonly binding: AssignmentEngineBinding;
      readonly terminal: boolean;
      prepare(): Promise<{ readonly effect: ConversationExecutorExecutionEffect; dispose(): Promise<void> }>;
    };

export interface ConversationExecutorExecutionEffect {
  readonly runtime: SessionRuntime;
  runKernel: SessionRuntime["run"];
  readonly executionSignal: AbortSignal;
  /** 本执行帧对该分配的执行作用域：startAndReport 之前打开，帧的最终出口关闭。 */
  openExecutionScope(): { close(): void };
  startAndReport(context: AuthorityCallContext, envelope: ConversationEnvelope): Promise<AssignmentEngineBinding | undefined>;
  readonly readApproval: import("@zhixing-ai/core/contracts").AssignmentEngineRun["readApproval"];
  createStream(input: {
    readonly assignmentId: string;
    readonly ref: import("@zhixing-ai/core/contracts").ExecutionRef;
  }): Promise<ConversationExecutorAssignmentRunStream>;
  startHeartbeat(): { stop(): Promise<void> };
  createInteractionScope(input: {
    readonly conversationId: string;
    readonly interactions: DurableConversationInteractionObserver;
    readonly context: AuthorityCallContext;
    readonly surfacePrincipal: string;
    readonly broker?: IConfirmationBroker;
    readonly stream: import("@zhixing-ai/core/protocol").StreamFrameAppender;
    readonly streamMeta: {
      readonly turnOrigin?: NonNullable<
        import("@zhixing-ai/core/contracts").IngressContext["turnOrigin"]
      >;
    };
    readonly isProgramOrigin?: boolean;
  }): ConversationExecutorInteractionScope;
  assignmentMutations(input: {
    readonly execution: "conversation";
    readonly anchorEpoch: number;
    readonly allowGlobal: boolean;
    readonly capability?: import("@zhixing-ai/core/contracts").AuthorityCapability;
  }): AssignmentMutationPort;
  authorizeToolExecution(
    lease: Extract<
      DispatchEnvelope,
      { readonly execution: "conversation" }
    >["permissionLease"],
    retain?: (check: () => void) => void,
  ): Promise<readonly import("@zhixing-ai/core/security").PermissionRule[]>;
  hasOpenSideEffects(): Promise<boolean>;
  failExecution(input: {
    readonly reason: string;
    readonly usageFinal: {
      readonly reportDigest: string;
      readonly upToUsageSeq: number;
    };
  }): Promise<
    | {
        readonly reason: string;
        readonly usageFinal: {
          readonly reportDigest: string;
          readonly upToUsageSeq: number;
        };
      }
    | undefined
  >;
  sealConversationBundle(input: {
    readonly runRecord:
      | import("@zhixing-ai/core/contracts").TranscriptRunRecord
      | { readonly ref: import("@zhixing-ai/core/contracts").ArtifactRef };
    readonly windowCompact?: import("@zhixing-ai/core/contracts").WindowCompactInstruction;
    readonly contentAssets: readonly import("@zhixing-ai/core/contracts").ContentAssetRef[];
    readonly streamFinal: { readonly finalSeq: number; readonly streamDigest: string };
    readonly usage: {
      readonly inputTokens: number;
      readonly outputTokens: number;
      readonly toolCalls: number;
    };
    readonly usageFinal: {
      readonly reportDigest: string;
      readonly upToUsageSeq: number;
    };
  }): Promise<SealedBundle>;
  prepareForRunEnd(context: AuthorityCallContext): Promise<void>;
  submitSealedBundle(context: AuthorityCallContext, stream: ConversationExecutorAssignmentRunStream): ReturnType<
    InProcessBundleSubmission["submitSealedBundle"]
  >;
}

export interface ConversationExecutorInteractionScope {
  run<T>(operation: () => Promise<T>): Promise<T>;
  drain(): Promise<void>;
}

export interface ConversationExecutorAssignmentRunStream extends StreamFrameProducer {
  markTerminal?(): Promise<unknown>;
}

export interface ConversationExecutorDispatchPlan {
  readonly assignment: PreparedAssignment;
  readonly executorId: string;
  prepare(input: {
    readonly assignmentId: string;
    readonly manifest: ExecutionManifest<"conversation">;
    readonly adaptRuntime?: (runtime: SessionRuntime) => SessionRuntime;
  }): Promise<void>;
  bindRuntime(binding: ConversationRuntimeBinding): void;
  markPromoted(): void;
  dispatch(input: {
    readonly journal: ConversationRunJournal;
    readonly envelope: Extract<DispatchEnvelope, { execution: "conversation" }>;
    readonly activation: import("@zhixing-ai/core/contracts").AssignmentActivationProof<"conversation">;
    readonly contexts: InProcessDispatchContextFactory;
    readonly submissionContext: AuthorityCallContext;
  }): Promise<void>;
  run(input: {
    readonly execute: (
      effect: ConversationExecutorExecutionEffect,
    ) => AsyncGenerator<AgentYield, RunResult>;
    readonly onCommitted: (
      committed: NonNullable<Awaited<ReturnType<ConversationRunJournal["committedRun"]>>>,
    ) => RunResult;
    readonly onRemoteSettled: () => void;
    /** 本尝试的前台义务：远端执行开始后让出，看到提交后重入直到回放完成（本地执行的阶段由运行体回调） */
    readonly foreground?: Pick<import("@zhixing-ai/core/resources").ForegroundObligation, "pause" | "resume">;
  }): AsyncGenerator<AgentYield, RunResult>;
  dispose(): Promise<void>;
}

export interface ConversationExecutorDispatchApplication {
  recoverStarted(input: {
    readonly envelope: ConversationEnvelope;
    readonly journal: ConversationRunJournal;
    readonly contexts: InProcessDispatchContextFactory;
  }): Promise<RecoveredConversationExecution>;
  reconcileLocalReceipts(): Promise<number>;
  /** 取消已耐久后立即中止本机执行；远端执行仍只经执行器取消链。 */
  stopLocalExecution(assignmentId: string): void;
  plan(input: ConversationExecutorApplicationPlanInput): Promise<ConversationExecutorDispatchPlan>;
  recoveryDispatcher(input: {
    readonly journal: ConversationRunJournal;
    readonly contexts: InProcessDispatchContextFactory;
    readonly executorIdForAssignment: (assignmentId: string) => string;
    readonly submissionContext: (assignmentId: string) => AuthorityCallContext;
  }): {
    readonly dispatcher: InProcessConversationDispatcher;
    readonly executor: RunExecutorPort;
    readonly cancellationContinuationPending: (assignmentId: string) => boolean;
  };
}

export interface ConversationAssignmentStagingPort {
  stageSession(
    assignmentId: string,
    input: {
      readonly mutation: import("@zhixing-ai/core/contracts").SessionStagedMutation;
      readonly requestId: string;
    },
  ): Promise<import("@zhixing-ai/core/contracts").AssignmentStagedReceipt>;
}

export interface ConversationExecutorHostBoundaryOptions {
  readonly authority: ConversationOwnerRuntimeStack;
  readonly directory: ConversationExecutorTopologyDirectory;
  readonly clock: () => string;
  readonly maxPendingInteractions?: number;
  /** 本机执行准备各步记为日志阶段的端口（只观测）。 */
  readonly phaseRecords?: LogRecordPort;
  readonly local?: {
    readonly ledger?: ConversationAssignmentLedger;
    readonly ConversationAssignmentLedger: typeof ConversationAssignmentLedger;
    readonly InProcessAssignmentSubmission: typeof InProcessAssignmentSubmission;
    readonly runtimeFactory: RuntimeFactory;
    readonly dataPlaneTickets?: ConstructorParameters<
      typeof ConversationAssignmentLedger
    >[0]["dataPlaneTickets"];
    readonly createStream?: (input: {
      readonly assignmentId: string;
      readonly ref: import("@zhixing-ai/core/contracts").ExecutionRef;
    }) => Promise<ConversationExecutorAssignmentRunStream>;
  };
}

interface LocalConversationExecutorMechanism {
  readonly engineAuthority: RuntimeFactory["engineAuthority"];
  lookupRun(envelope: ConversationEnvelope): Promise<AssignmentEngineBinding | "active" | undefined>;
  reconcileReceipts(): Promise<number>;
  readonly executor: RunExecutorPort;
  cancellationContinuationPending(assignmentId: string): boolean;
  stopExecution(assignmentId: string): void;
  prepare(input: {
    readonly conversationId: string;
    readonly assignmentId: string;
    readonly manifest: ExecutionManifest<"conversation">;
    readonly binding: ConversationRuntimeBinding;
    readonly adaptRuntime?: (runtime: SessionRuntime) => SessionRuntime;
  }): Promise<PreparedLocalConversationExecution>;
  createSubmission(journal: ConversationRunJournal): LocalConversationSubmission;
}

interface PreparedLocalConversationExecution {
  readonly runtime: SessionRuntime;
  bindRuntime(binding: ConversationRuntimeBinding): void;
  effect(input: {
    readonly journal: ConversationRunJournal;
    readonly assignmentId: string;
    readonly contexts: InProcessDispatchContextFactory;
    readonly submission: LocalConversationSubmission;
  }): ConversationExecutorExecutionEffect;
  dispose(reason: "assignment-dispose" | "assembly-rollback"): Promise<void>;
}

interface LocalConversationSubmission {
  startAndReport(
    assignmentId: string,
    context: AuthorityCallContext,
    engine?: AssignmentEngineBinding,
  ): Promise<void>;
  createInteractionScope(input: {
    readonly assignmentId: string;
    readonly conversationId: string;
    readonly interactions: DurableConversationInteractionObserver;
    readonly context: AuthorityCallContext;
    readonly surfacePrincipal: string;
    readonly broker?: IConfirmationBroker;
    readonly stream: import("@zhixing-ai/core/protocol").StreamFrameAppender;
    readonly streamMeta: {
      readonly turnOrigin?: NonNullable<
        import("@zhixing-ai/core/contracts").IngressContext["turnOrigin"]
      >;
    };
    readonly isProgramOrigin?: boolean;
  }): ConversationExecutorInteractionScope;
  prepareForRunEnd(
    assignmentId: string,
    context: AuthorityCallContext,
  ): Promise<void>;
  readonly cancellation: {
    submitCancellation(
      assignmentId: string,
      context: AuthorityCallContext,
    ): Promise<boolean>;
  };
  readonly bundle: {
    submitSealedBundle(
      assignmentId: string,
      context: AuthorityCallContext,
      stream?: ConversationExecutorAssignmentRunStream,
    ): ReturnType<InProcessBundleSubmission["submitSealedBundle"]>;
  };
}

type ResolvedConversationExecutorTarget =
  | {
      readonly kind: "local";
      readonly executorId: string;
      readonly mechanism: LocalConversationExecutorMechanism;
    }
  | {
      readonly kind: "remote";
      readonly executorId: string;
      readonly target: ConversationExecutorTopologyTarget;
    };

/** Host-owned mechanism selector. It contains no Conversation product policy or Authority decision. */
export class ConversationExecutorTopologyAdapter {
  readonly #local: LocalConversationExecutorMechanism | undefined;
  readonly #directory: ConversationExecutorTopologyDirectory;

  constructor(
    directory: ConversationExecutorTopologyDirectory,
    local?: LocalConversationExecutorMechanism,
  ) {
    if (!directory) {
      throw new Error("Conversation executor topology directory is required");
    }
    this.#directory = directory;
    this.#local = local;
  }

  async candidates(
    requirement: ConversationExecutorRequirement,
  ): Promise<readonly ConversationExecutorTopologyTarget[]> {
    return requirement.placement === "authorized-device"
      ? await this.#directory.candidates()
      : [];
  }

  reconcileLocalReceipts(): Promise<number> {
    return this.#local?.reconcileReceipts() ?? Promise.resolve(0);
  }

  stopLocalExecution(assignmentId: string): void {
    this.#local?.stopExecution(assignmentId);
  }

  hasLocal(): boolean {
    return this.#local !== undefined;
  }

  resolve(
    executorId: string,
    localExecutorId: string,
  ): ResolvedConversationExecutorTarget {
    if (executorId === localExecutorId) {
      if (!this.#local) throw new Error("Local executor role is not enabled on this device");
      return { kind: "local", executorId, mechanism: this.#local };
    }
    const target = this.#directory.forExecutor(executorId);
    if (!target) throw new Error(`Remote conversation executor is unavailable: ${executorId}`);
    return { kind: "remote", executorId, target };
  }
}

export interface ConversationExecutorHostBoundary {
  readonly application: ConversationExecutorDispatchApplication;
  readonly staging?: ConversationAssignmentStagingPort;
  readonly localLedger?: ConversationAssignmentLedger;
}

/** Host composition publishes separate role-specific outputs; demand consumers cannot query dispatch for concrete mechanisms. */
export function createConversationExecutorHostBoundary(
  options: ConversationExecutorHostBoundaryOptions,
): ConversationExecutorHostBoundary {
  const local = options.local
    ? createLocalConversationExecutorMechanism(options, options.local)
    : undefined;
  const topology = new ConversationExecutorTopologyAdapter(
    options.directory,
    local?.mechanism,
  );
  return {
    application: new DefaultConversationExecutorDispatchApplication({
      authority: options.authority,
      topology,
      ...(options.phaseRecords ? { phaseRecords: options.phaseRecords } : {}),
    }),
    ...(local
      ? {
          localLedger: local.ledger,
          staging: {
            stageSession: (assignmentId, input) => local.ledger.stageMutation(
              assignmentId,
              { domain: "session", ...input },
            ),
          },
        }
      : {}),
  };
}

class DefaultConversationExecutorDispatchApplication
  implements ConversationExecutorDispatchApplication {
  readonly #authority: ConversationOwnerRuntimeStack;
  readonly #topology: ConversationExecutorTopologyAdapter;
  readonly #phaseRecords: LogRecordPort | undefined;

  constructor(options: {
    readonly authority: ConversationOwnerRuntimeStack;
    readonly topology: ConversationExecutorTopologyAdapter;
    readonly phaseRecords?: LogRecordPort;
  }) {
    this.#authority = options.authority;
    this.#topology = options.topology;
    this.#phaseRecords = options.phaseRecords;
  }

  reconcileLocalReceipts(): Promise<number> {
    return this.#topology.reconcileLocalReceipts();
  }

  stopLocalExecution(assignmentId: string): void {
    this.#topology.stopLocalExecution(assignmentId);
  }

  async recoverStarted({
    envelope, journal, contexts,
  }: Parameters<ConversationExecutorDispatchApplication["recoverStarted"]>[0]): Promise<RecoveredConversationExecution> {
    const { executorId, assignmentId, manifest, work } = envelope;
    if (executorId !== this.#authority.executorId || !this.#topology.hasLocal()) return "unavailable";
    const target = this.#topology.resolve(executorId, executorId);
    if (target.kind !== "local") return "unavailable";
    const local = target.mechanism;
    const address = await local.lookupRun(envelope);
    if (address === "active") return address;
    if (!address || address.v !== 1 || address.inputDigest !== dispatchEnvelopeDigest(envelope)) return "missing";
    const binding = {
      executionProfile: { tools: manifest.tools, mcpServers: manifest.mcpServers, providerIds: address.providerIds },
      deviceDigest: address.deviceDigest,
    };
    const failure = await this.#authority.validateConversationRuntimeBinding({ assignmentId, manifest, binding });
    if (failure) return failure.retryable ? "unavailable" : "missing";
    const state = await local.engineAuthority?.inspect(address);
    if (!state) return "unavailable";
    if (state === "missing" || state === "active") return state;
    return {
      binding: address, terminal: state !== "recoverable",
      async prepare() {
        const execution = await local.prepare({ conversationId: work.conversationId, assignmentId, manifest, binding });
        const dispose = () => execution.dispose("assignment-dispose");
        try {
          execution.bindRuntime(binding);
          return {
            effect: execution.effect({ assignmentId, journal, contexts, submission: local.createSubmission(journal) }),
            dispose,
          };
        } catch (error) {
          await dispose();
          throw error;
        }
      },
    };
  }

  async plan(
    input: ConversationExecutorApplicationPlanInput,
  ): Promise<ConversationExecutorDispatchPlan> {
    const candidates = isWorksceneSupportConversation(input.conversationId)
      ? []
      : await observeLogPhase(this.#phaseRecords, "executor.candidates", () => this.#topology.candidates(input.requirement));
    if (candidates.length === 0 && !this.#topology.hasLocal()) {
      throw new Error("No authorized conversation executor is currently available");
    }
    const effectiveRecentExecutorId =
      input.recentExecutorId ??
      (this.#topology.hasLocal() &&
      !input.environment?.workspace &&
      parseConversationId(input.conversationId).scope.kind !== "workscene"
        ? this.#authority.executorId
        : undefined);
    const assignment = await this.#authority.prepareConversationAssignment({
      conversationId: input.conversationId,
      executionProfile: input.executionProfile,
      permissionRules: input.permissionRules,
      ...(effectiveRecentExecutorId ? { recentExecutorId: effectiveRecentExecutorId } : {}),
      ...(input.environment ? { environment: input.environment } : {}),
      ...(input.modelSelection ? { modelSelection: input.modelSelection } : {}),
      ...(input.allowLegacyV1FollowRole !== undefined
        ? { allowLegacyV1FollowRole: input.allowLegacyV1FollowRole }
        : {}),
      ...(input.requiresV2InputSources !== undefined
        ? { requiresV2InputSources: input.requiresV2InputSources }
        : {}),
      targets: candidates.map((target) => ({
        executorId: target.executorId,
        deviceId: target.deviceId,
        synchronizePermission: (snapshot, executionAssets, executionAssetsV2) =>
          target.synchronizePermission(snapshot, executionAssets, executionAssetsV2),
      })),
    });
    const candidate = assignment.executorId === this.#authority.executorId
      ? undefined
      : candidates.find((item) => item.executorId === assignment.executorId);
    if (!candidate && assignment.executorId !== this.#authority.executorId) {
      throw new Error("Selected remote executor disappeared from the candidate set");
    }
    return new PlannedConversationExecutorDispatch({
      conversationId: input.conversationId,
      assignment,
      target: this.#topology.resolve(
        assignment.executorId,
        this.#authority.executorId,
      ),
    });
  }

  recoveryDispatcher(input: {
    readonly journal: ConversationRunJournal;
    readonly contexts: InProcessDispatchContextFactory;
    readonly executorIdForAssignment: (assignmentId: string) => string;
    readonly submissionContext: (assignmentId: string) => AuthorityCallContext;
  }): {
    readonly dispatcher: InProcessConversationDispatcher;
    readonly executor: RunExecutorPort;
    readonly cancellationContinuationPending: (assignmentId: string) => boolean;
  } {
    const resolve = (executorId: string) =>
      this.#topology.resolve(executorId, this.#authority.executorId);
    const executor = new RoutedRunExecutorPort(
      (executorId) => executorPort(resolve(executorId)),
      (assignmentId) =>
        executorPort(resolve(input.executorIdForAssignment(assignmentId))),
    );
    const local = this.#topology.hasLocal()
      ? resolve(this.#authority.executorId)
      : undefined;
    const submission = local?.kind === "local"
      ? local.mechanism.createSubmission(input.journal)
      : undefined;
    const cancellationContinuationPending = (assignmentId: string) =>
      local?.kind === "local" &&
      input.executorIdForAssignment(assignmentId) === this.#authority.executorId &&
      local.mechanism.cancellationContinuationPending(assignmentId);
    const dispatcher = new InProcessConversationDispatcher({
      enabled: true,
      journal: input.journal,
      executor,
      contexts: input.contexts,
      cancellationContinuationPending,
      cancellationSubmission: {
        submitCancellation: async (assignmentId) => {
          if (input.executorIdForAssignment(assignmentId) === this.#authority.executorId) {
            if (!submission) return false;
            return submission.cancellation.submitCancellation(
              assignmentId,
              input.submissionContext(assignmentId),
            );
          }
          const snapshot = await executor.queryLedger(
            assignmentId,
            input.contexts.create(assignmentId, "executor.queryLedger", {
              requestId: `ledger:${assignmentId}:cancel-proof`,
              body: { range: null },
            }),
          );
          if (!("phase" in snapshot) || !snapshot.cancelProof) return false;
          await input.journal.submitCancelProof(
            assignmentId,
            snapshot.cancelProof,
            input.submissionContext(assignmentId),
          );
          return true;
        },
      },
      bundleSubmission: {
        submitSealedBundle: (assignmentId) => {
          if (input.executorIdForAssignment(assignmentId) !== this.#authority.executorId) {
            return Promise.resolve(remoteBundleSubmissionDeferred());
          }
          if (!submission) throw new Error("Local assignment submission is unavailable");
          return submission.bundle.submitSealedBundle(
            assignmentId,
            input.submissionContext(assignmentId),
          );
        },
      },
    });
    return { dispatcher, executor, cancellationContinuationPending };
  }

}

class PlannedConversationExecutorDispatch implements ConversationExecutorDispatchPlan {
  readonly assignment: PreparedAssignment;
  readonly executorId: string;
  readonly #conversationId: string;
  readonly #target: ResolvedConversationExecutorTarget;
  #assignmentId: string | undefined;
  #localExecution: PreparedLocalConversationExecution | undefined;
  #promoted = false;
  #journal: ConversationRunJournal | undefined;
  #dispatcher: InProcessConversationDispatcher | undefined;
  #submission: LocalConversationSubmission | undefined;
  #contexts: InProcessDispatchContextFactory | undefined;
  #runId: string | undefined;

  constructor(input: {
    readonly conversationId: string;
    readonly assignment: PreparedAssignment;
    readonly target: ResolvedConversationExecutorTarget;
  }) {
    this.#conversationId = input.conversationId;
    this.assignment = input.assignment;
    this.executorId = input.assignment.executorId;
    this.#target = input.target;
  }

  async prepare(input: {
    readonly assignmentId: string;
    readonly manifest: ExecutionManifest<"conversation">;
    readonly adaptRuntime?: (runtime: SessionRuntime) => SessionRuntime;
  }): Promise<void> {
    this.#assignmentId = input.assignmentId;
    if (this.#target.kind === "remote") {
      if (input.adaptRuntime) {
        throw new Error("A local invocation runtime adapter cannot execute remotely");
      }
      return;
    }
    this.#localExecution = await this.#target.mechanism.prepare({
      conversationId: this.#conversationId,
      assignmentId: input.assignmentId,
      manifest: input.manifest,
      binding: this.assignment.binding,
      ...(input.adaptRuntime ? { adaptRuntime: input.adaptRuntime } : {}),
    });
  }

  bindRuntime(binding: ConversationRuntimeBinding): void {
    this.#localExecution?.bindRuntime(binding);
  }

  markPromoted(): void {
    this.#promoted = true;
  }

  async dispatch(input: {
    readonly journal: ConversationRunJournal;
    readonly envelope: Extract<DispatchEnvelope, { execution: "conversation" }>;
    readonly activation: import("@zhixing-ai/core/contracts").AssignmentActivationProof<"conversation">;
    readonly contexts: InProcessDispatchContextFactory;
    readonly submissionContext: AuthorityCallContext;
  }): Promise<void> {
    this.#journal = input.journal;
    this.#contexts = input.contexts;
    this.#runId = input.envelope.work.runId;
    this.#submission = this.#target.kind === "local"
      ? this.#target.mechanism.createSubmission(input.journal)
      : undefined;
    const executor = executorPort(this.#target);
    this.#dispatcher = new InProcessConversationDispatcher({
      enabled: true,
      journal: input.journal,
      executor,
      contexts: input.contexts,
      cancellationSubmission: {
        submitCancellation: this.#submission
          ? (id) => this.#submission!.cancellation.submitCancellation(
              id,
              input.submissionContext,
            )
          : async (id) => {
              const snapshot = await executor.queryLedger(
                id,
                input.contexts.create(id, "executor.queryLedger", {
                  requestId: `ledger:${id}:cancel-proof`,
                  body: { range: null },
                }),
              );
              if (!("phase" in snapshot) || !snapshot.cancelProof) return false;
              await input.journal.submitCancelProof(
                id,
                snapshot.cancelProof,
                input.submissionContext,
              );
              return true;
            },
      },
      bundleSubmission: {
        submitSealedBundle: this.#submission
          ? (id) => this.#submission!.bundle.submitSealedBundle(
              id,
              input.submissionContext,
            )
          : async () => remoteBundleSubmissionDeferred(),
      },
    });
    let results: readonly DispatchResult[] | undefined;
    try {
      results = [await this.#dispatcher.dispatchAssignment({ assignmentId: input.envelope.assignmentId, envelope: input.envelope, activation: input.activation })];
    } catch (error) {
      if (this.#target.kind !== "remote" || !isRetryableMeshFailure(error)) throw error;
    }
    if (results && (results.length !== 1 || !results[0]!.accepted)) {
      const rejection = results[0];
      const topology = this.#target.kind === "remote" ? "Remote" : "Local";
      throw Object.assign(new Error(
        rejection && !rejection.accepted
          ? `${topology} executor rejected a freshly issued assignment: ${rejection.error.message}`
          : `${topology} executor did not return exactly one dispatch result`,
      ), { name: "ExecutorDispatchRejectedError", code: rejection && !rejection.accepted ? rejection.error.code : "invalid" });
    }
  }

  async *run(input: {
    readonly execute: (
      effect: ConversationExecutorExecutionEffect,
    ) => AsyncGenerator<AgentYield, RunResult>;
    readonly onCommitted: (
      committed: NonNullable<Awaited<ReturnType<ConversationRunJournal["committedRun"]>>>,
    ) => RunResult;
    readonly onRemoteSettled: () => void;
    readonly foreground?: Pick<import("@zhixing-ai/core/resources").ForegroundObligation, "pause" | "resume">;
  }): AsyncGenerator<AgentYield, RunResult> {
    const assignmentId = this.#assignmentId!;
    const journal = this.#journal!;
    const dispatcher = this.#dispatcher!;
    const contexts = this.#contexts!;
    const executor = executorPort(this.#target);
    if (this.#target.kind === "local") {
      if (!this.#localExecution) throw new Error("Local execution was not prepared");
      return yield* input.execute(this.#localExecution.effect({
        journal,
        assignmentId,
        contexts,
        submission: this.#submission!,
      }));
    }
    const heartbeat = startControlHeartbeat(assignmentId, executor, contexts);
    try {
      while (true) {
        const committed = await journal.committedRun(
          this.#runId!,
        );
        if (committed) {
          // 提交已到：宿主侧回放与投影发布是收束段，重新登记前台直到运行终局
          input.foreground?.resume();
          input.onRemoteSettled();
          return input.onCommitted(committed);
        }
        const state = await journal.runState(
          this.#runId!,
        );
        if (state === "failed" || state === "cancelled" || state === "uncertain") {
          input.onRemoteSettled();
          if (state === "cancelled") throw new DOMException("Conversation assignment cancelled", "AbortError");
          throw new Error(`Remote conversation run terminated in state ${state}`);
        }
        // 远端已开始运行：模型与工具在执行设备上，宿主这边只是等待，让出前台
        if (state === "running") input.foreground?.pause();
        try {
          if (state==="cancel-requested") await dispatcher.recoverCancellations();
          await dispatcher.recoverStarted();
          await dispatcher.recoverAssignments();
        } catch (error) {
          if (!isRetryableMeshFailure(error)) throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    } finally {
      await heartbeat.stop();
    }
  }

  async dispose(): Promise<void> {
    const reason = this.#promoted ? "assignment-dispose" : "assembly-rollback";
    await this.#localExecution?.dispose(reason);
  }
}

function createLocalConversationExecutorMechanism(
  options: ConversationExecutorHostBoundaryOptions,
  local: NonNullable<ConversationExecutorHostBoundaryOptions["local"]>,
): {
  readonly ledger: ConversationAssignmentLedger;
  readonly mechanism: LocalConversationExecutorMechanism;
} {
  const bindings = new Map<string, ConversationRuntimeBinding>();
  const executions = new Map<string, ConversationKernelExecution>();
  const pendingCancellations = new Set<string>();
  const executorAuthority = options.authority.executorLog && options.authority.assignmentResources
    ? options.authority as ConversationOwnerRuntimeStack & {
        readonly executorLog: NonNullable<ConversationOwnerRuntimeStack["executorLog"]>;
        readonly assignmentResources: NonNullable<
          ConversationOwnerRuntimeStack["assignmentResources"]
        >;
      }
    : undefined;
  if (!local.ledger && !executorAuthority) {
    throw new Error("Local executor ledger requires executor authority log and resources");
  }
  const ledger = local.ledger ?? createConversationExecutorLedger({
    engineAuthority:local.runtimeFactory.engineAuthority,
    createStream: local.createStream,
    Constructor: local.ConversationAssignmentLedger,
    authority: executorAuthority!,
    assignmentRecordV2Writes: ASSIGNMENT_RECORD_V2_WRITES_ENABLED,
    usageFinal: (assignmentId) =>
      options.authority.finalizeUsage(
        assignmentId,
        (report) => usageReporterContext(report.reporterId, report.digest, options.clock()),
      ),
    runtimeBindingGuard: ({ assignmentId, manifest }) => {
      const binding = bindings.get(assignmentId);
      return binding === undefined
        ? options.authority.validateLocalConversationManifest(manifest)
        : options.authority.validateConversationRuntimeBinding({
            assignmentId,
            manifest,
            binding,
          });
    },
    clock: options.clock,
    ...(local.dataPlaneTickets === undefined
      ? {}
      : { dataPlaneTickets: local.dataPlaneTickets }),
    ...(options.maxPendingInteractions === undefined
      ? {}
      : { maxPendingInteractions: options.maxPendingInteractions }),
  });
  const createStream = local.createStream ?? ((input: {
    readonly assignmentId: string;
    readonly ref: import("@zhixing-ai/core/contracts").ExecutionRef;
  }) => Promise.resolve(new StreamDigestChain(input.assignmentId)));

  return {
    ledger,
    mechanism: {
      get engineAuthority() { return local.runtimeFactory.engineAuthority; },
      lookupRun: async envelope => {
        if (executions.has(envelope.assignmentId)) return "active";
        const prior = await ledger.executionForHandoff(envelope);
        return prior?.kind === "started" ? prior.binding : undefined;
      },
      reconcileReceipts: () => ledger.reconcileSupersededReceipts(),
      cancellationContinuationPending: (assignmentId) => pendingCancellations.has(assignmentId),
      // Owner 已耐久决定取消后的本机止损：只中止本进程执行，停止证明仍由 cancel 取得。
      stopExecution: (assignmentId) => { executions.get(assignmentId)?.stop(); },
      executor: {
        dispatch: (...args) => (ledger as RunExecutorPort).dispatch(...args),
        queryLedger: (...args) => ledger.queryLedger(...args),
        supersede: (...args) => ledger.supersede(...args),
        readToolOutput: (...args) => ledger.readToolOutput(...args),
    verifyWriterStop:(...args)=>ledger.verifyWriterStop(...args),
        async cancel(assignmentId, fence, context) {
          await ledger.beginOwnerCancellation(assignmentId, fence, context);
          // Never hold the owner terminal operation while waiting for that same
          // operation from the executing turn. Recovery retries after quiescence.
          if (executions.get(assignmentId)?.stop() === false) {
            pendingCancellations.add(assignmentId);
            return;
          }
          // Keep the continuation across the recovery pass even if the kernel
          // finishes between cancel and the subsequent ledger scan. A later
          // cancellation attempt must produce (or fail to produce) real proof.
          try {
            await ledger.finishOwnerCancellation(assignmentId, fence, context);
          } finally {
            pendingCancellations.delete(assignmentId);
          }
        },
      },
      createSubmission(journal) {
        const implementation = new local.InProcessAssignmentSubmission({
          ledger,
          owner: journal,
        });
        return {
          startAndReport: async (assignmentId, context, engine) => {
            await implementation.startAndReport(assignmentId, context, engine);
          },
          createInteractionScope(input) {
            const binding: DurableInteractionBinding = {
              assignmentId: input.assignmentId,
              conversationId: input.conversationId,
              ledger,
              submission: implementation,
              context: input.context,
              surfacePrincipal: input.surfacePrincipal,
              ...(input.broker ? { broker: input.broker } : {}),
              stream: input.stream,
              streamMeta: input.streamMeta,
              ...(input.isProgramOrigin ? { isProgramOrigin: true } : {}),
            };
            return {
              run: (operation) => input.interactions.withBinding(binding, operation),
              drain: () => input.interactions.drainAssignment(binding),
            };
          },
          prepareForRunEnd: async (assignmentId, context) => {
            await implementation.prepareForRunEnd(assignmentId, context);
          },
          cancellation: {
            submitCancellation: async (assignmentId, context) => {
              const submitted = await implementation.submitCancellation(assignmentId, context);
              if (submitted) pendingCancellations.delete(assignmentId);
              return submitted;
            },
          },
          bundle: {
            async submitSealedBundle(assignmentId, context, stream) {
              if (stream) await stream.markTerminal?.();
              else if (local.createStream) await closeAssignmentOutput(async () => {
                const envelope = await ledger.conversationAssignmentForRecovery(assignmentId);
                if (!envelope) throw new TypeError("Missing sealed conversation identity");
                return local.createStream!({ assignmentId, ref: conversationStreamRef(envelope) });
              });
              return implementation.submitSealedBundle(assignmentId, context);
            },
          },
        };
      },
      async prepare(input) {
        const preflight = await observeLogPhase(options.phaseRecords, "executor.environment-preflight", () =>
          options.authority.preflightLocalConversationEnvironment(
            input.manifest,
            input.assignmentId,
          ));
        if (preflight.error) throw new Error(preflight.error.message);
        let baseRuntime: SessionRuntime | undefined;
        let runtime: SessionRuntime | undefined;
        let actual: ReturnType<NonNullable<SessionRuntime["executionProfile"]>>;
        try {
          baseRuntime = await observeLogPhase(options.phaseRecords, "executor.runtime-create", () => local.runtimeFactory.create(
            input.conversationId,
            {
              workspaceRoot: preflight.workspaceRoot,
              executionProfile: input.binding.executionProfile,
              workspaceBinding: input.manifest.environment.workspace ?? null,
              ...(input.manifest.modelSelection
                ? { modelSelection: input.manifest.modelSelection }
                : {}),
            },
          ));
          runtime = input.adaptRuntime?.(baseRuntime) ?? baseRuntime;
          const projected = runtime.executionProfile?.();
          if (!projected) {
            throw new Error("Local assignment runtime lacks an execution profile");
          }
          actual = projected;
          if (canonicalize(actual) !== canonicalize(input.binding.executionProfile)) {
            throw new Error("Local assignment runtime does not match the frozen execution profile");
          }
        } catch (error) {
          await runtime?.dispose("assembly-rollback");
          if (baseRuntime && baseRuntime !== runtime) {
            await baseRuntime.dispose("assembly-rollback");
          }
          options.authority.releaseLocalConversationEnvironmentPreflight(
            input.manifest,
            input.assignmentId,
          );
          throw error;
        }
        const execution = new ConversationKernelExecution(runtime!);
        executions.set(input.assignmentId, execution);
        return {
          runtime: runtime!,
          bindRuntime(binding) {
            bindings.set(input.assignmentId, {
              ...binding,
              executionProfile: actual,
            });
          },
          effect(effectInput) {
            const submission = effectInput.submission;
            return {
              runtime: runtime!,
              runKernel: (...args) => execution.run(...args),
              executionSignal: execution.signal,
              openExecutionScope: () => ledger.openExecutionScope(input.assignmentId),
              startAndReport: async (context, envelope) => {
                const engine = runtime!.engineAuthority;
                const address = engine && {
                  v: 1 as const, runId: randomUUID(), inputDigest: dispatchEnvelopeDigest(envelope),
                  authorityId: engine.id, deviceDigest: input.binding.deviceDigest,
                  providerIds: input.binding.executionProfile.providerIds,
                };
                await submission.startAndReport(input.assignmentId, context, address);
                return address;
              },
              readApproval: requestId => ledger.approvalDecision(input.assignmentId, requestId),
              createStream,
              startHeartbeat: () =>
                startControlHeartbeat(
                  effectInput.assignmentId,
                  ledger,
                  effectInput.contexts,
                ),
              createInteractionScope(scopeInput) {
                return submission.createInteractionScope({
                  assignmentId: effectInput.assignmentId,
                  conversationId: scopeInput.conversationId,
                  interactions: scopeInput.interactions,
                  context: scopeInput.context,
                  surfacePrincipal: scopeInput.surfacePrincipal,
                  ...(scopeInput.broker ? { broker: scopeInput.broker } : {}),
                  stream: scopeInput.stream,
                  streamMeta: scopeInput.streamMeta,
                  ...(scopeInput.isProgramOrigin ? { isProgramOrigin: true } : {}),
                });
              },
              assignmentMutations(mutationInput) {
                return createAssignmentMutationPort({
                  ledger,
                  assignmentId: effectInput.assignmentId,
                  execution: mutationInput.execution,
                  anchorEpoch: mutationInput.anchorEpoch,
                  allowGlobal: mutationInput.allowGlobal,
                  ...(mutationInput.capability
                    ? { capability: mutationInput.capability }
                    : {}),
                });
              },
              authorizeToolExecution: (lease, retain) =>
                ledger.authorizeToolExecution(effectInput.assignmentId, lease, retain),
              hasOpenSideEffects: () =>
                ledger.hasOpenSideEffects(effectInput.assignmentId),
              failExecution: (failure) =>
                ledger.failExecution(effectInput.assignmentId, failure),
              sealConversationBundle: (bundle) =>
                ledger.sealConversationBundle(effectInput.assignmentId, bundle),
              prepareForRunEnd: async (context) => {
                await submission.prepareForRunEnd(effectInput.assignmentId, context);
              },
              submitSealedBundle: (context, stream) =>
                submission.bundle.submitSealedBundle(effectInput.assignmentId, context, stream),
            };
          },
          async dispose(reason) {
            bindings.delete(input.assignmentId);
            await runtime!.dispose(reason);
            if (baseRuntime !== runtime) await baseRuntime!.dispose(reason);
            executions.delete(input.assignmentId);
            options.authority.releaseLocalConversationEnvironmentPreflight(
              input.manifest,
              input.assignmentId,
            );
          },
        };
      },
    },
  };
}

function executorPort(target: ResolvedConversationExecutorTarget): RunExecutorPort {
  return target.kind === "local" ? target.mechanism.executor : target.target.executor;
}

class RoutedRunExecutorPort implements RunExecutorPort {
  constructor(
    private readonly forExecutor: (executorId: string) => RunExecutorPort,
    private readonly forAssignment: (assignmentId: string) => RunExecutorPort,
  ) {}

  dispatch(...args: RunDispatchArguments): Promise<DispatchResult> {
    return this.forExecutor(args[0].executorId).dispatch(...args);
  }

  cancel(
    assignmentId: string,
    fence: { fenceSeq: number; requestId: string },
    context: AuthorityCallContext,
  ): Promise<void> {
    return this.forAssignment(assignmentId).cancel(assignmentId, fence, context);
  }

  async readToolOutput(...args: Parameters<NonNullable<RunExecutorPort["readToolOutput"]>>) {
    const target = this.forAssignment(args[0]);
    if (!target.readToolOutput) throw Error("目标设备不支持读取原件");
    return target.readToolOutput(...args);
  }
  async verifyWriterStop(...args:Parameters<NonNullable<RunExecutorPort["verifyWriterStop"]>>) {
    const target=this.forAssignment(args[0]);
    if (!target.verifyWriterStop) throw Error("目标设备不支持证停");
    return target.verifyWriterStop(...args);
  }

  supersede(
    assignmentId: string,
    fence: { fenceSeq: number; requestId: string },
    context: AuthorityCallContext,
  ): Promise<SupersedeProof> {
    return this.forAssignment(assignmentId).supersede(assignmentId, fence, context);
  }

  queryLedger(
    assignmentId: string,
    context: AuthorityCallContext,
    range?: { fromSeq: number; limit: number },
  ) {
    return this.forAssignment(assignmentId).queryLedger(assignmentId, context, range);
  }
}

function startControlHeartbeat(
  assignmentId: string,
  executor: RunExecutorPort,
  contexts: InProcessDispatchContextFactory,
): { stop(): Promise<void> } {
  let inFlight: Promise<void> | undefined;
  let stopped = false;
  const timer = setInterval(() => {
    if (stopped || inFlight) return;
    // Context construction and topology lookup can also fail synchronously.
    // Keep the entire renewal inside the same bounded failure boundary.
    inFlight = Promise.resolve().then(() => executor.queryLedger(
      assignmentId,
      contexts.create(assignmentId, "executor.queryLedger", {
        requestId: `ledger:${assignmentId}:snapshot`,
        body: { range: null },
      }),
    )).then(() => undefined).catch(() => undefined).finally(() => {
      inFlight = undefined;
    });
  }, CONTROL_RENEWAL_INTERVAL_MS);
  timer.unref?.();
  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      await inFlight;
    },
  };
}

function remoteBundleSubmissionDeferred(): {
  readonly committed: false;
  readonly error: import("@zhixing-ai/core/contracts").AuthorityError;
} {
  return {
    committed: false,
    error: {
      code: "unavailable-offline",
      message: "Remote executor owns durable bundle redelivery",
      retryable: true,
    },
  };
}

function usageReporterContext(
  reporterId: string,
  digest: string,
  at: string,
): AuthorityCallContext {
  return {
    principal: { kind: "usage-reporter", executorId: reporterId },
    requestId: `usage-report:${digest}`,
    deadlineAt: new Date(Date.parse(at) + 60_000).toISOString(),
  };
}
