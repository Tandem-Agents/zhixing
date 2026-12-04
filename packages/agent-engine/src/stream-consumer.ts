import { beginAtAuthority } from "./start-admission.js";
import {
  assistantTurnText,
  pickModelOrigin,
  type AdmitStart,
  ExecutionStartRefusedError,
  type AssistantBlock,
  type AssistantTurnItem,
  type ContinuationHandle,
  type InlineToolDelta,
  type ModelPort,
  type ModelStreamFrame,
  type ModelTargetDescriptor,
  type NormalizedTokenUsage,
  type ProjectedModelMessage,
  type ProjectedToolDeclaration,
  type ReasoningBlock,
  type TextPart,
  type ToolCallItem,
} from "./contracts.js";
import type { DualSpeedEventHub } from "./memory-journal.js";

export type OrderedAssistantSegment =
  | { readonly kind: "reasoning"; readonly block: ReasoningBlock }
  | { readonly kind: "text"; readonly key: string; part: TextPart }
  | { readonly kind: "tool_call"; readonly sourceIndex: number };

export interface ToolCallStreamSink {
  onToolCallStart(sourceIndex: number, providerCallId: string, name: string): void;
  onToolCallDelta(sourceIndex: number, providerCallId: string, argsFragment: string): void;
  onToolCallEnd(sourceIndex: number, providerCallId: string): Promise<void>;
}

export async function nextWithAbort<T>(
  iterator: AsyncIterator<T>,
  signal: AbortSignal,
  close = () => { try { void iterator.return?.().catch(() => undefined); } catch { /* already closed */ } },
): Promise<IteratorResult<T> | { readonly aborted: true }> {
  if (signal.aborted) {
    close();
    return { aborted: true };
  }
  let onAbort!: () => void;
  const abortPromise = new Promise<{ readonly aborted: true }>((resolve) => {
    onAbort = () => {
      try { close(); } finally { resolve({ aborted: true }); }
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const nextPromise = iterator.next();
    return await Promise.race([nextPromise, abortPromise]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export async function raceBoolWithAbort(
  promise: Promise<boolean>,
  signals: readonly (AbortSignal | undefined)[],
): Promise<boolean> {
  const activeSignals = signals.filter((s): s is AbortSignal => s !== undefined);
  if (activeSignals.some((s) => s.aborted)) {
    return false;
  }
  const cleanups: (() => void)[] = [];
  const abortPromise = new Promise<boolean>((resolve) => {
    const onAbort = (): void => resolve(false);
    for (const sig of activeSignals) {
      sig.addEventListener("abort", onAbort, { once: true });
      cleanups.push(() => sig.removeEventListener("abort", onAbort));
    }
  });
  const safePromise = promise.catch(() => false);
  try {
    return await Promise.race([safePromise, abortPromise]);
  } finally {
    for (const fn of cleanups) fn();
  }
}

export async function racePromiseWithAbortSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<{ readonly aborted: true } | { readonly aborted: false; readonly value: T }> {
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return { aborted: true };
  }
  let onAbort!: () => void;
  const abortPromise = new Promise<{ readonly aborted: true }>((resolve) => {
    onAbort = () => resolve({ aborted: true });
    signal.addEventListener("abort", onAbort, { once: true });
  });
  const valuePromise = promise.then((value) => ({ aborted: false as const, value }));
  void valuePromise.catch(() => undefined);
  try {
    return await Promise.race([valuePromise, abortPromise]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export async function waitBoundedHandoffs(
  handoffs: readonly Promise<void>[],
  graceMs: number,
  signal: AbortSignal,
): Promise<void> {
  if (handoffs.length === 0 || graceMs <= 0 || signal.aborted) {
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort!: () => void;
  const boundPromise = new Promise<void>((resolve) => {
    onAbort = () => resolve();
    signal.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => resolve(), graceMs);
  });
  try {
    await Promise.race([Promise.allSettled(handoffs), boundPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

export function isPositiveRemoteDeliveryFrame(frame: ModelStreamFrame): boolean {
  switch (frame.type) {
    case "turn_start":
      return typeof frame.responseId === "string" && frame.responseId.length > 0;
    case "reasoning_start":
    case "reasoning_delta":
    case "reasoning_end":
    case "text_delta":
    case "tool_call_start":
    case "tool_call_delta":
    case "tool_call_end":
    case "turn_end":
      return true;
    case "stream_error":
      return false;
  }
}

function sanitizeReasoningBlock(raw: ReasoningBlock): ReasoningBlock {
  return {
    type: "reasoning",
    origin: pickModelOrigin(raw.origin),
    ...(raw.summaryText !== undefined ? { summaryText: raw.summaryText } : {}),
    ...(raw.signature !== undefined ? { signature: raw.signature } : {}),
    ...(raw.encryptedContent !== undefined ? { encryptedContent: raw.encryptedContent } : {}),
    ...(raw.redactedPayload !== undefined ? { redactedPayload: raw.redactedPayload } : {}),
    ...(raw.opaqueStep !== undefined ? { opaqueStep: raw.opaqueStep } : {}),
  };
}

export function assembleInterleavedAssistantBlocks(
  segments: readonly OrderedAssistantSegment[],
  toolCalls: readonly ToolCallItem[],
): AssistantBlock[] {
  const bySourceIndex = new Map<number, ToolCallItem>();
  for (const tc of toolCalls) {
    bySourceIndex.set(tc.sourceIndex, tc);
  }
  const emittedIndices = new Set<number>();
  const blocks: AssistantBlock[] = [];

  let i = 0;
  while (i < segments.length) {
    const seg = segments[i]!;
    if (seg.kind === "reasoning") {
      blocks.push(seg.block);
      i += 1;
      continue;
    }
    if (seg.kind === "text") {
      blocks.push(seg.part);
      i += 1;
      continue;
    }
    // Group contiguous tool_call segments and sort within the run by sourceIndex
    // (restoring protocol index order when e.g. tc.index 1 arrived before tc.index 0,
    // while keeping exact interleaving relative to surrounding text/reasoning blocks!).
    const runIndices: number[] = [];
    while (i < segments.length && segments[i]!.kind === "tool_call") {
      runIndices.push(
        (segments[i]! as Extract<OrderedAssistantSegment, { kind: "tool_call" }>).sourceIndex,
      );
      i += 1;
    }
    runIndices.sort((a, b) => a - b);
    for (const sIdx of runIndices) {
      const tc = bySourceIndex.get(sIdx);
      if (tc && !emittedIndices.has(sIdx)) {
        emittedIndices.add(sIdx);
        blocks.push(tc);
      }
    }
  }

  // Append any remaining tool calls (e.g., synthesized by afterTextOnlyTurn repair) in sourceIndex order.
  const remaining = toolCalls
    .filter((tc) => !emittedIndices.has(tc.sourceIndex))
    .sort((a, b) => a.sourceIndex - b.sourceIndex);
  blocks.push(...remaining);

  return blocks;
}

export interface ConsumeModelAttemptStreamInput {
  readonly admitStart?: AdmitStart;
  readonly writerEpoch: number;
  readonly runId: string;
  readonly attemptId: string;
  readonly target: ModelTargetDescriptor;
  readonly systemPrompt?: string;
  readonly messages: readonly ProjectedModelMessage[];
  readonly tools: readonly ProjectedToolDeclaration[];
  readonly toolChoice?: "auto" | "none";
  readonly maxOutputTokens: number;
  readonly temperature?: number;
  readonly stopSequences?: readonly string[];
  readonly continuationToken?: ContinuationHandle;
  readonly inlineToolDeltas?: readonly InlineToolDelta[];
  readonly modelPort: ModelPort;
  readonly attemptAbortSignal: AbortSignal;
  readonly isRunAborted: () => boolean;
  readonly isConvergenceStep: boolean;
  readonly exposeRawReasoningProgress: boolean;
  readonly scheduler: ToolCallStreamSink;
  readonly eventHub: DualSpeedEventHub;
  readonly onPositiveRemoteDelivery: () => Promise<void>;
}

export interface ModelAttemptStreamResult {
  readonly stopReason: AssistantTurnItem["stopReason"];
  readonly attemptUsage?: NormalizedTokenUsage;
  readonly responseId?: string;
  readonly streamErrorFrame?: Extract<ModelStreamFrame, { type: "stream_error" }>;
  readonly receivedTurnEnd: boolean;
  readonly streamStarted: boolean;
  readonly remoteDelivered: boolean;
  readonly provenUndelivered: boolean;
  readonly turnText: string;
  recordRepairedToolSourceIndex(sourceIndex: number): void;
  assembleBlocks(toolCalls: readonly ToolCallItem[]): AssistantBlock[];
}

/**
 * Consumes a single model attempt stream with monotonic `frameSeq` deduplication,
 * Positive-remote-delivery reconciliation before abort checks, pure 5-field
 * `ModelOrigin` enforcement on both `TextPart` and `ReasoningBlock`,
 * and exact chronological block interleaving.
 */
export async function consumeModelAttemptStream(
  input: ConsumeModelAttemptStreamInput,
): Promise<ModelAttemptStreamResult> {
  const orderedSegments: OrderedAssistantSegment[] = [];
  const textSegmentsByKey = new Map<string, Extract<OrderedAssistantSegment, { kind: "text" }>>();
  const seenToolSourceIndices = new Set<number>();
  let currentImplicitTextKey: string | undefined;
  let implicitTextCounter = 0;

  let stopReason: AssistantTurnItem["stopReason"] = "end_turn";
  let attemptUsage: NormalizedTokenUsage | undefined;
  let responseId: string | undefined;
  let streamErrorFrame: Extract<ModelStreamFrame, { type: "stream_error" }> | undefined;
  let receivedTurnEnd = false;
  let lastFrameSeq = -1;
  let streamStarted = false;
  let remoteDelivered = false;
  let provenUndelivered = false;

  const recordToolSourceIndexSegment = (sourceIndex: number): void => {
    if (!seenToolSourceIndices.has(sourceIndex)) {
      seenToolSourceIndices.add(sourceIndex);
      orderedSegments.push({ kind: "tool_call", sourceIndex });
    }
  };

  let iterator: AsyncIterator<ModelStreamFrame> | undefined;
  let iteratorDone = false;
  const closeIterator = () => {
    if (!iterator || iteratorDone) return;
    iteratorDone = true;
    try { void iterator.return?.().catch(() => undefined); }
    catch { /* A cleanup failure does not replace the recorded stream outcome. */ }
  };
  try {
    if (!input.isRunAborted()) {
      let first: ReturnType<typeof nextWithAbort<ModelStreamFrame>> | undefined = beginAtAuthority(
        input.admitStart, { kind: "model", runId: input.runId, writerEpoch: input.writerEpoch },
        input.attemptAbortSignal, () => {
          if (input.isRunAborted()) throw new ExecutionStartRefusedError("cancelled_before_dispatch", "cancelled", "Cancelled before model startup.");
          streamStarted = true;
          const stream = input.modelPort.stream({
            runId: input.runId,
            attemptId: input.attemptId,
            target: input.target,
            systemPrompt: input.systemPrompt,
            messages: input.messages,
            tools: input.tools,
            ...(input.toolChoice ? { toolChoice: input.toolChoice } : {}),
            maxOutputTokens: input.maxOutputTokens,
            ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
            ...(input.stopSequences ? { stopSequences: input.stopSequences } : {}),
            ...(input.continuationToken ? { continuationToken: input.continuationToken } : {}),
            ...(input.inlineToolDeltas ? { inlineToolDeltas: input.inlineToolDeltas } : {}),
            abortSignal: input.attemptAbortSignal,
          });

          iterator = stream[Symbol.asyncIterator]();
          return nextWithAbort(iterator!, input.attemptAbortSignal, closeIterator);
        },
      );
      while (true) {
        const stepRes = await (first ?? nextWithAbort(iterator!, input.attemptAbortSignal, closeIterator));
        first = undefined;
        if ("aborted" in stepRes || stepRes.done) {
          if (!("aborted" in stepRes)) iteratorDone = true;
          break;
        }
        const frame = stepRes.value;

        if (frame.frameSeq !== undefined) {
          if (frame.frameSeq <= lastFrameSeq) continue;
          lastFrameSeq = frame.frameSeq;
        }

        // Positive-remote-delivery reconciliation:
        //   1. Preserve explicit `stream_error(undelivered: true)` even if racing with abort;
        //   2. Reconcile positive remote delivery evidence BEFORE checking cancel/deadline;
        //   3. Cancel/deadline still stops any subsequent frame processing or tool dispatch immediately.
        if (frame.type === "stream_error") {
          streamErrorFrame = frame;
          if (frame.undelivered === true) {
            provenUndelivered = true;
          }
          break;
        }

        if (isPositiveRemoteDeliveryFrame(frame) && !remoteDelivered) {
          remoteDelivered = true;
          await input.onPositiveRemoteDelivery();
        }

        if (frame.type === "turn_end") {
          receivedTurnEnd = true;
          stopReason = frame.stopReason;
          attemptUsage = frame.usage;
          if (frame.responseId) responseId = frame.responseId;
        }

        if (input.isRunAborted()) {
          break;
        }

        switch (frame.type) {
          case "turn_start":
            if (frame.responseId) responseId = frame.responseId;
            break;
          case "reasoning_start":
            currentImplicitTextKey = undefined;
            break;
          case "reasoning_delta":
            if (input.exposeRawReasoningProgress) {
              input.eventHub.publishProgress({
                channel: "progress",
                runId: input.runId,
                type: "reasoning_delta",
                text: frame.text,
              });
            }
            break;
          case "reasoning_end":
            currentImplicitTextKey = undefined;
            orderedSegments.push({
              kind: "reasoning",
              block: sanitizeReasoningBlock(frame.block),
            });
            break;
          case "text_delta": {
            let segKey: string;
            let blockId: string;
            if (frame.blockId !== undefined) {
              segKey = `explicit:${frame.blockId}`;
              blockId = frame.blockId;
              currentImplicitTextKey = undefined;
            } else {
              if (!currentImplicitTextKey) {
                currentImplicitTextKey = `implicit:${implicitTextCounter++}`;
              }
              segKey = currentImplicitTextKey;
              blockId = segKey;
            }
            const existingSeg = textSegmentsByKey.get(segKey);
            if (existingSeg) {
              existingSeg.part = {
                ...existingSeg.part,
                text: existingSeg.part.text + frame.text,
                ...(frame.phase ? { phase: frame.phase } : {}),
                ...(frame.itemId ? { itemId: frame.itemId } : {}),
              };
            } else {
              const part: TextPart = {
                type: "text",
                text: frame.text,
                blockId,
                ...(frame.phase ? { phase: frame.phase } : {}),
                ...(frame.itemId ? { itemId: frame.itemId } : {}),
                origin: pickModelOrigin(input.target),
              };
              const seg: Extract<OrderedAssistantSegment, { kind: "text" }> = {
                kind: "text",
                key: segKey,
                part,
              };
              textSegmentsByKey.set(segKey, seg);
              orderedSegments.push(seg);
            }
            if (frame.text.length > 0) {
              input.eventHub.publishProgress({
                channel: "progress",
                runId: input.runId,
                type: "text_delta",
                blockId,
                text: frame.text,
              });
            }
            break;
          }
          case "tool_call_start":
            currentImplicitTextKey = undefined;
            if (!input.isConvergenceStep) {
              recordToolSourceIndexSegment(frame.sourceIndex);
              input.scheduler.onToolCallStart(
                frame.sourceIndex,
                frame.providerCallId,
                frame.name,
              );
            }
            break;
          case "tool_call_delta":
            if (!input.isConvergenceStep) {
              recordToolSourceIndexSegment(frame.sourceIndex);
              input.scheduler.onToolCallDelta(
                frame.sourceIndex,
                frame.providerCallId,
                frame.argsFragment,
              );
            }
            break;
          case "tool_call_end":
            if (!input.isConvergenceStep) {
              recordToolSourceIndexSegment(frame.sourceIndex);
              await input.scheduler.onToolCallEnd(frame.sourceIndex, frame.providerCallId);
            }
            break;
          case "turn_end":
            receivedTurnEnd = true;
            stopReason = frame.stopReason;
            attemptUsage = frame.usage;
            if (frame.responseId) responseId = frame.responseId;
            break;
        }
      }
    }
  } catch (err) {
    const errorObj = err instanceof Error ? err : new Error(String(err));
    const zeroConsumption = !streamStarted ||
      (err as { readonly zeroConsumption?: unknown } | null | undefined)?.zeroConsumption === true;
    if (zeroConsumption) {
      provenUndelivered = true;
    }
    streamErrorFrame = {
      type: "stream_error",
      error: errorObj,
      retryable: false,
      ...(zeroConsumption ? { undelivered: true } : {}),
    };
  } finally {
    closeIterator();
  }

  const turnText = assistantTurnText(orderedSegments.flatMap(s => s.kind === "text" ? [s.part] : []));

  return {
    stopReason,
    ...(attemptUsage ? { attemptUsage } : {}),
    ...(responseId ? { responseId } : {}),
    ...(streamErrorFrame ? { streamErrorFrame } : {}),
    receivedTurnEnd,
    streamStarted,
    remoteDelivered,
    provenUndelivered,
    turnText,
    recordRepairedToolSourceIndex: recordToolSourceIndexSegment,
    assembleBlocks: (toolCalls) => assembleInterleavedAssistantBlocks(orderedSegments, toolCalls),
  };
}
