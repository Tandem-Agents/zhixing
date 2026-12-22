import type { DurableLogCheckpoint } from '../authority/interfaces.js';
import type { MessageInputIdentity, TextFileMaterial } from '../types/messages.js';
import type { ConversationStatusNotice, FinalFrame } from './protocol.js';
import type { ConversationRunState } from './foundation.js';
import type { TokenUsage } from '../types/llm.js';

/** Commit metadata is separate from replaying the committed body. This is a
 * read projection of the commit, not a fabricated AgentResult. */
export interface ConversationCommitSummary {
  readonly runIndex: number;
  readonly usage?: TokenUsage;
  readonly navigation?: { readonly kind: 'enter'; readonly sceneId: string } | { readonly kind: 'exit' } |
    { readonly kind: 'set_workdir'; readonly sceneId: string; readonly workspace: { readonly deviceId: string; readonly bindingRef: string } | null };
  readonly handedOff: boolean;
  readonly conflict: boolean;
  /** Absent on older commits: recovery must conservatively inspect them. */
  readonly controlRecovery?: boolean;
  /** 只在运行记录带推进提议时出现；推进待办目录据此登记“提议待接受”，不为普通提交读取正文。 */
  readonly advancementProposal?: true;
}
export interface ConversationCompletionPage {
  readonly conversationId: string;
  readonly runId: string;
  readonly ownerEpoch: number;
  readonly commitRevision?: number;
  readonly summary?: ConversationCommitSummary;
}
export interface ConversationContextPage {
  readonly text?: string;
  readonly turnCount: number;
  readonly preparing?: { readonly bytes: number; readonly total: number };
}
/** Current control identities only; no transcript or input body is loaded. */
export interface ConversationControlTargets {
  readonly targets: readonly { readonly runId: string; readonly state: 'queued' | 'dispatched' | 'running' | 'cancel-requested' }[];
}
/** Coordinates in an immutable committed body; no presentation tokens cross
 * this boundary. Offsets count source UTF-16 code units, never screen rows. */
export interface ConversationBodyCursor {
  readonly conversationId: string;
  readonly ownerEpoch: number;
  readonly clearId?: string;
  /** Present for the owner's ordered history, including uncovered durable inputs. */
  readonly history?: { readonly key: string; readonly throughLsn: number; readonly after?: true };
  readonly revision: number;
  readonly message: number;
  readonly block: number;
  readonly offset: number;
}
export interface ConversationBodyFragment {
  readonly cursor: ConversationBodyCursor;
  readonly runId: string;
  readonly runIndex: number;
  readonly message: number;
  readonly block: number;
  readonly role: string;
  readonly type: string;
  readonly toolId?: string;
  readonly isError?: boolean;
  readonly text: string;
  readonly offset: number;
  readonly length: number;
  readonly final: boolean;
  /** 工具块只给有界事实（text 为空串），不给原文；格式化留在接入面。 */
  readonly tool?: TranscriptToolFacts;
  /** 文件材料文本块只给有界结构描述（text 为空串），不给包装全文；格式化留在接入面。 */
  readonly material?: TextFileMaterial;
  /** 当该用户消息具备已核实的跨会话来源身份时给出源对话标识。 */
  readonly sourceConversationId?: string;
  /** 当该运行首条用户输入来自已核实的本机程序入口时置真。 */
  readonly programOrigin?: true;
}

/**
 * 工具块的有界事实，只含实际读到的值。结果块在同一运行记录里按 toolId 配对它的调用；
 * 有结果的调用块不单独给出，没有结果的调用块给出 kind 'call'。
 */
export type TranscriptToolFacts =
  | {
      readonly kind: 'result';
      /** 配对到的调用：名称、白名单目标输入（每项有界）与它在运行记录里的位置；没配对到时缺省 */
      readonly call?: TranscriptToolCallFacts & { readonly message: number; readonly block: number };
      /** 结果原文总长度（UTF-16 单元，取自索引，不读原文） */
      readonly length: number;
      readonly isError: boolean;
      /** 只在失败时读取的有界开头 */
      readonly head?: string;
      readonly disposition?: import('../types/messages.js').ToolResultDisposition;
    }
  | ({ readonly kind: 'call' } & TranscriptToolCallFacts);

export interface TranscriptToolCallFacts {
  readonly name: string;
  readonly input: Readonly<Record<string, string>>;
}
export interface ConversationBodyPage {
  /** A final-reply lookup returns the assistant ordinal and its original start cursor, without the body. */
  readonly reply?: number;
  readonly historyThroughInputLsn?: number;
  /** 首页冻结的本地权威边界（完整 checkpoint）；控制页以它为起点，跳过已由历史覆盖的部分。 */
  readonly historyThrough?: DurableLogCheckpoint;
  readonly fragments: readonly ConversationBodyFragment[];
  readonly cursor?: ConversationBodyCursor;
  readonly hasMore: boolean;
  readonly reset: boolean;
  readonly preparing?: { readonly bytes: number; readonly total: number };
}

/** A read position in the original conversation authority, never a delivery
 * acknowledgement. The caller commits it only after consuming the page. */
export interface ConversationControlCursor {
  readonly conversationId: string;
  readonly ownerEpoch: number;
  readonly clearedThroughLsn: number;
  readonly clearId?: string;
  readonly baseId?: string;
  readonly baseItem: number;
  /** Completed runs through this revision are owned by the ordinary history
   * view. Failed/uncommitted source inputs are still recovered from the log. */
  readonly historyThroughCommitRevision?: number;
  /** All inputs through this local authority boundary (and the imported base)
   * belong to the ordered history, including its not-yet-loaded older pages. */
  readonly historyThroughInputLsn?: number;
  /** 从历史边界起步时，先补发边界之前仍未结束的运行（当前集合），after 是已消费的最后一行；
   * 这一段读完后去掉此字段，再从边界扫描其后的控制事实。 */
  readonly current?: { readonly after?: string };
  readonly upper: DurableLogCheckpoint;
  /** Boundary before the envelope currently being consumed. */
  readonly after: DurableLogCheckpoint;
  readonly item: number;
}
export type ConversationControlFact =
  | { readonly kind: 'status'; readonly historyCovered?: boolean; readonly notice: ConversationStatusNotice; readonly communication: boolean; readonly continuation?: boolean; readonly programOrigin?: boolean; readonly commitRevision?: number }
  | { readonly kind: 'input'; readonly cursor: ConversationInputCursor }
  | { readonly kind: 'final'; readonly frame: FinalFrame };
export interface ConversationControlPage {
  readonly facts: readonly ConversationControlFact[];
  /** 本页开头属于当前集合段的事实的源顺序键（与 facts 前若干项一一对应），供调用方与精确补齐的事实按源顺序合并 */
  readonly currentOrder?: readonly string[];
  readonly cursor: ConversationControlCursor;
  readonly hasMore: boolean;
  readonly reset: boolean;
}
export interface ConversationInputCursor {
  readonly conversationId: string;
  readonly runId: string;
  readonly ownerEpoch: number;
  readonly clearedThroughLsn: number;
  readonly clearId?: string;
  readonly baseId?: string;
  readonly imported?: true;
  readonly inputKey?: string;
  readonly upper: DurableLogCheckpoint;
  readonly position: number;
  readonly part: number;
  readonly offset: number;
  readonly contentOffset: number;
}
/** The same textual input projection used by observed-input display, split
 * before transport. Source identity and absolute text position survive paging. */
export interface ConversationInputFragment {
  readonly identity: MessageInputIdentity;
  readonly programOrigin?: true;
  readonly text: string;
  readonly contentOffset: number;
  readonly final: boolean;
  /** 当前片段所属输入 part 序号及其在 part 内的偏移与收尾标志；材料块给有界描述（text 为空串）。 */
  readonly part?: number;
  readonly partOffset?: number;
  readonly partFinal?: boolean;
  readonly material?: TextFileMaterial;
}
export interface ConversationInputPage {
  readonly input?: ConversationInputFragment;
  readonly cursor: ConversationInputCursor;
  readonly hasMore: boolean;
  readonly reset: boolean;
}
export type ConversationRecoveryRequest =
  | { readonly mode: 'context'; readonly conversationId: string }
  | { readonly mode: 'control-targets'; readonly conversationId: string }
  | { readonly mode: 'body-page'; readonly conversationId: string; readonly finalReply?: true; readonly includeInputs?: true; readonly cursor?: ConversationBodyCursor; readonly direction?: 'forward' | 'reverse'; readonly runId?: string }
  | { readonly mode: 'completion'; readonly conversationId: string; readonly runId: string; readonly ownerEpoch?: number }
  | { readonly mode: 'control-page'; readonly conversationId: string; readonly cursor?: ConversationControlCursor; readonly historyRunIds?: readonly string[]; readonly historyThrough?: DurableLogCheckpoint }
  /** 指定运行在历史边界之前的控制事实（已不在当前集合里的终态与已提交的 final），按运行精确读取，每次至多 32 个。
   * 边界之后的事实由控制页的尾部按日志顺序给出，未结束运行由当前集合给出，这里都不重复。 */
  | { readonly mode: 'run-facts'; readonly conversationId: string; readonly runIds: readonly string[]; readonly historyThroughInputLsn: number }
  /** 指定运行（每次至多 32 个）的当前状态，供历史在每个运行末尾标出它的结果；只读，不经恢复链。 */
  | { readonly mode: 'run-outcomes'; readonly conversationId: string; readonly runIds: readonly string[] }
  | { readonly mode: 'input-page'; readonly conversationId: string; readonly runId: string; readonly cursor?: ConversationInputCursor };
/** 按源顺序排列；order 是源顺序键（来源段、位置、条目序号），与控制页当前集合段的 currentOrder 可比较 */
export interface ConversationRunFactsPage { readonly entries: readonly { readonly order: string; readonly fact: Exclude<ConversationControlFact, { readonly kind: 'input' }> }[] }
/**
 * 运行的当前状态：missing 表示该对话里确实没有这次运行的记录；unknown 表示无法据记录判断
 * （导入的历史基底不带运行记录），接入面不据此下结论。reason 只在失败类状态给出，有界。
 */
export interface ConversationRunOutcomesPage {
  readonly entries: readonly { readonly runId: string; readonly state: ConversationRunState | 'missing' | 'unknown'; readonly reason?: string }[];
}
export type ConversationRecoveryPage = ConversationControlPage | ConversationInputPage | ConversationCompletionPage | ConversationBodyPage | ConversationContextPage | ConversationControlTargets | ConversationRunFactsPage | ConversationRunOutcomesPage;
