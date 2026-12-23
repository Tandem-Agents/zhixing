/**
 * 四协议适配器共享的来源身份、协议状态构造、绑定秘密收集与错误规范化/脱敏辅助函数（单一规则源）。
 */

import { AttemptUsage, type NormalizedTokenUsage } from "@zhixing-ai/agent-engine/contracts";
import {
  normalizeUsage,
  isThinkingProtocolState,
  MAX_PROTOCOL_STATE_OPAQUE_BYTES,
  type ModelAdapterId,
  type StreamEvent,
  type TextProtocolState,
  type ThinkingProtocolState,
  type ThinkingSourceTarget,
  type TokenUsage,
} from "@zhixing-ai/core";
import {
  classifyProviderErrorDetail,
  isResponseStreamInterrupted,
  markRequestUndelivered,
  markResponseStreamInterrupted,
  sanitizeProviderErrorMessage,
} from "@zhixing-ai/core/resilience";
import { computeSourceOriginKey, modelAuthDomain } from "../resolve.js";
import type { ResolvedProvider } from "../types.js";
import {
  boundedModelFetch,
  createConnectionDeliveryFetch,
  provenUndelivered,
  type DeliveryRecord,
} from "./delivery-transport.js";

export interface AdapterProvenance {
  readonly protocol: ModelAdapterId;
  readonly sourceConnectionId: string;
  readonly sourceOriginKey: string;
  readonly sourceAuthDomain?: string;
}

/** Capture the same connection for the lazy SDK, transport and history replay.
 * A caller-supplied origin label is never evidence of the actual base URL. */
export function bindAdapter(input: ResolvedProvider, protocol: ModelAdapterId) {
  const provider = { ...input, quirks: { ...input.quirks } };
  const { network, networkProxy, baseUrl } = provider;
  const sourceAuthDomain = modelAuthDomain(provider);
  const provenance: AdapterProvenance = {
    ...(sourceAuthDomain && { sourceAuthDomain }),
    protocol,
    sourceConnectionId: provider.connectionId ?? provider.id,
    sourceOriginKey: computeSourceOriginKey(baseUrl, protocol),
  };
  const connectionTransport = network !== undefined || networkProxy !== undefined
    ? createConnectionDeliveryFetch({
        proxyPolicy: network?.proxy ?? "inherit",
        networkProxy,
        allowPrivateOrigin: network?.allowPrivateOrigin,
        confirmedOrigin: baseUrl,
      })
    : undefined;
  const secret = provider.apiKey?.trim();
  return { provider, provenance, connectionTransport, boundFetch: boundedModelFetch(connectionTransport, protocol),
    boundSecrets: secret ? [secret] : [] };
}

export function buildThinkingProtocolState(
  provenance: AdapterProvenance,
  sourceModel: string,
  extra?: {
    readonly signature?: string;
    readonly encryptedContent?: string;
    readonly opaqueStep?: string;
  },
): ThinkingProtocolState {
  return {
    ...provenance,
    sourceModel,
    payloadVersion: 1,
    ...(extra?.signature ? { signature: extra.signature } : {}),
    ...(extra?.encryptedContent ? { encryptedContent: extra.encryptedContent } : {}),
    ...(extra?.opaqueStep ? { opaqueStep: extra.opaqueStep } : {}),
  };
}

const MAX_SIGNATURE_BYTES = 65_536;

/**
 * 单一入站协议私有思考状态有界校验边界（设计 §2.3）：
 * 拒绝任何超出字节/字符上限或破坏封闭结构的载荷，绝不静默丢弃原生结构以伪造保真。
 */
export function validateInboundThinkingProtocolState(
  state: ThinkingProtocolState,
): string | null {
  if (
    state.signature !== undefined &&
    Buffer.byteLength(state.signature, "utf8") > MAX_SIGNATURE_BYTES
  ) {
    return `protocol_state_limit_exceeded: 协议私有思考签名超过有界上限（${MAX_SIGNATURE_BYTES} 字节），已中止本轮并保留可见部分输出`;
  }
  if (
    state.encryptedContent !== undefined &&
    Buffer.byteLength(state.encryptedContent, "utf8") > MAX_PROTOCOL_STATE_OPAQUE_BYTES
  ) {
    return `protocol_state_limit_exceeded: 协议私有思考加密态超过有界上限（${MAX_PROTOCOL_STATE_OPAQUE_BYTES} 字节），已中止本轮并保留可见部分输出`;
  }
  if (
    state.opaqueStep !== undefined &&
    Buffer.byteLength(state.opaqueStep, "utf8") > MAX_PROTOCOL_STATE_OPAQUE_BYTES
  ) {
    return `protocol_state_limit_exceeded: 协议私有思考状态超过有界上限（${MAX_PROTOCOL_STATE_OPAQUE_BYTES} 字节），已中止本轮并保留可见部分输出`;
  }
  if (!isThinkingProtocolState(state)) {
    return "protocol_state_limit_exceeded: 协议私有思考状态不符合封闭有界契约，已中止本轮并保留可见部分输出";
  }
  return null;
}

export function isSameTextProtocolSource(
  state: TextProtocolState | undefined,
  target: ThinkingSourceTarget,
): boolean {
  if (!state) return false;
  return (
    state.protocol === target.protocol &&
    state.sourceConnectionId === target.sourceConnectionId &&
    state.sourceAuthDomain === target.sourceAuthDomain && state.sourceOriginKey === target.sourceOriginKey
  );
}

const SAFE_MACHINE_CODE_RE = /^[A-Za-z][A-Za-z0-9._-]{1,64}$/u;

function isSafeMachineCode(value: unknown, boundSecrets: readonly string[]): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!SAFE_MACHINE_CODE_RE.test(trimmed)) return false;
  // 绝不把绑定秘密原值（哪怕形似标识符）当作安全错误码透出
  for (const secret of boundSecrets) {
    if (secret && (trimmed === secret || trimmed.includes(secret) || secret.includes(trimmed))) {
      return false;
    }
  }
  return true;
}

interface SafeStructuredErrorMetadata {
  readonly status?: number;
  readonly code?: string;
  readonly errorStatus?: string;
  readonly reason?: string;
  readonly safeTags: readonly string[];
}

function extractSafeStructuredMetadata(
  err: unknown,
  boundSecrets: readonly string[],
): SafeStructuredErrorMetadata {
  let status: number | undefined;
  let code: string | undefined;
  let errorStatus: string | undefined;
  let reason: string | undefined;
  const tagSet = new Set<string>();

  const recordTag = (val: unknown): void => {
    if (isSafeMachineCode(val, boundSecrets)) {
      tagSet.add(val.trim());
    }
  };

  let current: unknown = err;
  for (let depth = 0; current && typeof current === "object" && depth < 5; depth++) {
    const rec = current as Record<string, unknown>;
    if (status === undefined) {
      const s = rec["status"] ?? rec["statusCode"];
      if (typeof s === "number" && Number.isInteger(s) && s >= 100 && s <= 599) {
        status = s;
      }
    }
    if (code === undefined && isSafeMachineCode(rec["code"], boundSecrets)) {
      code = rec["code"].trim();
    }
    if (errorStatus === undefined && isSafeMachineCode(rec["errorStatus"], boundSecrets)) {
      errorStatus = rec["errorStatus"].trim();
    }
    if (reason === undefined && isSafeMachineCode(rec["reason"], boundSecrets)) {
      reason = rec["reason"].trim();
    }
    recordTag(rec["code"]);
    recordTag(rec["errorStatus"]);
    recordTag(rec["reason"]);

    const nested = rec["error"];
    if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      const nrec = nested as Record<string, unknown>;
      if (code === undefined && isSafeMachineCode(nrec["code"], boundSecrets)) {
        code = nrec["code"].trim();
      }
      if (errorStatus === undefined && isSafeMachineCode(nrec["status"], boundSecrets)) {
        errorStatus = nrec["status"].trim();
      }
      if (reason === undefined && isSafeMachineCode(nrec["reason"], boundSecrets)) {
        reason = nrec["reason"].trim();
      }
      recordTag(nrec["code"]);
      recordTag(nrec["status"]);
      recordTag(nrec["reason"]);
      const details = nrec["details"];
      if (Array.isArray(details)) {
        for (const item of details.slice(0, 4)) {
          if (item && typeof item === "object" && !Array.isArray(item)) {
            const dr = item as Record<string, unknown>;
            if (reason === undefined && isSafeMachineCode(dr["reason"], boundSecrets)) {
              reason = dr["reason"].trim();
            }
            recordTag(dr["reason"]);
          }
        }
      }
    }

    current = rec["cause"];
  }

  return {
    ...(status !== undefined ? { status } : {}),
    ...(code ? { code } : {}),
    ...(errorStatus ? { errorStatus } : {}),
    ...(reason ? { reason } : {}),
    safeTags: [...tagSet],
  };
}

/**
 * 统一规范化并脱敏适配器捕获到的 SDK / HTTP / 传输错误：
 * - 先对结构化原始错误分类（获取 403 精确子原因），再精确脱敏本次连接绑定秘密原值（含无厂商前缀密钥）与通用凭据形态；
 * - 将 HTTP 状态码与安全结构化错误码/子原因显式写入规范化文本（例如 `HTTP 403 (model_access_denied): ...`），
 *   保证经 AgentError → RPC 字符串投影到达 CLI `modelFailureText` 时不降级为 generic；
 * - 返回洁净脱敏的新 Error，不挂接未脱敏原始 SDK `error`/`cause` 防止秘密经对象链泄露；
 * - 保留流截断不可重放标记与受控传输未送达标记。
 */
export function normalizeAdapterError(
  err: unknown,
  delivery: DeliveryRecord,
  boundSecrets: readonly string[] = [],
): Error {
  const base = err instanceof Error ? err : new Error(String(err));
  const detailBeforeScrub = classifyProviderErrorDetail(err);
  const meta = extractSafeStructuredMetadata(err, boundSecrets);
  const status = meta.status ?? detailBeforeScrub.status;

  const rawMessage = base.message || String(err);
  let sanitized = sanitizeProviderErrorMessage(rawMessage, boundSecrets);

  const missingTags = meta.safeTags.filter(
    (tag) => !sanitized.toLowerCase().includes(tag.toLowerCase()),
  );

  // 若 403 具备已识别的结构化子原因但现有标签+正文仍无法让字符串分类保持一致，则追加安全子原因标识
  if (
    status === 403 &&
    detailBeforeScrub.subcode !== "forbidden_generic" &&
    detailBeforeScrub.subcode.startsWith("forbidden_")
  ) {
    const preview =
      missingTags.length > 0
        ? `HTTP 403 (${missingTags.join(" / ")}): ${sanitized}`
        : `HTTP 403: ${sanitized}`;
    if (classifyProviderErrorDetail(preview).subcode !== detailBeforeScrub.subcode) {
      missingTags.push(detailBeforeScrub.subcode);
    }
  }

  const tagClause = missingTags.length > 0 ? ` (${missingTags.join(" / ")})` : "";
  if (status !== undefined) {
    const hasStatusPrefix = new RegExp(`\\b(?:HTTP\\s+)?${status}\\b`, "iu").test(sanitized);
    if (!hasStatusPrefix) {
      sanitized = `HTTP ${status}${tagClause}: ${sanitized}`;
    } else if (tagClause) {
      // 将缺失的安全结构化子码插入到已有的状态码提示之后，供字符串消费者准确分类
      sanitized = sanitized.replace(
        new RegExp(`((?:HTTP\\s+)?${status})`, "iu"),
        `$1${tagClause}`,
      );
    }
  } else if (tagClause) {
    sanitized = `${missingTags.join(" / ")}: ${sanitized}`;
  }

  const wrapped: Error =
    base.name === "AbortError"
      ? (new DOMException(sanitized, "AbortError") as unknown as Error)
      : new Error(sanitized);
  if (base.name && base.name !== "AbortError" && !(wrapped instanceof DOMException)) {
    wrapped.name = base.name;
  }

  const targetRec = wrapped as unknown as Record<string, unknown>;
  if (status !== undefined) targetRec["status"] = status;
  if (meta.code) targetRec["code"] = meta.code;
  if (meta.errorStatus) targetRec["errorStatus"] = meta.errorStatus;
  if (meta.reason) targetRec["reason"] = meta.reason;
  const retryAfterMs = extractRetryAfterMs(err);
  if (retryAfterMs !== undefined) {
    targetRec["retryAfterMs"] = retryAfterMs;
  }

  if (isResponseStreamInterrupted(err)) {
    markResponseStreamInterrupted(wrapped);
  }
  if (provenUndelivered(delivery)) {
    markRequestUndelivered(wrapped);
  }
  return wrapped;
}

/**
 * 从 HTTP Response.headers 或 SDK APIError（含 `retryAfterMs` / `headers`）提取服务端 `Retry-After`（毫秒）。
 */
export function extractRetryAfterMs(source: unknown, nowMs = Date.now()): number | undefined {
  if (!source || typeof source !== "object") return undefined;
  const rec = source as Record<string, unknown>;
  if (typeof rec["retryAfterMs"] === "number" && Number.isFinite(rec["retryAfterMs"]) && rec["retryAfterMs"] >= 0) {
    return Math.floor(rec["retryAfterMs"]);
  }

  const readHeader = (container: unknown, key: string): string | null | undefined => {
    if (!container || typeof container !== "object") return undefined;
    if (typeof (container as Headers).get === "function") {
      return (container as Headers).get(key);
    }
    const obj = container as Record<string, unknown>;
    for (const [k, v] of Object.entries(obj)) {
      if (k.toLowerCase() === key.toLowerCase() && typeof v === "string") return v;
    }
    return undefined;
  };

  const headers = "get" in rec && typeof rec["get"] === "function" ? rec : rec["headers"];
  const retryAfterMsRaw = readHeader(headers, "retry-after-ms");
  if (retryAfterMsRaw) {
    const parsedMs = Number(retryAfterMsRaw.trim());
    if (Number.isFinite(parsedMs) && parsedMs >= 0) return Math.floor(parsedMs);
  }
  const retryAfterRaw = readHeader(headers, "retry-after");
  if (retryAfterRaw) {
    const trimmed = retryAfterRaw.trim();
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.floor(seconds * 1000);
    }
    const dateMs = Date.parse(trimmed);
    if (Number.isFinite(dateMs)) {
      return Math.max(0, Math.floor(dateMs - nowMs));
    }
  }
  return undefined;
}

/**
 * 确保任意异步流迭代在远端静默挂起时，收到请求级 `abortSignal` 立即唤醒并清理底层流，绝不阻塞等待下一帧。
 */
export async function* iterateWithAbort<T>(
  iterable: AsyncIterable<T>,
  abortSignal?: AbortSignal,
  onAbortCleanup?: () => void,
): AsyncGenerator<T, void, undefined> {
  if (abortSignal?.aborted) {
    onAbortCleanup?.();
    throw new DOMException("The operation was aborted.", "AbortError");
  }
  const iterator = iterable[Symbol.asyncIterator]();
  try {
    while (true) {
      if (abortSignal?.aborted) {
        onAbortCleanup?.();
        throw new DOMException("The operation was aborted.", "AbortError");
      }
      const nextResult = await racePromiseWithAbort(iterator.next(), abortSignal, () => {
        onAbortCleanup?.();
        void iterator.return?.().catch(() => undefined);
      });
      if (nextResult.done) break;
      yield nextResult.value;
    }
  } finally {
    void iterator.return?.().catch(() => undefined);
  }
}

export function racePromiseWithAbort<T>(
  promise: Promise<T>,
  abortSignal?: AbortSignal,
  onAbort?: () => void,
): Promise<T> {
  if (!abortSignal) return promise;
  if (abortSignal.aborted) {
    onAbort?.();
    return Promise.reject(new DOMException("The operation was aborted.", "AbortError"));
  }
  return new Promise<T>((resolve, reject) => {
    const handleAbort = (): void => {
      onAbort?.();
      reject(new DOMException("The operation was aborted.", "AbortError"));
    };
    abortSignal.addEventListener("abort", handleAbort, { once: true });
    promise.then(
      (val) => {
        abortSignal.removeEventListener("abort", handleAbort);
        resolve(val);
      },
      (err) => {
        abortSignal.removeEventListener("abort", handleAbort);
        reject(err);
      },
    );
  });
}

export function isTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** A zero breakdown has billing meaning. Invalid or absent counts stay unknown. */
export function withReasoning(usage: TokenUsage, count: unknown): TokenUsage {
  return isTokenCount(count) && count <= usage.outputTokens
    ? { ...usage, reasoningTokens: count } : usage;
}

/** Wire reports refer to one attempt, even when a conflicting terminal
 * causes the adapter to return a stream error instead of a message end. */
export class AttemptMeter {
  private readonly evidence = new AttemptUsage();
  get current() { return this.evidence.reading; }
  usage: TokenUsage = { inputTokens: 0, outputTokens: 0 };

  constructor(private readonly includeMetadata: boolean) {}

  /** Publish a lower bound before projecting any body or awaiting another wire event. */
  *progress(nextSeq: () => number) {
    if (this.includeMetadata && this.current) yield {
      type: "usage" as const, usage: { ...this.current, authoritative: false }, frameSeq: nextSeq(),
    };
  }

  /** Validate the wire values before the display projection can collapse
   * an invalid count into an absent (and therefore optional) breakdown. */
  observeInclusive(usage: TokenUsage, raw: {
    input: readonly unknown[]; output: readonly unknown[]; cache: readonly unknown[];
    total?: unknown; reasoning?: unknown; miss?: unknown; separateThoughts?: boolean;
  }, provisional = false) {
    const matches = (value: unknown, expected: number) => value === undefined || value === expected;
    const cache = usage.cacheReadTokens ?? 0;
    const sum = usage.inputTokens + usage.outputTokens;
    const thoughts = usage.reasoningTokens ?? 0;
    const known = (raw.input.some(isTokenCount) || (raw.cache.some(isTokenCount) && isTokenCount(raw.miss))) &&
      raw.input.every(n => matches(n, usage.inputTokens)) &&
      raw.output.some(isTokenCount) && raw.output.every(n => matches(n, usage.outputTokens) ||
        (raw.separateThoughts && isTokenCount(n) && n + thoughts === usage.outputTokens)) &&
      raw.cache.every(n => matches(n, cache)) && matches(raw.miss, usage.inputTokens - cache) &&
      matches(raw.reasoning, thoughts) && (!raw.separateThoughts || !thoughts || isTokenCount(raw.total)) &&
      Number.isSafeInteger(sum) && matches(raw.total, sum);
    const reading = normalizeUsage(usage, known && !provisional);
    if (known) return this.record(usage, reading, provisional);
    // A disputed split cannot justify a discount. Preserve even a counter
    // larger than the reported total for the same conservative hold as a
    // native model port, without exposing an impossible split for display.
    const high = (...values: unknown[]) => Math.max(0, ...values.filter(isTokenCount));
    const totalInputTokens = Math.min(Number.MAX_SAFE_INTEGER, Math.max(usage.inputTokens,
      high(...raw.input), high(...raw.cache) + high(raw.miss)));
    const cacheReadTokens = high(...raw.cache);
    const outputTokens = high(usage.outputTokens, ...raw.output);
    const excess = high(raw.total) - totalInputTokens - high(outputTokens, raw.reasoning);
    this.record(usage, {
      ...reading, totalInputTokens, outputTokens, cacheReadTokens,
      uncachedInputTokens: Math.max(0, totalInputTokens - cacheReadTokens),
      ...(excess > 0 && { unattributedTokens: excess }),
      ...(isTokenCount(raw.reasoning) && { reasoningTokens: raw.reasoning }),
    }, provisional);
  }

  observe(usage: TokenUsage, authoritative: boolean, provisional: boolean): void {
    this.record(usage, normalizeUsage(usage, authoritative), provisional);
  }

  private record(usage: TokenUsage, reading: NormalizedTokenUsage, provisional: boolean) {
    const prior = this.current;
    const next = this.evidence.observe(reading, !provisional);
    if (next === prior) return;
    this.usage = !prior && next.authoritative ? usage : {
      inputTokens: usage.totalInputTokens === undefined ? next.totalInputTokens : next.uncachedInputTokens,
      ...(usage.totalInputTokens !== undefined ? { totalInputTokens: next.totalInputTokens } : {}),
      ...(next.cacheReadTokens ? { cacheReadTokens: next.cacheReadTokens } : {}),
      ...(next.cacheWriteTokens ? { cacheWriteTokens: next.cacheWriteTokens } : {}),
      ...(next.reasoningTokens !== undefined ? { reasoningTokens: next.reasoningTokens } : {}),
      outputTokens: next.outputTokens,
      ...(next.unattributedTokens && { unattributedTokens: next.unattributedTokens }),
    };
  }
}

/** Mixed item indices include text and reasoning. Delay only holes in the
 * known prefix, never the completion of an already identified predecessor. */
export class OutputOrder<T> {
  private frontier = 0;
  private waiting = new Map<number, T[]>();
  nextToolIndex = 0;

  // Consumers without an output index can hold only one open block at a time.
  constructor(private readonly advanceOn?: (event: T) => boolean) {}

  *accept(index: number, event: T): Generator<T> {
    if (!isTokenCount(index)) throw new Error("Invalid output index.");
    if (index < this.frontier) {
      yield event;
    } else if (index > this.frontier) {
      const pending = this.waiting.get(index);
      if (pending) pending.push(event);
      else this.waiting.set(index, [event]);
    } else {
      yield event;
      if (this.advanceOn && !this.advanceOn(event)) return;
      this.frontier++;
      while (this.waiting.has(this.frontier)) {
        const ready = this.waiting.get(this.frontier)!;
        this.waiting.delete(this.frontier);
        yield* ready;
        if (this.advanceOn && !ready.some(this.advanceOn)) return;
        this.frontier++;
      }
    }
  }

  /** At EOF keep complete calls for pairing but leave a scheduler barrier
   * for every unknown predecessor. Such a response can never unlock writes. */
  *finish(): Generator<T> {
    if (!this.waiting.size) return;
    yield* this.drain();
    throw new Error("Missing output item before end of response.");
  }

  // Preserve already received fragments on failure without declaring
  // missing blocks finished or replacing the protocol's actual error.
  *drain(): Generator<T> {
    for (const index of [...this.waiting.keys()].sort((a, b) => a - b)) {
      if (index > this.frontier) this.nextToolIndex++;
      this.frontier = index + 1;
      const events = this.waiting.get(index)!;
      this.waiting.delete(index);
      yield* events;
    }
  }

  async *read<U>(events: AsyncIterable<U>): AsyncGenerator<T | U> {
    try { yield* events; }
    catch (error) { yield* this.drain(); throw error; }
  }
}

/**
 * 仅在显式请求 `includeStreamMetadata: true`（如 `createProviderModelPort`）时保留
 * `frameSeq` / `sourceIndex` / `responseId` / `usageAuthoritative` / `rawStopReason` 附加字段，
 * 确保存量 `LLMProvider.chat()` 消费方逐字段完全向后兼容。
 */
export async function* withOptionalStreamMetadata(
  events: AsyncGenerator<StreamEvent, void, undefined>,
  includeMetadata: boolean,
  meter: AttemptMeter,
): AsyncGenerator<StreamEvent, void, undefined> {
  if (includeMetadata) {
    for await (const event of events) {
      const measured: StreamEvent = meter.current && (event.type === "error" || event.type === "message_end")
        ? { ...event, attemptUsage: meter.current } : event;
      yield measured;
    }
    return;
  }
  for await (const event of events) {
    if (
      "frameSeq" in event ||
      "sourceIndex" in event ||
      "outputIndex" in event ||
      "responseId" in event ||
      "usageAuthoritative" in event ||
      "rawStopReason" in event
    ) {
      const stripped = { ...event } as Record<string, unknown>;
      delete stripped["frameSeq"];
      delete stripped["sourceIndex"];
      delete stripped["outputIndex"];
      delete stripped["responseId"];
      delete stripped["usageAuthoritative"];
      delete stripped["rawStopReason"];
      yield stripped as unknown as StreamEvent;
    } else {
      yield event;
    }
  }
}
