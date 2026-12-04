import { admitExecutionStart } from "./start-admission.js";
import {
  IdempotencyConflictError,
  MemoryJournalCapacityError,
  StaleWriterEpochError,
  VersionConflictError,
  type DurableActiveWriterEntry,
  type FactEvent,
  type JournalAddress,
  journalAddressId,
  journalAddressKey,
  type JournalPort,
  type ExecutionStartRequest,
  type JournalRecord,
  type JournalTransactionOperation,
  type JournalRunSnapshot,
  type ObservedEventEnvelope,
  type PersistedRunSpecHeader,
  type ProgressEvent,
} from "./contracts.js";
import {
  applyJournalEntriesToState,
  applyRunOpening,
  dictionary,
  hasVerifiedWriterStop,
  assertJournalPreconditions,
  buildSnapshotFromReducedState,
  projectOpening,
  compactRecords,
  createInitialReducedRunState,
  deepCloneAndFreeze,
  deepFreezeInPlace,
  validateNotificationSlotsBeforeApply,
  type ReducedRunJournalState,
} from "./journal-state-reducer.js";

export { deepCloneAndFreeze, deepFreezeInPlace };

const DEFAULT_MAX_CLOSED_RUNS = 256;

export interface MemoryJournalOptions {
  /** Maximum number of closed runs retained uncompacted in memory (default 256; set `Infinity` to disable auto-pruning). */
  readonly maxClosedRuns?: number;
  /** Additional slots available for identified runs after compaction (default twice maxClosedRuns). */
  readonly maxCompactedClosedRuns?: number;
}

let nextMemoryAuthorityId = 1;

// A proxy can override append() while still passing instanceof. Only the concrete
// in-memory instance may omit the entries observed by other journal implementations.
const directJournals = new WeakSet<JournalPort>();
export function isDirectMemoryJournal(journal: JournalPort): journal is MemoryJournal {
  return directJournals.has(journal);
}

/**
 * Default zero-I/O in-memory JournalPort (§4.2 1.2):
 *   - `isDurable === false` (triggers pre-dispatch `durability_required` when durable guarantees are requested);
 *   - Zero filesystem imports, zero disk writes, zero background threads/timers;
 *   - Strictly enforces `(runId, expectedVersion, writerEpoch)` CAS and multi-run atomic commits;
 *   - Named run identities retain their terminal and replayable facts. New identities are admitted up to capacity.
 */
export class MemoryJournal implements JournalPort {
  readonly isDurable = false as const;
  readonly authorityId: string;
  private readonly runs = new Map<string, ReducedRunJournalState>();
  private readonly coordination = new Map<string, ReducedRunJournalState>();

  private stateAt(key: JournalAddress) {
    return typeof key === "string" ? this.runs.get(key) : this.coordination.get(key.coordinationId);
  }
  private readonly closedRunIds = new Set<string>();
  private readonly ephemeralIds = new Set<string>();
  private readonly maxClosedRuns: number;
  private readonly capacity: number;

  constructor(options: MemoryJournalOptions = {}) {
    if (new.target === MemoryJournal) directJournals.add(this);
    this.authorityId = `memory:${nextMemoryAuthorityId++}`;
    this.maxClosedRuns =
      options.maxClosedRuns === undefined
        ? DEFAULT_MAX_CLOSED_RUNS
        : options.maxClosedRuns === Number.POSITIVE_INFINITY
          ? Number.POSITIVE_INFINITY
          : Math.max(0, Math.floor(options.maxClosedRuns));
    const compactedSlots =
      options.maxCompactedClosedRuns !== undefined
        ? options.maxCompactedClosedRuns === Number.POSITIVE_INFINITY
          ? Number.POSITIVE_INFINITY
          : Math.max(0, Math.floor(options.maxCompactedClosedRuns))
        : this.maxClosedRuns === Number.POSITIVE_INFINITY
          ? Number.POSITIVE_INFINITY
          : Math.max(2, this.maxClosedRuns * 2);
    this.capacity = this.maxClosedRuns + compactedSlots;
    if (Number.isNaN(this.capacity)) throw new RangeError("Invalid memory journal capacity");
  }

  get retainedRunCount(): number {
    return this.runs.size;
  }

  get uncompactedClosedRunCount(): number {
    return this.closedRunIds.size;
  }

  /** Immediately deletes an ephemeral closed run slot (e.g. anonymous `engine.run()` completion). */
  private deleteRun(runId: string): boolean {
    const state = this.runs.get(runId);
    if (!this.ephemeralIds.has(runId) || !state?.closed) {
      return false;
    }
    this.closedRunIds.delete(runId);
    this.ephemeralIds.delete(runId);
    return this.runs.delete(runId);
  }

  /** Compact closed histories while retaining the facts and terminal needed for replay. */
  pruneClosedRuns(
    maxRetained = this.maxClosedRuns,
    canEvict?: (runId: string) => boolean,
  ): number {
    if (maxRetained === Number.POSITIVE_INFINITY) return 0;
    const cap = Math.max(0, Math.floor(maxRetained));
    let compacted = 0;

    if (this.closedRunIds.size > cap) {
      for (const runId of [...this.closedRunIds]) {
        if (this.closedRunIds.size <= cap) break;
        if (canEvict && !canEvict(runId)) continue;
        const state = this.runs.get(runId);
        if (state && Object.keys(state.activeWriters).length > 0) continue;
        // The fast path has no durable writer entries. Only the engine can tell
        // whether the writer behind an uncertain terminal has actually stopped.
        if (!canEvict && state?.terminal?.unconfirmedEffects.length) continue;
        if (state) {
          const opening = projectOpening(state, state.records, false);
          if (opening.unresolved) continue;
          if (opening.normalizedFacts) state.facts = opening.normalizedFacts;
          state.records = compactRecords(state, opening.index, state.version,
            r => r.entry.kind === "fact" || r.entry.kind === "command_receipt");
          state.items = [];
          state.intentStates = dictionary();
          state.budgetIntents = {};
          state.compactedThroughVersion = state.version;
        }
        this.closedRunIds.delete(runId);
        compacted += 1;
      }
    }

    return compacted;
  }

  async openRun(input: {
    readonly runId: JournalAddress;
    readonly inputId: string;
    readonly payloadDigest: string;
    readonly writerEpoch: number;
    readonly initialEntries?: readonly import("./contracts.js").RunOpeningEntry[];
    readonly persistedSpec?: PersistedRunSpecHeader;
    readonly ephemeral?: boolean;
  }): Promise<{ readonly created: boolean; readonly version: number; readonly writerEpoch: number; readonly initialEntriesCommitted?: true }> {
    const runId = journalAddressId(input.runId);
    const isCoord = typeof input.runId !== "string";
    const existing = this.stateAt(input.runId);
    if (existing) {
      if (existing.openInputId === input.inputId) {
        if (existing.openPayloadDigest !== input.payloadDigest) {
          throw new IdempotencyConflictError(input.inputId);
        }
        return {
          created: false,
          version: existing.version,
          writerEpoch: existing.writerEpoch,
        };
      }
      throw new IdempotencyConflictError(
        runId,
        `Run "${runId}" already exists with a different inputId ("${existing.openInputId}").`,
      );
    }

    const used = input.ephemeral ? this.ephemeralIds.size : this.runs.size - this.ephemeralIds.size;
    if (!isCoord && used >= this.capacity) throw new MemoryJournalCapacityError(this.capacity);
    const createdState = createInitialReducedRunState({
      runId: input.runId,
      inputId: input.inputId,
      payloadDigest: input.payloadDigest,
      writerEpoch: input.writerEpoch,
      ...(input.persistedSpec ? { persistedSpec: input.persistedSpec } : {}),
    });
    if (input.initialEntries) applyRunOpening(createdState, input.initialEntries);
    if (isCoord) this.coordination.set(runId, createdState);
    else this.runs.set(runId, createdState);
    if (input.ephemeral) this.ephemeralIds.add(runId);
    return {
      created: true,
        ...(input.initialEntries?.length ? { initialEntriesCommitted: true as const } : {}),
      version: createdState.version,
      writerEpoch: input.writerEpoch,
    };
  }

  admitStart(request: ExecutionStartRequest, begin: () => void): void {
    const admission = admitExecutionStart(request, begin);
    let hop = admission.next();
    while (!hop.done) hop = admission.next(this.runs.get(hop.value));
  }

  async peekRunVersionHint(runId: string): Promise<number | undefined> {
    return this.runs.get(runId)?.version;
  }

  getCurrentWriterEpoch(runId: string): number | undefined {
    return this.runs.get(runId)?.writerEpoch;
  }

  claimDispatchPermit(input: {
    readonly runId: string;
    readonly callKey?: string;
    readonly writerEpoch: number;
    readonly dispatchPermit: string;
  }): void {
    const state = this.runs.get(input.runId);
    if (!state) return;
    if (input.writerEpoch !== state.writerEpoch) {
      throw new StaleWriterEpochError(input.runId, input.writerEpoch, state.writerEpoch);
    }
    if (state.consumedPermits[input.dispatchPermit]) {
      throw new StaleWriterEpochError(
        input.runId,
        input.writerEpoch,
        state.writerEpoch,
        `Dispatch permit "${input.dispatchPermit}" was already consumed.`,
      );
    }
    state.consumedPermits[input.dispatchPermit] = true;
  }

  async claimRun(
    runId: string,
    requestedWriterEpoch?: number,
    claimId?: string,
  ): Promise<{ readonly version: number; readonly writerEpoch: number; readonly closed: boolean }> {
    const state = this.runs.get(runId);
    if (!state) {
      throw new VersionConflictError(runId, 0, -1);
    }
    if (state.closed && requestedWriterEpoch === undefined) {
      return {
        version: state.version,
        writerEpoch: state.writerEpoch,
        closed: true,
      };
    }
    const nextEpoch = requestedWriterEpoch ?? state.writerEpoch + 1;
    if (nextEpoch <= state.writerEpoch) {
      throw new StaleWriterEpochError(runId, nextEpoch, state.writerEpoch);
    }
    if (claimId !== undefined) {
      applyJournalEntriesToState(state, nextEpoch, [{ kind: "writer_claim", claimId, previousWriterEpoch: state.writerEpoch }]);
    }
    state.writerEpoch = nextEpoch;
    return {
      version: state.version,
      writerEpoch: state.writerEpoch,
      closed: state.closed,
    };
  }

  async isWriterVerifiedTerminated(runId: string, callKey: string, jobId?: string): Promise<boolean> {
    const state = this.stateAt(runId);
    return state !== undefined && hasVerifiedWriterStop(state, callKey, jobId);
  }

  async listUnverifiedWritersInDomain(
    conflictDomain: string,
  ): Promise<readonly DurableActiveWriterEntry[]> {
    const out: DurableActiveWriterEntry[] = [];
    for (const state of this.runs.values()) {
      for (const writer of Object.values(state.activeWriters)) {
        if (
          conflictDomain === "*" ||
          writer.conflictDomain === "*" ||
          writer.conflictDomain === conflictDomain
        ) {
          out.push(deepCloneAndFreeze(writer));
        }
      }
    }
    return out;
  }

  async append(
    key: JournalAddress,
    expectedVersion: number,
    writerEpoch: number,
    entries: readonly JournalRecord["entry"][],
  ): Promise<{ readonly version: number }> {
    const runId = journalAddressId(key);
    const state = this.stateAt(key);
    if (!state) {
      throw new VersionConflictError(runId, expectedVersion, -1);
    }
    if (writerEpoch < state.writerEpoch) {
      throw new StaleWriterEpochError(runId, writerEpoch, state.writerEpoch);
    }
    assertJournalPreconditions(state, entries, writerEpoch);
    if (state.version !== expectedVersion) {
      throw new VersionConflictError(runId, expectedVersion, state.version);
    }
    validateNotificationSlotsBeforeApply(state, entries);
    const wasClosed = state.closed;
    state.writerEpoch = writerEpoch;
    applyJournalEntriesToState(state, writerEpoch, entries);
    this.finishAppend(state, wasClosed, entries);
    return { version: state.version };
  }

  async commitMultiRun(ops: readonly JournalTransactionOperation[]): Promise<void> {
    const seen = new Set<string>();
    const states = new Map<JournalTransactionOperation, ReducedRunJournalState>();
    let namedCreations = 0;
    for (const op of ops) {
      const key = journalAddressKey(op.runId);
      const id = journalAddressId(op.runId);
      if (seen.has(key)) throw new Error(`commitMultiRun cannot contain duplicate runId "${id}".`);
      seen.add(key);
      if (op.create && op.expectedVersion !== -1)
        throw new Error("A transactional open requires an absent address.");
      let state = this.stateAt(op.runId);
      if ((state?.version ?? -1) !== op.expectedVersion) {
        throw new VersionConflictError(id, op.expectedVersion, state?.version ?? -1);
      }
      if (!state) {
        if (!op.create) {
          if (!op.entries.length) continue;
          throw new VersionConflictError(id, op.expectedVersion, -1);
        }
        state = createInitialReducedRunState({
          runId: op.runId,
          writerEpoch: op.writerEpoch,
          ...op.create,
        });
        if (typeof op.runId === "string") namedCreations++;
      }
      if (op.writerEpoch < state.writerEpoch)
        throw new StaleWriterEpochError(id, op.writerEpoch, state.writerEpoch);
      assertJournalPreconditions(state, op.entries, op.writerEpoch);
      validateNotificationSlotsBeforeApply(state, op.entries);
      states.set(op, state);
    }
    if (
      namedCreations &&
      this.runs.size - this.ephemeralIds.size + namedCreations > this.capacity
    ) {
      throw new MemoryJournalCapacityError(this.capacity);
    }
    for (const [op, state] of states) {
      if (op.create) (state.coordination ? this.coordination : this.runs).set(state.runId, state);
      if (!op.entries.length) continue;
      const wasClosed = state.closed;
      state.writerEpoch = op.writerEpoch;
      applyJournalEntriesToState(state, op.writerEpoch, op.entries);
      this.finishAppend(state, wasClosed, op.entries);
    }
  }

  private finishAppend(state: ReducedRunJournalState, wasClosed: boolean, entries: readonly JournalRecord["entry"][]): void {
    if (state.coordination) return;
    if (this.ephemeralIds.has(state.runId) && entries.some((e) => e.kind === "release_ephemeral")) {
      if (this.deleteRun(state.runId)) return;
    }
    if (!wasClosed && state.closed) {
      this.closedRunIds.add(state.runId);
      this.pruneClosedRuns(this.maxClosedRuns);
    }
  }

  async read(runId: JournalAddress, fromVersion = 0): Promise<readonly JournalRecord[]> {
    const state = this.stateAt(runId);
    if (!state) return deepCloneAndFreeze([]);
    return deepCloneAndFreeze(state.records.filter((r) => r.version > fromVersion));
  }

  async snapshot(runId: JournalAddress): Promise<JournalRunSnapshot | undefined> {
    const state = this.stateAt(runId);
    if (!state) return undefined;
    return buildSnapshotFromReducedState(state);
  }
}

interface BufferedProgressEntry {
  readonly event: ProgressEvent;
  readonly bytes: number;
}

interface SubscriberQueue {
  readonly id: number;
  factCursor: number;
  readonly progressBuffer: BufferedProgressEntry[];
  totalBufferedBytes: number;
  droppedProgress: boolean;
  closed: boolean;
  notify?: () => void;
}

const DEFAULT_MAX_PROGRESS_EVENT_BYTES = 16 * 1024;
const DEFAULT_MAX_PROGRESS_BUFFER_BYTES = 64 * 1024;

export interface DualSpeedEventHubOptions {
  readonly maxProgressBufferSize?: number;
  readonly maxProgressEventBytes?: number;
  readonly maxProgressBufferBytes?: number;
}

/**
 * Dual-speed event hub (§4.2 1.3):
 *   - FactEvent: persisted in run log first, NEVER dropped, resumable from any cursor;
 *   - ProgressEvent: coalesces adjacent same-source deltas ONLY within strict per-event and
 *     per-subscriber byte caps, marks `progressGap: true` on eviction/clipping, and NEVER
 *     blocks tool execution or holds resource locks.
 */
export class DualSpeedEventHub {
  private readonly facts: FactEvent[] = [];
  private readonly publishedVersionedFactKeys = new Set<string>();
  private readonly subscribers = new Set<SubscriberQueue>();
  private nextSubscriberId = 1;
  private finished = false;
  private readonly maxProgressBufferSize: number;
  private readonly maxProgressEventBytes: number;
  private readonly maxProgressBufferBytes: number;

  constructor(optionsOrSize: number | DualSpeedEventHubOptions = 256) {
    if (typeof optionsOrSize === "number") {
      this.maxProgressBufferSize = Math.max(1, Math.floor(optionsOrSize));
      this.maxProgressEventBytes = DEFAULT_MAX_PROGRESS_EVENT_BYTES;
      this.maxProgressBufferBytes = Math.max(
        this.maxProgressEventBytes,
        Math.min(DEFAULT_MAX_PROGRESS_BUFFER_BYTES, this.maxProgressBufferSize * 8192),
      );
    } else {
      this.maxProgressBufferSize = Math.max(
        1,
        Math.floor(optionsOrSize.maxProgressBufferSize ?? 256),
      );
      this.maxProgressEventBytes = Math.max(
        256,
        Math.floor(optionsOrSize.maxProgressEventBytes ?? DEFAULT_MAX_PROGRESS_EVENT_BYTES),
      );
      this.maxProgressBufferBytes = Math.max(
        this.maxProgressEventBytes,
        Math.floor(
          optionsOrSize.maxProgressBufferBytes ??
            Math.min(
              DEFAULT_MAX_PROGRESS_BUFFER_BYTES,
              this.maxProgressBufferSize * this.maxProgressEventBytes,
            ),
        ),
      );
    }
  }

  getMaxPublishedVersion(): number {
    let maxV = 0;
    for (const f of this.facts) {
      if (f.version > maxV) maxV = f.version;
    }
    return maxV;
  }

  catchUpAuthoritativeFacts(
    authoritativeFacts: readonly FactEvent[],
    upToVersion?: number,
  ): void {
    const prevMaxVersion = this.getMaxPublishedVersion();
    const candidates = authoritativeFacts
      .filter(
        (f) =>
          f.version > prevMaxVersion && (upToVersion === undefined || f.version <= upToVersion),
      )
      .slice()
      .sort((a, b) => (a.version !== b.version ? a.version - b.version : a.seq - b.seq));
    for (const f of candidates) {
      this.publishFact(f);
    }
  }

  publishFact(fact: FactEvent): void {
    if (fact.version > 0) {
      const vKey = `${fact.version}:${fact.seq}:${fact.type}`;
      if (this.publishedVersionedFactKeys.has(vKey)) {
        return;
      }
      this.publishedVersionedFactKeys.add(vKey);
    }
    this.facts.push(deepCloneAndFreeze(fact));
    if (fact.type === "run_terminal") {
      this.finished = true;
    }
    for (const sub of this.subscribers) {
      sub.notify?.();
    }
  }

  publishProgress(rawEvent: ProgressEvent): void {
    const { event, bytes, clipped } = clipProgressEventToBytes(
      rawEvent,
      this.maxProgressEventBytes,
    );

    for (const sub of this.subscribers) {
      if (sub.closed) continue;
      if (clipped) sub.droppedProgress = true;

      const buf = sub.progressBuffer;
      const last = buf[buf.length - 1];
      if (
        last &&
        canCoalesceProgress(last.event, event) &&
        last.bytes + bytes <= this.maxProgressEventBytes &&
        sub.totalBufferedBytes + bytes <= this.maxProgressBufferBytes
      ) {
        const merged = mergeProgress(last.event, event);
        const mergedBytes = measureProgressPayloadBytes(merged);
        sub.totalBufferedBytes += mergedBytes - last.bytes;
        buf[buf.length - 1] = { event: merged, bytes: mergedBytes };
      } else {
        while (
          buf.length > 0 &&
          (buf.length >= this.maxProgressBufferSize ||
            sub.totalBufferedBytes + bytes > this.maxProgressBufferBytes)
        ) {
          const evicted = buf.shift()!;
          sub.totalBufferedBytes -= evicted.bytes;
          sub.droppedProgress = true;
        }
        buf.push({ event, bytes });
        sub.totalBufferedBytes += bytes;
      }
      sub.notify?.();
    }
  }

  observe(fromCursor = 0): AsyncIterable<ObservedEventEnvelope> {
    const startCursor = Math.max(0, Math.floor(fromCursor));
    const hub = this;
    return {
      [Symbol.asyncIterator](): AsyncIterator<ObservedEventEnvelope> {
        const sub: SubscriberQueue = {
          id: hub.nextSubscriberId++,
          factCursor: startCursor,
          progressBuffer: [],
          totalBufferedBytes: 0,
          droppedProgress: false,
          closed: false,
        };
        hub.subscribers.add(sub);

        const waitForSignal = (): Promise<void> =>
          new Promise<void>((resolve) => {
            sub.notify = () => {
              sub.notify = undefined;
              resolve();
            };
          });

        return {
          async next(): Promise<IteratorResult<ObservedEventEnvelope>> {
            while (!sub.closed) {
              if (sub.factCursor < hub.facts.length) {
                const fact = hub.facts[sub.factCursor]!;
                sub.factCursor += 1;
                return {
                  done: false,
                  value: { cursor: sub.factCursor, event: fact },
                };
              }
              if (sub.progressBuffer.length > 0) {
                const nextEntry = sub.progressBuffer.shift()!;
                sub.totalBufferedBytes = Math.max(0, sub.totalBufferedBytes - nextEntry.bytes);
                const flagged = sub.droppedProgress
                  ? ({ ...nextEntry.event, progressGap: true } as ProgressEvent)
                  : nextEntry.event;
                sub.droppedProgress = false;
                return {
                  done: false,
                  value: { cursor: sub.factCursor, event: flagged },
                };
              }
              if (hub.finished) {
                sub.closed = true;
                hub.subscribers.delete(sub);
                return { done: true, value: undefined };
              }
              await waitForSignal();
            }
            hub.subscribers.delete(sub);
            return { done: true, value: undefined };
          },
          async return(): Promise<IteratorResult<ObservedEventEnvelope>> {
            sub.closed = true;
            sub.notify?.();
            hub.subscribers.delete(sub);
            return { done: true, value: undefined };
          },
        };
      },
    };
  }
}

function measureProgressPayloadBytes(event: ProgressEvent): number {
  if (event.type === "text_delta" || event.type === "reasoning_delta") {
    return Buffer.byteLength(event.text, "utf8");
  }
  return Buffer.byteLength(event.delta, "utf8");
}

function clipUtf8String(
  text: string,
  maxBytes: number,
): { readonly text: string; readonly clipped: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return { text, clipped: false };
  let end = maxBytes;
  let back = 0;
  while (back < 3 && end - 1 - back >= 0 && (buf[end - 1 - back]! & 0xc0) === 0x80) {
    back += 1;
  }
  const leadIdx = end - 1 - back;
  if (leadIdx >= 0) {
    const lead = buf[leadIdx]!;
    let expectedLen = 1;
    if ((lead & 0xe0) === 0xc0) expectedLen = 2;
    else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
    else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
    if (back + 1 < expectedLen) end = leadIdx;
  }
  return { text: buf.subarray(0, end).toString("utf8"), clipped: true };
}

function clipProgressEventToBytes(
  event: ProgressEvent,
  maxBytes: number,
): { readonly event: ProgressEvent; readonly bytes: number; readonly clipped: boolean } {
  if (event.type === "text_delta" || event.type === "reasoning_delta") {
    const c = clipUtf8String(event.text, maxBytes);
    const out: ProgressEvent = c.clipped ? { ...event, text: c.text, progressGap: true } : event;
    return { event: out, bytes: Buffer.byteLength(c.text, "utf8"), clipped: c.clipped };
  }
  const c = clipUtf8String(event.delta, maxBytes);
  const out: ProgressEvent = c.clipped ? { ...event, delta: c.text, progressGap: true } : event;
  return { event: out, bytes: Buffer.byteLength(c.text, "utf8"), clipped: c.clipped };
}

function canCoalesceProgress(a: ProgressEvent, b: ProgressEvent): boolean {
  if (a.type !== b.type) return false;
  if (a.type === "text_delta" && b.type === "text_delta") {
    return a.blockId === b.blockId;
  }
  if (a.type === "reasoning_delta" && b.type === "reasoning_delta") {
    return Boolean(a.redacted) === Boolean(b.redacted);
  }
  if (a.type === "tool_progress" && b.type === "tool_progress") {
    return a.callKey === b.callKey;
  }
  return false;
}

function mergeProgress(a: ProgressEvent, b: ProgressEvent): ProgressEvent {
  if (a.type === "text_delta" && b.type === "text_delta") {
    return {
      ...a,
      text: a.text + b.text,
      ...(a.progressGap || b.progressGap ? { progressGap: true } : {}),
    };
  }
  if (a.type === "reasoning_delta" && b.type === "reasoning_delta") {
    return {
      ...a,
      text: a.text + b.text,
      ...(a.progressGap || b.progressGap ? { progressGap: true } : {}),
    };
  }
  if (a.type === "tool_progress" && b.type === "tool_progress") {
    return {
      ...a,
      delta: a.delta + b.delta,
      ...(a.progressGap || b.progressGap ? { progressGap: true } : {}),
    };
  }
  return b;
}
