/** 会话的持久化输入只保存原始用户消息、随后产生的消息和运行信息。 */
import type { AgentResult } from "./run.js";
import type {
  Message,
  ToolUseBlock,
} from "./messages.js";
import {
  emptyAssistantMessage,
  findLastAssistantMessage,
} from "./messages.js";
import type { RunRecordInput } from "../transcript/shard/types.js";
import type {
  RunRecordAdvancementMetadata,
  ToolCallRecord,
  TurnSource,
} from "../transcript/types.js";

// ─── 构造 ───

export interface BuildRunRecordInput {
  /**
   * 原始 user 消息（未经任何注入增强的版本）。
   *
   * 持久化的 messages[0] 必须是用户真实输入——run 输入由会话层瞬态构造
   * （[...窗口, 用户消息]），调用方传入的正是那条未改写的用户消息。
   */
  readonly userMessage: Message;

  /**
   * 本 run 的 yield 流重建出的新消息序列。
   * 格式：`[assistant_msg_1, toolResult_user_msg_1?, assistant_msg_2?, ...]`
   * —— 输出侧重建，turn-context 等输入侧注入不在其中，序列天然干净。
   */
  readonly newMessages: readonly Message[];

  /** Agent loop 终止结果，仅取 usage（终止原因是运行时控制信号，不进记录） */
  readonly agentResult: AgentResult;

  /** 触发源，由调用方传入并落盘为 run 级元数据 */
  readonly source?: TurnSource;

  /** 推进侧代理 run 的产品层元数据；不进入 Message role/content */
  readonly advancement?: RunRecordAdvancementMetadata;

  /** 时间戳，默认现时；测试 / 确定性构造时可显式覆盖 */
  readonly timestamp?: string;
}

/** 组装本 run 的持久化输入 —— 完整协议序列 [用户原文, ...newMessages] */
export function buildRunRecord(input: BuildRunRecordInput): RunRecordInput {
  return {
    timestamp: input.timestamp ?? new Date().toISOString(),
    messages: [input.userMessage, ...input.newMessages],
    usage: input.agentResult.usage,
    ...(input.source === undefined ? {} : { source: input.source }),
    ...(input.advancement === undefined
      ? {}
      : { advancement: input.advancement }),
  };
}

// ─── 读侧派生 ───

/** Zero-based assistant ordinal in a run, independent of intervening inputs and tool results. */
export function finalReplyIndex(messages: readonly Message[]): number {
  let last = -1;
  for (const message of messages) if (message.role === "assistant") last++;
  return last;
}

/** 用户原文 —— 完整协议序列的首条（持久化契约保证） */
export function userMessageOf(messages: readonly Message[]): Message {
  const first = messages[0];
  if (!first) {
    throw new Error("userMessageOf: 空消息序列——run record 至少含用户消息");
  }
  return first;
}

/**
 * 最终回复 —— 末条 assistant；tool-loop 场景中间有多条 assistant（还在发
 * tool_use），最后一条才是工具链结束后的总结。无 assistant（abort / error
 * 在首次 LLM 完成前）→ 空 assistant 兜底，保持配对结构完整。
 */
export function finalAssistantMessageOf(messages: readonly Message[]): Message {
  return findLastAssistantMessage(messages) ?? emptyAssistantMessage();
}

/**
 * 从协议序列派生扁平工具调用清单（审计 / 渲染用）。
 *
 * 协议号只在一条响应中有效，后续响应复用同号不得改写先前结果。
 * Orphan（tool_use 无对应 result——中途被打断）→ result=""、isError 缺省，
 * 记录保留作审计（谁发起了这个调用）。
 */
export function deriveToolCalls(
  messages: readonly Message[],
): ToolCallRecord[] {
  const pending = new Map<string, number>();
  const records: ToolCallRecord[] = [];
  for (const msg of messages) {
    if (msg.role === "assistant") pending.clear();
    for (const block of msg.content) {
      if (block.type === "tool_use") {
        pending.set(block.id, records.length);
        records.push(buildToolCallRecord(block));
      } else if (block.type === "tool_result") {
        const index = pending.get(block.toolUseId);
        if (index === undefined) continue;
        records[index] = { ...records[index]!, result: block.content, isError: block.isError };
        pending.delete(block.toolUseId);
      }
    }
  }
  return records;
}

function buildToolCallRecord(
  use: ToolUseBlock,
): ToolCallRecord {
  return {
    id: use.id,
    name: use.name,
    input: use.input,
    result: "",
  };
}
