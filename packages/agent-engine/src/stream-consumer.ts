import { isDeepStrictEqual } from "node:util";
import { ModelStreamLimitError, scheduleDeadline, waitForPort } from "./run-limits.js";
import { assertStartDeadline, beginAtAuthority } from "./start-admission.js";
import {
  assistantTurnText,
  isCompleteTurn,
  isSameReasoningOrigin,
  mergeAttemptUsage,
  pickModelOrigin,
  type AdmitStart,
  ExecutionStartRefusedError,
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
import type { QueuedInput, RunInboxCoordinator } from "./run-inbox.js";

type AssistantSegment = { readonly outputIndex?: number } & (
  | { readonly kind: "reasoning"; block?: ReasoningBlock }
  | { readonly kind: "text"; part: TextPart }
  | { readonly kind: "tool_call"; readonly sourceIndex: number }
);

export interface ToolCallStreamSink {
  notifyPendingGateCleared(): void;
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

/** Frame pulls and steering confirmations are evidence only if the original reply wins.
 * Close the window before disposing the transport, which may itself settle the reply. */
async function readModelReply<T>(
  signal: AbortSignal, read: () => Promise<T>,
): Promise<T | { readonly aborted: true }> {
  if (signal.aborted) return { aborted: true };
  let onAbort!: () => void;
  const abortPromise = new Promise<{ readonly aborted: true }>((resolve) => {
    onAbort = () => resolve({ aborted: true });
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([abortPromise, read()]);
  } finally {
    signal.removeEventListener("abort", onAbort);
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

function isPositiveRemoteDeliveryFrame(frame: ModelStreamFrame): boolean {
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
  readonly deadlineAtMs: () => number | undefined;
  readonly writerEpoch: () => number;
  readonly inputVersion: number;
  readonly step: number;
  readonly staged: readonly QueuedInput[];
  readonly inbox: RunInboxCoordinator;
  readonly canStart: () => boolean | Promise<void>;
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
  readonly runSignal: AbortSignal;
  readonly limits: { modelIdleTimeoutMs: number; maxModelStreamBytes: number; maxModelStreamFrames: number; steerHandoffGraceMs: number };
  readonly onIdleTimer: (timer?: ReturnType<typeof setTimeout>) => void;
  readonly modelIdleWarnThresholdRatio?: number;
  readonly isConvergenceStep: boolean;
  readonly exposeRawReasoningProgress: boolean;
  readonly scheduler: ToolCallStreamSink;
  readonly eventHub: DualSpeedEventHub;
  readonly checkControl?: (signal: AbortSignal) => Promise<void>;
}

export interface ModelAttemptStreamResult {
  readonly stopReason: AssistantTurnItem["stopReason"];
  readonly attemptUsage?: NormalizedTokenUsage;
  readonly responseId?: string;
  readonly streamErrorFrame?: Extract<ModelStreamFrame, { type: "stream_error" }>;
  readonly receivedTurnEnd: boolean;
  readonly contact: "unstarted" | "started" | "received" | "undelivered";
  readonly turnText: string;
  readonly assistantBlocks: readonly AssistantBlock[];
  readonly invalidCallErrors?: Readonly<Record<string, string>>;
}

/** One physical model request and its ordered native directions. The end
 * frame retires unsent work. Only an offer already at the port gets grace.
 * Abnormal closure cuts off replies before either transport cleanup hook. */
function modelExchange(input: ConsumeModelAttemptStreamInput) {
  const { attemptId, step, inbox, staged, runSignal, scheduler, modelPort } = input;
  const reading = new AbortController(), sending = new AbortController(), transport = new AbortController();
  const steer = modelPort.steerInFlight?.bind(modelPort);
  let detach: (() => void) | undefined;
  let contact: ModelAttemptStreamResult["contact"] = "unstarted";
  let delivery: Promise<void> | undefined;
  let sent: AbortController | undefined;
  let grace: ReturnType<typeof scheduleDeadline> | undefined;
  let iterator: AsyncIterator<ModelStreamFrame> | undefined;
  let lastPull: Promise<IteratorResult<ModelStreamFrame>> | undefined;
  let disposal: Promise<boolean> | undefined;

  const awaitingReply = () => !!sent && !sent.signal.aborted;
  // A generator queues return() behind a pending next(). Interrupt the
  // request first, after cutting off both sources of late acknowledgements.
  function dispose() {
    if (!reading.signal.aborted || awaitingReply()) return;
    const active = iterator;
    iterator = undefined;
    transport.abort(reading.signal.reason);
    if (!active) return;
    let closing: Promise<IteratorResult<ModelStreamFrame>> | undefined;
    try { closing = active.return?.(); }
    catch { /* Cleanup cannot replace an already observed outcome. */ }
    disposal = waitForPort(Promise.allSettled([lastPull, closing]));
  }
  const stop = (reason: unknown, keepOffer = false) => {
    closeOffers(keepOffer);
    reading.abort(reason);
    dispose();
  };
  const cancel = () => stop(runSignal.reason);
  if (runSignal.aborted) cancel();
  else runSignal.addEventListener("abort", cancel, { once: true });
  const finishProgress = input.checkControl || steer
    ? input.eventHub.beginModelProgress(!!input.checkControl, () =>
        !reading.signal.aborted && !inbox.pendingSteer(attemptId)) : undefined;

  // Re-enter the authority only after a pending local control has resolved.
  // Waiting inside it would block the very control we need to observe.
  async function start<T>(
    signal: AbortSignal, begin: (deadline?: number) => Promise<T>, initial = false,
  ): Promise<T> {
    for (;;) {
      let pending: Promise<void> | undefined;
      try {
        return await beginAtAuthority(input.admitStart, {
          kind: "model", runId: input.runId, writerEpoch: input.writerEpoch(), deadlineAtMs: input.deadlineAtMs(),
          ...(initial && { attemptId, inputVersion: input.inputVersion,
            appendCommandId: staged.find(entry => entry.kind === "append_input")?.commandId }),
        }, signal, deadline => {
          const permit = input.canStart();
          if (permit !== true) {
            if (permit) pending = permit;
            throw new ExecutionStartRefusedError("cancelled_before_dispatch", "cancelled", "Model dispatch is fenced.");
          }
          if (initial) {
            contact = "started";
            detach = inbox.attach(attemptId, onSteer);
          }
          return begin(deadline);
        });
      } catch (error) {
        if (!pending) throw error;
        await readWhileActive(signal, () => pending);
      }
    }
  }

  async function deliver(offer: NonNullable<ModelPort["steerInFlight"]>) {
    const { signal } = sending;
    let confirmed: QueuedInput | undefined;
    try {
      if (input.checkControl) await input.checkControl(signal);
      confirmed = await start(signal, async () => {
        // Synchronization may have discovered an earlier command. Choose
        // the head only at the physical send, inside the start authority.
        const next = inbox.nextSteer(attemptId, staged);
        if (!next) return;
        sent = new AbortController();
        const reply = await readModelReply(sent.signal, () => offer(attemptId, next.parts));
        return reply === true ? next : undefined;
      });
    } catch { /* A failed check or an unverified offer requires replay. */ }
    finally {
      grace?.();
      sent = undefined;
      dispose();
    }
    if (!confirmed) {
      if (!signal.aborted) stop(new DOMException("Unverified steer", "AbortError"));
      return;
    }
    // The port won. Do not re-admit this evidence under the dispatch gate.
    contact = "received";
    await inbox.commitDelivered([confirmed], step, attemptId);
    if (!signal.aborted && !inbox.pendingSteer(attemptId)) scheduler.notifyPendingGateCleared();
  }

  function offerNext() {
    if (delivery || !steer || sending.signal.aborted || !inbox.nextSteer(attemptId, staged)) return;
    delivery = Promise.resolve().then(() => deliver(steer));
    void delivery.then(() => { delivery = undefined; offerNext(); }, stop);
  }

  function onSteer() {
    // A later direction supersedes even a pending trailer. Do not dispose
    // the transport while an earlier offer can still be acknowledged.
    if (steer && !sending.signal.aborted) offerNext();
    else stop(new DOMException("Preempted by steer command", "AbortError"), true);
  }

  function closeOffers(clean: boolean) {
    if (!clean) sent?.abort();
    if (sending.signal.aborted) return;
    sending.abort();
    if (!sent || !clean) return;
    // An expired offer does not truncate a live trailer carrying usage.
    const expire = () => sent?.abort();
    if (input.limits.steerHandoffGraceMs > 0) grace = scheduleDeadline(Date.now() + input.limits.steerHandoffGraceMs, expire);
    else expire();
  }

  return {
    get contact() { return contact; },
    get awaitingReply() { return awaitingReply(); },
    signal: reading.signal,
    stop, closeOffers,
    first: <T>(request: Omit<ModelStreamRequest, "abortSignal">, begin: (deadline?: number) => Promise<T>) =>
      start(reading.signal, deadline => {
        iterator = modelPort.stream({ ...request, abortSignal: transport.signal })[Symbol.asyncIterator]();
        return begin(deadline);
      }, true),
    async next() {
      const reply = await readModelReply(reading.signal, () => {
        lastPull = iterator!.next();
        return lastPull;
      });
      if ("done" in reply && reply.done) iterator = undefined;
      return reply;
    },
    undelivered() { if (contact === "started") contact = "undelivered"; },
    async received(frame: ModelStreamFrame) {
      contact = "received";
      if (!staged.length) return;
      const interrupted = await inbox.commitDelivered(staged, step);
      // The original end frame already contains the complete result.
      if (interrupted && frame.type !== "turn_end") throw interrupted;
      offerNext();
    },
    async drain() {
      detach?.();
      if (iterator) stop(reading.signal.reason, true);
      try {
        if (delivery) await delivery;
      } finally {
        runSignal.removeEventListener("abort", cancel);
        finishProgress?.();
        if (disposal) await disposal;
      }
    },
  };
}

export async function consumeModelAttemptStream(input: ConsumeModelAttemptStreamInput): Promise<{
  stream: ModelAttemptStreamResult;
  steer?: QueuedInput;
  drained: Promise<void>;
}> {
  const exchange = modelExchange(input);
  const { signal, closeOffers } = exchange;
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
  let drained: Promise<void>;

  const recordTool = (sourceIndex: number, outputIndex?: number): void => {
    if (!toolPositions.has(sourceIndex)) {
      toolPositions.set(sourceIndex, outputIndex);
      segments.push({ kind: "tool_call", sourceIndex, outputIndex });
    } else if (outputIndex !== undefined && toolPositions.get(sourceIndex) !== outputIndex) conflicting = true;
  };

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
      if (signal.aborted) return;
      idleError = sampleIdle();
      if (idleError) exchange.stop(idleError);
      else armIdle();
    }, Math.ceil(since + next - performance.now()));
    input.onIdleTimer(idle);
  };
  const resetIdle = () => {
    if (idle) { clearTimeout(idle); idle = undefined; input.onIdleTimer(); }
  };
  const pull = (deadlineAtMs?: number) => {
    if (frames === 0) assertStartDeadline(deadlineAtMs);
    if (modelIdleTimeoutMs) {
      since = performance.now() - idleMs;
      armIdle();
    }
    // Observe the actual pull, including the first one inside admitStart.
    // Neither journal readback nor evidence commits are model silence.
    return exchange.next().then(reply => {
      resetIdle();
      if ("aborted" in reply) return reply;
      if (!reply.done) frames++;
      if (modelIdleTimeoutMs && !signal.aborted) idleError = sampleIdle();
      if (idleError) exchange.stop(idleError);
      if (reply.done) {
        closeOffers(receivedTurnEnd);
      } else if (reply.value.type === "turn_end" || reply.value.type === "stream_error") {
        closeOffers(reply.value.type === "turn_end");
      }
      return reply;
    }, error => {
      resetIdle();
      closeOffers(false);
      throw error;
    });
  };
  try {
    if (!signal.aborted) {
      const request: Omit<ModelStreamRequest, "abortSignal"> = {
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
      };
      let first: ReturnType<typeof pull> | undefined = exchange.first(request, pull);
      while (true) {
        const stepRes = await (first ?? pull());
        first = undefined;
        if ("aborted" in stepRes || stepRes.done) {
          if (idleError) throw idleError;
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
        // A reply that won the read owns its delivery and billing evidence.
        // Closing dispatch cannot revoke it or admit another proposal.
        if (!duplicate && frame.type === "stream_error") {
          streamErrorFrame = frame;
          if (frame.undelivered === true && !frame.usage) exchange.undelivered();
        } else if (!duplicate && exchange.contact !== "received" && isPositiveRemoteDeliveryFrame(frame)) {
          await exchange.received(frame);
        }
        if (idleError) throw idleError;
        if (streamErrorFrame) break;
        const empty = frame.type === "text_delta" || frame.type === "reasoning_delta"
          ? !frame.text : frame.type === "tool_call_delta" && !frame.argsFragment;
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

        if (frame.type === "tool_call_end" && input.checkControl) await input.checkControl(signal);
        if (signal.aborted) break;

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
      if (input.checkControl) await input.checkControl(signal);
    }
  } catch (err) {
    const errorObj = idleError ?? (err instanceof Error ? err : new Error(String(err)));
    exchange.stop(errorObj);
    const zeroConsumption = exchange.contact === "unstarted" ||
      (err as { readonly zeroConsumption?: unknown } | null | undefined)?.zeroConsumption === true;
    if (zeroConsumption) exchange.undelivered();
    streamErrorFrame = {
      type: "stream_error",
      error: errorObj,
      retryable: false,
      ...(zeroConsumption ? { undelivered: true } : {}),
    };
  } finally {
    closeOffers(receivedTurnEnd && !streamErrorFrame);
    resetIdle();
    // A genuinely pending native reply can overlap payment. A result
    // already received must be committed before deciding retry or withdrawal.
    const pending = exchange.awaitingReply;
    drained = exchange.drain();
    if (!pending) await drained;
  }

  const { toolCalls, invalidCallErrors, complete } = input.scheduler.closeCalls();
  const { blocks: assistantBlocks, complete: blocksComplete } = assembleAssistantBlocks(segments, toolCalls);
  if ((conflicting || !complete || !blocksComplete) && isCompleteTurn(stopReason)) stopReason = "incomplete";
  if (conflicting && attemptUsage) attemptUsage = { ...attemptUsage, authoritative: false };

  const stream = {
    stopReason, contact: exchange.contact,
    ...(attemptUsage ? { attemptUsage } : {}),
    ...(responseId && isCompleteTurn(stopReason) ? { responseId } : {}),
    ...(streamErrorFrame ? { streamErrorFrame } : {}),
    receivedTurnEnd,
    assistantBlocks,
    turnText: assistantTurnText(assistantBlocks),
    ...(Object.keys(invalidCallErrors).length ? { invalidCallErrors } : {}),
  };
  return { stream, steer: input.inbox.pendingSteer(input.attemptId), drained };
}
