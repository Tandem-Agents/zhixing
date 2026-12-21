/**
 * Google Gemini Interactions 协议适配器（设计 §1.1 / §2.3）
 *
 * 按 Google Interactions API 当前 GA step 合同实现无状态流式调用（`store: false`, `stream: true`）：
 * - 端点：默认 `<baseUrl>/v1/interactions?alt=sse`（若用户显式配置 `/v1beta` 或 `/interactions` 则按配置保留）；
 * - 认证：默认 `x-goog-api-key`（支持自定义认证头与免密模式），复用受控单跳传输 `createConnectionDeliveryFetch`
 *   与未送达记账，不绕过 SSRF/代理/NO_PROXY 边界；
 * - 流事件：按 `event_type` 消费 `interaction.created`、`step.start`、`step.delta`
 *   （`text`、`thought_summary.content`、`thought_signature`、`arguments_delta.arguments`、`function_call`）、
 *   `step.stop` 与 `interaction.completed`（支持 `status: "requires_action"`，不依赖终事件回填 steps）；
 * - 思考与无状态回放：完整保留多个 `thought` step 的顺序、签名及空摘要纯签名 thought；
 *   同来源历史（含同来源换型号）按原 `thought` step 形状重传，跨连接/改址/跨协议/来源不明旧记录诚实省略。
 */

import { isDeepStrictEqual } from "node:util";
import type {
  ChatRequest,
  ContentBlock,
  LLMProvider,
  Message,
  StopReason,
  StreamEvent,
  StreamMessageEnd,
  TokenUsage,
  ToolSpec,
} from "@zhixing-ai/core";
import {
  coalesceUserMaterialTextBlocks,
  isSameTrustedThinkingSource,
} from "@zhixing-ai/core";
import {
  markResponseStreamInterrupted,
  sanitizeProviderErrorMessage,
} from "@zhixing-ai/core/resilience";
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
  extractRetryAfterMs,
  isTokenCount,
  normalizeAdapterError,
  racePromiseWithAbort,
  validateInboundThinkingProtocolState,
  withOptionalStreamMetadata,
  withReasoning,
  type AdapterProvenance,
} from "./protocol-helpers.js";
import { buildGoogleInteractionsThinkingParams } from "./thinking-params.js";

export function resolveGoogleInteractionsUrl(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/u, "");
  if (clean.endsWith("/interactions")) {
    return `${clean}?alt=sse`;
  }
  if (/\/v1(?:beta\d*)?$/u.test(clean)) {
    return `${clean}/interactions?alt=sse`;
  }
  return `${clean}/v1/interactions?alt=sse`;
}

interface ActiveThoughtStep {
  readonly kind: "thought";
  signature: string;
  summaryItems: Record<string, unknown>[];
}

interface ActiveModelOutputStep {
  readonly kind: "model_output";
  text: string;
}

interface ActiveFunctionCallStep {
  readonly kind: "function_call";
  id: string;
  name: string;
  sourceIndex: number;
  started: boolean;
  fragments?: string;
  initialArguments?: unknown;
}

type ActiveStepState =
  | ActiveThoughtStep
  | ActiveModelOutputStep
  | ActiveFunctionCallStep;

function completedGoogleStep(raw: unknown) {
  const step = asRecord(raw);
  if (!step || (step.status !== undefined && step.status !== "completed"))
    throw new Error("Incomplete Google terminal step.");
  return step;
}

/** A completion may echo a closed step. Its supplied body must agree
 * with the data already presented or proposed for execution. */
function verifyGoogleStep(prior: ActiveStepState, step: Record<string, unknown>) {
  const kind = step.type === "tool_call" ? "function_call" : step.type;
  if (kind !== prior.kind) throw new Error("Conflicting Google step type.");
  if (prior.kind === "model_output") {
    if (step.content !== undefined && extractContentArrayText(step.content) !== prior.text)
      throw new Error("Conflicting Google step text.");
  } else if (prior.kind === "thought") {
    const parts: Record<string, unknown>[] = [];
    appendThoughtSummaryItems(parts, step.summary);
    if ((step.signature !== undefined && step.signature !== prior.signature) ||
        (step.summary !== undefined && !isDeepStrictEqual(parts, prior.summaryItems)))
      throw new Error("Conflicting Google thought step.");
  } else {
    const parse = (value: unknown) => typeof value === "string" ? JSON.parse(value) : value;
    const args = prior.fragments || prior.initialArguments;
    if ((step.id !== undefined && step.id !== prior.id) || (step.name !== undefined && step.name !== prior.name) ||
        (step.arguments !== undefined && step.arguments !== args && !isDeepStrictEqual(parse(step.arguments), parse(args))))
      throw new Error("Conflicting Google call step.");
  }
}

export function createGoogleInteractionsProvider(
  input: ResolvedProvider,
): LLMProvider {
  const { provider: resolved, provenance, boundFetch, connectionTransport, boundSecrets } =
    bindAdapter(input, "google-interactions");
  const endpointUrl = resolveGoogleInteractionsUrl(resolved.baseUrl);

  return {
    id: resolved.id,
    ...provenance,
    appendOnlyTurnContext: true,
    models: resolved.declaredModels,
    ...(resolved.modelInputCapabilities && { modelInputCapabilities: resolved.modelInputCapabilities }),

    async prepare(): Promise<void> {
      // 无外部重型 SDK，受控 fetch 就绪即可
    },

    async close(): Promise<void> {
      await connectionTransport?.close();
    },

    async *chat(request: ChatRequest): AsyncGenerator<StreamEvent, void, undefined> {
      const meter = new AttemptMeter(request.includeStreamMetadata === true);
      yield* withOptionalStreamMetadata(
        (async function* (): AsyncGenerator<StreamEvent, void, undefined> {
      const inputSteps = convertMessagesToInteractionSteps(
        request.messages,
        provenance,
      );
      const tools =
        request.tools && request.tools.length > 0
          ? convertToolsToInteractions(request.tools)
          : undefined;
      const thinkingConfig = buildGoogleInteractionsThinkingParams(request.thinking);

      const generationConfig: Record<string, unknown> = {
        ...(request.maxTokens != null
          ? { max_output_tokens: request.maxTokens }
          : {}),
        ...(request.temperature != null
          ? { temperature: request.temperature }
          : {}),
        ...(request.stopSequences && request.stopSequences.length > 0
          ? { stop_sequences: request.stopSequences }
          : {}),
        ...thinkingConfig,
      };

      const toolConfig =
        request.toolChoice === "none"
          ? { function_calling_config: { mode: "NONE" } }
          : request.toolChoice === "any"
            ? { function_calling_config: { mode: "ANY" } }
            : request.toolChoice === "auto"
              ? { function_calling_config: { mode: "AUTO" } }
              : request.toolChoice
                ? {
                    function_calling_config: {
                      mode: "ANY",
                      allowed_function_names: [request.toolChoice.name],
                    },
                  }
                : undefined;

      const body: Record<string, unknown> = {
        model: request.model,
        store: false,
        stream: true,
        input: inputSteps,
        ...(request.previousResponseId
          ? { previous_interaction_id: request.previousResponseId }
          : {}),
        ...(request.systemPrompt
          ? { system_instruction: request.systemPrompt }
          : {}),
        ...(tools ? { tools } : {}),
        ...(toolConfig ? { tool_config: toolConfig } : {}),
        ...(Object.keys(generationConfig).length > 0
          ? { generation_config: generationConfig }
          : {}),
      };

      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      };
      const authMode = resolved.authMode ?? "api-key";
      if (authMode === "api-key") {
        headers["x-goog-api-key"] = resolved.apiKey;
      } else if (authMode === "header" && resolved.authHeaderName) {
        headers[resolved.authHeaderName] = resolved.apiKey;
      }

      let frameSeq = 0;
      const nextSeq = (): number => frameSeq++;
      const order = new OutputOrder<{ eventType: string; payload: Record<string, unknown> }>(
        request.includeStreamMetadata ? undefined : frame => frame.eventType === "step.stop",
      );
      const closed = new Map<number, ActiveStepState>();
      let responseId: string | undefined;

      yield { type: "message_start", frameSeq: nextSeq() };

      let stopReason: StopReason = "end_turn";
      let rawStopReason: NonNullable<StreamMessageEnd["rawStopReason"]> = "incomplete";
      let hasToolCalls = false;
      let receivedTerminalEvent = false;
      let responseStreamStarted = false;
      const activeSteps = new Map<number, ActiveStepState>();

      const flushStep = function* (
        index: number,
        step: ActiveStepState,
        delivery: ReturnType<typeof newDelivery>,
      ): Generator<StreamEvent, boolean, undefined> {
        activeSteps.delete(index);
        closed.set(index, step);
        if (step.kind === "thought") {
          const thoughtPayload: Record<string, unknown> = { type: "thought" };
          if (step.signature) thoughtPayload.signature = step.signature;
          if (step.summaryItems.length > 0) {
            thoughtPayload.summary = step.summaryItems;
          }
          const opaqueStep = JSON.stringify(thoughtPayload);
          const protocolState = buildThinkingProtocolState(provenance, request.model, {
            ...(step.signature ? { signature: step.signature } : {}),
            opaqueStep,
          });
          const boundViolation = validateInboundThinkingProtocolState(protocolState);
          if (boundViolation) {
            yield {
              type: "error",
              frameSeq: nextSeq(),
              error: markResponseStreamInterrupted(
                normalizeAdapterError(
                  new Error(`Google Interactions ${boundViolation}`),
                  delivery,
                  boundSecrets,
                ),
              ),
            };
            return false;
          }
          yield {
            type: "thinking_block_end", outputIndex: index,
            ...(step.signature ? { signature: step.signature } : {}),
            protocolState,
            frameSeq: nextSeq(),
          };
          return true;
        } else if (step.kind === "function_call") {
          if (!step.started) throw new Error("Missing Google call identity.");
          const initial = step.initialArguments;
          if (!step.fragments && initial === undefined) throw new Error("Missing Google arguments.");
          if (step.fragments && initial !== undefined && !isDeepStrictEqual(initial, {}) &&
              !isDeepStrictEqual(typeof initial === "string" ? JSON.parse(initial) : initial, JSON.parse(step.fragments))) {
            throw new Error("Conflicting Google call arguments.");
          }
          if (!step.fragments) {
            yield { type: "tool_call_delta", outputIndex: index, id: step.id, sourceIndex: step.sourceIndex, frameSeq: nextSeq(),
              argsFragment: typeof initial === "string" ? initial : JSON.stringify(initial) };
          }
          yield {
            type: "tool_call_end", outputIndex: index,
            id: step.id,
            sourceIndex: step.sourceIndex,
            frameSeq: nextSeq(),
          };
        }
        return true;
      };

      function* acceptCall(index: number, raw: Record<string, unknown>, start: boolean): Generator<StreamEvent> {
        let step = activeSteps.get(index);
        if (!step) {
          step = { kind: "function_call", id: "", name: "", sourceIndex: order.nextToolIndex++, started: false };
          activeSteps.set(index, step);
        }
        if (step.kind !== "function_call" ||
            (raw.id && (typeof raw.id !== "string" || (step.id && step.id !== raw.id))) ||
            (raw.name && (typeof raw.name !== "string" || (step.name && step.name !== raw.name)))) {
          throw new Error("Conflicting Google call identity.");
        }
        hasToolCalls = true;
        if (typeof raw.id === "string") step.id ||= raw.id;
        if (typeof raw.name === "string") step.name ||= raw.name;
        if (!step.started && step.id && step.name) {
          step.started = true;
          yield { type: "tool_call_start", outputIndex: index, id: step.id, name: step.name, sourceIndex: step.sourceIndex, frameSeq: nextSeq() };
          if (step.fragments) yield { type: "tool_call_delta", outputIndex: index, id: step.id, argsFragment: step.fragments,
            sourceIndex: step.sourceIndex, frameSeq: nextSeq() };
        }
        const args = raw.arguments;
        if (args == null) return;
        if (typeof args === "string" && !start) {
          step.fragments = (step.fragments ?? "") + args;
          if (step.started) yield { type: "tool_call_delta", outputIndex: index, id: step.id, argsFragment: args,
            sourceIndex: step.sourceIndex, frameSeq: nextSeq() };
        } else {
          const initial = step.initialArguments;
          if (initial !== undefined && !isDeepStrictEqual(initial, {}) &&
              !isDeepStrictEqual(typeof initial === "string" ? JSON.parse(initial) : initial, args)) {
            throw new Error("Conflicting Google call arguments.");
          }
          if (args !== "") step.initialArguments = args;
        }
      }

      const delivery = newDelivery();
      try {
        const response = await withDelivery(delivery, () =>
          boundFetch(endpointUrl, {
            method: "POST",
            headers,
            body: JSON.stringify(body),
            signal: request.abortSignal,
          }),
        );

        if (!response.ok) {
          const httpError = await buildGoogleHttpError(response, boundSecrets);
          yield {
            type: "error",
            error: normalizeAdapterError(httpError, delivery, boundSecrets),
          };
          return;
        }

        if (!response.body) {
          yield {
            type: "error",
            error: markResponseStreamInterrupted(
              normalizeAdapterError(
                new Error("Google Interactions API returned an empty response body"),
                delivery,
                boundSecrets,
              ),
            ),
          };
          return;
        }

        responseStreamStarted = true;

        const orderedEvents = async function* (body: ReadableStream<Uint8Array>) {
          for await (const frame of readSseFrames(body, request.abortSignal)) {
            if (frame.data === "[DONE]") break;
            const payload = asRecord(JSON.parse(frame.data));
            if (!payload) throw new Error("Invalid Google stream event.");
            const eventType = typeof payload.event_type === "string" ? payload.event_type : frame.event;
            if (!eventType) throw new Error("Missing Google event type.");
            const usage = asRecord(payload.interaction)?.usage;
            if (usage) {
              observeGoogleUsage(meter, usage, eventType !== "interaction.completed");
              yield* meter.progress(nextSeq);
            }
            if (receivedTerminalEvent) throw new Error("Conflicting event after Google completion.");
            if (eventType.startsWith("step.")) {
              yield* order.accept(readStepIndex(payload.index), { eventType, payload });
            } else {
              if (eventType === "interaction.completed") {
                const final = asRecord(payload.interaction);
                // A complete terminal array uses the same native decoder. An
                // open streamed step still needs its own stop, even on replay.
                if ((final?.status === "completed" || final?.status === "requires_action") && final.steps != null) {
                  if (!Array.isArray(final.steps)) throw new Error("Invalid Google completion steps.");
                  for (const [index, raw] of final.steps.entries()) {
                    const step = completedGoogleStep(raw);
                    const prior = closed.get(index);
                    if (prior) verifyGoogleStep(prior, step);
                    else if (!activeSteps.has(index)) {
                      yield* order.accept(index, { eventType: "step.start", payload: { index, step } });
                      yield* order.accept(index, { eventType: "step.stop", payload: { index } });
                    }
                  }
                }
                yield* order.finish();
              }
              if (eventType === "interaction.failed" || eventType === "error") yield* order.drain();
              yield { eventType, payload };
            }
          }
          yield* order.finish();
        };
        for await (const frame of order.read(orderedEvents(response.body))) {
          if ("type" in frame) { yield frame; continue; }
          const { eventType, payload } = frame;
          if (eventType.startsWith("step.") && closed.has(readStepIndex(payload.index))) {
            throw new Error("Google step already closed.");
          }
          if (eventType === "interaction.created" || eventType === "interaction.completed") {
            const interaction = asRecord(payload.interaction);
            if (typeof interaction?.id === "string" && interaction.id.length > 0) {
              if (responseId && responseId !== interaction.id) throw new Error("Google interaction identity changed.");
              responseId = interaction.id;
            }
          }
          if (eventType === "step.start") {
            const index = readStepIndex(payload.index);
            if (activeSteps.has(index)) throw new Error("Conflicting Google step identity.");
            const step = asRecord(payload.step);
            const stepType = typeof step?.type === "string" ? step.type : "";
            if (!step || !stepType) throw new Error("Invalid Google step.");
            if (stepType === "thought") {
              const initialSig =
                typeof step?.signature === "string" ? step.signature : "";
              const summaryItems: Record<string, unknown>[] = [];
              const initialDisplay = appendThoughtSummaryItems(summaryItems, step?.summary);
              const state: ActiveThoughtStep = {
                kind: "thought",
                signature: initialSig,
                summaryItems,
              };
              activeSteps.set(index, state);
              yield { type: "thinking_block_start", outputIndex: index, frameSeq: nextSeq() };
              if (initialDisplay) {
                yield { type: "thinking_delta", outputIndex: index, thinking: initialDisplay, frameSeq: nextSeq() };
              }
            } else if (stepType === "model_output") {
              const initialText = extractContentArrayText(step.content);
              activeSteps.set(index, { kind: "model_output", text: initialText });
              if (initialText) {
                yield {
                  type: "text_delta", outputIndex: index,
                  text: initialText,
                  ...(request.includeStreamMetadata === true
                    ? { blockId: `goog-text-${index}` }
                    : {}),
                  frameSeq: nextSeq(),
                };
              }
            } else if (stepType === "function_call" || stepType === "tool_call") {
              yield* acceptCall(index, step, true);
            } else throw new Error("Unsupported Google step.");
          } else if (eventType === "step.delta") {
            const index = readStepIndex(payload.index);
            const delta = asRecord(payload.delta);
            if (!delta) throw new Error("Invalid Google step delta.");
            const deltaType = typeof delta.type === "string" ? delta.type : "";
            const active = activeSteps.get(index);
            if (deltaType === "thought_summary" || deltaType === "thought_signature") {
              if (active && active.kind !== "thought") throw new Error("Conflicting Google thought step.");
              const step: ActiveThoughtStep = active ?? { kind: "thought", signature: "", summaryItems: [] };
              if (!active) {
                activeSteps.set(index, step);
                yield { type: "thinking_block_start", outputIndex: index, frameSeq: nextSeq() };
              }
              if (deltaType === "thought_signature") {
                if (typeof delta.signature !== "string") throw new Error("Invalid Google signature.");
                step.signature += delta.signature;
              } else {
                const thinking = appendThoughtSummaryItems(step.summaryItems, delta.content ?? delta.summary ?? delta.text);
                if (thinking) yield { type: "thinking_delta", outputIndex: index, thinking, frameSeq: nextSeq() };
              }
            } else if (deltaType === "text") {
              if (active && active.kind !== "model_output") throw new Error("Conflicting Google text step.");
              if (typeof delta.text !== "string") throw new Error("Invalid Google text.");
              if (active) active.text += delta.text;
              else activeSteps.set(index, { kind: "model_output", text: delta.text });
              if (delta.text.length > 0) {
                yield {
                  type: "text_delta", outputIndex: index,
                  text: delta.text,
                  ...(request.includeStreamMetadata === true
                    ? { blockId: `goog-text-${index}` }
                    : {}),
                  frameSeq: nextSeq(),
                };
              }
            } else if (deltaType === "arguments_delta") {
              const fragment = delta.arguments ?? delta.arguments_string ?? delta.text;
              if (active?.kind !== "function_call" || typeof fragment !== "string") {
                throw new Error("Invalid Google argument delta.");
              }
              yield* acceptCall(index, { ...delta, arguments: fragment }, false);
            } else if (deltaType === "function_call" || deltaType === "tool_call") {
              yield* acceptCall(index, delta, false);
            } else throw new Error("Unsupported Google step delta.");
          } else if (eventType === "step.stop") {
            const index = readStepIndex(payload.index);
            const step = activeSteps.get(index);
            if (!step) throw new Error("Orphan Google step stop.");
            if (payload.step !== undefined) verifyGoogleStep(step, completedGoogleStep(payload.step));
            if (!(yield* flushStep(index, step, delivery))) return;
          } else if (eventType === "interaction.completed") {
            const interaction = asRecord(payload.interaction);
            const status =
              typeof interaction?.status === "string" ? interaction.status : "";
            if (status === "failed" || status === "cancelled") {
              const errObj = asRecord(interaction?.error);
              const err = buildGoogleStreamError(errObj, payload, status, boundSecrets);
              yield {
                type: "error",
                frameSeq: nextSeq(),
                error: markResponseStreamInterrupted(
                  normalizeAdapterError(err, delivery, boundSecrets),
                ),
              };
              return;
            }
            if (activeSteps.size > 0) {
              yield {
                type: "error",
                frameSeq: nextSeq(),
                error: markResponseStreamInterrupted(
                  normalizeAdapterError(
                    new Error(
                      `Google Interactions stream_incomplete: interaction.completed 到达时仍有 ${activeSteps.size} 个未闭合的 step`,
                    ),
                    delivery,
                    boundSecrets,
                  ),
                ),
              };
              return;
            }
            receivedTerminalEvent = true;
            if (status === "content_filter" || status === "safety") {
              stopReason = "end_turn";
              rawStopReason = "content_filter";
            } else if (status === "max_tokens" || status === "truncated") {
              stopReason = "max_tokens";
              rawStopReason = "max_tokens";
            } else if (status === "incomplete") {
              stopReason = "max_tokens";
              rawStopReason = "incomplete";
            } else if (status === "requires_action") {
              stopReason = "tool_use";
              rawStopReason = "tool_use";
            } else if (status === "completed") {
              stopReason = hasToolCalls ? "tool_use" : "end_turn";
              rawStopReason = hasToolCalls ? "tool_use" : "end_turn";
            } else {
              stopReason = hasToolCalls ? "tool_use" : "end_turn";
              rawStopReason = "incomplete";
            }
          } else if (eventType === "error" || eventType === "interaction.failed") {
            const errObj =
              asRecord(payload.error) ?? asRecord(asRecord(payload.interaction)?.error);
            const streamErr = buildGoogleStreamError(errObj, payload, undefined, boundSecrets);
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
        // 绝不把 EOF 或 [DONE] 独自当作协议完成，也不刷出未闭合的悬挂步骤
        if (!receivedTerminalEvent || activeSteps.size > 0) {
          const reason = !receivedTerminalEvent
            ? "未收到协议终止事件（interaction.completed）"
            : `存在 ${activeSteps.size} 个未闭合的 step`;
          yield {
            type: "error",
            frameSeq: nextSeq(),
            error: markResponseStreamInterrupted(
              normalizeAdapterError(
                new Error(`Google Interactions stream_incomplete: ${reason}`),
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

// ─── 输入步骤投影 ───

function convertMessagesToInteractionSteps(
  messages: Message[],
  provenance: AdapterProvenance,
): Record<string, unknown>[] {
  const steps: Record<string, unknown>[] = [];
  const toolNameById = new Map<string, string>();

  for (const msg of messages) {
    if (msg.role === "assistant") {
      for (const block of msg.content) {
        if (block.type === "tool_use") {
          toolNameById.set(block.id, block.name);
        }
        projectAssistantStep(block, provenance, steps);
      }
      continue;
    }

    const normalized = coalesceUserMaterialTextBlocks(msg.content);
    const userContent: Record<string, unknown>[] = [];
    const flushUserContent = (): void => {
      if (userContent.length === 0) return;
      steps.push({
        type: "user_input",
        content: [...userContent],
      });
      userContent.length = 0;
    };

    for (const block of normalized) {
      if (block.type === "tool_result") {
        flushUserContent();
        const name = block.toolName ?? toolNameById.get(block.toolUseId);
        if (!name) throw new Error("Google Interactions: missing function name for tool result");
        steps.push({
          type: "function_result",
          call_id: block.toolUseId,
          name,
          result: block.content,
          ...(block.isError ? { is_error: true } : {}),
        });
      } else if (block.type === "text") {
        if (block.text.length > 0 || normalized.length === 1) {
          userContent.push({ type: "text", text: block.text });
        }
      } else if (block.type === "image") {
        if (block.source.type === "base64") {
          userContent.push({
            type: "image",
            data: block.source.data,
            mime_type: block.source.mediaType,
          });
        } else {
          userContent.push({
            type: "image",
            uri: block.source.url,
          });
        }
      }
    }
    flushUserContent();
  }

  return steps;
}

function projectAssistantStep(
  block: ContentBlock,
  provenance: AdapterProvenance,
  steps: Record<string, unknown>[],
): void {
  switch (block.type) {
    case "thinking": {
      // 设计 §2.3：仅同可信来源且同协议（google-interactions，含同来源换型号）才按原 thought step 重传；
      // 跨连接、同连接改地址、跨协议或来源不明旧记录一律省略，绝不将签名/不透明步骤转为普通文本。
      if (!isSameTrustedThinkingSource(block.protocolState, provenance)) return;
      const state = block.protocolState!;
      if (state.opaqueStep) {
        try {
          const parsed = JSON.parse(state.opaqueStep) as Record<string, unknown>;
          if (parsed && typeof parsed === "object" && parsed.type === "thought") {
            steps.push(parsed);
            return;
          }
        } catch {
          // fall through to structured fields if valid
        }
      }
      const sig = state.signature ?? block.signature;
      if (!sig && !block.thinking) return;
      const thoughtStep: Record<string, unknown> = { type: "thought" };
      if (sig) thoughtStep.signature = sig;
      if (block.thinking) {
        thoughtStep.summary = [{ type: "text", text: block.thinking }];
      }
      steps.push(thoughtStep);
      return;
    }

    case "text":
      steps.push({
        type: "model_output",
        content: [{ type: "text", text: block.text }],
      });
      return;

    case "tool_use":
      steps.push({
        type: "function_call",
        id: block.id,
        name: block.name,
        arguments: block.input,
      });
      return;

    default:
      return;
  }
}

function convertToolsToInteractions(
  tools: ToolSpec[],
): Record<string, unknown>[] {
  return tools.map((tool) => ({
    type: "function",
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema as unknown as Record<string, unknown>,
  }));
}

// ─── SSE 解析与错误/用量提取 ───

interface SseFrame {
  readonly event?: string;
  readonly data: string;
}

async function* readSseFrames(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<SseFrame, void, undefined> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let tail = "";

  try {
    while (true) {
      if (signal?.aborted) {
        throw new DOMException("The operation was aborted.", "AbortError");
      }
      const { value, done } = await racePromiseWithAbort(reader.read(), signal, () => {
        void reader.cancel().catch(() => undefined);
      });
      if (done) break;
      // Scan each incoming byte once, retaining the possible prefix of a split CRLF separator.
      const text = tail + decoder.decode(value, { stream: true });
      let start = 0;
      for (const match of text.matchAll(/\r?\n\r?\n/gu)) {
        const frame = parseSseBlock(buffer + text.slice(start, match.index));
        start = match.index + match[0].length;
        buffer = "";
        if (frame) yield frame;
      }
      const end = Math.max(start, text.length - 3);
      buffer += text.slice(start, end);
      tail = text.slice(end);
    }
    const trailing = parseSseBlock(buffer + tail + decoder.decode());
    if (trailing) yield trailing;
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function parseSseBlock(rawBlock: string): SseFrame | null {
  const trimmed = rawBlock.trim();
  if (!trimmed) return null;
  let eventName: string | undefined;
  const dataLines: string[] = [];
  for (const line of rawBlock.split(/\r?\n/u)) {
    if (!line || line.startsWith(":")) continue;
    const colonIdx = line.indexOf(":");
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    const rawValue = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
    const value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue;
    if (field === "event") {
      eventName = value;
    } else if (field === "data") {
      dataLines.push(value);
    }
  }
  if (dataLines.length === 0) return null;
  return {
    ...(eventName ? { event: eventName } : {}),
    data: dataLines.join("\n"),
  };
}

async function buildGoogleHttpError(
  response: Response,
  boundSecrets: readonly string[],
): Promise<Error> {
  let rawText = "";
  try {
    rawText = await response.text(); // boundedModelFetch stops the upstream at the error limit.
  } catch {
    rawText = response.statusText || "HTTP error";
  }

  let parsedError: Record<string, unknown> | undefined;
  let errorCode: string | undefined;
  let errorStatus: string | undefined;
  let errorMessage = rawText.trim() || response.statusText || "Request failed";
  let reason: string | undefined;

  try {
    const parsed = JSON.parse(rawText) as Record<string, unknown>;
    const inner = asRecord(parsed.error);
    if (inner) {
      parsedError = inner;
      if (typeof inner.code === "string" && inner.code.trim()) {
        errorCode = inner.code.trim();
      }
      if (typeof inner.status === "string" && inner.status.trim()) {
        errorStatus = inner.status.trim();
      }
      if (typeof inner.reason === "string" && inner.reason.trim()) {
        reason = inner.reason.trim();
      }
      if (typeof inner.message === "string" && inner.message.trim()) {
        errorMessage = inner.message.trim();
      }
      if (!reason && Array.isArray(inner.details)) {
        for (const item of inner.details) {
          const rec = asRecord(item);
          if (typeof rec?.reason === "string" && rec.reason.length > 0) {
            reason = rec.reason;
            break;
          }
        }
      }
    }
  } catch {
    // plain-text error body
  }

  const label = [...new Set([errorCode, errorStatus, reason].filter(Boolean))].join(" / ");
  const message = `HTTP ${response.status}${label ? ` (${label})` : ""}: ${sanitizeProviderErrorMessage(errorMessage, boundSecrets)}`;
  const retryAfterMs = extractRetryAfterMs(response.headers);
  return Object.assign(new Error(message), {
    status: response.status,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(errorCode ?? errorStatus ? { code: errorCode ?? errorStatus } : {}),
    ...(errorStatus ? { errorStatus } : {}),
    ...(reason ? { reason } : {}),
    ...(parsedError ? { error: parsedError } : {}),
  });
}

function buildGoogleStreamError(
  errObj: Record<string, unknown> | undefined,
  payload: Record<string, unknown>,
  terminalStatus: string | undefined,
  boundSecrets: readonly string[],
): Error {
  const numericStatus =
    typeof errObj?.code === "number" && Number.isInteger(errObj.code)
      ? errObj.code
      : typeof errObj?.http_status === "number" && Number.isInteger(errObj.http_status)
        ? errObj.http_status
        : undefined;
  const stringCode =
    typeof errObj?.code === "string" && errObj.code.trim()
      ? errObj.code.trim()
      : undefined;
  const errStatus =
    typeof errObj?.status === "string" && errObj.status.trim()
      ? errObj.status.trim()
      : undefined;
  let reason =
    typeof errObj?.reason === "string" && errObj.reason.trim()
      ? errObj.reason.trim()
      : undefined;
  if (!reason && Array.isArray(errObj?.details)) {
    for (const item of errObj.details) {
      const rec = asRecord(item);
      if (typeof rec?.reason === "string" && rec.reason.trim()) {
        reason = rec.reason.trim();
        break;
      }
    }
  }
  const msg =
    typeof errObj?.message === "string" && errObj.message.trim()
      ? errObj.message.trim()
      : typeof payload.message === "string" && payload.message.trim()
        ? payload.message.trim()
        : terminalStatus
          ? `Google Interactions stream_incomplete: terminal status ${terminalStatus}`
          : "Google Interactions stream error";
  const label = [...new Set([stringCode, errStatus, reason].filter(Boolean))].join(" / ");
  const prefix = numericStatus !== undefined ? `HTTP ${numericStatus}` : "Google Interactions";
  return Object.assign(
    new Error(
      `${prefix}${label ? ` (${label})` : ""}: ${sanitizeProviderErrorMessage(msg, boundSecrets)}`,
    ),
    {
      ...(numericStatus !== undefined ? { status: numericStatus } : {}),
      ...(stringCode ?? errStatus ? { code: stringCode ?? errStatus } : {}),
      ...(errStatus ? { errorStatus: errStatus } : {}),
      ...(reason ? { reason } : {}),
      ...(errObj ? { error: errObj } : {}),
    },
  );
}

function observeGoogleUsage(meter: AttemptMeter, raw: unknown, provisional: boolean): void {
  const u = asRecord(raw);
  if (!u || !Object.keys(u).length) return;
  meter.observeInclusive(extractGoogleInteractionsUsage(u), {
    input: [u.total_input_tokens, u.input_tokens], output: [u.total_output_tokens, u.output_tokens], total: u.total_tokens,
    cache: [u.total_cached_tokens, u.cached_tokens], reasoning: u.total_thought_tokens, separateThoughts: true,
  }, provisional);
}

export function extractGoogleInteractionsUsage(raw: unknown): TokenUsage {
  const u = asRecord(raw);
  if (!u) return { inputTokens: 0, outputTokens: 0 };
  const inputTokens =
    readNumber(u.total_input_tokens) ?? readNumber(u.input_tokens) ?? 0;
  const baseOutput =
    readNumber(u.total_output_tokens) ?? readNumber(u.output_tokens) ?? 0;
  const thoughtTokens = readNumber(u.total_thought_tokens);
  const totalTokens = readNumber(u.total_tokens);
  const outputTokens =
    thoughtTokens !== undefined &&
    totalTokens !== undefined &&
    inputTokens + baseOutput + thoughtTokens === totalTokens
      ? baseOutput + thoughtTokens
      : baseOutput;
  const cached =
    readNumber(u.total_cached_tokens) ?? readNumber(u.cached_tokens) ?? 0;
  const usage: TokenUsage = { inputTokens, outputTokens };
  if (cached > 0) {
    usage.cacheReadTokens = cached;
  }
  return withReasoning(usage, thoughtTokens);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readStepIndex(value: unknown): number {
  if (!isTokenCount(value)) throw new Error("Invalid Google step index.");
  return value;
}

function readNumber(value: unknown): number | undefined {
  return isTokenCount(value) ? value : undefined;
}

function isPlainTextSummaryItem(item: Record<string, unknown>): item is { type: "text"; text: string } {
  const keys = Object.keys(item);
  return keys.length === 2 && item.type === "text" && typeof item.text === "string";
}

/**
 * 按原生顺序将 Google Interactions `thought` summary 条目合入 `target`（完整保留 text / image / text 结构与顺序），
 * 同时返回仅用于界面展示的派生文本增量。
 */
function appendThoughtSummaryItems(
  target: Record<string, unknown>[],
  raw: unknown,
): string {
  if (raw === undefined || raw === null) return "";
  const items = Array.isArray(raw) ? raw : [raw];
  let display = "";

  const pushText = (text: string): void => {
    if (!text) return;
    const prev = target.at(-1);
    if (prev && isPlainTextSummaryItem(prev)) {
      prev.text += text;
      display += text;
    } else {
      const hadPriorItem = target.length > 0;
      target.push({ type: "text", text });
      display += hadPriorItem ? `\n\n${text}` : text;
    }
  };

  for (const entry of items) {
    if (typeof entry === "string") {
      pushText(entry);
      continue;
    }
    const rec = asRecord(entry);
    if (!rec) continue;
    if (isPlainTextSummaryItem(rec)) {
      pushText(rec.text);
      continue;
    }
    if (typeof rec.type === "string") {
      target.push(structuredClone(rec));
      if (rec.type === "text" && typeof rec.text === "string" && rec.text.length > 0) {
        display += display ? `\n\n${rec.text}` : rec.text;
      }
    } else if (typeof rec.text === "string") {
      pushText(rec.text);
    }
  }
  return display;
}

function extractContentArrayText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      const rec = asRecord(part);
      return rec?.type === "text" && typeof rec.text === "string" ? rec.text : "";
    })
    .join("");
}
