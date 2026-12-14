import {
  isTextFileMaterial, isTextProtocolState, isThinkingProtocolState, isToolResultDisposition, isToolOutputRef,
  type ContentBlock, type Message, type TokenUsage,
} from "@zhixing-ai/core/types";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function hasExactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const keys = Object.keys(value);
  return (
    required.every((key) => Object.hasOwn(value, key)) &&
    keys.every((key) => required.includes(key) || optional.includes(key))
  );
}

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function isTokenUsage(value: unknown): value is TokenUsage {
  if (
    !isRecord(value) ||
    !hasExactKeys(
      value,
      ["inputTokens", "outputTokens"],
      ["totalInputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens"],
    ) ||
    !isFiniteNumber(value.inputTokens) ||
    !isFiniteNumber(value.outputTokens)
  ) {
    return false;
  }
  return [
    value.totalInputTokens,
    value.reasoningTokens,
    value.cacheReadTokens,
    value.cacheWriteTokens,
  ].every((entry) => entry === undefined || isFiniteNumber(entry));
}

function isContentBlock(value: unknown): value is ContentBlock {
  if (!isRecord(value) || typeof value.type !== "string") return false;
  switch (value.type) {
    case "text":
      return (
        hasExactKeys(value, ["type", "text"], ["material", "protocolState"]) &&
        typeof value.text === "string" &&
        (value.material === undefined || isTextFileMaterial(value.material)) &&
        (value.protocolState === undefined || isTextProtocolState(value.protocolState))
      );
    case "image":
      if (!hasExactKeys(value, ["type", "source"]) || !isRecord(value.source)) {
        return false;
      }
      if (value.source.type === "base64") {
        return (
          hasExactKeys(value.source, ["type", "mediaType", "data"]) &&
          typeof value.source.mediaType === "string" &&
          typeof value.source.data === "string"
        );
      }
      return (
        value.source.type === "url" &&
        hasExactKeys(value.source, ["type", "url"]) &&
        typeof value.source.url === "string"
      );
    case "tool_use":
      return (
        hasExactKeys(value, ["type", "id", "name", "input"]) &&
        typeof value.id === "string" &&
        typeof value.name === "string" &&
        isRecord(value.input)
      );
    case "tool_result":
      return (
        hasExactKeys(value, ["type", "toolUseId", "content"], ["isError", "disposition", "spillRef"]) &&
        typeof value.toolUseId === "string" &&
        typeof value.content === "string" &&
        (value.isError === undefined || typeof value.isError === "boolean") &&
        (value.spillRef === undefined || isToolOutputRef(value.spillRef)) &&
        (value.disposition === undefined || isToolResultDisposition(value.disposition))
      );
    case "thinking":
      return (
        hasExactKeys(value, ["type", "thinking"], ["signature", "protocolState"]) &&
        typeof value.thinking === "string" &&
        (value.signature === undefined || typeof value.signature === "string") &&
        (value.protocolState === undefined ||
          isThinkingProtocolState(value.protocolState))
      );
    default:
      return false;
  }
}

export function isMessage(value: unknown): value is Message {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["role", "content"]) &&
    (value.role === "user" || value.role === "assistant") &&
    Array.isArray(value.content) &&
    value.content.every(isContentBlock)
  );
}

function deepFreeze(value: unknown): void {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return;
  for (const child of Object.values(value)) deepFreeze(child);
  Object.freeze(value);
}

export function cloneAndFreeze<T>(value: T): T {
  const clone = structuredClone(value);
  deepFreeze(clone);
  return clone;
}

