/**
 * 会话域 RPC wire 契约 —— 方法结果与推送 payload 的单一真相源。
 *
 * 覆盖 session.* 与 workscene.*(场景对话是会话域的场景形态)。RPC 方法
 * 实现与接入面设施(cli 的 RpcConversationFacade / RpcWorksceneFacade)共用
 * 此处类型:发射端以 satisfies / 返回类型钉住构造形状,接入端以同一类型还原,
 * 协议两侧不各自手写镜像——镜像即漂移点。
 *
 * 通知谱:
 * - session.delta / session.complete —— 主通道(turn 产出流),经 observer 组播
 * - session.process —— assignment 的有限 observer 展示 DTO（不是规范 StreamFrame）
 * - session.event —— 带外通道,信封类型与转发器内聚在 session-events.ts
 * - session.changed —— 会话级变更(run 外发生),经同一组播名册
 * - session.activity —— 非当前对话的低噪活动提示,只给工作台类接入面
 * - session.postTurnControlIntent —— 可执行 turn 边界控制意图,仅定向发起连接
 */

import type {
  AgentResult,
  AgentYield,
} from "@zhixing-ai/core/types";
import { stripOpaqueProtocolStateFromMessage } from "./session-presentation.js";
export * from "./session-presentation.js";
import type {
  AdvancementClosureFacts,
  AdvancementExit,
  AdvancementReviewDecision,
  AdvancementRunReview,
  AdvancementSessionStatus,
  RubricContractDraftSnapshot,
  RubricDraftPersistenceChoice,
} from "@zhixing-ai/core/advancement";
import type {
  ContextBudget,
} from "@zhixing-ai/core/context";
import type {
  TaskListState,
} from "@zhixing-ai/core/conversation";
import type {
  TokenUsage,
  PostTurnControlIntent,
  PostTurnControlOutcome,
} from "@zhixing-ai/core/types";
import type {
  RuntimeSubAgentUsageEntry,
} from "@zhixing-ai/owner-kernel/types";
import type {
  ConversationAvailability,
  ConversationSecurityResult,
} from "@zhixing-ai/core/conversation/application";
import type {
  WorksceneEntryResult,
  WorksceneManagementSummary,
} from "@zhixing-ai/core/workscene/application";

// ─── wire 投影 ───

/** wire 上的错误形状——结构对象,非 Error 类实例 */
export interface WireAgentError {
  name: string;
  message: string;
}

/**
 * AgentResult 的 wire 投影:error 分支的 AgentError 是 Error 类实例,
 * message / name 是不可枚举的原型属性、JSON 序列化即丢——上 wire 前必须
 * 投影为结构对象。其余分支纯数据,原样透传。
 */
export type WireAgentResult =
  | Exclude<AgentResult, { reason: "error" }>
  | {
      reason: "error";
      error: WireAgentError;
      usage: TokenUsage;
    };

/** 发射端唯一投影点——complete 通知的 result 一律经此上 wire（completed 分支复用同一公开投影剥离私有协议状态） */
export function toWireAgentResult(result: AgentResult): WireAgentResult {
  if (result.reason === "completed") {
    const projectedMessage = stripOpaqueProtocolStateFromMessage(result.message);
    return projectedMessage === result.message
      ? result
      : { ...result, message: projectedMessage };
  }
  if (result.reason !== "error") return result;
  return {
    reason: "error",
    error: { name: result.error.name, message: result.error.message },
    usage: result.usage,
  };
}

// ─── 通知方法名 ───

/** 会话域全部推送通知的方法名——发射端与订阅端共用,字符串不两侧各写 */
export const SESSION_NOTIFICATIONS = {
  process: "session.process",
  delta: "session.delta",
  complete: "session.complete",
  final: "session.final",
  status: "session.status",
  assignmentStream: "session.assignmentStream",
  event: "session.event",
  changed: "session.changed",
  activity: "session.activity",
  postTurnControlIntent: "session.postTurnControlIntent",
} as const;

// ─── 通知 payload ───

export interface SessionDeltaPayload {
  conversationId: string;
  /** @deprecated 使用 conversationId */
  sessionId: string;
  /** 本次 turn 的身份,用于发起端把 delta/complete 与 send 返回精确关联 */
  turnId: string;
  delta: AgentYield;
}

export interface SessionCompletePayload {
  conversationId: string;
  /** A multi-response run can finish before the final live delta is observed. */
  reply?: number;
  /** @deprecated 使用 conversationId */
  sessionId: string;
  /** 本次 turn 的身份,与 session.send 返回值一致 */
  turnId: string;
  result: WireAgentResult;
  /** 本轮暂存的全局变更在权威提交时发生冲突的条目数（无冲突时省略，与 FinalFrame.publishConflicts 对齐） */
  publishConflicts?: number;
}

/**
 * 会话级变更(run 外发生)。联合成员只列已实现的变更——类型领先实现即
 * 声明面领先生效面。
 */
export type SessionChangedPayload =
  | { conversationId: string; change: "renamed"; name: string }
  | { conversationId: string; change: "deleted" }
  | { conversationId: string; change: "cleared" }
  /**
   * task_list 视图层状态变更(meta 变更的一种)——接入面屏底任务区据此实时
   * 刷新。taskList 为 tools-builtin 的 TaskListState 快照(null = 已清空),
   * 投影层不依赖该包、以透传形声明,发射端与消费端同源同包类型。
   */
  | { conversationId: string; change: "taskList"; taskList: TaskListState | null }
  | {
      conversationId: string;
      change: "modelSelection";
      modelSelection: import("@zhixing-ai/core/contracts").SessionModelSelection;
    };

export interface SessionModelSelectionResult {
  conversationId: string;
  modelSelection: import("@zhixing-ai/core/contracts").SessionModelSelection;
}

export interface SessionPostTurnControlIntentPayload {
  conversationId: string;
  /** 产生该 turn 边界控制意图的 turn 身份 */
  turnId: string;
  intent: PostTurnControlIntent;
  conflict?: PostTurnControlOutcome["conflict"];
}

export type SessionSendEngage = {
  readonly kind: "perspectives";
  readonly question: string;
};

/**
 * 非当前会话的活动提示。它不是内容流:不携带用户文本或助手回复,只用于让
 * CLI 这类工作台刷新列表、标未读或显示低噪提示。当前正在观察该会话的连接
 * 仍通过 delta / complete 收完整内容。
 */
export interface SessionActivityPayload {
  conversationId: string;
  source: string;
  lastActiveAt: string;
  unreadHint: boolean;
  listInvalidated: boolean;
}

// ─── 方法结果 ───

export interface SessionAcceptedSendResult {
  conversationId: string;
  /** @deprecated 使用 conversationId */
  sessionId: string;
  /** 执行/控制结果的 turn 身份；awaiting 指原任务，当前输入另由 submission 关联。 */
  turnId: string;
  /** 耐久 owner 分配的权威 run 身份；取消与终态补读必须使用该值。 */
  runId?: string;
  /**
   * active 推进会话中的输入被分类为补充继续时附带——发起端据此告知
   * 「已作为当前任务的补充继续推进」；interruptedProxy 表示为处理本次
   * 输入中止了正在执行的推进代理。
   */
  advancementContinuation?: {
    interruptedProxy: boolean;
  };
}

export interface SessionAwaitingRubricResult extends SessionAcceptedSendResult {
  status: "awaiting-rubric-confirmation";
  /** 当前提交的处置；turnId 仍属于待确认的原任务。旧宿主可能不提供此事实。 */
  submission?: {
    turnId: string;
    disposition: "original-saved" | "revision-saved" | "not-saved";
  };
  advancementSessionId: string;
  rubricDraftId: string;
  rubricDraft: RubricContractDraftSnapshot;
}

export interface SessionCancelledRubricResult extends SessionAcceptedSendResult {
  status: "cancelled";
  advancementSessionId: string;
}

/**
 * 主 Agent 已提出推进、草案尚未进入待确认时收到的输入：kept 表示目标不变、这条输入不保存，
 * supplemented 表示记为对原任务的补充。turnId 属于这次输入；推进进展随后经推进事件与会话读取呈现。
 */
export interface SessionAdvancementProposalResult extends SessionAcceptedSendResult {
  status: "advancement-proposal";
  advancementSessionId: string;
  disposition: "kept" | "supplemented";
  /** 推进领域给出的回应文案，接入面原样呈现。 */
  message: string;
}

export interface SessionContractFailedResult extends SessionAcceptedSendResult {
  status: "contract-failed";
  error: { message: string };
}


export interface SessionSettledSubmissionResult extends SessionAcceptedSendResult {
  status: "submission-settled";
  submission: { turnId: string; disposition: "original-saved" | "revision-saved" | "not-saved" };
  message: string;
}
export type SessionInputReceipt = import("@zhixing-ai/core/conversation/application").ConversationInputReceipt
  | { readonly status: "settled"; readonly conversationId: string; readonly turnId: string; readonly result: SessionSendResult };

export type SessionSendResult =
  | SessionSettledSubmissionResult
  | SessionAcceptedSendResult
  | SessionAwaitingRubricResult
  | SessionCancelledRubricResult
  | SessionAdvancementProposalResult
  | SessionContractFailedResult;

export interface SessionAdvancementConfirmResult extends SessionAcceptedSendResult {
  status: "confirmed";
  advancementSessionId: string;
  runStatus: "immediate" | "queued";
  /** 会话契约已生效后，全局准则沉淀的非阻断状态提示。 */
  rubricPublicationMessage?: string;
}

export type SessionRubricPersistenceChoice = RubricDraftPersistenceChoice;

/**
 * 推进详情查询——「判断详情默认折叠、可展开」的展开数据面。
 * open 会话返回当前状态；无 open 时返回最新终态会话（离线错过收场事件后
 * 的回看入口）；从未有推进会话则 detail 为 null。
 * facts 是 core closure 投影（criterionId 锚定标准矩阵含逐条判定理由与
 * 证据摘录 + 已试策略 + usage 合计），lastReview 携最近一轮采信证据全量。
 */
export interface SessionAdvancementDetailResult {
  conversationId: string;
  detail: {
    advancementSessionId: string;
    status: AdvancementSessionStatus;
    rubricTitle?: string;
    exit?: AdvancementExit;
    facts: AdvancementClosureFacts;
    lastReview?: AdvancementRunReview;
  } | null;
}

export interface SessionAdvancementReviseResult {
  conversationId: string;
  /** @deprecated 使用 conversationId */
  sessionId: string;
  status: "revised";
  advancementSessionId: string;
  rubricDraftId: string;
  rubricDraft: RubricContractDraftSnapshot;
}

export type SessionAdvancementCancelResult =
  | {
      conversationId: string;
      sessionId: string;
      status: "cancelled";
      advancementSessionId: string;
    }
  | {
      conversationId: string;
      sessionId: string;
      turnId: string;
      runId?: string;
      status: "direct-execution";
      advancementSessionId: string;
      runStatus: "immediate" | "queued";
    };

/** 重试起草：drafting 已起新一代（结果沿推进事件送达）；unchanged 会话已不在所见那一代，advancementStatus 为当前状态。 */
export interface SessionAdvancementRedraftResult {
  conversationId: string;
  advancementSessionId: string;
  status: "drafting" | "unchanged";
  advancementStatus?: AdvancementSessionStatus;
}

export interface SessionAdvancementStateSnapshot {
  advancementSessionId: string;
  /** 提议阶段（proposed、drafting、draft-failed、draft-uncertain）同属未终结推进。 */
  status: Extract<
    AdvancementSessionStatus,
    "awaiting-rubric-confirmation" | "active" | "proposed" | "drafting" | "draft-failed" | "draft-uncertain"
  >;
  rubricTitle?: string;
  rubricDraftId?: string;
  /** awaiting 时携带草案全文——接入面重建确认面（主动浮现）的素材。 */
  pendingRubricDraft?: RubricContractDraftSnapshot;
  /** 提议会话的原任务轮次与当前起草代次：起草失败页面据此重试、直接执行或取消。 */
  originalTurnId?: string;
  draftGeneration?: number;
  outstandingProxyMessageId?: string;
  lastReview?: {
    id: string;
    runIndex: number;
    /** 会话内验收轮次（review 计数）——runIndex 是对话全局序号，不可作轮次。 */
    round: number;
    decision: AdvancementReviewDecision;
    reviewedAt: string;
  };
}

/** session.list 条目——盘上事实叠加活跃态 */
export interface SessionConversationEntry {
  conversationId: string;
  name: string;
  createdAt: string;
  lastActiveAt: string;
  active: boolean;
  busy: boolean;
  observerCount: number;
  pendingCount: number;
  advancement?: SessionAdvancementStateSnapshot;
  /** 推进状态尚在准备，暂不可知；不等于没有推进。 */
  advancementPreparing?: true;
}

export interface SessionListResult {
  next?: import("@zhixing-ai/core/conversation/application").ConversationDirectoryCursor;
  conversations: SessionConversationEntry[];
  /** 第一方入口当前可用的会话能力；省略等价于无需额外确认。 */
  availability?: ConversationAvailability;
}

/** 能力受限时，变更请求必须携带的显式用户决定。 */
export interface SessionContinuationConsent {
  readonly acceptLimitedCapabilities: true;
}

export interface SessionRenameResult {
  conversationId: string;
  name: string;
}

export interface SessionSubscribeResult {
  subscribed: boolean;
  presentation?: import("./session-presentation.js").SessionPresentationProfile;
}

export interface SessionUnsubscribeResult {
  unsubscribed: boolean;
}

export interface SessionClearResult {
  cleared: true;
}

export interface SessionNewResult {
  conversationId: string;
  name: string;
}

/**
 * 会话归属变更后的用户可见复核摘要。
 * 这里只承载产品语言与计数；可执行确认继续复用 confirmation.* 既有链路。
 */
export type SessionAdoptionReviewResult =
  | {
      status: "ready";
      mergedConversationCount: number;
      appliedRuleCount: number;
      pendingScheduleCount: number;
      pendingRuleCount: number;
      message: string;
    }
  | {
      status: "retry";
      mergedConversationCount: number;
      pendingScheduleCount: number;
      pendingRuleCount: number;
      message: string;
    };

export interface SessionResumeResult {
  conversationId: string;
  name: string;
  /** 会话当前是否活跃(活跃则 subscribe 可立即开始旁观进行中的流) */
  active: boolean;
  busy: boolean;
  advancement?: SessionAdvancementStateSnapshot;
  adoptionReview?: SessionAdoptionReviewResult;
}

/** /task new·done 的动作形(执行体在宿主,语义单一定义于装配实现) */
export type SessionTaskListAction =
  | { kind: "add"; content: string }
  | { kind: "done"; token: string };

export interface SessionTaskListUpdateResult {
  ok: boolean;
  /** 用户可读反馈(成功与失败都有——接入面原样呈现) */
  message: string;
  /** 写后权威快照——发起端用它同步只读视图,不依赖 observer 广播回环。 */
  taskList: TaskListState | null;
}

export interface SessionTaskListResult {
  /** 宿主权威快照;无状态时为 null。 */
  taskList: TaskListState | null;
}

export interface SessionContextBudgetResult {
  budget: ContextBudget;
  turnCount: number;
  calibrationFactor: number;
}

export interface SessionUsageResult extends SessionContextBudgetResult {
  subUsages: readonly RuntimeSubAgentUsageEntry[];
}

export type SessionSecurityResult = ConversationSecurityResult;

export interface SessionCompactResult {
  /** 是否真的发生了折叠(false = 无可压缩内容 / 摘要失败未达风险线 / 未达执行条件) */
  modified: boolean;
  tokensBefore?: number;
  tokensAfter?: number;
  /**
   * 摘要降级信息——达到风险线、以机械截断完成时携带,接入面须如实呈现降级方式与代价:
   * droppedTurns = 移出的已接受配对数;priorContext = 首部处置(removed = 移出了摘要或
   * 恢复内容;already-truncated = 替换的是先前的截断说明;none = 没有首部)
   */
  emergencyFloor?: {
    droppedTurns: number;
    priorContext: "none" | "removed" | "already-truncated";
    error: string;
  };
  /** 摘要失败且未达风险线:窗口未改动,只带回失败原因(与无可压缩内容区分) */
  failure?: { error: string };
}

// ─── workscene 方法结果 ───

export type WorksceneSummary = WorksceneManagementSummary;

export interface WorksceneListResult {
  scenes: WorksceneSummary[];
}

export interface WorksceneEnterResult extends WorksceneEntryResult {
  /** 场景对话的推进状态快照——进入场景即呈现，与 resume 同一裁决。 */
  advancement?: SessionAdvancementStateSnapshot;
}
