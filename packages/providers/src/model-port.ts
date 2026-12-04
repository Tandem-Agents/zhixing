/**
 * Adapter bridging `@zhixing-ai/core` `LLMProvider` (all 4 controlled protocols)
 * into `@zhixing-ai/agent-engine`'s narrow `ModelPort`.
 */

import {
  CapabilityMismatchError,
  normalizeJsonSchemaDeterministically,
  type ContentAddressedMediaRef,
  type InlineToolDelta,
  type InputModality,
  type InputPart,
  type JsonSchemaObject,
  type ModelOrigin,
  type ModelPort,
  type ModelStreamFrame,
  type ModelStreamRequest,
  type ModelTargetDescriptor,
  type NormalizedTokenUsage,
  type ProjectedModelMessage,
  type ProjectedToolDeclaration,
  type ReasoningBlock,
} from "@zhixing-ai/agent-engine";
import {
  getTotalInputTokens,
  type ChatRequest,
  type ContentBlock,
  type JsonSchema,
  type LLMProvider,
  type Message,
  type ModelAdapterId,
  type TextProtocolState,
  type ThinkingConfig,
  type ThinkingProtocolState,
  type TokenUsage,
  type ToolSpec,
} from "@zhixing-ai/core";
import {
  classifyProviderError,
  getRecoveryStrategy,
  isResponseStreamInterrupted,
  providerRequestNeverSent,
} from "@zhixing-ai/core/resilience";
import { extractRetryAfterMs } from "./adapters/protocol-helpers.js";

const STATEFUL_CONTINUATION_PROTOCOLS = new Set<string>([
  "openai-responses",
  "google-interactions",
]);

const VALID_CORE_PROTOCOLS = new Set<ModelAdapterId>([
  "openai-compatible",
  "openai-responses",
  "anthropic-messages",
  "google-interactions",
]);

export interface CreateProviderModelPortOptions {
  /** Optional default thinking configuration injected into outgoing ChatRequest. */
  readonly thinking?: ThinkingConfig;
}

/**
 * Wrap any `@zhixing-ai/core` `LLMProvider` into an `@zhixing-ai/agent-engine` `ModelPort`.
 */
export function createProviderModelPort(
  provider: LLMProvider,
  options: CreateProviderModelPortOptions = {},
): ModelPort {
  return {
    canContinue(prevOrigin: ModelOrigin, nextTarget: ModelTargetDescriptor): boolean {
      if (!STATEFUL_CONTINUATION_PROTOCOLS.has(nextTarget.protocol)) {
        return false;
      }
      return (
        prevOrigin.protocol === nextTarget.protocol &&
        prevOrigin.provider === nextTarget.provider &&
        prevOrigin.endpoint === nextTarget.endpoint &&
        prevOrigin.authDomain === nextTarget.authDomain &&
        prevOrigin.model === nextTarget.model
      );
    },

    normalizeToolSchema(schema: JsonSchemaObject): JsonSchemaObject {
      return normalizeJsonSchemaDeterministically(schema);
    },

    supportsModality(
      modality: InputModality,
      media: ContentAddressedMediaRef,
      target: ModelTargetDescriptor,
    ): boolean {
      if (modality !== "image") {
        return false;
      }
      if (media.inlineDataBase64) {
        return true;
      }
      if (media.url && target.protocol !== "anthropic-messages") {
        return true;
      }
      return false;
    },

    async *stream(request: ModelStreamRequest): AsyncIterable<ModelStreamFrame> {
      const chatRequest = buildChatRequest(provider, request, options.thinking);
      const sourceIndexByCallId = new Map<string, number>();
      let nextSourceIndex = 0;
      let thinkingBuffer = "";

      try {
        for await (const event of provider.chat(chatRequest)) {
          switch (event.type) {
            case "message_start": {
              yield {
                type: "turn_start",
                ...(event.frameSeq !== undefined ? { frameSeq: event.frameSeq } : {}),
                ...(event.messageId ? { responseId: event.messageId } : {}),
              };
              break;
            }
            case "thinking_block_start": {
              thinkingBuffer = "";
              yield {
                type: "reasoning_start",
                ...(event.frameSeq !== undefined ? { frameSeq: event.frameSeq } : {}),
              };
              break;
            }
            case "thinking_delta": {
              thinkingBuffer += event.thinking;
              yield {
                type: "reasoning_delta",
                ...(event.frameSeq !== undefined ? { frameSeq: event.frameSeq } : {}),
                text: event.thinking,
              };
              break;
            }
            case "thinking_block_end": {
              const signature = event.signature ?? event.protocolState?.signature;
              const block: ReasoningBlock = {
                type: "reasoning",
                origin: {
                  provider: request.target.provider,
                  endpoint: request.target.endpoint,
                  authDomain: request.target.authDomain,
                  protocol: request.target.protocol,
                  model: request.target.model,
                },
                ...(thinkingBuffer.length > 0 ? { summaryText: thinkingBuffer } : {}),
                ...(signature ? { signature } : {}),
                ...(event.protocolState?.encryptedContent
                  ? { encryptedContent: event.protocolState.encryptedContent }
                  : {}),
                ...(event.protocolState?.opaqueStep
                  ? { opaqueStep: event.protocolState.opaqueStep }
                  : {}),
              };
              thinkingBuffer = "";
              yield {
                type: "reasoning_end",
                ...(event.frameSeq !== undefined ? { frameSeq: event.frameSeq } : {}),
                block,
              };
              break;
            }
            case "text_delta": {
              yield {
                type: "text_delta",
                ...(event.frameSeq !== undefined ? { frameSeq: event.frameSeq } : {}),
                text: event.text,
                ...(event.blockId ? { blockId: event.blockId } : {}),
                ...(event.protocolState?.phase ? { phase: event.protocolState.phase } : {}),
                ...(event.protocolState?.itemId ? { itemId: event.protocolState.itemId } : {}),
              };
              break;
            }
            case "tool_call_start": {
              const sourceIndex = event.sourceIndex ?? nextSourceIndex++;
              sourceIndexByCallId.set(event.id, sourceIndex);
              if (sourceIndex >= nextSourceIndex) {
                nextSourceIndex = sourceIndex + 1;
              }
              yield {
                type: "tool_call_start",
                ...(event.frameSeq !== undefined ? { frameSeq: event.frameSeq } : {}),
                sourceIndex,
                providerCallId: event.id,
                name: event.name,
              };
              break;
            }
            case "tool_call_delta": {
              let sourceIndex = event.sourceIndex ?? sourceIndexByCallId.get(event.id);
              if (sourceIndex === undefined) {
                sourceIndex = nextSourceIndex++;
                sourceIndexByCallId.set(event.id, sourceIndex);
              }
              yield {
                type: "tool_call_delta",
                ...(event.frameSeq !== undefined ? { frameSeq: event.frameSeq } : {}),
                sourceIndex,
                providerCallId: event.id,
                argsFragment: event.argsFragment,
              };
              break;
            }
            case "tool_call_end": {
              const sourceIndex =
                event.sourceIndex ?? sourceIndexByCallId.get(event.id) ?? nextSourceIndex++;
              yield {
                type: "tool_call_end",
                ...(event.frameSeq !== undefined ? { frameSeq: event.frameSeq } : {}),
                sourceIndex,
                providerCallId: event.id,
              };
              break;
            }
            case "message_end": {
              yield {
                type: "turn_end",
                ...(event.frameSeq !== undefined ? { frameSeq: event.frameSeq } : {}),
                stopReason: event.rawStopReason ?? event.stopReason,
                usage: normalizeUsage(event.usage, event.usageAuthoritative),
                ...(event.responseId ? { responseId: event.responseId } : {}),
              };
              break;
            }
            case "error": {
              yield toStreamErrorFrame(event.error, event.frameSeq);
              break;
            }
          }
        }
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        yield toStreamErrorFrame(error, undefined);
      }
    },
  };
}

function buildChatRequest(
  provider: LLMProvider,
  request: ModelStreamRequest,
  thinking?: ThinkingConfig,
): ChatRequest {
  const messages = projectMessagesToCore(provider, request.messages, request.target);
  const tools = request.tools.map(toCoreToolSpec);
  const inlineToolDeltas = request.inlineToolDeltas?.map(toCoreInlineToolDelta);

  return {
    model: request.target.model,
    ...(request.systemPrompt !== undefined ? { systemPrompt: request.systemPrompt } : {}),
    messages,
    ...(tools.length > 0 ? { tools } : {}),
    ...(request.toolChoice !== undefined ? { toolChoice: request.toolChoice } : {}),
    maxTokens: request.maxOutputTokens,
    ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    ...(request.stopSequences ? { stopSequences: [...request.stopSequences] } : {}),
    abortSignal: request.abortSignal,
    ...(thinking ? { thinking } : {}),
    ...(request.continuationToken ? { previousResponseId: request.continuationToken.responseId } : {}),
    ...(request.target.supportsInlineToolBlocks ? { enableInlineToolBlocks: true } : {}),
    ...(inlineToolDeltas && inlineToolDeltas.length > 0 ? { inlineToolDeltas } : {}),
    includeStreamMetadata: true,
  };
}

function toCoreToolSpec(decl: ProjectedToolDeclaration): ToolSpec {
  return {
    name: decl.name,
    description: decl.description ?? "",
    inputSchema: normalizeJsonSchemaDeterministically(decl.schema) as unknown as JsonSchema,
    ...(decl.deferLoading ? { deferLoading: true } : {}),
  };
}

function toCoreInlineToolDelta(
  delta: InlineToolDelta,
): { readonly action: "add"; readonly tool: ToolSpec } | { readonly action: "remove"; readonly name: string } {
  if (delta.action === "remove") {
    return { action: "remove", name: delta.name };
  }
  return { action: "add", tool: toCoreToolSpec(delta.tool) };
}

function projectMessagesToCore(
  provider: LLMProvider,
  messages: readonly ProjectedModelMessage[],
  target: ModelTargetDescriptor,
): Message[] {
  const out: Message[] = [];
  const providerConnectionId = provider.sourceConnectionId ?? provider.id;
  const providerOriginKey = provider.sourceOriginKey ?? target.endpoint;

  for (const msg of messages) {
    const blocks: ContentBlock[] = [];

    for (const block of msg.blocks) {
      if (block.type === "text") {
        let protocolState: TextProtocolState | undefined;
        if (
          (block.phase !== undefined || block.itemId !== undefined) &&
          target.protocol === "openai-responses" &&
          block.origin?.protocol === "openai-responses"
        ) {
          protocolState = {
            protocol: "openai-responses",
            sourceConnectionId: providerConnectionId,
            sourceOriginKey: providerOriginKey,
            sourceModel: block.origin.model,
            ...(block.phase ? { phase: block.phase } : {}),
            ...(block.itemId ? { itemId: block.itemId } : {}),
          };
        }
        blocks.push({
          type: "text",
          text: block.text,
          ...(protocolState ? { protocolState } : {}),
        });
      } else if (block.type === "media") {
        blocks.push(projectMediaToContentBlock(block, target));
      } else if (block.type === "reasoning") {
        const protocol = VALID_CORE_PROTOCOLS.has(block.origin.protocol as ModelAdapterId)
          ? (block.origin.protocol as ModelAdapterId)
          : provider.protocol;
        let protocolState: ThinkingProtocolState | undefined;
        if (protocol) {
          protocolState = {
            protocol,
            sourceConnectionId: providerConnectionId,
            sourceOriginKey: providerOriginKey,
            sourceModel: block.origin.model,
            payloadVersion: 1,
            ...(block.signature ? { signature: block.signature } : {}),
            ...(block.encryptedContent ? { encryptedContent: block.encryptedContent } : {}),
            ...(block.opaqueStep ? { opaqueStep: block.opaqueStep } : {}),
          };
        }
        blocks.push({
          type: "thinking",
          thinking: block.summaryText ?? "",
          ...(block.signature ? { signature: block.signature } : {}),
          ...(protocolState ? { protocolState } : {}),
        });
      } else if (block.type === "tool_call") {
        blocks.push({
          type: "tool_use",
          id: block.providerCallId,
          name: block.name,
          input: { ...block.args },
        });
      } else if (block.type === "tool_result") {
        const { textContent, trailingBlocks } = flattenToolResultParts(block.content, target);
        blocks.push({
          type: "tool_result",
          toolUseId: block.toolCallId,
          content: textContent,
          ...(block.isError ? { isError: true } : {}),
        });
        blocks.push(...trailingBlocks);
      }
    }

    if (blocks.length === 0) continue;

    // Coalesce adjacent same-role user messages so parallel tool_results and tail context_deltas
    // form a single valid user turn across Anthropic, OpenAI, and Google protocols.
    const prev = out[out.length - 1];
    if (msg.role === "user" && prev && prev.role === "user") {
      prev.content.push(...blocks);
    } else {
      out.push({ role: msg.role, content: blocks });
    }
  }

  return out;
}

function projectMediaToContentBlock(
  part: Extract<InputPart, { readonly type: "media" }>,
  target: ModelTargetDescriptor,
): ContentBlock {
  if (part.modality === "image") {
    if (part.media.inlineDataBase64) {
      return {
        type: "image",
        source: {
          type: "base64",
          mediaType: part.media.mediaType,
          data: part.media.inlineDataBase64,
        },
      };
    }
    if (part.media.url && target.protocol !== "anthropic-messages") {
      return {
        type: "image",
        source: {
          type: "url",
          url: part.media.url,
        },
      };
    }
  }
  throw new CapabilityMismatchError(
    part.modality,
    target.model,
    `Provider transport "${target.protocol}" cannot wire-encode media modality "${part.modality}" (mediaId=${part.media.mediaId}); refusing to degrade into synthetic text.`,
  );
}

function flattenToolResultParts(
  parts: readonly InputPart[],
  target: ModelTargetDescriptor,
): {
  readonly textContent: string;
  readonly trailingBlocks: ContentBlock[];
} {
  const texts: string[] = [];
  const trailingBlocks: ContentBlock[] = [];
  for (const part of parts) {
    if (part.type === "text") {
      texts.push(part.text);
    } else {
      trailingBlocks.push(projectMediaToContentBlock(part, target));
    }
  }
  return {
    textContent: texts.join("\n"),
    trailingBlocks,
  };
}

function normalizeUsage(
  usage: TokenUsage,
  usageAuthoritative?: boolean,
): NormalizedTokenUsage {
  const totalInputTokens = getTotalInputTokens(usage);
  const cacheReadTokens = usage.cacheReadTokens ?? 0;
  const cacheWriteTokens = usage.cacheWriteTokens ?? 0;
  const uncachedInputTokens = Math.max(0, totalInputTokens - cacheReadTokens - cacheWriteTokens);
  const authoritative =
    usageAuthoritative !== undefined
      ? usageAuthoritative
      : totalInputTokens > 0 || usage.outputTokens > 0;
  return {
    totalInputTokens,
    uncachedInputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens: usage.outputTokens,
    authoritative,
  };
}

function toStreamErrorFrame(
  error: Error,
  frameSeq: number | undefined,
): Extract<ModelStreamFrame, { readonly type: "stream_error" }> {
  const errorType = classifyProviderError(error);
  const strategy = getRecoveryStrategy(errorType);
  const streamInterrupted = isResponseStreamInterrupted(error);
  const undelivered = providerRequestNeverSent(error);
  const retryAfterMs = extractRetryAfterMs(error);
  const statusRaw = (error as { status?: unknown }).status;
  const status =
    typeof statusRaw === "number" && Number.isInteger(statusRaw) && statusRaw >= 100 && statusRaw <= 599
      ? statusRaw
      : undefined;
  const codeRaw = (error as { code?: unknown }).code;
  const isContextOverflow =
    errorType === "context_overflow" ||
    codeRaw === "context_length_exceeded" ||
    /context_length_exceeded|maximum context length|prompt is too long|too many tokens|exceeds the context window/iu.test(
      error.message,
    );

  return {
    type: "stream_error",
    ...(frameSeq !== undefined ? { frameSeq } : {}),
    error,
    ...(status !== undefined ? { status } : {}),
    retryable: strategy.action === "retry" && !streamInterrupted && !isContextOverflow,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    contextOverflow: isContextOverflow,
    undelivered,
    streamInterrupted,
  };
}
