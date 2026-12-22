import { isDeepStrictEqual } from "node:util";
import { AttemptUsage, type NormalizedTokenUsage } from "./model-usage.js";

export const NON_COOPERATIVE_ABORT_GRACE_MS = 50;

export const MODEL_STREAM_LIMITS = Object.freeze({
  modelIdleTimeoutMs: 60_000,
  maxModelStreamBytes: 128 * 1024 * 1024,
  maxModelStreamFrames: 1_000_000,
});

/** Only one physical read may be outstanding. The same evidence follows a
 * delegated request back to its granting scope, including on cancellation. */
export interface ModelChargeObserver {
  readonly signal?: AbortSignal;
  reading?(accepted: Promise<void>): void;
  observe(usage: NormalizedTokenUsage): void | Promise<void>;
}

/** Apply to the original frame before updating a block, a call or a display.
 * Gaps are legal. Unnumbered frames belong to the current connection only. */
export class ModelFrameSequence<T extends { readonly frameSeq?: number }> {
  private last = -1;
  private seen?: Map<number, T>;

  private opened = false;
  private ended = false;

  private readonly usage = new AttemptUsage();

  /** Admission can pause on either side of the first pull. The port sees
   * neither model content nor a second opportunity to start after cutoff. */
  static async enter<R>(
    signal: AbortSignal, enter: <V>(start: () => Promise<V>) => Promise<V>, first: () => Promise<R>,
    watch?: () => () => void,
  ): Promise<R> {
    let initial: Promise<R> | undefined;
    let open = true;
    let clear = watch?.();
    try {
      await readModelReply(signal, () => enter(async () => {
        signal.throwIfAborted();
        if (initial || !open) throw new Error("Model entry already closed.");
        clear?.();
        clear = undefined;
        try { await (initial = first()); }
        finally { if (open && !signal.aborted) clear = watch?.(); }
      }));
      if (!initial) throw signal.reason ?? new Error("Missing model start.");
      // The physical read owns the race. It is itself cancelled by signal.
      return initial;
    } finally {
      open = false;
      clear?.();
    }
  }

  /** A charge already observed survives cancellation of its acknowledgement. */
  static async acknowledge(signal: AbortSignal, receipt: Promise<void>, watch?: () => () => void) {
    if (signal.aborted) { void receipt.catch(() => {}); return; }
    const clear = watch?.();
    try { await readModelReply(signal, () => receipt); }
    finally { clear?.(); }
  }

  /** Capture the winning reply before yielding to admission receipts,
   * observers or transport cleanup. The cutoff never waits on payment. */
  pull<R>(signal: AbortSignal, next: () => Promise<IteratorResult<T>>, receive: (frame: T) => R,
    disputed: () => boolean, observer?: ModelChargeObserver) {
    const accepted = readModelReply(signal, next).then(reply => {
      if ("aborted" in reply || reply.done) return reply;
      const before = this.reading(disputed());
      const received = receive(reply.value);
      const current = this.reading(disputed());
      const amendment = current && current !== before ? observer?.observe(current) : undefined;
      return { done: false as const, value: reply.value, received, amendment };
    });
    // Never hand model content or transport errors to a budget owner.
    observer?.reading?.(accepted.then(() => {}, () => {}));
    return accepted;
  }

  reading(disputed = false) {
    const bill = this.usage.reading;
    return disputed && bill?.authoritative ? { ...bill, authoritative: false } : bill;
  }

  accept(frame: T, boundary?: "start" | "end" | "error", reading?: NormalizedTokenUsage) {
    const { frameSeq } = frame;
    // Identify replays before metering. Every other report, including a
    // conflicting replay, can prove a larger charge before a stream fails.
    if (frameSeq !== undefined && frameSeq <= this.last && isDeepStrictEqual(this.seen?.get(frameSeq), frame))
      return "replay";
    const conflict = (frameSeq !== undefined && (!Number.isSafeInteger(frameSeq) || frameSeq <= this.last)) ||
      (boundary === "start" && this.opened) || (this.ended && boundary !== "error");
    if (reading && Object.keys(reading).length) this.usage.observe(reading, !conflict && boundary === "end");
    if (conflict) return "conflict";
    this.opened = true;
    if (boundary === "end") this.ended = true;
    if (frameSeq !== undefined) {
      this.last = frameSeq;
      // Own reusable frame data. Transport errors may hold live, non-cloneable causes.
      const copy = { ...frame };
      if ("usage" in copy) copy.usage = structuredClone(copy.usage);
      if ("attemptUsage" in copy) copy.attemptUsage = structuredClone(copy.attemptUsage);
      if ("protocolState" in copy) copy.protocolState = structuredClone(copy.protocolState);
      if ("block" in copy) copy.block = structuredClone(copy.block);
      (this.seen ??= new Map()).set(frameSeq, copy);
    }
    return "new";
  }
}

/** Frame pulls and steering confirmations are evidence only if the original reply wins.
 * Close the window before disposing the transport, which may itself settle the reply. */
export async function readModelReply<T>(
  signal: AbortSignal | undefined, read: () => Promise<T>,
): Promise<T | { readonly aborted: true }> {
  if (!signal) return read();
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

type TextIdentity = { phase?: "commentary" | "final_answer"; itemId?: string; refusal?: true };
type TextSegment = TextIdentity & { kind: "text"; outputIndex?: number; blockId: string; text: string; deferred?: true };
type ReasoningSegment<T> = { kind: "reasoning"; outputIndex?: number; text?: string; block?: T };
type ToolPosition = { kind: "tool_call"; outputIndex?: number; sourceIndex: number };

/** One layout for all consumers of an attempt. Only a consumer that needs
 * content supplies it. Observers retain identities and boundaries alone. */
export class ModelOutput<T = never> {
  readonly segments: (TextSegment | ReasoningSegment<T> | ToolPosition)[] = [];
  private readonly texts = new Map<string, TextSegment>();
  private readonly reasoning = new Map<number | undefined, ReasoningSegment<T>>();
  private readonly tools = new Map<number, ToolPosition>();
  private implicit?: TextSegment;
  private nextImplicit = 0;
  private openText?: TextSegment;
  private firstPossibleText = 0;
  private indexed?: boolean;
  private readonly occupied = new Map<number, (typeof this.segments)[number]>();
  responseId?: string;
  conflict = false;

  constructor(private readonly publish?: (id: string, delta: string) => void) {}

  identify(id?: string) {
    if (!id) return;
    if (this.responseId && this.responseId !== id) this.conflict = true;
    else this.responseId = id;
  }

  private add(segment: (typeof this.segments)[number]) {
    const { outputIndex } = segment;
    this.indexed ??= outputIndex !== undefined;
    if (this.indexed !== (outputIndex !== undefined)) this.conflict = true;
    if (outputIndex !== undefined) {
      if (!Number.isSafeInteger(outputIndex) || outputIndex < 0 || this.occupied.has(outputIndex)) this.conflict = true;
      this.occupied.set(outputIndex, segment);
      if (!this.conflict && !this.openText && outputIndex === this.firstPossibleText) {
        let first = this.occupied.get(this.firstPossibleText);
        while (first && first.kind !== "text") first = this.occupied.get(++this.firstPossibleText);
        this.openText = first;
        if (first) this.release(first);
      }
    }
    this.segments.push(segment);
  }

  text(outputIndex?: number, id?: string, state?: TextIdentity, delta?: string) {
    const key = id !== undefined ? "explicit:" + id : outputIndex !== undefined ? "indexed:" + outputIndex : undefined;
    let part = key ? this.texts.get(key) : this.implicit;
    if (!part) {
      part = { kind: "text", outputIndex, blockId: id ?? key ?? "implicit:" + this.nextImplicit++, text: "" };
      this.add(part);
      if (key) {
        this.texts.set(key, part);
        // Even an empty opening frame reserves the named block's place.
        if (outputIndex === undefined) this.openText ??= part;
      }
    }
    this.implicit = key ? undefined : part;
    if (part.outputIndex !== outputIndex || (part.phase && state?.phase && part.phase !== state.phase) ||
        (part.itemId && state?.itemId && part.itemId !== state.itemId)) this.conflict = true;
    if (state?.phase) part.phase = state.phase;
    if (state?.itemId) part.itemId = state.itemId;
    if (state?.refusal) part.refusal = true;
    if (delta) {
      part.text += delta;
      if (!this.conflict) {
        // An implicit run ends on the next block. A named/indexed block may
        // reopen until the response ends, so only its own prefix is stable.
        if (part === this.openText || (!key && !this.openText)) this.publish?.(part.blockId, delta);
        else part.deferred = true;
      }
    }
    return part;
  }

  private release(part: TextSegment) {
    if (!part.deferred) return;
    delete part.deferred;
    this.publish?.(part.blockId, part.text);
  }

  thought(outputIndex: number | undefined, boundary?: "start" | "end") {
    this.implicit = undefined;
    let part = this.reasoning.get(outputIndex);
    if (!part) {
      part = { kind: "reasoning", outputIndex };
      this.add(part);
      this.reasoning.set(outputIndex, part);
    } else if (boundary === "start") this.conflict = true;
    if (boundary === "end") this.reasoning.delete(outputIndex);
    return part;
  }

  tool(sourceIndex: number, outputIndex?: number) {
    this.implicit = undefined;
    const prior = this.tools.get(sourceIndex);
    if (!prior) {
      const part: ToolPosition = { kind: "tool_call", sourceIndex, outputIndex };
      this.tools.set(sourceIndex, part);
      this.add(part);
    } else if (outputIndex !== undefined && prior.outputIndex !== outputIndex) this.conflict = true;
  }

  get hasTools() { return this.tools.size !== 0; }

  /** Indexed protocols allow gaps and out-of-order blocks. Unindexed ports
   * can only provide source order within contiguous runs of tools. */
  finish() {
    if (this.indexed) {
      this.segments.sort((a, b) => a.outputIndex! - b.outputIndex!);
      let lastTool = -1;
      for (const part of this.segments) if (part.kind === "tool_call") {
        if (part.sourceIndex <= lastTool) this.conflict = true;
        lastTool = part.sourceIndex;
      }
    } else if (this.tools.size > 1) {
      for (let i = 0; i < this.segments.length;) {
        if (this.segments[i]?.kind !== "tool_call") { i++; continue; }
        const start = i;
        while (this.segments[i]?.kind === "tool_call") i++;
        if (i === start + 1) continue;
        const run = this.segments.slice(start, i) as ToolPosition[];
        run.sort((a, b) => a.sourceIndex - b.sourceIndex);
        for (const [offset, part] of run.entries()) this.segments[start + offset] = part;
      }
    }
    if (this.conflict || this.reasoning.size) return false;
    for (const part of this.segments) if (part.kind === "text") this.release(part);
    return true;
  }
}
