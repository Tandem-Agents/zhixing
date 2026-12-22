import { isRecord, hasExactKeys, isFiniteNumber, isTokenUsage, isMessage, cloneAndFreeze } from "./kernel-values.js";
import {
  type AgentYield,
  type Message,
  type TokenUsage,
  type ToolResult,
} from "@zhixing-ai/core/types";

/**
 * The finite event stream emitted by one Intelligence Kernel run.
 *
 * This contract is intentionally independent from the core Agent Loop's
 * `AgentYield`. The Kernel owns the public boundary and projects every loop
 * event into a fresh, frozen value before notifying a product binding.
 */
export type KernelRunEvent =
  | { readonly type: "progress_gap" }
  | {
      readonly type: "text_delta";
      readonly text: string;
      readonly reply?: number;
      readonly offset?: number;
    }
  | { readonly type: "thinking_block_start" }
  | { readonly type: "thinking_delta"; readonly thinking: string }
  | { readonly type: "thinking_block_end" }
  | {
      readonly type: "assistant_message";
      readonly message: Readonly<Message>;
      readonly reply?: number;
    }
  | {
      readonly type: "tool_start";
      readonly id: string;
      readonly name: string;
      readonly input: Readonly<Record<string, unknown>>;
    }
  | {
      readonly type: "tool_end";
      readonly id: string;
      readonly name: string;
      readonly result: Readonly<ToolResult>;
      readonly duration: number;
    }
  | {
      readonly type: "turn_complete";
      readonly turnCount: number;
      readonly usage: Readonly<TokenUsage>;
    };

function isToolResult(value: unknown): value is ToolResult {
  return (
    isRecord(value) &&
    hasExactKeys(
      value,
      ["content"],
      ["isError", "presentation", "committedToUser"],
    ) &&
    typeof value.content === "string" &&
    (value.isError === undefined || typeof value.isError === "boolean") &&
    (value.presentation === undefined || isRecord(value.presentation)) &&
    (value.committedToUser === undefined ||
      typeof value.committedToUser === "boolean")
  );
}

function position(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function assertAgentYield(value: unknown): asserts value is AgentYield {
  if (!isRecord(value) || typeof value.type !== "string") {
    throw new TypeError("Kernel run event source is not an AgentYield object");
  }
  let valid = false;
  switch (value.type) {
    case "text_delta":
      valid = typeof value.text === "string" && (value.reply === undefined
        ? hasExactKeys(value, ["type", "text"])
        : hasExactKeys(value, ["type", "text", "reply", "offset"]) && position(value.reply) && position(value.offset));
      break;
    case "progress_gap":
    case "thinking_block_start":
    case "thinking_block_end":
      valid = hasExactKeys(value, ["type"]);
      break;
    case "thinking_delta":
      valid =
        hasExactKeys(value, ["type", "thinking"]) &&
        typeof value.thinking === "string";
      break;
    case "assistant_message":
      valid = isMessage(value.message) && (value.reply === undefined
        ? hasExactKeys(value, ["type", "message"])
        : hasExactKeys(value, ["type", "message", "reply"]) && position(value.reply));
      break;
    case "tool_start":
      valid =
        hasExactKeys(value, ["type", "id", "name", "input"]) &&
        typeof value.id === "string" &&
        typeof value.name === "string" &&
        isRecord(value.input);
      break;
    case "tool_end":
      valid =
        hasExactKeys(value, ["type", "id", "name", "result", "duration"]) &&
        typeof value.id === "string" &&
        typeof value.name === "string" &&
        isToolResult(value.result) &&
        isFiniteNumber(value.duration);
      break;
    case "turn_complete":
      valid =
        hasExactKeys(value, ["type", "turnCount", "usage"]) &&
        typeof value.turnCount === "number" &&
        Number.isSafeInteger(value.turnCount) &&
        value.turnCount >= 0 &&
        isTokenUsage(value.usage);
      break;
    default:
      throw new TypeError(`Unknown AgentYield variant: ${value.type}`);
  }
  if (!valid) {
    throw new TypeError(`Incomplete AgentYield variant: ${value.type}`);
  }
}

export function projectAgentYieldToKernelRunEvent(value: unknown): KernelRunEvent {
  assertAgentYield(value);
  return cloneAndFreeze(value);
}

export function assertKernelRunEvent(
  value: unknown,
): asserts value is KernelRunEvent {
  assertAgentYield(value);
}

/** The normal producer transfers an immutable event. Isolate mutable emissions from a replacement runtime. */
export function toRunEvent(event: KernelRunEvent): AgentYield {
  assertKernelRunEvent(event);
  return Object.isFrozen(event) ? event : structuredClone(event);
}
