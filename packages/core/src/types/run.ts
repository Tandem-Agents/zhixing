import type { PostTurnControlOutcome } from "./agent-events.js";
import type { AgentError } from "./errors.js";
import type { TokenUsage } from "./llm.js";
import type { Message } from "./messages.js";
import type { ToolResult } from "./tools.js";
import type { AbortReason } from "../interrupt/types.js";
import type { RunRecordInput } from "../transcript/shard/types.js";
import type { WindowCompact } from "../context/window/types.js";

/** 在完整 Turn 边界接收正式输入；关闭与接纳由输入所有者原子协调。 */
export interface RunInputPort {
  /** boundary 是已完成 Turn 数；重读返回同批输入。closing 空读须同时关闭接纳。 */
  receive(input: {
    readonly boundary: number;
    readonly closing: boolean;
    /** When supplied, release only these observed message IDs. The returned messages remain pending. */
    readonly seen?: readonly string[];
  }): Promise<readonly Message[]>;
  close(): Promise<void>;
}

export type AgentResult =
  | { readonly reason: "completed"; readonly message: Message; readonly usage: TokenUsage }
  | {
      readonly reason: "max_turns";
      readonly maxTurns: number;
      readonly usage: TokenUsage;
    }
  | {
      readonly reason: "aborted";
      readonly usage: TokenUsage;
      readonly abortReason?: AbortReason;
      readonly exitDelayMs?: number;
    }
  | { readonly reason: "error"; readonly error: AgentError; readonly usage: TokenUsage };

export type AgentYield =
  | { readonly type: "progress_gap" }
  /** Run-local assistant ordinal and UTF-16 offset, both zero-based. */
  | { readonly type: "text_delta"; readonly text: string; readonly reply?: number; readonly offset?: number }
  | { readonly type: "thinking_block_start" }
  | { readonly type: "thinking_delta"; readonly thinking: string }
  | { readonly type: "thinking_block_end" }
  | { readonly type: "assistant_message"; readonly message: Message; readonly reply?: number }
  | {
      readonly type: "tool_start";
      readonly id: string;
      readonly name: string;
      readonly input: Record<string, unknown>;
    }
  | {
      readonly type: "tool_end";
      readonly id: string;
      readonly name: string;
      readonly result: ToolResult;
      readonly duration: number;
    }
  | { readonly type: "turn_complete"; readonly turnCount: number; readonly usage: TokenUsage };

export interface RunResult {
  readonly engineTerminal?: {
    readonly runId: string;
    readonly terminalSeq: number;
    readonly uncertain: boolean;
    readonly code?: string;
    readonly toolCalls: number;
    readonly unconsumedInputIds?: readonly string[];
  };
  readonly agentResult: AgentResult;
  readonly runRecord: RunRecordInput;
  readonly windowCompact?: WindowCompact;
  readonly newMessages: Message[];
  readonly durationMs: number;
  readonly pendingPostTurnControl?: PostTurnControlOutcome;
  readonly publishConflicts?: number;
}

export const COMMITMENT_SIGNAL = "[Commitment already sent to user. Do not restate.]";
