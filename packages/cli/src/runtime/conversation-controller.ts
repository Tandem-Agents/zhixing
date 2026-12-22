import { boundedControlProjection } from './control-projection.js';
import { PendingInputReceiptError } from "./rpc-conversation-facade.js";
/**
 * ConversationController —— repl 的会话域控制器(纯接入面形态)。
 *
 * cli 收编后会话状态的唯一权威在核心宿主(窗口 / turnCounter / 持久化全在
 * 宿主侧),cli 持有的只是**当前对话指针**与围绕它的 RPC 编排:
 *
 * - sendTurn:预分配 turnId → send 入队 → 等待该 turn 的 complete 通知
 *   (turn 落定)→ 带出
 *   暂存的 turn 边界控制意图(intent 先于 complete 定向到达,turn 边界统一消费,
 *   与 REPL 原有消费语义对齐);
 * - 主通道喂渲染:delta 通知按当前对话过滤后经 onYield 回调交给渲染器——
 *   主渲染管线一行不改;
 * - abort:打断当前对话的 in-flight turn(宿主侧 abort,complete 随 cleanup
 *   自然到达);
 * - 指针操作:new / resume / clear / rename / compact / 场景 enter·exit 组合
 *   facade 调用与指针维护;"当前在哪个对话 / 场景"是接入面 UI 态,宿主零知识,
 *   模式视图由对话全域键纯函数派生。
 */

import { finalAssistantMessageOf, type AgentYield } from "@zhixing-ai/core/types";
import { advancementExecutionTurnId } from "@zhixing-ai/core/advancement/proposal-identity";
import { validateSessionProcessProjection, type SessionProcessProjection, type SessionProcessSource, type SessionPresentationProfile } from "@zhixing-ai/rpc/session-wire";
import { resolveWorksceneMainReturn } from "@zhixing-ai/core/workscene/application";
import { extractText, generateTurnId, type Message, type MessageInputIdentity, type UserTurnInput, type PostTurnControlOutcome } from "@zhixing-ai/core/types";
import { parseConversationId, WORKSCENE_CONVERSATION_PREFIX } from "@zhixing-ai/core/conversation";
import { isMainConversationId } from "../conversation-selection.js";
import type {
  ConversationStatusNotice,
  FinalFrame,
  StreamFrame,
  ConversationControlCursor,
  ConversationControlFact,
  ConversationControlPage,
  ConversationInputCursor,
  ConversationInputFragment,
  ConversationCommitSummary,
  ConversationBodyCursor,
} from "@zhixing-ai/core/contracts";
import type {
  SessionAdvancementCancelResult,
  SessionCompactResult,
  SessionContextBudgetResult,
  SessionChangedPayload,
  SessionActivityPayload,
  SessionConversationEntry,
  SessionUsageResult,
  WireAgentResult,
  WorksceneSummary,
  SessionAdvancementDetailResult,
  SessionAdoptionReviewResult,
  SessionAdvancementStateSnapshot,
  SessionRubricPersistenceChoice,
  SessionAwaitingRubricResult,
  SessionCancelledRubricResult,
  SessionContractFailedResult,
  SessionSendEngage,
  SessionSendResult,
} from "@zhixing-ai/rpc";
import type { ConversationCommunicationHistory as RunsPage } from "@zhixing-ai/core/conversation/application";
import { RPC_ERROR_CODES, RpcClientError } from "@zhixing-ai/server/client";
import type { RpcConversationFacade, ConversationStatusCursor } from "./rpc-conversation-facade.js";
import type { RpcWorksceneFacade } from "./rpc-workscene-facade.js";
import type { ConversationOutputIdentity, ConversationOutputSource } from "./conversation-output.js";
import { ObservedTextPrefix } from "./observed-text-prefix.js";
import { RunLifecycleTracker, type RunLifecycle } from "./run-lifecycle.js";

/** 当前对话指针 + 模式视图(由全域键派生,场景显示名取自 enter 响应) */
export interface ActiveConversation {
  conversationId: string;
  name: string;
  mode:
    | { kind: "main" }
    | { kind: "workscene"; sceneId: string; sceneName: string };
}

export interface TurnOutcome {
  result: WireAgentResult;
  /** turn 内 LLM 产生的 turn 边界控制意图(定向通知暂存,turn 边界消费) */
  postTurnControl?: PostTurnControlOutcome;
}

export interface AcceptedTurn<Outcome = TurnOutcome> {
  readonly conversationId: string;
  readonly turnId: string;
  readonly runId?: string;
  readonly outcome: Promise<Outcome>;
  /** 输入被分类为 active 推进的补充继续时附带——接入面据此告知用户。 */
  readonly advancementContinuation?: {
    readonly interruptedProxy: boolean;
  };
  /** 会话准则已生效；全局准则库沉淀独立进行。 */
  readonly rubricPublicationMessage?: string;
}

export interface AwaitingRubricConfirmationTurn {
  readonly kind: "awaiting-rubric-confirmation";
  readonly conversationId: string;
  readonly turnId: string;
  readonly advancementSessionId: string;
  readonly rubricDraftId: string;
  readonly rubricDraft: SessionAwaitingRubricResult["rubricDraft"];
  /** 仅 beginUserTurn 有当前提交；恢复旧确认时没有。未知事实不得当作已保存。 */
  readonly submission?: {
    readonly turnId: string;
    readonly disposition: "original-saved" | "revision-saved" | "not-saved" | "unknown";
  };
}

export interface ContractFailedTurn {
  readonly kind: "contract-failed";
  readonly conversationId: string;
  readonly turnId: string;
  readonly error: { readonly message: string };
}

export type AwaitingRubricReferenceTurn = Omit<AwaitingRubricConfirmationTurn, 'rubricDraft'>;
/** 推进操作的目标：原任务轮次与推进会话；待确认时另有草案号，起草失败或结果不明时另有起草代次。 */
export interface AdvancementOperationTarget {
  readonly conversationId: string;
  readonly turnId: string;
  readonly advancementSessionId: string;
  readonly rubricDraftId?: string;
  readonly draftGeneration?: number;
}
export type SessionSendReferenceResult = Exclude<SessionSendResult, SessionAwaitingRubricResult> | Omit<SessionAwaitingRubricResult, 'rubricDraft'>;
export type BeginReferencedUserTurnResult<Outcome = TurnOutcome> = Exclude<BeginUserTurnResult<Outcome>, AwaitingRubricConfirmationTurn> | AwaitingRubricReferenceTurn;

export interface CancelledRubricTurn {
  readonly kind: "cancelled";
  readonly conversationId: string;
  readonly turnId: string;
  readonly advancementSessionId: string;
}

export type SettledSubmissionTurn = { readonly kind: "submission-settled"; readonly conversationId: string; readonly turnId: string; readonly submission: { readonly turnId: string; readonly disposition: "original-saved" | "revision-saved" | "not-saved" | "unknown" }; readonly message: string };

export type BeginUserTurnResult<Outcome = TurnOutcome> =
  | SettledSubmissionTurn
  | { readonly kind: "accepted"; readonly turn: AcceptedTurn<Outcome> }
  | AwaitingRubricConfirmationTurn
  | ContractFailedTurn
  | CancelledRubricTurn;

export type RubricContractCancelResult<Outcome = TurnOutcome> =
  | {
      readonly kind: "cancelled";
      readonly conversationId: string;
      readonly advancementSessionId: string;
    }
  | {
      readonly kind: "direct-execution";
      readonly advancementSessionId: string;
      readonly turn: AcceptedTurn<Outcome>;
    };

export interface BeginTurnOptions {
  readonly engage?: SessionSendEngage;
  readonly onAccepted?: (turn: {
    readonly conversationId: string;
    readonly turnId: string;
  }) => void;
}

/** A failed transport receipt cannot retract matching execution evidence. */
export class AcceptedTurnOutcomeUnknownError extends Error {
  constructor(readonly conversationId: string, readonly turnId: string, cause: unknown) {
    super(`输入已接纳，原运行可能仍在继续，最终结果未知。请在交互终端用 /resume ${conversationId} 查看原对话，确认前勿重复发送。\n${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = 'AcceptedTurnOutcomeUnknownError';
  }
}

export type ExitSceneResult =
  | { kind: "not-in-workscene"; active: ActiveConversation }
  | {
      kind: "returned";
      active: ActiveConversation;
      /** 返回的主对话有推进状态时携带——切换即呈现。 */
      advancement?: SessionAdvancementStateSnapshot;
    }
  | {
      kind: "fallback-latest" | "fallback-new";
      active: ActiveConversation;
      missingConversationId: string;
      advancement?: SessionAdvancementStateSnapshot;
    };

export type SetCurrentSceneWorkdirResult =
  | {
      kind: "reentered";
      active: ActiveConversation;
      scene: WorksceneSummary;
      advancement?: SessionAdvancementStateSnapshot;
    }
  | { kind: "scene-mismatch"; active: ActiveConversation }
  | { kind: "scene-missing"; active: ActiveConversation; error: unknown }
  | { kind: "set-failed"; active: ActiveConversation; error: unknown }
  | {
      kind: "enter-failed";
      active: ActiveConversation;
      scene: WorksceneSummary;
      error: unknown;
    };

export type SessionChangeReaction =
  | { kind: "ignored" }
  | { kind: "renamed"; name: string }
  | { kind: "cleared" }
  | { kind: "deleted" };

export interface ConversationControllerOptions<Outcome = TurnOutcome> {
  conversation: RpcConversationFacade;
  workscene: RpcWorksceneFacade;
  /** 主通道还原:当前对话的 AgentYield 流(渲染器 handleEvent 的喂入点) */
  onYield: (event: AgentYield, source: ConversationOutputSource) => void;
  /** Display projection is separate from durable completion and canonical frames. */
  onProcess?: (projection: SessionProcessProjection) => void;
  presentationProfile?: SessionPresentationProfile;
  /** 同一当前对话里,非本接入面发起的 turn 开始产出。 */
  onObservedTurnDelta?: (turn: ObservedTurnNotification) => void;
  onObservedInputs?: (turn: ObservedTurnNotification & {
    readonly inputs: readonly {
      readonly text: string;
      readonly identity?: MessageInputIdentity;
      readonly programOrigin?: true;
    }[];
  }) => void;
  /** Observer/body stream ended (including closed/gap); not domain finality. */
  onObservedTurnComplete?: (turn: ObservedTurnNotification) => void;
  /** 非当前对话发生外部活动；只用于工作台提示或列表刷新，不携带内容。 */
  onActivity?: (activity: SessionActivityPayload) => void;
  onNotice?: (message: string) => void;
  /** 当前对话里运行的权威生命周期有变化：接入面经 runLifecycles() 读取快照，投影状态说明与停止主体 */
  onRunLifecycle?: () => void;
  /** 权威状态确证了运行的新执行尝试，旧尝试的过程展示作废：接入面丢弃该运行的旧过程，新尝试的帧重新开始 */
  onProcessAttempt?: (source: { readonly conversationId: string; readonly runId: string; readonly turnId?: string }) => void;
  /** Consume the complete result synchronously, including when completion
   * precedes the send receipt. Only this surface's projection remains in its
   * waiter promise; legacy consumers retain the original outcome by default. */
  projectOutcome?: (outcome: TurnOutcome) => Outcome;
  projectCommittedOutcome?: (summary: ConversationCommitSummary) => Outcome;
  /** Authoritative completion or terminal status, independent of body drain. */
  onRunTerminal?: (turn: ObservedTurnNotification) => void;
  onRecoveryState?: (state: 'idle' | 'retrying' | 'blocked') => void;
  /** The terminal reads finite durable pages; live control frames only wake it. */
  pagedRecovery?: boolean;
  onObservedInputFragment?: (input: ConversationInputFragment & { conversationId: string; runId: string }) => Promise<void>;
  onRecoveryYield?: (event: AgentYield, source: ConversationOutputSource) => Promise<void>;
  /** Confirms the queued live prefix even when Final has no missing text. */
  onRecoveryDrain?: (turn: ObservedTurnNotification) => Promise<void>;
  onRecoveryReset?: (conversationId: string, current: () => boolean) => Promise<void>;
  historyRunIds?: () => readonly string[];
  /** 已显示历史首页冻结的本地权威边界；控制恢复从这里起步，边界之前只补齐仍有义务的运行。 */
  historyThrough?: () => import('@zhixing-ai/core/authority').DurableLogCheckpoint | undefined;
}

export interface InitialConversationSelection {
  active: ActiveConversation;
  resumedConversationName: string | null;
  /** 恢复对话的推进状态快照——awaiting 浮现与 active 提示的素材。 */
  advancement?: SessionAdvancementStateSnapshot;
  adoptionReview?: SessionAdoptionReviewResult;
}

export class ConversationContinuationDeclinedError extends Error {
  constructor() {
    super("已取消使用受限会话能力；完整能力恢复后可继续。");
    this.name = "ConversationContinuationDeclinedError";
  }
}

export interface ObservedTurnNotification extends ConversationOutputIdentity {}

interface DurableRunWatch {
  readonly conversationId: string;
  readonly turnId: string;
  /** 本接入面的接纳先后：生命周期按它恢复本地输入的归属与顺序 */
  readonly order: number;
  statusRevision: number;
  finalRequested?: boolean;
}

/** Only the current fact owns retry progress. A failed later fragment must not
 * replay a fragment whose display consumer has already acknowledged it. */
interface RecoveryProgress {
  inputCursor?: ConversationInputCursor;
  inputsDone?: boolean;
  communication?: boolean;
  before?: { shardId: string; runIndex: number };
  localSettled?: boolean;
}
class RecoveryGenerationChanged extends Error {}

/** 由全域键派生模式视图;场景名后补(enter 响应 / list 查询) */
function deriveMode(
  conversationId: string,
  sceneName?: string,
): ActiveConversation["mode"] {
  const { scope } = parseConversationId(conversationId);
  if (scope.kind === "workscene") {
    return {
      kind: "workscene",
      sceneId: scope.sceneId,
      sceneName: sceneName ?? scope.sceneId,
    };
  }
  return { kind: "main" };
}

/**
 * REPL 启动恢复当前 main 指针。session.list 只是候选快照;多接入面下候选
 * 可能在 list 与 resume 之间被其它端删除,必须逐个 resumeIfExists 校验。
 * 工作场景不作为启动落点——它需要明确的进入/退出返回锚;全部 main 候选
 * 失效时新建主对话,而不是让启动失败。
 */
export async function selectInitialConversation(
  conversation: Pick<
    RpcConversationFacade,
    "list" | "resumeIfExists" | "newConversation"
  > &
    Partial<
      Pick<
        RpcConversationFacade,
        "pendingContinuationConfirmation" | "confirmContinuation" | "listPage"
      >
    >,
  options: {
    readonly confirmContinuation?: (
      unavailableCapabilities: readonly string[],
    ) => boolean | Promise<boolean>;
  } = {},
): Promise<InitialConversationSelection> {
  let page = conversation.listPage ? await conversation.listPage({ limit: 24 }) : { conversations: await conversation.list(), next: undefined };
  const unavailableCapabilities =
    conversation.pendingContinuationConfirmation?.() ?? null;
  if (unavailableCapabilities) {
    const accepted = await options.confirmContinuation?.(
      unavailableCapabilities,
    );
    if (accepted !== true) throw new ConversationContinuationDeclinedError();
    conversation.confirmContinuation?.();
  }
  for (;;) {
  for (const candidate of page.conversations) {
    if (!isMainConversationId(candidate.conversationId)) continue;
    const resumed = await conversation.resumeIfExists(candidate.conversationId);
    if (!resumed) continue;
    return {
      active: toActiveConversation(resumed),
      resumedConversationName: resumed.name,
      ...(resumed.advancement ? { advancement: resumed.advancement } : {}),
      ...(resumed.adoptionReview
        ? { adoptionReview: resumed.adoptionReview }
        : {}),
    };
  }

  if (!page.next || !conversation.listPage) break;
  page = await conversation.listPage({ limit: 24, after: page.next });
  }
  const created = await conversation.newConversation();
  return {
    active: toActiveConversation(created),
    resumedConversationName: null,
  };
}

export class ConversationController<Outcome = TurnOutcome> {
  private active: ActiveConversation;
  private observedConversationId: string | null = null;
  /**
   * 进行中的切换目标谓词——切换型 RPC（resume / 进出场景）期间宿主会同步
   * 发出恢复期控制事件，通知帧先于 RPC 响应到达，而 current 要到响应后才
   * 切换；没有这个过渡窗口的放行，事件恒被「只看当前对话」的过滤丢弃。
   */
  private pendingSwitchTarget: ((conversationId: string) => boolean) | null =
    null;
  private readonly waiters = new Map<string, (outcome: TurnOutcome | { committed: ConversationCommitSummary }) => void>();
  // Receipt lifetime only: an already settled execution survives a late RPC
  // error, without retaining completed outcomes or introducing another owner.
  private readonly completedOutcomes = new WeakSet<Promise<Outcome>>();
  private readonly acceptedOutcomes = new WeakMap<Promise<Outcome>, { conversationId: string; turnId: string }>();
  private readonly pendingPostTurnControls = new Map<string, PostTurnControlOutcome>();
  private readonly localTurnsByConversation = new Map<string, string>();
  private readonly localOutput = new Map<string, { conversationId: string; text: ObservedTextPrefix; recovering: boolean; pendingReceipt: boolean }>();
  private readonly processRuns = new Map<string, { source: SessionProcessSource; text: ObservedTextPrefix; lastSeq: number; closed: boolean; historyRendered: boolean }>();
  private readonly processHistory = new Map<string, true>();
  /** 当前对话里运行的权威生命周期与当前执行尝试身份（有界） */
  private readonly lifecycles = new RunLifecycleTracker();
  private acceptOrder = 0;
  private wakeReceipt?: () => void;
  private readonly durableRuns = new Map<string, DurableRunWatch>();
  private readonly durableRunByTurn = new Map<string, string>();
  private readonly pendingFinals = new Map<string, FinalFrame>();
  private readonly finalRevisionByConversation = new Map<string, number>();
  private readonly pendingStatuses = new Map<string, ConversationStatusNotice>();
  private readonly finalLookups = new Map<string, Promise<void>>();
  private readonly continuationFinalLookups = new Map<string, Promise<void>>();
  private readonly continuationStatusLookups = new Map<string, Promise<void>>();
  private readonly notificationHistoryBatches = new Map<string, { consume(page: RunsPage): void; reject(error: unknown): void }[]>();
  private readonly controlPageBatches = new Map<string, { resolve(page: ConversationControlPage): void; reject(error: unknown): void }[]>();
  private lookupScheduled?: ReturnType<typeof setImmediate>;
  private recoveryCursor?: ConversationControlCursor;
  private recoveryRequested = false;
  private recoveryWork?: Promise<void>;
  private recoveryTimer?: ReturnType<typeof setTimeout>;
  private completionCursor?: ConversationControlCursor;
  private completionScan?: Promise<void>;
  private completionScanRequested = false;
  private completionRetry?: ReturnType<typeof setTimeout>;
  private completionFailures = 0;
  private recoveryFailures = 0;
  private recoveryBlocked = false;
  private recoveryFactProgress?: { key: string; progress: RecoveryProgress };
  private recoveryVersion = 0;
  private presentationRevision = 0;
  private acceptedPresentation: SessionPresentationProfile = 'default';
  get presentationProfile(): SessionPresentationProfile { return this.acceptedPresentation; }
  private recoveryResetRequested = false;
  private recoveryDeleted = false;
  private readonly observedContinuations = new Map<string, {
    conversationId: string;
    communication?: boolean;
    sequences: Map<string, number>;
    text: ObservedTextPrefix;
    streamIncomplete?: boolean;
    settled: boolean;
    terminalInputsReconciled?: boolean;
    recovering?: boolean;
    localTurnId?: string;
    completionKnown?: boolean;
    completion?: ConversationCommitSummary;
  }>();
  /**
   * 由本地回合负责展示的运行（输入、过程与终态都已在该回合显示）。与旁观记录分开保存、只由本地回合写入：
   * 恢复扫描会为大量历史运行写旁观记录，不能把这里挤掉。此后的恢复与迟到通知只把该回合尚未显示的正文
   * 补进同一回合，不再把它的输入、状态或正文当作旁观运行重新展示。
   */
  private readonly localRunTurns = new Map<string, { readonly turnId: string; readonly text: ObservedTextPrefix }>();
  /** 两条恢复链各自尚未交给消费者的精确补齐事实（按源顺序），只在新边界扫描时取得、随页成功消费前移 */
  private recoveryExact: { readonly conversationId: string; readonly entries: readonly ExactFact[] } | undefined;
  private completionExact: { readonly conversationId: string; readonly entries: readonly ExactFact[] } | undefined;
  private readonly turnOutcomes = new Map<string, Promise<Outcome>>();
  private readonly pendingAbortByTurn = new Map<
    string,
    {
      readonly requestId: string;
      readonly promise: Promise<void>;
      readonly resolve: () => void;
      readonly reject: (error: unknown) => void;
    }
  >();
  private readonly localTurnAcceptances = new Map<
    string,
    (turn: { readonly conversationId: string; readonly turnId: string }) => void
  >();
  private readonly unsubscribes: Array<() => void>;
  private disposed = false;
  private readonly focusedTaskByConversation = new Map<string, string>();

  constructor(
    private readonly opts: ConversationControllerOptions<Outcome>,
    initial: ActiveConversation,
  ) {
    this.active = initial;
    const peerDeltas = new Map<string, ObservedTextPrefix>();
    this.unsubscribes = [
      opts.conversation.onProcess?.(value => this.consumeProcess(value)) ?? (() => {}),
      opts.conversation.onAssignmentStream((frame) => this.consumeContinuationFrame(frame)),
      // 主通道:当前对话的产出流喂渲染(旁观帧同样可见——多端同看一个 turn)
      opts.conversation.onDelta((p) => {
        if (p.conversationId !== this.active.conversationId) return;
        if (this.opts.pagedRecovery && (this.recoveryResetRequested || this.recoveryDeleted)) return;
        const localTurnId = this.localTurnsByConversation.get(p.conversationId);
        const output = this.localOutput.get(p.turnId);
        if (output?.recovering) return;
        if (localTurnId && p.turnId !== localTurnId) return;
        if (localTurnId && p.turnId === localTurnId) {
          this.markLocalTurnAccepted({
            conversationId: p.conversationId,
            turnId: p.turnId,
          });
        } else {
          this.opts.onObservedTurnDelta?.({
            conversationId: p.conversationId,
            turnId: p.turnId,
          });
        }
        const runId = this.durableRunByTurn.get(p.turnId);
        const emit = (event: AgentYield) => this.opts.onYield(event, {
          conversationId: p.conversationId, turnId: p.turnId, ...(runId ? { runId } : {}), kind: "delta", notification: p,
        });
        if (output) output.text.observe(p.delta, emit);
        else {
          const key = JSON.stringify([p.conversationId, p.turnId]);
          const text = peerDeltas.get(key) ?? new ObservedTextPrefix();
          rememberBounded(peerDeltas, key, text);
          text.observe(p.delta, emit);
        }
      }),
      // 控制意图:仅发起连接可达,先于 complete;暂存到 turn 落定统一消费
      opts.conversation.onPostTurnControlIntent((p) => {
        this.pendingPostTurnControls.set(p.turnId, {
          intent: p.intent,
          ...(p.conflict ? { conflict: p.conflict } : {}),
        });
      }),
      opts.conversation.onComplete((p) => {
        const key = JSON.stringify([p.conversationId, p.turnId]);
        const prefix = this.localOutput.get(p.turnId)?.text ?? peerDeltas.get(key);
        peerDeltas.delete(key);
        if (this.opts.pagedRecovery) { if (p.conversationId === this.active.conversationId) this.wakeRecovery(); return; }
        if (prefix && p.conversationId === this.active.conversationId && p.result.reason === "completed" && p.result.message) {
          const runId = this.durableRunByTurn.get(p.turnId);
          if (runId) this.markProcessHistoryRendered(runId);
          if (p.reply !== undefined) prefix.select(p.reply);
          for (const text of prefix.remaining(p.result.message)) {
            this.opts.onYield({ type: "text_delta", text }, {
              kind: "complete", notification: p, conversationId: p.conversationId, turnId: p.turnId, runId,
            });
            prefix.append(text);
          }
        }
        if (!this.waiters.has(p.turnId)) {
          if (
            p.conversationId === this.active.conversationId &&
            !this.isLocalTurn({
              conversationId: p.conversationId,
              turnId: p.turnId,
            })
          ) {
            this.opts.onObservedTurnComplete?.({
              conversationId: p.conversationId,
              turnId: p.turnId,
            });
          }
          return;
        }
        if (this.localTurnsByConversation.get(p.conversationId) === p.turnId) {
          this.finishTurn(p.conversationId, p.turnId, p.result);
        }
      }),
      opts.conversation.onFinal((frame) => {
        if (this.opts.pagedRecovery) { if (frame.conversationId === this.active.conversationId) { this.requestCompletion(frame); this.wakeRecovery(); } return; }
        this.consumeFinal(frame);
      }),
      opts.conversation.onStatus((notice) => {
        if (this.opts.pagedRecovery) {
          if (notice.ref.conversationId === this.active.conversationId) {
            // 实时状态是权威事实：直接进入生命周期（按修订去重），不必等有序正文恢复
            this.applyLifecycleStatus(notice);
            if (notice.state === 'uncertain-closed' && notice.resultingState === 'committed') this.requestCompletion(notice.ref);
            const result = terminalResultForStatus(notice), watch = this.durableRuns.get(notice.ref.runId);
            if (result && watch && notice.statusRevision > watch.statusRevision) {
              watch.statusRevision = notice.statusRevision;
              this.finishTurn(watch.conversationId, watch.turnId, result);
            }
            this.wakeRecovery();
          }
          return;
        }
        this.consumeStatus(notice);
      }),
      opts.conversation.onActivity((p) => {
        if (p.conversationId === this.active.conversationId) return;
        this.opts.onActivity?.(p);
      }),
    ];
  }

  get current(): ActiveConversation {
    return this.active;
  }

  isLocalTurn(turn: ObservedTurnNotification): boolean {
    if (!turn.turnId) return false;
    return (
      this.localTurnsByConversation.get(turn.conversationId) === turn.turnId
    );
  }

  /** 启动当前指针对应的 observer 订阅。非活跃会话返回 false 时静默降级。 */
  async start(): Promise<void> {
    await this.subscribeActive();
  }

  /**
   * 宿主换代后服务端 observer 名册已重建,但 cli 当前指针不变。这里强制
   * 重挂当前对话 observer,保持 conversation 领域订阅由 controller 单点维护。
   */
  async reattachActiveObserver(options: { reloadHistory?: boolean } = {}): Promise<void> {
    this.presentationRevision++;
    this.processRuns.clear();
    if (this.opts.pagedRecovery && options.reloadHistory) {
      this.recoveryVersion++; this.recoveryResetRequested = true; this.wakeReceipt?.();
    }
    this.observedConversationId = null;
    await this.subscribeActive();
    if (this.opts.pagedRecovery) { this.wakeRecovery(); return; }
    await this.reconcileDurableRuns();
    await this.reconcileObservedRuns();
  }

  /** 切当前对话指针(纯 UI 态变更,无宿主副作用)。 */
  /** 当前对话里运行的权威生命周期快照（有界）：接入面据此投影状态说明与停止主体 */
  runLifecycles(): readonly RunLifecycle[] {
    return this.lifecycles.snapshot(this.active.conversationId);
  }

  /** 该运行在本接入面还有未结清的本地等待：它的终态会由本地跟随写出实际结果。终态到达时随即释放，须在等待别的回复之前取 */
  followsRun(runId: string): boolean {
    return this.durableRuns.has(runId);
  }

  /**
   * 权威状态事实进入生命周期（实时通知、控制扫描与恢复页共用，按修订去重）。本地跟随的运行补上本接入面的归属；
   * 确证到新的执行尝试时，作废属于旧尝试的过程条目，并让接入面清掉旧尝试的展示（含它留下的已结束标记）。
   */
  private applyLifecycleStatus(notice: ConversationStatusNotice): void {
    const { conversationId, runId } = notice.ref;
    if (conversationId !== this.active.conversationId) return;
    const { changed, attemptChanged, newAttempt } = this.lifecycles.status(notice);
    const watch = this.durableRuns.get(runId);
    const owned = !!watch && watch.conversationId === conversationId &&
      this.lifecycles.receipt(conversationId, runId, watch.turnId, watch.order);
    if (!changed && !owned) return;
    if (attemptChanged || newAttempt) {
      const attempt = this.lifecycles.get(runId)?.assignmentId, process = this.processRuns.get(runId);
      const stale = !!attempt && !!process && process.source.assignmentId !== attempt;
      if (stale) { process.text.reset(); this.processRuns.delete(runId); }
      if (stale || newAttempt) {
        const turnId = this.lifecycles.get(runId)?.turnId ?? process?.source.turnId;
        this.opts.onProcessAttempt?.({ conversationId, runId, ...(turnId ? { turnId } : {}) });
      }
    }
    this.opts.onRunLifecycle?.();
  }

  /** 已查证的提交终态（不是未查证的 final 通知） */
  private applyLifecycleFinal(conversationId: string, runId: string): void {
    if (conversationId === this.active.conversationId && this.lifecycles.final(conversationId, runId)) this.opts.onRunLifecycle?.();
  }

  /** 按本地跟随记录恢复当前对话里本接入面输入的归属与接纳顺序（切换回来时） */
  private seedLocalLifecycles(conversationId: string): void {
    for (const [runId, watch] of this.durableRuns) {
      if (watch.conversationId === conversationId) this.lifecycles.receipt(conversationId, runId, watch.turnId, watch.order);
    }
  }

  private resetLifecycles(): void {
    this.lifecycles.clear();
    this.opts.onRunLifecycle?.();
  }

  setActive(next: ActiveConversation): void {
    if (next.conversationId !== this.active.conversationId) this.presentationRevision++;
    if (next.conversationId !== this.active.conversationId) { this.processRuns.clear(); this.processHistory.clear(); this.lifecycles.clear(); }
    if (next.conversationId !== this.active.conversationId) { this.recoveryVersion++; this.recoveryDeleted = false; this.recoveryResetRequested = this.opts.pagedRecovery === true; }
    const switched = next.conversationId !== this.active.conversationId;
    this.active = next;
    // 换到别的对话：旧对话的生命周期已清空；本接入面在这个对话里仍在跟随的输入按原有归属与顺序恢复，其余由恢复事实重建
    if (switched) { this.seedLocalLifecycles(next.conversationId); this.opts.onRunLifecycle?.(); }
    this.wakeReceipt?.();
  }

  private async switchActive(next: ActiveConversation): Promise<void> {
    const prevObserved = this.observedConversationId;
    this.setActive(next);
    if (prevObserved && prevObserved !== next.conversationId) {
      await this.opts.conversation.unsubscribe(prevObserved).catch(() => {});
      this.observedConversationId = null;
    }
    await this.subscribeActive();
  }

  private async subscribeActive(): Promise<void> {
    if (this.observedConversationId === this.active.conversationId) return;
    const conversationId = this.active.conversationId;
    const revision = ++this.presentationRevision;
    const after = this.finalRevisionByConversation.get(conversationId) ?? 0;
    let accepted: SessionPresentationProfile = 'default';
    const ok = this.opts.presentationProfile
      ? await this.opts.conversation.subscribePresentation(conversationId, this.opts.presentationProfile, after, this.opts.pagedRecovery ? false : undefined).then(result => { accepted = result.presentation ?? 'default'; return result.subscribed; })
        .catch(() => this.opts.conversation.subscribe(conversationId, after, ...(this.opts.pagedRecovery ? [false] as const : [])).catch(() => false))
      : await this.opts.conversation.subscribe(conversationId, after, ...(this.opts.pagedRecovery ? [false] as const : [])).catch(() => false);
    if (this.disposed || revision !== this.presentationRevision || conversationId !== this.active.conversationId) return;
    this.acceptedPresentation = accepted;
    this.observedConversationId = ok ? conversationId : null;
    if (ok && this.opts.pagedRecovery) this.wakeRecovery();
  }

  async setPresentationProfile(profile: SessionPresentationProfile): Promise<boolean> {
    this.opts.presentationProfile = profile;
    if (this.observedConversationId !== this.active.conversationId) return false;
    const conversationId = this.active.conversationId, revision = ++this.presentationRevision;
    const result = await this.opts.conversation.subscribePresentation(conversationId, profile,
      this.finalRevisionByConversation.get(conversationId) ?? 0, false);
    if (this.disposed || revision !== this.presentationRevision || conversationId !== this.active.conversationId) return false;
    if (result.subscribed) this.acceptedPresentation = result.presentation ?? 'default';
    return result.subscribed && this.acceptedPresentation === profile;
  }

  // ─── turn 执行 ───

  /**
   * 发送一个 turn，宿主接受后返回 outcome waiter。turnId 与 complete waiter
   * 先于 send 挂上——loopback 下推送可能先于 request 响应到达,后挂必丢。
   * send 失败(BUSY / 宿主不可达)时撤 waiter 并原样抛出。
   */
  async beginTurn(
    input: string | UserTurnInput,
    options: BeginTurnOptions = {},
  ): Promise<AcceptedTurn<Outcome>> {
    const result = await this.beginUserTurn(input, options);
    if (result.kind === "accepted") return result.turn;
    throw new Error(
      `ConversationController: received control-plane result "${result.kind}" in beginTurn`,
    );
  }

  /**
   * 发送用户输入。普通执行返回 accepted turn；推进准则确认等控制面结果
   * 不等待 session.complete，由接入面继续承接。
   */
  beginUserTurn(
    input: string | UserTurnInput,
    options: BeginTurnOptions = {},
  ): Promise<BeginUserTurnResult<Outcome>> {
    return this.beginPreparedUserTurn((target, turnId) => options.engage
      ? this.opts.conversation.send(input, target, turnId, { engage: options.engage })
      : this.opts.conversation.send(input, target, turnId), options);
  }

  /** The terminal can prepare a cold request from an input ID after the waiter
   * is registered. This callback's hot preparation frame ends independently of
   * the receipt wait; every send result still uses the same D06 decisions. */
  beginPreparedUserTurn(
    send: (conversationId: string, turnId: string) => Promise<SessionSendResult>,
    options: BeginTurnOptions = {},
  ): Promise<BeginUserTurnResult<Outcome>> {
    const target = this.active.conversationId;
    const turnId = generateTurnId();
    const outcome = this.attachTurnWaiter(target, turnId, options);
    let request: Promise<SessionSendResult>;
    try { request = send(target, turnId); }
    catch (error) { request = Promise.reject(error); }
    return this.finishUserTurn(request, target, turnId, outcome, options);
  }

  /** The terminal retains the durable rubric identity, then reads its current
   * detail only while presenting that one control surface. D06 is unchanged. */
  async beginReferencedUserTurn(send: (conversationId: string, turnId: string) => Promise<SessionSendReferenceResult>, options: BeginTurnOptions = {}): Promise<BeginReferencedUserTurnResult<Outcome>> {
    const target = this.active.conversationId, turnId = generateTurnId();
    const outcome = this.attachTurnWaiter(target, turnId, options);
    let request: Promise<SessionSendReferenceResult>;
    try { request = send(target, turnId); } catch (error) { request = Promise.reject(error); }
    return this.finishReferencedUserTurn(request, target, turnId, outcome, options);
  }

  private async finishReferencedUserTurn(request: Promise<SessionSendReferenceResult>, target: string, turnId: string,
    outcome: Promise<Outcome>, options: BeginTurnOptions): Promise<BeginReferencedUserTurnResult<Outcome>> {
    try {
      const result = await request;
      if ('status' in result && result.status === 'awaiting-rubric-confirmation') {
        this.observedConversationId = target; this.discardTurnWaiter(target, turnId);
        return { kind: 'awaiting-rubric-confirmation', conversationId: result.conversationId, turnId: result.turnId,
          advancementSessionId: result.advancementSessionId, rubricDraftId: result.rubricDraftId,
          submission: { turnId, disposition: result.submission?.turnId === turnId ? result.submission.disposition : 'unknown' } };
      }
      return await this.finishUserTurn(Promise.resolve(result), target, turnId, outcome, options);
    } catch (error) {
      const accepted = this.completedTurnAfterError(target, turnId, outcome);
      if (accepted) return { kind: 'accepted', turn: accepted };
      if (!(error instanceof PendingInputReceiptError)) this.discardTurnWaiter(target, turnId);
      throw this.turnReceiptFailure(error, outcome);
    }
  }

  private async finishUserTurn(
    request: Promise<SessionSendResult>, target: string, turnId: string,
    initialOutcome: Promise<Outcome>, options: BeginTurnOptions,
  ): Promise<BeginUserTurnResult<Outcome>> {
    let outcome = initialOutcome;
    let currentTurnId = turnId;
    try {
      const sendResult = await request;
      this.observedConversationId = target;
      if (isAwaitingRubricResult(sendResult)) {
        this.discardTurnWaiter(target, turnId);
        return {
          kind: "awaiting-rubric-confirmation",
          conversationId: sendResult.conversationId,
          turnId: sendResult.turnId,
          advancementSessionId: sendResult.advancementSessionId,
          rubricDraftId: sendResult.rubricDraftId,
          rubricDraft: sendResult.rubricDraft,
          submission: {
            turnId,
            disposition: sendResult.submission?.turnId === turnId
              ? sendResult.submission.disposition
              : "unknown",
          },
        };
      }

      if ("status" in sendResult && sendResult.status === "submission-settled") {
        this.discardTurnWaiter(target, turnId);
        return { kind: "submission-settled", conversationId: target, turnId,
          submission: { turnId, disposition: sendResult.submission.turnId === turnId ? sendResult.submission.disposition : "unknown" },
          message: sendResult.message };
      }
      if (isContractFailedResult(sendResult)) {
        this.discardTurnWaiter(target, turnId);
        return {
          kind: "contract-failed",
          conversationId: sendResult.conversationId,
          turnId: sendResult.turnId,
          error: sendResult.error,
        };
      }
      if (isCancelledRubricResult(sendResult)) {
        this.discardTurnWaiter(target, turnId);
        return {
          kind: "cancelled",
          conversationId: sendResult.conversationId,
          turnId: sendResult.turnId,
          advancementSessionId: sendResult.advancementSessionId,
        };
      }
      if ("status" in sendResult && sendResult.status === "advancement-proposal") {
        // 提议阶段的输入不启动运行：目标不变（不保存）或记为补充（已保存），推进进展随后经推进事件呈现
        this.discardTurnWaiter(target, turnId);
        return { kind: "submission-settled", conversationId: target, turnId,
          submission: { turnId, disposition: sendResult.disposition === "supplemented" ? "revision-saved" : "not-saved" },
          message: sendResult.message };
      }
      const acceptedId = sendResult.turnId;
      if (acceptedId !== turnId) {
        // 自然语言“直接执行”接纳的是待确认原任务。沿其耐久 run 收敛，不把当前输入 ID 当执行 ID。
        const pendingAbort = this.pendingAbortByTurn.get(turnId);
        // 身份改挂不是取消完成；保留原请求及等待者，交给实际 run 的登记路径下发。
        this.pendingAbortByTurn.delete(turnId);
        this.discardTurnWaiter(target, turnId);
        outcome = this.attachTurnWaiter(target, acceptedId, options);
        currentTurnId = acceptedId;
        if (pendingAbort) this.pendingAbortByTurn.set(acceptedId, pendingAbort);
      }
      this.registerDurableRun(target, acceptedId, sendResult.runId);
      this.markLocalTurnAccepted({ conversationId: target, turnId: acceptedId });
      return {
        kind: "accepted",
        turn: {
          conversationId: target,
          turnId: acceptedId,
          ...(sendResult.runId ? { runId: sendResult.runId } : {}),
          outcome,
          ...(sendResult.advancementContinuation
            ? { advancementContinuation: sendResult.advancementContinuation }
            : {}),
        },
      };
    } catch (err) {
      const accepted = this.completedTurnAfterError(target, currentTurnId, outcome);
      if (accepted) return { kind: 'accepted', turn: accepted };
      if (!(err instanceof PendingInputReceiptError)) this.discardTurnWaiter(target, currentTurnId);
      throw this.turnReceiptFailure(err, outcome);
    }
  }

  /** 发送一个 turn 并等待落定。 */
  async sendTurn(input: string | UserTurnInput): Promise<Outcome> {
    return (await this.beginTurn(input)).outcome;
  }

  /** Reconcile the original operation even after a refreshed draft changed its
   * parameters. This follows/cancels the original run, never the new button. */
  async reconcileRubricSubmission(pending: AdvancementOperationTarget): Promise<BeginReferencedUserTurnResult<Outcome> | undefined> {
    const turnId = this.pendingAdvancementTurnId(pending);
    if (!turnId) return undefined;
    const outcome = this.attachTurnWaiter(pending.conversationId, turnId);
    const receipt = this.opts.conversation.consumePendingAdvancement<SessionSendReferenceResult>(pending.conversationId,
      result => {
        if ('status' in result && result.status === 'awaiting-rubric-confirmation') {
          const { rubricDraft: _draft, ...identity } = result;
          return boundedControlProjection(identity, 8192);
        }
        return boundedControlProjection(result, 8192);
      }).then(result => {
        if (!result) throw new Error("待核对操作身份已变化，请重新查看。");
        return result;
      });
    return this.finishReferencedUserTurn(receipt, pending.conversationId, turnId, outcome, {});
  }

  /** 尚待核对的推进操作会落到哪个 turn：确认由原始输入与被确认的草案派生，降级由原始输入派生；修订与单纯取消不执行，沿用原始输入身份。 */
  private pendingAdvancementTurnId(pending: AdvancementOperationTarget): string | undefined {
    const operation = this.opts.conversation.pendingAdvancementOperation(pending.conversationId);
    if (!operation) return undefined;
    const { method, params } = operation;
    if (method === "session.advancementConfirm" && typeof params.rubricDraftId === "string") {
      return advancementExecutionTurnId(pending.turnId, "advancement", params.rubricDraftId);
    }
    if (method === "session.advancementCancel" && params.executeOriginal === true) {
      return advancementExecutionTurnId(pending.turnId, "direct");
    }
    return pending.turnId;
  }

  /** 推进操作的回执待核对时，只保留与待核对操作同一执行身份的等待；被门面拒绝的另一项操作撤回自己的等待，本地运行指针还给挂载前的运行。 */
  private settleRejectedAdvancementWaiter(pending: AdvancementOperationTarget, turnId: string, previousLocal: string | undefined): void {
    if (this.pendingAdvancementTurnId(pending) === turnId) return;
    this.discardTurnWaiter(pending.conversationId, turnId);
    if (previousLocal && previousLocal !== turnId && this.turnOutcomes.has(previousLocal)) {
      this.localTurnsByConversation.set(pending.conversationId, previousLocal);
    }
  }

  async confirmRubricContract(
    pending: AwaitingRubricConfirmationTurn,
    options: BeginTurnOptions & {
      readonly rubricPersistence?: SessionRubricPersistenceChoice;
    } = {},
  ): Promise<AcceptedTurn<Outcome>> {
    // 确认后执行原任务的 turn 由原始输入身份与被确认的草案派生，与宿主同算，先挂等待再发确认
    const executionTurnId = advancementExecutionTurnId(pending.turnId, "advancement", pending.rubricDraftId);
    const previousLocal = this.localTurnsByConversation.get(pending.conversationId);
    const outcome = this.attachTurnWaiter(
      pending.conversationId,
      executionTurnId,
      options,
    );
    try {
      const result = await this.opts.conversation.confirmAdvancement(
        pending.conversationId,
        pending.advancementSessionId,
        pending.rubricDraftId,
        options.rubricPersistence,
      );
      if (result.turnId !== executionTurnId) {
        throw new Error(
          `ConversationController: advancement confirm returned unexpected turnId "${result.turnId}"`,
        );
      }
      this.observedConversationId = pending.conversationId;
      this.registerDurableRun(
        pending.conversationId,
        executionTurnId,
        result.runId,
      );
      this.markLocalTurnAccepted({
        conversationId: pending.conversationId,
        turnId: executionTurnId,
        ...(result.runId ? { runId: result.runId } : {}),
      });
      return {
        conversationId: pending.conversationId,
        turnId: executionTurnId,
        outcome,
        ...(result.rubricPublicationMessage
          ? { rubricPublicationMessage: result.rubricPublicationMessage }
          : {}),
      };
    } catch (err) {
      const accepted = this.completedTurnAfterError(pending.conversationId, executionTurnId, outcome);
      if (accepted) return accepted;
      if (!(err instanceof PendingInputReceiptError)) this.discardTurnWaiter(pending.conversationId, executionTurnId);
      else this.settleRejectedAdvancementWaiter(pending, executionTurnId, previousLocal);
      throw this.turnReceiptFailure(err, outcome);
    }
  }

  async cancelRubricContract(
    pending: AdvancementOperationTarget,
    opts: { executeOriginal?: boolean; onAccepted?: BeginTurnOptions["onAccepted"] } = {},
  ): Promise<RubricContractCancelResult<Outcome>> {
    const executeOriginal = opts.executeOriginal ?? false;
    // 降级执行原任务的 turn 由原始输入身份派生，与宿主同算
    const executionTurnId = advancementExecutionTurnId(pending.turnId, "direct");
    const previousLocal = this.localTurnsByConversation.get(pending.conversationId);
    const outcome = executeOriginal
      ? this.attachTurnWaiter(pending.conversationId, executionTurnId, {
          onAccepted: opts.onAccepted,
        })
      : null;
    try {
      const result = await this.opts.conversation.cancelAdvancement(
        pending.conversationId,
        pending.advancementSessionId,
        { executeOriginal, ...(pending.rubricDraftId ? { rubricDraftId: pending.rubricDraftId } : {}),
          ...(pending.draftGeneration !== undefined ? { draftGeneration: pending.draftGeneration } : {}) },
      );
      if (isDirectExecutionCancelResult(result)) {
        if (!outcome) {
          throw new Error(
            "ConversationController: direct execution returned without an attached turn waiter",
          );
        }
        if (result.turnId !== executionTurnId) {
          throw new Error(
            `ConversationController: advancement cancel returned unexpected turnId "${result.turnId}"`,
          );
        }
        this.observedConversationId = pending.conversationId;
        this.registerDurableRun(
          pending.conversationId,
          executionTurnId,
          result.runId,
        );
        this.markLocalTurnAccepted({
          conversationId: pending.conversationId,
          turnId: executionTurnId,
        });
        return {
          kind: "direct-execution",
          advancementSessionId: result.advancementSessionId,
          turn: {
            conversationId: pending.conversationId,
            turnId: executionTurnId,
            ...(result.runId ? { runId: result.runId } : {}),
            outcome,
          },
        };
      }
      if (outcome) {
        this.discardTurnWaiter(pending.conversationId, executionTurnId);
      }
      return {
        kind: "cancelled",
        conversationId: result.conversationId,
        advancementSessionId: result.advancementSessionId,
      };
    } catch (err) {
      if (outcome) {
        const accepted = this.completedTurnAfterError(pending.conversationId, executionTurnId, outcome);
        if (accepted) return { kind: 'direct-execution', advancementSessionId: pending.advancementSessionId, turn: accepted };
        if (!(err instanceof PendingInputReceiptError)) this.discardTurnWaiter(pending.conversationId, executionTurnId);
        else this.settleRejectedAdvancementWaiter(pending, executionTurnId, previousLocal);
        throw this.turnReceiptFailure(err, outcome);
      }
      throw err;
    }
  }

  async reviseRubricContract(
    pending: AwaitingRubricConfirmationTurn,
    userFeedback: string,
  ): Promise<AwaitingRubricConfirmationTurn> {
    const result = await this.opts.conversation.reviseAdvancement(
      pending.conversationId,
      pending.advancementSessionId,
      userFeedback,
    );
    if (result.conversationId !== pending.conversationId) {
      throw new Error(
        `ConversationController: advancement revise returned unexpected conversationId "${result.conversationId}"`,
      );
    }
    if (result.advancementSessionId !== pending.advancementSessionId) {
      throw new Error(
        `ConversationController: advancement revise returned unexpected advancementSessionId "${result.advancementSessionId}"`,
      );
    }
    if (result.rubricDraft.originalTurnId !== pending.turnId) {
      throw new Error(
        `ConversationController: advancement revise returned unexpected turnId "${result.rubricDraft.originalTurnId}"`,
      );
    }
    if (result.rubricDraftId !== result.rubricDraft.draftId) {
      throw new Error(
        `ConversationController: advancement revise returned inconsistent rubricDraftId "${result.rubricDraftId}"`,
      );
    }
    return {
      kind: "awaiting-rubric-confirmation",
      conversationId: result.conversationId,
      turnId: result.rubricDraft.originalTurnId,
      advancementSessionId: result.advancementSessionId,
      rubricDraftId: result.rubricDraftId,
      rubricDraft: result.rubricDraft,
    };
  }

  private attachTurnWaiter(
    conversationId: string,
    turnId: string,
    options: BeginTurnOptions = {},
  ): Promise<Outcome> {
    const previous = this.turnOutcomes.get(turnId);
    if (previous) return previous;
    let projected!: Promise<Outcome>;
    const outcome = new Promise<TurnOutcome | { committed: ConversationCommitSummary }>((resolve) => {
      this.waiters.set(turnId, value => {
        this.completedOutcomes.add(projected);
        resolve(value);
      });
    });
    this.localTurnsByConversation.set(conversationId, turnId);
    this.localOutput.set(turnId, { conversationId, text: new ObservedTextPrefix(), recovering: false, pendingReceipt: true });
    projected = outcome.then(value => 'committed' in value ? this.opts.projectCommittedOutcome!(value.committed)
      : this.opts.projectOutcome ? this.opts.projectOutcome(value) : value as Outcome);
    this.localTurnAcceptances.set(turnId, turn => {
      this.acceptedOutcomes.set(projected, turn);
      options.onAccepted?.(turn);
    });
    this.turnOutcomes.set(turnId, projected);
    return projected;
  }

  private completedTurnAfterError(conversationId: string, turnId: string, outcome: Promise<Outcome>): AcceptedTurn<Outcome> | undefined {
    if (this.disposed || !this.completedOutcomes.has(outcome)) return undefined;
    this.localOutput.delete(turnId);
    this.observedConversationId = conversationId;
    const runId = this.durableRunByTurn.get(turnId);
    return { conversationId, turnId, outcome, ...(runId ? { runId } : {}) };
  }

  private turnReceiptFailure(error: unknown, outcome: Promise<Outcome>): unknown {
    const accepted = this.acceptedOutcomes.get(outcome);
    if (!accepted || error instanceof AcceptedTurnOutcomeUnknownError) return error;
    return new AcceptedTurnOutcomeUnknownError(accepted.conversationId, accepted.turnId, error);
  }

  private discardTurnWaiter(conversationId: string, turnId: string): void {
    this.waiters.delete(turnId);
    this.turnOutcomes.delete(turnId);
    this.localOutput.delete(turnId); this.wakeReceipt?.();
    this.pendingPostTurnControls.delete(turnId);
    this.localTurnAcceptances.delete(turnId);
    this.resolvePendingAbort(turnId);
    if (this.localTurnsByConversation.get(conversationId) === turnId) {
      this.localTurnsByConversation.delete(conversationId);
    }
    this.releaseDurableRun(turnId);
  }

  private resolvePendingAbort(turnId: string): void {
    const pendingAbort = this.pendingAbortByTurn.get(turnId);
    if (!pendingAbort) return;
    this.pendingAbortByTurn.delete(turnId);
    pendingAbort.resolve();
  }

  private markLocalTurnAccepted(turn: {
    readonly conversationId: string;
    readonly turnId: string;
  }): void {
    const accept = this.localTurnAcceptances.get(turn.turnId);
    if (!accept) return;
    this.localTurnAcceptances.delete(turn.turnId);
    accept(turn);
  }

  private finishTurn(
    conversationId: string,
    turnId: string,
    result: WireAgentResult,
  ): void {
    const waiter = this.waiters.get(turnId);
    if (!waiter) return;
    this.waiters.delete(turnId);
    this.turnOutcomes.delete(turnId);
    const output = this.localOutput.get(turnId);
    // Complete can precede the send receipt. Keep its displayed position
    // until the receipt binds the turn to the assignment's run.
    if (!this.opts.pagedRecovery && output?.pendingReceipt && result.reason === "completed") output.recovering = true;
    else this.localOutput.delete(turnId);
    this.wakeReceipt?.();
    const intent = this.pendingPostTurnControls.get(turnId);
    this.pendingPostTurnControls.delete(turnId);
    if (this.localTurnsByConversation.get(conversationId) === turnId) {
      this.localTurnsByConversation.delete(conversationId);
    }
    this.markLocalTurnAccepted({ conversationId, turnId });
    this.resolvePendingAbort(turnId);
    if (intent?.intent.handoff?.remaining.length) {
      const runId = this.durableRunByTurn.get(turnId);
      if (runId) this.focusedTaskByConversation.set(conversationId, runId);
    }
    const runId = this.durableRunByTurn.get(turnId);
    this.opts.onRunTerminal?.({ conversationId, turnId, runId });
    if (runId && (result.reason === "aborted" || result.reason === "error")) {
      // 本地 waiter 已负责终态展示，重复状态不能再进入旁观展示。
      rememberBounded(this.observedContinuations, runId, { conversationId, localTurnId: turnId, sequences: new Map(), text: new ObservedTextPrefix(), settled: true });
    }
    this.releaseDurableRun(turnId);
    waiter({ result, postTurnControl: intent });
  }

  private registerDurableRun(
    conversationId: string,
    turnId: string,
    runId: string | undefined,
  ): void {
    const output = this.localOutput.get(turnId);
    if (output) output.pendingReceipt = false;
    this.wakeReceipt?.();
    const pendingAbort = this.pendingAbortByTurn.get(turnId);
    if (pendingAbort) {
      this.pendingAbortByTurn.delete(turnId);
      void this.opts.conversation
        .abort(conversationId, pendingAbort.requestId, runId)
        .then(pendingAbort.resolve, pendingAbort.reject);
    }
    if (!this.waiters.has(turnId)) {
      this.localOutput.delete(turnId);
      if (!runId) return;
      const observed = this.observedContinuations.get(runId) ?? {
        conversationId, sequences: new Map(), text: output?.text ?? new ObservedTextPrefix(),
      };
      rememberBounded(this.observedContinuations, runId, { ...observed, localTurnId: turnId, settled: true });
      return;
    }
    if (!runId) return;
    const order = ++this.acceptOrder;
    this.durableRuns.set(runId, {
      conversationId,
      turnId,
      order,
      statusRevision: 0,
    });
    this.durableRunByTurn.set(turnId, runId);
    // 本接入面的接纳回执：生命周期在没有状态事实之前是“未知”
    if (conversationId === this.active.conversationId && this.lifecycles.receipt(conversationId, runId, turnId, order)) this.opts.onRunLifecycle?.();
    const process = this.processRuns.get(runId);
    if (output && process) output.text = process.text;
    const status = this.pendingStatuses.get(runId);
    if (status) {
      this.pendingStatuses.delete(runId);
      this.consumeStatus(status);
    }
    const frame = this.pendingFinals.get(runId);
    if (frame) {
      this.pendingFinals.delete(runId);
      this.consumeFinal(frame);
    }
    if (this.opts.pagedRecovery) { this.requestCompletion({ conversationId, runId }); this.wakeRecovery(); }
    else void this.reconcileDurableRun(runId).catch(() => {});
  }

  private releaseDurableRun(turnId: string): void {
    const runId = this.durableRunByTurn.get(turnId);
    if (!runId) return;
    rememberLocalRun(this.localRunTurns, runId, { turnId, text: this.processRuns.get(runId)?.text ?? new ObservedTextPrefix() });
    if (this.localRunTurns.size > 512) {
      // 恢复链按终态逐个回收；仍超过上限说明恢复长期落后，不逐出未完成的归属，改为从历史重建显示
      if (this.opts.pagedRecovery) { this.recoveryResetRequested = true; this.wakeRecovery(); }
      else this.localRunTurns.delete(this.localRunTurns.keys().next().value!);
    }
    this.durableRunByTurn.delete(turnId);
    this.durableRuns.delete(runId);
    this.pendingFinals.delete(runId);
    this.pendingStatuses.delete(runId);
  }

  private consumeFinal(frame: FinalFrame): void {
    const seen = this.finalRevisionByConversation.get(frame.conversationId) ?? 0;
    if (frame.commitRevision > seen) {
      this.finalRevisionByConversation.set(frame.conversationId, frame.commitRevision);
    }
    const watch = this.durableRuns.get(frame.runId);
    if (!watch) {
      if (this.active.conversationId === frame.conversationId || this.localTurnsByConversation.has(frame.conversationId)) {
        rememberBounded(this.pendingFinals, frame.runId, frame);
      }
      const observed = this.observedContinuations.get(frame.runId);
      if (this.active.conversationId === frame.conversationId && !observed?.settled && !this.localRunTurns.has(frame.runId)) {
        this.startContinuationFinalLookup(frame);
      }
      return;
    }
    if (watch.conversationId !== frame.conversationId) return;
    this.startFinalLookup(frame.runId);
  }

  private consumeStatus(notice: ConversationStatusNotice): void {
    this.applyLifecycleStatus(notice);
    const runId = notice.ref.runId;
    const watch = this.durableRuns.get(runId);
    if (!watch) {
      if (notice.ref.conversationId !== this.active.conversationId && !this.localTurnsByConversation.has(notice.ref.conversationId)) return;
      const prior = this.pendingStatuses.get(runId);
      if (prior && prior.statusRevision > notice.statusRevision) return;
      rememberBounded(this.pendingStatuses, runId, notice);
      if (notice.state === "uncertain" && prior?.statusRevision !== notice.statusRevision) this.opts.onNotice?.(UNCERTAIN_RUN_NOTICE);
      const observed = this.observedContinuations.get(runId);
      const result = terminalResultForStatus(notice);
      if (result && notice.ref.conversationId === this.active.conversationId) {
        if (observed && !observed.communication) {
          this.finishObservedStatus(notice);
        }
        this.startTerminalInputLookup(notice);
      }
      return;
    }
    if (
      watch.conversationId !== notice.ref.conversationId ||
      notice.statusRevision <= watch.statusRevision
    ) {
      return;
    }
    watch.statusRevision = notice.statusRevision;
    const result = terminalResultForStatus(notice);
    if (result) {
      this.finishTurn(watch.conversationId, watch.turnId, result);
      // waiter 收束与追加来信的来源补绘相互独立。
      rememberBounded(this.pendingStatuses, runId, notice);
      this.startTerminalInputLookup(notice);
      return;
    }
    if (
      notice.state === "uncertain-closed" &&
      notice.resultingState === "committed"
    ) {
      this.startFinalLookup(runId);
    }
  }

  private startFinalLookup(runId: string): void {
    const watch = this.durableRuns.get(runId);
    if (watch) watch.finalRequested = true;
    if (this.finalLookups.has(runId)) return;
    if (this.lookupCount >= 4) return;
    const lookup = this.retryCommittedRunLookup(runId).finally(() => {
      if (this.finalLookups.get(runId) === lookup) {
        this.finalLookups.delete(runId);
      }
      this.scheduleLookups();
    });
    this.finalLookups.set(runId, lookup);
    void lookup.catch(() => {});
  }

  private get lookupCount(): number {
    return this.finalLookups.size + this.continuationFinalLookups.size + this.continuationStatusLookups.size;
  }

  private startContinuationFinalLookup(frame: FinalFrame): void {
    if (this.lookupCount >= 4 || this.continuationFinalLookups.has(frame.runId)) return;
    const lookup = this.presentContinuationFinal(frame).finally(() => {
      if (this.continuationFinalLookups.get(frame.runId) === lookup) this.continuationFinalLookups.delete(frame.runId);
      if (this.pendingFinals.get(frame.runId) === frame) this.pendingFinals.delete(frame.runId);
      this.scheduleLookups();
    });
    this.continuationFinalLookups.set(frame.runId, lookup);
    void lookup.catch(() => {});
  }

  /** Facts wait in the existing bounded control records, not one sleeping
   * retry coroutine per notification. Only four lookup lifetimes can run. */
  private scheduleLookups(): void {
    if (this.disposed || this.lookupScheduled) return;
    this.lookupScheduled = setImmediate(() => {
      this.lookupScheduled = undefined;
      if (this.disposed) return;
      for (const [id, watch] of this.durableRuns) {
        if (this.lookupCount >= 4) return;
        if (watch.finalRequested) this.startFinalLookup(id);
      }
      for (const frame of this.pendingFinals.values()) {
        if (this.lookupCount >= 4) return;
        if (frame.conversationId === this.active.conversationId && !this.observedContinuations.get(frame.runId)?.settled) this.startContinuationFinalLookup(frame);
      }
      for (const notice of this.pendingStatuses.values()) {
        if (this.lookupCount >= 4) return;
        if (terminalResultForStatus(notice)) this.startTerminalInputLookup(notice);
      }
    });
  }

  private finishObservedStatus(notice: ConversationStatusNotice): void {
    const observed = this.observedContinuations.get(notice.ref.runId);
    const result = terminalResultForStatus(notice);
    // 本地回合已显示该运行的终态，迟到的状态不再作为旁观运行显示。
    if (!observed || observed.settled || !result || observed.conversationId !== this.active.conversationId || this.localRunTurns.has(notice.ref.runId)) return;
    observed.settled = true;
    const identity = { conversationId: observed.conversationId, runId: notice.ref.runId };
    this.opts.onObservedTurnDelta?.(identity);
    const text = observedTerminalText(observed.communication ? "来信处理" : "任务续接", result);
    if (text) this.opts.onYield({ type: "text_delta", text }, { ...identity, kind: "status", notice });
    this.opts.onObservedTurnComplete?.(identity);
  }

  private startTerminalInputLookup(notice: ConversationStatusNotice): void {
    if (this.opts.pagedRecovery) return;
    const runId = notice.ref.runId;
    if (notice.ref.conversationId !== this.active.conversationId || this.observedContinuations.get(runId)?.terminalInputsReconciled || this.continuationStatusLookups.has(runId)) return;
    if (this.lookupCount >= 4) return;
    const lookup = this.presentTerminalInputs(notice.ref.conversationId, runId).finally(() => {
      if (this.continuationStatusLookups.get(runId) === lookup) this.continuationStatusLookups.delete(runId);
      this.scheduleLookups();
    });
    this.continuationStatusLookups.set(runId, lookup);
    void lookup.catch(() => {});
  }

  private consumeHistory<T>(conversationId: string, options: Parameters<RpcConversationFacade["history"]>[1], consume: (page: RunsPage) => T): Promise<T> {
    if (this.opts.conversation.consumeHistory) return this.opts.conversation.consumeHistory(conversationId, options ?? {}, async page => consume(page));
    return this.opts.conversation.history(conversationId, options).then(consume);
  }

  private wakeRecovery(retrying = false): void {
    if (this.disposed || this.recoveryDeleted || !this.opts.pagedRecovery) return;
    if (!retrying) this.wakeCompletionScan();
    // A real lifecycle/fact notification supersedes retry backoff. An empty
    // new conversation has no durable owner yet; repeated read failure must
    // not turn an idle surface into a permanent four-requests/second poller.
    if (!retrying) {
      clearTimeout(this.recoveryTimer); this.recoveryTimer = undefined;
      this.recoveryFailures = 0;
      this.recoveryBlocked = false;
    }
    if (this.recoveryBlocked) return;
    this.recoveryRequested = true;
    if (this.recoveryWork || this.recoveryTimer) return;
    const conversationId = this.active.conversationId;
    const work = this.recoverControls(conversationId).finally(() => {
      if (this.recoveryWork === work) this.recoveryWork = undefined;
      if (!this.disposed && this.recoveryRequested) this.wakeRecovery(true);
    });
    this.recoveryWork = work; void work.catch(() => {});
  }

  private finishRecoveryReset(conversationId: string): void {
    this.recoveryFactProgress = undefined;
    this.completionCursor = undefined;
    // 显示已从历史重建：此前由本地回合显示的运行，此后按历史与恢复事实展示。
    this.recoveryResetRequested = false; this.recoveryCursor = undefined; this.recoveryExact = undefined; this.completionExact = undefined;
    this.observedContinuations.clear(); this.localRunTurns.clear();
    for (const output of this.localOutput.values()) if (output.conversationId === conversationId) {
      output.text.reset(); output.recovering = false;
    }
  }

  private async recoverControls(conversationId: string): Promise<void> {
    if (this.recoveryCursor?.conversationId !== conversationId) this.recoveryCursor = undefined;
    const version = this.recoveryVersion;
    const current = () => !this.disposed && !this.recoveryDeleted && this.active.conversationId === conversationId && this.recoveryVersion === version;
    try {
      while (current() && this.recoveryRequested) {
        this.recoveryRequested = false;
        if (this.recoveryResetRequested) {
          await this.opts.onRecoveryReset?.(conversationId, current);
          if (!current()) return;
          this.finishRecoveryReset(conversationId);
        }
        const page = await this.batchedControlPage(conversationId, this.recoveryCursor, this.recoveryCursor ? undefined : this.opts.historyRunIds?.(), this.recoveryCursor ? undefined : this.opts.historyThrough?.());
        if (!current()) return;
        if (page.reset) {
          this.recoveryResetRequested = true;
          await this.opts.onRecoveryReset?.(conversationId, current);
          if (!current()) return;
          this.finishRecoveryReset(conversationId); this.recoveryRequested = true; continue;
        }
        if (!this.recoveryCursor && page.cursor.historyThroughInputLsn !== undefined) {
          this.finalRevisionByConversation.set(conversationId, Math.max(this.finalRevisionByConversation.get(conversationId) ?? 0, page.cursor.historyThroughCommitRevision ?? 0));
          this.recoveryExact = { conversationId, entries: await this.exactRunFacts(conversationId, this.obligatedRuns(conversationId, 'recovery'), page.cursor.historyThroughInputLsn, current) };
          if (!current()) return;
        }
        const merged = mergeExactFacts(page, this.recoveryExact?.conversationId === conversationId ? this.recoveryExact.entries : []);
        const facts = merged.facts;
        // Only this bounded metadata page survives its receive consumer. One
        // retry lifetime stays at the same fact; no failed fact is evicted.
        for (const fact of facts) {
          let delay = 25;
          const key = JSON.stringify([conversationId, page.cursor.upper, fact]);
          const progress = this.recoveryFactProgress?.key === key ? this.recoveryFactProgress.progress : {};
          this.recoveryFactProgress = { key, progress };
          let attempts = 0;
          while (current()) {
            try {
              // Completion can precede the send receipt. Preserve the page
              // until runId is bound, without holding its receive lease.
              while (current() && [...this.localOutput.values()].some(output => output.conversationId === conversationId && output.pendingReceipt)) {
                await new Promise<void>(resolve => { this.wakeReceipt = resolve; }); this.wakeReceipt = undefined;
              }
              if (!current()) break;
              await this.consumeRecoveredFact(conversationId, fact, progress, current, page.cursor.historyThroughCommitRevision ?? 0);
              this.recoveryFactProgress = undefined; this.recoveryFailures = 0; break;
            }
            catch (error) {
              if (error instanceof RecoveryGenerationChanged) throw error;
              if (++attempts >= 3) throw error;
              this.opts.onRecoveryState?.('retrying');
              await new Promise<void>(resolve => setTimeout(resolve, delay)); delay = Math.min(1000, delay * 2);
            }
          }
        }
        if (!current()) return;
        this.recoveryCursor = page.cursor;
        this.recoveryExact = merged.pending.length ? { conversationId, entries: merged.pending } : undefined;
        this.opts.onRecoveryState?.('idle');
        if (page.hasMore) this.recoveryRequested = true;
        await new Promise<void>(setImmediate);
      }
    } catch (error) {
      this.recoveryRequested = true;
      if (!current()) return;
      if (error instanceof RecoveryGenerationChanged && current()) {
        this.recoveryResetRequested = true;
        try {
          await this.opts.onRecoveryReset?.(conversationId, current);
          if (!current()) return;
          this.finishRecoveryReset(conversationId);
        } catch { /* Retain the old cursor; reset is retried after the same finite backoff. */ }
      }
      if (current()) {
        if (++this.recoveryFailures >= 3) {
          this.recoveryBlocked = true; this.opts.onRecoveryState?.('blocked'); return;
        }
        const delay = Math.min(5000, 250 * 2 ** Math.min(5, this.recoveryFailures));
        this.recoveryTimer = setTimeout(() => { this.recoveryTimer = undefined; this.wakeRecovery(true); }, delay);
      }
    } finally { if (!current() && !this.disposed) this.recoveryRequested = true; }
  }
  retryRecovery(): void { this.wakeRecovery(); }

  /** Business completion cannot queue behind an unreadable body fact. This
   * cursor consumes only the same bounded authoritative control records;
   * the body cursor below still acknowledges each rendered fact in order. */
  private wakeCompletionScan(retrying = false): void {
    if (!this.opts.projectCommittedOutcome || this.disposed || this.recoveryDeleted) return;
    if (!retrying) {
      clearTimeout(this.completionRetry); this.completionRetry = undefined;
      this.completionFailures = 0;
    }
    this.completionScanRequested = true;
    if (this.completionScan) return;
    const version = this.recoveryVersion, conversationId = this.active.conversationId;
    const current = () => !this.disposed && !this.recoveryDeleted && version === this.recoveryVersion && conversationId === this.active.conversationId;
    const scan = async () => {
      let resets = 0;
      if (this.completionCursor?.conversationId !== conversationId) this.completionCursor = undefined;
      do {
        this.completionScanRequested = false;
        const page = await this.batchedControlPage(conversationId, this.completionCursor,
          this.completionCursor ? undefined : this.opts.historyRunIds?.(), this.completionCursor ? undefined : this.opts.historyThrough?.());
        if (!current()) return;
        if (page.reset) {
          this.completionCursor = undefined; this.completionExact = undefined;
          if (++resets >= 3) throw new RecoveryGenerationChanged();
          this.completionScanRequested = true; continue;
        }
        if (!this.completionCursor && page.cursor.historyThroughInputLsn !== undefined) {
          this.completionExact = { conversationId, entries: await this.exactRunFacts(conversationId, this.obligatedRuns(conversationId, 'completion'), page.cursor.historyThroughInputLsn, current) };
          if (!current()) return;
        }
        const merged = mergeExactFacts(page, this.completionExact?.conversationId === conversationId ? this.completionExact.entries : []);
        for (const fact of merged.facts) {
          if (!current()) return;
          if (fact.kind === 'final') await this.confirmCommittedRun(fact.frame, current);
          else if (fact.kind === 'status') {
            // 控制扫描读到的状态事实同样进入生命周期：正文被阻塞时活动主体也不停在旧状态
            this.applyLifecycleStatus(fact.notice);
            const notice = fact.notice, watch = this.durableRuns.get(notice.ref.runId), result = terminalResultForStatus(notice);
            if (result) this.opts.onRunTerminal?.({ conversationId, runId: notice.ref.runId, turnId: watch?.turnId });
            if (watch && result && notice.statusRevision > watch.statusRevision) this.finishTurn(watch.conversationId, watch.turnId, result);
          }
        }
        this.completionCursor = page.cursor;
        this.completionExact = merged.pending.length ? { conversationId, entries: merged.pending } : undefined;
        if (page.hasMore) this.completionScanRequested = true;
        await new Promise<void>(setImmediate);
      } while (current() && this.completionScanRequested);
    };
    const work = scan().then(() => { if (current()) this.completionFailures = 0; }).catch(() => {
      // Metadata recovery must not depend on a blocked body request or another
      // notification. Retry finitely, keeping the last acknowledged cursor.
      if (!current() || ++this.completionFailures >= 3) return;
      const delay = 250 * 2 ** this.completionFailures;
      this.completionRetry = setTimeout(() => {
        this.completionRetry = undefined;
        if (current()) this.wakeCompletionScan(true);
      }, delay);
    })
      .finally(() => {
        if (this.completionScan === work) this.completionScan = undefined;
        if (!current() && !this.disposed && this.completionScanRequested) this.wakeCompletionScan();
      });
    this.completionScan = work;
  }

  /**
   * 历史边界之前仍归本进程处理的运行：本地等待中的回合、尚未结算的旁观运行；完成链另含未关闭的过程展示
   * （其终态还要结束过程投影）。其余边界前的事实由历史展示覆盖，不再读取。
   */
  private obligatedRuns(conversationId: string, chain: 'recovery' | 'completion'): string[] {
    const runs = new Set<string>();
    for (const [runId, watch] of this.durableRuns) if (watch.conversationId === conversationId) runs.add(runId);
    for (const [runId, observed] of this.observedContinuations) if (observed.conversationId === conversationId && !observed.settled) runs.add(runId);
    if (chain === 'completion') for (const [runId, process] of this.processRuns) if (!process.closed && process.source.conversationId === conversationId) runs.add(runId);
    return [...runs];
  }

  /**
   * 按运行精确读取边界之前的终态与 final（每次至多 32 个），跨批按源顺序排好，再与当前集合段按源顺序合并后
   * 交给同一消费者。边界之后的事实与未结束运行的状态不在其中，仍由控制页按日志顺序给出。
   */
  private async exactRunFacts(conversationId: string, runIds: readonly string[], through: number, current: () => boolean): Promise<ExactFact[]> {
    const entries: ExactFact[] = [];
    for (let offset = 0; offset < runIds.length && current(); offset += 32) {
      entries.push(...(await this.opts.conversation.runFacts(conversationId, runIds.slice(offset, offset + 32), through)).entries);
    }
    return entries.sort((a, b) => a.order < b.order ? -1 : a.order > b.order ? 1 : 0);
  }

  private async consumeRecoveredFact(conversationId: string, fact: ConversationControlFact, progress: RecoveryProgress, current: () => boolean, historyThroughCommitRevision: number): Promise<void> {
    if (fact.kind === 'input') {
      progress.inputCursor ??= fact.cursor;
      await this.presentRecoveredInputs(conversationId, fact.cursor.runId, progress, current);
      return;
    }
    if (fact.kind === 'final') {
      if (!current()) return;
      const historyCovered = fact.frame.commitRevision <= historyThroughCommitRevision;
      if (!historyCovered || this.durableRuns.has(fact.frame.runId)) await this.presentRecoveredFinal(fact.frame, progress, current, historyCovered);
      if (!current()) return;
      this.finalRevisionByConversation.set(conversationId, Math.max(this.finalRevisionByConversation.get(conversationId) ?? 0, fact.frame.commitRevision));
      // 已提交运行的显示到此结算完毕，本地回合不再需要认领它
      if (!this.durableRuns.has(fact.frame.runId)) this.localRunTurns.delete(fact.frame.runId);
      return;
    }
    const notice = fact.notice, runId = notice.ref.runId;
    if (current()) this.applyLifecycleStatus(notice);
    const result = terminalResultForStatus(notice), watch = this.durableRuns.get(runId);
    if (watch && notice.statusRevision > watch.statusRevision) {
      watch.statusRevision = notice.statusRevision;
      if (result) { progress.localSettled = true; this.finishTurn(watch.conversationId, watch.turnId, result); }
    }
    if (notice.state === 'uncertain') this.opts.onNotice?.(UNCERTAIN_RUN_NOTICE);
    if (!result) return;
    if (!current()) return;
    let observed = this.observedContinuations.get(runId);
    const local = !watch && this.localRunTurns.has(runId);
    const historyCovered = fact.commitRevision !== undefined && fact.commitRevision <= historyThroughCommitRevision ||
      fact.historyCovered === true && !observed && !watch && notice.state !== 'uncertain';
    // Recovery reads all old terminal runs. Only an actual communication or
    // continuation, or an observed live run, owns a new terminal notification.
    // Input facts are consumed independently, including uncommitted sources.
    const historicalInteractive = !observed && !watch && !fact.communication && !fact.continuation && notice.state !== 'uncertain';
    if (!observed) {
      observed = { conversationId, sequences: new Map(), text: new ObservedTextPrefix(), settled: !!progress.localSettled || historyCovered || historicalInteractive || local };
      rememberBounded(this.observedContinuations, runId, observed);
    }
    observed.terminalInputsReconciled = true;
    observed.communication ||= fact.communication;
    if (!observed.settled && !local) {
      const identity = { conversationId, runId };
      const text = observedTerminalText(observed.communication ? '来信处理' : fact.continuation ? '任务续接' : '运行', result);
      if (text) await this.emitRecoveredYield({ type: 'text_delta', text }, { ...identity, kind: 'status', notice });
      await this.opts.onRecoveryDrain?.(identity);
      if (!current()) return;
      observed.settled = true;
      this.opts.onObservedTurnComplete?.(identity);
    }
    // 未提交的终态（取消、失败、过期）到此显示完毕；uncertain 之后还可能提交，仍归本地回合
    if (notice.state !== 'uncertain' && !watch) this.localRunTurns.delete(runId);
  }

  private async presentRecoveredInputs(conversationId: string, runId: string, progress: RecoveryProgress, current: () => boolean): Promise<void> {
    while (current() && !progress.inputsDone) {
      await this.opts.conversation.consumeInputPage(conversationId, runId, progress.inputCursor, async page => {
        if (!current()) return;
        if (page.reset) throw new RecoveryGenerationChanged();
        if (page.input) {
          const localTurnId = this.durableRuns.get(runId)?.turnId ?? this.localRunTurns.get(runId)?.turnId ?? this.observedContinuations.get(runId)?.localTurnId;
          const communication = page.input.identity.source.kind === 'conversation';
          // The same live input is already displayed by its sender. Cold inputs
          // have no local receipt; preserve their source and original text.
          if (communication || page.input.identity.id !== localTurnId) {
            await this.opts.onObservedInputFragment?.({ ...page.input, conversationId, runId });
          }
          progress.communication ||= communication;
        }
        // Commit within the consumer, before the surrounding RPC retires. A
        // transport error after this point cannot cause duplicate append.
        progress.inputCursor = page.cursor;
        progress.inputsDone = !page.hasMore || !!page.input?.final;
      });
    }
  }

  private async emitRecoveredYield(event: AgentYield, source: ConversationOutputSource): Promise<void> {
    if (this.opts.onRecoveryYield) await this.opts.onRecoveryYield(event, source);
    else this.opts.onYield(event, source);
  }

  private async confirmCommittedRun(frame: { conversationId: string; runId: string; commitRevision?: number }, current: () => boolean): Promise<void> {
    if (this.opts.projectCommittedOutcome) {
      const prior = this.observedContinuations.get(frame.runId);
      if (prior?.completionKnown && !this.durableRuns.has(frame.runId)) return;
      const completion = prior?.completion ? { conversationId: frame.conversationId, runId: frame.runId,
        commitRevision: frame.commitRevision, summary: prior.completion } : await this.opts.conversation.completion(frame.conversationId, frame.runId);
      if (!current()) return;
      if (this.observedContinuations.get(frame.runId)?.completionKnown && !this.durableRuns.has(frame.runId)) return;
      if (!completion.summary || completion.conversationId !== frame.conversationId || completion.runId !== frame.runId ||
          frame.commitRevision !== undefined && completion.commitRevision !== frame.commitRevision) throw Error('Committed result is not yet available');
      const watch = this.durableRuns.get(frame.runId), output = watch && this.localOutput.get(watch.turnId);
      // 本地回合已结束的运行：正文只从该回合已显示的部分接着补，仍归这一回合。
      const local = watch ? undefined : this.localRunTurns.get(frame.runId);
      const observed = this.observedContinuations.get(frame.runId) ?? {
        conversationId: frame.conversationId, sequences: new Map(), text: output?.text ?? local?.text ?? new ObservedTextPrefix(), settled: false, completionKnown: false, localTurnId: watch?.turnId ?? local?.turnId,
      };
      observed.completionKnown = true;
      Object.assign(observed, { completion: completion.summary });
      if (watch) observed.localTurnId = watch.turnId;
      rememberBounded(this.observedContinuations, frame.runId, observed);
      // 提交已经查证：该运行进入终态
      this.applyLifecycleFinal(frame.conversationId, frame.runId);
      this.opts.onRunTerminal?.({ conversationId: frame.conversationId, runId: frame.runId, turnId: watch?.turnId });
      if (watch) {
        const waiter = this.waiters.get(watch.turnId);
        this.waiters.delete(watch.turnId); this.turnOutcomes.delete(watch.turnId); this.localOutput.delete(watch.turnId); this.wakeReceipt?.();
        this.pendingPostTurnControls.delete(watch.turnId);
        if (this.localTurnsByConversation.get(watch.conversationId) === watch.turnId) this.localTurnsByConversation.delete(watch.conversationId);
        this.markLocalTurnAccepted(watch); this.resolvePendingAbort(watch.turnId);
        if (completion.summary.handedOff) this.focusedTaskByConversation.set(watch.conversationId, frame.runId);
        this.releaseDurableRun(watch.turnId);
        waiter?.({ committed: completion.summary });
      }
    }
  }

  private requestCompletion(frame: { conversationId: string; runId: string; commitRevision?: number }): void {
    if (!this.opts.projectCommittedOutcome || this.finalLookups.has(frame.runId) || this.finalLookups.size >= 4) return;
    const version = this.recoveryVersion;
    const current = () => !this.disposed && version === this.recoveryVersion && this.active.conversationId === frame.conversationId;
    const work = this.confirmCommittedRun(frame, current).catch(() => { if (current()) this.wakeRecovery(); })
      .finally(() => {
        if (this.finalLookups.get(frame.runId) === work) this.finalLookups.delete(frame.runId);
        // Receipt admission can install the waiter after the query completed
        // but before this promise's finalizer. Consume the cached result then.
        if (current() && this.observedContinuations.get(frame.runId)?.completionKnown && this.durableRuns.has(frame.runId)) this.requestCompletion(frame);
      });
    this.finalLookups.set(frame.runId, work);
  }

  private async presentRecoveredFinal(frame: FinalFrame, progress: RecoveryProgress, current: () => boolean, historyCovered = false): Promise<void> {
    await this.confirmCommittedRun(frame, current);
    if (!current()) return;
    const completed = this.observedContinuations.get(frame.runId);
    if (historyCovered && completed?.completionKnown) {
      await this.opts.onRecoveryDrain?.({ conversationId: frame.conversationId, runId: frame.runId, turnId: completed.localTurnId });
      completed.settled = true; return;
    }
    if (completed?.completionKnown) {
      if (completed.settled) return;
      completed.recovering = true;
      const identity = { conversationId: frame.conversationId, runId: frame.runId, turnId: completed.localTurnId };
      const start = await this.finalReply(frame, current);
      if (start) completed.text.select(start.reply);
      if (start) for await (const text of completed.text.remainingStream(() => this.committedText(frame, current, start.cursor))) {
        if (!current()) return;
        await this.emitRecoveredYield({ type: 'text_delta', text }, { ...identity, kind: 'history', final: frame });
        completed.text.append(text);
      }
      if (!current()) return;
      await this.opts.onRecoveryDrain?.(identity);
      if (!current()) return;
      this.markProcessHistoryRendered(frame.runId);
      completed.settled = true; completed.recovering = false;
      this.opts.onObservedTurnComplete?.(identity);
      return;
    }
    while (current()) {
      const done = await this.consumeHistory(frame.conversationId, { limit: 4, ...(progress.before ? { before: progress.before } : {}) }, async page => {
        if (!current()) return true;
        const match = page.runs.find(item => 'runId' in item.record && item.record.runId === frame.runId);
        if (!match) {
          const last = page.runs.at(-1);
          progress.before = page.hasMore && last ? { shardId: last.shardId, runIndex: last.record.runIndex } : undefined;
          if (!progress.before) throw Error('Committed history is not yet available');
          return false;
        }
        const watch = this.durableRuns.get(frame.runId);
        this.markProcessHistoryRendered(frame.runId);
        if (watch) {
          const output = this.localOutput.get(watch.turnId);
          if (output && !historyCovered) {
            output.recovering = true;
            for (const text of output.text.final(match.record.messages)) {
              if (!current()) return true;
              await this.emitRecoveredYield({ type: 'text_delta', text }, { conversationId: frame.conversationId, turnId: watch.turnId, runId: frame.runId, kind: 'history', final: frame });
              output.text.append(text);
            }
          }
          await this.opts.onRecoveryDrain?.({ conversationId: frame.conversationId, turnId: watch.turnId, runId: frame.runId });
          if (!current()) return true;
          if (match.record.postTurnControl) this.pendingPostTurnControls.set(watch.turnId, match.record.postTurnControl);
          this.finishTurn(watch.conversationId, watch.turnId, { reason: 'completed', message: finalAssistantMessageOf(match.record.messages), usage: match.record.usage ?? { inputTokens: 0, outputTokens: 0 } });
          return true;
        }
        let observed = this.observedContinuations.get(frame.runId);
        const communication = match.record.messages.some(message => message.inputIdentity?.source.kind === 'conversation');
        if (observed?.settled || (!observed && !match.record.worksceneContinuation && !communication)) return true;
        if (!observed) {
          observed = { conversationId: frame.conversationId, communication, sequences: new Map(), text: new ObservedTextPrefix(), settled: false };
          rememberBounded(this.observedContinuations, frame.runId, observed);
        }
        observed.recovering = true;
        const identity = { conversationId: frame.conversationId, runId: frame.runId, turnId: observed.localTurnId };
        for (const text of observed.text.final(match.record.messages)) {
          if (!current()) return true;
          await this.emitRecoveredYield({ type: 'text_delta', text }, { ...identity, kind: 'history', final: frame });
          observed.text.append(text);
        }
        await this.opts.onRecoveryDrain?.(identity);
        if (!current()) return true;
        observed.settled = true; observed.recovering = false;
        this.opts.onObservedTurnComplete?.(identity);
        return true;
      });
      if (done) return;
    }
  }

  private async finalReply(frame: FinalFrame, current: () => boolean) {
    while (current()) {
      const page = await this.opts.conversation.bodyPage(frame.conversationId, undefined, { runId: frame.runId, finalReply: true });
      if (!current() || page.reset) throw new RecoveryGenerationChanged();
      if (page.preparing) { await new Promise<void>(setImmediate); continue; }
      if (page.reply === undefined) return;
      if (!page.cursor) throw Error('Missing committed reply cursor');
      return { reply: page.reply, cursor: page.cursor };
    }
    throw new RecoveryGenerationChanged();
  }

  private async *committedText(frame: FinalFrame, current: () => boolean, cursor: ConversationBodyCursor): AsyncGenerator<string> {
    while (current()) {
      const page = await this.opts.conversation.bodyPage(frame.conversationId, cursor, { runId: frame.runId, direction: 'forward' });
      if (!current() || page.reset) throw new RecoveryGenerationChanged();
      if (page.preparing) { await new Promise<void>(setImmediate); continue; }
      for (const item of page.fragments) if (item.type === 'text') yield item.text;
      if (!page.hasMore) return;
      if (!page.cursor || JSON.stringify(page.cursor) === JSON.stringify(cursor)) throw Error('Committed body cursor did not advance');
      cursor = page.cursor;
    }
    if (!current()) throw new RecoveryGenerationChanged();
  }

  /**
   * 同一次唤醒里参数与恢复代际完全相同的控制元数据页只查一次（终态扫描与控制恢复各自起步时请求相同）：
   * 同键请求在本次同步调用栈内加入同一批，微任务里封批、移出可加入入口后才发出查询——查询开始后到达的
   * 请求另起新批，不当作已被旧快照覆盖。两条消费链各自拿到自己的一份页（除第一位外为克隆），各自推进游标、
   * 失败与重试；只合并这一种控制页，不合并消费链，也不缓存正文或历史。
   */
  private batchedControlPage(conversationId: string, cursor: ConversationControlCursor | undefined,
    historyRunIds: readonly string[] | undefined, historyThrough: Parameters<RpcConversationFacade["controlPage"]>[3]): Promise<ConversationControlPage> {
    const key = JSON.stringify([conversationId, this.recoveryVersion, cursor ?? null, historyRunIds ?? null, historyThrough ?? null]);
    return new Promise<ConversationControlPage>((resolve, reject) => {
      const pending = this.controlPageBatches.get(key);
      if (pending) { pending.push({ resolve, reject }); return; }
      const readers = [{ resolve, reject }]; this.controlPageBatches.set(key, readers);
      queueMicrotask(() => {
        if (this.controlPageBatches.get(key) === readers) this.controlPageBatches.delete(key);
        if (this.disposed) { for (const reader of readers) reader.reject(Error('Conversation controller disposed')); return; }
        this.opts.conversation.controlPage(conversationId, cursor, historyRunIds, historyThrough).then(page => {
          readers.forEach((reader, index) => {
            try { reader.resolve(index === 0 ? page : structuredClone(page)); } catch (error) { reader.reject(error); }
          });
        }, error => { for (const reader of readers) reader.reject(error); });
      });
    });
  }

  private notificationHistory<T>(conversationId: string, options: Parameters<RpcConversationFacade["history"]>[1], consume: (page: RunsPage) => T): Promise<T> {
    const key = JSON.stringify([conversationId, options?.limit, options?.before?.shardId, options?.before?.runIndex]);
    return new Promise<T>((resolve, reject) => {
      const pending = this.notificationHistoryBatches.get(key);
      const reader = { consume: (page: RunsPage) => { resolve(consume(page)); }, reject };
      if (pending) { pending.push(reader); return; }
      const readers = [reader]; this.notificationHistoryBatches.set(key, readers);
      setImmediate(() => {
        // This batch's fact watermark closes when its query starts. A fact
        // arriving later cannot be covered by that older authority snapshot,
        // even while its transport/consumer still owns the response lease.
        if (this.notificationHistoryBatches.get(key) === readers) this.notificationHistoryBatches.delete(key);
        if (this.disposed) { for (const reader of readers) reader.reject(Error('Conversation controller disposed')); return; }
        void this.consumeHistory(conversationId, options, page => {
          for (const reader of readers) {
            try { reader.consume(page); } catch (error) { reader.reject(error); }
          }
        }).catch(error => { for (const reader of readers) reader.reject(error); });
      });
    });
  }

  /** 失败/取消没有成功 Final；任何起因的 Run 都可能包含追加来信。 */
  private async presentTerminalInputs(conversationId: string, runId: string): Promise<void> {
    let delayMs = 25;
    while (!this.disposed && this.active.conversationId === conversationId) {
      const notice = this.pendingStatuses.get(runId);
      if (!notice || !terminalResultForStatus(notice) || this.observedContinuations.get(runId)?.terminalInputsReconciled) return;
      try {
        const done = await this.notificationHistory(conversationId, { limit: 1 }, page => {
          if (this.disposed || this.active.conversationId !== conversationId) return true;
          if (this.pendingStatuses.get(runId)?.statusRevision !== notice.statusRevision) return false;
          const outside = (page.inputsOutsideHistory ?? []).filter(input => input.runId === runId);
          const messages = outside.map(input => input.message);
          const programOrigin = outside.some(input => input.programOrigin === true);
          let observed = this.observedContinuations.get(runId);
          this.presentRecordedInputs(conversationId, runId, messages, programOrigin);
          if (!observed) {
            const communication = messages.some(message => message.inputIdentity?.source.kind === "conversation") || programOrigin;
            observed = { conversationId, communication, sequences: new Map(), text: new ObservedTextPrefix(), settled: !communication };
            rememberBounded(this.observedContinuations, runId, observed);
          }
          observed.terminalInputsReconciled = true;
          this.finishObservedStatus(notice);
          return true;
        });
        if (done) return;
        continue;
      } catch {
        // 状态仍保留；短暂读取失败不丢终态，也不放行迟到输出。
      }
      await new Promise<void>(resolve => setTimeout(resolve, delayMs));
      delayMs = Math.min(delayMs * 2, 1000);
    }
  }

  /** A display run can outlive the local business waiter. Its identity stays
   * here until the independently drained process close/gap, never in an ACK. */
  private markProcessHistoryRendered(runId: string): void {
    rememberBounded(this.processHistory, runId, true);
    const process = this.processRuns.get(runId);
    if (process) process.historyRendered = true;
  }

  private consumeProcess(value: SessionProcessProjection): void {
    if (this.disposed || value.source?.conversationId !== this.active.conversationId ||
        (this.opts.pagedRecovery && (this.recoveryResetRequested || this.recoveryDeleted))) return;
    try { validateSessionProcessProjection(value); }
    catch { this.opts.onNotice?.('过程展示不可读取，请刷新正文。'); return; }
    const { source, payload } = value, runId = source.runId;
    if (!runId) return;
    // 当前执行尝试由权威状态确证：别的尝试的帧不进入展示；新尝试的帧遇到旧尝试的条目时，旧条目作废后重新开始
    const admission = this.lifecycles.admitProcess(runId, source.assignmentId, this.processRuns.get(runId)?.source.assignmentId);
    if (admission === 'drop') return;
    if (admission === 'restart') {
      const turnId = this.lifecycles.get(runId)?.turnId ?? this.processRuns.get(runId)?.source.turnId ?? source.turnId;
      this.processRuns.get(runId)?.text.reset();
      this.processRuns.delete(runId);
      this.opts.onProcessAttempt?.({ conversationId: source.conversationId, runId, ...(turnId ? { turnId } : {}) });
    }
    let process = this.processRuns.get(runId);
    if (!process) {
      if (this.processRuns.size >= 64) {
        const closed = [...this.processRuns].find(([, item]) => item.closed);
        if (closed) this.processRuns.delete(closed[0]);
        else { this.opts.onNotice?.('过程展示超出容量，请刷新正文。'); return; }
      }
      const input = source.turnOrigin?.messageIdentity;
      const local = this.durableRuns.get(runId)?.turnId ?? source.turnId ?? (input?.source.kind === 'user' ? input.id : undefined);
      const candidate = local ? this.localOutput.get(local) : undefined;
      const output = candidate?.conversationId === source.conversationId ? candidate : undefined;
      const text = this.observedContinuations.get(runId)?.text ?? output?.text ?? new ObservedTextPrefix();
      process = { source, text, lastSeq: -1, closed: false, historyRendered: this.processHistory.has(runId) || !!output?.recovering };
      this.processRuns.set(runId, process);
    }
    if (process.closed) return;
    if (process.source.assignmentId !== source.assignmentId) {
      process.closed = true;
      this.opts.onProcess?.({ ...value, payload: { kind: 'gap', reason: '过程来源已换代，请刷新正文。' } });
      this.wakeRecovery(); return;
    }
    // 同一派发的来源必然同带或同缺流代次（校验保证 assignmentId 与 streamEpoch 成对）；只在都有时比较。
    if (source.streamEpoch !== undefined && process.source.streamEpoch !== undefined && source.streamEpoch < process.source.streamEpoch) return;
    process.source = source;
    // closed intentionally reuses the last data sequence. It has its own
    // idempotence bit and must not be swallowed by ordinary data deduplication.
    if (payload.kind === 'closed' || payload.kind === 'gap') {
      if (source.sourceSeq < process.lastSeq) return;
      process.closed = true; this.opts.onProcess?.(value);
      const observed = this.observedContinuations.get(runId);
      if (payload.kind === 'gap' && observed) observed.streamIncomplete = true;
      this.opts.onObservedTurnComplete?.({ conversationId: source.conversationId, runId });
      this.wakeRecovery(); return;
    }
    if (source.sourceSeq <= process.lastSeq) return;
    process.lastSeq = source.sourceSeq;
    this.opts.onProcess?.(value);
    const watch = this.durableRuns.get(runId);
    const output = watch && this.localOutput.get(watch.turnId);
    if (output) output.text = process.text;
    let observed = this.observedContinuations.get(runId);
    if (!observed) {
      observed = { conversationId: source.conversationId, sequences: new Map(), text: process.text, settled: false,
        communication: source.turnOrigin?.messageIdentity?.source.kind === 'conversation' || source.turnOrigin?.channel === 'program' };
      rememberBounded(this.observedContinuations, runId, observed);
    }
    if (payload.kind !== 'yield' || process.historyRendered || observed.recovering || observed.settled) return;
    const identity = { conversationId: source.conversationId, runId };
    if (watch) this.markLocalTurnAccepted({ conversationId: watch.conversationId, turnId: watch.turnId });
    else this.opts.onObservedTurnDelta?.(identity);
    const delta = payload.delta;
    process.text.observe(delta, event => this.opts.onYield(event, { ...identity, kind: 'process', projection: value }), value.truncated);
  }

  /** Automatically admitted work has no local send waiter or legacy delta producer. */
  private consumeContinuationFrame(frame: StreamFrame): void {
    if (this.opts.pagedRecovery && (this.recoveryResetRequested || this.recoveryDeleted)) return;
    const communication = frame.meta.turnOrigin?.messageIdentity?.source.kind === "conversation";
    const programTurn = frame.meta.turnOrigin?.channel === "program";
    if (frame.ref.execution !== "conversation") return;
    if (frame.ref.conversationId !== this.active.conversationId) return;
    if (frame.payload.kind === "agent-event" && "event" in frame.payload.event) {
      const event = frame.payload.event;
      if (event.event === "agent:input_received") {
        this.opts.onObservedInputs?.({ conversationId: frame.ref.conversationId, runId: frame.ref.runId, ...event.payload });
      } else if (event.event === "agent:run_start" && communication) {
        this.opts.onObservedInputs?.({ conversationId: frame.ref.conversationId, runId: frame.ref.runId, inputs: [{ text: event.payload.prompt, identity: frame.meta.turnOrigin!.messageIdentity! }] });
      } else if (event.event === "agent:run_start" && programTurn) {
        this.opts.onObservedInputs?.({ conversationId: frame.ref.conversationId, runId: frame.ref.runId, inputs: [{ text: event.payload.prompt, programOrigin: true }] });
      }
    }
    if (!frame.meta.turnOrigin?.worksceneContinuation && !communication && !programTurn) return;
    let observed = this.observedContinuations.get(frame.ref.runId);
    if (!observed) {
      observed = { conversationId: frame.ref.conversationId, communication: communication || programTurn, sequences: new Map(), text: new ObservedTextPrefix(), settled: false };
      rememberBounded(this.observedContinuations, frame.ref.runId, observed);
    }
    const status = this.pendingStatuses.get(frame.ref.runId);
    if (status && terminalResultForStatus(status)) {
      this.consumeStatus(status);
      return;
    }
    // Final delivery and assignment streaming can arrive in either order.
    const final = this.pendingFinals.get(frame.ref.runId);
    if (final) {
      this.consumeFinal(final);
      return;
    }
    const sequenceKey = `${frame.assignmentId}:${frame.streamEpoch}`;
    const previousSeq = observed.sequences.get(sequenceKey) ?? 0;
    if (observed.settled || observed.recovering || frame.seq <= previousSeq) return;
    // A reference, missing frame or replacement stream breaks the displayable prefix.
    // Keep only its contiguous prefix and let the committed history supply the rest.
    if (frame.seq !== previousSeq + 1 || (observed.sequences.size > 0 && !observed.sequences.has(sequenceKey))) observed.streamIncomplete = true;
    if (observed.streamIncomplete) return;
    // Once continuity is lost, committed history owns the remainder. Retain
    // only the single displayable stream's cursor, not every later epoch.
    observed.sequences.set(sequenceKey, frame.seq);
    if (frame.payload.kind !== "agent-yield") return;
    if ("ref" in frame.payload.yield) {
      observed.streamIncomplete = true;
      return;
    }
    const delta = frame.payload.yield;
    if (delta.type === "progress_gap") { observed.streamIncomplete = true; return; }
    const identity = { conversationId: observed.conversationId, runId: frame.ref.runId };
    this.opts.onObservedTurnDelta?.(identity);
    observed.text.observe(delta, event => this.opts.onYield(event, { ...identity, kind: "stream", frame }));
  }

  private async presentContinuationFinal(frame: FinalFrame): Promise<void> {
    let before: { shardId: string; runIndex: number } | undefined;
    let delayMs = 25;
    while (!this.disposed && this.active.conversationId === frame.conversationId) {
      try {
        const next = await this.notificationHistory(frame.conversationId, {
          limit: 200, ...(before ? { before } : {}),
        }, page => {
          const match = page.runs.find((item) => "runId" in item.record && item.record.runId === frame.runId);
          let observed = this.observedContinuations.get(frame.runId);
          if (this.active.conversationId !== frame.conversationId || observed?.settled) return { done: true, before: undefined };
          if (match) {
            this.markProcessHistoryRendered(frame.runId);
            const programOrigin =
              "programOriginRunIds" in page &&
              Array.isArray(page.programOriginRunIds) &&
              page.programOriginRunIds.includes(frame.runId);
            this.presentRecordedInputs(frame.conversationId, frame.runId, match.record.messages, programOrigin);
            const communication = match.record.messages[0]?.inputIdentity?.source.kind === "conversation" || programOrigin;
            if (!observed && !match.record.worksceneContinuation && !communication) return { done: true, before: undefined };
            if (!observed) {
              observed = { conversationId: frame.conversationId, communication, sequences: new Map(), text: new ObservedTextPrefix(), settled: false };
              rememberBounded(this.observedContinuations, frame.runId, observed);
            }
            observed.settled = true;
            for (const remaining of observed.text.final(match.record.messages)) {
              const identity = { conversationId: frame.conversationId, runId: frame.runId };
              this.opts.onObservedTurnDelta?.(identity);
              this.opts.onYield({ type: "text_delta", text: remaining }, { ...identity, kind: "history", final: frame });
            }
            this.opts.onObservedTurnComplete?.({ conversationId: frame.conversationId, runId: frame.runId });
            return { done: true, before: undefined };
          }
          const last = page.runs.at(-1);
          if (page.hasMore && last) {
            return { done: false, before: { shardId: last.shardId, runIndex: last.record.runIndex } };
          }
          return { done: false, before: undefined };
        });
        if (next.done) return;
        if (next.before) { before = next.before; continue; }
      } catch {
        // A committed result may outlive a transient history projection/link failure.
      }
      before = undefined;
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
      delayMs = Math.min(delayMs * 2, 1_000);
    }
  }

  private presentRecordedInputs(conversationId: string, runId: string, messages: readonly Message[], programOrigin = false): void {
    if (conversationId !== this.active.conversationId || !this.opts.onObservedInputs) return;
    const inputs: {
      readonly text: string;
      readonly identity?: MessageInputIdentity;
      readonly programOrigin?: true;
    }[] = [];
    if (programOrigin && messages[0] && messages[0].inputIdentity?.source.kind !== "conversation") {
      inputs.push({ text: extractText(messages[0]), programOrigin: true });
    }
    for (const message of messages) {
      if (message.inputIdentity?.source.kind === "conversation") {
        inputs.push({ text: extractText(message), identity: message.inputIdentity });
      }
    }
    if (inputs.length) this.opts.onObservedInputs?.({ conversationId, runId, inputs });
  }

  private async retryCommittedRunLookup(runId: string): Promise<void> {
    const watch = this.durableRuns.get(runId);
    if (!watch) return;
    let delayMs = 25;
    while (this.durableRuns.get(runId) === watch) {
      try {
        if (await this.resolveCommittedRun(runId)) return;
      } catch {
        // History is a rebuildable projection. Final/status wakeups and this
        // bounded backoff converge after transient projection or link failure.
      }
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
      delayMs = Math.min(delayMs * 2, 1_000);
    }
  }

  private async resolveCommittedRun(runId: string): Promise<boolean> {
    const watch = this.durableRuns.get(runId);
    if (!watch) return false;
    let before: { shardId: string; runIndex: number } | undefined;
    while (this.durableRuns.get(runId) === watch) {
      const next = await this.notificationHistory(watch.conversationId, {
        limit: 200,
        ...(before ? { before } : {}),
      }, page => {
        // Another consumer of this page can finish the same local waiter.
        // Its original watch must still own the result at consumption time.
        if (this.durableRuns.get(runId) !== watch) return { resolved: true, before: undefined };
        const match = page.runs.find(
          (item) => "runId" in item.record && item.record.runId === runId,
        );
        if (match) {
          this.markProcessHistoryRendered(runId);
          this.presentRecordedInputs(watch.conversationId, runId, match.record.messages);
          // A reconnect can discover the committed record without receiving a
          // Final notification. Finish its body before releasing the local waiter.
          const output = this.localOutput.get(watch.turnId);
          const observed = this.observedContinuations.get(runId);
          if (output && !observed?.settled && watch.conversationId === this.active.conversationId) {
            output.recovering = true;
            for (const text of output.text.final(match.record.messages)) {
              this.opts.onYield({ type: "text_delta", text }, { conversationId: watch.conversationId, turnId: watch.turnId, runId, kind: "history" });
              output.text.append(text);
            }
            if (observed) observed.settled = true;
          }
          if (match.record.postTurnControl) {
            this.pendingPostTurnControls.set(watch.turnId, match.record.postTurnControl);
          }
          // 已提交的记录出现在历史里：提交已经查证，该运行进入终态
          this.applyLifecycleFinal(watch.conversationId, runId);
          this.finishTurn(watch.conversationId, watch.turnId, {
            reason: "completed",
            message: finalAssistantMessageOf(match.record.messages),
            usage: match.record.usage ?? { inputTokens: 0, outputTokens: 0 },
          });
          return { resolved: true, before: undefined };
        }
        const last = page.runs.at(-1);
        return { resolved: false, before: page.hasMore && last ? { shardId: last.shardId, runIndex: last.record.runIndex } : undefined };
      });
      if (next.resolved) return true;
      if (!next.before) return false;
      before = next.before;
    }
    return false;
  }

  private async reconcileDurableRuns(): Promise<void> {
    const watches = [...this.durableRuns.entries()];
    for (let offset = 0; offset < watches.length; offset += 64) {
      const batch = watches.slice(offset, offset + 64);
      let cursors = batch.map(([runId, watch]) => ({
        conversationId: watch.conversationId,
        runId,
        afterStatusRevision: watch.statusRevision,
      }));
      while (cursors.length > 0) {
        const history = await this.opts.conversation.statusHistory(cursors);
        for (const notice of history.notices) this.consumeStatus(notice);
        cursors = advancedStatusCursors(cursors, history.next);
      }
    }
    await Promise.all(
      [...this.durableRuns.keys()].map((runId) => this.resolveCommittedRun(runId)),
    );
  }

  /** 自动运行没有本地 waiter；重连从当前 Owner 补齐断线期间的运行身份和状态。 */
  private async reconcileObservedRuns(): Promise<void> {
    const conversationId = this.active.conversationId;
    const runIds = await this.consumeHistory(conversationId, { limit: 1 }, page => {
      const result = new Set([...this.observedContinuations.entries()]
        .filter(([, run]) => run.conversationId === conversationId && !run.settled)
        .map(([runId]) => runId));
      for (const input of page.inputsOutsideHistory ?? []) {
        if (input.state === "uncertain" || (input.message.inputIdentity?.source.kind === "conversation" || input.programOrigin === true) &&
            !this.observedContinuations.get(input.runId)?.terminalInputsReconciled) result.add(input.runId);
      }
      return result;
    });
    if (this.disposed || this.active.conversationId !== conversationId) return;
    const pending = [...runIds].filter(runId => !this.durableRuns.has(runId));
    for (let offset = 0; offset < pending.length; offset += 64) {
      let cursors = pending.slice(offset, offset + 64).map(runId => ({
        conversationId, runId, afterStatusRevision: this.pendingStatuses.get(runId)?.statusRevision ?? 0,
      }));
      while (cursors.length > 0 && !this.disposed && this.active.conversationId === conversationId) {
        const history = await this.opts.conversation.statusHistory(cursors);
        if (this.disposed || this.active.conversationId !== conversationId) return;
        for (const notice of history.notices) this.consumeStatus(notice);
        cursors = advancedStatusCursors(cursors, history.next);
      }
    }
  }

  private async reconcileDurableRun(runId: string): Promise<void> {
    const watch = this.durableRuns.get(runId);
    if (!watch) return;
    let cursors = [
      {
        conversationId: watch.conversationId,
        runId,
        afterStatusRevision: watch.statusRevision,
      },
    ];
    while (cursors.length > 0 && this.durableRuns.get(runId) === watch) {
      const history = await this.opts.conversation.statusHistory(cursors);
      for (const notice of history.notices) this.consumeStatus(notice);
      cursors = advancedStatusCursors(cursors, history.next);
    }
    if (this.durableRuns.get(runId) === watch) this.startFinalLookup(runId);
  }

  /** 打断当前对话的 in-flight turn——complete 随宿主 cleanup 自然到达。 */
  async abort(): Promise<void> {
    const turnId = this.localTurnsByConversation.get(this.active.conversationId);
    if (!turnId) { await this.abortBackgroundTask(); return; }
    const runId = this.durableRunByTurn.get(turnId);
    const requestId = `cancel:${generateTurnId()}`;
    if (runId) {
      await this.opts.conversation.abort(
        this.active.conversationId,
        requestId,
        runId,
      );
      return;
    }
    const existing = this.pendingAbortByTurn.get(turnId);
    if (existing) return existing.promise;
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<void>((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    this.pendingAbortByTurn.set(turnId, { requestId, promise, resolve, reject });
    return promise;
  }

  /** 无本地 waiter 时也从当前对话权威事实定位运行；不依赖是否见过实时帧。 */
  async abortBackgroundTask(): Promise<boolean> {
    const conversationId = this.active.conversationId;
    const { targets } = await this.opts.conversation.controlTargets(conversationId);
    if (this.active.conversationId !== conversationId) return false;
    if (targets.length > 1) throw new Error("当前对话有多个待处理运行，无法确定停止目标；未取消任何运行。");
    const runId = targets[0]?.runId;
    if (runId) {
      await this.opts.conversation.abort(conversationId, `cancel:${generateTurnId()}`, runId);
      return true;
    }
    return this.abortWorksceneTask();
  }

  /**
   * 只停指定的这一次运行（按键时屏上显示的那次）：它仍是可停目标或委托任务时才停；已结束、不在其中都返回 false，
   * 不改停当前别的运行。
   */
  async abortRunIfActive(runId: string): Promise<boolean> {
    const conversationId = this.active.conversationId;
    const { targets } = await this.opts.conversation.controlTargets(conversationId);
    if (this.active.conversationId !== conversationId) return false;
    if (targets.some((target) => target.runId === runId)) {
      await this.opts.conversation.abort(conversationId, `cancel:${generateTurnId()}`, runId);
      return true;
    }
    const task = (await this.opts.workscene.tasks(conversationId)).find((item) => item.runId === runId);
    if (!task || this.active.conversationId !== conversationId) return false;
    await this.opts.workscene.stopTask(conversationId, task, `stop-task:${generateTurnId()}`);
    if (this.focusedTaskByConversation.get(conversationId) === runId) this.focusedTaskByConversation.delete(conversationId);
    return true;
  }

  /** Resolve current entrusted work from owner facts even without a local send waiter or stream. */
  async abortWorksceneTask(): Promise<boolean> {
    const conversationId = this.active.conversationId;
    const tasks = await this.opts.workscene.tasks(conversationId);
    if (!tasks.length || this.active.conversationId !== conversationId) return false;
    const focused = tasks.find((task) => task.runId === this.focusedTaskByConversation.get(conversationId));
    const target = focused ?? (tasks.length === 1 ? tasks[0] : undefined);
    if (!target) throw new Error("当前对话有多项委托，请说明要停止哪一项；未取消任何任务。");
    await this.opts.workscene.stopTask(conversationId, target, `stop-task:${generateTurnId()}`);
    this.focusedTaskByConversation.delete(conversationId);
    return true;
  }

  // ─── 会话命令执行体(分发在 cli、执行在宿主) ───

  async uncertainRuns(): Promise<Extract<ConversationStatusNotice, { state: "uncertain" }>[]> {
    const conversationId = this.active.conversationId;
    const runIds = await this.consumeHistory(conversationId, { limit: 1 }, page =>
      [...new Set((page.inputsOutsideHistory ?? []).filter(input => input.state === "uncertain").map(input => input.runId))]);
    if (this.active.conversationId !== conversationId) return [];
    const latest = new Map<string, ConversationStatusNotice>();
    let cursors = runIds
      .map(runId => ({ conversationId, runId, afterStatusRevision: 0 }));
    while (cursors.length > 0) {
      const history = await this.opts.conversation.statusHistory(cursors);
      if (this.active.conversationId !== conversationId) return [];
      for (const notice of history.notices) {
        if (notice.ref.conversationId !== conversationId) continue;
        const prior = latest.get(notice.ref.runId);
        if (!prior || notice.statusRevision > prior.statusRevision) latest.set(notice.ref.runId, notice);
      }
      cursors = advancedStatusCursors(cursors, history.next);
    }
    return [...latest.values()].filter((notice): notice is Extract<ConversationStatusNotice, { state: "uncertain" }> => notice.state === "uncertain");
  }

  async resolveUncertain(...args: Parameters<RpcConversationFacade["resolveUncertain"]>): Promise<void> {
    if (args[0].ref.conversationId !== this.active.conversationId) throw new Error("当前对话已切换，未执行处理。");
    await this.opts.conversation.resolveUncertain(...args);
    await this.reconcileObservedRuns();
  }

  async listConversationPage(page: import('@zhixing-ai/core/conversation/application').ConversationDirectoryPageRequest) {
    return this.opts.conversation.listPage(page);
  }

  async listConversations(): Promise<SessionConversationEntry[]> {
    return this.opts.conversation.list();
  }

  async history(
    conversationId: string,
    opts?: { limit?: number },
  ): Promise<RunsPage> {
    return this.opts.conversation.history(conversationId, opts);
  }

  /** 建新对话并切过去。 */
  async newConversation(): Promise<ActiveConversation> {
    const created = await this.opts.conversation.newConversation();
    await this.switchActive({
      conversationId: created.conversationId,
      name: created.name,
      mode: { kind: "main" },
    });
    return this.active;
  }

  async rename(name: string): Promise<void> {
    if (this.active.mode.kind === 'workscene') {
      const current = this.active;
      const scene = await this.opts.workscene.rename(this.active.mode.sceneId, name);
      if (this.active === current) this.active = { ...current, name: scene.name,
        mode: { kind: 'workscene', sceneId: scene.sceneId, sceneName: scene.name } };
      return;
    }
    const renamed = await this.opts.conversation.rename(
      this.active.conversationId,
      name,
    );
    this.active = { ...this.active, name: renamed.name };
  }

  async clear(): Promise<void> {
    await this.opts.conversation.clear(this.active.conversationId);
  }

  async compact(): Promise<SessionCompactResult> {
    return this.opts.conversation.compact(this.active.conversationId);
  }

  /** 当前对话的上下文预算视图(/usage /context)。 */
  async contextBudget(): Promise<SessionContextBudgetResult> {
    return this.opts.conversation.contextBudget(this.active.conversationId);
  }

  /** 当前对话的完整用量视图(/usage)。 */
  async usage(): Promise<SessionUsageResult> {
    return this.opts.conversation.usage(this.active.conversationId);
  }

  /**
   * 接入面正在看 / 即将看的对话——带外事件（run scope 与推进控制面）的
   * 过滤谓词。切换型 RPC 期间目标对话的事件同样放行，恢复期知情不丢。
   */
  isWatching(conversationId: string): boolean {
    return (
      conversationId === this.active.conversationId ||
      (this.pendingSwitchTarget?.(conversationId) ?? false)
    );
  }

  /** 切换到既有对话(宿主 touch + 返回 meta),指针随之移动。 */
  async resume(conversationId: string): Promise<{
    active: ActiveConversation;
    advancement?: SessionAdvancementStateSnapshot;
    adoptionReview?: SessionAdoptionReviewResult;
  }> {
    this.pendingSwitchTarget = (id) => id === conversationId;
    try {
      const resumed = await this.opts.conversation.resume(conversationId);
      await this.switchActive(toActiveConversation(resumed));
      return {
        active: this.active,
        ...(resumed.advancement ? { advancement: resumed.advancement } : {}),
        ...(resumed.adoptionReview
          ? { adoptionReview: resumed.adoptionReview }
          : {}),
      };
    } finally {
      this.pendingSwitchTarget = null;
    }
  }

  /** /advancement 的数据面：当前对话的推进详情（宿主随查随算）。 */
  async advancementDetail(): Promise<SessionAdvancementDetailResult> {
    return await this.opts.conversation.advancementDetail(
      this.active.conversationId,
    );
  }

  async deleteConversation(conversationId: string): Promise<void> {
    await this.opts.conversation.delete(conversationId);
    if (this.observedConversationId === conversationId) {
      this.observedConversationId = null;
    }
  }

  // ─── 工作场景(进出 = 宿主取建对话 + 指针切换) ───

  async enterScene(sceneId: string): Promise<{
    active: ActiveConversation;
    advancement?: SessionAdvancementStateSnapshot;
  }> {
    // 目标对话 id 由宿主 enter 决定，切换期以场景全域键前缀放行
    this.pendingSwitchTarget = (id) =>
      id.startsWith(`${WORKSCENE_CONVERSATION_PREFIX}${sceneId}:`);
    try {
      const entered = await this.opts.workscene.enter(sceneId);
      await this.switchActive({
        conversationId: entered.conversationId,
        name: entered.scene.name,
        mode: deriveMode(entered.conversationId, entered.scene.name),
      });
      return {
        active: this.active,
        ...(entered.advancement ? { advancement: entered.advancement } : {}),
      };
    } finally {
      this.pendingSwitchTarget = null;
    }
  }

  /**
   * 场景内更换 / 解绑工作目录的 turn 边界事务。
   *
   * 先撤当前 observer,让服务层 quiesce 的 in-use 守卫看到真实空闲;落盘成功后
   * 重新 enter 同一场景,新 runtime 按新目录装配。set 失败时重挂原 observer,
   * enter 失败交给接入面按退出 fallback 处理。
   */
  async setCurrentSceneWorkdirAndReenter(
    sceneId: string,
    workspace: { deviceId: string; bindingRef: string } | null,
  ): Promise<SetCurrentSceneWorkdirResult> {
    if (
      this.active.mode.kind !== "workscene" ||
      this.active.mode.sceneId !== sceneId
    ) {
      return { kind: "scene-mismatch", active: this.active };
    }

    const previousConversationId = this.active.conversationId;
    if (this.observedConversationId === previousConversationId) {
      await this.opts.conversation.unsubscribe(previousConversationId).catch(() => {});
      this.observedConversationId = null;
    }

    let scene: WorksceneSummary;
    try {
      scene = await this.opts.workscene.setWorkdir(sceneId, workspace);
    } catch (error) {
      if (isRpcNotFound(error)) {
        return { kind: "scene-missing", active: this.active, error };
      }
      await this.subscribeActive();
      return { kind: "set-failed", active: this.active, error };
    }

    try {
      const entered = await this.enterScene(sceneId);
      return {
        kind: "reentered",
        active: entered.active,
        scene,
        ...(entered.advancement ? { advancement: entered.advancement } : {}),
      };
    } catch (error) {
      return { kind: "enter-failed", active: this.active, scene, error };
    }
  }

  /**
   * 退出场景:宿主 touch + 指针切回一个真实存在的 main 对话。
   *
   * mainTarget 是接入面本地保存的"进场前主对话"指针;多接入面下它可能
   * 在场景期间被其它端删除。退出时必须重新经宿主 resume 校验,不可把
   * 悬挂 id 写回 active。目标不存在时按产品语义降级到最近 main 对话,
   * 再无则新建 main 对话。
   */
  async exitScene(mainTarget: ActiveConversation): Promise<ExitSceneResult> {
    if (this.active.mode.kind !== "workscene") {
      return { kind: "not-in-workscene", active: this.active };
    }
    try {
      return await this.exitSceneInner(this.active.mode.sceneId, mainTarget);
    } finally {
      this.pendingSwitchTarget = null;
    }
  }

  private async exitSceneInner(
    sceneId: string,
    mainTarget: ActiveConversation,
  ): Promise<ExitSceneResult> {
    const leavingConversationId = this.active.conversationId;
    if (this.observedConversationId === leavingConversationId) {
      await this.opts.conversation
        .unsubscribe(leavingConversationId)
        .catch(() => {});
      this.observedConversationId = null;
    }
    await this.opts.workscene.exit(sceneId, leavingConversationId);
    // 目标可能从 mainTarget 逐级降级到候选——每次 resume 前把切换窗口
    // 收敛到当次精确目标，不按整个 main 域放行。
    const resolved = await resolveWorksceneMainReturn(mainTarget.conversationId, {
      resume: (conversationId) => {
        this.pendingSwitchTarget = (id) => id === conversationId;
        return this.opts.conversation.resumeIfExists(conversationId);
      },
      list: () => this.opts.conversation.list(),
      create: () => this.opts.conversation.newConversation(),
    });
    await this.switchActive(toMainActive(resolved.conversation));
    if (resolved.kind === "returned") return {
      kind: "returned", active: this.active,
      ...(resolved.conversation.advancement ? { advancement: resolved.conversation.advancement } : {}),
    };
    return {
      kind: resolved.kind,
      active: this.active,
      missingConversationId: mainTarget.conversationId,
      ...(resolved.kind !== "fallback-new" && resolved.conversation.advancement ? { advancement: resolved.conversation.advancement } : {}),
    };
  }

  /**
   * 消费宿主会话级变更通知。taskList 属独立只读视图,由 repl 的 TaskListViewCache
   * 处理；这里仅维护当前对话指针本身。
   */
  applySessionChanged(payload: SessionChangedPayload): SessionChangeReaction {
    if (payload.conversationId !== this.active.conversationId) {
      return { kind: "ignored" };
    }
    if (payload.change === "taskList" || payload.change === "modelSelection") {
      return { kind: "ignored" };
    }
    if (payload.change === "renamed") {
      this.active = { ...this.active, name: payload.name };
      return { kind: "renamed", name: payload.name };
    }
    if (payload.change === "cleared") {
      this.processRuns.clear();
      // 清空后旧运行不再属于可见对话：生命周期按恢复事实重建
      this.resetLifecycles();
      this.recoveryVersion++; this.recoveryResetRequested = true; this.wakeReceipt?.(); this.wakeRecovery();
      return { kind: "cleared" };
    }
    this.resetLifecycles();
    this.recoveryVersion++; this.recoveryDeleted = true; this.wakeReceipt?.();
    const turnId = this.localTurnsByConversation.get(payload.conversationId);
    if (turnId) this.finishTurn(payload.conversationId, turnId, { reason: 'error', error: { name: 'ConversationDeleted', message: '当前对话已删除。' }, usage: { inputTokens: 0, outputTokens: 0 } });
    return { kind: "deleted" };
  }

  async listScenes(): Promise<WorksceneSummary[]> {
    return this.opts.workscene.list();
  }

  dispose(): void {
    this.processRuns.clear();
    this.processHistory.clear();
    this.lifecycles.clear();
    this.disposed = true;
    this.localOutput.clear(); this.wakeReceipt?.();
    clearImmediate(this.lookupScheduled); this.lookupScheduled = undefined;
    clearTimeout(this.recoveryTimer); this.recoveryTimer = undefined;
    clearTimeout(this.completionRetry); this.completionRetry = undefined;
    this.observedContinuations.clear();
    this.localRunTurns.clear();
    for (const unsub of this.unsubscribes) unsub();
    for (const turnId of this.pendingAbortByTurn.keys()) {
      this.resolvePendingAbort(turnId);
    }
    this.waiters.clear();
    this.turnOutcomes.clear();
    this.pendingPostTurnControls.clear();
    this.localTurnsByConversation.clear();
    this.localTurnAcceptances.clear();
    this.durableRuns.clear();
    this.durableRunByTurn.clear();
    this.pendingFinals.clear();
    this.finalRevisionByConversation.clear();
    this.pendingStatuses.clear();
    this.finalLookups.clear();
    this.continuationFinalLookups.clear();
    this.continuationStatusLookups.clear();
    this.observedConversationId = null;
  }
}

const UNCERTAIN_RUN_NOTICE = "本次运行结果待确认，输入 /resolve 选择处理方式；已发生的操作不会自动重做。";

/** 旁观运行终态写进正文的一句。结果待确认不写：它由状态行的持续义务说明承载，直到 /resolve 关闭，写进正文会在关闭后仍让人去处理 */
function observedTerminalText(label: string, result: WireAgentResult): string | undefined {
  if (result.reason === "error" && result.error.name === "RunUncertain") return undefined;
  return result.reason === "error" ? `\n${label}未完成：${result.error.message}\n` : `\n${label}已停止。\n`;
}

function terminalResultForStatus(
  notice: ConversationStatusNotice,
): WireAgentResult | undefined {
  const resultingState =
    notice.state === "uncertain-closed" ? notice.resultingState : notice.state;
  if (resultingState === "uncertain") {
    return { reason: "error", error: { name: "RunUncertain", message: UNCERTAIN_RUN_NOTICE }, usage: { inputTokens: 0, outputTokens: 0 } };
  }
  if (resultingState === "cancelled") {
    return {
      reason: "aborted",
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }
  if (resultingState === "failed" || resultingState === "expired") {
    return {
      reason: "error",
      error: {
        name: resultingState === "expired" ? "RunExpired" : "RunFailed",
        message: notice.reason ?? `Conversation run ${resultingState}`,
      },
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }
  return undefined;
}

/** Owner 到尾页仍保留 subject 水位；只续读确有推进的游标。 */
function advancedStatusCursors(
  previous: readonly ConversationStatusCursor[],
  next: readonly ConversationStatusCursor[],
): ConversationStatusCursor[] {
  return next.filter(cursor => previous.some(before =>
    before.conversationId === cursor.conversationId && before.runId === cursor.runId &&
    cursor.afterStatusRevision > before.afterStatusRevision));
}

type ExactFact = import('@zhixing-ai/core/contracts').ConversationRunFactsPage['entries'][number];

/**
 * 把精确补齐的事实与本页开头的当前集合段按源顺序合并。当前集合段在本页读完时，剩余的精确事实排在其后的
 * 尾部事实之前；没读完时，顺序键更大的精确事实留到下一页再合并。
 */
function mergeExactFacts(page: ConversationControlPage, pending: readonly ExactFact[]): { facts: ConversationControlFact[]; pending: readonly ExactFact[] } {
  if (!pending.length) return { facts: [...page.facts], pending };
  const orders = page.currentOrder ?? [], facts: ConversationControlFact[] = [];
  let next = 0;
  for (let index = 0; index < orders.length; index++) {
    while (next < pending.length && pending[next]!.order < orders[index]!) facts.push(pending[next++]!.fact);
    facts.push(page.facts[index]!);
  }
  const rest = page.facts.slice(orders.length);
  if (page.cursor.current) return { facts: [...facts, ...rest], pending: pending.slice(next) };
  return { facts: [...facts, ...pending.slice(next).map(entry => entry.fact), ...rest], pending: [] };
}

/** 本地回合负责展示的运行：恢复链消费完它的终态后回收（见 consumeRecoveredFact） */
function rememberLocalRun(map: Map<string, { readonly turnId: string; readonly text: ObservedTextPrefix }>, runId: string, value: { readonly turnId: string; readonly text: ObservedTextPrefix }): void {
  map.delete(runId);
  map.set(runId, value);
}

function rememberBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.set(key, value);
  if (map.size <= 64) return;
  for (const [oldest, item] of map) {
    if (item && typeof item === 'object' && 'recovering' in item && item.recovering) continue;
    map.delete(oldest); break;
  }
}

function isRpcNotFound(error: unknown): error is RpcClientError {
  return (
    error instanceof RpcClientError &&
    error.code === RPC_ERROR_CODES.NOT_FOUND
  );
}

function toMainActive(input: {
  conversationId: string;
  name: string;
}): ActiveConversation {
  return {
    conversationId: input.conversationId,
    name: input.name,
    mode: { kind: "main" },
  };
}

function toActiveConversation(input: {
  conversationId: string;
  name: string;
}): ActiveConversation {
  return {
    conversationId: input.conversationId,
    name: input.name,
    mode: deriveMode(input.conversationId),
  };
}

function isAwaitingRubricResult(
  result: SessionSendResult,
): result is SessionAwaitingRubricResult {
  return (
    "status" in result &&
    result.status === "awaiting-rubric-confirmation"
  );
}

function isContractFailedResult(
  result: SessionSendResult,
): result is SessionContractFailedResult {
  return "status" in result && result.status === "contract-failed";
}

function isCancelledRubricResult(
  result: SessionSendResult,
): result is SessionCancelledRubricResult {
  return "status" in result && result.status === "cancelled";
}

function isDirectExecutionCancelResult(
  result: SessionAdvancementCancelResult,
): result is Extract<SessionAdvancementCancelResult, { status: "direct-execution" }> {
  return result.status === "direct-execution";
}
