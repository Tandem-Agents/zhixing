import { StringDecoder } from "node:string_decoder";

/**
 * Protocol Usage Extraction, Incremental SSE Terminal-Frame Tracking & Pricing (`3.2 §4.1`, `36b` Major #7).
 */

export const DEFAULT_PRICING = Object.freeze({
  default: {
    inputPerMillionMicros: 2_000_000,
    cacheWritePerMillionMicros: 2_500_000,
    cacheWrite1hPerMillionMicros: 4_000_000,
    cacheReadPerMillionMicros: 200_000,
    outputPerMillionMicros: 8_000_000,
    reasoningPerMillionMicros: 8_000_000,
  },
  "eval-stub-v1": {
    inputPerMillionMicros: 2_000_000,
    cacheWritePerMillionMicros: 2_500_000,
    cacheWrite1hPerMillionMicros: 4_000_000,
    cacheReadPerMillionMicros: 200_000,
    outputPerMillionMicros: 8_000_000,
    reasoningPerMillionMicros: 8_000_000,
  },
});

/**
 * @param {Record<string, any>} [table]
 */
export function normalizePricingTable(table = {}) {
  /** @type {Record<string, any>} */
  const normalized = {};
  const fallback = {
    inputPerMillionMicros: 3_000_000,
    cacheWritePerMillionMicros: 3_750_000,
    cacheWrite1hPerMillionMicros: 6_000_000,
    cacheReadPerMillionMicros: 300_000,
    outputPerMillionMicros: 15_000_000,
    reasoningPerMillionMicros: 15_000_000,
  };
  for (const [model, spec] of Object.entries(table)) {
    if (!spec || typeof spec !== "object") continue;
    const inRate = Number(spec.inputPerMillionMicros ?? spec.inputMicrosPerMillion ?? fallback.inputPerMillionMicros);
    const outRate = Number(spec.outputPerMillionMicros ?? spec.outputMicrosPerMillion ?? fallback.outputPerMillionMicros);
    normalized[model] = {
      inputPerMillionMicros: inRate,
      cacheWritePerMillionMicros: Number(
        spec.cacheWritePerMillionMicros ?? spec.cacheWriteMicrosPerMillion ?? Math.ceil(inRate * 1.25),
      ),
      cacheWrite1hPerMillionMicros: Number(
        spec.cacheWrite1hPerMillionMicros ?? spec.cacheWrite1hMicrosPerMillion ?? Math.ceil(inRate * 2.0),
      ),
      cacheReadPerMillionMicros: Number(
        spec.cacheReadPerMillionMicros ?? spec.cacheReadMicrosPerMillion ?? Math.ceil(inRate * 0.1),
      ),
      outputPerMillionMicros: outRate,
      reasoningPerMillionMicros: Number(
        spec.reasoningPerMillionMicros ?? spec.reasoningMicrosPerMillion ?? outRate,
      ),
    };
  }
  if (!normalized.default) normalized.default = fallback;
  return normalized;
}

/**
 * @param {{
 *   uncachedInputTokens?: number,
 *   cacheCreation5mInputTokens?: number,
 *   cacheCreation1hInputTokens?: number,
 *   cacheReadInputTokens?: number,
 *   outputTokens?: number,
 *   reasoningTokens?: number
 * }} params
 */
export function normalizeUsageLineItems({
  uncachedInputTokens = 0,
  cacheCreation5mInputTokens = 0,
  cacheCreation1hInputTokens = 0,
  cacheReadInputTokens = 0,
  outputTokens = 0,
  reasoningTokens = 0,
}) {
  const uIn = Math.max(0, Number(uncachedInputTokens) || 0);
  const cw5m = Math.max(0, Number(cacheCreation5mInputTokens) || 0);
  const cw1h = Math.max(0, Number(cacheCreation1hInputTokens) || 0);
  const cr = Math.max(0, Number(cacheReadInputTokens) || 0);
  const out = Math.max(0, Number(outputTokens) || 0);
  const reas = Math.max(0, Number(reasoningTokens) || 0);
  const cacheCreationInputTokens = cw5m + cw1h;
  const totalInputTokens = uIn + cacheCreationInputTokens + cr;
  return {
    inputTokens: totalInputTokens,
    totalInputTokens,
    uncachedInputTokens: uIn,
    cacheCreationInputTokens,
    cacheCreation5mInputTokens: cw5m,
    cacheCreation1hInputTokens: cw1h,
    cacheReadInputTokens: cr,
    outputTokens: out,
    reasoningTokens: reas,
  };
}

/**
 * @param {Record<string, any>} usage
 * @param {Record<string, number>} price
 */
export function computeUsageCostMicros(usage, price) {
  const nonReasoningOut = Math.max(0, usage.outputTokens - Math.min(usage.outputTokens, usage.reasoningTokens ?? 0));
  const reasoningOut = Math.min(usage.outputTokens, usage.reasoningTokens ?? 0);
  const numer =
    (usage.uncachedInputTokens ?? usage.inputTokens ?? 0) * price.inputPerMillionMicros +
    (usage.cacheCreation5mInputTokens ?? usage.cacheCreationInputTokens ?? 0) * price.cacheWritePerMillionMicros +
    (usage.cacheCreation1hInputTokens ?? 0) * price.cacheWrite1hPerMillionMicros +
    (usage.cacheReadInputTokens ?? 0) * price.cacheReadPerMillionMicros +
    nonReasoningOut * price.outputPerMillionMicros +
    reasoningOut * price.reasoningPerMillionMicros;
  return Math.ceil(numer / 1_000_000);
}

/**
 * @param {Record<string, any>} [u]
 */
function parseAnthropicUsageObject(u = {}) {
  const uncached = typeof u.input_tokens === "number" ? u.input_tokens : 0;
  const cwTotal = typeof u.cache_creation_input_tokens === "number" ? u.cache_creation_input_tokens : 0;
  const cw1h =
    typeof u.cache_creation?.ephemeral_1h_input_tokens === "number" ? u.cache_creation.ephemeral_1h_input_tokens : 0;
  const cw5m =
    typeof u.cache_creation?.ephemeral_5m_input_tokens === "number"
      ? u.cache_creation.ephemeral_5m_input_tokens
      : Math.max(0, cwTotal - cw1h);
  const cr = typeof u.cache_read_input_tokens === "number" ? u.cache_read_input_tokens : 0;
  const out = typeof u.output_tokens === "number" ? u.output_tokens : 0;
  return normalizeUsageLineItems({
    uncachedInputTokens: uncached,
    cacheCreation5mInputTokens: cw5m,
    cacheCreation1hInputTokens: cw1h,
    cacheReadInputTokens: cr,
    outputTokens: out,
    reasoningTokens: 0,
  });
}

/**
 * @param {Record<string, any>} [u]
 */
function parseOpenAiUsageObject(u = {}) {
  const totalIn = Number(u.prompt_tokens ?? u.input_tokens ?? 0);
  const cachedIn = Number(u.prompt_tokens_details?.cached_tokens ?? u.input_tokens_details?.cached_tokens ?? 0);
  const uncachedIn = Math.max(0, totalIn - cachedIn);
  const out = Number(u.completion_tokens ?? u.output_tokens ?? 0);
  const reas = Number(u.completion_tokens_details?.reasoning_tokens ?? u.output_tokens_details?.reasoning_tokens ?? 0);
  return normalizeUsageLineItems({
    uncachedInputTokens: uncachedIn,
    cacheCreation5mInputTokens: 0,
    cacheCreation1hInputTokens: 0,
    cacheReadInputTokens: cachedIn,
    outputTokens: out,
    reasoningTokens: reas,
  });
}

/**
 * @param {Record<string, any>} parsed
 * @param {string} urlPath
 * @returns {number | null}
 */
export function extractExplicitOutputLimit(parsed, urlPath) {
  if (urlPath.includes("/responses")) {
    if (Number.isInteger(parsed.max_output_tokens) && parsed.max_output_tokens > 0) return parsed.max_output_tokens;
    return null;
  }
  if (urlPath.includes("/messages")) {
    if (Number.isInteger(parsed.max_tokens) && parsed.max_tokens > 0) return parsed.max_tokens;
    return null;
  }
  if (Number.isInteger(parsed.max_completion_tokens) && parsed.max_completion_tokens > 0) {
    return parsed.max_completion_tokens;
  }
  if (Number.isInteger(parsed.max_tokens) && parsed.max_tokens > 0) return parsed.max_tokens;
  return null;
}

/**
 * Incremental usage tracker for streaming SSE OR bounded JSON responses (`36b` Major #7).
 * Avoids buffering full multi-megabyte SSE streams in memory: SSE lines are parsed and discarded
 * immediately, retaining only the authoritative terminal usage state!
 *
 * @param {string} contentType
 * @param {string} [urlPath]
 */
export function createIncrementalUpstreamUsageTracker(contentType, urlPath = "") {
  const headerIndicatesSse = String(contentType).toLowerCase().includes("text/event-stream");
  const decoder = new StringDecoder("utf8");
  /** @type {boolean | null} */
  let detectedSse = headerIndicatesSse ? true : null;
  let lineBuffer = "";
  const jsonChunks = /** @type {string[]} */ ([]);
  let jsonByteCapExceeded = false;
  const MAX_JSON_BYTES = 16 * 1024 * 1024;
  let jsonAccumBytes = 0;

  /** @type {Record<string, any> | null} */
  let anthropicMerged = null;
  let sawAnthropicOutput = false;
  let sawAnthropicStop = false;
  /** @type {ReturnType<typeof normalizeUsageLineItems> | null} */
  let responsesUsage = null;
  /** @type {ReturnType<typeof normalizeUsageLineItems> | null} */
  let chatUsage = null;
  let sawChatDone = false;

  /** @param {string} rawLine */
  const consumeSseLine = (rawLine) => {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith("data:")) return;
    const payloadStr = trimmed.slice(5).trim();
    if (payloadStr === "[DONE]") {
      sawChatDone = true;
      return;
    }
    try {
      const obj = JSON.parse(payloadStr);
      if (obj.type === "message_start" && obj.message?.usage) {
        const u = obj.message.usage;
        anthropicMerged = { ...u };
        if (typeof u.output_tokens === "number") sawAnthropicOutput = true;
      } else if (obj.type === "message_delta" && obj.usage) {
        anthropicMerged = { ...(anthropicMerged ?? {}), ...obj.usage };
        if (typeof obj.usage.output_tokens === "number") sawAnthropicOutput = true;
      } else if (obj.type === "message_stop") {
        sawAnthropicStop = true;
      } else if (obj.type === "response.completed" && obj.response?.usage) {
        responsesUsage = parseOpenAiUsageObject(obj.response.usage);
      } else if (
        obj.usage &&
        (typeof obj.usage.prompt_tokens === "number" || typeof obj.usage.completion_tokens === "number")
      ) {
        chatUsage = parseOpenAiUsageObject(obj.usage);
      }
    } catch {
      // Non-JSON or partial comment line ignored; truncated final frame leaves terminal flags false!
    }
  };

  /** @param {string} textChunk */
  const processText = (textChunk) => {
    if (!textChunk) return;
    if (detectedSse === null) {
      const probe = (lineBuffer + textChunk).trimStart();
      if (!probe) {
        lineBuffer += textChunk;
        return;
      }
      detectedSse = probe.startsWith("event:") || probe.startsWith("data:");
      if (!detectedSse && lineBuffer) {
        jsonChunks.push(lineBuffer);
        jsonAccumBytes += Buffer.byteLength(lineBuffer, "utf8");
        lineBuffer = "";
      }
    }

    if (detectedSse) {
      lineBuffer += textChunk;
      let idx = lineBuffer.indexOf("\n");
      while (idx !== -1) {
        const line = lineBuffer.slice(0, idx);
        lineBuffer = lineBuffer.slice(idx + 1);
        consumeSseLine(line);
        idx = lineBuffer.indexOf("\n");
      }
    } else if (!jsonByteCapExceeded) {
      jsonAccumBytes += Buffer.byteLength(textChunk, "utf8");
      if (jsonAccumBytes > MAX_JSON_BYTES) {
        jsonByteCapExceeded = true;
        jsonChunks.length = 0;
      } else {
        jsonChunks.push(textChunk);
      }
    }
  };

  return {
    /** @param {Buffer | string} chunk */
    push(chunk) {
      const str = Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk);
      processText(str);
    },
    finalize() {
      const rem = decoder.end();
      if (rem) processText(rem);
      if (detectedSse) {
        if (lineBuffer.trim()) consumeSseLine(lineBuffer);
        lineBuffer = "";
        if (urlPath.includes("/messages") || sawAnthropicStop) {
          if (sawAnthropicStop && anthropicMerged && sawAnthropicOutput) {
            return parseAnthropicUsageObject(anthropicMerged);
          }
          return null;
        }
        if (responsesUsage) return responsesUsage;
        if (chatUsage && sawChatDone) return chatUsage;
        return null;
      }

      if (jsonByteCapExceeded) return null;
      const rawText = jsonChunks.join("");
      try {
        const obj = JSON.parse(rawText);
        const u = obj.usage ?? obj.response?.usage;
        if (u && (typeof u.prompt_tokens === "number" || typeof u.input_tokens === "number")) {
          const isAnthropicShape =
            urlPath.includes("/messages") ||
            obj.type === "message" ||
            "cache_creation_input_tokens" in u ||
            "cache_read_input_tokens" in u;
          return isAnthropicShape ? parseAnthropicUsageObject(u) : parseOpenAiUsageObject(u);
        }
      } catch {
        return null;
      }
      return null;
    },
  };
}

/**
 * Parse authoritative terminal `usage` from a complete string payload.
 * @param {string} contentType
 * @param {string} rawText
 * @param {string} [urlPath]
 */
export function extractAuthoritativeUpstreamUsage(contentType, rawText, urlPath = "") {
  const tracker = createIncrementalUpstreamUsageTracker(contentType, urlPath);
  tracker.push(rawText);
  return tracker.finalize();
}
