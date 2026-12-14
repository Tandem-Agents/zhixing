import { governManualCompact } from "./governed-control-llm.js";
import { captureTurnContext } from "./owner-turn-context.js";
import { createHash, randomBytes } from "node:crypto";
import { Buffer } from "node:buffer";
import { buildStartupBootstrapPair } from "@zhixing-ai/core/context";
import { isLocalConversationId, localConversationId, type Conversation } from "@zhixing-ai/core/conversation";
import { parseRubricDocument, rubricDocumentId, stringifyRubricDraft } from "@zhixing-ai/core/rubrics";
import { projectRubricContractDraft, type RubricContractDraftSnapshot, type RubricDraftPersistenceChoice } from "@zhixing-ai/core/advancement";
import { type RunRecordRef } from "@zhixing-ai/core/transcript";
import { type UserTurnInput } from "@zhixing-ai/core";
import type {
  DeferredGlobalIntent,
  EvidenceHandlerPort,
  ExplicitEnvironmentSelection,
  FinalFrame,
  ConversationStatusNotice,
  ScheduleWriteMutation,
  SessionStatePort,
  TranscriptRunRecord,
} from "@zhixing-ai/core/contracts";
import { canonicalize, protocolDigest } from "@zhixing-ai/core/protocol";
import type { ArtifactStore } from "@zhixing-ai/core/authority";
import type { SessionProcessProjection } from '@zhixing-ai/rpc/session-wire';
import { SessionProcessProjectionOwner } from './session-process-projection.js';
import {
  AdvancementAcceptedTurnApplicationService,
  AdvancementReviewResultProjectionApplicationService,
} from "@zhixing-ai/core/advancement/application";
import {
  projectConversationClear,
  projectConversationDelete,
  runCommittedConversationLifecycleProjection,
  type ConversationClearCommitPort,
  type ConversationDeleteCommitPort,
  type ConversationAgentTurnAdmissionPort,
  type ConversationAgentTurnExecutionPort,
  type ConversationLifecycleFact,
  type ConversationRunControlPort,
  type ConversationTaskListMutationDecision,
  type ConversationTaskListPort,
} from "@zhixing-ai/core/conversation/application";
import { ConversationManager } from "@zhixing-ai/owner-kernel/conversation-manager";
import {
  ConversationTransferSource,
  listOpenConversationTransfers,
  resolveCurrentConversationAuthority,
  type CurrentConversationAuthority,
} from "@zhixing-ai/owner-kernel/conversation-transfer";
import { DeferredGlobalIntentRepository } from "@zhixing-ai/owner-kernel/deferred-global-intents";
import { type RuntimeFactory } from "@zhixing-ai/owner-kernel/types";
import { parseConversationResolutionFence } from "@zhixing-ai/owner-kernel/conversation-control";
import {
  createAdvancementRecoveryMaintenance,
  DeferredRubricPublication,
  renderRecentContextFromMessages,
  type AdvancementController,
  type AdvancementRecoveryMaintenance,
} from "@zhixing-ai/owner-services/advancement";
import { adjudicateAdvancementExecution } from "@zhixing-ai/core/advancement/execution-context";
import {
  DeferredScheduleIntentProducer,
  type DeferredScheduleIntentResult,
} from "@zhixing-ai/owner-services/deferred-schedule-intent";
import { createAdvancementReviewProxySchedulePort } from "@zhixing-ai/owner-services/advancement/proxy-scheduler";
import {
  createAdvancementOriginalTaskAdmissionPort,
  createAdvancementProxyTurnPort,
} from "@zhixing-ai/server";
import type { AdvancementModelProviderFactory } from "@zhixing-ai/orchestrator/advancement";
import {
  projectSessionTurn,
  type ProjectedSessionTurnResult,
  type SessionTurnNotify,
} from "@zhixing-ai/rpc";
import { createServeAdvancementApplications } from "./advancement-controller.js";
import {
  AdvancementEvidenceTopologyAdapter,
  type AdvancementEvidenceRuntimePort,
} from "./advancement-evidence-topology.js";
import { DurableConversationInteractionObserver } from "./durable-conversation-interactions.js";
import type { LocalConversationOwnerRuntimeStack } from "./conversation-owner-runtime.js";
import {
  ConversationProtocolRuntime,
  createConversationAuxiliaryRecoveryAssemblyHandle,
  createConversationCommittedTurnListenerAssemblyHandle,
  createConversationManagerAssemblyHandle,
} from "./conversation-protocol-runtime.js";
import {
  createConversationAssignmentArtifactAuthorityIndex,
  type ConversationAssignmentStagingPort,
  type ConversationExecutorDispatchApplication,
} from "./conversation-executor-dispatch.js";
import { GlobalRubricCatalog } from "./advancement-rubric-library.js";
import {
  createConversationAgentTurnAdmissionPort,
} from "@zhixing-ai/owner-kernel/conversation-agent-turn-admission";
import { HostStopAcceptedWorkPendingError } from "./host-stop-lifecycle.js";

/** 本地域 port 的会话只读面:冻结读取子集;写入只能经 port 的命令 wrapper。 */
export type LocalConversationSessionReadPort = Readonly<
  Pick<
    SessionStatePort,
    | "readSessionMeta"
    | "readTranscriptTail"
    | "readTaskList"
    | "readAdvancementState"
  >
>;

export async function verifyLocalConversationFinal(
  protocol: Pick<ConversationProtocolRuntime, "finalHistory">,
  frame: FinalFrame,
): Promise<void> {
  const committed = await protocol.finalHistory(
    frame.conversationId,
    Math.max(0, frame.commitRevision - 1),
  );
  if (!committed.some((item) => canonicalize(item.frame) === canonicalize(frame))) {
    throw new Error("Local final frame is not present in authoritative history");
  }
}

/**
 * 本地域 owner 的 internal-only 消费面。只读视图冻结;mutation / answer /
 * admission 逐项经命令 wrapper,副作用前共用同一生命周期栅栏;不暴露任何
 * raw 可写对象(manager / protocol / advancement / consumer)。
 */
type LocalConversationRunListener = (notification:
  | { readonly conversationId: string; readonly method: "session.status"; readonly params: ConversationStatusNotice }
  | { readonly conversationId: string; readonly method: "session.final"; readonly params: FinalFrame }
  | { readonly conversationId: string; readonly method: "session.process"; readonly params: SessionProcessProjection }
) => void;

export interface LocalConversationOwnerPort {
  readonly communicationMessages: import("@zhixing-ai/core/conversation/application").ConversationMessageProjectionPort;
  createConversation(): Promise<string>;
  ensureSession(conversationId: string): Promise<void>;
  listConversations(): Promise<readonly string[]>;
  findDurableRunByIngress?: ConversationManager["findDurableRunByIngress"];
  runtimeState(conversationId: string): { readonly active: boolean; readonly busy: boolean; readonly pendingCount: number };
  listConversationAuthorities(): Promise<readonly {
    readonly conversationId: string;
    readonly authority: CurrentConversationAuthority;
  }[]>;
  currentAuthority(conversationId: string): Promise<CurrentConversationAuthority>;
  commitConversationClear: ConversationClearCommitPort["commit"];
  commitConversationDelete: ConversationDeleteCommitPort["commit"];
  subscribeConversationFacts(
    listener: (fact: ConversationLifecycleFact) => void,
  ): () => void;
  subscribeRunNotifications(listener: LocalConversationRunListener): () => void;
  mutateSession: SessionStatePort["mutate"];
  cancelConversationRuns: ConversationRunControlPort["cancel"];
  resolveConversationUncertain: ConversationRunControlPort["resolveUncertain"];
  readonly agentTurnAdmission: ConversationAgentTurnAdmissionPort;
  readonly taskLists: ConversationTaskListPort;
  createAgentTurnExecution(input: {
    readonly input: UserTurnInput;
    readonly turnOrigin?: import("@zhixing-ai/core").TurnOrigin;
    readonly surfacePrincipal?: string;
    readonly environment?: ExplicitEnvironmentSelection;
    readonly notify: SessionTurnNotify;
  }): {
    readonly execution: ConversationAgentTurnExecutionPort;
    readonly outcome: Promise<ProjectedSessionTurnResult>;
  };
  answerInteractionWithTicket(
    input: Parameters<DurableConversationInteractionObserver["answerInteractionWithTicket"]>[0],
  ): Promise<void>;
  resolveNoInteractiveSurface(
    input: Parameters<DurableConversationInteractionObserver["resolveNoInteractiveSurface"]>[0],
  ): Promise<void>;
  deferSchedule(input: {
    readonly conversationId: string;
    readonly requestId: string;
    readonly mutation: ScheduleWriteMutation;
  }): Promise<DeferredScheduleIntentResult>;
  listDeferredIntents(conversationId: string): Promise<readonly DeferredGlobalIntent[]>;
  discardDeferredIntent(intentId: string): Promise<void>;
  readonly sessionState: LocalConversationSessionReadPort;
  readonly readToolOutput: ConversationProtocolRuntime["readToolOutput"];
  readonly statusHistory: ConversationProtocolRuntime["statusHistory"];
  readonly recoveryPage: ConversationProtocolRuntime['recoveryPage'];
  readonly finalHistory: ConversationProtocolRuntime["finalHistory"];
  readonly pendingInteractions: DurableConversationInteractionObserver["pendingInteractions"];
  readonly inspectProgramInputReceipt: ConversationProtocolRuntime["inspectProgramInputReceipt"];
  readonly hasOpenAdvancementSession: ConversationProtocolRuntime["hasOpenAdvancementSession"];
  readonly conversationAdoptionStatus: ConversationProtocolRuntime["conversationAdoptionStatus"];
  readonly isShuttingDown: () => boolean;
  readonly rubricCatalog: Readonly<
    Pick<GlobalRubricCatalog, "listForMatching" | "load">
  >;
}

export interface LocalConversationRemovalSnapshot {
  readonly operationId: string;
  readonly conversations: readonly {
    readonly conversationId: string;
    readonly displayName: string;
    readonly state: "current" | "frozen" | "importing";
  }[];
  readonly acceptedWork: {
    readonly active: number;
    readonly pendingFinals: number;
    readonly pendingAssignments: number;
    readonly deferredIntents: number;
    readonly outbox: number;
    readonly leases: number;
    readonly permits: number;
  };
  readonly ownerItems: readonly {
    readonly owner:
      | "conversation"
      | "intent"
      | "final"
      | "assignment"
      | "remote"
      | "channel"
      | "scheduler"
      | "delivery"
      | "lease"
      | "permit";
    readonly id: string;
    readonly revision: string;
  }[];
}

export interface LocalConversationOwnerAssemblyOptions {
  readonly onRunStatus?: (notice: ConversationStatusNotice) => void;
  readonly owner: LocalConversationOwnerRuntimeStack;
  readonly executorDispatch: ConversationExecutorDispatchApplication;
  readonly assignmentStaging: ConversationAssignmentStagingPort;
  /** 宿主前台活动：本机会话的运行拥有者按尝试持有前台义务（见协议运行时 foreground 选项）。 */
  readonly foreground?: import("@zhixing-ai/core/resources").ForegroundActivityPort;
  /** 运行准备各步记为日志阶段的端口（只观测，见协议运行时 phaseRecords 选项）。 */
  readonly phaseRecords?: import("@zhixing-ai/core/logging").LogRecordPort;
  readonly runtimeFactory: RuntimeFactory;
  readonly interactions: DurableConversationInteractionObserver;
  /** 本宿主是规则权威时，本地对话镜像里的沉淀由它接纳；非权威宿主不给（无效果）。 */
  readonly trustSediments?: import("@zhixing-ai/owner-kernel/conversation-assignment").ConversationTrustSedimentPort;
  readonly trustRuleHits?: import("@zhixing-ai/owner-kernel/conversation-assignment").TrustRuleHitPort;
  readonly advancementModelProvider: AdvancementModelProviderFactory;
  readonly evidence: EvidenceHandlerPort;
  readonly currentAnchorDeviceId: () => string | undefined;
  /** 关闭时 drain 的判定预算;默认 30s,只在无法证明收束时决定失败收场时机。 */
  readonly closeDrainBudgetMs?: number;
  /** 可选：每轮准入前检查本机配置/凭据修订差，补应用纯模型域更新。 */
  readonly beforeTurnAdmission?: () => Promise<void>;
}

/**
 * Device-local conversation composition root. It intentionally exposes only an
 * internal port: product RPC, CLI and channel routing remain anchor-owned.
 */
export class LocalConversationOwnerAssembly {
  readonly #owner: LocalConversationOwnerRuntimeStack;
  readonly #protocol: ConversationProtocolRuntime;
  readonly #manager: ConversationManager;
  readonly #recovery: AdvancementRecoveryMaintenance;
  readonly #intents: DeferredGlobalIntentRepository;
  readonly #transferSource: ConversationTransferSource;
  readonly #port: LocalConversationOwnerPort;
  readonly #closeDrainBudgetMs: number;
  readonly #currentAnchorDeviceId: () => string | undefined;
  #targetSupportsV2InputSources: (targetDeviceId: string) => boolean | Promise<boolean>;
  #state: "created" | "starting" | "ready" | "closing" | "closed" = "created";
  #started = false;
  #starting: Promise<void> | undefined;
  #closing: Promise<void> | undefined;
  #activeCommands = 0;
  #commandDrain: Promise<void> | undefined;
  #resolveCommandDrain: (() => void) | undefined;
  readonly #transferringConversations = new Set<string>();
  readonly #conversationFactListeners: Set<
    (fact: ConversationLifecycleFact) => void
  >;
  readonly #runListeners: Set<LocalConversationRunListener>;
  readonly #processProjection: SessionProcessProjectionOwner;
  readonly #transferAbort = new AbortController();
  #removalOperationId: string | undefined;
  #removalSnapshot: LocalConversationRemovalSnapshot | undefined;
  #hostStopOperationId: string | undefined;
  #hostStopSnapshot: LocalConversationRemovalSnapshot | undefined;
  #hostStopSettlement: Promise<void> | undefined;
  #hostStopSettledOperationId: string | undefined;

  private constructor(input: {
    readonly options: LocalConversationOwnerAssemblyOptions;
    readonly protocol: ConversationProtocolRuntime;
    readonly manager: ConversationManager;
    readonly recovery: AdvancementRecoveryMaintenance;
    readonly intents: DeferredGlobalIntentRepository;
    readonly scheduleIntents: DeferredScheduleIntentProducer;
    readonly rubricCatalog: GlobalRubricCatalog;
    readonly conversationFactListeners: Set<
      (fact: ConversationLifecycleFact) => void
    >;
    readonly runListeners: Set<LocalConversationRunListener>;
    readonly processProjection: SessionProcessProjectionOwner;
  }) {
    this.#owner = input.options.owner;
    this.#currentAnchorDeviceId = input.options.currentAnchorDeviceId;
    this.#protocol = input.protocol;
    this.#manager = input.manager;
    this.#recovery = input.recovery;
    this.#intents = input.intents;
    this.#conversationFactListeners = input.conversationFactListeners;
    this.#runListeners = input.runListeners;
    this.#processProjection = input.processProjection;
    this.#closeDrainBudgetMs = input.options.closeDrainBudgetMs ?? 30_000;
    this.#targetSupportsV2InputSources = (targetDeviceId) => targetDeviceId === this.#owner.deviceId;
    this.#transferSource = new ConversationTransferSource({
      deviceId: this.#owner.deviceId,
      log: this.#owner.executorLog,
      artifacts: this.#owner.artifacts,
      signer: this.#owner.signer,
      storageMaintenance: this.#owner.storageMaintenance,
      abortSignal: () => this.#transferAbort.signal,
      verifier: this.#owner.verifier,
      targetSupportsV2InputSources: (targetDeviceId) =>
        this.#targetSupportsV2InputSources(targetDeviceId),
      acceptsConversationId: (conversationId) =>
        this.#owner.acceptsConversationId(conversationId),
      accepting: () =>
        this.#state === "ready" &&
        this.#removalOperationId === undefined &&
        this.#hostStopOperationId === undefined,
      isCurrentAnchor: (deviceId) =>
        input.options.currentAnchorDeviceId() === deviceId,
      conversationState: async (conversationId) => {
        if (!this.#protocol.sessionExists(conversationId)) {
          return { exists: false, deleted: false, ownerEpoch: this.#owner.ownerEpoch };
        }
        const authority = await this.#protocol.sessionAuthorityState(conversationId);
        return {
          exists: authority.hasDurableIdentity,
          deleted: authority.deleted,
          ownerEpoch: this.#owner.ownerEpoch,
        };
      },
      settleConversation: async (conversationId) => {
        this.#transferringConversations.add(conversationId);
        await this.#waitForCommandDrain();
        await this.#manager.abortConversationAndWait(
          conversationId,
          { kind: "external", origin: "conversation-transfer" },
          this.#closeDrainBudgetMs,
        );
        const deadline = Date.now() + this.#closeDrainBudgetMs;
        while (true) {
          await this.#protocol.recoverConversation(conversationId);
          await this.#recovery.recoverConversation(conversationId);
          const closure = await this.#protocol.pendingClosureWork(conversationId);
          if (
            !this.#manager.hasActiveWork(conversationId) &&
            closure.pendingFinals === 0 &&
            closure.pendingAssignments === 0 &&
            closure.recoveryBacklog === 0 &&
            closure.activeLocalLeases === 0
          ) break;
          if (Date.now() >= deadline) {
            throw new Error("Conversation transfer could not reach a stable freeze point");
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      },
      resumeConversation: (conversationId) => {
        this.#transferringConversations.delete(conversationId);
      },
      snapshotSessionState: async (conversationId) => {
        const [meta, transcript, taskList, advancement] = await Promise.all([
          this.#protocol.sessionState.readSessionMeta(
            conversationId,
            hostContext("conversation-transfer-snapshot"),
          ),
          readAllTranscript(this.#protocol, conversationId),
          this.#protocol.sessionState.readTaskList(
            conversationId,
            hostContext("conversation-transfer-snapshot"),
          ),
          this.#protocol.sessionState.readAdvancementState(
            conversationId,
            hostContext("conversation-transfer-snapshot"),
          ),
        ]);
        return {
          reducerVersion: "conversation-session-state-v1",
          value: JSON.parse(canonicalize({ meta, transcript, taskList, advancement })),
        };
      },
    });
    const interactions = input.options.interactions;
    const sessionState = this.#protocol.sessionState;
    const rubricCatalog = input.rubricCatalog;
    const sessionReadPort: LocalConversationSessionReadPort = Object.freeze({
      readSessionMeta: async (conversationId, context) => {
        await this.#assertConversationCurrent(conversationId);
        return sessionState.readSessionMeta(conversationId, context);
      },
      readTranscriptTail: async (conversationId, context, before, limit) => {
        await this.#assertConversationCurrent(conversationId);
        return sessionState.readTranscriptTail(conversationId, context, before, limit);
      },
      readTaskList: async (conversationId, context) => {
        await this.#assertConversationCurrent(conversationId);
        return sessionState.readTaskList(conversationId, context);
      },
      readAdvancementState: async (conversationId, context) => {
        await this.#assertConversationCurrent(conversationId);
        return sessionState.readAdvancementState(conversationId, context);
      },
    });
    const rubricReadPort = Object.freeze({
      listForMatching: () => rubricCatalog.listForMatching(),
      load: (id: string) => rubricCatalog.load(id),
    });
    const baseAgentTurnAdmission = createConversationAgentTurnAdmissionPort({
      manager: this.#manager,
    });
    const agentTurnAdmission: ConversationAgentTurnAdmissionPort = Object.freeze({
      ...baseAgentTurnAdmission,
      admit: async (
        request: Parameters<ConversationAgentTurnAdmissionPort["admit"]>[0],
      ) => {
        const releaseCommand = this.#beginCommand();
        try {
          if (request.identity.kind === "existing") {
            await this.#assertConversationCurrent(
              request.identity.conversationId,
            );
          }
          return await baseAgentTurnAdmission.admit(request);
        } finally {
          releaseCommand();
        }
      },
    });
    const taskLists: ConversationTaskListPort = Object.freeze({
      requiresStableOperationIdentity: true,
      createOperationIdentity: () => {
        throw new Error(
          "Local Conversation task-list update requires a stable operation identity",
        );
      },
      createTaskIdentity: ({ operationId, content }: Parameters<
        ConversationTaskListPort["createTaskIdentity"]
      >[0]) =>
        createHash("sha256")
          .update(canonicalize({ requestId: operationId, content }))
          .digest("hex")
          .slice(0, 32),
      read: async (conversationId: string) => {
        await this.#assertConversationCurrent(conversationId);
        return sessionState.readTaskList(
          conversationId,
          hostRequestContext(
            "local-conversation-task-list",
            `task-list:${conversationId}`,
          ),
        );
      },
      maintain: async (
        request: Parameters<ConversationTaskListPort["maintain"]>[0],
      ) =>
        this.#runCommand(async () => {
          const outcome = await this.#manager.runMaintenanceExisting(
            request.conversationId,
            async () =>
              (await this.#port.listConversations()).includes(
                request.conversationId,
              ),
            async () => {
              await this.#assertConversationCurrent(request.conversationId);
              const current = await sessionState.readTaskList(
                request.conversationId,
                hostRequestContext(
                  "local-conversation-task-list",
                  `task-list-read:${request.operationId}`,
                ),
              );
              const base = await this.#protocol.taskListBeforeMutation(request.conversationId, request.operationId);
              const decision = request.decide(base ?? current);
              await sessionState.mutate(
                  request.conversationId,
                  {
                    kind: "task-list-op",
                    op: { op: "set", state: hasTaskListWrite(decision) ? decision.next : base ?? current },
                  },
                  hostRequestContext(
                    "local-conversation-task-list",
                    request.operationId,
                  ),
                );
              const taskList = await sessionState.readTaskList(
                    request.conversationId,
                    hostRequestContext(
                      "local-conversation-task-list",
                      `task-list-committed:${request.operationId}`,
                    ),
                  );
              return Object.freeze({ decision, taskList });
            },
          );
          if (outcome.status !== "done") return outcome;
          return Object.freeze({ status: "done" as const, ...outcome.value });
        }),
    });
    this.#port = Object.freeze<LocalConversationOwnerPort>({
      createConversation: async () => {
        return this.#runCommand(async () => {
          const conversationId = localConversationId(
            this.#owner.deviceId,
            createUlid(),
          );
          await this.#protocol.ensureSession(conversationId);
          return conversationId;
        });
      },
      ensureSession: async (conversationId) => {
        await this.#runCommand(async () => {
          await this.#assertConversationCurrent(conversationId);
          await this.#protocol.ensureSession(conversationId);
        });
      },
      listConversations: async () => {
        const current: string[] = [];
        for (const conversationId of await this.#protocol.listSessions()) {
          if (await this.#isConversationCurrent(conversationId)) current.push(conversationId);
        }
        return current;
      },
      listConversationAuthorities: async () => {
        const authorities: Array<{
          readonly conversationId: string;
          readonly authority: CurrentConversationAuthority;
        }> = [];
        for (const conversationId of await this.#protocol.listSessions()) {
          authorities.push({
            conversationId,
            authority: await this.#currentAuthority(conversationId),
          });
        }
        return authorities;
      },
      currentAuthority: (conversationId) => this.#currentAuthority(conversationId),
      findDurableRunByIngress: (...args) => this.#manager.findDurableRunByIngress(...args),
      runtimeState: (conversationId) => ({ active: this.#manager.has(conversationId), busy: this.#manager.getSession(conversationId)?.busy ?? false, pendingCount: this.#manager.pendingCount(conversationId) }),
      commitConversationClear: async ({ conversationId, operationId }) => {
        return this.#runCommand(async () => {
          if (!(await this.#isConversationCurrent(conversationId))) {
            return { status: "not-found" } as const;
          }
          let write: { readonly revision: number };
          try {
            write = await sessionState.mutate(
              conversationId,
              { kind: "window-op", op: "clear" },
              hostRequestContext("local-conversation-clear", operationId),
            );
          } catch (error) {
            if (isAuthorityErrorCode(error, "not-found")) {
              return { status: "not-found" } as const;
            }
            if (isAuthorityErrorCode(error, "busy")) {
              return {
                status: "busy",
                reason: "pending-lifecycle",
              } as const;
            }
            throw error;
          }
          await runCommittedConversationLifecycleProjection(
            {
              mutation: "clear",
              conversationId,
              operationId,
            },
            () =>
              this.#protocol.projectSession({
                conversationId,
                requestId: operationId,
                mutation: "clear",
                domainRevision: write.revision,
              }),
          );
          return { status: "cleared" } as const;
        });
      },
      commitConversationDelete: async ({ conversationId, operationId }) => {
        return this.#runCommand(async () => {
          if (!(await this.#isConversationCurrent(conversationId))) {
            return { status: "not-found" } as const;
          }
          let write: { readonly revision: number };
          try {
            write = await sessionState.mutate(
              conversationId,
              { kind: "conversation-delete" },
              hostRequestContext("local-conversation-delete", operationId),
            );
          } catch (error) {
            if (isAuthorityErrorCode(error, "not-found")) {
              return { status: "not-found" } as const;
            }
            if (isAuthorityErrorCode(error, "busy")) {
              return {
                status: "busy",
                reason: "pending-lifecycle",
              } as const;
            }
            throw error;
          }
          await runCommittedConversationLifecycleProjection(
            {
              mutation: "delete",
              conversationId,
              operationId,
            },
            () =>
              this.#protocol.projectSession({
                conversationId,
                requestId: operationId,
                mutation: "delete",
                domainRevision: write.revision,
              }),
          );
          return { status: "deleted" } as const;
        });
      },
      subscribeConversationFacts: (listener) => {
        this.#conversationFactListeners.add(listener);
        return () => this.#conversationFactListeners.delete(listener);
      },
      subscribeRunNotifications: (listener) => {
        this.#runListeners.add(listener);
        return () => this.#runListeners.delete(listener);
      },
      mutateSession: async (conversationId, mutation, context) => {
        return this.#runCommand(async () => {
          await this.#assertConversationCurrent(conversationId);
          return sessionState.mutate(conversationId, mutation, context);
        });
      },
      cancelConversationRuns: async (input) => {
        return this.#runCommand(async () => {
          await this.#assertConversationCurrent(input.conversationId);
          const cancelled = await this.#manager.cancelDurableRuns({
            conversationId: input.conversationId,
            requestId: input.operationId,
            principal: {
              surfacePrincipal: "surface:local:internal",
              deviceId: this.#owner.deviceId,
              connectionId: "local-owner-internal",
            },
          });
          return Object.freeze({
            matchedDurableRuns: cancelled.dispositions.length,
            abortedInFlight: cancelled.dispositions.some(
              (item) => item.abortedInFlight,
            ),
            cancelledPending: cancelled.dispositions.reduce(
              (sum, item) => sum + item.cancelledPending,
              0,
            ),
          });
        });
      },
      resolveConversationUncertain: async (input) => {
        return this.#runCommand(async () => {
          await this.#assertConversationCurrent(input.conversationId);
          return this.#manager.resolveDurableUncertain({
            conversationId: input.conversationId,
            runId: input.runId,
            requestId: input.operationId,
            ownerEpoch: parseConversationResolutionFence(input.resolutionFence),
            openFactDigest: input.openFactDigest,
            decision: input.decision,
            principal: this.#manager.durableControlPrincipal({
              surfacePrincipal:
                input.caller.kind === "surface"
                  ? input.caller.surfacePrincipal
                  : "surface:local:internal",
              connectionId:
                input.caller.kind === "surface"
                  ? input.caller.connectionId
                  : "local-owner-internal",
            }),
          });
        });
      },
      agentTurnAdmission,
      communicationMessages: Object.freeze({
        inspect: (id: string, messageId: string) => this.#protocol.inspectMessage(id, messageId),
        inputsOutsideHistory: (id: string) => this.#protocol.messageInputsOutsideHistory(id),
        programOriginRuns: async (id: string, runIds: readonly string[]) => {
          const matched: string[] = [];
          for (const runId of runIds) {
            if (await this.#protocol.isProgramOriginRun(id, runId)) {
              matched.push(runId);
            }
          }
          return matched;
        },
      }),
      taskLists,
      createAgentTurnExecution: (turn) => {
        let settle!: (result: ProjectedSessionTurnResult) => void;
        const outcome = new Promise<ProjectedSessionTurnResult>((resolve) => {
          settle = resolve;
        });
        return {
          outcome,
          execution: Object.freeze({
            execute: async (
              { conversationId, turnId }: Parameters<
                ConversationAgentTurnExecutionPort["execute"]
              >[0],
            ) => {
              const managed = this.#manager.getSession(conversationId);
              if (!managed) {
                settle({
                  kind: "error",
                  error: new Error("Local Conversation runtime is not available"),
                });
                return;
              }
              try {
                settle(
                  await projectSessionTurn({
                    manager: this.#manager,
                    managed,
                    input: turn.input,
                    turnId,
                    runOptions: {
                      source: "interactive",
                      turnContext: { turnId, ...(turn.turnOrigin ? { turnOrigin: turn.turnOrigin } : {}) },
                      surfacePrincipal: turn.surfacePrincipal ?? "surface:local:first-party",
                    },
                    ...(turn.environment
                      ? { environment: turn.environment }
                      : {}),
                    notify: turn.notify,
                    onPostTurnControlIntent: (control) => {
                      turn.notify("session.postTurnControlIntent", {
                        conversationId,
                        turnId,
                        intent: control.intent,
                        ...(control.conflict
                          ? { conflict: control.conflict }
                          : {}),
                      });
                    },
                  }),
                );
              } catch (error) {
                settle({ kind: "error", error });
              } finally {
                this.#manager.setBusy(conversationId, false);
              }
            },
            cancelPending: (
              { conversationId, turnId }: Parameters<
                ConversationAgentTurnExecutionPort["cancelPending"]
              >[0],
            ) => {
              turn.notify("session.complete", {
                conversationId,
                sessionId: conversationId,
                turnId,
                result: {
                  reason: "error",
                  error: {
                    name: "Cancelled",
                    message: "Pending turn cancelled",
                  },
                  usage: { inputTokens: 0, outputTokens: 0 },
                },
              });
              settle({ kind: "aborted" });
            },
          }),
        };
      },
      answerInteractionWithTicket: async (input) => {
        await this.#runCommand(async () => {
          await this.#assertConversationCurrent(
            this.#protocol.conversationIdForAssignment(input.assignmentId),
          );
          await interactions.answerInteractionWithTicket(input);
        });
      },
      resolveNoInteractiveSurface: async (input) => {
        await this.#runCommand(async () => {
          await this.#assertConversationCurrent(
            this.#protocol.conversationIdForAssignment(input.assignmentId),
          );
          await interactions.resolveNoInteractiveSurface(input);
        });
      },
      deferSchedule: (schedule) =>
        this.#runCommand(async () => {
          await this.#assertConversationCurrent(schedule.conversationId);
          return input.scheduleIntents.record(schedule);
        }),
      listDeferredIntents: (conversationId) =>
        this.#runCommand(async () => {
          await this.#assertConversationCurrent(conversationId);
          return this.#intents.list(
            conversationId,
            hostContext("local-intent-list"),
          );
        }),
      discardDeferredIntent: (intentId) =>
        this.#runCommand(async () => {
          await this.#assertConversationCurrent(
            await this.#intents.locateConversation(intentId),
          );
          return this.#intents.decide(
            intentId,
            "discarded",
            hostContext("local-intent-discard"),
          );
        }),
      sessionState: sessionReadPort,
      readToolOutput: request => this.readToolOutput(request),
      statusHistory: async (requests) => {
        for (const request of requests) {
          await this.#assertConversationCurrent(request.conversationId);
        }
        return this.#protocol.statusHistory(requests);
      },
      recoveryPage: async request => {
        await this.#assertConversationCurrent(request.conversationId);
        return this.#protocol.recoveryPage(request);
      },
      finalHistory: async (conversationId, afterCommitRevision) => {
        await this.#assertConversationCurrent(conversationId);
        return this.#protocol.finalHistory(conversationId, afterCommitRevision);
      },
      pendingInteractions: async () => {
        const pending = await interactions.pendingInteractions();
        const visible: (typeof pending)[number][] = [];
        for (const item of pending) {
          const conversationId = this.#protocol.conversationIdForAssignment(item.assignmentId);
          if (await this.#isConversationCurrent(conversationId)) visible.push(item);
        }
        return visible;
      },
      inspectProgramInputReceipt: (conversationId, receiptInput) =>
        this.#protocol.inspectProgramInputReceipt(conversationId, receiptInput),
      hasOpenAdvancementSession: (conversationId) =>
        this.#protocol.hasOpenAdvancementSession(conversationId),
      conversationAdoptionStatus: (conversationId) =>
        this.#protocol.conversationAdoptionStatus(conversationId),
      isShuttingDown: () =>
        this.#state !== "ready" ||
        this.#hostStopOperationId !== undefined ||
        this.#protocol.isShuttingDown(),
      rubricCatalog: rubricReadPort,
    });
  }

  static async create(
    options: LocalConversationOwnerAssemblyOptions,
  ): Promise<LocalConversationOwnerAssembly> {
    const owner = options.owner;
    let manager: ConversationManager;
    const managerAssembly = createConversationManagerAssemblyHandle();
    const auxiliaryRecoveryAssembly =
      createConversationAuxiliaryRecoveryAssemblyHandle();
    const committedTurnListenerAssembly =
      createConversationCommittedTurnListenerAssemblyHandle();
    const projectedRuns = new Set<string>();
    const conversationFactListeners = new Set<
      (fact: ConversationLifecycleFact) => void
    >();
    const runListeners = new Set<LocalConversationRunListener>();
    const publishRun: LocalConversationRunListener = (notification) => {
      for (const listener of runListeners) listener(notification);
    };
    const processProjection = new SessionProcessProjectionOwner({ artifacts: owner.artifacts,
      publish: (conversationId, _method, params) => publishRun({ conversationId, method: 'session.process', params }),
    });

    let protocol!: ConversationProtocolRuntime;
    // 推进应用在协议运行时之后建成；推进执行材料在指派时才裁决，按那时已建成的控制器精确取会话
    let advancementExecutionSessions: Pick<AdvancementController, "loadExactSession" | "loadActiveSession"> | undefined;
    protocol = new ConversationProtocolRuntime({
      owner,
      manager: managerAssembly.resolve,
      recoverAuxiliary: auxiliaryRecoveryAssembly.resolve,
      ...(options.foreground ? { foreground: options.foreground } : {}),
      ...(options.phaseRecords ? { phaseRecords: options.phaseRecords } : {}),
      captureTurnContext: captureTurnContext({
        advancement: () => advancementExecutionSessions,
        tasks: id => protocol.sessionState.readTaskList(id, hostRequestContext("local-conversation-task-list", "task-list:" + id)),
      }),
      advancementExecution: {
        prepare: async ({ conversationId, turnId, binding }) => {
          if (!advancementExecutionSessions) throw new Error("推进应用尚未就绪，推进执行材料留待恢复时裁决");
          return adjudicateAdvancementExecution(
            await advancementExecutionSessions.loadExactSession(conversationId, binding.sessionId), binding, turnId);
        },
      },
      losslessDataPlane: Object.freeze({
        kind: "absent",
        reason: "executor-only",
      }),
      interactions: options.interactions,
      ...(options.trustSediments ? { trustSediments: options.trustSediments } : {}),
      ...(options.trustRuleHits ? { trustRuleHits: options.trustRuleHits } : {}),
      executorDispatch: options.executorDispatch,
      assignmentArtifactAuthority: createConversationAssignmentArtifactAuthorityIndex(),
      assignmentStaging: options.assignmentStaging,
      onStatus: (notice) => {
        const state = notice.state === 'uncertain-closed' ? notice.resultingState : notice.state;
        if (['committed', 'cancelled', 'failed', 'expired'].includes(state)) processProjection.finish(notice.ref.conversationId, notice.ref.runId);
        publishRun({ conversationId: notice.ref.conversationId, method: "session.status", params: notice });
        options.onRunStatus?.(notice);
      },
      onFirstPartyFrame: (frame, readDisplay) => processProjection.accept(frame, readDisplay),
      onFirstPartyAssignment: source => processProjection.assignmentCommitted(source),
      onFirstPartyStreamEnd: source => processProjection.streamEnded(source),
      onFinal: async (frame) => {
        await verifyLocalConversationFinal(protocol, frame);
        processProjection.finish(frame.conversationId, frame.runId);
        publishRun({ conversationId: frame.conversationId, method: "session.final", params: frame });
      },
      projectLifecycle: async ({ conversationId, mutation, requestId }) => {
        if (mutation === "clear") {
          await projectConversationClear({
            conversationId,
            operationId: requestId,
            projection: {
              clearStoredView: async () => true,
              clearRuntimeView: async (id, persist) =>
                manager.has(id) ? manager.clear(id, persist) :
                  (await persist()) ? "cleared" : "not-found",
            },
            publishFact: (fact) => {
              for (const listener of conversationFactListeners) {
                listener(fact);
              }
            },
          });
          return;
        }
        await projectConversationDelete({
          conversationId,
          operationId: requestId,
          deletionAlreadyCommitted: true,
          dependentFailure: "propagate",
          projection: {
            deleteRuntimeAndStorage: async ({ onDeleted }) => {
              if (!manager.has(conversationId)) {
                onDeleted();
                return "deleted";
              }
              const outcome = await manager.delete(conversationId, {
                removeDisk: async () => true,
                onDeleted,
              });
              return outcome === "busy" ? "busy" : "deleted";
            },
          },
          publishFact: (fact) => {
            for (const listener of conversationFactListeners) {
              listener(fact);
            }
          },
        });
      },
    });

    manager = new ConversationManager(options.runtimeFactory, undefined, {
      governCompact: governManualCompact(owner.resources),
      onRelease: (conversationId) => protocol.releaseConversation(conversationId),
      ...(options.beforeTurnAdmission ? { beforeTurnAdmission: options.beforeTurnAdmission } : {}),
      loadHistory: async (conversationId) => {
        for (;;) {
          const context = await protocol.recoveryPage({ mode: 'context', conversationId }) as import('@zhixing-ai/core/contracts').ConversationContextPage;
          if (context.preparing) { await new Promise<void>(setImmediate); continue; }
          if (!context.turnCount) return undefined;
          return { bootstrap: context.text ? buildStartupBootstrapPair(context.text) : null, turnCount: context.turnCount };
        }
      },
      ensureConversation: (conversationId) => protocol.ensureSession(conversationId),
      initTranscript: (conversationId) => protocol.ensureSession(conversationId),
      appendRun: async () => {
        throw new Error("Local conversations persist turns only through the owner commit protocol");
      },
      appendCommittedRun: async (_conversationId, record) => {
        const appended = !projectedRuns.has(record.runId);
        projectedRuns.add(record.runId);
        return { runIndex: record.runIndex, shardId: "owner-log", appended };
      },
      applyCommittedSessionMutations: async () => {},
      durableTurnExecutor: protocol,
      onTurnCommitted: committedTurnListenerAssembly.notify,
    });
    managerAssembly.complete(manager);

    const rubricCatalog = new GlobalRubricCatalog({
      globalState: () => undefined,
      artifacts: () => undefined,
      anchorEpoch: () => undefined,
      executionAssets: () => owner.executionAssetCatalog,
    });
    const intents = new DeferredGlobalIntentRepository({
      log: owner.executorLog,
      localDomainId: owner.domain.localDomainId,
      ownerEpoch: owner.ownerEpoch,
      mode: "local",
      acceptsConversationId: (conversationId) => owner.acceptsConversationId(conversationId),
      conversationExists: (conversationId) => protocol.sessionExists(conversationId),
      isCurrentOwner: (conversationId) => protocol.sessionExists(conversationId),
      conversationAuthority: protocol.deferredIntentAuthority,
    });
    const scheduleIntents = new DeferredScheduleIntentProducer({ intents });
    const rubricPublication = new DeferredRubricPublication({
      intents,
      prepareMutation: (input) =>
        prepareDeferredRubricMutation({
          ...input,
          catalog: rubricCatalog,
          artifacts: owner.artifacts,
        }),
    });
    const { controller: advancement, reviews } =
      await createServeAdvancementApplications({
      modelProvider: options.advancementModelProvider,
      governor: () => owner.resources,
      sessionState: protocol.sessionState,
      rubricScope: "local",
      rubricCatalog,
      rubricPublication,
      recentContext: Object.freeze({
        read: async (conversationId: string) =>
          renderRecentContextFromMessages(manager.getHistory(conversationId, 6)),
      }),
      evidenceRuntime: Object.freeze<AdvancementEvidenceRuntimePort>({
        signer: owner.signer,
        verifier: owner.verifier,
        resolveTarget: (conversationId, runId) =>
          protocol.advancementEvidenceTarget(conversationId, runId),
        targets: new AdvancementEvidenceTopologyAdapter({
          local: {
            executorId: owner.executorId,
            client: options.evidence,
          },
        }),
      }),
    });
    advancementExecutionSessions = advancement;

    const conversationExists = (conversationId: string) =>
      protocol.sessionExists(conversationId);
    const proxyTurns = createAdvancementProxyTurnPort({
      manager,
      conversationExists,
    });
    const reviewResults = new AdvancementReviewResultProjectionApplicationService({
      proxySchedule: createAdvancementReviewProxySchedulePort(proxyTurns),
    });
    const recovery = createAdvancementRecoveryMaintenance({
      pending: protocol.advancementPending,
      advancement,
      reviews,
      directory: {
        list: async () => {
          const items: Conversation[] = [];
          for (const conversationId of await protocol.listSessions()) {
            const meta = await protocol.sessionState.readSessionMeta(
              conversationId,
              hostContext("local-owner-directory"),
            );
            items.push({
              id: conversationId,
              name: meta.name ?? conversationId,
              createdAt: meta.lastActiveAt,
              lastActiveAt: meta.lastActiveAt,
              isDefault: false,
              archived: false,
              scope: { kind: "user" },
            });
          }
          return items;
        },
        exists: conversationExists,
        isProgramOriginRun: (conversationId, runId) =>
          protocol.isProgramOriginRun(conversationId, runId),
        readRunsReverse: async (conversationId, page) => {
          const result = await protocol.sessionState.readTranscriptTail(
            conversationId,
            hostContext("local-owner-recovery"),
            page.before,
            page.limit,
          );
          return {
            runs: [...result.records].reverse().map((record) => ({
              record,
              shardId: "owner-log",
            })),
            hasMore: result.next !== undefined,
          };
        },
      },
      proxyTurns,
      originalTasks: createAdvancementOriginalTaskAdmissionPort(manager, {
        conversationExists,
      }),
      reviewResults,
    });
    const acceptedTurns = new AdvancementAcceptedTurnApplicationService({
      catchUp: {
        catchUpAcceptedTurn: (conversationId, beforeRunIndex) =>
          recovery.recoverConversation(conversationId, { beforeRunIndex }),
      },
      review: reviews,
      results: reviewResults,
      isProgramOriginRun: (conversationId, runId) =>
        protocol.isProgramOriginRun(conversationId, runId),
    });

    auxiliaryRecoveryAssembly.complete(async (conversationId) => {
      const result = await recovery.recoverConversation(conversationId);
      if (
        result.status === "failed" ||
        result.status === "full" ||
        result.status === "busy" ||
        result.status === "not-found" ||
        result.status === "missing-proxy"
      ) {
        throw new Error(result.message ?? `Local advancement recovery failed: ${result.status}`);
      }
    });
    committedTurnListenerAssembly.complete((info) => {
      acceptedTurns.acceptCommittedTurn(info);
    });

    return new LocalConversationOwnerAssembly({
      options,
      protocol,
      manager,
      recovery,
      intents,
      scheduleIntents,
      rubricCatalog,
      conversationFactListeners,
      runListeners,
      processProjection,
    });
  }

  async start(options: {
    readonly lifecycle?: {
      readonly operationId: string;
      readonly kind: "stop" | "executor-removal" | "anchor-uninstall";
      readonly recoverAcceptedWork: boolean;
      readonly alreadySettled?: boolean;
    };
  } = {}): Promise<void> {
    if (this.#state === "ready") return;
    if (this.#state === "closing" || this.#state === "closed") {
      throw new Error("Local conversation owner is closed");
    }
    if (this.#starting) return this.#starting;
    this.#state = "starting";
    this.#started = true;
    const starting = (async () => {
      try {
        if (options.lifecycle) {
          if (options.lifecycle.kind === "executor-removal") {
            this.#removalOperationId = options.lifecycle.operationId;
          } else {
            this.#hostStopOperationId = options.lifecycle.operationId;
            if (options.lifecycle.alreadySettled) {
              this.#hostStopSettledOperationId = options.lifecycle.operationId;
            }
          }
          if (
            options.lifecycle.kind === "executor-removal" ||
            options.lifecycle.alreadySettled === true
          ) {
            this.#protocol.beginShutdownDrain();
          }
        }
        // 只读未终结迁移的二级键，不遍历已终结的迁移历史
        for (const transfer of await listOpenConversationTransfers(
          this.#owner.executorLog,
          this.#owner.verifier,
        )) {
          this.#transferringConversations.add(transfer.conversationId);
        }
        // Preparing derived owner state is read-only business work, even while
        // lifecycle admission is frozen. Never defer this scan to the first send.
        await this.#recovery.prepare();
        if (!options.lifecycle || options.lifecycle.recoverAcceptedWork) {
          await this.#intents.recover();
          await this.#protocol.recoverReadinessProjections();
          await this.#protocol.recover();
          if (!options.lifecycle) this.#recovery.start();
          if (!options.lifecycle) this.#protocol.startRecoveryLoop();
        }
        if (this.#state !== "starting") {
          // close 已介入:停掉刚起的恢复循环,由 close 统一收束。
          await this.#protocol.stopRecoveryLoop();
          await this.#recovery.stop();
          throw new Error("Local conversation owner is closing");
        }
        this.#state = "ready";
      } catch (error) {
        if (this.#state === "starting") this.#state = "created";
        throw error;
      }
    })();
    this.#starting = starting;
    starting.catch(() => {
      // 失败允许重试:仅当状态已复位且句柄未被替换时清理。
      if (this.#state === "created" && this.#starting === starting) {
        this.#starting = undefined;
      }
    });
    return starting;
  }

  /** 使空闲会话运行时投影失效，下次准入按最新模型修订/会话覆盖重建，不打断在途执行。 */
  invalidateRuntimeProjections(): void {
    this.#manager.invalidateRuntimeProjections();
  }

  /** 读取当前活动窗口消息（合并已耐久提交但尚未投影入窗口的尾段，消除 session.final 后竞态），供正式选模保存前预检使用。 */
  async activeWindowMessages(
    conversationId: string,
  ): Promise<readonly import("@zhixing-ai/core").Message[]> {
    const activeSession = this.#manager.getSession(conversationId);
    if (!activeSession) return [];
    const baseMessages = activeSession.window.getMessages();
    const tail = await this.#protocol.sessionState
      .readTranscriptTail(
        conversationId,
        hostRequestContext("local-model-selection-window", `model-selection-window:${Date.now()}`),
        undefined,
        8,
      )
      .catch(() => undefined);
    if (!tail || tail.records.length === 0) return baseMessages;
    const unprojected = tail.records.filter(
      (record) => record.runIndex >= activeSession.turnCount,
    );
    if (unprojected.length === 0) return baseMessages;
    return [
      ...baseMessages,
      ...unprojected.flatMap((record) => record.messages),
    ];
  }

  /** Read-only activity probe used by the Executor-only on-demand Host. */
  async hasIdleBlockingWork(): Promise<boolean> {
    this.#requireReady();
    if (
      this.#activeCommands > 0 ||
      this.#transferringConversations.size > 0 ||
      this.#manager.hasActiveWork()
    ) return true;
    const closure = await this.#protocol.pendingClosureWork();
    if (
      closure.continuableAdmittedRuns > 0 ||
      closure.pendingFinals > 0 ||
      closure.pendingAssignments > 0 ||
      closure.recoveryBacklog > 0 ||
      closure.activeLocalLeases > 0
    ) return true;
    const conversations = (await this.#port.listConversationAuthorities())
      .filter(({ authority }) =>
        authority.state === "current" ||
        authority.state === "frozen" ||
        authority.state === "importing");
    for (const { conversationId } of conversations) {
      const intents = await this.#intents.list(
        conversationId,
        hostContext("executor-idle-intent-probe"),
      );
      if (intents.some((intent) => intent.status === "pending")) return true;
    }
    return false;
  }

  async hasSettledUncertainClosureWork(): Promise<boolean> {
    this.#requireReady();
    const closure = await this.#protocol.pendingClosureWork();
    return closure.pendingAdmittedRuns > closure.continuableAdmittedRuns;
  }

  /**
   * 关闭只有一个结果:原子进入 closing → 可判定 drain → 驱动 protocol /
   * advancement 到稳定检查点 → 停恢复循环 → 核对零 active/queued、零恢复
   * 积压、final 与本地租约终态 → dispose。期限内证明不了收束时仍以同一
   * promise 失败收场:停掉已拥有后台、保留耐久 pending 供下次 start 重驱,
   * 绝不伪造成功。重复与并发调用取得同一结果。
   */
  close(): Promise<void> {
    if (!this.#closing) this.#closing = this.#settle().finally(() => this.#processProjection.dispose());
    return this.#closing;
  }

  async #settle(): Promise<void> {
    if (this.#state === "closed") return;
    const neverStarted = !this.#started;
    this.#state = "closing";
    this.#transferAbort.abort(new Error("Local conversation transfer source is stopping"));
    this.#protocol.beginShutdownDrain();
    await this.#recovery.beginDrain();
    const starting = this.#starting;
    if (starting) await starting.catch(() => {});
    await this.#waitForCommandDrain();
    if (neverStarted) {
      await this.#recovery.stop();
      await this.#protocol.stopRecoveryLoop().catch(() => {});
      await this.#manager.disposeAll().catch(() => {});
      this.#state = "closed";
      return;
    }
    if (this.#hostStopSettledOperationId) {
      await this.#recovery.stop();
      await this.#protocol.stopRecoveryLoop().catch(() => {});
      await this.#manager.disposeAll().catch(() => {});
      this.#state = "closed";
      return;
    }
    const deadline = Date.now() + this.#closeDrainBudgetMs;
    let failure: unknown;
    let lastReadings = "";
    const probe = async (): Promise<boolean> => {
      const closure = await this.#protocol.pendingClosureWork();
      const activeWork = this.#manager.hasActiveWork();
      lastReadings =
        `activeWork=${activeWork} pendingAdmittedRuns=${closure.pendingAdmittedRuns}` +
        ` pendingFinals=${closure.pendingFinals}` +
        ` pendingAssignments=${closure.pendingAssignments}` +
        ` recoveryBacklog=${closure.recoveryBacklog}` +
        ` activeLocalLeases=${closure.activeLocalLeases}`;
      return (
        !activeWork &&
        closure.pendingAdmittedRuns === 0 &&
        closure.pendingFinals === 0 &&
        closure.pendingAssignments === 0 &&
        closure.recoveryBacklog === 0 &&
        closure.activeLocalLeases === 0
      );
    };
    try {
      // 一次性 drain:active/queued 只取消一轮,避免与恢复重放互相重标。
      await this.#manager.abortAllAndWait(
        { kind: "external", origin: "local-owner-close" },
        Math.max(1, deadline - Date.now()),
      );
      // 恢复 owner 保持存活:把 drain 产生的取消/提交义务驱动到检查点再读取;
      // 恢复对同一 pending 输入至多重放一次,后续轮次自然静默。
      while (true) {
        await this.#protocol.recover();
        await this.#recovery.recoverAllOpenSessions();
        if (await probe()) break;
        if (Date.now() >= deadline) {
          failure = new Error(
            `Local conversation owner close is not provably settled: ${lastReadings}`,
          );
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    } catch (error) {
      failure = error;
    }
    await this.#protocol.stopRecoveryLoop().catch(() => {});
    await this.#recovery.stop();
    if (failure === undefined) {
      // 循环停止后无任何新标记来源,复读一次确认静止。
      const quiet = await probe().catch(() => false);
      if (!quiet) {
        failure = new Error(
          `Local conversation owner close is not provably settled: ${lastReadings}`,
        );
      }
    }
    await this.#manager.disposeAll().catch(() => {});
    if (failure !== undefined) throw failure;
    this.#state = "closed";
  }

  port(): LocalConversationOwnerPort {
    return this.#port;
  }

  transferSource(): ConversationTransferSource {
    return this.#transferSource;
  }

  bindTransferTargetCompatibility(
    check: (targetDeviceId: string) => boolean | Promise<boolean>,
  ): void {
    this.#targetSupportsV2InputSources = check;
  }

  transferIdentity(): {
    readonly deviceId: string;
    readonly ownerEpoch: number;
  } {
    return { deviceId: this.#owner.deviceId, ownerEpoch: this.#owner.ownerEpoch };
  }

  async transferCandidates(): Promise<readonly string[]> {
    if (this.#removalOperationId || this.#hostStopOperationId) return [];
    const candidates: string[] = [];
    for (const { conversationId, authority } of await this.#port.listConversationAuthorities()) {
      if (authority.state === "current" || authority.state === "frozen" || authority.state === "importing") {
        candidates.push(conversationId);
      }
    }
    return candidates;
  }

  async recoverAcceptedWorkForLifecycle(): Promise<void> {
    await this.#intents.recover();
    await this.#protocol.recover();
    await this.#recovery.recoverAllOpenSessions();
  }

  deviceRemovalCandidates(operationId: string): readonly string[] {
    return this.#requireRemovalSnapshot(operationId).conversations.map(
      (item) => item.conversationId,
    );
  }

  async closeHostStopAdmission(operationId: string): Promise<void> {
    this.#requireReady();
    if (this.#removalOperationId) {
      throw new Error("Device removal already owns the local conversation gate");
    }
    if (this.#hostStopOperationId && this.#hostStopOperationId !== operationId) {
      throw new Error("Another host-stop operation owns the local conversation gate");
    }
    this.#hostStopOperationId = operationId;
    await this.#recovery.beginDrain();
    await this.#waitForCommandDrain();
    await this.#manager.closeExternalAdmission(operationId);
    this.#hostStopSnapshot ??= await this.#protocol.whileRecoveryPaused(() =>
      this.preflightForDeviceRemoval(operationId),
    );
  }

  restoreHostStopAcceptedWork(
    operationId: string,
    ownerItems: readonly LocalConversationRemovalSnapshot["ownerItems"][number][],
    alreadySettled = false,
  ): void {
    this.#requireReady();
    if (this.#hostStopOperationId !== operationId) {
      throw new Error("Host-stop artifact does not own the local conversation gate");
    }
    const localOwners = new Set([
      "conversation",
      "intent",
      "final",
      "assignment",
      "lease",
      "permit",
    ]);
    const frozen = Object.freeze(ownerItems
      .filter((item) => localOwners.has(item.owner))
      .map((item) => Object.freeze({ ...item }))
      .sort((left, right) =>
        `${left.owner}:${left.id}`.localeCompare(`${right.owner}:${right.id}`, "en-US")));
    if (this.#hostStopSnapshot) {
      assertExactAcceptedWork(
        this.#hostStopSnapshot.ownerItems.map((item) => ({
          id: `${item.owner}:${item.id}`,
          revision: item.revision,
        })),
        frozen.map((item) => ({ id: `${item.owner}:${item.id}`, revision: item.revision })),
        "host-stop restored artifact",
      );
    } else {
      this.#hostStopSnapshot = Object.freeze({
        operationId,
        conversations: Object.freeze([]),
        acceptedWork: Object.freeze({
          active: 0,
          pendingFinals: 0,
          pendingAssignments: 0,
          deferredIntents: 0,
          outbox: 0,
          leases: 0,
          permits: 0,
        }),
        ownerItems: frozen,
      });
    }
    if (alreadySettled) this.#hostStopSettledOperationId = operationId;
  }

  async releaseHostStopAdmission(operationId: string): Promise<void> {
    if (this.#hostStopOperationId === undefined) return;
    if (this.#hostStopOperationId !== operationId) {
      throw new Error("Host-stop release does not own the local conversation gate");
    }
    this.#manager.releaseExternalAdmission(operationId);
    this.#protocol.resumeAfterShutdownDrain();
    this.#hostStopOperationId = undefined;
    this.#hostStopSnapshot = undefined;
    this.#hostStopSettlement = undefined;
    this.#hostStopSettledOperationId = undefined;
  }

  resumeRecoveryAfterLifecycle(): void {
    this.#protocol.startRecoveryLoop();
    this.#recovery.resume();
  }

  hostStopAcceptedWorkItems(
    operationId: string,
    owner: LocalConversationRemovalSnapshot["ownerItems"][number]["owner"],
  ): readonly { readonly id: string; readonly revision: string }[] {
    const snapshot = this.#requireHostStopSnapshot(operationId);
    return Object.freeze(snapshot.ownerItems
      .filter((item) => item.owner === owner)
      .map(({ id, revision }) => Object.freeze({ id, revision })));
  }

  async settleHostStopAcceptedWork(
    operationId: string,
    strategy: "immediate" | "drain" | "cancel",
    timeoutMs: number,
  ): Promise<void> {
    this.#requireHostStopSnapshot(operationId);
    if (this.#hostStopSettledOperationId === operationId) return;
    if (this.#hostStopSettlement) return this.#hostStopSettlement;
    const settlement = (async () => {
      const deadline = Date.now() + timeoutMs;
      if (strategy === "immediate") {
        this.#protocol.beginShutdownDrain();
        await this.#recovery.beginDrain();
        await this.#protocol.stopRecoveryLoop();
        while (true) {
          const closure = await this.#protocol.pendingClosureWork();
          if (!this.#manager.hasActiveWork() && closure.activeLocalLeases === 0) {
            this.#hostStopSettledOperationId = operationId;
            return;
          }
          if (Date.now() >= deadline) {
            const pendingOwner = this.#manager.hasActiveWork() ? "conversation" : "lease";
            throw new HostStopAcceptedWorkPendingError(
              pendingOwner,
              "Host stop could not reach the local durable safe point before its deadline",
            );
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
      if (strategy === "cancel") {
        this.#protocol.beginShutdownDrain();
        await this.#recovery.beginDrain();
        await this.#manager.abortAllAndWait(
          { kind: "external", origin: "server-shutdown" },
          Math.max(1, deadline - Date.now()),
        );
      }
      while (true) {
        await this.#protocol.recover();
        await this.#recovery.recoverAllOpenSessions();
        const closure = await this.#protocol.pendingClosureWork();
        if (
          !this.#manager.hasActiveWork() &&
          closure.pendingAdmittedRuns === 0 &&
          closure.pendingFinals === 0 &&
          closure.pendingAssignments === 0 &&
          closure.recoveryBacklog === 0 &&
          closure.activeLocalLeases === 0
        ) {
          this.#protocol.beginShutdownDrain();
          await this.#recovery.beginDrain();
          await this.#protocol.stopRecoveryLoop();
          this.#hostStopSettledOperationId = operationId;
          return;
        }
        if (Date.now() >= deadline) {
          const pendingOwner = this.#manager.hasActiveWork()
            ? "conversation"
            : closure.pendingFinals !== 0
              ? "final"
              : closure.pendingAssignments !== 0
                ? "assignment"
                : closure.pendingAdmittedRuns !== 0 || closure.recoveryBacklog !== 0
                  ? "intent"
                  : "lease";
          throw new HostStopAcceptedWorkPendingError(
            pendingOwner,
            "Host stop could not settle local accepted work before its deadline",
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    })();
    this.#hostStopSettlement = settlement;
    try {
      await settlement;
    } catch (error) {
      if (this.#hostStopSettlement === settlement) this.#hostStopSettlement = undefined;
      throw error;
    }
  }

  async assertHostStopAcceptedWorkSettled(
    operationId: string,
    owner: LocalConversationRemovalSnapshot["ownerItems"][number]["owner"],
    strategy: "immediate" | "drain" | "cancel",
    frozen: readonly { readonly id: string; readonly revision: string }[],
  ): Promise<void> {
    const expected = this.hostStopAcceptedWorkItems(operationId, owner);
    assertExactAcceptedWork(expected, frozen, `host-stop ${owner} frozen input`);
    const current = await this.#protocol.whileRecoveryPaused(async () =>
      (await this.preflightForDeviceRemoval(operationId)).ownerItems
        .filter((item) => item.owner === owner)
        .map(({ id, revision }) => ({ id, revision })),
    );
    assertCurrentAcceptedWorkBelongsToFrozen(current, frozen, `host-stop ${owner}`);
    if (owner === "conversation") {
      assertExactAcceptedWork(current, frozen, "host-stop conversation read-back");
      if (this.#manager.hasActiveWork()) {
        throw new HostStopAcceptedWorkPendingError(
          "conversation",
          "Host stop still has active conversation work",
        );
      }
      return;
    }
    if (
      strategy === "immediate" &&
      (owner === "intent" || owner === "final" || owner === "assignment")
    ) return;
    if (current.length !== 0) {
      throw new HostStopAcceptedWorkPendingError(
        owner,
        `Host stop ${owner} accepted work is not settled`,
      );
    }
  }

  async readToolOutput(request: import("@zhixing-ai/core/contracts").ToolOutputRequest) {
    if (request.run.execution !== "conversation") throw Error("Expected a conversation");
    const { conversationId } = request.run;
    await this.#assertConversationCurrent(conversationId);
    const result = await this.#protocol.readToolOutput(request);
    await this.#assertConversationCurrent(conversationId);
    return result;
  }

  async ownsConversation(conversationId: string): Promise<boolean> {
    if (!isLocalConversationId(conversationId)) return false;
    if (!(await this.#protocol.sessionExists(conversationId))) return false;
    const authority = await this.#currentAuthority(conversationId);
    return (
      authority.state === "current" ||
      authority.state === "frozen" ||
      authority.state === "importing"
    );
  }

  async ownsDeferredIntent(intentId: string): Promise<boolean> {
    const conversationId = await this.#intents.locateConversation(intentId);
    if (!conversationId) return false;
    return this.ownsConversation(conversationId);
  }

  async assignmentLifecycleProvenance(
    assignmentId: string,
    candidateConversationIds?: readonly string[],
  ): Promise<Awaited<ReturnType<ConversationProtocolRuntime["assignmentLifecycleProvenance"]>>> {
    const checked = new Set<string>();
    const candidates = candidateConversationIds ?? (await this.#protocol.listSessions());
    for (const conversationId of candidates) {
      checked.add(conversationId);
      if (!(await this.ownsConversation(conversationId))) continue;
      const provenance = await this.#protocol.assignmentLifecycleProvenance(
        conversationId,
        assignmentId,
      );
      if (provenance) return provenance;
    }
    if (candidateConversationIds) {
      for (const conversationId of await this.#protocol.listSessions()) {
        if (checked.has(conversationId)) continue;
        if (!(await this.ownsConversation(conversationId))) continue;
        const provenance = await this.#protocol.assignmentLifecycleProvenance(
          conversationId,
          assignmentId,
        );
        if (provenance) return provenance;
      }
    }
    return undefined;
  }

  async ownsReservation(
    reservationId: string,
    candidateConversationIds?: readonly string[],
  ): Promise<boolean> {
    const scopedConversationId = await this.#protocol.reservationConversationScope(reservationId);
    if (scopedConversationId !== undefined) {
      return (
        (await this.ownsConversation(scopedConversationId)) &&
        (await this.#protocol.ownsReservation(scopedConversationId, reservationId))
      );
    }
    const checked = new Set<string>();
    const candidates = candidateConversationIds ?? (await this.#protocol.listSessions());
    for (const conversationId of candidates) {
      checked.add(conversationId);
      if (!(await this.ownsConversation(conversationId))) continue;
      if (await this.#protocol.ownsReservation(conversationId, reservationId)) return true;
    }
    if (candidateConversationIds) {
      for (const conversationId of await this.#protocol.listSessions()) {
        if (checked.has(conversationId)) continue;
        if (!(await this.ownsConversation(conversationId))) continue;
        if (await this.#protocol.ownsReservation(conversationId, reservationId)) return true;
      }
    }
    return false;
  }

  async checkpointAcceptedWork(): Promise<string> {
    return (await this.#owner.executorLog.checkpoint()).prefixDigest;
  }

  /**
   * Freezes the complete local-owner set for one authenticated device-removal
   * operation. The caller persists the returned snapshot before choosing a
   * transfer or destruction path.
   */
  async preflightForDeviceRemoval(operationId: string): Promise<LocalConversationRemovalSnapshot> {
    this.#requireReady();
    await this.#waitForCommandDrain();
    const candidates = (await this.#port.listConversationAuthorities())
      .filter(({ authority }) =>
        authority.state === "current" ||
        authority.state === "frozen" ||
        authority.state === "importing")
      .sort((left, right) => left.conversationId.localeCompare(right.conversationId, "en-US"));
    const conversations = await Promise.all(candidates.map(async ({ conversationId, authority }) => {
      const meta = await this.#protocol.sessionState.readSessionMeta(
        conversationId,
        hostContext("device-removal-preflight"),
      );
      return Object.freeze({
        conversationId,
        displayName: meta.name?.trim() || conversationId,
        state: authority.state as "current" | "frozen" | "importing",
      });
    }));
    const ownerItems: Array<LocalConversationRemovalSnapshot["ownerItems"][number]> = [];
    let pendingFinals = 0;
    let pendingAssignments = 0;
    let leases = 0;
    let deferredIntents = 0;
    const closures = await this.#closureByConversation(
      conversations.map((item) => item.conversationId),
    );
    const intentsByConversation = new Map<
      string,
      Awaited<ReturnType<DeferredGlobalIntentRepository["list"]>>
    >();
    const intentBatchSize = 16;
    for (let offset = 0; offset < conversations.length; offset += intentBatchSize) {
      const slice = conversations.slice(offset, offset + intentBatchSize);
      const batch = await Promise.all(
        slice.map(async ({ conversationId }) => [
          conversationId,
          await this.#intents.list(conversationId, hostContext("device-removal-preflight")),
        ] as const),
      );
      for (const [conversationId, list] of batch) {
        intentsByConversation.set(conversationId, list);
      }
    }
    for (const conversation of conversations) {
      ownerItems.push(Object.freeze({
        owner: "conversation",
        id: conversation.conversationId,
        revision: protocolDigest("ExecutorRemovalConversation", 1, conversation),
      }));
      const closure = closures.get(conversation.conversationId)!;
      const intents = intentsByConversation.get(conversation.conversationId)!;
      pendingFinals += closure.pendingFinals;
      pendingAssignments += closure.pendingAssignments;
      leases += closure.activeLocalLeases;
      deferredIntents += intents.length;
      for (const item of closure.items.finals) {
        ownerItems.push(Object.freeze({ owner: "final", ...item }));
      }
      for (const item of closure.items.assignments) {
        ownerItems.push(Object.freeze({ owner: "assignment", ...item }));
      }
      for (const item of closure.items.admittedRuns) {
        ownerItems.push(Object.freeze({ owner: "intent", ...item }));
      }
      for (const item of closure.items.recovery) {
        ownerItems.push(Object.freeze({ owner: "intent", ...item }));
      }
      for (const intent of intents) {
        ownerItems.push(Object.freeze({
          owner: "intent",
          id: intent.intentId,
          revision: protocolDigest("ExecutorRemovalIntent", 1, intent),
        }));
      }
      for (const item of closure.items.leases) {
        ownerItems.push(Object.freeze({ owner: "lease", ...item }));
        ownerItems.push(Object.freeze({ owner: "permit", ...item }));
      }
    }
    return Object.freeze({
      operationId,
      conversations: Object.freeze(conversations),
      acceptedWork: Object.freeze({
        active: Number(this.#manager.hasActiveWork()),
        pendingFinals,
        pendingAssignments,
        deferredIntents,
        outbox: pendingFinals,
        leases,
        permits: leases,
      }),
      ownerItems: Object.freeze(ownerItems.sort((left, right) =>
        `${left.owner}:${left.id}`.localeCompare(`${right.owner}:${right.id}`, "en-US"))),
    });
  }

  async freezeForDeviceRemoval(
    operationId: string,
    expectedSnapshotDigest?: string,
  ): Promise<LocalConversationRemovalSnapshot> {
    if (this.#removalOperationId && this.#removalOperationId !== operationId) {
      throw new Error("Another device-removal operation owns the local conversation gate");
    }
    if (this.#removalSnapshot?.operationId === operationId) {
      if (
        expectedSnapshotDigest !== undefined &&
        protocolDigest("ExecutorRemovalPreflightSnapshot", 1, this.#removalSnapshot) !== expectedSnapshotDigest
      ) {
        throw new Error("Device removal preflight changed before the decision safe point");
      }
      return this.#removalSnapshot;
    }
    const snapshot = await this.preflightForDeviceRemoval(operationId);
    if (
      expectedSnapshotDigest !== undefined &&
      protocolDigest("ExecutorRemovalPreflightSnapshot", 1, snapshot) !== expectedSnapshotDigest
    ) {
      throw new Error("Device removal preflight changed before the decision safe point");
    }
    this.#removalOperationId = operationId;
    try {
      for (const conversation of snapshot.conversations) {
        this.#transferringConversations.add(conversation.conversationId);
      }
      for (const { conversationId } of snapshot.conversations) {
        await this.#manager.abortConversationAndWait(
          conversationId,
          { kind: "external", origin: "device-removal" },
          this.#closeDrainBudgetMs,
        );
        await this.#protocol.recoverConversation(conversationId);
        await this.#recovery.recoverConversation(conversationId);
      }
      this.#removalSnapshot = snapshot;
      return snapshot;
    } catch (error) {
      this.#removalOperationId = undefined;
      this.#removalSnapshot = undefined;
      for (const { conversationId } of await this.#port.listConversationAuthorities()) {
        this.#transferringConversations.delete(conversationId);
      }
      throw error;
    }
  }

  releaseDeviceRemovalFreeze(operationId: string): void {
    if (this.#removalOperationId === undefined) return;
    if (this.#removalOperationId !== operationId) {
      throw new Error("Device-removal gate identity does not match");
    }
    for (const conversation of this.#removalSnapshot?.conversations ?? []) {
      this.#transferringConversations.delete(conversation.conversationId);
    }
    this.#removalOperationId = undefined;
    this.#removalSnapshot = undefined;
  }

  async destroyFrozenConversations(
    operationId: string,
    conversationIds: readonly string[],
  ): Promise<void> {
    const snapshot = this.#requireRemovalSnapshot(operationId);
    if (canonicalize([...conversationIds].sort()) !==
      canonicalize(snapshot.conversations.map((item) => item.conversationId).sort())) {
      throw new Error("Device-removal deletion does not match the frozen conversation set");
    }
    for (const conversationId of conversationIds) {
      const authority = await this.#protocol.sessionAuthorityState(conversationId);
      if (!authority.deleted) {
        await this.#protocol.sessionState.mutate(
          conversationId,
          { kind: "conversation-delete" },
          {
            ...hostContext("device-removal-delete"),
            requestId: `device-removal:${operationId}:${conversationId}`,
            expectedRevision: authority.domainRevision,
          },
        );
      }
      await this.#protocol.completeLifecycleProjections(conversationId);
      const after = await this.#protocol.sessionAuthorityState(conversationId);
      if (!after.deleted || after.pendingLifecycleProjections !== 0) {
        throw new Error("Device-removal conversation deletion is not durably projected");
      }
    }
  }

  async assertDeviceRemovalSettled(
    operationId: string,
    mode: "transfer" | "destroy",
    ownerItems: LocalConversationRemovalSnapshot["ownerItems"],
  ): Promise<void> {
    const snapshot = this.#requireRemovalSnapshot(operationId);
    const localOwners = new Set(["conversation", "intent", "final", "assignment", "lease", "permit"]);
    const frozen = ownerItems.filter((item) => localOwners.has(item.owner));
    assertExactAcceptedWork(
      snapshot.ownerItems.map((item) => ({ id: `${item.owner}:${item.id}`, revision: item.revision })),
      frozen.map((item) => ({ id: `${item.owner}:${item.id}`, revision: item.revision })),
      "device-removal durable ownerItems",
    );
    // 恢复循环在跑的一轮会给每个会话记一条积压：整段核对（逐会话与最后的 preflight 读回）都在
    // 不发起新一轮的稳定边界内进行
    await this.#protocol.whileRecoveryPaused(async () => {
      const targetIds = snapshot.conversations.map((item) => item.conversationId);
      const closures = await this.#closureByConversation(targetIds);
      for (const conversationId of targetIds) {
        const session = await this.#protocol.sessionAuthorityState(conversationId);
        if (mode === "destroy") {
          if (!session.deleted || session.pendingLifecycleProjections !== 0) {
            throw new Error("Device removal did not durably delete the frozen conversation");
          }
        } else if (!session.deleted) {
          const authority = await this.#currentAuthority(conversationId);
          if (authority.state === "current" || authority.state === "frozen" || authority.state === "importing") {
            throw new Error("Device removal still owns a local conversation authority");
          }
        }
        const closure = closures.get(conversationId)!;
        if (
          closure.pendingAdmittedRuns !== 0 ||
          closure.pendingFinals !== 0 ||
          closure.pendingAssignments !== 0 ||
          closure.recoveryBacklog !== 0 ||
          closure.activeLocalLeases !== 0
        ) {
          throw new Error("Device removal still has accepted conversation work");
        }
      }
      const current = await this.preflightForDeviceRemoval(operationId);
      if (current.ownerItems.length !== 0) {
        assertCurrentAcceptedWorkBelongsToFrozen(
          current.ownerItems.map((item) => ({ id: `${item.owner}:${item.id}`, revision: item.revision })),
          frozen.map((item) => ({ id: `${item.owner}:${item.id}`, revision: item.revision })),
          "device-removal owner read-back",
        );
        throw new Error("Device removal still owns frozen accepted work");
      }
    });
  }

  async #closureByConversation(
    conversationIds: readonly string[],
  ): Promise<ReadonlyMap<string, Awaited<ReturnType<ConversationProtocolRuntime["pendingClosureWork"]>>>> {
    if (conversationIds.length === 0) return new Map();
    const batchFn = (
      this.#protocol as ConversationProtocolRuntime & {
        pendingClosureWorkByConversation?: ConversationProtocolRuntime["pendingClosureWorkByConversation"];
      }
    ).pendingClosureWorkByConversation;
    if (typeof batchFn === "function") {
      return await batchFn.call(this.#protocol, conversationIds, {
        includeContinuable: false,
      });
    }
    const map = new Map<
      string,
      Awaited<ReturnType<ConversationProtocolRuntime["pendingClosureWork"]>>
    >();
    for (const id of conversationIds) {
      map.set(id, await this.#protocol.pendingClosureWork(id));
    }
    return map;
  }

  #requireRemovalSnapshot(operationId: string): LocalConversationRemovalSnapshot {
    if (this.#removalOperationId !== operationId || !this.#removalSnapshot) {
      throw new Error("Device-removal operation does not own the local conversation gate");
    }
    return this.#removalSnapshot;
  }

  #requireHostStopSnapshot(operationId: string): LocalConversationRemovalSnapshot {
    if (this.#hostStopOperationId !== operationId || !this.#hostStopSnapshot) {
      throw new Error("Host-stop operation does not own the local conversation gate");
    }
    return this.#hostStopSnapshot;
  }

  async #assertConversationCurrent(conversationId: string): Promise<void> {
    if (!(await this.#isConversationCurrent(conversationId))) {
      throw new Error("Conversation is available on the always-on device");
    }
  }

  async #isConversationCurrent(conversationId: string): Promise<boolean> {
    const authority = await this.#currentAuthority(conversationId);
    return (
      !this.#transferringConversations.has(conversationId) &&
      authority.state === "current" &&
      authority.deviceId === this.#owner.deviceId &&
      authority.ownerEpoch === this.#owner.ownerEpoch
    );
  }

  async #currentAuthority(conversationId: string): Promise<CurrentConversationAuthority> {
    const authority = await resolveCurrentConversationAuthority(
      this.#owner.executorLog,
      this.#owner.verifier,
      conversationId,
      { deviceId: this.#owner.deviceId, ownerEpoch: this.#owner.ownerEpoch },
    );
    const anchor = this.#currentAnchorDeviceId();
    return authority.state === 'fenced' && anchor ? { ...authority, deviceId: anchor } : authority;
  }

  #requireReady(): void {
    if (this.#state !== "ready") {
      throw new Error("Local conversation owner is not ready");
    }
  }

  #beginCommand(): () => void {
    this.#requireReady();
    if (this.#removalOperationId) {
      throw new Error("This device is being removed; local conversation admission is closed");
    }
    if (this.#hostStopOperationId) {
      throw new Error("This host is stopping; local conversation admission is closed");
    }
    if (this.#activeCommands === 0) {
      this.#commandDrain = new Promise<void>((resolve) => {
        this.#resolveCommandDrain = resolve;
      });
    }
    this.#activeCommands += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#activeCommands -= 1;
      if (this.#activeCommands === 0) {
        this.#resolveCommandDrain?.();
        this.#resolveCommandDrain = undefined;
        this.#commandDrain = undefined;
      }
    };
  }

  async #runCommand<T>(operation: () => Promise<T>): Promise<T> {
    const release = this.#beginCommand();
    try {
      return await operation();
    } finally {
      release();
    }
  }

  async #waitForCommandDrain(): Promise<void> {
    await this.#commandDrain;
  }
}

function assertExactAcceptedWork(
  actual: readonly { readonly id: string; readonly revision: string }[],
  expected: readonly { readonly id: string; readonly revision: string }[],
  label: string,
): void {
  const normalize = (items: readonly { readonly id: string; readonly revision: string }[]) =>
    [...items]
      .sort((left, right) => left.id.localeCompare(right.id, "en-US"))
      .map((item) => `${item.id}\u0000${item.revision}`);
  if (canonicalize(normalize(actual)) !== canonicalize(normalize(expected))) {
    throw new Error(`${label} does not match the frozen exact-set`);
  }
}

function assertCurrentAcceptedWorkBelongsToFrozen(
  current: readonly { readonly id: string; readonly revision: string }[],
  frozen: readonly { readonly id: string; readonly revision: string }[],
  label: string,
): void {
  const expected = new Map(frozen.map((item) => [item.id, item.revision]));
  for (const item of current) {
    if (expected.get(item.id) !== item.revision) {
      throw new Error(`${label} observed a successor or unowned accepted-work item`);
    }
  }
}

async function readAllTranscript(
  protocol: ConversationProtocolRuntime,
  conversationId: string,
): Promise<readonly TranscriptRunRecord[]> {
  const pages: TranscriptRunRecord[][] = [];
  let cursor: RunRecordRef | undefined;
  do {
    const page = await protocol.sessionState.readTranscriptTail(
      conversationId,
      hostContext("local-owner-history"),
      cursor,
      500,
    );
    pages.push(page.records);
    cursor = page.next;
  } while (cursor);
  return pages.reverse().flat();
}

function hostContext(component: string) {
  return hostRequestContext(component, `${component}:${Date.now()}`);
}

function hasTaskListWrite(
  decision: ConversationTaskListMutationDecision,
): decision is Extract<
  ConversationTaskListMutationDecision,
  { readonly next: unknown }
> {
  return "next" in decision;
}

function hostRequestContext(component: string, requestId: string) {
  return {
    principal: { kind: "host" as const, component },
    requestId,
    deadlineAt: new Date(Date.now() + 30_000).toISOString(),
  };
}

function isAuthorityErrorCode(
  error: unknown,
  code: "busy" | "not-found",
): boolean {
  return !!error && typeof error === "object" && "code" in error &&
    error.code === code;
}

function createUlid(now = Date.now()): string {
  if (!Number.isSafeInteger(now) || now < 0 || now > 0xffffffffffff) {
    throw new TypeError("Local conversation timestamp is outside the ULID range");
  }
  const entropy = randomBytes(10);
  let entropyValue = 0n;
  for (const byte of entropy) entropyValue = (entropyValue << 8n) | BigInt(byte);
  let value = (BigInt(now) << 80n) | entropyValue;
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  let encoded = "";
  for (let index = 0; index < 26; index += 1) {
    encoded = alphabet[Number(value & 31n)] + encoded;
    value >>= 5n;
  }
  return encoded;
}

async function prepareDeferredRubricMutation(input: {
  readonly draft: RubricContractDraftSnapshot;
  readonly persistence: RubricDraftPersistenceChoice;
  readonly catalog: GlobalRubricCatalog;
  readonly artifacts: ArtifactStore;
}): Promise<DeferredGlobalIntent["mutation"]> {
  let expectedRevision: number | undefined;
  if (input.persistence.kind === "update-existing") {
    const existing = await input.catalog.load(input.persistence.rubricId);
    const match = /^revision:(\d+)$/.exec(existing.updatedAt);
    if (!match || !Number.isSafeInteger(Number(match[1])) || Number(match[1]) < 1) {
      throw new TypeError("Deferred rubric update target has no valid cached revision");
    }
    expectedRevision = Number(match[1]);
  }
  const targetId = input.persistence.kind === "update-existing"
    ? input.persistence.rubricId
    : undefined;
  const projected = projectRubricContractDraft(input.draft, targetId);
  const raw = stringifyRubricDraft(projected);
  const document = parseRubricDocument(raw);
  const rubricId = rubricDocumentId(document);
  if (targetId !== undefined && rubricId !== targetId) {
    throw new TypeError("Deferred rubric update changed the target identity");
  }
  const content = await input.artifacts.put(Buffer.from(raw, "utf8"));
  const rubric = {
    title: document.title,
    description: document.description,
    content,
  };
  return input.persistence.kind === "update-existing"
    ? {
        kind: "rubric-update-own",
        rubricId: input.persistence.rubricId,
        rubric,
        expectedRevision: expectedRevision!,
      }
    : { kind: "rubric-save-own", rubric };
}
