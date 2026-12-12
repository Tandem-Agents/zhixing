/**
 * OpenAI Compatible 协议适配器
 *
 * 将 ResolvedProvider 转为实现 LLMProvider 接口的实例。
 * 通过 OpenAI SDK 连接所有 OpenAI 兼容服务商：
 * DeepSeek、MiniMax、Kimi、千问、GLM、硅基流动、OpenAI 等。
 *
 * 职责：
 * - 构建 OpenAI SDK client（baseUrl + apiKey）
 * - ChatRequest → OpenAI SDK 请求格式
 * - OpenAI SDK 流式响应 → StreamEvent
 * - 通过 quirks 处理服务商差异
 *
 * 不做的事(分层关注点)：
 * - Usage 字段方言归一(prompt cache 命中字段在 vendor 间分裂为
 *   `prompt_tokens_details.cached_tokens` vs `prompt_cache_hit_tokens` 等)
 *   委托给 ./openai-usage.ts;主适配器对方言无感知。
 *   新 vendor 方言扩展见 openai-usage.ts 顶部"扩展点"注释。
 */

import type OpenAI from "openai";
import type {
  ChatRequest,
  LLMProvider,
  StopReason,
  StreamEvent,
  StreamMessageEnd,
  TokenUsage,
} from "@zhixing-ai/core";
import {
  coalesceUserMaterialTextBlocks,
  isSameTrustedThinkingSource,
  type ContentBlock,
  type Message,
  type ToolSpec,
} from "@zhixing-ai/core";
import type { ResolvedProvider } from "../types.js";
import {
  newDelivery,
  withDelivery,
} from "./delivery-transport.js";
import { parseOpenAICompatibleUsage } from "./openai-usage.js";
import { markResponseStreamInterrupted } from "@zhixing-ai/core/resilience";
import {
  AttemptMeter,
  buildThinkingProtocolState,
  bindAdapter,
  isTokenCount,
  iterateWithAbort,
  normalizeAdapterError,
  withOptionalStreamMetadata,
  type AdapterProvenance,
} from "./protocol-helpers.js";
import {
  buildOpenAICompatibleThinkingParams,
  supportsOpenAICompatibleReasoningContentReplay,
} from "./thinking-params.js";

// ─── Vendor Protocol Extensions ───
//
// OpenAI 兼容生态在标准 ChatCompletion 类型之上演化出一类 vendor 私有扩展字段。
// 这些字段不在 OpenAI 官方 SDK 类型里,但已成为 de facto 标准——头部 vendor
// 提出后被同生态其他厂商沿用,横切覆盖 thinking 类模型的通信协议。
//
// 当前已知扩展:
//
//   reasoning_content (string)
//     出现在 stream delta 与 assistant message 上,内容是模型 thinking 阶段的
//     输出文本。multi-turn replay 时必须原样回传给服务端,缺失会被协议层 400
//     拒绝(DeepSeek thinking 模式严格校验;Qwen-QwQ / Kimi-thinking /
//     MoonShot reasoning / 智谱 GLM-Z 等沿用同一字段约定)。
//
//     本适配器协议级处理:有则透传,缺失自动跳过。对非 thinking 模型零影响,
//     字段从不出现在 delta 与出站 payload。
//
// 内部承载:reasoning_content 对应内部消息的 ThinkingBlock(语义同构,model
// reasoning trace)。入站 reasoning_content delta 复用 StreamEvent.thinking_delta
// 事件;出站时由 convertAssistantMessage 从 ThinkingBlock 拼回 reasoning_content。
//
// 扩展约定:
//   - 字段名属于 de facto 标准(多 vendor 沿用) → 在本 section 扩展接口
//   - 字段名在 vendor 间分裂(真正方言) → 抽 dialect 模块(参考 openai-usage.ts)

interface DeepSeekChatDeltaExtension {
  reasoning_content?: string;
}

type DeepSeekAssistantMessage = OpenAI.ChatCompletionAssistantMessageParam & {
  reasoning_content?: string;
};

// ─── 工厂函数 ───

/**
 * 根据 ResolvedProvider 创建 LLMProvider 实例。
 *
 * `LLMProvider.models[]` 直接复用 `provider.declaredModels`——catalog 数据本身就是
 * `ModelInfo` 形态，无需转换。网关型 provider 一般 declaredModels=[]；catalog 之外
 * 的 model 由 core/resolveModelInfo 走协议族默认（PROTOCOL_BUDGET_DEFAULTS["openai-compatible"]）兜底。
 */
export function createOpenAICompatibleProvider(input: ResolvedProvider): LLMProvider {
  const { provider, provenance, boundFetch, connectionTransport, boundSecrets } =
    bindAdapter(input, "openai-compatible");

  // SDK 在首次真正调用模型时才加载并构造，不进入宿主启动的模块图；加载失败下次重试。
  let client: Promise<OpenAI> | undefined;
  const connect = (): Promise<OpenAI> => {
    client ??= import("openai").then(({ default: OpenAI }) => {
      const authMode = provider.authMode ?? "api-key";
      const customHeaders: Record<string, string | null> | undefined =
        authMode === "none"
          ? { Authorization: null }
          : authMode === "header" && provider.authHeaderName
            ? { Authorization: null, [provider.authHeaderName]: provider.apiKey }
            : undefined;
      return new OpenAI({
        baseURL: provider.baseUrl,
        // 免密或自定义头模式不发送假 Bearer Key（通过 defaultHeaders 移除 Authorization）
        apiKey: authMode === "api-key" ? provider.apiKey : "not-used",
        ...(customHeaders ? { defaultHeaders: customHeaders } : {}),
        // 重试只在 core 的 withRetry 一层：一次调用只发一次请求，界面显示的重试次数也是真实次数
        maxRetries: 0,
        // 受控传输按调用记账，只有整次调用都没送达才给错误打未送达标记（计量据此按 0 token 结算）
        fetch: boundFetch,
      });
    });
    client.catch(() => { client = undefined; });
    return client;
  };

  const thinkingDialect =
    provider.quirks.thinkingDialect === "anthropic" ||
    provider.quirks.thinkingDialect === "openai-responses" ||
    provider.quirks.thinkingDialect === "google-interactions"
      ? "none"
      : provider.quirks.thinkingDialect;
  const allowReasoningReplay =
    supportsOpenAICompatibleReasoningContentReplay(thinkingDialect);

  return {
    id: provider.id,
    ...provenance,
    appendOnlyTurnContext: false,
    async close(): Promise<void> {
      await connectionTransport?.close();
    },
    models: provider.declaredModels,

    async prepare(): Promise<void> {
      await connect();
    },

    async *chat(request: ChatRequest): AsyncGenerator<StreamEvent, void, undefined> {
      const meter = new AttemptMeter();
      yield* withOptionalStreamMetadata(
        (async function* (): AsyncGenerator<StreamEvent, void, undefined> {
      const openaiMessages = convertMessages(
        request.messages,
        provenance,
        allowReasoningReplay,
      );
      const tools = request.tools ? convertTools(request.tools) : undefined;

      const maxTokensParam = buildMaxTokensParam(
        provider.quirks.maxTokensField,
        request.maxTokens ?? 4096,
      );

      const thinkingParams = buildOpenAICompatibleThinkingParams(
        thinkingDialect,
        request.thinking,
      );

      const toolChoiceParam =
        request.toolChoice === "none"
          ? ("none" as const)
          : request.toolChoice === "auto"
            ? ("auto" as const)
            : request.toolChoice === "any"
              ? ("required" as const)
              : request.toolChoice
                ? ({ type: "function" as const, function: { name: request.toolChoice.name } })
                : undefined;

      const params: OpenAI.ChatCompletionCreateParamsStreaming = {
        model: request.model,
        messages: openaiMessages,
        stream: true,
        stream_options: provider.quirks.supportsStreamUsage
          ? { include_usage: true }
          : undefined,
        ...maxTokensParam,
        ...(request.temperature != null ? { temperature: request.temperature } : {}),
        ...(request.stopSequences ? { stop: request.stopSequences } : {}),
        ...(tools && tools.length > 0 ? { tools } : {}),
        ...(toolChoiceParam ? { tool_choice: toolChoiceParam } : {}),
        ...thinkingParams,
      };

      // system prompt 作为首条 system 消息插入
      if (request.systemPrompt) {
        params.messages = [
          { role: "system" as const, content: request.systemPrompt },
          ...params.messages,
        ];
      }

      let frameSeq = 0;
      const nextSeq = (): number => frameSeq++;
      let responseId: string | undefined;

      yield { type: "message_start", frameSeq: nextSeq() };

      let stopReason: StopReason = "end_turn";
      let rawStopReason: NonNullable<StreamMessageEnd["rawStopReason"]> = "incomplete";
      let receivedFinishReason = false;
      const activeToolCalls = new Map<number, {
        id?: string; name?: string; pending: string; started: boolean; hasArguments: boolean;
      }>();
      let incompleteCall = false;

      let inThinking = false;
      let responseStreamStarted = false;

      const delivery = newDelivery();
      try {
        const stream = await withDelivery(delivery, async () => (await connect()).chat.completions.create(params, {
          signal: request.abortSignal ?? undefined,
        }));
        responseStreamStarted = true;

        for await (const chunk of iterateWithAbort(stream, request.abortSignal)) {
          if (chunk.usage && Object.keys(chunk.usage).length) {
            const usage = parseOpenAICompatibleUsage(chunk.usage, provider.quirks.usageDialect);
            meter.observe(usage, isAuthoritativeOpenAICompatibleUsage(chunk.usage, usage));
          }
          if (typeof chunk.id === "string" && chunk.id.length > 0) {
            if (responseId && responseId !== chunk.id) throw new Error("Conflicting chat response identity.");
            responseId = chunk.id;
          }
          const choice = chunk.choices?.[0];
          if (chunk.choices?.length && (chunk.choices.length !== 1 || !choice ||
              (choice.index !== undefined && choice.index !== 0))) {
            throw new Error("Conflicting chat completion choices.");
          }

          // Usage-only trailers have no choice. A second choice after finish
          // cannot turn an incomplete response into a completed one.
          if (!choice) continue;
          if (receivedFinishReason) throw new Error("Conflicting chat completion after finish_reason.");

          const delta = choice.delta;

          const reasoningDelta = (delta as DeepSeekChatDeltaExtension | undefined)
            ?.reasoning_content;
          if (reasoningDelta) {
            if (!inThinking) {
              yield { type: "thinking_block_start", frameSeq: nextSeq() };
              inThinking = true;
            }
            yield { type: "thinking_delta", thinking: reasoningDelta, frameSeq: nextSeq() };
          }

          if (delta?.content) {
            if (inThinking) {
              yield {
                type: "thinking_block_end",
                protocolState: buildThinkingProtocolState(provenance, request.model),
                frameSeq: nextSeq(),
              };
              inThinking = false;
            }
            yield { type: "text_delta", text: delta.content, frameSeq: nextSeq() };
          }

          if (delta?.tool_calls) {
            if (inThinking) {
              yield {
                type: "thinking_block_end",
                protocolState: buildThinkingProtocolState(provenance, request.model),
                frameSeq: nextSeq(),
              };
              inThinking = false;
            }
            for (const tc of delta.tool_calls) {
              const sourceIndex = tc.index;
              if (!isTokenCount(sourceIndex)) {
                incompleteCall = true;
                continue;
              }
              const active = activeToolCalls.get(sourceIndex) ?? {
                id: undefined, name: undefined, started: false, pending: "", hasArguments: false,
              };
              activeToolCalls.set(sourceIndex, active);
              if ((tc.id && (typeof tc.id !== "string" || (active.id && active.id !== tc.id))) ||
                  (tc.function?.name && (typeof tc.function.name !== "string" ||
                    (active.name && active.name !== tc.function.name))) ||
                  (tc.function?.arguments != null && typeof tc.function.arguments !== "string") ||
                  (tc.type !== undefined && tc.type !== "function")) {
                incompleteCall = true;
                continue;
              }
              active.id ||= tc.id;
              active.name ||= tc.function?.name;
              active.pending += tc.function?.arguments ?? "";
              if (!active.id || !active.name) continue;
              if (!active.started) {
                active.started = true;
                yield { type: "tool_call_start", id: active.id, name: active.name, sourceIndex, frameSeq: nextSeq() };
              }
              if (active.pending) {
                active.hasArguments = true;
                yield { type: "tool_call_delta", id: active.id, argsFragment: active.pending,
                  sourceIndex, frameSeq: nextSeq() };
                active.pending = "";
              }
            }
          }

          if (choice.finish_reason) {
            receivedFinishReason = true;
            if (inThinking) {
              yield {
                type: "thinking_block_end",
                protocolState: buildThinkingProtocolState(provenance, request.model),
                frameSeq: nextSeq(),
              };
              inThinking = false;
            }
            for (const [sourceIndex, active] of [...activeToolCalls].sort(([a], [b]) => a - b)) {
              if (!active.started || !active.hasArguments) {
                incompleteCall = true;
                continue;
              }
              yield { type: "tool_call_end", id: active.id!, sourceIndex, frameSeq: nextSeq() };
            }
            activeToolCalls.clear();

            stopReason = mapFinishReason(choice.finish_reason);
            rawStopReason = mapRawFinishReason(choice.finish_reason);
          }
        }
        if (request.abortSignal?.aborted) {
          yield {
            type: "error",
            frameSeq: nextSeq(),
            error: normalizeAdapterError(
              new DOMException("The operation was aborted.", "AbortError"),
              delivery,
              boundSecrets,
            ),
          };
          return;
        }
        if (incompleteCall) throw new Error("Incomplete chat tool call identity or arguments.");
        if (!receivedFinishReason || activeToolCalls.size > 0 || inThinking) {
          const reason = !receivedFinishReason
            ? "未收到协议终止标记（finish_reason）"
            : activeToolCalls.size > 0
              ? `存在 ${activeToolCalls.size} 个未闭合的 tool_call`
              : "存在未闭合的 thinking 块";
          yield {
            type: "error",
            frameSeq: nextSeq(),
            error: markResponseStreamInterrupted(
              normalizeAdapterError(
                new Error(`OpenAI Compatible stream_incomplete: ${reason}`),
                delivery,
                boundSecrets,
              ),
            ),
          };
          return;
        }
      } catch (err) {
        const normalized = normalizeAdapterError(err, delivery, boundSecrets);
        if (responseStreamStarted && !request.abortSignal?.aborted) {
          markResponseStreamInterrupted(normalized);
        }
        yield {
          type: "error",
          frameSeq: nextSeq(),
          error: normalized,
        };
        return;
      }

      yield {
        type: "message_end",
        stopReason,
        rawStopReason,
        usage: meter.usage,
        usageAuthoritative: meter.current?.authoritative ?? false,
        ...(responseId ? { responseId } : {}),
        frameSeq: nextSeq(),
      };
        })(),
        request.includeStreamMetadata === true, meter,
      );
    },
  };
}

// ─── 消息格式转换 ───

/**
 * 将内部消息格式转为 OpenAI SDK 格式。
 *
 * 关键差异：我们的 tool_result 在 user 消息的 content 中，
 * OpenAI 格式需要独立的 { role: "tool" } 消息。
 */
function convertMessages(
  messages: Message[],
  provenance: AdapterProvenance,
  allowReasoningReplay: boolean,
): OpenAI.ChatCompletionMessageParam[] {
  const result: OpenAI.ChatCompletionMessageParam[] = [];

  for (const msg of messages) {
    if (msg.role === "assistant") {
      result.push(convertAssistantMessage(msg, provenance, allowReasoningReplay));
    } else {
      // user 消息可能包含 tool_result 和/或普通用户内容；含文件材料描述的连续文本块按原拼接语义折叠
      const normalizedBlocks = coalesceUserMaterialTextBlocks(msg.content);
      const toolResults = normalizedBlocks.filter(
        (b): b is Extract<ContentBlock, { type: "tool_result" }> => b.type === "tool_result",
      );
      const userContentBlocks = normalizedBlocks.filter(
        (
          b,
        ): b is Extract<ContentBlock, { type: "text" | "image" }> =>
          b.type === "text" || b.type === "image",
      );

      if (toolResults.length > 0) {
        // tool_result → 每个转为独立的 { role: "tool" } 消息
        for (const tr of toolResults) {
          result.push({
            role: "tool" as const,
            tool_call_id: tr.toolUseId,
            content: tr.content,
          });
        }
        // 如果还有用户内容块，作为额外的 user 消息，并保留原始块顺序
        if (userContentBlocks.length > 0) {
          result.push({
            role: "user",
            content: convertUserContent(userContentBlocks),
          });
        }
      } else {
        result.push({
          role: "user",
          content: convertUserContent(userContentBlocks),
        });
      }
    }
  }

  return result;
}

function convertUserContent(
  blocks: readonly Extract<ContentBlock, { type: "text" | "image" }>[],
): OpenAI.ChatCompletionUserMessageParam["content"] {
  const hasImage = blocks.some((block) => block.type === "image");
  if (!hasImage) {
    return blocks
      .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join("\n") || "";
  }

  const parts: NonNullable<
    Exclude<OpenAI.ChatCompletionUserMessageParam["content"], string>
  > = [];
  for (const block of blocks) {
    switch (block.type) {
      case "text":
        if (block.text.length > 0) {
          parts.push({ type: "text", text: block.text });
        }
        break;
      case "image":
        parts.push({
          type: "image_url",
          image_url: {
            url:
              block.source.type === "url"
                ? block.source.url
                : `data:${block.source.mediaType};base64,${block.source.data}`,
          },
        });
        break;
    }
  }
  return parts;
}

function convertAssistantMessage(
  msg: Message,
  provenance: AdapterProvenance,
  allowReasoningReplay: boolean,
): DeepSeekAssistantMessage {
  const content = msg.content;

  const textParts = content
    .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
    .map((b) => b.text)
    .join("");

  // 设计 §2.3：仅当目标连接方言支持 reasoning_content 且思考块经非秘密来源身份核对为同来源时才发送；
  // 跨连接、同连接改址、跨协议、来源不明旧记录或保守聚合端一律省略该私有字段，不盲目外传。
  const thinkingParts = allowReasoningReplay
    ? content
        .filter(
          (b): b is Extract<ContentBlock, { type: "thinking" }> =>
            b.type === "thinking" &&
            isSameTrustedThinkingSource(b.protocolState, provenance),
        )
        .map((b) => b.thinking)
        .join("")
    : "";

  const toolUses = content.filter(
    (b): b is Extract<ContentBlock, { type: "tool_use" }> => b.type === "tool_use",
  );

  const result: DeepSeekAssistantMessage = {
    role: "assistant",
    content: textParts || null,
  };

  if (thinkingParts) {
    result.reasoning_content = thinkingParts;
  }

  if (toolUses.length > 0) {
    result.tool_calls = toolUses.map((tc) => ({
      id: tc.id,
      type: "function" as const,
      function: {
        name: tc.name,
        arguments: JSON.stringify(tc.input),
      },
    }));
  }

  return result;
}

// ─── 工具格式转换 ───

function convertTools(tools: ToolSpec[]): OpenAI.ChatCompletionTool[] {
  return tools.map((tool) => ({
    type: "function" as const,
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema as unknown as Record<string, unknown>,
    },
  }));
}

// ─── 辅助函数 ───

function mapFinishReason(reason: string): StopReason {
  switch (reason) {
    case "stop":
      return "end_turn";
    case "tool_calls":
    case "function_call":
      return "tool_use";
    case "length":
      return "max_tokens";
    case "content_filter":
      return "end_turn";
    default:
      return "end_turn";
  }
}

function mapRawFinishReason(
  reason: string,
): NonNullable<StreamMessageEnd["rawStopReason"]> {
  switch (reason) {
    case "stop":
      return "end_turn";
    case "tool_calls":
    case "function_call":
      return "tool_use";
    case "length":
      return "max_tokens";
    case "content_filter":
      return "content_filter";
    default:
      return "incomplete";
  }
}

function isAuthoritativeOpenAICompatibleUsage(raw: unknown, usage: TokenUsage): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return false;
  }
  const u = raw as Record<string, unknown>;
  const hasOutput = isTokenCount(u["completion_tokens"]);
  const hasInput =
    isTokenCount(u["prompt_tokens"]) ||
    (isTokenCount(u["prompt_cache_hit_tokens"]) &&
      isTokenCount(u["prompt_cache_miss_tokens"]));
  return hasInput && hasOutput &&
    (u.total_tokens === undefined || u.total_tokens === usage.inputTokens + usage.outputTokens) &&
    !(isTokenCount(u.prompt_cache_hit_tokens) && isTokenCount(u.prompt_cache_miss_tokens) &&
      u.prompt_cache_hit_tokens + u.prompt_cache_miss_tokens !== usage.inputTokens);
}

function buildMaxTokensParam(
  field: "max_tokens" | "max_completion_tokens",
  value: number,
): Record<string, number> {
  return { [field]: value };
}
