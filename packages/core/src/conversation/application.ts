import {
  ConversationDirectoryPageCollector,
  assertDirectoryPage,
  type ConversationDirectoryPageRequest,
  type ConversationDirectoryCursor,
} from './directory-page.js';
export {
  ConversationDirectoryPageCollector,
  assertDirectoryPage,
  classifyConversationDirectoryScope,
  compareDirectoryKeys,
  computeDirectoryEntriesDigest,
  type ConversationDirectoryPageRequest,
  type ConversationDirectoryCursor,
  type ConversationDirectoryScopeKind,
  type ConversationDirectorySourceVersion,
} from './directory-page.js';
export {
  PROGRAM_SURFACE_PRINCIPAL,
  PROGRAM_TICKET_PREFIX,
  PROGRAM_TURN_CHANNEL,
  decodeProgramConversationTicket,
  encodeProgramConversationTicket,
  isProgramOrigin,
  programConversationTurnId,
  programHomeId,
  verifyProgramConversationTicket,
  type DecodedProgramConversationTicket,
  type ProgramConversationTicketPayload,
  type ProgramOriginIngressLike,
} from "./program-origin.js";
export {
  PROGRAM_MAX_WAIT_SLICE_MS,
  PROGRAM_SAFE_PAYLOAD_BUDGET_BYTES,
  PROGRAM_SINGLE_FRAME_MAX_BYTES,
  ProgramConversationError,
  coordinateConversationDirectoryPage,
  decodeProgramBodyCursor,
  decodeProgramDirectoryCursor,
  encodeProgramBodyCursor,
  encodeProgramDirectoryCursor,
  estimateProgramSendWireBytes,
  programDirectoryFilterDigest,
  sliceTextWithinJsonByteBudget,
  type DirectorySourcePageResult,
  type DirectorySourceProvider,
  type ProgramBodyCursorPayload,
  type ProgramConversationApplication,
  type ProgramConversationDirectoryEntry,
  type ProgramConversationErrorCode,
  type ProgramConversationExistingEntry,
  type ProgramConversationListInput,
  type ProgramConversationListResult,
  type ProgramConversationNewInput,
  type ProgramConversationNewResult,
  type ProgramConversationPendingInputEntry,
  type ProgramConversationReadInput,
  type ProgramConversationReadMessageEntry,
  type ProgramConversationReadResult,
  type ProgramConversationResultInput,
  type ProgramConversationResultOutput,
  type ProgramConversationResultState,
  type ProgramConversationScopeFilter,
  type ProgramConversationSendInput,
  type ProgramConversationSendResult,
  type ProgramDirectoryCursorPayload,
  type ProgramWorksceneCandidateEntry,
  type RawDirectoryCandidate,
} from "./program-application.js";
import {
  bindProductApiOperation,
  defineProductApiCommand,
  defineProductApiContribution,
  defineProductApiExactSet,
  defineProductApiFactEvent,
  defineProductApiQuery,
  type ProductApiContribution,
} from "../product-api/catalog.js";
export { projectPublishConflicts, projectPublishResults, productizePublishAuthorityError, publishConflictProductCopy } from "./publish-results.js";
export { decideConversationStatusNotification, decideConversationControlResponse, conversationControlResponseText, type ConversationControlResponse } from "./notifications.js";
import { protocolDigest } from "../protocol/canonical.js";
import { isProtocolIdentifier } from "../protocol/validation.js";
import type { RunRecordWithRef } from "../transcript/shard/reader.js";
import {
  isNonEmptyUserTurnInput,
  type UserTurnInput,
} from "../types/user-input.js";
import type { AbortReason } from "../interrupt/types.js";
import type { TurnOrigin } from "../types/tools.js";
import type { ExplicitEnvironmentSelection } from "../contracts/protocol.js";
import type { ContextBudget } from "../context/types.js";
import type { EmergencyFloorPriorContext } from "../context/segment/coverage.js";
import type { ConversationRevealIntent, TaskItem, TaskListState } from "./types.js";
import { parseConversationId } from "./scope-id.js";
export {
  ConversationCommunicationApplicationService,
  conversationMessageId,
  type ConversationMessageStatus,
  type ConversationMessageProjectionPort,
  type ConversationMessageExecutionRequest,
  type ConversationCommunicationApplication,
  type ConversationCommunicationDiscoverRequest,
  type ConversationCommunicationNewRequest,
  type ConversationCommunicationHistory,
  type ConversationCommunicationRequest,
  isExtendedConversationDiscoverRequest,
  validateConversationCommunicationRequest,
  dispatchConversationCommunication,
  CONVERSATION_COMMUNICATION_QUERY,
  CONVERSATION_COMMUNICATION_SEND,
  CONVERSATION_COMMUNICATION_NEW,
  CONVERSATION_COMMUNICATION_PRODUCT_API_EXACT_SET,
  createConversationCommunicationProductApiContribution,
} from "./communication-application.js";
import type {
  ConversationPerspectivesApplication,
  ConversationPerspectivesTurnObserver,
} from "./perspectives-application.js";

export {
  TaskListService,
  type TaskListStateEvent,
  type TaskListStateListener,
  type TaskListStore,
} from "./task-list-state.js";

export {
  ConversationPerspectivesApplicationService,
  PERSPECTIVES_CONVERGENCE_NODE_ID,
  PERSPECTIVES_DELIBERATION_DEFINITION_ID,
  type ConversationPerspectivesApplication,
  type ConversationPerspectivesCorrectnessPort,
  type ConversationPerspectivesDurableExecutionInput,
  type ConversationPerspectivesRuntimePort,
  type ConversationPerspectivesTurnObserver,
  type PerspectivesTurnResult,
} from "./perspectives-application.js";

/** Persisted Conversation identity projected by the domain storage port. */
export interface ConversationDirectoryRecord {
  readonly conversationId: string;
  readonly name: string;
  readonly createdAt: string;
  readonly lastActiveAt: string;
}

export interface ConversationHistoryCursor {
  readonly shardId: string;
  readonly runIndex: number;
}

export interface ConversationHistoryPage {
  readonly runs: readonly RunRecordWithRef[];
  readonly hasMore: boolean;
}

export interface ConversationRuntimeProjection {
  readonly lastActiveAt?: string;
  readonly active: boolean;
  readonly busy: boolean;
  readonly observerCount: number;
  readonly pendingCount: number;
}

export interface ConversationAdvancementRubricDraftProjection {
  readonly draftId: string;
  readonly originalTurnId: string;
  readonly source: "matched" | "generated";
  readonly candidateRubricIds: readonly string[];
  readonly candidateRubrics?: readonly Readonly<{
    id: string;
    title: string;
    description: string;
    source: "own" | "linked";
    matchScore?: number;
  }>[];
  readonly title: string;
  readonly description: string;
  readonly content: Readonly<{
    passCriteria: readonly string[];
    evidenceRequirements?: readonly Readonly<{
      id: string;
      kind:
        | "file-diff"
        | "test-result"
        | "build-result"
        | "log"
        | "artifact"
        | "conversation-fact"
        | "none";
      description: string;
      required?: boolean;
      locator?: Readonly<{ paths?: readonly string[] }>;
    }>[];
    failureHandling: readonly Readonly<{
      id: string;
      scenario: string;
      reply: string;
    }>[];
  }>;
  readonly createdAt: string;
}

export interface ConversationAdvancementProjection {
  readonly advancementSessionId: string;
  /** 提议阶段（proposed、drafting、draft-failed、draft-uncertain）同属未终结推进。 */
  readonly status: "awaiting-rubric-confirmation" | "active" | "proposed" | "drafting" | "draft-failed" | "draft-uncertain";
  readonly rubricTitle?: string;
  readonly rubricDraftId?: string;
  readonly pendingRubricDraft?: ConversationAdvancementRubricDraftProjection;
  readonly outstandingProxyMessageId?: string;
  readonly lastReview?: Readonly<{
    id: string;
    runIndex: number;
    round: number;
    decision: "passed" | "failed" | "exit";
    reviewedAt: string;
  }>;
}

export interface ConversationDirectoryEntry extends ConversationDirectoryRecord {
  readonly active: boolean;
  readonly busy: boolean;
  readonly observerCount: number;
  readonly pendingCount: number;
  readonly advancement?: ConversationAdvancementProjection;
  /** 推进状态尚在准备（例如旧资料升级后该会话尚未校验完成），暂不可知；不等于没有推进。 */
  readonly advancementPreparing?: true;
}

export type ConversationAvailability =
  | Readonly<{
      capabilitySet: "complete";
      continuationConfirmation: "not-required";
    }>
  | Readonly<{
      capabilitySet: "limited";
      continuationConfirmation: "required";
      unavailableCapabilities: readonly string[];
    }>;

export interface ConversationDirectoryView {
  readonly next?: ConversationDirectoryCursor;
  readonly conversations: readonly ConversationDirectoryEntry[];
  readonly availability?: ConversationAvailability;
}

/** Conversation-owned demand-side storage contract. */
export interface ConversationDirectoryStorage {
  listPage?(input: ConversationDirectoryPageRequest): Promise<{ readonly records: readonly ConversationDirectoryRecord[]; readonly next?: ConversationDirectoryCursor }>;
  list(): Promise<readonly ConversationDirectoryRecord[]>;
  create(): Promise<ConversationDirectoryRecord>;
  rename(
    conversationId: string,
    name: string,
  ): Promise<ConversationDirectoryRecord | null>;
  readHistory(
    conversationId: string,
    input: Readonly<{
      limit: number;
      before?: ConversationHistoryCursor;
    }>,
  ): Promise<ConversationHistoryPage>;
}

/**
 * Conversation-owned demand for committed view persistence. The Host adapter
 * selects the physical meta implementation; consumers never receive a
 * repository, scope path, or file codec.
 */
export interface ConversationCommittedViewStorage {
  persistTaskList(
    conversationId: string,
    state: TaskListState,
  ): Promise<void>;
  appendSegment(
    conversationId: string,
    segment: import("./types.js").SegmentMeta,
  ): Promise<void>;
}

/** Conversation-owned clear projection; storage/Owner mechanics stay behind it. */
export interface ConversationClearProjectionPort {
  clearStoredView(conversationId: string): Promise<boolean>;
  clearRuntimeView(
    conversationId: string,
    persist: () => Promise<boolean>,
  ): Promise<"cleared" | "cleared-inactive" | "busy" | "not-found">;
}

/** Correctness boundary used by the clear application command. */
export interface ConversationClearCommitPort {
  readonly requiresStableOperationIdentity: boolean;
  createOperationIdentity(): string;
  commit(input: Readonly<{
    conversationId: string;
    operationId: string;
    caller: ConversationCommandCaller;
  }>): Promise<
    | Readonly<{ status: "cleared" }>
    | Readonly<{
        status: "busy";
        reason: "active-turn" | "pending-lifecycle";
      }>
    | Readonly<{ status: "not-found" }>
  >;
}

export type ConversationCommandCaller =
  | Readonly<{
      kind: "surface";
      surfacePrincipal: string;
      connectionId: string;
    }>
  | Readonly<{ kind: "host"; component: string }>;

export type ConversationAgentTurnIdentity =
  | Readonly<{
      kind: "existing";
      conversationId: string;
      exists: () => Promise<boolean>;
    }>
  | Readonly<{
      kind: "create";
      create: () => Promise<string>;
    }>;

const preparedAgentTurnIdentity = Symbol("prepared-agent-turn-identity");

export interface ConversationPreparedAgentTurnIdentity {
  readonly turnId: string;
  readonly [preparedAgentTurnIdentity]: true;
}

export interface ConversationAgentTurnExecutionPort {
  execute(input: Readonly<{
    conversationId: string;
    turnId: string;
  }>): Promise<void>;
  cancelPending(input: Readonly<{
    conversationId: string;
    turnId: string;
  }>): void;
  abort?(reason?: AbortReason): boolean;
  onAdmitted?(input: Readonly<{
    conversationId: string;
    turnId: string;
    runId?: string;
    status: "immediate" | "queued" | "replayed";
  }>): void;
}

export type ConversationAgentTurnInvocation =
  | Readonly<{ kind: "agent" }>
  | Readonly<{ kind: "perspectives"; question: string }>;

/** Absence is not rejection: a submitted command may still be in admission. */
export type ConversationInputReceipt =
  | Readonly<{ status: "unknown" }>
  | Readonly<{ status: "accepted"; conversationId: string; turnId: string; runId: string }>
  | Readonly<{ status: "rejected" }>;

export interface ConversationInputReceiptQuery {
  readonly kind: "input-receipt";
  readonly conversationId: string;
  readonly turnId: string;
  readonly caller: Extract<ConversationCommandCaller, { readonly kind: "surface" }>;
}

export interface ConversationAgentTurnAdmissionPort {
  readonly requiresStableTurnIdentity: boolean;
  createTurnIdentity(): string;
  queryReceipt(query: ConversationInputReceiptQuery): Promise<ConversationInputReceipt>;
  admit(input: Readonly<{
    identity: ConversationAgentTurnIdentity;
    input: UserTurnInput;
    turnId: string;
    observe?: boolean;
    source?: "interactive" | "channel";
    caller: Extract<ConversationCommandCaller, { readonly kind: "surface" }>;
    turnOrigin?: TurnOrigin;
    environment?: ExplicitEnvironmentSelection;
    invocation: ConversationAgentTurnInvocation;
    execution: ConversationAgentTurnExecutionPort;
    beforeDurableAdmit?: (
      input: Readonly<{ conversationId: string }>,
    ) => Promise<Readonly<{ shouldEnqueue: false; runId: string }> | undefined>;
  }>): Promise<
    | Readonly<{
        status: "immediate";
        conversationId: string;
        runId?: string;
        start: () => Promise<void>;
      }>
    | Readonly<{
        status: "queued" | "replayed";
        conversationId: string;
        runId?: string;
      }>
    | Readonly<{ status: "full"; conversationId: string }>
    | Readonly<{ status: "not-found"; conversationId: string }>
    | Readonly<{ status: "lifecycle-busy"; conversationId: string }>
  >;
}

/** 会话的创建用途：只为保存提交失败回执而新建时，在有用户内容之前不进会话导航。 */
export interface ConversationShellOptions {
  readonly createdFor?: "submission-receipt";
}

export interface ConversationAgentTurnIdentityPort {
  exists(conversationId: string): Promise<boolean>;
  create(): Promise<string>;
  ensure(conversationId: string, options?: ConversationShellOptions): Promise<void>;
  /**
   * 只为失败回执而建的会话的显现：耐久接纳之前记下显现意图（仍隐藏），接纳成功后显现，失败后撤销意图；
   * 中断留下的意图由宿主启动时按输入回执复核补齐。没有该机制的装配可省略。
   */
  beginReveal?(conversationId: string, intent: ConversationRevealIntent): Promise<boolean>;
  reveal?(conversationId: string): Promise<void>;
  abandonReveal?(conversationId: string, intent: ConversationRevealIntent): Promise<void>;
}

/**
 * 表面真正可用（输入准入已开放）之后的消息无关准备，由宿主装配给出：只登记开始、立即返回，不等待、可丢弃；
 * 发送一直开放，准备的所属、去重、换会话与关闭时的停止都归装配给出的实现。
 */
export interface ConversationAfterUsablePort {
  prepare(conversationId: string): void;
}

/**
 * Correctness mechanism behind Conversation identity and local storage-shell
 * lifecycle. The mechanism knows how to touch the durable stores, while the
 * application below owns which shell a product identity is allowed to create.
 */
export interface ConversationIdentityLifecycleMechanism
  extends ConversationAgentTurnIdentityPort {
  ensureTranscript(conversationId: string): Promise<void>;
  reveal(conversationId: string): Promise<void>;
  beginReveal(conversationId: string, intent: ConversationRevealIntent): Promise<boolean>;
  abandonReveal(conversationId: string, intent: ConversationRevealIntent): Promise<void>;
  listRevealIntents(): Promise<readonly { readonly conversationId: string; readonly intent: ConversationRevealIntent }[]>;
}

/** Finite Conversation application port consumed by Host-side collaborators. */
export interface ConversationIdentityLifecycleApplication {
  identityExists(conversationId: string): Promise<boolean>;
  createIdentity(): Promise<string>;
  ensureShell(conversationId: string, options?: ConversationShellOptions): Promise<void>;
  revealShell(conversationId: string): Promise<void>;
  /** 只为失败回执而建的会话：写入用户内容前记显现意图、失败后撤销（见 ConversationAgentTurnIdentityPort） */
  beginRevealShell(conversationId: string, intent: ConversationRevealIntent): Promise<boolean>;
  abandonRevealShell(conversationId: string, intent: ConversationRevealIntent): Promise<void>;
  /**
   * 宿主启动时补齐写入中断留下的显现意图：按意图的按键依据复核内容是否已耐久，是则显现、否则撤销；
   * 复核本身失败的保留到下次。只读等待复核的条目（有界）。
   */
  settleRevealIntents(durable: (conversationId: string, intent: ConversationRevealIntent) => Promise<boolean>): Promise<{ readonly revealed: number; readonly abandoned: number; readonly retained: number }>;
  initializeRuntimeStorage(conversationId: string): Promise<void>;
}

/**
 * Owns the scope-sensitive shell policy without exposing Repository,
 * Transcript, paths, or the physical directory implementation to consumers.
 */
export function createConversationIdentityLifecycleApplication(
  mechanism: ConversationIdentityLifecycleMechanism,
): ConversationIdentityLifecycleApplication {
  return Object.freeze({
    async identityExists(conversationId: string) {
      assertConversationIdentity(conversationId, "identity lifecycle query");
      return mechanism.exists(conversationId);
    },
    async createIdentity() {
      return mechanism.create();
    },
    async ensureShell(conversationId: string, options?: ConversationShellOptions) {
      assertConversationIdentity(conversationId, "identity lifecycle shell");
      await mechanism.ensure(conversationId, ...(options?.createdFor ? [{ createdFor: options.createdFor }] : []));
    },
    async revealShell(conversationId: string) {
      assertConversationIdentity(conversationId, "identity lifecycle reveal");
      await mechanism.reveal(conversationId);
    },
    async beginRevealShell(conversationId: string, intent: ConversationRevealIntent) {
      assertConversationIdentity(conversationId, "identity lifecycle reveal intent");
      return mechanism.beginReveal(conversationId, intent);
    },
    async abandonRevealShell(conversationId: string, intent: ConversationRevealIntent) {
      assertConversationIdentity(conversationId, "identity lifecycle reveal intent");
      await mechanism.abandonReveal(conversationId, intent);
    },
    async settleRevealIntents(durable: (conversationId: string, intent: ConversationRevealIntent) => Promise<boolean>) {
      let revealed = 0, abandoned = 0, retained = 0;
      for (const { conversationId, intent } of await mechanism.listRevealIntents()) {
        let present: boolean;
        try { present = await durable(conversationId, intent); }
        catch { retained++; continue; }
        if (present) { await mechanism.reveal(conversationId); revealed++; }
        else { await mechanism.abandonReveal(conversationId, intent); abandoned++; }
      }
      return Object.freeze({ revealed, abandoned, retained });
    },
    async initializeRuntimeStorage(conversationId: string) {
      assertConversationIdentity(conversationId, "runtime storage initialization");
      if (parseConversationId(conversationId).scope.kind === "workscene") {
        await mechanism.ensureTranscript(conversationId);
        return;
      }
      await mechanism.ensure(conversationId);
    },
  });
}

export type ConversationTaskListAction =
  | Readonly<{ kind: "add"; content: string }>
  | Readonly<{ kind: "done"; token: string }>;

export type ConversationTaskListMutationDecision =
  | Readonly<{
      outcome: "added";
      taskContent: string;
      next: TaskListState;
    }>
  | Readonly<{
      outcome: "completed";
      taskContent: string;
      next: TaskListState;
    }>
  | Readonly<{
      outcome: "invalid-add";
      token: string;
    }>
  | Readonly<{
      outcome: "invalid-done";
      token: string;
    }>
  | Readonly<{
      outcome: "not-found";
      token: string;
    }>
  | Readonly<{
      outcome: "already-completed";
      taskContent: string;
    }>;

/**
 * Owner/Correctness mechanism consumed by Conversation task-list use cases.
 * The callback is evaluated while the implementation holds its existing
 * per-conversation maintenance boundary; only the returned state is written.
 */
export interface ConversationTaskListPort {
  readonly requiresStableOperationIdentity: boolean;
  createOperationIdentity(): string;
  createTaskIdentity(input: Readonly<{
    conversationId: string;
    operationId: string;
    content: string;
  }>): string;
  read(conversationId: string): Promise<TaskListState | null>;
  maintain(input: Readonly<{
    conversationId: string;
    operationId: string;
    decide(current: TaskListState): ConversationTaskListMutationDecision;
  }>): Promise<
    | Readonly<{ status: "busy" }>
    | Readonly<{ status: "not-found" }>
    | Readonly<{
        status: "done";
        decision: ConversationTaskListMutationDecision;
        taskList: TaskListState;
      }>
  >;
}

/**
 * Finite Correctness port for the agent-facing task_list replacement command.
 * The adapter stages one Conversation mutation; it does not decide task
 * identities, replacement semantics or the user-visible result.
 */
export interface ConversationTaskListToolStagePort {
  stage(input: Readonly<{
    conversationId: string;
    operationId: string;
    taskList: TaskListState;
  }>): Promise<void>;
}

export interface ConversationTaskListToolItemDraft {
  readonly id?: string;
  readonly content: string;
  readonly status: TaskItem["status"];
}

export interface ConversationTaskListToolApplication {
  replace(input: Readonly<{
    conversationId: string;
    toolCallId?: string;
    items: readonly ConversationTaskListToolItemDraft[];
  }>): Promise<Readonly<{
    taskList: TaskListState;
    operationId: string;
  }>>;
}

/** Conversation-owned product decision for the agent-facing task_list tool. */
export class ConversationTaskListToolApplicationService
  implements ConversationTaskListToolApplication
{
  constructor(private readonly stagePort: ConversationTaskListToolStagePort) {}

  async replace(input: Readonly<{
    conversationId: string;
    toolCallId?: string;
    items: readonly ConversationTaskListToolItemDraft[];
  }>): Promise<Readonly<{
    taskList: TaskListState;
    operationId: string;
  }>> {
    if (typeof input.conversationId !== "string" || !input.conversationId) {
      throw new ConversationApplicationError(
        "invalid-input",
        "Task list updates require a conversation identity",
      );
    }
    if (typeof input.toolCallId !== "string" || !input.toolCallId.trim()) {
      throw new ConversationApplicationError(
        "invalid-input",
        "Task list updates require a durable tool call identity.",
        "task-list-operation-required",
      );
    }
    const taskList = freezeTaskListState({
      items: input.items.map((item, index) => ({
        id: item.id && item.id.length > 0
          ? item.id
          : `task-${protocolDigest("TaskListItem", 1, {
              operationId: input.toolCallId,
              index,
              content: item.content,
            }).slice(0, 20)}`,
        content: item.content,
        status: item.status,
      })),
    });
    const operationId = `task-list:${input.toolCallId}`;
    await this.stagePort.stage({
      conversationId: input.conversationId,
      operationId,
      taskList,
    });
    return Object.freeze({ taskList, operationId });
  }
}

export interface ConversationCompactMechanismOutcome {
  readonly runtimeModified: boolean;
  readonly windowApplied: boolean;
  readonly tokensBefore?: number;
  readonly tokensAfter?: number;
  readonly emergencyFloor?: Readonly<{
    droppedTurns: number;
    priorContext: EmergencyFloorPriorContext;
    error: string;
  }>;
  /** 摘要失败且未达风险线：窗口未改动，只带回失败原因 */
  readonly failure?: Readonly<{ error: string }>;
}

/** Owner/runtime mechanisms consumed by the Conversation compact use case. */
export interface ConversationCompactPort {
  compactExisting(conversationId: string): Promise<
    | Readonly<{
        status: "done";
        outcome: ConversationCompactMechanismOutcome;
      }>
    | Readonly<{
        status: "busy" | "not-found" | "unsupported" | "unavailable";
      }>
  >;
}

export interface ConversationSubAgentUsage {
  readonly index: number;
  readonly description: string;
  readonly tokens: number;
  readonly toolUses: number;
  readonly durationMs?: number;
  readonly subId?: string;
  readonly status: "succeeded" | "failed" | "aborted";
}

export interface ConversationContextBudgetMechanismOutcome {
  readonly budget: ContextBudget;
  readonly turnCount: number;
  readonly calibrationFactor: number;
}

export interface ConversationUsageMechanismOutcome
  extends ConversationContextBudgetMechanismOutcome {
  readonly subUsages: readonly ConversationSubAgentUsage[];
}

/** Owner/runtime mechanisms consumed by the two Conversation usage queries. */
export interface ConversationUsageProjectionPort {
  inspectContextBudgetExisting(conversationId: string): Promise<
    | Readonly<{
        status: "done";
        outcome: ConversationContextBudgetMechanismOutcome;
      }>
    | Readonly<{ status: "not-found" | "unsupported" | "unavailable" }>
  >;
  inspectUsageExisting(conversationId: string): Promise<
    | Readonly<{
        status: "done";
        outcome: ConversationUsageMechanismOutcome;
      }>
    | Readonly<{ status: "not-found" | "unsupported" | "unavailable" }>
  >;
}

export type ConversationSecurityContextId =
  | Readonly<{ kind: "main" }>
  | Readonly<{ kind: "workspace"; hash: string }>
  | Readonly<{ kind: "scene"; sceneId: string }>;

export type ConversationSecurityMatchSpec =
  | Readonly<{ type: "command"; pattern: string; flags?: string }>
  | Readonly<{ type: "command_prefix"; prefixes: readonly string[] }>
  | Readonly<{
      type: "path";
      paths: readonly string[];
      access: "read" | "write" | "any";
    }>
  | Readonly<{
      type: "network";
      hosts?: readonly string[];
      ports?: readonly number[];
      direction?: "inbound" | "outbound";
    }>
  | Readonly<{ type: "env_var"; names: readonly string[] }>
  | Readonly<{ type: "tool"; tools: readonly string[] }>
  | Readonly<{ type: "interpreter"; languages: readonly string[] }>
  | Readonly<{
      type: "composite";
      op: "and" | "or" | "not";
      specs: readonly ConversationSecurityMatchSpec[];
    }>;

export interface ConversationSecurityPermissionRule {
  readonly id: string;
  readonly pattern: Readonly<{ tool: string; argument: string }>;
  readonly decision: "allow" | "deny";
  readonly scope: "session" | "context" | "global" | "builtin";
  readonly createdAt: number;
  readonly lastMatchedAt: number;
  readonly matchCount: number;
  readonly contextId?: ConversationSecurityContextId;
  readonly contextPath?: string;
  readonly contributors?: readonly Readonly<{
    origin: "user" | "steward";
    timestamp: number;
  }>[];
}

export interface ConversationSecurityBuiltinRule {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly enabled: boolean;
  readonly match: ConversationSecurityMatchSpec;
  readonly action: "block" | "confirm" | "audit";
  readonly bypassImmune: boolean;
  readonly severity: "low" | "medium" | "high" | "critical";
  readonly category:
    | "data_exfiltration"
    | "privilege_escalation"
    | "code_injection"
    | "path_traversal"
    | "env_manipulation"
    | "network_abuse"
    | "destructive_operation"
    | "prompt_injection"
    | "supply_chain";
  readonly source: "builtin" | "project" | "user" | "community";
  readonly message: string;
  readonly suggestion?: string;
}

export interface ConversationSecurityResult {
  readonly contextId: ConversationSecurityContextId;
  readonly workspacePath: string | null;
  readonly permissionRules: readonly ConversationSecurityPermissionRule[];
  readonly builtinRules: readonly ConversationSecurityBuiltinRule[];
  readonly rateLimits: readonly Readonly<{
    key: string;
    used: number;
    limit: number;
  }>[];
  readonly confirmations: readonly Readonly<{
    key: string;
    count: number;
    highestRisk: "low" | "medium" | "high" | "critical";
  }>[];
  /**
   * 本次展示的授权口径：有正在执行的运行时，为该运行由已验签清单推导的实际范围与它冻结的
   * 权限快照；否则为对话默认概览（上面的 contextId/permissionRules），不代表某次运行。
   */
  readonly scope?:
    | Readonly<{ kind: "default" }>
    | Readonly<{
        kind: "run";
        runId: string;
        contextId: ConversationSecurityContextId;
        permissionRules: readonly ConversationSecurityPermissionRule[];
      }>;
}

/** Security/Owner mechanism consumed by the Conversation security query. */
export interface ConversationSecurityProjectionPort {
  inspectSecurityExisting(conversationId: string): Promise<
    | Readonly<{
        status: "done";
        snapshot: ConversationSecurityResult;
      }>
    | Readonly<{ status: "not-found" | "unsupported" | "unavailable" }>
  >;
}

export type ConversationAdoptionReviewProjection =
  | Readonly<{
      status: "ready";
      mergedConversationCount: number;
      appliedRuleCount: number;
      pendingScheduleCount: number;
      pendingRuleCount: number;
      message: string;
    }>
  | Readonly<{
      status: "retry";
      mergedConversationCount: number;
      pendingScheduleCount: number;
      pendingRuleCount: number;
      message: string;
    }>;

/** Owner/recovery mechanisms consumed by the Conversation resume command. */
export interface ConversationResumePort {
  restoreIdentity(
    conversationId: string,
  ): Promise<ConversationDirectoryRecord | null>;
  recoverDependentLifecycle(conversationId: string): Promise<void>;
  reviewAdoption?(
    input: Readonly<{
      conversationId: string;
      caller: ConversationCommandCaller;
    }>,
  ): Promise<ConversationAdoptionReviewProjection | undefined>;
}

/** Correctness boundary used by the delete application command. */
export interface ConversationDeleteCommitPort {
  readonly requiresStableOperationIdentity: boolean;
  createOperationIdentity(): string;
  commit(input: Readonly<{
    conversationId: string;
    operationId: string;
    caller: ConversationCommandCaller;
  }>): Promise<
    | Readonly<{ status: "deleted" }>
    | Readonly<{
        status: "busy";
        reason: "active-turn" | "pending-lifecycle";
      }>
    | Readonly<{ status: "not-found" }>
  >;
}

/** Owner/storage and cross-domain mechanisms required by delete projection. */
export interface ConversationDeleteProjectionPort {
  deleteRuntimeAndStorage(input: Readonly<{
    conversationId: string;
    deletionAlreadyCommitted: boolean;
    onDeleted: () => void;
  }>): Promise<"deleted" | "busy" | "not-found">;
  cancelDependentLifecycle?(conversationId: string): Promise<void>;
  removeDependentData?(conversationId: string): Promise<void>;
}

export type ConversationUncertainResolutionDecision =
  | "user-verified-writer-stopped"
  | "user-verified-side-effects"
  | "user-abandoned"
  | "user-retry-acknowledged";

export interface ConversationCancellationProjection {
  readonly matchedDurableRuns: number;
  readonly abortedInFlight: boolean;
  readonly cancelledPending: number;
  /** True only when the mechanism durably owns the user-visible response. */
  readonly authoritativeResponse?: boolean;
  readonly dependentLifecycleIngressId?: string;
  readonly receivedPending?: true;
  /** 指定的运行在取消到达之前已按权威事实终结：无需再取消，不连带取消依赖它的工作。 */
  readonly finished?: true;
}

/** Opaque finite effect reference; only the Correctness adapter owns its target. */
export abstract class ConversationCancellationResponseEffect {
  readonly kind = "authoritative-response" as const;

  protected constructor() {}
}

export interface ConversationUncertainResolutionResult {
  readonly state: "uncertain" | "queued" | "cancelled" | "failed";
  readonly factDigest: string;
}

declare const CONVERSATION_RESOLUTION_FENCE: unique symbol;
/** Opaque owner-generation fence; only a Correctness binding may encode or inspect it. */
export type ConversationResolutionFence = string & {
  readonly [CONVERSATION_RESOLUTION_FENCE]: "conversation-resolution-fence";
};

/** Owner/Authority mechanisms consumed by the Conversation run-control use cases. */
export interface ConversationRunControlPort {
  readonly requiresStableCancellationIdentity: boolean;
  readonly requiresAuthoritativeRunIdentity: boolean;
  readonly emptyCancellationIsSuccess: boolean;
  createCancellationIdentity(): string;
  cancel(input: Readonly<{
    conversationId: string;
    operationId: string;
    runId?: string;
    caller: ConversationCommandCaller;
    occurredAt: number;
    response?: ConversationCancellationResponseEffect;
  }>): Promise<ConversationCancellationProjection>;
  settleDependentCancellation?(input: Readonly<{
    conversationId: string;
    ingressId: string;
  }>): Promise<void>;
  recoverDependentCancellation?(conversationId: string): Promise<void>;
  resolveUncertain(input: Readonly<{
    conversationId: string;
    runId: string;
    operationId: string;
    resolutionFence: ConversationResolutionFence;
    openFactDigest: string;
    decision: ConversationUncertainResolutionDecision;
    caller: ConversationCommandCaller;
  }>): Promise<ConversationUncertainResolutionResult>;
}

/** Read-only external facts used to decorate the durable directory. */
export interface ConversationRuntimeProjectionReader {
  read(conversationId: string): ConversationRuntimeProjection | undefined;
}

/** Advancement remains a separate domain; Conversation only consumes its projection. */
export interface ConversationAdvancementProjectionReader {
  read(
    conversationId: string,
  ): Promise<ConversationAdvancementProjection | undefined>;
  /** 其中读取推进状态须先等待准备的会话；列表不为它们等待，只如实标为准备中。 */
  preparing?(conversationIds: readonly string[]): Promise<ReadonlySet<string>>;
}

export type ConversationDirectoryQuery =
  | ConversationInputReceiptQuery
  | Readonly<{ kind: "list"; page?: ConversationDirectoryPageRequest }>
  | Readonly<{
      kind: "identity-exists";
      conversationId: string;
    }>
  | Readonly<{
      kind: "task-list";
      conversationId: string;
    }>
  | Readonly<{
      kind: "history";
      conversationId: string;
      limit?: number;
      before?: ConversationHistoryCursor;
    }>
  | Readonly<{
      kind: "context-budget";
      conversationId: string;
    }>
  | Readonly<{
      kind: "usage";
      conversationId: string;
    }>
  | Readonly<{
      kind: "security";
      conversationId: string;
    }>;

export type ConversationDirectoryCommand =
  | Readonly<{ kind: "create" }>
  | Readonly<{
      kind: "ensure-shell";
      conversationId: string;
      /** 只在为保存失败回执而新建身份时传 */
      createdFor?: "submission-receipt";
    }>
  | Readonly<{
      kind: "resume";
      conversationId: string;
      caller: ConversationCommandCaller;
    }>
  | Readonly<{
      kind: "rename";
      conversationId: string;
      name: string;
    }>
  | Readonly<{
      kind: "clear";
      conversationId: string;
      operationId?: string;
      caller: ConversationCommandCaller;
    }>
  | Readonly<{
      kind: "delete";
      conversationId: string;
      operationId?: string;
      caller: ConversationCommandCaller;
    }>
  | Readonly<{
      kind: "abort";
      conversationId: string;
      operationId?: string;
      runId?: string;
      caller: ConversationCommandCaller;
      response?: ConversationCancellationResponseEffect;
    }>
  | Readonly<{
      kind: "resolve-uncertain";
      conversationId: string;
      runId: string;
      operationId: string;
      resolutionFence: ConversationResolutionFence;
      openFactDigest: string;
      decision: ConversationUncertainResolutionDecision;
      caller: ConversationCommandCaller;
    }>
  | Readonly<{
      kind: "prepare-agent-turn-identity";
      turnId?: unknown;
      identitySource: "provided" | "legacy-generated";
      caller: ConversationCommandCaller;
    }>
  | Readonly<{
      kind: "prepare-after-usable";
      conversationId: string;
      caller: ConversationCommandCaller;
    }>
  | Readonly<{
      kind: "admit-agent-turn";
      /** 通信仅发送消息，不订阅或切换接收方界面。默认保留交互入口的订阅。 */
      observe?: boolean;
      conversationId?: string;
      preallocatedConversationId?: string;
      input: UserTurnInput;
      turnIdentity: ConversationPreparedAgentTurnIdentity;
      source?: "interactive" | "channel";
      caller: ConversationCommandCaller;
      turnOrigin?: TurnOrigin;
      environment?: ExplicitEnvironmentSelection;
      execution: ConversationAgentTurnExecutionPort;
    }>
  | Readonly<{
      kind: "admit-perspective-turn";
      conversationId?: string;
      preallocatedConversationId?: string;
      input: UserTurnInput;
      question: string;
      turnIdentity: ConversationPreparedAgentTurnIdentity;
      source?: "interactive" | "channel";
      caller: ConversationCommandCaller;
      turnOrigin?: TurnOrigin;
      environment?: ExplicitEnvironmentSelection;
      observer: ConversationPerspectivesTurnObserver;
    }>
  | Readonly<{
      kind: "update-task-list";
      conversationId: string;
      action: ConversationTaskListAction;
      operationId?: string;
    }>
  | Readonly<{
      kind: "compact";
      conversationId: string;
    }>;

export interface ConversationCreatedResult {
  readonly conversationId: string;
  readonly name: string;
}

export interface ConversationIdentityExistsResult {
  readonly exists: boolean;
}

export interface ConversationShellEnsuredResult {
  readonly conversationId: string;
}

export interface ConversationResumeResult {
  readonly conversationId: string;
  readonly name: string;
  readonly active: boolean;
  readonly busy: boolean;
  readonly advancement?: ConversationAdvancementProjection;
  readonly adoptionReview?: ConversationAdoptionReviewProjection;
}

export interface ConversationRenamedFact {
  readonly kind: "conversation-renamed";
  readonly conversationId: string;
  readonly name: string;
}

export interface ConversationRenamedResult {
  readonly conversationId: string;
  readonly name: string;
  readonly fact: ConversationRenamedFact;
}

export interface ConversationClearedFact {
  readonly kind: "conversation-cleared";
  readonly conversationId: string;
  readonly operationId: string;
}

export interface ConversationClearedResult {
  readonly cleared: true;
  readonly fact: ConversationClearedFact;
}

export interface ConversationDeletedFact {
  readonly kind: "conversation-deleted";
  readonly conversationId: string;
  readonly operationId: string;
}

export interface ConversationDeletedResult {
  readonly deleted: true;
  readonly fact: ConversationDeletedFact;
}

export type ConversationAbortedResult = {
  readonly cancelled: true;
  readonly feedback:
    | Readonly<{ kind: "authoritative" }>
    | Readonly<{ kind: "in-flight" }>
    | Readonly<{ kind: "pending"; count: number }>
    | Readonly<{ kind: "idle" }>;
} | Readonly<{ cancelled: false; feedback: Readonly<{ kind: "received" }> | Readonly<{ kind: "finished" }> }>;

export interface ConversationAgentTurnAdmissionResult {
  readonly conversationId: string;
  readonly turnId: string;
  readonly runId?: string;
  readonly status: "immediate" | "queued" | "replayed";
}

export interface ConversationTaskListView {
  readonly taskList: TaskListState | null;
}

export interface ConversationTaskListChangedFact {
  readonly kind: "conversation-task-list-changed";
  readonly conversationId: string;
  readonly taskList: TaskListState;
}

export interface ConversationTaskListUpdateResult {
  readonly ok: boolean;
  readonly message: string;
  readonly taskList: TaskListState;
}

export interface ConversationTaskListUpdateOutcome {
  readonly result: ConversationTaskListUpdateResult;
  readonly fact?: ConversationTaskListChangedFact;
}

export interface ConversationCompactResult {
  readonly modified: boolean;
  readonly tokensBefore?: number;
  readonly tokensAfter?: number;
  readonly emergencyFloor?: Readonly<{
    droppedTurns: number;
    priorContext: EmergencyFloorPriorContext;
    error: string;
  }>;
  /** 摘要失败且未达风险线：窗口未改动，只带回失败原因 */
  readonly failure?: Readonly<{ error: string }>;
}

export interface ConversationContextBudgetResult {
  readonly budget: ContextBudget;
  readonly turnCount: number;
  readonly calibrationFactor: number;
}

export interface ConversationUsageResult extends ConversationContextBudgetResult {
  readonly subUsages: readonly ConversationSubAgentUsage[];
}

export type ConversationLifecycleFact =
  | ConversationClearedFact
  | ConversationDeletedFact;

export interface CommittedConversationLifecyclePendingInfo {
  readonly stage: "committed-projection-pending";
  readonly mutation: "clear" | "delete";
  readonly conversationId: string;
  readonly operationId: string;
}

export class ConversationCommittedLifecyclePendingError extends Error {
  readonly pending: CommittedConversationLifecyclePendingInfo;

  constructor(
    pending: CommittedConversationLifecyclePendingInfo,
    cause: unknown,
  ) {
    const baseMessage =
      cause instanceof Error && cause.message
        ? cause.message
        : String(cause ?? "Conversation lifecycle projection is pending");
    super(baseMessage, { cause });
    this.name = "ConversationCommittedLifecyclePendingError";
    this.pending = Object.freeze({
      stage: "committed-projection-pending",
      mutation: pending.mutation,
      conversationId: pending.conversationId,
      operationId: pending.operationId,
    });
  }
}

export async function runCommittedConversationLifecycleProjection<T>(
  pending: Readonly<{
    mutation: "clear" | "delete";
    conversationId: string;
    operationId: string;
  }>,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ConversationCommittedLifecyclePendingError) {
      throw error;
    }
    throw new ConversationCommittedLifecyclePendingError(
      {
        stage: "committed-projection-pending",
        mutation: pending.mutation,
        conversationId: pending.conversationId,
        operationId: pending.operationId,
      },
      error,
    );
  }
}

export class ConversationApplicationError extends Error {
  constructor(
    readonly code: "invalid-input" | "not-found" | "busy" | "unsupported",
    message: string,
    readonly reason?:
      | "active-turn"
      | "pending-lifecycle"
      | "abort-run-without-operation"
      | "abort-operation-required"
      | "abort-run-required"
      | "control-identity-invalid"
      | "uncertain-resolution-invalid"
      | "surface-caller-invalid"
      | "turn-identity-required"
      | "turn-identity-invalid"
      | "turn-conversation-not-found"
      | "turn-queue-full"
      | "turn-lifecycle-busy"
      | "perspectives-unavailable"
      | "task-list-operation-required"
      | "task-list-operation-invalid"
      | "task-list-assignment-required"
      | "task-list-conversation-not-found"
      | "task-list-busy"
      | "compact-conversation-not-found"
      | "compact-busy"
      | "compact-unsupported"
      | "compact-unavailable"
      | "context-budget-conversation-not-found"
      | "context-budget-unsupported"
      | "context-budget-unavailable"
      | "usage-conversation-not-found"
      | "usage-unsupported"
      | "usage-unavailable"
      | "security-conversation-not-found"
      | "security-unsupported"
      | "security-unavailable",
  ) {
    super(message);
    this.name = "ConversationApplicationError";
  }
}

export interface ConversationDirectoryApplication {
  queryInputReceipt(query: ConversationInputReceiptQuery): Promise<ConversationInputReceipt>;
  queryList(page?: ConversationDirectoryPageRequest): Promise<ConversationDirectoryView>;
  queryIdentityExists(
    query: Extract<
      ConversationDirectoryQuery,
      { readonly kind: "identity-exists" }
    >,
  ): Promise<ConversationIdentityExistsResult>;
  queryTaskList(
    query: Extract<ConversationDirectoryQuery, { readonly kind: "task-list" }>,
  ): Promise<ConversationTaskListView>;
  queryHistory(
    query: Extract<ConversationDirectoryQuery, { readonly kind: "history" }>,
  ): Promise<ConversationHistoryPage>;
  queryContextBudget(
    query: Extract<
      ConversationDirectoryQuery,
      { readonly kind: "context-budget" }
    >,
  ): Promise<ConversationContextBudgetResult>;
  queryUsage(
    query: Extract<ConversationDirectoryQuery, { readonly kind: "usage" }>,
  ): Promise<ConversationUsageResult>;
  querySecurity(
    query: Extract<ConversationDirectoryQuery, { readonly kind: "security" }>,
  ): Promise<ConversationSecurityResult>;
  create(): Promise<ConversationCreatedResult>;
  ensureShell(
    command: Extract<
      ConversationDirectoryCommand,
      { readonly kind: "ensure-shell" }
    >,
  ): Promise<ConversationShellEnsuredResult>;
  resume(
    command: Extract<ConversationDirectoryCommand, { readonly kind: "resume" }>,
  ): Promise<ConversationResumeResult>;
  rename(
    command: Extract<ConversationDirectoryCommand, { readonly kind: "rename" }>,
  ): Promise<ConversationRenamedResult>;
  clear(
    command: Extract<ConversationDirectoryCommand, { readonly kind: "clear" }>,
  ): Promise<ConversationClearedResult>;
  delete(
    command: Extract<ConversationDirectoryCommand, { readonly kind: "delete" }>,
  ): Promise<ConversationDeletedResult>;
  abort(
    command: Extract<ConversationDirectoryCommand, { readonly kind: "abort" }>,
  ): Promise<ConversationAbortedResult>;
  resolveUncertain(
    command: Extract<
      ConversationDirectoryCommand,
      { readonly kind: "resolve-uncertain" }
    >,
  ): Promise<ConversationUncertainResolutionResult>;
  prepareAgentTurnIdentity(
    command: Extract<
      ConversationDirectoryCommand,
      { readonly kind: "prepare-agent-turn-identity" }
    >,
  ): ConversationPreparedAgentTurnIdentity;
  prepareAfterUsable(
    command: Extract<
      ConversationDirectoryCommand,
      { readonly kind: "prepare-after-usable" }
    >,
  ): null;
  admitAgentTurn(
    command: Extract<
      ConversationDirectoryCommand,
      { readonly kind: "admit-agent-turn" }
    >,
  ): Promise<ConversationAgentTurnAdmissionResult>;
  admitPerspectiveTurn(
    command: Extract<
      ConversationDirectoryCommand,
      { readonly kind: "admit-perspective-turn" }
    >,
  ): Promise<ConversationAgentTurnAdmissionResult>;
  updateTaskList(
    command: Extract<
      ConversationDirectoryCommand,
      { readonly kind: "update-task-list" }
    >,
  ): Promise<ConversationTaskListUpdateOutcome>;
  compact(
    command: Extract<
      ConversationDirectoryCommand,
      { readonly kind: "compact" }
    >,
  ): Promise<ConversationCompactResult>;
}

const HISTORY_DEFAULT_LIMIT = 20;
const HISTORY_MAX_LIMIT = 200;

function orderDurableConversationRecords(
  records: readonly ConversationDirectoryRecord[],
): ConversationDirectoryRecord[] {
  return [...records].sort(
    (left, right) =>
      new Date(right.lastActiveAt).getTime() -
      new Date(left.lastActiveAt).getTime(),
  );
}

export class ConversationDirectoryApplicationService
  implements ConversationDirectoryApplication
{
  constructor(
    private readonly input: Readonly<{
      storage: ConversationDirectoryStorage;
      runtime?: ConversationRuntimeProjectionReader;
      advancement?: ConversationAdvancementProjectionReader;
      availability?: ConversationAvailability;
      resume?: ConversationResumePort;
      clear?: ConversationClearCommitPort;
      delete?: ConversationDeleteCommitPort;
      runControl?: ConversationRunControlPort;
      agentTurns?: ConversationAgentTurnAdmissionPort;
      agentTurnIdentity?: ConversationAgentTurnIdentityPort;
      afterUsable?: ConversationAfterUsablePort;
      perspectives?: ConversationPerspectivesApplication;
      taskLists?: ConversationTaskListPort;
      compact?: ConversationCompactPort;
      usage?: ConversationUsageProjectionPort;
      security?: ConversationSecurityProjectionPort;
      clock?: () => number;
    }>,
  ) {}

  async queryList(page?: ConversationDirectoryPageRequest): Promise<ConversationDirectoryView> {
    if (page) assertDirectoryPage(page);
    let result: { records: readonly ConversationDirectoryRecord[]; next?: ConversationDirectoryCursor };
    if (page && this.input.storage.listPage) result = await this.input.storage.listPage(page);
    else {
      const all = await this.input.storage.list();
      if (page) { const collector = new ConversationDirectoryPageCollector<ConversationDirectoryRecord>(page); for (const item of all) collector.add(item); result = collector.result(); }
      else result = { records: orderDurableConversationRecords(all) };
    }
    const records = result.records;
    // 显示目录不做历史工作：推进状态尚需准备的会话不在这里等待。
    const preparing = records.length && this.input.advancement?.preparing
      ? await this.input.advancement.preparing(records.map((record) => record.conversationId))
      : new Set<string>();
    const conversations = await Promise.all(
      records.map(async (record): Promise<ConversationDirectoryEntry> => {
        const runtime = this.input.runtime?.read(record.conversationId);
        const advancementPreparing = preparing.has(record.conversationId);
        const advancement = advancementPreparing ? undefined : await this.input.advancement?.read(
          record.conversationId,
        );
        return Object.freeze({
          ...record,
          lastActiveAt: runtime?.lastActiveAt ?? record.lastActiveAt,
          active: runtime?.active ?? false,
          busy: runtime?.busy ?? false,
          observerCount: runtime?.observerCount ?? 0,
          pendingCount: runtime?.pendingCount ?? 0,
          ...(advancement ? { advancement } : {}),
          ...(advancementPreparing ? { advancementPreparing: true as const } : {}),
        });
      }),
    );
    return Object.freeze({
      conversations: Object.freeze(conversations),
      ...(result.next ? { next: result.next } : {}),
      ...(this.input.availability
        ? { availability: this.input.availability }
        : {}),
    });
  }

  async queryInputReceipt(query: ConversationInputReceiptQuery): Promise<ConversationInputReceipt> {
    assertConversationControlCaller(query.caller);
    assertConversationIdentity(query.conversationId, "input receipt");
    if (!isProtocolIdentifier(query.turnId)) throw new ConversationApplicationError("invalid-input", "Invalid input receipt identity");
    if (!this.input.agentTurns) throw new Error("Conversation agent-turn application is not assembled");
    return this.input.agentTurns.queryReceipt(query);
  }

  async queryIdentityExists(
    query: Extract<
      ConversationDirectoryQuery,
      { readonly kind: "identity-exists" }
    >,
  ): Promise<ConversationIdentityExistsResult> {
    assertConversationIdentity(query.conversationId, "identity query");
    const identity = this.input.agentTurnIdentity;
    if (!identity) {
      throw new Error("Conversation identity application is not assembled");
    }
    return Object.freeze({
      exists: await identity.exists(query.conversationId),
    });
  }

  async queryTaskList(
    query: Extract<ConversationDirectoryQuery, { readonly kind: "task-list" }>,
  ): Promise<ConversationTaskListView> {
    if (
      typeof query.conversationId !== "string" ||
      query.conversationId.trim().length === 0
    ) {
      throw new ConversationApplicationError(
        "invalid-input",
        "Conversation task-list query requires a conversation id",
      );
    }
    const port = this.input.taskLists;
    if (!port) {
      throw new Error("Conversation task-list application is not assembled");
    }
    const taskList = await port.read(query.conversationId);
    return Object.freeze({
      taskList: taskList ? freezeTaskListState(taskList) : null,
    });
  }

  async queryHistory(
    query: Extract<ConversationDirectoryQuery, { readonly kind: "history" }>,
  ): Promise<ConversationHistoryPage> {
    if (typeof query.conversationId !== "string") {
      throw new ConversationApplicationError(
        "invalid-input",
        "Conversation history requires a conversation id",
      );
    }
    if (
      query.limit !== undefined &&
      (!Number.isInteger(query.limit) || query.limit < 1)
    ) {
      throw new ConversationApplicationError(
        "invalid-input",
        "Conversation history limit must be a positive integer",
      );
    }
    if (
      query.before !== undefined &&
      (typeof query.before.shardId !== "string" ||
        !Number.isInteger(query.before.runIndex))
    ) {
      throw new ConversationApplicationError(
        "invalid-input",
        "Conversation history cursor is invalid",
      );
    }
    return this.input.storage.readHistory(query.conversationId, {
      limit: Math.min(query.limit ?? HISTORY_DEFAULT_LIMIT, HISTORY_MAX_LIMIT),
      ...(query.before ? { before: query.before } : {}),
    });
  }

  async queryContextBudget(
    query: Extract<
      ConversationDirectoryQuery,
      { readonly kind: "context-budget" }
    >,
  ): Promise<ConversationContextBudgetResult> {
    assertConversationInspectionQueryIdentity(query.conversationId, "context budget");
    const port = this.input.usage;
    if (!port) {
      throw new Error("Conversation usage application is not assembled");
    }
    const inspected = await port.inspectContextBudgetExisting(
      query.conversationId,
    );
    if (inspected.status !== "done") {
      throwConversationUsageInspectionError(
        "context-budget",
        query.conversationId,
        inspected.status,
      );
    }
    return freezeConversationContextBudgetResult(inspected.outcome);
  }

  async queryUsage(
    query: Extract<ConversationDirectoryQuery, { readonly kind: "usage" }>,
  ): Promise<ConversationUsageResult> {
    assertConversationInspectionQueryIdentity(query.conversationId, "usage");
    const port = this.input.usage;
    if (!port) {
      throw new Error("Conversation usage application is not assembled");
    }
    const inspected = await port.inspectUsageExisting(query.conversationId);
    if (inspected.status !== "done") {
      throwConversationUsageInspectionError(
        "usage",
        query.conversationId,
        inspected.status,
      );
    }
    return Object.freeze({
      ...freezeConversationContextBudgetResult(inspected.outcome),
      subUsages: Object.freeze(
        inspected.outcome.subUsages.map((usage) =>
          Object.freeze({
            index: usage.index,
            description: usage.description,
            tokens: usage.tokens,
            toolUses: usage.toolUses,
            ...(usage.durationMs !== undefined
              ? { durationMs: usage.durationMs }
              : {}),
            ...(usage.subId !== undefined ? { subId: usage.subId } : {}),
            status: usage.status,
          }),
        ),
      ),
    });
  }

  async querySecurity(
    query: Extract<ConversationDirectoryQuery, { readonly kind: "security" }>,
  ): Promise<ConversationSecurityResult> {
    assertConversationInspectionQueryIdentity(query.conversationId, "security");
    const port = this.input.security;
    if (!port) {
      throw new Error("Conversation security application is not assembled");
    }
    const inspected = await port.inspectSecurityExisting(query.conversationId);
    if (inspected.status !== "done") {
      throwConversationSecurityInspectionError(
        query.conversationId,
        inspected.status,
      );
    }
    return freezeConversationSecurityResult(inspected.snapshot);
  }

  async create(): Promise<ConversationCreatedResult> {
    const created = await this.input.storage.create();
    return Object.freeze({
      conversationId: created.conversationId,
      name: created.name,
    });
  }

  async ensureShell(
    command: Extract<
      ConversationDirectoryCommand,
      { readonly kind: "ensure-shell" }
    >,
  ): Promise<ConversationShellEnsuredResult> {
    assertConversationIdentity(command.conversationId, "shell command");
    if (command.createdFor !== undefined && command.createdFor !== "submission-receipt") {
      throw new ConversationApplicationError("invalid-input", "Conversation shell purpose is invalid");
    }
    const identity = this.input.agentTurnIdentity;
    if (!identity) {
      throw new Error("Conversation identity application is not assembled");
    }
    await identity.ensure(command.conversationId, ...(command.createdFor ? [{ createdFor: command.createdFor }] : []));
    return Object.freeze({ conversationId: command.conversationId });
  }

  async resume(
    command: Extract<ConversationDirectoryCommand, { readonly kind: "resume" }>,
  ): Promise<ConversationResumeResult> {
    if (
      typeof command.conversationId !== "string" ||
      command.conversationId.trim().length === 0
    ) {
      throw new ConversationApplicationError(
        "invalid-input",
        "Conversation resume requires a conversation id",
      );
    }
    const port = this.input.resume;
    if (!port) {
      throw new Error("Conversation resume application is not assembled");
    }
    const restored = await port.restoreIdentity(command.conversationId);
    if (!restored) {
      throw new ConversationApplicationError(
        "not-found",
        `Conversation not found: ${command.conversationId}`,
      );
    }
    await port.recoverDependentLifecycle(command.conversationId);
    const runtime = this.input.runtime?.read(command.conversationId);
    const adoptionReview = await port.reviewAdoption?.({
      conversationId: command.conversationId,
      caller: command.caller,
    });
    const advancement = await this.input.advancement?.read(
      command.conversationId,
    );
    return Object.freeze({
      conversationId: command.conversationId,
      name: restored.name,
      active: runtime?.active ?? false,
      busy: runtime?.busy ?? false,
      ...(advancement ? { advancement } : {}),
      ...(adoptionReview
        ? { adoptionReview: freezeConversationAdoptionReview(adoptionReview) }
        : {}),
    });
  }

  async rename(
    command: Extract<ConversationDirectoryCommand, { readonly kind: "rename" }>,
  ): Promise<ConversationRenamedResult> {
    if (typeof command.conversationId !== "string") {
      throw new ConversationApplicationError(
        "invalid-input",
        "Conversation rename requires a conversation id",
      );
    }
    if (typeof command.name !== "string" || command.name.trim().length === 0) {
      throw new ConversationApplicationError(
        "invalid-input",
        "Conversation name must be non-empty",
      );
    }
    const renamed = await this.input.storage.rename(
      command.conversationId,
      command.name.trim(),
    );
    if (!renamed) {
      throw new ConversationApplicationError(
        "not-found",
        `Conversation not found: ${command.conversationId}`,
      );
    }
    const fact = Object.freeze({
      kind: "conversation-renamed" as const,
      conversationId: command.conversationId,
      name: renamed.name,
    });
    return Object.freeze({
      conversationId: command.conversationId,
      name: renamed.name,
      fact,
    });
  }

  async clear(
    command: Extract<ConversationDirectoryCommand, { readonly kind: "clear" }>,
  ): Promise<ConversationClearedResult> {
    if (typeof command.conversationId !== "string") {
      throw new ConversationApplicationError(
        "invalid-input",
        "Conversation clear requires a conversation id",
      );
    }
    const port = this.input.clear;
    if (!port) {
      throw new Error("Conversation clear application is not assembled");
    }
    let operationId = command.operationId;
    if (operationId === undefined) {
      if (port.requiresStableOperationIdentity) {
        throw new ConversationApplicationError(
          "invalid-input",
          "Conversation clear requires a stable operation identity",
        );
      }
      operationId = port.createOperationIdentity();
    }
    if (!isProtocolIdentifier(operationId) || operationId.trim().length === 0) {
      throw new ConversationApplicationError(
        "invalid-input",
        "Conversation clear operation identity is invalid",
      );
    }
    const outcome = await port.commit({
      conversationId: command.conversationId,
      operationId,
      caller: command.caller,
    });
    if (outcome.status === "busy") {
      throw new ConversationApplicationError(
        "busy",
        outcome.reason === "pending-lifecycle"
          ? "Conversation has an in-flight or pending lifecycle operation; retry before clearing"
          : "Conversation has an in-flight turn; abort it before clearing",
        outcome.reason,
      );
    }
    if (outcome.status === "not-found") {
      throw new ConversationApplicationError(
        "not-found",
        `Conversation not found: ${command.conversationId}`,
      );
    }
    return Object.freeze({
      cleared: true as const,
      fact: conversationClearedFact(command.conversationId, operationId),
    });
  }

  async delete(
    command: Extract<ConversationDirectoryCommand, { readonly kind: "delete" }>,
  ): Promise<ConversationDeletedResult> {
    if (typeof command.conversationId !== "string") {
      throw new ConversationApplicationError(
        "invalid-input",
        "Conversation delete requires a conversation id",
      );
    }
    const port = this.input.delete;
    if (!port) {
      throw new Error("Conversation delete application is not assembled");
    }
    let operationId = command.operationId;
    if (operationId === undefined) {
      if (port.requiresStableOperationIdentity) {
        throw new ConversationApplicationError(
          "invalid-input",
          "Conversation delete requires a stable operation identity",
        );
      }
      operationId = port.createOperationIdentity();
    }
    if (!isProtocolIdentifier(operationId) || operationId.trim().length === 0) {
      throw new ConversationApplicationError(
        "invalid-input",
        "Conversation delete operation identity is invalid",
      );
    }
    const outcome = await port.commit({
      conversationId: command.conversationId,
      operationId,
      caller: command.caller,
    });
    if (outcome.status === "busy") {
      throw new ConversationApplicationError(
        "busy",
        outcome.reason === "pending-lifecycle"
          ? "Conversation has an in-flight or pending lifecycle operation; retry before deleting"
          : "Conversation has an in-flight turn; abort it before deleting",
        outcome.reason,
      );
    }
    if (outcome.status === "not-found") {
      throw new ConversationApplicationError(
        "not-found",
        `Conversation not found: ${command.conversationId}`,
      );
    }
    return Object.freeze({
      deleted: true as const,
      fact: conversationDeletedFact(command.conversationId, operationId),
    });
  }

  async abort(
    command: Extract<ConversationDirectoryCommand, { readonly kind: "abort" }>,
  ): Promise<ConversationAbortedResult> {
    assertConversationControlCaller(command.caller);
    if (
      typeof command.conversationId !== "string" ||
      command.conversationId.trim().length === 0
    ) {
      throw new ConversationApplicationError(
        "invalid-input",
        "Conversation abort requires a conversation id",
        "control-identity-invalid",
      );
    }
    const port = this.input.runControl;
    if (!port) {
      throw new Error("Conversation run-control application is not assembled");
    }
    if (command.runId !== undefined && command.operationId === undefined) {
      throw new ConversationApplicationError(
        "invalid-input",
        "Conversation abort requires an operation identity when a run identity is present",
        "abort-run-without-operation",
      );
    }
    let operationId = command.operationId;
    if (operationId === undefined) {
      if (port.requiresStableCancellationIdentity) {
        throw new ConversationApplicationError(
          "invalid-input",
          "Conversation abort requires a stable operation identity",
          "abort-operation-required",
        );
      }
      operationId = port.createCancellationIdentity();
    }
    if (
      port.requiresAuthoritativeRunIdentity &&
      command.runId === undefined &&
      command.response === undefined
    ) {
      throw new ConversationApplicationError(
        "invalid-input",
        "Conversation abort requires an authoritative run identity",
        "abort-run-required",
      );
    }
    if (
      !isProtocolIdentifier(operationId) ||
      (command.runId !== undefined && !isProtocolIdentifier(command.runId))
    ) {
      throw new ConversationApplicationError(
        "invalid-input",
        "Conversation abort control identity is invalid",
        "control-identity-invalid",
      );
    }
    const cancellation = await port.cancel({
      conversationId: command.conversationId,
      operationId,
      ...(command.runId ? { runId: command.runId } : {}),
      caller: command.caller,
      occurredAt: (this.input.clock ?? Date.now)(),
      ...(command.response ? { response: command.response } : {}),
    });
    if (cancellation.receivedPending) {
      return Object.freeze({ cancelled: false as const, feedback: Object.freeze({ kind: "received" as const }) });
    }
    // 运行已在取消到达之前终结：如实给“已结束”，不当作取消成功，也不连带取消依赖它的工作
    if (cancellation.finished) {
      return Object.freeze({ cancelled: false as const, feedback: Object.freeze({ kind: "finished" as const }) });
    }
    if (cancellation.dependentLifecycleIngressId) {
      try {
        await port.settleDependentCancellation?.({
          conversationId: command.conversationId,
          ingressId: cancellation.dependentLifecycleIngressId,
        });
      } catch {
        void port
          .recoverDependentCancellation?.(command.conversationId)
          .catch(() => {});
      }
    }
    if (
      !port.emptyCancellationIsSuccess &&
      !cancellation.authoritativeResponse &&
      cancellation.matchedDurableRuns === 0 &&
      !cancellation.abortedInFlight &&
      cancellation.cancelledPending === 0
    ) {
      throw new ConversationApplicationError(
        "not-found",
        `Conversation has no cancellable work: ${command.conversationId}`,
      );
    }
    const feedback = cancellation.authoritativeResponse
      ? Object.freeze({ kind: "authoritative" as const })
      : cancellation.abortedInFlight
        ? Object.freeze({ kind: "in-flight" as const })
        : cancellation.cancelledPending > 0
          ? Object.freeze({
              kind: "pending" as const,
              count: cancellation.cancelledPending,
            })
          : Object.freeze({ kind: "idle" as const });
    return Object.freeze({ cancelled: true as const, feedback });
  }

  async resolveUncertain(
    command: Extract<
      ConversationDirectoryCommand,
      { readonly kind: "resolve-uncertain" }
    >,
  ): Promise<ConversationUncertainResolutionResult> {
    assertConversationControlCaller(command.caller);
    if (
      !isProtocolIdentifier(command.conversationId) ||
      !isProtocolIdentifier(command.operationId) ||
      !isProtocolIdentifier(command.runId) ||
      typeof command.resolutionFence !== "string" ||
      command.resolutionFence.length === 0 ||
      !/^sha256:[a-f0-9]{64}$/u.test(command.openFactDigest) ||
      !isConversationResolutionDecision(command.decision)
    ) {
      throw new ConversationApplicationError(
        "invalid-input",
        "Conversation uncertain resolution is invalid",
        "uncertain-resolution-invalid",
      );
    }
    const port = this.input.runControl;
    if (!port) {
      throw new Error("Conversation run-control application is not assembled");
    }
    return port.resolveUncertain({
      conversationId: command.conversationId,
      runId: command.runId,
      operationId: command.operationId,
      resolutionFence: command.resolutionFence,
      openFactDigest: command.openFactDigest,
      decision: command.decision,
      caller: command.caller,
    });
  }

  async updateTaskList(
    command: Extract<
      ConversationDirectoryCommand,
      { readonly kind: "update-task-list" }
    >,
  ): Promise<ConversationTaskListUpdateOutcome> {
    if (
      typeof command.conversationId !== "string" ||
      command.conversationId.trim().length === 0
    ) {
      throw new ConversationApplicationError(
        "invalid-input",
        "Conversation task-list update requires a conversation id",
      );
    }
    const port = this.input.taskLists;
    if (!port) {
      throw new Error("Conversation task-list application is not assembled");
    }
    let operationId = command.operationId;
    if (operationId === undefined) {
      if (port.requiresStableOperationIdentity) {
        throw new ConversationApplicationError(
          "invalid-input",
          "Conversation task-list update requires a stable operation identity",
          "task-list-operation-required",
        );
      }
      operationId = port.createOperationIdentity();
    }
    if (!isProtocolIdentifier(operationId)) {
      throw new ConversationApplicationError(
        "invalid-input",
        "Conversation task-list operation identity is invalid",
        "task-list-operation-invalid",
      );
    }
    const maintained = await port.maintain({
      conversationId: command.conversationId,
      operationId,
      decide: (current) =>
        decideTaskListMutation({
          conversationId: command.conversationId,
          operationId,
          action: command.action,
          current,
          createTaskIdentity: (input) => port.createTaskIdentity(input),
        }),
    });
    if (maintained.status === "busy") {
      throw new ConversationApplicationError(
        "busy",
        "当前对话仍在收尾或处理其他操作，本次未更新任务列表；请稍后再试。",
        "task-list-busy",
      );
    }
    if (maintained.status === "not-found") {
      throw new ConversationApplicationError(
        "not-found",
        `Conversation not found: ${command.conversationId}`,
        "task-list-conversation-not-found",
      );
    }
    const taskList = freezeTaskListState(maintained.taskList);
    const decision = maintained.decision;
    if (decision.outcome === "added" || decision.outcome === "completed") {
      const fact = createConversationTaskListChangedFact(
        command.conversationId,
        taskList,
      );
      return Object.freeze({
        result: Object.freeze({
          ok: true,
          message:
            decision.outcome === "added"
              ? `✓ 添加：“${decision.taskContent}”`
              : `✓ 完成：“${decision.taskContent}”`,
          taskList,
        }),
        fact,
      });
    }
    const message =
      decision.outcome === "invalid-add"
        ? "用法：/task new <内容>"
        : decision.outcome === "invalid-done"
          ? "用法：/task done <序号或 id>"
          : decision.outcome === "not-found"
            ? `未找到任务："${decision.token}"。使用 /tasklist 查看当前列表。`
            : `任务已是 completed 状态："${decision.taskContent}"`;
    return Object.freeze({
      result: Object.freeze({ ok: false, message, taskList }),
    });
  }

  async compact(
    command: Extract<
      ConversationDirectoryCommand,
      { readonly kind: "compact" }
    >,
  ): Promise<ConversationCompactResult> {
    if (
      typeof command.conversationId !== "string" ||
      command.conversationId.trim().length === 0
    ) {
      throw new ConversationApplicationError(
        "invalid-input",
        "Conversation compact requires a conversation id",
      );
    }
    const port = this.input.compact;
    if (!port) {
      throw new Error("Conversation compact application is not assembled");
    }
    const compacted = await port.compactExisting(command.conversationId);
    switch (compacted.status) {
      case "busy":
        throw new ConversationApplicationError(
          "busy",
          "当前对话仍在收尾或处理其他操作，本次未开始压缩；请稍后再试。",
          "compact-busy",
        );
      case "not-found":
        throw new ConversationApplicationError(
          "not-found",
          "当前可用会话中没有这个对话，请从列表中重新选择。",
          "compact-conversation-not-found",
        );
      case "unsupported":
        throw new ConversationApplicationError(
          "unsupported",
          "当前运行环境不支持手动压缩上下文。",
          "compact-unsupported",
        );
      case "unavailable":
        throw new ConversationApplicationError(
          "busy",
          "这项查看或维护暂不可用；你仍可继续当前对话，完整能力恢复后再试。",
          "compact-unavailable",
        );
      case "done": {
        const outcome = compacted.outcome;
        return Object.freeze({
          modified: outcome.runtimeModified && outcome.windowApplied,
          ...(outcome.tokensBefore !== undefined
            ? { tokensBefore: outcome.tokensBefore }
            : {}),
          ...(outcome.tokensAfter !== undefined
            ? { tokensAfter: outcome.tokensAfter }
            : {}),
          ...(outcome.emergencyFloor
            ? {
                emergencyFloor: Object.freeze({
                  droppedTurns: outcome.emergencyFloor.droppedTurns,
                  priorContext: outcome.emergencyFloor.priorContext,
                  error: outcome.emergencyFloor.error,
                }),
              }
            : {}),
          ...(outcome.failure
            ? { failure: Object.freeze({ error: outcome.failure.error }) }
            : {}),
        });
      }
    }
  }

  async admitAgentTurn(
    command: Extract<
      ConversationDirectoryCommand,
      { readonly kind: "admit-agent-turn" }
    >,
  ): Promise<ConversationAgentTurnAdmissionResult> {
    return this.admitPreparedTurn(
      command,
      Object.freeze({ kind: "agent" }),
      command.execution,
    );
  }

  async admitPerspectiveTurn(
    command: Extract<
      ConversationDirectoryCommand,
      { readonly kind: "admit-perspective-turn" }
    >,
  ): Promise<ConversationAgentTurnAdmissionResult> {
    const perspectives = this.input.perspectives;
    if (!perspectives) {
      throw new ConversationApplicationError(
        "unsupported",
        "Perspective engagement is not available.",
        "perspectives-unavailable",
      );
    }
    if (!isPreparedAgentTurnIdentity(command.turnIdentity)) {
      throw new ConversationApplicationError(
        "invalid-input",
        "Conversation turn identity is invalid",
        "turn-identity-invalid",
      );
    }
    const turnId = command.turnIdentity.turnId;
    const execution = perspectives.createTurnExecution({
      originalInput: command.input,
      question: command.question,
      turnContext: {
        turnId,
        ...(command.turnOrigin ? { turnOrigin: command.turnOrigin } : {}),
      },
      surfacePrincipal:
        command.caller.kind === "surface"
          ? command.caller.surfacePrincipal
          : `host:${command.caller.component}`,
      source: command.source ?? "interactive",
      observer: command.observer,
    });
    return this.admitPreparedTurn(
      command,
      Object.freeze({ kind: "perspectives", question: command.question }),
      execution,
    );
  }

  private async admitPreparedTurn(
    command:
      | Extract<
          ConversationDirectoryCommand,
          { readonly kind: "admit-agent-turn" }
        >
      | Extract<
          ConversationDirectoryCommand,
          { readonly kind: "admit-perspective-turn" }
        >,
    invocation: ConversationAgentTurnInvocation,
    execution: ConversationAgentTurnExecutionPort,
  ): Promise<ConversationAgentTurnAdmissionResult> {
    assertConversationControlCaller(command.caller);
    if (!isNonEmptyUserTurnInput(command.input)) {
      throw new ConversationApplicationError(
        "invalid-input",
        "Conversation turn requires non-empty user input",
      );
    }
    if (
      command.conversationId !== undefined &&
      !isProtocolIdentifier(command.conversationId)
    ) {
      throw new ConversationApplicationError(
        "invalid-input",
        "Conversation turn identity is invalid",
        "turn-identity-invalid",
      );
    }
    if (
      command.preallocatedConversationId !== undefined &&
      (!isProtocolIdentifier(command.preallocatedConversationId) ||
        command.conversationId !== undefined)
    ) {
      throw new ConversationApplicationError(
        "invalid-input",
        "Conversation turn preallocated identity is invalid",
        "turn-identity-invalid",
      );
    }
    const admission = this.input.agentTurns;
    const identity = this.input.agentTurnIdentity;
    if (!admission || !identity) {
      throw new Error("Conversation agent-turn application is not assembled");
    }
    if (!isPreparedAgentTurnIdentity(command.turnIdentity)) {
      throw new ConversationApplicationError(
        "invalid-input",
        "Conversation turn identity is invalid",
        "turn-identity-invalid",
      );
    }
    const { turnId } = command.turnIdentity;
    // 只为失败回执而建的会话：准入端口在耐久接纳之前确认身份，这里只记下显现意图（按输入回执可复核），
    // 接纳成功后才显现、确知未接纳才撤销；准备身份与回执查询不经过这里，同身份取回原回执不会显现
    const principal = (command.caller as { readonly surfacePrincipal?: unknown }).surfacePrincipal;
    const intent: ConversationRevealIntent | undefined = typeof principal === "string"
      ? { kind: "turn", turnId, surfacePrincipal: principal } : undefined;
    let intended: string | undefined;
    const intend = async (conversationId: string) => {
      if (intent && await identity.beginReveal?.(conversationId, intent)) intended = conversationId;
    };
    const conversationIdentity: ConversationAgentTurnIdentity =
      command.conversationId !== undefined
        ? {
            kind: "existing",
            conversationId: command.conversationId,
            exists: async () => {
              if (!(await identity.exists(command.conversationId!))) return false;
              await intend(command.conversationId!);
              return true;
            },
          }
        : command.preallocatedConversationId !== undefined
          ? {
              kind: "create",
              create: async () => {
                await identity.ensure(command.preallocatedConversationId!);
                await intend(command.preallocatedConversationId!);
                return command.preallocatedConversationId!;
              },
            }
          : {
              kind: "create",
              create: async () => (await identity.create()),
            };
    // 抛出不等于没有接纳（耐久写入可能已成而应答丢失）：意图保留，由宿主按输入回执精确复核后显现或撤销
    const outcome = await admission.admit({
      identity: conversationIdentity,
      input: command.input,
      turnId,
      source: command.source ?? "interactive",
      caller: command.caller,
      ...(command.turnOrigin ? { turnOrigin: command.turnOrigin } : {}),
      ...(command.environment
        ? { environment: structuredClone(command.environment) }
        : {}),
      invocation,
      execution,
      ...(command.kind === "admit-agent-turn" && command.observe !== undefined ? { observe: command.observe } : {}),
    });
    if (intended && intent) {
      // 确知未接纳（返回的结局）才撤销意图；已耐久接纳则显现。显现写失败时意图保留，下次宿主启动按回执补齐
      if (outcome.status === "not-found" || outcome.status === "full" || outcome.status === "lifecycle-busy") {
        await identity.abandonReveal?.(intended, intent).catch(() => {});
      } else await identity.reveal?.(intended).catch(() => {});
    }
    if (outcome.status === "not-found") {
      throw new ConversationApplicationError(
        "not-found",
        `Conversation not found: ${outcome.conversationId}`,
        "turn-conversation-not-found",
      );
    }
    if (outcome.status === "full") {
      throw new ConversationApplicationError(
        "busy",
        "Conversation has too many pending messages",
        "turn-queue-full",
      );
    }
    if (outcome.status === "lifecycle-busy") {
      throw new ConversationApplicationError(
        "busy",
        "Conversation lifecycle is changing",
        "turn-lifecycle-busy",
      );
    }
    execution.onAdmitted?.({
      conversationId: outcome.conversationId,
      turnId,
      ...(outcome.runId ? { runId: outcome.runId } : {}),
      status: outcome.status,
    });
    if (outcome.status === "immediate") void outcome.start();
    return Object.freeze({
      conversationId: outcome.conversationId,
      turnId,
      ...(outcome.runId ? { runId: outcome.runId } : {}),
      status: outcome.status,
    });
  }

  prepareAfterUsable(
    command: Extract<
      ConversationDirectoryCommand,
      { readonly kind: "prepare-after-usable" }
    >,
  ): null {
    assertConversationControlCaller(command.caller);
    assertConversationIdentity(command.conversationId, "after-usable preparation");
    // 只登记开始，不等待准备：准备的所属与停止归装配给出的实现；没有该装配时什么也不做
    this.input.afterUsable?.prepare(command.conversationId);
    return null;
  }

  prepareAgentTurnIdentity(
    command: Extract<
      ConversationDirectoryCommand,
      { readonly kind: "prepare-agent-turn-identity" }
    >,
  ): ConversationPreparedAgentTurnIdentity {
    assertConversationControlCaller(command.caller);
    const admission = this.input.agentTurns;
    if (!admission) {
      throw new Error("Conversation agent-turn application is not assembled");
    }
    let turnId = command.turnId;
    if (command.identitySource === "legacy-generated") {
      if (turnId !== undefined) {
        throw new ConversationApplicationError(
          "invalid-input",
          "Conversation turn identity is invalid",
          "turn-identity-invalid",
        );
      }
      if (admission.requiresStableTurnIdentity) {
        throw new ConversationApplicationError(
          "invalid-input",
          "Conversation turn requires a stable turn identity",
          "turn-identity-required",
        );
      }
      turnId = admission.createTurnIdentity();
    }
    if (!isProtocolIdentifier(turnId)) {
      throw new ConversationApplicationError(
        "invalid-input",
        "Conversation turn identity is invalid",
        "turn-identity-invalid",
      );
    }
    return Object.freeze({
      turnId,
      [preparedAgentTurnIdentity]: true as const,
    });
  }
}

function isPreparedAgentTurnIdentity(
  value: ConversationPreparedAgentTurnIdentity,
): value is ConversationPreparedAgentTurnIdentity {
  return (
    typeof value === "object" &&
    value !== null &&
    value[preparedAgentTurnIdentity] === true &&
    isProtocolIdentifier(value.turnId)
  );
}

function decideTaskListMutation(input: Readonly<{
  conversationId: string;
  operationId: string;
  action: ConversationTaskListAction;
  current: TaskListState;
  createTaskIdentity(
    input: Readonly<{
      conversationId: string;
      operationId: string;
      content: string;
    }>,
  ): string;
}>): ConversationTaskListMutationDecision {
  if (input.action.kind === "add") {
    const content = input.action.content.trim();
    if (!content) {
      return Object.freeze({ outcome: "invalid-add" as const, token: content });
    }
    const taskId = input.createTaskIdentity({
      conversationId: input.conversationId,
      operationId: input.operationId,
      content,
    });
    if (typeof taskId !== "string" || taskId.length === 0) {
      throw new Error("Conversation task-list mechanism returned an invalid task identity");
    }
    return Object.freeze({
      outcome: "added" as const,
      taskContent: content,
      next: {
        items: [
          ...input.current.items,
          { id: taskId, content, status: "pending" as const },
        ],
      },
    });
  }

  const token = input.action.token.trim();
  if (!token) {
    return Object.freeze({ outcome: "invalid-done" as const, token });
  }
  const target = locateTaskListTarget(input.current.items, token);
  if (!target) {
    return Object.freeze({ outcome: "not-found" as const, token });
  }
  if (target.status === "completed") {
    return Object.freeze({
      outcome: "already-completed" as const,
      taskContent: target.content,
    });
  }
  return Object.freeze({
    outcome: "completed" as const,
    taskContent: target.content,
    next: {
      items: input.current.items.map((item) =>
        item.id === target.id
          ? { ...item, status: "completed" as const }
          : item,
      ),
    },
  });
}

function locateTaskListTarget(
  items: readonly TaskItem[],
  token: string,
): TaskItem | null {
  if (/^\d+$/u.test(token)) {
    const index = Number.parseInt(token, 10);
    if (index >= 1 && index <= items.length) return items[index - 1] ?? null;
  }
  const matches = items.filter((item) => item.id.startsWith(token));
  return matches.length === 1 ? matches[0]! : null;
}

function freezeTaskListState(state: TaskListState): TaskListState {
  return Object.freeze({
    items: Object.freeze(
      state.items.map((item) =>
        Object.freeze({
          id: item.id,
          content: item.content,
          status: item.status,
        }),
      ),
    ),
  });
}

export function createConversationTaskListChangedFact(
  conversationId: string,
  taskList: TaskListState,
): ConversationTaskListChangedFact {
  if (typeof conversationId !== "string" || conversationId.length === 0) {
    throw new TypeError("Conversation task-list fact requires a conversation id");
  }
  return Object.freeze({
    kind: "conversation-task-list-changed" as const,
    conversationId,
    taskList: freezeTaskListState(taskList),
  });
}

/**
 * Projects one authoritative clear fact. The domain owns the ordering and
 * outcome; Owner/storage implementations only supply serialization mechanics.
 */
export async function projectConversationClear(input: Readonly<{
  conversationId: string;
  operationId: string;
  projection: ConversationClearProjectionPort;
  publishFact?: (fact: ConversationClearedFact) => void | Promise<void>;
}>): Promise<ConversationClearedFact> {
  const outcome = await input.projection.clearRuntimeView(
    input.conversationId,
    () => input.projection.clearStoredView(input.conversationId),
  );
  if (outcome === "busy") {
    throw new ConversationApplicationError(
      "busy",
      "Conversation lifecycle projection is busy",
      "pending-lifecycle",
    );
  }
  if (outcome === "not-found") {
    throw new ConversationApplicationError(
      "not-found",
      `Conversation lifecycle projection lost its identity: ${input.conversationId}`,
    );
  }
  const fact = conversationClearedFact(input.conversationId, input.operationId);
  await input.publishFact?.(fact);
  return fact;
}

function conversationClearedFact(
  conversationId: string,
  operationId: string,
): ConversationClearedFact {
  return Object.freeze({
    kind: "conversation-cleared" as const,
    conversationId,
    operationId,
  });
}

/**
 * Projects one committed delete through Owner/storage, then its dependent
 * lifecycle. Legacy callers retain best-effort dependency cleanup; durable
 * projection stays pending when a dependency fails.
 */
export async function projectConversationDelete(input: Readonly<{
  conversationId: string;
  operationId: string;
  deletionAlreadyCommitted: boolean;
  dependentFailure: "propagate" | "best-effort";
  projection: ConversationDeleteProjectionPort;
  publishFact?: (fact: ConversationDeletedFact) => void;
  onDependentFailure?: (
    step: "cancel-lifecycle" | "remove-data",
    error: unknown,
  ) => void;
}>): Promise<ConversationDeletedFact> {
  const fact = conversationDeletedFact(input.conversationId, input.operationId);
  const outcome = await input.projection.deleteRuntimeAndStorage({
    conversationId: input.conversationId,
    deletionAlreadyCommitted: input.deletionAlreadyCommitted,
    onDeleted: () => input.publishFact?.(fact),
  });
  if (outcome === "busy") {
    throw new ConversationApplicationError(
      "busy",
      "Conversation lifecycle projection is busy",
      "pending-lifecycle",
    );
  }
  if (outcome === "not-found") {
    throw new ConversationApplicationError(
      "not-found",
      `Conversation lifecycle projection lost its identity: ${input.conversationId}`,
    );
  }

  const dependentSteps = [
    [
      "cancel-lifecycle",
      input.projection.cancelDependentLifecycle
        ? () => input.projection.cancelDependentLifecycle!(input.conversationId)
        : undefined,
    ],
    [
      "remove-data",
      input.projection.removeDependentData
        ? () => input.projection.removeDependentData!(input.conversationId)
        : undefined,
    ],
  ] as const;
  for (const [step, project] of dependentSteps) {
    if (!project) continue;
    try {
      await project();
    } catch (error) {
      if (input.dependentFailure === "propagate") throw error;
      input.onDependentFailure?.(step, error);
    }
  }
  return fact;
}

function conversationDeletedFact(
  conversationId: string,
  operationId: string,
): ConversationDeletedFact {
  return Object.freeze({
    kind: "conversation-deleted" as const,
    conversationId,
    operationId,
  });
}

export const CONVERSATION_RENAMED_FACT_EVENT = defineProductApiFactEvent<
  "conversation-renamed",
  ConversationRenamedFact
>("conversation-renamed");

export const CONVERSATION_CLEARED_FACT_EVENT = defineProductApiFactEvent<
  "conversation-cleared",
  ConversationClearedFact
>("conversation-cleared");

export const CONVERSATION_DELETED_FACT_EVENT = defineProductApiFactEvent<
  "conversation-deleted",
  ConversationDeletedFact
>("conversation-deleted");

export const CONVERSATION_TASK_LIST_CHANGED_FACT_EVENT =
  defineProductApiFactEvent<
    "conversation-task-list-changed",
    ConversationTaskListChangedFact
  >("conversation-task-list-changed");

export const CONVERSATION_LIST_QUERY = defineProductApiQuery<
  "conversation-directory.query.list",
  Extract<ConversationDirectoryQuery, { readonly kind: "list" }>,
  ConversationDirectoryView
>("conversation-directory.query.list");

export const CONVERSATION_IDENTITY_EXISTS_QUERY = defineProductApiQuery<
  "conversation-identity.query.exists",
  Extract<
    ConversationDirectoryQuery,
    { readonly kind: "identity-exists" }
  >,
  ConversationIdentityExistsResult
>("conversation-identity.query.exists");

export const CONVERSATION_HISTORY_QUERY = defineProductApiQuery<
  "conversation-directory.query.history",
  Extract<ConversationDirectoryQuery, { readonly kind: "history" }>,
  ConversationHistoryPage
>("conversation-directory.query.history");

export const CONVERSATION_TASK_LIST_QUERY = defineProductApiQuery<
  "conversation-task-list.query.current",
  Extract<ConversationDirectoryQuery, { readonly kind: "task-list" }>,
  ConversationTaskListView
>("conversation-task-list.query.current");

export const CONVERSATION_CONTEXT_BUDGET_QUERY = defineProductApiQuery<
  "conversation-window.query.context-budget",
  Extract<ConversationDirectoryQuery, { readonly kind: "context-budget" }>,
  ConversationContextBudgetResult
>("conversation-window.query.context-budget");

export const CONVERSATION_USAGE_QUERY = defineProductApiQuery<
  "conversation-window.query.usage",
  Extract<ConversationDirectoryQuery, { readonly kind: "usage" }>,
  ConversationUsageResult
>("conversation-window.query.usage");

export const CONVERSATION_INPUT_RECEIPT_QUERY = defineProductApiQuery<
  "conversation-run.query.input-receipt", ConversationInputReceiptQuery, ConversationInputReceipt
>("conversation-run.query.input-receipt");

export const CONVERSATION_SECURITY_QUERY = defineProductApiQuery<
  "conversation-security.query.current",
  Extract<ConversationDirectoryQuery, { readonly kind: "security" }>,
  ConversationSecurityResult
>("conversation-security.query.current");

export const CONVERSATION_CREATE_COMMAND = defineProductApiCommand<
  "conversation-directory.command.create",
  Extract<ConversationDirectoryCommand, { readonly kind: "create" }>,
  ConversationCreatedResult,
  never
>("conversation-directory.command.create", []);

export const CONVERSATION_ENSURE_SHELL_COMMAND = defineProductApiCommand<
  "conversation-identity.command.ensure-shell",
  Extract<ConversationDirectoryCommand, { readonly kind: "ensure-shell" }>,
  ConversationShellEnsuredResult,
  never
>("conversation-identity.command.ensure-shell", []);

export const CONVERSATION_RESUME_COMMAND = defineProductApiCommand<
  "conversation-directory.command.resume",
  Extract<ConversationDirectoryCommand, { readonly kind: "resume" }>,
  ConversationResumeResult,
  never
>("conversation-directory.command.resume", []);

export const CONVERSATION_RENAME_COMMAND = defineProductApiCommand<
  "conversation-directory.command.rename",
  Extract<ConversationDirectoryCommand, { readonly kind: "rename" }>,
  ConversationRenamedResult,
  ConversationRenamedFact
>("conversation-directory.command.rename", [CONVERSATION_RENAMED_FACT_EVENT]);

export const CONVERSATION_CLEAR_COMMAND = defineProductApiCommand<
  "conversation-directory.command.clear",
  Extract<ConversationDirectoryCommand, { readonly kind: "clear" }>,
  ConversationClearedResult,
  ConversationClearedFact
>("conversation-directory.command.clear", [CONVERSATION_CLEARED_FACT_EVENT]);

export const CONVERSATION_DELETE_COMMAND = defineProductApiCommand<
  "conversation-directory.command.delete",
  Extract<ConversationDirectoryCommand, { readonly kind: "delete" }>,
  ConversationDeletedResult,
  ConversationDeletedFact
>("conversation-directory.command.delete", [CONVERSATION_DELETED_FACT_EVENT]);

export const CONVERSATION_ABORT_COMMAND = defineProductApiCommand<
  "conversation-run.command.abort",
  Extract<ConversationDirectoryCommand, { readonly kind: "abort" }>,
  ConversationAbortedResult,
  never
>("conversation-run.command.abort", []);

export const CONVERSATION_RESOLVE_UNCERTAIN_COMMAND = defineProductApiCommand<
  "conversation-run.command.resolve-uncertain",
  Extract<
    ConversationDirectoryCommand,
    { readonly kind: "resolve-uncertain" }
  >,
  ConversationUncertainResolutionResult,
  never
>("conversation-run.command.resolve-uncertain", []);

export const CONVERSATION_ADMIT_AGENT_TURN_COMMAND = defineProductApiCommand<
  "conversation-run.command.admit-agent-turn",
  Extract<
    ConversationDirectoryCommand,
    { readonly kind: "admit-agent-turn" }
  >,
  ConversationAgentTurnAdmissionResult,
  never
>("conversation-run.command.admit-agent-turn", []);

export const CONVERSATION_ADMIT_PERSPECTIVE_TURN_COMMAND =
  defineProductApiCommand<
    "conversation-run.command.admit-perspective-turn",
    Extract<
      ConversationDirectoryCommand,
      { readonly kind: "admit-perspective-turn" }
    >,
    ConversationAgentTurnAdmissionResult,
    never
  >("conversation-run.command.admit-perspective-turn", []);

export const CONVERSATION_PREPARE_AGENT_TURN_IDENTITY_COMMAND =
  defineProductApiCommand<
    "conversation-run.command.prepare-agent-turn-identity",
    Extract<
      ConversationDirectoryCommand,
      { readonly kind: "prepare-agent-turn-identity" }
    >,
    ConversationPreparedAgentTurnIdentity,
    never
  >("conversation-run.command.prepare-agent-turn-identity", []);

export const CONVERSATION_PREPARE_AFTER_USABLE_COMMAND =
  defineProductApiCommand<
    "conversation-run.command.prepare-after-usable",
    Extract<
      ConversationDirectoryCommand,
      { readonly kind: "prepare-after-usable" }
    >,
    null,
    never
  >("conversation-run.command.prepare-after-usable", []);

export const CONVERSATION_UPDATE_TASK_LIST_COMMAND = defineProductApiCommand<
  "conversation-task-list.command.update",
  Extract<
    ConversationDirectoryCommand,
    { readonly kind: "update-task-list" }
  >,
  ConversationTaskListUpdateResult,
  ConversationTaskListChangedFact
>("conversation-task-list.command.update", [
  CONVERSATION_TASK_LIST_CHANGED_FACT_EVENT,
], { factEmission: "subset" });

export const CONVERSATION_COMPACT_COMMAND = defineProductApiCommand<
  "conversation-window.command.compact",
  Extract<ConversationDirectoryCommand, { readonly kind: "compact" }>,
  ConversationCompactResult,
  never
>("conversation-window.command.compact", []);

export const CONVERSATION_DIRECTORY_PRODUCT_API_EXACT_SET =
  defineProductApiExactSet({
    operations: [
      CONVERSATION_LIST_QUERY,
      CONVERSATION_IDENTITY_EXISTS_QUERY,
      CONVERSATION_HISTORY_QUERY,
      CONVERSATION_TASK_LIST_QUERY,
      CONVERSATION_CONTEXT_BUDGET_QUERY,
      CONVERSATION_USAGE_QUERY,
      CONVERSATION_INPUT_RECEIPT_QUERY,
      CONVERSATION_SECURITY_QUERY,
      CONVERSATION_CREATE_COMMAND,
      CONVERSATION_ENSURE_SHELL_COMMAND,
      CONVERSATION_RESUME_COMMAND,
      CONVERSATION_RENAME_COMMAND,
      CONVERSATION_CLEAR_COMMAND,
      CONVERSATION_DELETE_COMMAND,
      CONVERSATION_ABORT_COMMAND,
      CONVERSATION_RESOLVE_UNCERTAIN_COMMAND,
      CONVERSATION_PREPARE_AGENT_TURN_IDENTITY_COMMAND,
      CONVERSATION_PREPARE_AFTER_USABLE_COMMAND,
      CONVERSATION_ADMIT_AGENT_TURN_COMMAND,
      CONVERSATION_ADMIT_PERSPECTIVE_TURN_COMMAND,
      CONVERSATION_UPDATE_TASK_LIST_COMMAND,
      CONVERSATION_COMPACT_COMMAND,
    ],
    factEvents: [
      CONVERSATION_RENAMED_FACT_EVENT,
      CONVERSATION_CLEARED_FACT_EVENT,
      CONVERSATION_DELETED_FACT_EVENT,
      CONVERSATION_TASK_LIST_CHANGED_FACT_EVENT,
    ],
  });

export function createConversationDirectoryProductApiContribution(
  application: ConversationDirectoryApplication,
): ProductApiContribution {
  return defineProductApiContribution({
    operations: [
      bindProductApiOperation(CONVERSATION_LIST_QUERY, async (query) => ({
        result: await application.queryList(query.page),
        facts: [],
      })),
      bindProductApiOperation(
        CONVERSATION_IDENTITY_EXISTS_QUERY,
        async (query) => ({
          result: await application.queryIdentityExists(query),
          facts: [],
        }),
      ),
      bindProductApiOperation(CONVERSATION_HISTORY_QUERY, async (query) => ({
        result: await application.queryHistory(query),
        facts: [],
      })),
      bindProductApiOperation(CONVERSATION_TASK_LIST_QUERY, async (query) => ({
        result: await application.queryTaskList(query),
        facts: [],
      })),
      bindProductApiOperation(
        CONVERSATION_CONTEXT_BUDGET_QUERY,
        async (query) => ({
          result: await application.queryContextBudget(query),
          facts: [],
        }),
      ),
      bindProductApiOperation(CONVERSATION_USAGE_QUERY, async (query) => ({
        result: await application.queryUsage(query),
        facts: [],
      })),
      bindProductApiOperation(CONVERSATION_INPUT_RECEIPT_QUERY, async (query) => ({
        result: await application.queryInputReceipt(query), facts: [],
      })),
      bindProductApiOperation(CONVERSATION_SECURITY_QUERY, async (query) => ({
        result: await application.querySecurity(query),
        facts: [],
      })),
      bindProductApiOperation(CONVERSATION_CREATE_COMMAND, async () => ({
        result: await application.create(),
        facts: [],
      })),
      bindProductApiOperation(
        CONVERSATION_ENSURE_SHELL_COMMAND,
        async (command) => ({
          result: await application.ensureShell(command),
          facts: [],
        }),
      ),
      bindProductApiOperation(CONVERSATION_RESUME_COMMAND, async (command) => ({
        result: await application.resume(command),
        facts: [],
      })),
      bindProductApiOperation(CONVERSATION_RENAME_COMMAND, async (command) => {
        const result = await application.rename(command);
        return { result, facts: [result.fact] };
      }),
      bindProductApiOperation(CONVERSATION_CLEAR_COMMAND, async (command) => {
        const result = await application.clear(command);
        return { result, facts: [result.fact] };
      }),
      bindProductApiOperation(CONVERSATION_DELETE_COMMAND, async (command) => {
        const result = await application.delete(command);
        return { result, facts: [result.fact] };
      }),
      bindProductApiOperation(CONVERSATION_ABORT_COMMAND, async (command) => ({
        result: await application.abort(command),
        facts: [],
      })),
      bindProductApiOperation(
        CONVERSATION_RESOLVE_UNCERTAIN_COMMAND,
        async (command) => ({
          result: await application.resolveUncertain(command),
          facts: [],
        }),
      ),
      bindProductApiOperation(
        CONVERSATION_PREPARE_AGENT_TURN_IDENTITY_COMMAND,
        async (command) => ({
          result: application.prepareAgentTurnIdentity(command),
          facts: [],
        }),
      ),
      bindProductApiOperation(
        CONVERSATION_PREPARE_AFTER_USABLE_COMMAND,
        async (command) => ({
          result: application.prepareAfterUsable(command),
          facts: [],
        }),
      ),
      bindProductApiOperation(
        CONVERSATION_ADMIT_AGENT_TURN_COMMAND,
        async (command) => ({
          result: await application.admitAgentTurn(command),
          facts: [],
        }),
      ),
      bindProductApiOperation(
        CONVERSATION_ADMIT_PERSPECTIVE_TURN_COMMAND,
        async (command) => ({
          result: await application.admitPerspectiveTurn(command),
          facts: [],
        }),
      ),
      bindProductApiOperation(
        CONVERSATION_UPDATE_TASK_LIST_COMMAND,
        async (command) => {
          const outcome = await application.updateTaskList(command);
          return {
            result: outcome.result,
            facts: outcome.fact ? [outcome.fact] : [],
          };
        },
      ),
      bindProductApiOperation(CONVERSATION_COMPACT_COMMAND, async (command) => ({
        result: await application.compact(command),
        facts: [],
      })),
    ],
    factEvents: [
      CONVERSATION_RENAMED_FACT_EVENT,
      CONVERSATION_CLEARED_FACT_EVENT,
      CONVERSATION_DELETED_FACT_EVENT,
      CONVERSATION_TASK_LIST_CHANGED_FACT_EVENT,
    ],
  });
}

function assertConversationInspectionQueryIdentity(
  conversationId: unknown,
  name: string,
): asserts conversationId is string {
  if (typeof conversationId !== "string" || conversationId.trim().length === 0) {
    throw new ConversationApplicationError(
      "invalid-input",
      `Conversation ${name} query requires a conversation id`,
    );
  }
}

function assertConversationIdentity(
  conversationId: unknown,
  name: string,
): asserts conversationId is string {
  if (!isProtocolIdentifier(conversationId)) {
    throw new ConversationApplicationError(
      "invalid-input",
      `Conversation ${name} requires a valid conversation id`,
    );
  }
}

function throwConversationUsageInspectionError(
  kind: "context-budget" | "usage",
  conversationId: string,
  status: "not-found" | "unsupported" | "unavailable",
): never {
  const prefix = kind === "context-budget" ? "context-budget" : "usage";
  if (status === "not-found") {
    throw new ConversationApplicationError(
      "not-found",
      `Conversation not found: ${conversationId}`,
      `${prefix}-conversation-not-found`,
    );
  }
  if (status === "unsupported") {
    throw new ConversationApplicationError(
      "unsupported",
      kind === "context-budget"
        ? "Runtime does not support context budget inspection"
        : "Runtime does not support usage inspection",
      `${prefix}-unsupported`,
    );
  }
  throw new ConversationApplicationError(
    "busy",
    "这项查看或维护暂不可用；你仍可继续当前对话，完整能力恢复后再试。",
    `${prefix}-unavailable`,
  );
}

function freezeConversationContextBudgetResult(
  outcome: ConversationContextBudgetMechanismOutcome,
): ConversationContextBudgetResult {
  return Object.freeze({
    budget: Object.freeze({
      contextWindow: outcome.budget.contextWindow,
      effectiveWindow: outcome.budget.effectiveWindow,
      currentTokens: outcome.budget.currentTokens,
      usageRatio: outcome.budget.usageRatio,
      status: outcome.budget.status,
    }),
    turnCount: outcome.turnCount,
    calibrationFactor: outcome.calibrationFactor,
  });
}

function throwConversationSecurityInspectionError(
  conversationId: string,
  status: "not-found" | "unsupported" | "unavailable",
): never {
  if (status === "not-found") {
    throw new ConversationApplicationError(
      "not-found",
      `Conversation not found: ${conversationId}`,
      "security-conversation-not-found",
    );
  }
  if (status === "unsupported") {
    throw new ConversationApplicationError(
      "unsupported",
      "Runtime does not support security inspection",
      "security-unsupported",
    );
  }
  throw new ConversationApplicationError(
    "busy",
    "这项查看或维护暂不可用；你仍可继续当前对话，完整能力恢复后再试。",
    "security-unavailable",
  );
}

function freezeConversationSecurityResult(
  snapshot: ConversationSecurityResult,
): ConversationSecurityResult {
  return Object.freeze({
    contextId: freezeConversationSecurityContextId(snapshot.contextId),
    workspacePath: snapshot.workspacePath,
    permissionRules: Object.freeze(
      snapshot.permissionRules.map((rule) =>
        Object.freeze({
          id: rule.id,
          pattern: Object.freeze({
            tool: rule.pattern.tool,
            argument: rule.pattern.argument,
          }),
          decision: rule.decision,
          scope: rule.scope,
          createdAt: rule.createdAt,
          lastMatchedAt: rule.lastMatchedAt,
          matchCount: rule.matchCount,
          ...(rule.contextId
            ? { contextId: freezeConversationSecurityContextId(rule.contextId) }
            : {}),
          ...(rule.contextPath !== undefined
            ? { contextPath: rule.contextPath }
            : {}),
          ...(rule.contributors
            ? {
                contributors: Object.freeze(
                  rule.contributors.map((entry) =>
                    Object.freeze({
                      origin: entry.origin,
                      timestamp: entry.timestamp,
                    }),
                  ),
                ),
              }
            : {}),
        }),
      ),
    ),
    builtinRules: Object.freeze(
      snapshot.builtinRules.map((rule) =>
        Object.freeze({
          id: rule.id,
          name: rule.name,
          description: rule.description,
          enabled: rule.enabled,
          match: freezeConversationSecurityMatch(rule.match),
          action: rule.action,
          bypassImmune: rule.bypassImmune,
          severity: rule.severity,
          category: rule.category,
          source: rule.source,
          message: rule.message,
          ...(rule.suggestion !== undefined
            ? { suggestion: rule.suggestion }
            : {}),
        }),
      ),
    ),
    rateLimits: Object.freeze(
      snapshot.rateLimits.map((entry) =>
        Object.freeze({
          key: entry.key,
          used: entry.used,
          limit: entry.limit,
        }),
      ),
    ),
    confirmations: Object.freeze(
      snapshot.confirmations.map((entry) =>
        Object.freeze({
          key: entry.key,
          count: entry.count,
          highestRisk: entry.highestRisk,
        }),
      ),
    ),
    ...(snapshot.scope
      ? {
          scope: snapshot.scope.kind === "run"
            ? Object.freeze({
                kind: "run" as const,
                runId: snapshot.scope.runId,
                contextId: freezeConversationSecurityContextId(snapshot.scope.contextId),
                permissionRules: Object.freeze(snapshot.scope.permissionRules.map(freezeSecurityPermissionRule)),
              })
            : Object.freeze({ kind: "default" as const }),
        }
      : {}),
  });
}

function freezeSecurityPermissionRule(
  rule: ConversationSecurityPermissionRule,
): ConversationSecurityPermissionRule {
  return Object.freeze({
    id: rule.id,
    pattern: Object.freeze({ tool: rule.pattern.tool, argument: rule.pattern.argument }),
    decision: rule.decision,
    scope: rule.scope,
    createdAt: rule.createdAt,
    lastMatchedAt: rule.lastMatchedAt,
    matchCount: rule.matchCount,
    ...(rule.contextId ? { contextId: freezeConversationSecurityContextId(rule.contextId) } : {}),
    ...(rule.contextPath !== undefined ? { contextPath: rule.contextPath } : {}),
    ...(rule.contributors
      ? {
          contributors: Object.freeze(
            rule.contributors.map((entry) => Object.freeze({ origin: entry.origin, timestamp: entry.timestamp })),
          ),
        }
      : {}),
  });
}

function freezeConversationSecurityContextId(
  contextId: ConversationSecurityContextId,
): ConversationSecurityContextId {
  switch (contextId.kind) {
    case "main":
      return Object.freeze({ kind: "main" });
    case "workspace":
      return Object.freeze({ kind: "workspace", hash: contextId.hash });
    case "scene":
      return Object.freeze({ kind: "scene", sceneId: contextId.sceneId });
  }
}

function freezeConversationSecurityMatch(
  match: ConversationSecurityMatchSpec,
): ConversationSecurityMatchSpec {
  switch (match.type) {
    case "command":
      return Object.freeze({
        type: match.type,
        pattern: match.pattern,
        ...(match.flags !== undefined ? { flags: match.flags } : {}),
      });
    case "command_prefix":
      return Object.freeze({
        type: match.type,
        prefixes: Object.freeze([...match.prefixes]),
      });
    case "path":
      return Object.freeze({
        type: match.type,
        paths: Object.freeze([...match.paths]),
        access: match.access,
      });
    case "network":
      return Object.freeze({
        type: match.type,
        ...(match.hosts
          ? { hosts: Object.freeze([...match.hosts]) }
          : {}),
        ...(match.ports
          ? { ports: Object.freeze([...match.ports]) }
          : {}),
        ...(match.direction !== undefined
          ? { direction: match.direction }
          : {}),
      });
    case "env_var":
      return Object.freeze({
        type: match.type,
        names: Object.freeze([...match.names]),
      });
    case "tool":
      return Object.freeze({
        type: match.type,
        tools: Object.freeze([...match.tools]),
      });
    case "interpreter":
      return Object.freeze({
        type: match.type,
        languages: Object.freeze([...match.languages]),
      });
    case "composite":
      return Object.freeze({
        type: match.type,
        op: match.op,
        specs: Object.freeze(match.specs.map(freezeConversationSecurityMatch)),
      });
  }
}

function assertConversationControlCaller(
  caller: ConversationCommandCaller,
): asserts caller is Extract<ConversationCommandCaller, { kind: "surface" }> {
  if (
    caller.kind !== "surface" ||
    !isProtocolIdentifier(caller.surfacePrincipal) ||
    !isProtocolIdentifier(caller.connectionId)
  ) {
    throw new ConversationApplicationError(
      "invalid-input",
      "Conversation control requires an authenticated surface caller",
      "surface-caller-invalid",
    );
  }
}

function isConversationResolutionDecision(
  value: unknown,
): value is ConversationUncertainResolutionDecision {
  return (
    value === "user-verified-writer-stopped" ||
    value === "user-verified-side-effects" ||
    value === "user-abandoned" ||
    value === "user-retry-acknowledged"
  );
}

function freezeConversationAdoptionReview(
  review: ConversationAdoptionReviewProjection,
): ConversationAdoptionReviewProjection {
  return review.status === "ready"
    ? Object.freeze({
        status: review.status,
        mergedConversationCount: review.mergedConversationCount,
        appliedRuleCount: review.appliedRuleCount,
        pendingScheduleCount: review.pendingScheduleCount,
        pendingRuleCount: review.pendingRuleCount,
        message: review.message,
      })
    : Object.freeze({
        status: review.status,
        mergedConversationCount: review.mergedConversationCount,
        pendingScheduleCount: review.pendingScheduleCount,
        pendingRuleCount: review.pendingRuleCount,
        message: review.message,
      });
}

/** Directory ordering remains Conversation-owned; collectors supply homogeneous entries. */
export function mergeConversationDirectoryEntries(input: Readonly<{
  readonly entries: readonly ConversationDirectoryEntry[];
  readonly availability?: ConversationAvailability;
}>): ConversationDirectoryView {
  const conversations = [...input.entries];
  conversations.sort(
    (left, right) =>
      right.lastActiveAt.localeCompare(left.lastActiveAt, "en-US") ||
      left.conversationId.localeCompare(right.conversationId, "en-US"),
  );
  return Object.freeze({
    conversations: Object.freeze(conversations),
    ...(input.availability ? { availability: input.availability } : {}),
  });
}
