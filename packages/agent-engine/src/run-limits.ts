import { getTotalTokens, type EngineLimits, type NormalizedTokenUsage, type StructuredEngineError, type UsageLimitCode } from "./contracts.js";

import { MODEL_STREAM_LIMITS, NON_COOPERATIVE_ABORT_GRACE_MS } from "./model-frames.js";
export { NON_COOPERATIVE_ABORT_GRACE_MS };

/** Applies only while an invocation is active. A parked job or approval has its own due time. */
export function activeToolTimeout(timeoutMs?: number) {
  return timeoutMs && timeoutMs > 0 && Number.isSafeInteger(timeoutMs) ? timeoutMs : 60_000;
}

/** Node truncates delays above INT32_MAX to 1 ms. Keep the original absolute
 * deadline across timer segments and changes to the wall clock. */
export function scheduleDeadline(deadlineAtMs: number, fire: () => void, unref = false) {
  let timer: ReturnType<typeof setTimeout>;
  const arm = (remaining: number) => {
    timer = setTimeout(() => {
      const left = deadlineAtMs - Date.now();
      if (left > 0) arm(left);
      else fire();
    }, Math.min(2_147_483_647, Math.max(1, Math.ceil(remaining))));
    if (unref) timer.unref?.();
  };
  arm(deadlineAtMs - Date.now());
  return Object.assign(() => clearTimeout(timer), {
    ref() { unref = false; timer.ref?.(); },
    unref() { unref = true; timer.unref?.(); },
  });
}

/** Bound a pending port response, including its final chance to settle when
 * the caller stops. Without an active caller only the cleanup grace remains. */
export async function waitForPort(work: Promise<unknown>, active?: { signal: AbortSignal; timeoutMs: number }) {
  let clear: (() => void) | undefined, stop!: () => void;
  const timeout = new Promise<false>(resolve => {
    const until = (ms: number) => scheduleDeadline(Date.now() + ms, () => resolve(false));
    stop = () => { clear?.(); clear = until(NON_COOPERATIVE_ABORT_GRACE_MS); };
    if (active && !active.signal.aborted) {
      clear = until(active.timeoutMs);
      active.signal.addEventListener("abort", stop, { once: true });
    } else stop();
  });
  try { return await Promise.race([work.then(() => true), timeout]); }
  finally {
    clear?.();
    active?.signal.removeEventListener("abort", stop);
  }
}

export class ModelStreamLimitError extends Error {
  constructor(message: string, readonly code: "deadline_exceeded" | "model_stream_limit" = "model_stream_limit",
    readonly details?: StructuredEngineError["details"]) {
    super(message);
  }
}

const optionalLimits = ["deadlineMs", "softMaxTotalTokens", "softMaxInputTokensPerAttempt"] as const satisfies readonly (keyof EngineLimits)[];

export const RUN_LIMITS = {
  ...MODEL_STREAM_LIMITS,
  maxSteps: 32,
  maxModelRetriesPerStep: 2,
  maxConcurrentTools: 4,
  maxInputQueueSize: 64,
  maxProgressBufferSize: 256,
  maxProgressEventBytes: 16 * 1024,
  maxProgressBufferBytes: 64 * 1024,
  retryBaseDelayMs: 100,
  retryMaxDelayMs: 5_000,
  steerHandoffGraceMs: 250,
  budgetRevocationGraceMs: 15,
  maxSubRunDepth: 2,
  maxActiveSubRuns: 4,
} as const satisfies Required<Omit<EngineLimits, typeof optionalLimits[number]>>;

export function isRunLimit(name: string): boolean {
  return Object.hasOwn(RUN_LIMITS, name) || optionalLimits.some(key => name === key);
}

/** The ledger's reported amounts are independent of any outstanding holds.
 * The current attempt is already included in the run total. */
export function usageLimit(
  limits: EngineLimits, total: NormalizedTokenUsage, attempt?: NormalizedTokenUsage,
): UsageLimitCode | undefined {
  if (limits.softMaxTotalTokens !== undefined &&
      getTotalTokens(total) > limits.softMaxTotalTokens) return "budget_exceeded";
  if (limits.softMaxInputTokensPerAttempt !== undefined && attempt &&
      attempt.totalInputTokens > limits.softMaxInputTokensPerAttempt) return "context_overflow";
}

export const DEFAULT_MAX_SUBRUN_DEPTH = RUN_LIMITS.maxSubRunDepth;
export const DEFAULT_MAX_ACTIVE_SUBRUNS = RUN_LIMITS.maxActiveSubRuns;

type Limits = { -readonly [K in keyof EngineLimits]: EngineLimits[K] };

/** The same invariant protects the public limiter and every persistent admission. */
export function assertToolCapacity(value: number | undefined): void {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) {
    throw new RangeError(`maxConcurrentTools must be a positive safe integer, got ${value}`);
  }
}

export function assertCeiling(name: string, value: number | undefined): void {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 0))
    throw new RangeError(`Invalid ${name} ceiling`);
}

export function effectiveLimits(defaults?: EngineLimits, supplied?: EngineLimits): EngineLimits {
  const limits: Limits = { ...RUN_LIMITS };
  for (const source of [defaults, supplied]) {
    if (!source) continue;
    for (const key of Object.keys(source) as (keyof EngineLimits)[]) {
      const value = source[key];
      assertCeiling(key, value);
      if (value !== undefined) limits[key] = value;
    }
  }
  assertToolCapacity(limits.maxConcurrentTools);
  for (const key of ["modelIdleTimeoutMs", "maxModelStreamBytes", "maxModelStreamFrames"] as const) {
    const limit = limits[key]!;
    if (!Number.isSafeInteger(limit) || limit < (key === "modelIdleTimeoutMs" ? 0 : 1) || limit > 2_147_483_647)
      throw new RangeError(`Invalid model stream limit: ${key}`);
  }
  const bytes = Math.max(256, Math.floor(limits.maxProgressEventBytes!));
  const size = Math.max(1, Math.floor(limits.maxProgressBufferSize!));
  const buffer = supplied?.maxProgressBufferBytes ?? defaults?.maxProgressBufferBytes ??
    Math.min(RUN_LIMITS.maxProgressBufferBytes, bytes * size);
  return Object.freeze({ ...limits, maxProgressEventBytes: bytes, maxProgressBufferSize: size,
    maxProgressBufferBytes: Math.max(bytes, Math.floor(buffer)) });
}

/** A child or claimant can lower a ceiling, never raise it by omitting other limits. */
export function narrowLimits(accepted: EngineLimits | undefined, requested?: EngineLimits): EngineLimits {
  const limits: Limits = { ...effectiveLimits(accepted) };
  if (requested) {
    assertToolCapacity(requested.maxConcurrentTools);
    for (const key of Object.keys(requested) as (keyof EngineLimits)[]) {
      const value = requested[key];
      if (value === undefined) continue;
      assertCeiling(key, value);
      if (key === "modelIdleTimeoutMs") {
        if (value > 0) limits[key] = Math.min(value, limits[key] || value);
        continue;
      }
      limits[key] = Math.min(value, limits[key] ?? value);
    }
  }
  return effectiveLimits(limits);
}
