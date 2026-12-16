import { isDeepStrictEqual } from "node:util";
import { NON_COOPERATIVE_ABORT_GRACE_MS } from "./writer-liveness.js";
import { ModelStreamLimitError } from "./run-limits.js";
import { assertStartDeadline, beginAtAuthority } from "./start-admission.js";
import {
  assistantTurnText,
  isCompleteTurn,
  isSameReasoningOrigin,
  mergeAttemptUsage,
  pickModelOrigin,
  type AdmitStart,
  ExecutionStartRefusedError,
  StaleWriterEpochError,
  type AssistantBlock,
  type AssistantTurnItem,
  type ContinuationHandle,
  type InlineToolDelta,
  type ModelPort,
  type ModelStreamFrame,
  type ModelStreamRequest,
  type ModelTargetDescriptor,
  type NormalizedTokenUsage,
  type ProjectedModelMessage,
  type ProjectedToolDeclaration,
  type ReasoningBlock,
  type TextPart,
  type ToolCallItem,
} from "./contracts.js";
import type { DualSpeedEventHub } from "./memory-journal.js";

type AssistantSegment = { readonly outputIndex?: number } & (
  | { readonly kind: "reasoning"; block?: ReasoningBlock }
  | { readonly kind: "text"; part: TextPart }
  | { readonly kind: "tool_call"; readonly sourceIndex: number }
);

export interface ToolCallStreamSink {
  readonly priorToolActivity?: import("./contracts.js").ToolActivity;
  onToolCallStart(sourceIndex: number, providerCallId: string, name: string): void;
  onToolCallDelta(sourceIndex: number, providerCallId: string, argsFragment: string): void;
  onToolCallEnd(sourceIndex: number, providerCallId: string, release?: "after_turn"): Promise<void>;
  closeCalls(): {
    readonly complete: boolean;
    readonly toolCalls: readonly ToolCallItem[];
    readonly invalidCallErrors: Readonly<Record<string, string>>;
  };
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

/** Only for reads and proposals. A late value can neither advance the caller nor run a continuation. */
export async function readWhileActive<T>(
  signal: AbortSignal, read: () => Promise<T> | T,
): Promise<T | undefined> {
  if (signal.aborted) return;
  const pending = read();
  if (pending instanceof Promise || (pending && typeof pending === "object" && "then" in pending)) {
    const result = await racePromiseWithAbortSignal(Promise.resolve(pending), signal);
    if (!result.aborted && !signal.aborted) return result.value;
    return;
  }
  if (!signal.aborted) return pending;
}

export async function waitBoundedHandoffs(
  handoffs: readonly Promise<void>[],
  graceMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (handoffs.length === 0 || graceMs <= 0 || signal?.aborted) {
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort!: () => void;
  const boundPromise = new Promise<void>((resolve) => {
    onAbort = () => resolve();
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => resolve(), graceMs);
  });
  try {
    await Promise.race([Promise.allSettled(handoffs), boundPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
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

function assembleAssistantBlocks(
  segments: AssistantSegment[],
  toolCalls: readonly ToolCallItem[],
): { blocks: AssistantBlock[]; complete: boolean } {
  const bySourceIndex = new Map(toolCalls.map(call => [call.sourceIndex, call]));
  const blocks: AssistantBlock[] = [];
  let complete = true;
  if (segments.some(seg => seg.outputIndex !== undefined)) {
    // No array indexed by a remote number. Missing/unsupported non-tool
    // items can leave gaps. The protocol decoder checks wire completeness.
    segments.sort((a, b) => a.outputIndex! - b.outputIndex!);
    let lastIndex = -1, lastTool = -1;
    for (const seg of segments) {
      const index = seg.outputIndex;
      if (index === undefined || !Number.isSafeInteger(index) || index <= lastIndex) complete = false;
      else lastIndex = index;
      if (seg.kind === "tool_call") {
        if (seg.sourceIndex <= lastTool) complete = false;
        lastTool = seg.sourceIndex;
      }
    }
  } else {
    // Legacy ports order only tools. Preserve surrounding text/reading order.
    for (let i = 0; i < segments.length;) {
      if (segments[i]!.kind !== "tool_call") { i++; continue; }
      const start = i;
      while (segments[i]?.kind === "tool_call") i++;
      if (i > start + 1) {
        const run = segments.slice(start, i) as Extract<AssistantSegment, { kind: "tool_call" }>[];
        run.sort((a, b) => a.sourceIndex - b.sourceIndex);
        for (const [offset, seg] of run.entries()) segments[start + offset] = seg;
      }
    }
  }
  for (const seg of segments) {
    const block = seg.kind === "tool_call" ? bySourceIndex.get(seg.sourceIndex) :
      seg.kind === "text" ? seg.part : seg.block;
    if (block) blocks.push(block);
    else complete = false;
  }
  return { blocks, complete };
}

export interface ConsumeModelAttemptStreamInput {
  readonly admitStart?: AdmitStart;
  readonly deadlineAtMs?: number;
  readonly writerEpoch: number;
  readonly inputVersion: number;
  readonly appendCommandId?: string;
  readonly onStart: () => () => void;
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
  readonly preparedInput?: ModelStreamRequest["preparedInput"];
  readonly inlineToolDeltas?: readonly InlineToolDelta[];
  readonly modelPort: ModelPort;
  readonly attemptAbort: AbortController;
  readonly limits: { modelIdleTimeoutMs: number; maxModelStreamBytes: number; maxModelStreamFrames: number };
  readonly onIdleTimer: (timer?: ReturnType<typeof setTimeout>) => void;
  readonly modelIdleWarnThresholdRatio?: number;
  readonly isRunAborted: () => boolean;
  readonly isConvergenceStep: boolean;
  readonly exposeRawReasoningProgress: boolean;
  readonly scheduler: ToolCallStreamSink;
  readonly eventHub: DualSpeedEventHub;
  readonly onPositiveRemoteDelivery: () => Promise<void>;
  readonly checkControl?: () => Promise<void>;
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
  readonly assistantBlocks: readonly AssistantBlock[];
  readonly invalidCallErrors?: Readonly<Record<string, string>>;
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
  const segments: AssistantSegment[] = [];
  const textSegmentsByKey = new Map<string, Extract<AssistantSegment, { kind: "text" }>>();
  const openReasoning = new Map<number | undefined, Extract<AssistantSegment, { kind: "reasoning" }>>();
  const toolPositions = new Map<number, number | undefined>();
  let currentImplicitTextKey: string | undefined;
  let implicitTextCounter = 0;

  let stopReason: AssistantTurnItem["stopReason"] = "end_turn";
  let attemptUsage: NormalizedTokenUsage | undefined;
  let responseId: string | undefined;
  let streamErrorFrame: Extract<ModelStreamFrame, { type: "stream_error" }> | undefined;
  let receivedTurnEnd = false;
  let lastFrameSeq = -1;
  const bySequence = new Map<number, ModelStreamFrame>();
  let conflicting = false;
  let streamStarted = false;
  let closeOffers: (() => void) | undefined;
  let remoteDelivered = false;
  let provenUndelivered = false;

  const recordTool = (sourceIndex: number, outputIndex?: number): void => {
    if (!toolPositions.has(sourceIndex)) {
      toolPositions.set(sourceIndex, outputIndex);
      segments.push({ kind: "tool_call", sourceIndex, outputIndex });
    } else if (outputIndex !== undefined && toolPositions.get(sourceIndex) !== outputIndex) conflicting = true;
  };

  let iterator: AsyncIterator<ModelStreamFrame> | undefined;
  let iteratorDone = false;
  let bytes = 0, frames = 0;
  const { modelIdleTimeoutMs, maxModelStreamBytes, maxModelStreamFrames } = input.limits;
  let idle: ReturnType<typeof setTimeout> | undefined;
  let idleError: ModelStreamLimitError | undefined;
  const warnAt = modelIdleTimeoutMs * (input.modelIdleWarnThresholdRatio ?? 0);
  let idleMs = 0, since = 0;
  const observation = () => ({ timeoutMs: modelIdleTimeoutMs, framesReceived: frames, idleMs: Math.floor(idleMs) });

  // Only waiting for the iterator consumes the idle budget. Sample on frame
  // arrival too: an uninterrupted chain of empty promises can starve timers.
  const sampleIdle = () => {
    const previous = idleMs;
    idleMs = performance.now() - since;
    if (previous < warnAt && idleMs >= warnAt) {
      input.eventHub.publishProgress({
        channel: "progress", runId: input.runId, type: "model_idle_warning", ...observation(),
      });
    }
    if (idleMs >= modelIdleTimeoutMs)
      return new ModelStreamLimitError("Model stream idle timeout.", "deadline_exceeded",
        { kind: "model_idle_timeout", ...observation() });
  };
  const armIdle = () => {
    const next = idleMs < warnAt ? warnAt : modelIdleTimeoutMs;
    idle = setTimeout(() => {
      if (input.attemptAbort.signal.aborted) return;
      idleError = sampleIdle();
      if (idleError) input.attemptAbort.abort(idleError);
      else armIdle();
    }, Math.ceil(since + next - performance.now()));
    input.onIdleTimer(idle);
  };
  const resetIdle = () => {
    if (idle) { clearTimeout(idle); idle = undefined; input.onIdleTimer(); }
  };
  const pull = (deadlineAtMs?: number) => {
    if (modelIdleTimeoutMs) {
      since = performance.now() - idleMs;
      armIdle();
    }
    if (frames === 0) assertStartDeadline(deadlineAtMs);
    return nextWithAbort(iterator!, input.attemptAbort.signal, closeIterator);
  };
  let closing: Promise<void> | undefined;
  const closeIterator = () => {
    if (!iterator || iteratorDone) return;
    iteratorDone = true;
    try { closing = iterator.return?.().then(() => undefined, () => undefined); }
    catch { /* A cleanup failure does not replace the recorded stream outcome. */ }
  };
  try {
    if (!input.isRunAborted()) {
      const stream = input.modelPort.stream.bind(input.modelPort);
      const request: ModelStreamRequest = {
        runId: input.runId,
        attemptId: input.attemptId,
        priorToolActivity: input.scheduler.priorToolActivity,
        target: input.target,
        systemPrompt: input.systemPrompt,
        messages: input.messages,
        tools: input.tools,
        ...(input.toolChoice ? { toolChoice: input.toolChoice } : {}),
        maxOutputTokens: input.maxOutputTokens,
        ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
        ...(input.stopSequences ? { stopSequences: input.stopSequences } : {}),
        ...(input.continuationToken ? { continuationToken: input.continuationToken } : {}),
        ...(input.preparedInput && { preparedInput: input.preparedInput }),
        ...(input.inlineToolDeltas ? { inlineToolDeltas: input.inlineToolDeltas } : {}),
        abortSignal: input.attemptAbort.signal,
      };
      let first: ReturnType<typeof nextWithAbort<ModelStreamFrame>> | undefined = beginAtAuthority(
        input.admitStart, { kind: "model", runId: input.runId, writerEpoch: input.writerEpoch,
          attemptId: input.attemptId, inputVersion: input.inputVersion, appendCommandId: input.appendCommandId,
          deadlineAtMs: input.deadlineAtMs },
        input.attemptAbort.signal, deadlineAtMs => {
          if (input.isRunAborted()) throw new ExecutionStartRefusedError("cancelled_before_dispatch", "cancelled", "Cancelled before model startup.");
          assertStartDeadline(deadlineAtMs);
          closeOffers = input.onStart();
          streamStarted = true;
          iterator = stream(request)[Symbol.asyncIterator]();
          return pull(deadlineAtMs);
        },
      );
      while (true) {
        const stepRes = await (first ?? pull());
        resetIdle();
        if (idleError) throw idleError;
        first = undefined;
        if ("aborted" in stepRes) break;
        if (!stepRes.done) frames++;
        const expired = modelIdleTimeoutMs && !input.attemptAbort.signal.aborted ? sampleIdle() : undefined;
        if (stepRes.done) {
          iteratorDone = true;
          if (expired) throw expired;
          break;
        }
        const frame = stepRes.value;
        // Even a conflicting replay can prove a higher charge. Observe it before
        // frame deduplication, the terminal fence and the stream size limits.
        if ((frame.type === "turn_end" || frame.type === "stream_error") && frame.usage && Object.keys(frame.usage).length) {
          attemptUsage = mergeAttemptUsage(attemptUsage, frame.type === "stream_error"
            ? { ...frame.usage, authoritative: false } : frame.usage);
        }
        const duplicate = frame.frameSeq !== undefined && frame.frameSeq <= lastFrameSeq;
        const empty = frame.type === "text_delta" || frame.type === "reasoning_delta"
          ? !frame.text : frame.type === "tool_call_delta" && !frame.argsFragment;
        if (expired) throw expired;
        if (!empty && !duplicate && frame.type !== "turn_start" && frame.type !== "reasoning_start") idleMs = 0;

        // Count even repeated and empty frames before they can consume slots.
        for (const value of Object.values(frame)) if (typeof value === "string") bytes += Buffer.byteLength(value);
        if (frame.type === "reasoning_end") {
          for (const value of Object.values(frame.block)) if (typeof value === "string") bytes += Buffer.byteLength(value);
          for (const value of Object.values(frame.block.origin)) if (typeof value === "string") bytes += Buffer.byteLength(value);
        }
        const overflow = frames > maxModelStreamFrames || bytes > maxModelStreamBytes;
        if (duplicate) {
          if (overflow) throw new ModelStreamLimitError("Model stream exceeds its byte or frame limit.");
          if (!isDeepStrictEqual(frame, bySequence.get(frame.frameSeq!))) conflicting = true;
          continue;
        }
        if (frame.frameSeq !== undefined) {
          lastFrameSeq = frame.frameSeq;
          if (!overflow) bySequence.set(frame.frameSeq, frame);
        }

        if (frame.type === "turn_end" || frame.type === "stream_error") closeOffers?.();

        // Positive-remote-delivery reconciliation:
        //   1. Preserve explicit `stream_error(undelivered: true)` even if racing with abort;
        //   2. Reconcile positive remote delivery evidence BEFORE checking cancel/deadline;
        //   3. Cancel/deadline still stops any subsequent frame processing or tool dispatch immediately.
        if (frame.type === "stream_error") {
          streamErrorFrame = frame;
          if (frame.undelivered === true && !frame.usage) {
            provenUndelivered = true;
          }
          break;
        }

        if (isPositiveRemoteDeliveryFrame(frame) && !remoteDelivered) {
          remoteDelivered = true;
          await input.onPositiveRemoteDelivery();
        }

        if (frame.type === "tool_call_end" && input.checkControl) await input.checkControl();
        if (receivedTurnEnd) {
          // Wire adapters have already consumed terminal usage trailers.
          conflicting = true;
          if (overflow) throw new ModelStreamLimitError("Model stream exceeds its byte or frame limit.");
          continue;
        }
        if (frame.type === "turn_end") {
          receivedTurnEnd = true;
          stopReason = frame.stopReason;
          if (frame.responseId && responseId && frame.responseId !== responseId) conflicting = true;
          if (frame.responseId) responseId = frame.responseId;
        }

        if (input.isRunAborted()) {
          break;
        }

        if (overflow) throw new ModelStreamLimitError("Model stream exceeds its byte or frame limit.");

        switch (frame.type) {
          case "turn_start":
            if (frame.responseId && responseId && frame.responseId !== responseId) conflicting = true;
            if (frame.responseId) responseId = frame.responseId;
            break;
          case "reasoning_start":
          case "reasoning_delta":
          case "reasoning_end": {
            currentImplicitTextKey = undefined;
            const { outputIndex } = frame;
            let seg = openReasoning.get(outputIndex);
            if (!seg) {
              seg = { kind: "reasoning", outputIndex };
              openReasoning.set(outputIndex, seg);
              segments.push(seg);
            } else if (frame.type === "reasoning_start") conflicting = true;
            if (frame.type === "reasoning_end") {
              if (!isSameReasoningOrigin(frame.block.origin, input.target)) conflicting = true;
              seg.block = sanitizeReasoningBlock(frame.block);
              openReasoning.delete(outputIndex);
            } else if (frame.type === "reasoning_delta" && input.exposeRawReasoningProgress) {
              input.eventHub.publishProgress({
                channel: "progress",
                runId: input.runId,
                type: "reasoning_delta",
                text: frame.text,
              });
            }
            break;
          }
          case "text_delta": {
            let segKey: string;
            let blockId: string;
            if (frame.blockId !== undefined) {
              segKey = `explicit:${frame.blockId}`;
              blockId = frame.blockId;
              currentImplicitTextKey = undefined;
            } else if (frame.outputIndex !== undefined) {
              blockId = segKey = `indexed:${frame.outputIndex}`;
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
              const { phase, itemId } = existingSeg.part;
              if (existingSeg.outputIndex !== frame.outputIndex ||
                  (phase && frame.phase && phase !== frame.phase) ||
                  (itemId && frame.itemId && itemId !== frame.itemId)) conflicting = true;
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
              const seg: Extract<AssistantSegment, { kind: "text" }> = {
                kind: "text",
                outputIndex: frame.outputIndex,
                part,
              };
              textSegmentsByKey.set(segKey, seg);
              segments.push(seg);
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
              recordTool(frame.sourceIndex, frame.outputIndex);
              input.scheduler.onToolCallStart(
                frame.sourceIndex,
                frame.providerCallId,
                frame.name,
              );
            }
            break;
          case "tool_call_delta":
            if (!input.isConvergenceStep) {
              recordTool(frame.sourceIndex, frame.outputIndex);
              input.scheduler.onToolCallDelta(
                frame.sourceIndex,
                frame.providerCallId,
                frame.argsFragment,
              );
            }
            break;
          case "tool_call_end":
            if (!input.isConvergenceStep) {
              recordTool(frame.sourceIndex, frame.outputIndex);
              await input.scheduler.onToolCallEnd(frame.sourceIndex, frame.providerCallId, frame.release);
            }
            break;
        }
      }
    }
  } catch (err) {
    const errorObj = idleError ?? (err instanceof Error ? err : new Error(String(err)));
    if (errorObj instanceof ModelStreamLimitError || errorObj instanceof RangeError) input.attemptAbort.abort(errorObj);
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
    closeOffers?.();
    resetIdle();
    closeIterator();
    // A replacement driver may proceed immediately. Account for the old
    // transport until its pending iterator acknowledges disposal or times out.
    if (closing && input.attemptAbort.signal.reason instanceof StaleWriterEpochError) {
      await waitBoundedHandoffs([closing], NON_COOPERATIVE_ABORT_GRACE_MS);
    }
  }

  const { toolCalls, invalidCallErrors, complete } = input.scheduler.closeCalls();
  const { blocks: assistantBlocks, complete: blocksComplete } = assembleAssistantBlocks(segments, toolCalls);
  if ((conflicting || !complete || !blocksComplete) && isCompleteTurn(stopReason)) stopReason = "incomplete";
  if (conflicting && attemptUsage) attemptUsage = { ...attemptUsage, authoritative: false };

  return {
    stopReason,
    ...(attemptUsage ? { attemptUsage } : {}),
    ...(responseId && isCompleteTurn(stopReason) ? { responseId } : {}),
    ...(streamErrorFrame ? { streamErrorFrame } : {}),
    receivedTurnEnd,
    streamStarted,
    remoteDelivered,
    provenUndelivered,
    assistantBlocks,
    turnText: assistantTurnText(assistantBlocks),
    ...(Object.keys(invalidCallErrors).length ? { invalidCallErrors } : {}),
  };
}
