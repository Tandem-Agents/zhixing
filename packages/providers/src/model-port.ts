/**
 * Adapter bridging `@zhixing-ai/core` `LLMProvider` (all 4 controlled protocols)
 * into `@zhixing-ai/agent-engine`'s narrow `ModelPort`.
 */

import { chatInputUpperBound, copyChatRequest, ModelResponse, modelReading, modelStopReason, resolveManualThinkingBudgetConstraint, resolveModelInputCapabilities } from "@zhixing-ai/core/types";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  CapabilityMismatchError,
  isSameReasoningOrigin,
  pickModelOrigin,
  type ContentAddressedMediaRef,
  type InlineToolDelta,
  type InputModality,
  type InputPart,
  type ModelOrigin,
  type ModelPort,
  type PreparedModelInput,
  type ModelStreamFrame,
  type ModelStreamRequest,
  type ModelTargetDescriptor,
  type ProjectedModelMessage,
  type ProjectedToolDeclaration,
  type ReasoningBlock,
} from "@zhixing-ai/agent-engine/contracts";
import {
  type ChatRequest,
  type ContentBlock,
  type JsonSchema,
  type LLMProvider,
  type Message,
  type TextProtocolState,
  type ThinkingConfig,
  type ThinkingProtocolState,
  type ToolSpec,
} from "@zhixing-ai/core";
import {
  classifyProviderError,
  getRecoveryStrategy,
  isResponseStreamInterrupted,
  providerRequestNeverSent,
} from "@zhixing-ai/core/resilience";
import { extractRetryAfterMs } from "./adapters/protocol-helpers.js";
import { computeSourceOriginKey } from "./resolve.js";

const STATEFUL_CONTINUATION_PROTOCOLS = new Set<string>([
  "openai-responses",
  "google-interactions",
]);

export interface CreateProviderModelPortOptions {
  /** Optional default thinking configuration injected into outgoing ChatRequest. */
  readonly thinking?: ThinkingConfig;
  readonly beforeSend?: (request: ChatRequest) => Promise<void>;
  /** Host-owned full view. The measured projection is reused verbatim at dispatch. */
  readonly project?: (input: ChatRequest, summary?: string) => ChatRequest;
}

/**
 * Wrap any `@zhixing-ai/core` `LLMProvider` into an `@zhixing-ai/agent-engine` `ModelPort`.
 */
export function createProviderModelPort(
  provider: LLMProvider,
  options: CreateProviderModelPortOptions = {},
): ModelPort {
  const { protocol, sourceConnectionId = provider.id, sourceOriginKey, sourceAuthDomain } = provider;
  const chat = provider.chat.bind(provider);
  const canSendImage = (target: ModelTargetDescriptor, hasImageUrl: boolean): boolean => resolveModelInputCapabilities({
    model: target.model, providerModels: provider.models, overrides: provider.modelInputCapabilities,
    protocol: target.protocol, admittedImages: target.supportedModalities?.includes("image") === true, hasImageUrl,
  }).images;
  const matchesRoute = (target: ModelOrigin): boolean =>
    target.provider === sourceConnectionId && target.protocol === protocol &&
    (sourceAuthDomain === undefined || sourceAuthDomain === target.authDomain) &&
    sourceOriginKey === computeSourceOriginKey(target.endpoint, target.protocol);
  const canContinue = (origin: ModelOrigin, target: ModelTargetDescriptor): boolean =>
    STATEFUL_CONTINUATION_PROTOCOLS.has(target.protocol) && matchesRoute(target) && isSameReasoningOrigin(origin, target);

  const { project } = options;
  // The local symbol prevents a different adapter (including a child port)
  // from accepting a view measured for this connection.
  const view = Symbol("measured chat");
  type MeasuredChat = PreparedModelInput & {
    readonly [view]: { readonly full: ChatRequest; readonly cut: number; readonly attemptId: string };
  };
  const sendView = (request: ModelStreamRequest): ChatRequest => {
    const { target, continuationToken } = request;
    const verified = matchesRoute(target);
    // Legacy providers without route metadata can still serve plain messages.
    // A suffix on its own must never be sent to an unverified connection.
    if ((sourceOriginKey !== undefined && !verified) ||
        target.provider !== sourceConnectionId || (protocol !== undefined && protocol !== target.protocol) ||
        (continuationToken && (!continuationToken.prefixDigest || !canContinue(continuationToken.origin, target)))) {
      throw new Error("Model connection cannot serve the frozen target or continuation.");
    }
    const measured = (request.preparedInput as MeasuredChat | undefined)?.[view];
    if (project && (!measured || measured.attemptId !== request.attemptId ||
        request.maxOutputTokens > measured.full.maxTokens! ||
      request.maxOutputTokens < (request.preparedInput?.minOutputTokens ?? 1) || (continuationToken && !measured.cut))) {
      throw new Error("The request has no matching measured send view.");
    }
    return measured ? {
      ...measured.full, maxTokens: request.maxOutputTokens, abortSignal: request.abortSignal,
      ...(continuationToken && {
        messages: measured.full.messages.slice(measured.cut),
        previousResponseId: continuationToken.responseId, invalidatedPrefixBeforeIndex: undefined,
      }),
    } : buildChatRequest(request, verified ? protocol : undefined, options.thinking, sourceAuthDomain);
  };
  const { beforeSend } = options;
  return {
    canContinue,
    ...(beforeSend && { async beforeStream(request: ModelStreamRequest) {
      await beforeSend(copyChatRequest(sendView(request)));
    } }),
    ...(project && { countInputTokensUpperBound(request): MeasuredChat {
      const { target, continuationToken: prior } = request;
      const source = buildChatRequest({ ...request, continuationToken: undefined, abortSignal: new AbortController().signal },
        matchesRoute(target) ? protocol : undefined, options.thinking, sourceAuthDomain);
      const assistant = prior && request.messages[prior.projectedItemCount - 1];
      const expected = assistant?.role === "assistant" ? projectMessagesToCore([assistant], target, protocol, sourceAuthDomain)[0] : undefined;
      const { abortSignal: _signal, previousResponseId: _id, ...projected } =
        project(source, request.messages[0]?.compactionSummary);
      const full = { ...structuredClone(projected), maxTokens: projected.maxTokens ?? request.maxOutputTokens };
      if (full.model !== target.model) throw new Error("A send view cannot replace its model.");
      const { messages } = full;
      // A host projection may add context not present in the canonical items.
      for (const message of messages) for (const block of message.content) {
        if (block.type === "image" && !canSendImage(target, block.source.type === "url"))
          throw new CapabilityMismatchError("image", target.model, "The receiving model cannot accept the projected image.");
      }
      const tokenUpperBound = chatInputUpperBound(full, target.contextWindow);
      const minOutputTokens = 1 + (resolveManualThinkingBudgetConstraint(protocol, full.model, full.thinking) ?? 0);

      // Canonical item offsets do not survive summary replacement, role coalescing
      // or an injected context. Locate the prior answer in the actual full view.
      const stateful = canContinue(target, target);
      const at = messages.findLastIndex(m => m.role === "assistant");
      const cut = stateful && expected && prior?.inputDigest && canContinue(prior.origin, target) &&
        at >= (full.invalidatedPrefixBeforeIndex ?? 0) && at + 1 < messages.length &&
        isDeepStrictEqual(messages[at], expected) && prior.inputDigest === inputDigest(full, at) ? at + 1 : 0;
      return {
        tokenUpperBound, minOutputTokens, canContinue: cut > 0, maxOutputTokens: full.maxTokens,
        ...(stateful && { inputDigest: inputDigest(full, messages.length) }),
        [view]: { full, cut, attemptId: request.attemptId },
      };
    } }),

    supportsModality(
      modality: InputModality,
      media: ContentAddressedMediaRef,
      target: ModelTargetDescriptor,
    ): boolean {
      return modality === "image" && (media.inlineDataBase64 ? canSendImage(target, false) :
        !!media.url && canSendImage(target, true));
    },

    async *stream(request: ModelStreamRequest): AsyncIterable<ModelStreamFrame> {
      const { target } = request;
      const verified = matchesRoute(target);
      let chatRequest: ChatRequest;
      try { chatRequest = sendView(request); }
      catch (error) {
        yield { type: "stream_error", undelivered: true, retryable: false,
          error: error instanceof Error ? error : new Error(String(error)) };
        return;
      }
      // Plain providers cannot contribute private state or continuation IDs.
      // Check the original boundaries before projecting those fields away.
      const plain = verified ? undefined : new ModelResponse();
      const sourceIndexByCallId = new Map<string, number>();
      let nextSourceIndex = 0;

      try {
        for await (const event of chat(chatRequest, request.observeUsage)) {
          if (plain) {
            plain.accept(event);
            if (plain.error && event.type !== "error") {
              yield { type: "stream_error", error: plain.error, retryable: false, usage: plain.reading };
              return;
            }
          }
          const { outputIndex, frameSeq } = event;
          const meta = {
            ...(frameSeq !== undefined ? { frameSeq } : {}),
            ...(outputIndex !== undefined ? { outputIndex } : {}),
          };
          if (!verified && (event.type === "thinking_block_start" || event.type === "thinking_delta" ||
            event.type === "thinking_block_end")) continue;
          if ("protocolState" in event && event.protocolState) {
            const state = event.protocolState;
            if (!verified || state.protocol !== protocol || state.sourceConnectionId !== sourceConnectionId ||
                state.sourceAuthDomain !== sourceAuthDomain || state.sourceOriginKey !== sourceOriginKey || state.sourceModel !== target.model) {
              throw new Error("Unexpected source of private model state.");
            }
          }
          switch (event.type) {
            case "usage":
              yield event;
              break;
            case "message_start": {
              yield {
                type: "turn_start",
                ...meta,
                ...(verified && event.messageId ? { responseId: event.messageId } : {}),
              };
              break;
            }
            case "thinking_block_start": {
              yield {
                type: "reasoning_start",
                ...meta,
              };
              break;
            }
            case "thinking_delta": {
              yield {
                type: "reasoning_delta",
                ...meta,
                text: event.thinking,
              };
              break;
            }
            case "thinking_block_end": {
              const signature = event.signature ?? event.protocolState?.signature;
              const block: ReasoningBlock = {
                type: "reasoning",
                origin: pickModelOrigin(target),
                ...(signature ? { signature } : {}),
                ...(event.protocolState?.encryptedContent
                  ? { encryptedContent: event.protocolState.encryptedContent }
                  : {}),
                ...(event.protocolState?.opaqueStep
                  ? { opaqueStep: event.protocolState.opaqueStep }
                  : {}),
              };
              yield {
                type: "reasoning_end",
                ...meta,
                block,
              };
              break;
            }
            case "text_delta": {
              yield {
                type: "text_delta",
                ...meta,
                text: event.text,
                ...(event.refusal && { refusal: true as const }),
                ...(event.blockId ? { blockId: event.blockId } : {}),
                ...(event.protocolState?.phase ? { phase: event.protocolState.phase } : {}),
                ...(event.protocolState?.itemId ? { itemId: event.protocolState.itemId } : {}),
              };
              break;
            }
            case "tool_call_start": {
              const sourceIndex = event.sourceIndex ?? sourceIndexByCallId.get(event.id) ?? nextSourceIndex++;
              sourceIndexByCallId.set(event.id, sourceIndex);
              if (sourceIndex >= nextSourceIndex) {
                nextSourceIndex = sourceIndex + 1;
              }
              yield {
                type: "tool_call_start",
                ...meta,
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
                ...meta,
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
                ...meta,
                sourceIndex,
                providerCallId: event.id,
              };
              break;
            }
            case "message_end": {
              yield {
                type: "turn_end",
                ...meta,
                stopReason: modelStopReason(event),
                usage: modelReading(event),
                ...(verified && event.responseId ? { responseId: event.responseId } : {}),
              };
              break;
            }
            case "error": {
              yield {
                ...toStreamErrorFrame(event.error, event.frameSeq),
                ...(event.attemptUsage && { usage: modelReading(event) }),
              };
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

function inputDigest(request: ChatRequest, count: number): string {
  const { model, systemPrompt, tools, thinking, enableInlineToolBlocks, inlineToolDeltas, invalidatedPrefixBeforeIndex } = request;
  return createHash("sha256").update(JSON.stringify({
    model, systemPrompt, tools, thinking, enableInlineToolBlocks, inlineToolDeltas, invalidatedPrefixBeforeIndex,
    messages: request.messages.slice(0, count),
  })).digest("hex");
}

function buildChatRequest(
  request: ModelStreamRequest,
  protocol: LLMProvider["protocol"],
  thinking?: ThinkingConfig,
  sourceAuthDomain?: string,
): ChatRequest {
  const messages = projectMessagesToCore(request.messages, request.target, protocol, sourceAuthDomain);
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
    inputSchema: decl.schema as unknown as JsonSchema,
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
  messages: readonly ProjectedModelMessage[],
  target: ModelTargetDescriptor,
  protocol: LLMProvider["protocol"],
  sourceAuthDomain?: string,
): Message[] {
  const out: Message[] = [];

  for (const msg of messages) {
    const blocks: ContentBlock[] = [];

    for (const block of msg.blocks) {
      if (block.type === "text") {
        let protocolState: TextProtocolState | undefined;
        if (
          (block.phase !== undefined || block.itemId !== undefined) &&
          protocol === "openai-responses" &&
          block.origin && isSameReasoningOrigin(block.origin, target)
        ) {
          protocolState = {
            protocol: "openai-responses",
            sourceConnectionId: block.origin.provider,
            ...(sourceAuthDomain && { sourceAuthDomain }),
            sourceOriginKey: computeSourceOriginKey(block.origin.endpoint, protocol),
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
        if (!protocol || !isSameReasoningOrigin(block.origin, target)) continue;
        const protocolState: ThinkingProtocolState = {
          protocol,
          sourceConnectionId: block.origin.provider,
          ...(sourceAuthDomain && { sourceAuthDomain }),
          sourceOriginKey: computeSourceOriginKey(block.origin.endpoint, protocol),
          sourceModel: block.origin.model,
          payloadVersion: 1,
          ...(block.signature ? { signature: block.signature } : {}),
          ...(block.encryptedContent ? { encryptedContent: block.encryptedContent } : {}),
          ...(block.opaqueStep ? { opaqueStep: block.opaqueStep } : {}),
        };
        blocks.push({
          type: "thinking",
          thinking: block.summaryText ?? "",
          ...(block.signature ? { signature: block.signature } : {}),
          protocolState,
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
          toolName: block.toolName,
          content: textContent,
          isError: block.isError,
        });
        blocks.push(...trailingBlocks);
      }
    }

    if (blocks.length === 0) continue;

    // Coalesce adjacent same-role user messages so parallel tool_results and tail context_deltas
    // form a single valid user turn across Anthropic, OpenAI, and Google protocols.
    const prev = out[out.length - 1];
    if (msg.role === "user" && prev?.role === "user" && prev.content[0]?.type === "tool_result" && blocks[0]?.type === "tool_result") {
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
  const isContextOverflow = status !== 429 && (
    errorType === "context_overflow" ||
    codeRaw === "context_length_exceeded" ||
    /context_length_exceeded|maximum context length|prompt is too long|too many tokens|exceeds the context window/iu.test(
      error.message,
    ));

  return {
    type: "stream_error",
    ...(frameSeq !== undefined ? { frameSeq } : {}),
    error, category: errorType,
    ...(status !== undefined ? { status } : {}),
    retryable: strategy.action === "retry" && !streamInterrupted && !isContextOverflow,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    contextOverflow: isContextOverflow,
    undelivered,
    streamInterrupted,
  };
}
