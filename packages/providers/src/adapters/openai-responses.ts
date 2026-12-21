/**
 * OpenAI Responses 协议适配器（设计 §1.1 / §2.3 / §5.6）
 *
 * 通过官方 `openai` SDK（`client.responses.create({ stream: true })`）直连 OpenAI Responses
 * 及兼容 Responses 端点，严格遵循：
 * - 无状态调用（`store: false`）+ `include: ["reasoning.encrypted_content"]`，保持客户端权威历史与 ZDR 兼容；
 * - GPT-6.2+ 将稳定 `systemPrompt` 投影为 `input` 首位 `developer` 消息（顶层 `instructions` 仅留单轮）；
 *   较早 Responses 型号沿用顶层稳定 `instructions`；
 * - 逐项保序回放同来源 `reasoning`（`id` / `summary` / `encrypted_content`）与 assistant `phase`
 *   （`commentary` / `final_answer`，缺失绝不猜造）；
 * - 跨连接、改地址、跨协议、来源不明旧记录或已知前缀代际失效（`invalidatedPrefixBeforeIndex`）的
 *   私有推理载荷诚实省略，绝不伪造保真或将加密载荷转为文本；
 * - 复用受控单跳传输 `createConnectionDeliveryFetch` 与整次调用未送达记账，不开启 SDK 内置重试。
 */

import { isDeepStrictEqual } from "node:util";
import type OpenAI from "openai";
import type {
  ChatRequest,
  ContentBlock,
  LLMProvider,
  Message,
  StopReason,
  StreamEvent,
  StreamMessageEnd,
  TextProtocolState,
  TokenUsage,
  ToolSpec,
} from "@zhixing-ai/core";
import {
  coalesceUserMaterialTextBlocks,
  isSameTrustedThinkingSource,
} from "@zhixing-ai/core";
import { markResponseStreamInterrupted } from "@zhixing-ai/core/resilience";
import type { ResolvedProvider } from "../types.js";
import {
  newDelivery,
  withDelivery,
} from "./delivery-transport.js";
import {
  AttemptMeter,
  OutputOrder,
  buildThinkingProtocolState,
  bindAdapter,
  isTokenCount,
  isSameTextProtocolSource,
  iterateWithAbort,
  normalizeAdapterError,
  validateInboundThinkingProtocolState,
  withOptionalStreamMetadata,
  withReasoning,
  type AdapterProvenance,
} from "./protocol-helpers.js";
import { buildOpenAIResponsesThinkingParam } from "./thinking-params.js";

/**
 * 判断型号是否为 GPT-6.2 及更新代际：
 * 设计 §5.6 规定 GPT-6.2+ 将可复用稳定 `systemPrompt` 置于 `input` 首位 `developer` 消息
 * 以参与前缀缓存与推理延续，顶层 `instructions` 留空（单轮生效）；较早 Responses 型号沿用顶层稳定 `instructions`。
 */
export function usesDeveloperPrefixSystemPrompt(model: string): boolean {
  const normalized = model.trim().toLowerCase();
  return /(?:^|\/)gpt-(?:6\.[2-9]\d*|6\.[1-9]\d+|[7-9](?:\.\d+)?|\d{2,}(?:\.\d+)?)(?:[-._]|$)/u.test(
    normalized,
  );
}

function conflict(): never {
  throw new Error("OpenAI Responses stream_incomplete: conflicting output events");
}

type PartKind = "output_text" | "refusal" | "summary_text" | "reasoning_text";

/** Deltas may be prefixes. Once a part is closed every later explicit
 * snapshot must agree, including the boundary between adjacent parts. */
class ResponseParts {
  private readonly parts = new Map<number, { kind: PartKind; text: string; closed: boolean }>();
  private next = 0;
  private offset = 0;
  private emitted = false;

  get hasText() { return this.emitted; }
  refused = false;

  accept(index: number, kind: PartKind, text: string, mode: "delta" | "open" | "close") {
    if (!isTokenCount(index) || typeof text !== "string") conflict();
    const prior = this.parts.get(index);
    if (prior && prior.kind !== kind) conflict();
    const value = mode === "delta" ? (prior?.text ?? "") + text : text;
    if (prior && (prior.closed ? mode !== "close" || value !== prior.text :
      mode !== "delta" && !value.startsWith(prior.text))) conflict();
    this.parts.set(index, { kind, text: value, closed: mode === "close" });
  }

  /** Only a contiguous prefix can be displayed before item completion. */
  take(final = false): string {
    let suffix = "";
    for (;;) {
      const part = this.parts.get(this.next);
      if (!part) break;
      if (part.text.length > this.offset) {
        if (part.kind === "refusal") this.refused = true;
        if (this.emitted && this.offset === 0 && (part.kind === "summary_text" || part.kind === "reasoning_text"))
          suffix += "\n\n";
        suffix += part.text.slice(this.offset);
        this.emitted = true;
      }
      if (!part.closed && !final) {
        this.offset = part.text.length;
        break;
      }
      part.closed = true;
      this.next++;
      this.offset = 0;
    }
    if (final && this.next !== this.parts.size) conflict();
    return suffix;
  }

  snapshot() {
    this.take(true);
    return Array.from({ length: this.parts.size }, (_, index) => this.parts.get(index)!);
  }
}

interface ActiveReasoningItem {
  readonly kind: "reasoning";
  id?: string;
  opening?: OpenAI.Responses.ResponseReasoningItem;
  channel?: "summary" | "content";
  readonly summary: ResponseParts;
  readonly content: ResponseParts;
}

interface ActiveMessageItem {
  readonly kind: "message";
  id?: string;
  readonly blockId: string;
  phase?: "commentary" | "final_answer";
  readonly content: ResponseParts;
}

interface ActiveFunctionCallItem {
  readonly kind: "function_call";
  id?: string;
  readonly callId: string;
  readonly name: string;
  readonly sourceIndex: number;
  streamedArgs: string;
  finalArgs?: string;
}

type ActiveOutputItem =
  | ActiveReasoningItem
  | ActiveMessageItem
  | ActiveFunctionCallItem;

export function createOpenAIResponsesProvider(
  input: ResolvedProvider,
): LLMProvider {
  const { provider, provenance, boundFetch, connectionTransport, boundSecrets } =
    bindAdapter(input, "openai-responses");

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
        apiKey: authMode === "api-key" ? provider.apiKey : "not-used",
        ...(customHeaders ? { defaultHeaders: customHeaders } : {}),
        maxRetries: 0,
        fetch: boundFetch,
      });
    });
    client.catch(() => {
      client = undefined;
    });
    return client;
  };


  return {
    id: provider.id,
    ...provenance,
    appendOnlyTurnContext: true,
    models: provider.declaredModels,
    ...(provider.modelInputCapabilities && { modelInputCapabilities: provider.modelInputCapabilities }),

    async prepare(): Promise<void> {
      await connect();
    },

    async close(): Promise<void> {
      await connectionTransport?.close();
    },

    async *chat(request: ChatRequest): AsyncGenerator<StreamEvent, void, undefined> {
      const meter = new AttemptMeter(request.includeStreamMetadata === true);
      yield* withOptionalStreamMetadata(
        (async function* (): AsyncGenerator<StreamEvent, void, undefined> {
      const developerPrefixMode = usesDeveloperPrefixSystemPrompt(request.model);
      const inputItems = convertMessagesToResponsesInput(
        request.messages,
        provenance,
        request.invalidatedPrefixBeforeIndex,
      );

      if (request.systemPrompt && developerPrefixMode) {
        inputItems.unshift({
          type: "message",
          role: "developer",
          content: request.systemPrompt,
        });
      }

      const tools =
        request.tools && request.tools.length > 0
          ? convertToolsToResponses(request.tools)
          : undefined;
      const reasoningParam = buildOpenAIResponsesThinkingParam(request.thinking);

      const toolChoiceParam =
        request.toolChoice === "none"
          ? ("none" as const)
          : request.toolChoice === "auto"
            ? ("auto" as const)
            : request.toolChoice === "any"
              ? ("required" as const)
              : request.toolChoice
                ? ({ type: "function" as const, name: request.toolChoice.name })
                : undefined;

      const params: OpenAI.Responses.ResponseCreateParamsStreaming = {
        model: request.model,
        input: inputItems,
        store: false,
        stream: true,
        ...(request.previousResponseId
          ? { previous_response_id: request.previousResponseId }
          : {}),
        ...(request.systemPrompt && !developerPrefixMode
          ? { instructions: request.systemPrompt }
          : {}),
        ...(request.thinking?.mode !== "off"
          ? { include: ["reasoning.encrypted_content"] }
          : {}),
        ...(request.maxTokens != null
          ? { max_output_tokens: request.maxTokens }
          : {}),
        ...(request.temperature != null
          ? { temperature: request.temperature }
          : {}),
        ...(tools ? { tools } : {}),
        ...(toolChoiceParam ? { tool_choice: toolChoiceParam } : {}),
        ...(reasoningParam
          ? { reasoning: reasoningParam as OpenAI.Reasoning }
          : {}),
      };

      let frameSeq = 0;
      const nextSeq = (): number => frameSeq++;
      const order = new OutputOrder<OpenAI.Responses.ResponseStreamEvent>(
        request.includeStreamMetadata ? undefined : event => event.type === "response.output_item.done",
      );
      const opened = new Map<number, string>();
      let responseId: string | undefined;

      yield { type: "message_start", frameSeq: nextSeq() };

      let stopReason: StopReason = "end_turn";
      let rawStopReason: NonNullable<StreamMessageEnd["rawStopReason"]> = "incomplete";
      let hasToolCalls = false;
      let receivedTerminalEvent = false;
      let responseStreamStarted = false;
      const activeItems = new Map<number, ActiveOutputItem>();
      const seen = new Map<number, OpenAI.Responses.ResponseStreamEvent>();
      const completed = new Map<number, OpenAI.Responses.ResponseOutputItem>();
      const itemIndices = new Map<string, number>();
      const callIds = new Set<string>();

      const verifyStatus = (item: OpenAI.Responses.ResponseOutputItem) => {
        if ("status" in item && item.status !== undefined && item.status !== "completed") conflict();
      };

      // A terminal array can omit metadata already streamed, but it cannot
      // contradict the item already closed at that output position.
      function verifyClosure(prior: OpenAI.Responses.ResponseOutputItem, item: OpenAI.Responses.ResponseOutputItem) {
        if (prior.type !== item.type || (prior.id && item.id && prior.id !== item.id)) conflict();
        if (item.type === "function_call" && (prior.type !== "function_call" || prior.name !== item.name ||
            prior.call_id !== item.call_id || prior.arguments !== item.arguments)) conflict();
        if (item.type === "reasoning" && prior.type === "reasoning" &&
            ((item.encrypted_content && item.encrypted_content !== prior.encrypted_content) ||
             (item.summary?.length && !isDeepStrictEqual(item.summary, prior.summary)) ||
             (item.content?.length && !isDeepStrictEqual(item.content, prior.content)))) conflict();
        if (item.type === "message" && prior.type === "message") {
          if ((item.phase && item.phase !== prior.phase) || (item.role && item.role !== "assistant")) conflict();
          for (const [index, part] of (item.content ?? []).entries()) {
            const recorded = prior.content[index];
            if (part.type === "output_text" ? recorded?.type !== "output_text" || part.text !== recorded.text :
              part.type !== "refusal" || recorded?.type !== "refusal" || part.refusal !== recorded.refusal) conflict();
          }
        }
      }
      const bindItem = (index: number, id?: string): void => {
        if (id === undefined) return;
        const prior = itemIndices.get(id);
        const active = activeItems.get(index);
        if ((prior !== undefined && prior !== index) || (active?.id !== undefined && active.id !== id)) conflict();
        if (typeof id !== "string" || !id) conflict();
        if (active) active.id = id;
        itemIndices.set(id, index);
      };

      const reasoningItem = (index: number, id?: string): ActiveReasoningItem => {
        const active = activeItems.get(index);
        if (active) return active.kind === "reasoning" ? active : conflict();
        const item: ActiveReasoningItem = {
          kind: "reasoning", id, summary: new ResponseParts(), content: new ResponseParts(),
        };
        activeItems.set(index, item);
        return item;
      };

      const startCall = (item: OpenAI.Responses.ResponseFunctionToolCall): ActiveFunctionCallItem => {
        if (!item.name || typeof item.name !== "string" || !item.call_id || typeof item.call_id !== "string" ||
            callIds.has(item.call_id)) conflict();
        callIds.add(item.call_id);
        hasToolCalls = true;
        return { kind: "function_call", id: item.id, callId: item.call_id, name: item.name,
          sourceIndex: order.nextToolIndex++, streamedArgs: "", finalArgs: item.arguments || undefined };
      };

      function* finishCall(index: number, item: OpenAI.Responses.ResponseFunctionToolCall): Generator<StreamEvent> {
        bindItem(index, item.id);
        const active = activeItems.get(index);
        if (active && active.kind !== "function_call") return conflict();
        const call = active ?? startCall(item);
        const args = item.arguments ?? call.finalArgs;
        if (typeof args !== "string" || !args || call.name !== item.name || call.callId !== item.call_id ||
            (call.streamedArgs && call.streamedArgs !== args) ||
            (call.finalArgs !== undefined && call.finalArgs !== args)) conflict();
        const { callId: id, name, sourceIndex } = call;
        if (!active) yield { type: "tool_call_start", outputIndex: index, id, name, sourceIndex, frameSeq: nextSeq() };
        if (!call.streamedArgs && args) {
          yield { type: "tool_call_delta", outputIndex: index, id, argsFragment: args, sourceIndex, frameSeq: nextSeq() };
        }
        yield { type: "tool_call_end", outputIndex: index, id, sourceIndex, frameSeq: nextSeq() };
        activeItems.delete(index);
        completed.set(index, { ...item, id: call.id, arguments: args });
      }

      const buildTextProtocolState = (
        item: ActiveMessageItem,
      ): TextProtocolState | undefined => {
        if (!item.phase && !item.id) return undefined;
        return {
          ...provenance,
          protocol: "openai-responses",
          sourceModel: request.model,
          ...(item.phase ? { phase: item.phase } : {}),
          ...(item.id ? { itemId: item.id } : {}),
        };
      };

      function messageItem(index: number, id?: string): ActiveMessageItem {
        const current = activeItems.get(index);
        if (current) return current.kind === "message" ? current : conflict();
        const message: ActiveMessageItem = {
          kind: "message", id, blockId: id || "msg-" + index, content: new ResponseParts(),
        };
        activeItems.set(index, message);
        return message;
      }

      function* messageText(index: number, item: ActiveMessageItem, final = false): Generator<StreamEvent> {
        const text = item.content.take(final);
        const protocolState = buildTextProtocolState(item);
        if (text || (final && item.content.hasText && protocolState)) yield {
          type: "text_delta", outputIndex: index, text, blockId: item.blockId,
          ...(item.content.refused && { refusal: true as const }),
          ...(protocolState && { protocolState }), frameSeq: nextSeq(),
        };
      }

      function messageSnapshot(index: number, raw: OpenAI.Responses.ResponseOutputMessage, final: boolean) {
        const item = messageItem(index, raw.id);
        const phase = normalizeResponsePhase(raw.phase);
        if ((raw.role && raw.role !== "assistant") || (phase && item.phase && phase !== item.phase)) conflict();
        if (phase) item.phase = phase;
        for (const [i, part] of (raw.content ?? []).entries()) {
          if (part.type !== "output_text" && part.type !== "refusal") conflict();
          item.content.accept(i, part.type, part.type === "output_text" ? part.text : part.refusal, final ? "close" : "open");
        }
        return item;
      }

      // Summary and raw reasoning have independent indices. Preserve both
      // in the opaque step, but stream just one coherent progress channel.
      function* reasoningText(index: number, item: ActiveReasoningItem, final = false): Generator<StreamEvent> {
        for (const channel of ["summary", "content"] as const) {
          if (item.channel && item.channel !== channel) continue;
          const thinking = item[channel].take(final);
          if (!thinking) continue;
          if (!item.channel) {
            item.channel = channel;
            yield { type: "thinking_block_start", outputIndex: index, frameSeq: nextSeq() };
          }
          yield { type: "thinking_delta", outputIndex: index, thinking, frameSeq: nextSeq() };
        }
      }

      const delivery = newDelivery();
      try {
        const stream = await withDelivery(delivery, async () =>
          (await connect()).responses.create(params, {
            signal: request.abortSignal ?? undefined,
          }),
        );
        responseStreamStarted = true;

        const orderedEvents = async function* () {
          for await (const event of iterateWithAbort(stream, request.abortSignal)) {
            // A wire event may expand into several frames with fresh sequence numbers.
            const seq = event.sequence_number;
            const prior = seen.get(seq);
            if (prior && isDeepStrictEqual(prior, event)) continue;
            if ("response" in event && event.response) {
              const raw = event.response.usage;
              if (raw && Object.keys(raw).length) {
                meter.observeInclusive(extractResponsesUsage(raw), {
                  input: [raw.input_tokens], output: [raw.output_tokens], total: raw.total_tokens,
                  cache: [raw.input_tokens_details?.cached_tokens], reasoning: raw.output_tokens_details?.reasoning_tokens,
                }, event.type !== "response.completed" && event.type !== "response.incomplete");
                yield* meter.progress(nextSeq);
              }
            }
            if (seq !== undefined) {
              if (prior || !isTokenCount(seq)) conflict();
              if (seen.size >= 524_288) throw new Error("model_response_limit: too many Responses events");
              seen.set(seq, event);
            }
            if (receivedTerminalEvent) conflict();
            if (event.type === "response.output_item.done") verifyStatus(event.item);
            if ("output_index" in event) {
              yield* order.accept(event.output_index, event);
              continue;
            }
            if (event.type === "response.completed" && event.response.status === "completed") {
              const output = event.response.output ?? [];
              for (const item of output) verifyStatus(item);
              // Some endpoints send a type-only summary of streamed tools,
              // omitting all non-tool items. This cannot fill an index gap.
              const summary = output.length && output.every(item => item.type === "function_call" &&
                !item.call_id && !item.id && !item.name && item.arguments === undefined);
              if (summary) {
                if (output.length !== callIds.size) conflict();
              } else for (const [index, item] of output.entries()) {
                const prior = completed.get(index);
                if (!prior) {
                  // The terminal array is also indexed. Run supplements
                  // through the same item decoder as live completions.
                  yield* order.accept(index, { type: "response.output_item.done", output_index: index,
                    sequence_number: seq, item });
                } else {
                  verifyClosure(prior, item);
                  bindItem(index, item.id);
                }
              }
            }
            if (event.type === "response.completed" || event.type === "response.incomplete") yield* order.finish();
            if (event.type === "response.failed" || event.type === "error") yield* order.drain();
            yield event;
          }
          yield* order.finish();
        };
        for await (const event of order.read(orderedEvents())) {
          if (event.type === "usage") { yield event; continue; }
          if ("output_index" in event) {
            const index = event.output_index;
            const prior = completed.get(index);
            if (prior) {
              if (event.type !== "response.output_item.done") conflict();
              verifyClosure(prior, event.item);
              continue;
            }
            if (!opened.has(index) && !activeItems.has(index) &&
                !/^response\.(output_item|output_text|content_part|refusal|reasoning_text|reasoning_summary_(text|part))\.(added|delta|done)$/u.test(event.type)) conflict();
            if ("item_id" in event) bindItem(index, event.item_id);
            const kind = activeItems.get(index)?.kind ?? opened.get(index);
            if (kind && ((event.type.startsWith("response.reasoning") && kind !== "reasoning") ||
                (event.type.startsWith("response.output_text") && kind !== "message"))) conflict();
            if (kind === "function_call" &&
                event.type !== "response.function_call_arguments.delta" &&
                event.type !== "response.function_call_arguments.done" &&
                event.type !== "response.output_item.done") conflict();
          }
          switch (event.type) {
            case "response.queued":
            case "response.in_progress":
            case "response.created":
              if (event.response.id) {
                if (responseId && responseId !== event.response.id) conflict();
                responseId = event.response.id;
              }
              break;
            case "response.output_item.added": {
              const item = event.item;
              if (!isTokenCount(event.output_index) || !item.type || activeItems.has(event.output_index) ||
                  opened.has(event.output_index)) conflict();
              opened.set(event.output_index, item.type);
              bindItem(event.output_index, item.id);
              if (item.type === "reasoning") {
                const active = reasoningItem(event.output_index, item.id);
                active.opening = item;
                for (const [i, part] of (item.summary ?? []).entries()) active.summary.accept(i, "summary_text", part.text, "open");
                for (const [i, part] of (item.content ?? []).entries()) active.content.accept(i, "reasoning_text", part.text, "open");
                yield* reasoningText(event.output_index, active);
              } else if (item.type === "message") {
                yield* messageText(event.output_index, messageSnapshot(event.output_index, item, false));
              } else if (item.type === "function_call") {
                const call = startCall(item);
                activeItems.set(event.output_index, call);
                yield {
                  type: "tool_call_start", outputIndex: event.output_index,
                  id: item.call_id,
                  name: item.name,
                  sourceIndex: call.sourceIndex,
                  frameSeq: nextSeq(),
                };
              }
              break;
            }

            case "response.reasoning_summary_part.added":
            case "response.reasoning_summary_text.delta":
            case "response.reasoning_summary_text.done":
            case "response.reasoning_summary_part.done": {
              const item = reasoningItem(event.output_index, event.item_id);
              const text = event.type === "response.reasoning_summary_text.delta" ? event.delta :
                event.type === "response.reasoning_summary_text.done" ? event.text : event.part.text;
              item.summary.accept(event.summary_index ?? 0, "summary_text", text,
                event.type === "response.reasoning_summary_text.delta" ? "delta" :
                  event.type === "response.reasoning_summary_part.added" ? "open" : "close");
              yield* reasoningText(event.output_index, item);
              break;
            }

            case "response.content_part.added":
            case "response.content_part.done":
            case "response.output_text.delta":
            case "response.output_text.done":
            case "response.refusal.delta":
            case "response.refusal.done":
            case "response.reasoning_text.delta":
            case "response.reasoning_text.done": {
              const { output_index: index, item_id: id } = event;
              const part = "part" in event ? event.part : undefined;
              const kind = part ? part.type : event.type.startsWith("response.reasoning_text") ? "reasoning_text" :
                event.type.startsWith("response.refusal") ? "refusal" : "output_text";
              if (kind !== "reasoning_text" && kind !== "output_text" && kind !== "refusal") conflict();
              const item = kind === "reasoning_text" ? reasoningItem(index, id) : messageItem(index, id);
              const text = "part" in event ? (event.part.type === "refusal" ? event.part.refusal : event.part.text) :
                "delta" in event ? event.delta : "text" in event ? event.text : event.refusal;
              item.content.accept(event.content_index ?? 0, kind, text,
                "delta" in event ? "delta" : event.type === "response.content_part.added" ? "open" : "close");
              if (item.kind === "message") yield* messageText(index, item);
              else yield* reasoningText(index, item);
              break;
            }

            case "response.function_call_arguments.done":
            case "response.function_call_arguments.delta": {
              const item = activeItems.get(event.output_index);
              if (item?.kind !== "function_call") throw new Error("OpenAI Responses: orphan function arguments");
              if (event.type === "response.function_call_arguments.done") {
                if ((event.name !== undefined && event.name !== item.name) ||
                    typeof event.arguments !== "string" ||
                    (item.streamedArgs && event.arguments !== item.streamedArgs) ||
                    (item.finalArgs !== undefined && event.arguments !== item.finalArgs)) conflict();
                item.finalArgs = event.arguments;
              } else if (event.delta) {
                if (item.finalArgs !== undefined || typeof event.delta !== "string") conflict();
                item.streamedArgs += event.delta;
                yield {
                  type: "tool_call_delta", outputIndex: event.output_index,
                  id: item.callId,
                  argsFragment: event.delta,
                  sourceIndex: item.sourceIndex,
                  frameSeq: nextSeq(),
                };
              }
              break;
            }

            case "response.output_item.done": {
              let doneItem = event.item;
              const tracked = activeItems.get(event.output_index);
              const startType = opened.get(event.output_index);
              if (!isTokenCount(event.output_index) || !doneItem.type ||
                  (startType && startType !== doneItem.type) || (tracked && doneItem.type !== tracked.kind)) conflict();
              opened.delete(event.output_index);
              if (doneItem.type !== "function_call") bindItem(event.output_index, doneItem.id);
              if (doneItem.type === "reasoning") {
                const reasoningTracked = reasoningItem(event.output_index, doneItem.id);
                const first = reasoningTracked.opening;
                if (first?.encrypted_content && doneItem.encrypted_content &&
                    doneItem.encrypted_content !== first.encrypted_content) conflict();
                for (const [i, part] of (doneItem.summary ?? []).entries()) {
                  if (part.type !== "summary_text") conflict();
                  reasoningTracked.summary.accept(i, part.type, part.text, "close");
                }
                for (const [i, part] of (doneItem.content ?? []).entries()) {
                  if (part.type !== "reasoning_text") conflict();
                  reasoningTracked.content.accept(i, part.type, part.text, "close");
                }
                yield* reasoningText(event.output_index, reasoningTracked, true);
                const original = doneItem;
                const content = reasoningTracked.content.snapshot().map(({ text }, i) =>
                  original.content?.[i] ?? { type: "reasoning_text" as const, text });
                doneItem = { ...original, id: reasoningTracked.id ?? original.id,
                  encrypted_content: original.encrypted_content || first?.encrypted_content,
                  summary: reasoningTracked.summary.snapshot().map(({ text }, i) =>
                    original.summary?.[i] ?? { type: "summary_text", text }),
                  ...(content.length && { content }),
                };
                completed.set(event.output_index, doneItem);
                const encryptedContent =
                  typeof doneItem.encrypted_content === "string" &&
                  doneItem.encrypted_content.length > 0
                    ? doneItem.encrypted_content
                    : undefined;
                const itemId = doneItem.id || reasoningTracked.id;
                const opaqueStep = buildOpaqueReasoningStep(doneItem, itemId);

                if (reasoningTracked.channel || encryptedContent) {
                  if (!reasoningTracked.channel) {
                    yield { type: "thinking_block_start", outputIndex: event.output_index, frameSeq: nextSeq() };
                  }
                  const protocolState = buildThinkingProtocolState(
                    provenance,
                    request.model,
                    {
                      ...(encryptedContent ? { encryptedContent } : {}),
                      ...(opaqueStep ? { opaqueStep } : {}),
                    },
                  );
                  const boundViolation = validateInboundThinkingProtocolState(protocolState);
                  if (boundViolation) {
                    yield {
                      type: "error",
                      frameSeq: nextSeq(),
                      error: markResponseStreamInterrupted(
                        normalizeAdapterError(
                          new Error(`OpenAI Responses ${boundViolation}`),
                          delivery,
                          boundSecrets,
                        ),
                      ),
                    };
                    return;
                  }
                  yield {
                    type: "thinking_block_end", outputIndex: event.output_index,
                    protocolState,
                    frameSeq: nextSeq(),
                  };
                }
                activeItems.delete(event.output_index);
              } else if (doneItem.type === "message") {
                const item = messageSnapshot(event.output_index, doneItem, true);
                yield* messageText(event.output_index, item, true);
                completed.set(event.output_index, { ...doneItem, id: item.id ?? doneItem.id, phase: item.phase,
                  content: item.content.snapshot().map(({ kind, text }) => kind === "refusal"
                    ? { type: "refusal", refusal: text } : { type: "output_text", text, annotations: [] }),
                });
                activeItems.delete(event.output_index);
              } else if (doneItem.type === "function_call") {
                yield* finishCall(event.output_index, doneItem);
              } else completed.set(event.output_index, doneItem);
              break;
            }

            case "response.completed":
            case "response.incomplete": {
              const resp = event.response;
              if (typeof resp.id === "string" && resp.id.length > 0) {
                if (responseId && responseId !== resp.id) conflict();
                responseId = resp.id;
              }
              if (resp.status === "failed" || resp.status === "cancelled") {
                const respErr = resp.error;
                const failedError = Object.assign(
                  new Error(
                    respErr?.message ||
                      `OpenAI Responses stream_incomplete: terminal status ${resp.status}`,
                  ),
                  {
                    ...(respErr?.code ? { code: respErr.code } : {}),
                  },
                );
                yield {
                  type: "error",
                  frameSeq: nextSeq(),
                  error: markResponseStreamInterrupted(
                    normalizeAdapterError(failedError, delivery, boundSecrets),
                  ),
                };
                return;
              }
              receivedTerminalEvent = true;
              const outputHasFunctionCall =
                hasToolCalls ||
                resp.output?.some((o) => o.type === "function_call") === true;
              if (event.type === "response.incomplete" || resp.status === "incomplete") {
                const incompleteReason = resp.incomplete_details?.reason;
                stopReason =
                  incompleteReason === "content_filter"
                    ? "end_turn"
                    : "max_tokens";
                rawStopReason =
                  incompleteReason === "content_filter"
                    ? "content_filter"
                    : incompleteReason === "max_output_tokens"
                      ? "max_tokens"
                      : "incomplete";
              } else if (resp.status !== "completed") {
                stopReason = outputHasFunctionCall ? "tool_use" : "end_turn";
                rawStopReason = "incomplete";
              } else if (outputHasFunctionCall) {
                stopReason = "tool_use";
                rawStopReason = "tool_use";
              } else {
                stopReason = "end_turn";
                rawStopReason = "end_turn";
              }
              break;
            }

            case "response.failed": {
              const respErr = event.response.error;
              const failedError = Object.assign(
                new Error(
                  respErr?.message || "OpenAI Responses stream failed",
                ),
                {
                  ...(respErr?.code ? { code: respErr.code } : {}),
                },
              );
              yield {
                type: "error",
                frameSeq: nextSeq(),
                error: markResponseStreamInterrupted(
                  normalizeAdapterError(failedError, delivery, boundSecrets),
                ),
              };
              return;
            }

            case "error": {
              const streamErr = Object.assign(
                new Error(event.message || "OpenAI Responses stream error"),
                {
                  ...(event.code ? { code: event.code } : {}),
                },
              );
              yield {
                type: "error",
                frameSeq: nextSeq(),
                error: markResponseStreamInterrupted(
                  normalizeAdapterError(streamErr, delivery, boundSecrets),
                ),
              };
              return;
            }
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
        if (!receivedTerminalEvent || activeItems.size > 0 || opened.size > 0) {
          const reason = !receivedTerminalEvent
            ? "未收到协议终止事件（response.completed/incomplete）"
            : `存在 ${activeItems.size} 个未闭合的输出项`;
          yield {
            type: "error",
            frameSeq: nextSeq(),
            error: markResponseStreamInterrupted(
              normalizeAdapterError(
                new Error(`OpenAI Responses stream_incomplete: ${reason}`),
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

// ─── 请求与响应投影辅助 ───

function convertMessagesToResponsesInput(
  messages: Message[],
  provenance: AdapterProvenance,
  invalidatedPrefixBeforeIndex?: number,
): OpenAI.Responses.ResponseInputItem[] {
  const items: OpenAI.Responses.ResponseInputItem[] = [];

  for (let msgIndex = 0; msgIndex < messages.length; msgIndex++) {
    const msg = messages[msgIndex]!;
    if (msg.role === "user") {
      const normalizedBlocks = coalesceUserMaterialTextBlocks(msg.content);
      const userParts: OpenAI.Responses.ResponseInputContent[] = [];

      const flushUserParts = (): void => {
        if (userParts.length === 0) return;
        items.push({
          type: "message",
          role: "user",
          content: [...userParts],
        });
        userParts.length = 0;
      };

      for (const block of normalizedBlocks) {
        if (block.type === "tool_result") {
          flushUserParts();
          items.push({
            type: "function_call_output",
            call_id: block.toolUseId,
            output: block.content,
          });
        } else if (block.type === "text") {
          if (block.text.length > 0 || normalizedBlocks.length === 1) {
            userParts.push({ type: "input_text", text: block.text });
          }
        } else if (block.type === "image") {
          userParts.push({
            type: "input_image",
            image_url:
              block.source.type === "url"
                ? block.source.url
                : `data:${block.source.mediaType};base64,${block.source.data}`,
            detail: "auto",
          });
        }
      }
      flushUserParts();
      continue;
    }

    // assistant 消息：严格保持块到达顺序，逐项投影 reasoning / message(phase) / function_call
    const prefixInvalidated =
      invalidatedPrefixBeforeIndex !== undefined &&
      msgIndex < invalidatedPrefixBeforeIndex;

    for (const block of msg.content) {
      projectAssistantBlock(block, provenance, prefixInvalidated, items);
    }
  }

  return items;
}

function projectAssistantBlock(
  block: ContentBlock,
  provenance: AdapterProvenance,
  prefixInvalidated: boolean,
  items: OpenAI.Responses.ResponseInputItem[],
): void {
  switch (block.type) {
    case "thinking": {
      // 设计 §2.3 & §5.6：
      // 1. 必须先核对同一可信来源（sourceConnectionId + sourceOriginKey + openai-responses）
      // 2. 前缀代际已变化（压缩/窗口重建/冷重启/切换）的已结算旧推理载荷诚实省略，不伪造保真
      // 3. 绝不将 encrypted_content 降级为普通文本
      if (prefixInvalidated) return;
      if (!isSameTrustedThinkingSource(block.protocolState, provenance)) return;
      const encryptedContent = block.protocolState?.encryptedContent;
      if (!encryptedContent) return;

      const parsedOpaque = parseOpaqueReasoningPayload(block.protocolState?.opaqueStep);
      const itemId = parsedOpaque?.id;
      const summary: OpenAI.Responses.ResponseReasoningItem.Summary[] =
        parsedOpaque?.summary !== undefined
          ? parsedOpaque.summary
          : block.thinking
            ? [{ type: "summary_text", text: block.thinking }]
            : [];
      const reasoningItem: OpenAI.Responses.ResponseReasoningItem = {
        type: "reasoning",
        id: itemId ?? "",
        summary,
        ...(parsedOpaque?.content ? { content: parsedOpaque.content } : {}),
        ...(parsedOpaque?.status ? { status: parsedOpaque.status } : {}),
        encrypted_content: encryptedContent,
      };
      if (!itemId) {
        delete (reasoningItem as { id?: string }).id;
      }
      items.push(reasoningItem);
      return;
    }

    case "text": {
      const sameSourceText = isSameTextProtocolSource(block.protocolState, provenance);
      const phase = sameSourceText ? block.protocolState?.phase : undefined;
      const itemId = sameSourceText ? block.protocolState?.itemId : undefined;
      if (itemId) {
        const outputMsg: OpenAI.Responses.ResponseOutputMessage = {
          type: "message",
          id: itemId,
          role: "assistant",
          status: "completed",
          content: [
            {
              type: "output_text",
              text: block.text,
              annotations: [],
            },
          ],
          ...(phase ? { phase } : {}),
        };
        items.push(outputMsg);
      } else {
        // 未携带原 phase 时绝不猜造 phase
        const easyMsg: OpenAI.Responses.EasyInputMessage = {
          type: "message",
          role: "assistant",
          content: block.text,
          ...(phase ? { phase } : {}),
        };
        items.push(easyMsg);
      }
      return;
    }

    case "tool_use": {
      items.push({
        type: "function_call",
        call_id: block.id,
        name: block.name,
        arguments: JSON.stringify(block.input),
      });
      return;
    }

    default:
      return;
  }
}

function convertToolsToResponses(
  tools: ToolSpec[],
): OpenAI.Responses.FunctionTool[] {
  return tools.map((tool) => ({
    type: "function",
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema as unknown as Record<string, unknown>,
    strict: false,
  }));
}

function normalizeResponsePhase(
  value: unknown,
): "commentary" | "final_answer" | undefined {
  return value === "commentary" || value === "final_answer" ? value : undefined;
}

interface OpaqueReasoningPayload {
  readonly id?: string;
  readonly summary?: OpenAI.Responses.ResponseReasoningItem.Summary[];
  readonly content?: OpenAI.Responses.ResponseReasoningItem.Content[];
  readonly status?: OpenAI.Responses.ResponseReasoningItem["status"];
}

function buildOpaqueReasoningStep(
  doneItem: OpenAI.Responses.ResponseReasoningItem,
  itemId: string | undefined,
): string | undefined {
  const summary = doneItem.summary;
  const content =
    Array.isArray(doneItem.content) && doneItem.content.length > 0
      ? doneItem.content.map((entry) => ({ ...entry }))
      : undefined;
  const status =
    doneItem.status === "in_progress" ||
    doneItem.status === "completed" ||
    doneItem.status === "incomplete"
      ? doneItem.status
      : undefined;

  const fullPayload = {
    type: "reasoning" as const,
    ...(itemId ? { id: itemId } : {}),
    summary,
    ...(content ? { content } : {}),
    ...(status ? { status } : {}),
  };
  return JSON.stringify(fullPayload);
}

function parseOpaqueReasoningPayload(
  opaqueStep: string | undefined,
): OpaqueReasoningPayload | undefined {
  if (!opaqueStep) return undefined;
  try {
    const parsed = JSON.parse(opaqueStep) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const id =
      typeof parsed.id === "string" && parsed.id.length > 0 ? parsed.id : undefined;
    const summary = Array.isArray(parsed.summary)
      ? (parsed.summary as OpenAI.Responses.ResponseReasoningItem.Summary[]).filter(
          (entry) =>
            Boolean(entry) &&
            typeof entry === "object" &&
            typeof entry.text === "string" &&
            typeof entry.type === "string",
        )
      : undefined;
    const content = Array.isArray(parsed.content)
      ? (parsed.content as OpenAI.Responses.ResponseReasoningItem.Content[]).filter(
          (entry) =>
            Boolean(entry) &&
            typeof entry === "object" &&
            typeof entry.text === "string" &&
            typeof entry.type === "string",
        )
      : undefined;
    const status =
      parsed.status === "in_progress" ||
      parsed.status === "completed" ||
      parsed.status === "incomplete"
        ? parsed.status
        : undefined;
    return {
      ...(id ? { id } : {}),
      ...(summary !== undefined ? { summary } : {}),
      ...(content && content.length > 0 ? { content } : {}),
      ...(status ? { status } : {}),
    };
  } catch {
    return undefined;
  }
}

export function extractResponsesUsage(
  apiUsage: OpenAI.Responses.ResponseUsage,
): TokenUsage {
  const cached = isTokenCount(apiUsage.input_tokens_details?.cached_tokens)
    ? apiUsage.input_tokens_details.cached_tokens
    : 0;
  const usage: TokenUsage = {
    inputTokens: isTokenCount(apiUsage.input_tokens) ? apiUsage.input_tokens : 0,
    outputTokens: isTokenCount(apiUsage.output_tokens) ? apiUsage.output_tokens : 0,
  };
  if (cached > 0) {
    usage.cacheReadTokens = cached;
  }
  return withReasoning(usage, apiUsage.output_tokens_details?.reasoning_tokens);
}
