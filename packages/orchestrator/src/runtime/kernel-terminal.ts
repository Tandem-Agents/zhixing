import { isRecord, hasExactKeys, isFiniteNumber, isTokenUsage, isMessage, cloneAndFreeze } from "./kernel-values.js";
import {
  AgentError,
  type AgentErrorType,
  type Message,
  type PostTurnControlOutcome,
  type TokenUsage,
} from "@zhixing-ai/core/types";
import { type AgentResult } from "@zhixing-ai/core/types";
import { type AbortReason } from "@zhixing-ai/core/interrupt";
import { type RunRecordInput } from "@zhixing-ai/core/transcript";
import { type WindowCompact } from "@zhixing-ai/core/context";

/** The finite terminal state of one Intelligence Kernel run. */
export type KernelTerminal =
  | {
      readonly reason: "completed";
      readonly message: Readonly<Message>;
      readonly usage: Readonly<TokenUsage>;
    }
  | {
      readonly reason: "max_turns";
      readonly maxTurns: number;
      readonly usage: Readonly<TokenUsage>;
    }
  | {
      readonly reason: "aborted";
      readonly usage: Readonly<TokenUsage>;
      readonly abortReason?: Readonly<AbortReason>;
      readonly exitDelayMs?: number;
    }
  | {
      readonly reason: "error";
      readonly error: Readonly<{
        readonly name: "AgentError";
        readonly message: string;
        readonly type: AgentErrorType;
        readonly recoverable: boolean;
      }>;
      readonly usage: Readonly<TokenUsage>;
    };

/**
 * Non-terminal products produced while a Kernel run is evaluated.
 *
 * These values are candidates, evidence, window/control proposals and
 * diagnostics. They are deliberately separate from {@link KernelTerminal} and
 * become product facts only after a product-side application boundary accepts
 * them.
 */
export interface KernelRunArtifacts {
  readonly engineTerminal?: import("@zhixing-ai/core/types").RunResult["engineTerminal"];
  readonly runRecord: Readonly<RunRecordInput>;
  readonly windowCompact?: Readonly<WindowCompact>;
  readonly newMessages: readonly Message[];
  readonly durationMs: number;
  readonly pendingPostTurnControl?: Readonly<PostTurnControlOutcome>;
}

/** The complete, immutable result returned by the Kernel run boundary. */
export interface KernelRunCompletion {
  readonly terminal: KernelTerminal;
  readonly artifacts: KernelRunArtifacts;
}

const AGENT_ERROR_TYPES: readonly AgentErrorType[] = [
  "rate_limit",
  "timeout",
  "network",
  "context_overflow",
  "auth",
  "invalid_request",
  "provider_error",
  "tool_error",
  "aborted",
  "unknown",
];

function isAbortReason(value: unknown): value is AbortReason {
  if (!isRecord(value) || typeof value.kind !== "string") return false;
  switch (value.kind) {
    case "user-cancel":
      return (
        hasExactKeys(value, ["kind", "source", "pressedAt"]) &&
        ["esc", "ctrl-c", "sigint", "rpc"].includes(String(value.source)) &&
        isFiniteNumber(value.pressedAt)
      );
    case "idle-timeout":
      return (
        hasExactKeys(value, [
          "kind",
          "timeoutMs",
          "chunksReceived",
          "elapsedSinceLastChunkMs",
        ]) &&
        isFiniteNumber(value.timeoutMs) &&
        isFiniteNumber(value.chunksReceived) &&
        isFiniteNumber(value.elapsedSinceLastChunkMs)
      );
    case "parent-abort":
      return (
        hasExactKeys(value, ["kind", "parentReason"]) &&
        (value.parentReason === null || isAbortReason(value.parentReason))
      );
    case "external":
      return (
        hasExactKeys(value, ["kind"], ["origin"]) &&
        (value.origin === undefined || typeof value.origin === "string")
      );
    default:
      return false;
  }
}

function assertTerminal(value: unknown, kind: "AgentResult"): asserts value is AgentResult;
function assertTerminal(value: unknown, kind: "Kernel"): asserts value is KernelTerminal;
function assertTerminal(value: unknown, kind: "Kernel" | "AgentResult") {
  if (!isRecord(value) || typeof value.reason !== "string") {
    throw new TypeError(kind === "AgentResult"
      ? "Kernel terminal source is not an AgentResult object" : "Kernel completion terminal is not an object");
  }
  let valid = false;
  switch (value.reason) {
    case "completed":
      valid =
        hasExactKeys(value, ["reason", "message", "usage"]) &&
        isMessage(value.message) &&
        isTokenUsage(value.usage);
      break;
    case "max_turns":
      valid =
        hasExactKeys(value, ["reason", "maxTurns", "usage"]) &&
        Number.isSafeInteger(value.maxTurns) &&
        Number(value.maxTurns) >= 0 &&
        isTokenUsage(value.usage);
      break;
    case "aborted":
      valid =
        hasExactKeys(value, ["reason", "usage"], ["abortReason", "exitDelayMs"]) &&
        isTokenUsage(value.usage) &&
        (value.abortReason === undefined || isAbortReason(value.abortReason)) &&
        (value.exitDelayMs === undefined || isFiniteNumber(value.exitDelayMs));
      break;
    case "error": {
      const error = value.error;
      valid =
        hasExactKeys(value, ["reason", "error", "usage"]) &&
        (kind === "AgentResult" ? error instanceof AgentError
          : isRecord(error) && hasExactKeys(error, ["name", "message", "type", "recoverable"])) &&
        isRecord(error) &&
        error.name === "AgentError" &&
        typeof error.message === "string" &&
        AGENT_ERROR_TYPES.some((type) => type === error.type) &&
        typeof error.recoverable === "boolean" &&
        isTokenUsage(value.usage);
      break;
    }
    default:
      throw new TypeError(`Unknown ${kind} terminal: ${value.reason}`);
  }
  if (!valid) {
    throw new TypeError(`Incomplete ${kind} terminal: ${value.reason}`);
  }
}

function unreachableAgentResult(value: never): never {
  throw new TypeError(`Unhandled AgentResult terminal: ${String(value)}`);
}

/** Explicit Agent Loop completion → Kernel terminal projection. */
export function projectAgentResultToKernelTerminal(
  value: unknown,
): KernelTerminal {
  assertTerminal(value, "AgentResult");
  switch (value.reason) {
    case "completed":
      return Object.freeze({
        reason: "completed",
        message: cloneAndFreeze(value.message),
        usage: cloneAndFreeze(value.usage),
      });
    case "max_turns":
      return Object.freeze({
        reason: "max_turns",
        maxTurns: value.maxTurns,
        usage: cloneAndFreeze(value.usage),
      });
    case "aborted":
      return Object.freeze({
        reason: "aborted",
        usage: cloneAndFreeze(value.usage),
        ...(value.abortReason
          ? { abortReason: cloneAndFreeze(value.abortReason) }
          : {}),
        ...(value.exitDelayMs === undefined
          ? {}
          : { exitDelayMs: value.exitDelayMs }),
      });
    case "error":
      return Object.freeze({
        reason: "error",
        error: Object.freeze({
          name: "AgentError",
          message: value.error.message,
          type: value.error.type,
          recoverable: value.error.recoverable,
        }),
        usage: cloneAndFreeze(value.usage),
      });
    default:
      return unreachableAgentResult(value);
  }
}

/** Runtime guard used by every product-side terminal projection. */
export function assertKernelTerminal(
  value: unknown,
): asserts value is KernelTerminal {
  assertTerminal(value, "Kernel");
}

/**
 * Transfers Kernel-owned products into one shallow, immutable completion shell.
 *
 * The Agent Loop creates the artifact graph and stops writing it before this
 * call. The shell snapshots the five references without traversing or cloning
 * potentially large messages, tool results, thinking blocks or images. Product
 * adapters become the next owner and copy only when their existing contract
 * specifically requires a distinct mutable container.
 */
export function createKernelRunCompletion(
  terminal: KernelTerminal,
  artifacts: KernelRunArtifacts,
): KernelRunCompletion {
  assertKernelTerminal(terminal);
  return Object.freeze({
    terminal,
    artifacts: Object.freeze({ ...artifacts }),
  });
}
