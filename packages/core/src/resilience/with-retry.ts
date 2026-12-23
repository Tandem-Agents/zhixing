import type { IEventBus } from "../events/types.js";
import type { AgentEventMap } from "../types/agent-events.js";
import type { ChatRequest, StreamEvent } from "../types/llm.js";
import { resolveDelay, sleep } from "./backoff.js";
import { CircuitBreaker } from "./circuit-breaker.js";
import { budgetStopAfterFailure, isResourceBudgetExceeded } from "./budget-stop.js";
import {
  classifyProviderError,
  errorCauseSummary,
  isResponseStreamInterrupted,
  sanitizeProviderErrorMessage,
} from "./classify.js";
import type { RetryConfig } from "./types.js";
import { DEFAULT_RETRY_CONFIG } from "./types.js";

/** 单次流式模型调用。 */
export type CallLLMFn = (
  request: ChatRequest,
) => AsyncGenerator<StreamEvent, void, undefined>;

export interface WithRetryOptions {
  config?: Partial<RetryConfig>;
  eventBus?: IEventBus<AgentEventMap>;
  /** 外部传入的熔断器实例（跨调用共享状态）。不传则内部创建 */
  circuitBreaker?: CircuitBreaker;
}

/**
 * 为独立的流式模型调用提供重试和熔断。内容已发出或响应流中断后，直接转交错误。
 * AgentEngine 自行管理尝试和用量，接入引擎的模型端口应直接调用原始提供方。
 *
 * ```ts
 * const chat = withRetry(provider.chat.bind(provider), { config: { maxRetries: 3 } });
 * for await (const event of chat(request)) {
 *   handleEvent(event);
 * }
 * ```
 */
export function withRetry(
  callLLM: CallLLMFn,
  options: WithRetryOptions = {},
): CallLLMFn {
  const config: RetryConfig = { ...DEFAULT_RETRY_CONFIG, ...options.config };
  const breaker =
    options.circuitBreaker ??
    new CircuitBreaker({ maxFailures: config.maxRetries + 1 });

  return (request: ChatRequest) =>
    retryableStream(callLLM, request, config, breaker, options.eventBus);
}

// ─── 内部实现 ───

/** 标记已流出内容或私有协议状态的事件类型（任一到达后严禁自动重放已发请求） */
const CONTENT_EVENT_TYPES = new Set([
  "text_delta",
  "thinking_block_start",
  "thinking_delta",
  "thinking_block_end",
  "tool_call_start",
  "tool_call_delta",
  "tool_call_end",
]);

async function* retryableStream(
  callLLM: CallLLMFn,
  request: ChatRequest,
  config: RetryConfig,
  breaker: CircuitBreaker,
  eventBus?: IEventBus<AgentEventMap>,
): AsyncGenerator<StreamEvent, void, undefined> {
  let lastError: unknown;

  for (let attempt = 0; attempt <= config.maxRetries; attempt++) {
    // ── abort fast-path (循环顶) ──
    // abort 是协议层"用户/系统主动终止"信号, 永不重试。signal aborted → silent return,
    // 调用方从请求的 abortSignal 判断取消。
    if (request.abortSignal?.aborted) return;

    // ── 熔断器检查 ──
    if (!breaker.isAllowed) {
      await emitRetryExhausted(eventBus, lastError, attempt);
      yield {
        type: "error",
        error: new Error(
          `Circuit breaker open after ${breaker.failureCount} consecutive failures`,
        ),
      };
      return;
    }

    // ── 退避等待（首次不等） ──
    if (attempt > 0) {
      const delayMs = resolveDelay(attempt - 1, lastError, config.backoff);
      const willRetry = true;

      await emitRetryAttempt(eventBus, lastError, attempt, config.maxRetries, delayMs, willRetry);

      try {
        await sleep(delayMs, config.abortSignal);
      } catch {
        // AbortSignal 触发
        yield {
          type: "error",
          error: new DOMException("Retry aborted", "AbortError"),
        };
        return;
      }
    }

    // ── 尝试调用 ──
    let hasStreamedContent = false;
    let streamError: unknown = null;

    try {
      const stream = callLLM(request);

      for await (const event of stream) {
        if (event.type === "error") {
          streamError = event.error;
          break;
        }

        if (CONTENT_EVENT_TYPES.has(event.type)) {
          hasStreamedContent = true;
        }

        yield event;
      }

      if (!streamError) {
        // 流正常完成
        breaker.recordSuccess();

        if (attempt > 0) {
          await emitRetrySuccess(eventBus, lastError, attempt);
        }
        return;
      }
    } catch (err) {
      streamError = err;
    }

    // ── abort fast-path (catch 后) ──
    // SDK 在 abort 时抛的可能是非标准 AbortError (如 "fetch failed" / "Request aborted"),
    // 不依赖错误分类, 直接看 signal 状态。aborted → silent return 让 abort 路径快速退出,
    // 避免误触发 retry 让用户看到"未知错误, 第 1/3 次重试..."的误导性 UX。
    // 此处 check 是协议层不变量: abort 是主动终止意图, 任何 error 在 abort context 下都不重试。
    if (request.abortSignal?.aborted) return;

    // ── 错误处理 ──
    const previousError = lastError;
    lastError = streamError;
    const errorType = classifyProviderError(streamError);
    const isRetryable = config.retryableTypes.includes(errorType);
    const isLastAttempt = attempt >= config.maxRetries;

    // 四种情况不重试：已有内容流出、响应流已开始后中途截断（严禁自动重放已发请求）、不可重试类型、最后一次尝试
    if (
      hasStreamedContent ||
      isResponseStreamInterrupted(streamError) ||
      !isRetryable ||
      isLastAttempt
    ) {
      breaker.recordFailure();

      if (isLastAttempt && isRetryable && !hasStreamedContent) {
        await emitRetryExhausted(eventBus, lastError, attempt + 1);
      }

      yield {
        type: "error",
        error:
          // 重试尝试被资源额度挡下：额度只是停止重试的原因，真实首因是上一次失败
          attempt > 0 && isResourceBudgetExceeded(streamError)
            ? budgetStopAfterFailure(previousError, streamError as Error)
            : streamError instanceof Error
              ? streamError
              : new Error(String(streamError)),
      };
      return;
    }

    // 记录失败但继续重试
    breaker.recordFailure();
  }
}

// ─── 事件发射辅助 ───

async function emitRetryAttempt(
  eventBus: IEventBus<AgentEventMap> | undefined,
  error: unknown,
  attempt: number,
  maxRetries: number,
  delayMs: number,
  willRetry: boolean,
): Promise<void> {
  const cause = errorCauseSummary(error);
  await eventBus?.emit("retry:attempt", {
    errorType: classifyProviderError(error),
    attempt,
    maxRetries,
    delayMs,
    willRetry,
    ...(cause ? { cause } : {}),
  });
}

async function emitRetrySuccess(
  eventBus: IEventBus<AgentEventMap> | undefined,
  _originalError: unknown,
  attemptsTaken: number,
): Promise<void> {
  await eventBus?.emit("retry:success", {
    errorType: classifyProviderError(_originalError),
    attemptsTaken,
    totalDelayMs: 0, // 简化：精确值需要累计，后续按需增强
  });
}

async function emitRetryExhausted(
  eventBus: IEventBus<AgentEventMap> | undefined,
  error: unknown,
  totalAttempts: number,
): Promise<void> {
  const cause = errorCauseSummary(error);
  await eventBus?.emit("retry:exhausted", {
    errorType: classifyProviderError(error),
    totalAttempts,
    lastError: sanitizeProviderErrorMessage(
      error instanceof Error ? error.message : String(error),
    ),
    ...(cause ? { cause } : {}),
  });
}
