import { type ModelChargeObserver, ModelFrameSequence, ModelOutput, readModelReply } from "./model-frames.js";
import { ModelStreamLimitError, scheduleDeadline, waitForPort } from "./run-limits.js";
import { assertStartDeadline } from "./start-admission.js";
import { JournalOperationFailure } from "./journal-state-reducer.js";
import {
  assistantTurnText,
  checkedAttemptUsage,
  isCompleteTurn,
  isSameReasoningOrigin,
  pickModelOrigin,
  type ExecutionStartRequest,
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
  type ToolCallItem,
} from "./contracts.js";
import type { DualSpeedEventHub } from "./memory-journal.js";
import type { QueuedInput, RunInboxCoordinator } from "./run-inbox.js";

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
    // A bill alone can raise the hold without confirming input consumption.
    case "usage":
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
  output: ModelOutput<ReasoningBlock>,
  toolCalls: readonly ToolCallItem[],
  target: ModelTargetDescriptor,
  complete: boolean,
): { blocks: AssistantBlock[]; complete: boolean } {
  const bySourceIndex = new Map(toolCalls.map(call => [call.sourceIndex, call]));
  const blocks: AssistantBlock[] = [];
  for (const seg of output.segments) {
    const block = seg.kind === "tool_call" ? bySourceIndex.get(seg.sourceIndex) :
      seg.kind === "text" ? {
        type: "text" as const, text: seg.text, blockId: seg.blockId, origin: pickModelOrigin(target),
        ...(seg.phase && { phase: seg.phase }), ...(seg.itemId && { itemId: seg.itemId }),
        ...(seg.refusal && { refusal: seg.refusal }),
      } : seg.block;
    if (block) blocks.push(block);
    else complete = false;
  }
  return { blocks, complete };
}

export interface ConsumeModelAttemptStreamInput {
  readonly observer?: ModelChargeObserver;
  readonly start: <T>(
    request: () => Omit<Extract<ExecutionStartRequest, { kind: "model" }>, "kind" | "runId" | "attemptId">,
    signal: AbortSignal, begin: (deadlineAtMs?: number) => Promise<T>,
  ) => Promise<T>;
  readonly deadlineAtMs: () => number | undefined;
  readonly writerEpoch: () => number;
  readonly inputVersion: number;
  readonly step: number;
  readonly enter?: <T>(begin: () => Promise<T>) => Promise<T>;
  readonly watchReceipt: () => () => void;
  readonly admitDirection?: (parts: QueuedInput["parts"], signal: AbortSignal) => boolean | Promise<boolean>;
  readonly staged: readonly QueuedInput[];
  readonly inbox: RunInboxCoordinator;
  readonly canStart: () => boolean;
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
  readonly unconfirmedUsage?: NormalizedTokenUsage;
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
  const { attemptId, step, inbox, staged, scheduler, modelPort } = input;
  const runSignal = input.observer?.signal
    ? AbortSignal.any([input.runSignal, input.observer.signal]) : input.runSignal;
  const reading = new AbortController(), sending = new AbortController(), transport = new AbortController();
  const steer = modelPort.steerInFlight?.bind(modelPort);
  let detach: (() => void) | undefined;
  let contact: ModelAttemptStreamResult["contact"] = "unstarted";
  let verify: (() => void) | void;
  let delivery: Promise<void> | undefined;
  let sent: AbortController | undefined;
  let grace: ReturnType<typeof scheduleDeadline> | undefined;
  let iterator: AsyncIterator<ModelStreamFrame> | undefined;
  let lastPull: Promise<IteratorResult<ModelStreamFrame>> | undefined;
  let disposal: Promise<boolean> | undefined;

  // An adapter can already have seen a bill while projecting the winning
  // reply. A stop in that gap cuts off content, never the charge.
  let projecting: NormalizedTokenUsage | undefined;
  let amendment: Promise<void> | void;
  const observeUsage = (usage: NormalizedTokenUsage) => {
    if (reading.signal.aborted) return;
    projecting = checkedAttemptUsage(usage);
    amendment = input.observer?.observe(projecting);
    if (amendment) void amendment.catch(() => {});
  };
  const observer = {
    reading: input.observer?.reading,
    observe(usage: NormalizedTokenUsage) {
      if (!projecting) return input.observer?.observe(usage);
      return amendment;
    },
  };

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

  function start<T>(
    signal: AbortSignal, begin: (deadline?: number) => Promise<T>, initial = false,
  ): Promise<T> {
    return input.start(() => ({
      writerEpoch: input.writerEpoch(), deadlineAtMs: input.deadlineAtMs(),
      ...(initial && { inputVersion: input.inputVersion,
        appendCommandId: staged.find(entry => entry.kind === "append_input")?.commandId }),
    }), signal, deadline => {
      if (!input.canStart())
        throw new ExecutionStartRefusedError("cancelled_before_dispatch", "cancelled", "Model dispatch is fenced.");
      verify?.();
      if (initial) {
        contact = "started";
        detach = inbox.attach(attemptId, onSteer);
      }
      return begin(deadline);
    });
  }

  async function deliver(offer: NonNullable<ModelPort["steerInFlight"]>) {
    const { signal } = sending;
    let confirmed: QueuedInput | undefined;
    try {
      if (input.checkControl) await input.checkControl(signal);
      const next = inbox.nextSteer(attemptId, staged);
      const allowed = next && !signal.aborted && input.admitDirection?.(next.parts, signal);
      if (next && (allowed instanceof Promise ? await readWhileActive(signal, () => allowed) : allowed)) {
        confirmed = await start(signal, async () => {
          // Recheck the quoted head after the asynchronous reservation,
          // inside the same start authority as the first physical pull.
          if (inbox.nextSteer(attemptId, staged)?.commandId !== next.commandId) return;
          sent = new AbortController();
          const reply = await readModelReply(sent.signal, () => offer(attemptId, next.parts));
          return reply === true ? next : undefined;
        });
      }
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
    get projecting() { return projecting; },
    get awaitingReply() { return awaitingReply(); },
    signal: reading.signal,
    stop, closeOffers,
    async prepare(request: Omit<ModelStreamRequest, "abortSignal">) {
      verify = await readWhileActive(reading.signal, () =>
        modelPort.beforeStream?.({ ...request, abortSignal: transport.signal }));
    },
    first<T>(request: Omit<ModelStreamRequest, "abortSignal">, begin: (deadline?: number) => Promise<T>) {
      const first = () => {
        let clear = input.checkControl && input.watchReceipt();
        return start(reading.signal, deadline => {
          clear?.();
          clear = undefined;
          iterator = modelPort.stream({ ...request, abortSignal: transport.signal, observeUsage })[Symbol.asyncIterator]();
          return begin(deadline);
        }, true).finally(() => clear?.());
      };
      return input.enter ? ModelFrameSequence.enter(reading.signal, input.enter, first, input.watchReceipt) : first();
    },
    async next<R>(sequence: ModelFrameSequence<ModelStreamFrame>, receive: (frame: ModelStreamFrame) => R,
      disputed: () => boolean) {
      const reply = await sequence.pull(reading.signal, () => {
        lastPull = iterator!.next();
        return lastPull;
      }, receive, disputed, observer);
      if ("done" in reply) {
        if (reply.done) iterator = undefined;
        else if (reply.value.type !== "stream_error" || reply.value.usage) projecting = undefined;
      }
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
  let offset = 0;
  let ordered: boolean;
  const output = new ModelOutput<ReasoningBlock>((blockId, text) => {
    if (signal.aborted) return;
    input.eventHub.publishProgress({
      channel: "progress", runId: input.runId, type: "text_delta", blockId, text, offset,
    });
    offset += text.length;
  });
  let stopReason: AssistantTurnItem["stopReason"] = "end_turn";
  let streamErrorFrame: Extract<ModelStreamFrame, { type: "stream_error" }> | undefined;
  let receivedTurnEnd = false;
  const sequence = new ModelFrameSequence<ModelStreamFrame>();
  let drained: Promise<void>;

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
  const receive = (frame: ModelStreamFrame) => {
    const identity = sequence.accept(frame, frame.type === "turn_start" ? "start" :
      frame.type === "turn_end" ? "end" : frame.type === "stream_error" ? "error" : undefined,
      "usage" in frame ? frame.usage : undefined);
    if (identity === "conflict") output.conflict = true;
    return identity;
  };
  const pull = (deadlineAtMs?: number) => {
    if (frames === 0) assertStartDeadline(deadlineAtMs);
    if (modelIdleTimeoutMs) {
      since = performance.now() - idleMs;
      armIdle();
    }
    // Observe the actual pull, including the first one inside admitStart.
    // Neither journal readback nor evidence commits are model silence.
    return exchange.next(sequence, receive, () => output.conflict).then(reply => {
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
      if (!reply.done && reply.amendment)
        return ModelFrameSequence.acknowledge(signal, reply.amendment, input.watchReceipt).then(() => reply);
      return reply;
    }, error => {
      resetIdle();
      closeOffers(false);
      throw error;
    });
  };
  let first: ReturnType<typeof pull> | undefined;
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
      if (input.modelPort.beforeStream) {
        if (modelIdleTimeoutMs) { since = performance.now(); armIdle(); }
        try { await exchange.prepare(request); }
        finally { resetIdle(); }
      }
      first = exchange.first(request, pull);
      while (true) {
        const stepRes = await (first ?? pull());
        first = undefined;
        if ("aborted" in stepRes || stepRes.done) {
          if (idleError) throw idleError;
          break;
        }
        const frame = stepRes.value;
        const duplicate = stepRes.received !== "new";
        // A reply that won the read owns its delivery and billing evidence.
        // Closing dispatch cannot revoke it or admit another proposal.
        if (!duplicate && frame.type === "stream_error") {
          streamErrorFrame = frame;
          if (frame.undelivered === true && !exchange.projecting && !sequence.reading()) exchange.undelivered();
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
          continue;
        }

        if (frame.type === "turn_end") {
          receivedTurnEnd = true;
          stopReason = frame.stopReason;
          output.identify(frame.responseId);
        }

        // A conflicting prefix cannot authorize a later early read. Continue
        // pulling to retain the real charge and original completion boundary.
        if (output.conflict && !overflow) continue;
        if (frame.type === "tool_call_end" && input.checkControl) await input.checkControl(signal);
        if (signal.aborted) break;

        if (overflow) throw new ModelStreamLimitError("Model stream exceeds its byte or frame limit.");

        switch (frame.type) {
          case "turn_start":
            output.identify(frame.responseId);
            break;
          case "reasoning_start":
          case "reasoning_delta":
          case "reasoning_end": {
            const seg = output.thought(frame.outputIndex, frame.type === "reasoning_start"
              ? "start" : frame.type === "reasoning_end" ? "end" : undefined);
            if (frame.type === "reasoning_end") {
              if (!isSameReasoningOrigin(frame.block.origin, input.target)) output.conflict = true;
              const block = sanitizeReasoningBlock(frame.block);
              seg.block = block.summaryText === undefined && seg.text ? { ...block, summaryText: seg.text } : block;
              delete seg.text;
            } else if (frame.type === "reasoning_delta") {
              seg.text = (seg.text ?? "") + frame.text;
              if (!input.exposeRawReasoningProgress) break;
              input.eventHub.publishProgress({
                channel: "progress",
                runId: input.runId,
                type: "reasoning_delta",
                text: frame.text,
              });
            }
            break;
          }
          case "text_delta":
            output.text(frame.outputIndex, frame.blockId, frame, frame.text);
            break;
          case "tool_call_start":
            if (!input.isConvergenceStep) {
              output.tool(frame.sourceIndex, frame.outputIndex);
              input.scheduler.onToolCallStart(
                frame.sourceIndex,
                frame.providerCallId,
                frame.name,
              );
            }
            break;
          case "tool_call_delta":
            if (!input.isConvergenceStep) {
              output.tool(frame.sourceIndex, frame.outputIndex);
              input.scheduler.onToolCallDelta(
                frame.sourceIndex,
                frame.providerCallId,
                frame.argsFragment,
              );
            }
            break;
          case "tool_call_end":
            if (!input.isConvergenceStep) {
              output.tool(frame.sourceIndex, frame.outputIndex);
              // Preserve the closed proposal for pairing, never early-release
              // a read whose own end frame contradicted its source position.
              await input.scheduler.onToolCallEnd(frame.sourceIndex, frame.providerCallId,
                output.conflict ? "after_turn" : frame.release);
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
      (!exchange.projecting && !sequence.reading() && (err as { readonly zeroConsumption?: unknown } | null | undefined)?.zeroConsumption === true);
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
    // Release the ordered tail inside the same cancellation and progress
    // window as the live prefix, before publishing the turn boundary.
    ordered = output.finish();
    const pending = exchange.awaitingReply;
    drained = exchange.drain();
    if (!pending) await drained;
  }

  const { toolCalls, invalidCallErrors, complete } = input.scheduler.closeCalls();
  const { blocks: assistantBlocks, complete: blocksComplete } = assembleAssistantBlocks(output, toolCalls, input.target, ordered);
  if ((!complete || !blocksComplete) && isCompleteTurn(stopReason, assistantBlocks)) stopReason = "incomplete";
  const attemptUsage = exchange.projecting ?? sequence.reading(output.conflict);
  const { responseId } = output;

  const stream = {
    stopReason, contact: exchange.contact,
    ...(attemptUsage && (first && streamErrorFrame?.error instanceof JournalOperationFailure
      ? { unconfirmedUsage: { ...attemptUsage, authoritative: false } } : { attemptUsage })),
    ...(responseId && isCompleteTurn(stopReason, assistantBlocks) ? { responseId } : {}),
    ...(streamErrorFrame ? { streamErrorFrame } : {}),
    receivedTurnEnd,
    assistantBlocks,
    turnText: assistantTurnText(assistantBlocks),
    ...(Object.keys(invalidCallErrors).length ? { invalidCallErrors } : {}),
  };
  return { stream, steer: input.inbox.pendingSteer(input.attemptId), drained };
}
