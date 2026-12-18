import type { ProtocolVersion } from "../contracts/index.js";

export const MAX_PROTOCOL_IDENTIFIER_LENGTH = 480;
const CROCKFORD_ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u;
const MAX_PROTOCOL_VERSION = (1n << 64n) - 1n;

export function isProtocolIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_PROTOCOL_IDENTIFIER_LENGTH
  );
}

export function assertProtocolIdentifier(
  value: unknown,
  label: string,
): asserts value is string {
  if (!isProtocolIdentifier(value)) {
    throw new TypeError(`${label} must be a non-empty bounded string`);
  }
}

export function validateProtocolVersion(value: unknown): ProtocolVersion {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,19}$/u.test(value)) {
    throw new TypeError(
      "Protocol version must be a canonical positive decimal string",
    );
  }
  if (BigInt(value) > MAX_PROTOCOL_VERSION) {
    throw new TypeError("Protocol version exceeds uint64 range");
  }
  return value;
}

export function isPrefixedUlid(value: unknown, prefix: string): value is string {
  return (
    typeof value === "string" &&
    typeof prefix === "string" &&
    prefix.length > 0 &&
    value.startsWith(prefix) &&
    CROCKFORD_ULID_PATTERN.test(value.slice(prefix.length))
  );
}

export function assertPrefixedUlid(
  value: unknown,
  prefix: string,
  label: string,
): asserts value is string {
  if (!isPrefixedUlid(value, prefix)) {
    throw new TypeError(`${label} must be ${prefix}<Ulid>`);
  }
}

const usageKeys = new Set(["inputTokens", "outputTokens", "totalInputTokens", "unattributedTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens"]);

/** Reasoning is a subset of output. Unreported counters must remain absent. */
export function isTokenUsageShape(value: unknown): value is import("../types/llm.js").TokenUsage {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      ![null, Object.prototype].includes(Object.getPrototypeOf(value))) return false;
  if (!Object.hasOwn(value, "inputTokens") || !Object.hasOwn(value, "outputTokens") ||
      Object.entries(value).some(([key, n]) => !usageKeys.has(key) || !Number.isSafeInteger(n) || n < 0)) return false;
  const { totalInputTokens, inputTokens, outputTokens, reasoningTokens, cacheReadTokens, cacheWriteTokens } =
    value as import("../types/llm.js").TokenUsage;
  const total = totalInputTokens ?? inputTokens;
  return total >= inputTokens && total >= (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0) &&
    (reasoningTokens ?? 0) <= outputTokens;
}

export function validateTokenUsage(value: unknown): void {
  if (!isTokenUsageShape(value)) throw new TypeError("Invalid token usage fields or totals");
}
