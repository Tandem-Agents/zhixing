import { randomUUID } from "node:crypto";
import { journalResources, selectOpeningLocks, verifiedAuthority } from "./resource-lock.js";
import { RUN_LIMITS } from "./run-limits.js";
import { type InMemoryBudgetLease, onLocalAttemptResolved } from "./retry-and-budget.js";
import type { MemoryBudgetOwners } from "./budget-lineage.js";
import { admitExecutionStart, rootBudgetCoordStreamId } from "./start-admission.js";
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
  type AdmitStart,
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
  chargesAt,
  outcomeDigest, readRunRecords,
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

export interface EphemeralRun {
  readonly root: boolean;
  consumers?: number;
  releaseRoot?: ReducedRunJournalState;
  recheckPayment?: () => void;
  localAttempts?: Map<string, { lease: InMemoryBudgetLease; writerEpoch: number }>;
}
export { rootBudgetCoordStreamId };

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
  private readonly storageId = `memory:${randomUUID()}`;
  get authorityId(): string { return this.storageId; }
  private readonly runs = new Map<string, ReducedRunJournalState>();
  private readonly coordination = new Map<string, ReducedRunJournalState>();
  private budgetOwners?: MemoryBudgetOwners;

  private stateAt(key: JournalAddress) {
    return typeof key === "string" ? this.runs.get(key) : this.coordination.get(key.coordinationId);
  }
  private readonly closedRunIds = new Set<string>();
  private readonly ephemeralIds = new Map<string, EphemeralRun>();
  private awaitingCoordination?: Map<string, Set<ReducedRunJournalState>>;
  private awaitingPayment?: Set<ReducedRunJournalState>;
  private ephemeralRoots = 0;
  private readonly maxClosedRuns: number;
  private readonly capacity: number;

  constructor(options: MemoryJournalOptions = {}) {
    if (new.target === MemoryJournal) directJournals.add(this);
    const resources = journalResources(this);
    resources.retainEphemeral = runId => {
      const run = this.ephemeralIds.get(runId);
      if (!run?.root) return;
      run.consumers = (run.consumers ?? 0) + 1;
      return () => --run.consumers! === 0 && this.ephemeralIds.get(runId) === run;
    };
    resources.memoryBudget = create => {
      const owners = this.budgetOwners ??= create(this.coordination, this.trackLocalAttempt.bind(this));
      owners.retryRetirement ??= () => this.retryRetirement();
      return owners;
    };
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

  /** Local leases keep exact attempt keys only until the anonymous run can retire. */
  trackLocalAttempt(runId: string, id: string, lease: InMemoryBudgetLease, writerEpoch: number): void {
    const run = this.ephemeralIds.get(runId);
    if (run && !run.localAttempts?.has(id)) (run.localAttempts ??= new Map()).set(id, { lease, writerEpoch });
  }

  private retryRetirement(): void {
    for (const root of this.awaitingPayment ?? []) this.releaseEphemeral(root);
  }

  /** Pairing and budget reconciliation can still read closed children until the root seals. */
  private releaseEphemeral(root: ReducedRunJournalState): boolean {
    if (this.runs.get(root.runId) !== root) return false;
    const owner = this.ephemeralIds.get(root.runId)!;
    const family = new Map([[root, owner]]);
    for (const [state, run] of family) {
      run.releaseRoot = root;
      if (run.consumers || !state.closed || !state.terminal || state.terminal.status === "uncertain" ||
          state.terminal.unconfirmedEffects.length || Object.keys(state.activeWriters).length ||
          state.detachedTransferIds.length) return false;
      for (const [id, attempt] of run.localAttempts ?? []) {
        const intent = state.budgetIntents[id];
        if (state.persistedSpec?.budgetSpec && intent?.writerEpoch !== attempt.writerEpoch) return false;
        if (!attempt.lease.canRetireLocalAttempt(id, intent)) {
          (this.awaitingPayment ??= new Set()).add(root);
          // Keep one callback alive exactly as long as the original root.
          owner.recheckPayment ??= () => this.releaseEphemeral(root);
          attempt.lease[onLocalAttemptResolved](id, owner.recheckPayment);
          return false;
        }
      }
      if (this.ephemeralIds.size === this.ephemeralRoots) break;
      const paired = new Set<string>();
      for (let i = state.facts.length - 1; i >= 0; i--) {
        const fact = state.facts[i]!;
        if (fact.type === "tool_settled" && fact.settlement.status !== "uncertain") paired.add(fact.settlement.callKey);
        if (fact.type !== "subrun_spawned" || fact.parentCallKey === undefined) continue;
        const child = this.runs.get(fact.childRunId);
        const delegate = this.ephemeralIds.get(fact.childRunId);
        if (!paired.has(fact.parentCallKey) || delegate?.root !== false ||
            !child || child.parentRunId !== state.runId || child.openInputId !== fact.childInputId) return false;
        family.set(child, delegate);
      }
    }
    const budget = root.persistedSpec?.budgetSpec;
    if (budget?.externalAuthorityRequired) {
      for (const state of family.keys()) {
        if (Object.values(chargesAt(state.budgetIntents, Date.now())).some(i =>
          i.status === "reserved" || i.status === "pending" || i.paymentPending)) {
          (this.awaitingPayment ??= new Set()).add(root);
          return false;
        }
      }
      // A metered root can have other live runs. Retire only this family in the shared ledger below.
      if (budget.rootLeaseId === undefined && family.size > 1 && this.budgetOwners && !this.budgetOwners.retireExternal(family)) return false;
    }
    if (budget?.rootLeaseId !== undefined) {
      const stream = rootBudgetCoordStreamId(budget.rootLeaseId);
      let waiting = this.awaitingCoordination?.get(stream);
      if (!this.budgetOwners?.retire(budget.rootLeaseId, root, family)) {
        if (!waiting) (this.awaitingCoordination ??= new Map()).set(stream, waiting = new Set());
        waiting.add(root);
        return false;
      }
      if (waiting?.delete(root) && !waiting.size) this.awaitingCoordination!.delete(stream);
    }
    this.awaitingPayment?.delete(root);
    for (const [{ runId }, run] of family) {
      this.closedRunIds.delete(runId);
      for (const [id, { lease }] of run.localAttempts ?? []) lease.retireLocalAttempt(id);
      this.ephemeralIds.delete(runId);
      this.runs.delete(runId);
    }
    this.ephemeralRoots--;
    return true;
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
          if (!this.ephemeralIds.has(runId)) {
            for (const [id, hold] of Object.entries(state.budgetIntents)) {
              if (!hold.paymentPending && (hold.status === "settled" || hold.status === "released")) delete state.budgetIntents[id];
            }
          }
          state.compactedThroughVersion = state.version;
        }
        this.closedRunIds.delete(runId);
        compacted += 1;
      }
    }

    return compacted;
  }

  async openRun(input: {
    readonly expectedAuthorityId?: string;
    readonly localLockId?: string;
    readonly runId: JournalAddress;
    readonly inputId: string;
    readonly payloadDigest: string;
    readonly writerEpoch: number;
    readonly initialEntries?: readonly import("./contracts.js").RunOpeningEntry[];
    readonly persistedSpec?: PersistedRunSpecHeader;
    readonly ephemeral?: boolean;
  }): Promise<{ readonly authorityId?: string; readonly created: boolean; readonly version: number; readonly writerEpoch: number; readonly initialEntriesCommitted?: true }> {
    verifiedAuthority(this.storageId, input.expectedAuthorityId);
    if (input.localLockId !== undefined) selectOpeningLocks(this, this.storageId, input.localLockId);
    const runId = journalAddressId(input.runId);
    const isCoord = typeof input.runId !== "string";
    const existing = this.stateAt(input.runId);
    if (existing) {
      if (existing.openInputId === input.inputId) {
        if (existing.openPayloadDigest !== input.payloadDigest) {
          throw new IdempotencyConflictError(input.inputId);
        }
        return {
          authorityId: this.storageId, created: false,
          version: existing.version,
          writerEpoch: existing.writerEpoch,
        };
      }
      throw new IdempotencyConflictError(
        runId,
        `Run "${runId}" already exists with a different inputId ("${existing.openInputId}").`,
      );
    }

    if (input.ephemeral && this.ephemeralRoots >= this.capacity && this.awaitingPayment?.size) {
      this.budgetOwners?.closeExpiredUnreconciled(Date.now());
      if (!this.budgetOwners) this.retryRetirement();
    }
    const used = input.ephemeral ? this.ephemeralRoots : this.runs.size - this.ephemeralIds.size;
    if (!isCoord && used >= this.capacity) throw new MemoryJournalCapacityError(this.capacity);
    const createdState = createInitialReducedRunState({
      runId: input.runId,
      inputId: input.inputId,
      payloadDigest: input.payloadDigest,
      writerEpoch: input.writerEpoch,
      ...(input.persistedSpec ? { persistedSpec: input.persistedSpec } : {}),
    });
    if (input.initialEntries) applyRunOpening(createdState, input.initialEntries);
    if (isCoord) {
      this.budgetOwners?.restore(createdState);
      this.coordination.set(runId, createdState);
    }
    else {
      this.runs.set(runId, createdState);
      if (input.ephemeral) {
        this.ephemeralIds.set(runId, { root: true });
        this.ephemeralRoots++;
      }
    }
    return {
      authorityId: this.storageId, created: true,
        ...(input.initialEntries?.length ? { initialEntriesCommitted: true as const } : {}),
      version: createdState.version,
      writerEpoch: input.writerEpoch,
    };
  }

  admitStart(request: ExecutionStartRequest, begin: Parameters<AdmitStart>[1]): void {
    const admission = admitExecutionStart(request, begin);
    let hop = admission.next();
    while (!hop.done) hop = admission.next(this.stateAt(hop.value));
    if (hop.value) this.runs.get(request.runId)!.modelAdmission = hop.value;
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
    maxInputQueueSize?: number,
  ): Promise<{ readonly authorityId?: string; readonly version: number; readonly writerEpoch: number; readonly closed: boolean }> {
    const state = this.runs.get(runId);
    if (!state) {
      throw new VersionConflictError(runId, 0, -1);
    }
    if (state.closed && requestedWriterEpoch === undefined) {
      return {
        authorityId: this.storageId,
        version: state.version,
        writerEpoch: state.writerEpoch,
        closed: true,
      };
    }
    const nextEpoch = requestedWriterEpoch ?? state.writerEpoch + 1;
    if (nextEpoch <= state.writerEpoch) {
      throw new StaleWriterEpochError(runId, nextEpoch, state.writerEpoch);
    }
    applyJournalEntriesToState(state, nextEpoch, claimId === undefined ? [] : [{ kind: "writer_claim", claimId, maxInputQueueSize }]);
    return {
        authorityId: this.storageId,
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

  private checkReservation(entries: readonly JournalRecord["entry"][]): void {
    for (const entry of entries) {
      if (entry.kind !== "coordination_state" || !entry.requireActive) continue;
      const { runId, expectedVersion, writerEpoch } = entry.requireActive;
      const run = this.runs.get(runId);
      if (!run || run.closed || run.version !== expectedVersion || run.writerEpoch !== writerEpoch)
        throw new VersionConflictError(runId, expectedVersion, run?.version ?? -1);
    }
  }

  async append(
    key: JournalAddress,
    expectedVersion: number,
    writerEpoch: number,
    entries: readonly JournalRecord["entry"][],
  ): Promise<{ readonly version: number; readonly released?: boolean }> {
    const runId = journalAddressId(key);
    const state = this.stateAt(key);
    if (!state) {
      throw new VersionConflictError(runId, expectedVersion, -1);
    }
    if (writerEpoch < state.writerEpoch) {
      throw new StaleWriterEpochError(runId, writerEpoch, state.writerEpoch);
    }
    entries = deepCloneAndFreeze(entries);
    if (state.coordination) this.checkReservation(entries);
    assertJournalPreconditions(state, entries, writerEpoch);
    if (state.version !== expectedVersion) {
      throw new VersionConflictError(runId, expectedVersion, state.version);
    }
    validateNotificationSlotsBeforeApply(state, entries);
    const wasClosed = state.closed;
    applyJournalEntriesToState(state, writerEpoch, entries, { cloneAndFreezeEntries: false });
    const released = this.finishAppend(state, wasClosed, entries);
    if (!state.coordination) journalResources(this).controls?.get(runId)?.commit(state);
    return { version: state.version, ...(released !== undefined && { released }) };
  }

  async commitMultiRun(ops: readonly JournalTransactionOperation[]): Promise<void> {
    const seen = new Set<string>();
    const states = new Map<JournalTransactionOperation & { confirmationDigest?: string }, ReducedRunJournalState>();
    let namedCreations = 0;
    let delegates: string[] | undefined;
    for (const source of ops) {
      // Freeze only this transaction. A later uncloneable payload must reject
      // before a creation, version, or receipt from any earlier op is visible.
      const op = { ...source, entries: deepCloneAndFreeze(source.entries) };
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
        // An absent generated root may have been used and retired while this grant waited.
        if (typeof op.runId !== "string" && this.budgetOwners) {
          const epoch = this.budgetOwners.creationEpoch(id);
          if (epoch > op.writerEpoch) throw new VersionConflictError(id, op.writerEpoch, epoch);
        }
        state = createInitialReducedRunState({
          runId: op.runId,
          writerEpoch: op.writerEpoch,
          ...op.create,
        });
        if (typeof op.runId === "string") {
          // Only an engine-bound creation shares the anonymous root's identity slot.
          const { parentRunId, openInputId } = state;
          if (parentRunId !== undefined && this.ephemeralIds.has(parentRunId) &&
              ops.find(owner => owner.runId === parentRunId)?.entries.some(e =>
                e.kind === "fact" && e.event.type === "subrun_spawned" && e.event.parentCallKey !== undefined &&
                e.event.childRunId === id && e.event.childInputId === openInputId)) {
            (delegates ??= []).push(id);
          } else namedCreations++;
        }
      }
      if (op.writerEpoch < state.writerEpoch)
        throw new StaleWriterEpochError(id, op.writerEpoch, state.writerEpoch);
      if (state.coordination) this.checkReservation(op.entries);
      assertJournalPreconditions(state, op.entries, op.writerEpoch);
      validateNotificationSlotsBeforeApply(state, op.entries);
      const confirmationDigest = op.entries.some(entry => entry.confirmOutcome) ? outcomeDigest(op.entries) : undefined;
      states.set({ ...op, confirmationDigest }, state);
    }
    if (
      namedCreations &&
      this.runs.size - this.ephemeralIds.size + namedCreations > this.capacity
    ) {
      throw new MemoryJournalCapacityError(this.capacity);
    }
    if (delegates) for (const id of delegates) this.ephemeralIds.set(id, { root: false });
    const releases = new Set<ReducedRunJournalState>();
    const closedBefore = this.closedRunIds.size;
    for (const [op, state] of states) {
      if (op.create) {
        if (state.coordination) this.budgetOwners?.restore(state);
        (state.coordination ? this.coordination : this.runs).set(state.runId, state);
      }
      if (!op.entries.length) continue;
      const wasClosed = state.closed;
      applyJournalEntriesToState(state, op.writerEpoch, op.entries, { cloneAndFreezeEntries: false, confirmationDigest: op.confirmationDigest });
      this.finishAppend(state, wasClosed, op.entries, releases);
    }
    for (const state of states.values()) if (!state.coordination) journalResources(this).controls?.get(state.runId)?.commit(state);
    // A later operation in this commit can still replace the coordination document.
    for (const root of releases) this.releaseEphemeral(root);
    if (this.closedRunIds.size > closedBefore) this.pruneClosedRuns(this.maxClosedRuns);
  }

  private finishAppend(state: ReducedRunJournalState, wasClosed: boolean,
    entries: readonly JournalRecord["entry"][], releases?: Set<ReducedRunJournalState>): boolean | undefined {
    if (state.coordination) {
      const waiting = this.awaitingCoordination?.get(state.runId);
      if (waiting) for (const root of waiting) {
        if (releases) releases.add(root);
        else this.releaseEphemeral(root);
      }
      return;
    }
    if (!state.closed) return;
    const release = entries.some(e => e.kind === "release_ephemeral");
    const run = this.ephemeralIds.get(state.runId);
    const root = release && run?.root ? state : run?.releaseRoot;
    if (root) {
      if (releases) releases.add(root);
      else if (this.releaseEphemeral(root)) return release ? true : undefined;
    }
    if (!wasClosed) {
      this.closedRunIds.add(state.runId);
      if (!releases) this.pruneClosedRuns(this.maxClosedRuns);
    }
    return release ? false : undefined;
  }

  async read(runId: JournalAddress, fromVersion = 0): Promise<readonly JournalRecord[]> {
    const state = this.stateAt(runId);
    if (!state) return deepCloneAndFreeze([]);
    return deepCloneAndFreeze(readRunRecords(state, fromVersion));
  }

  async snapshot(runId: JournalAddress, options?: { readonly checkpoint?: boolean }): Promise<JournalRunSnapshot | undefined> {
    const state = this.stateAt(runId);
    if (!state) return undefined;
    return buildSnapshotFromReducedState(state, { authorityId: this.storageId, checkpoint: options?.checkpoint });
  }
}

/** A single reader owns the cursor. Closing also releases requests behind a suspended read. */
export function serializeObservation(
  source: AsyncIterator<ObservedEventEnvelope>,
): AsyncIterator<ObservedEventEnvelope> {
  type Result = IteratorResult<ObservedEventEnvelope>;
  const done: Result = { done: true, value: undefined };
  const pending: Array<(item: Result | PromiseLike<Result>) => void> = [];
  let closing: Promise<Result> | undefined;
  let current: Promise<Result> | undefined;
  function close(): Promise<Result> {
    if (closing) return closing;
    // Cancel the subscription immediately, then join both the current pull
    // and its release before reporting completion to any queued reader.
    closing = Promise.allSettled([source.return?.(), current]).then(results => {
      for (const result of results) if (result.status === "rejected") throw result.reason;
      return done;
    });
    for (const reader of pending) reader(closing);
    pending.length = 0;
    return closing;
  }
  async function read(): Promise<void> {
    while (pending.length) {
      try {
        const item = await (current = source.next());
        current = undefined;
        if (item.done) { close(); return; }
        pending.shift()?.(item);
      } catch (error) {
        current = undefined;
        const first = pending.shift();
        first?.(close().then(() => { throw error; }));
      }
    }
  }
  return {
    next: () => closing ?? new Promise<Result>(resolve => {
      pending.push(resolve);
      if (pending.length === 1) void read();
    }),
    return: close,
  };
}

interface ProgressCut {
  readonly batch: number;
  readonly window: { batch: number; visible: number; closed: boolean };
}

interface BufferedProgressEntry {
  /** Position between committed facts. Progress never advances a resume cursor. */
  readonly after: number;
  readonly cut?: ProgressCut;
  readonly event: ProgressEvent;
  readonly bytes: number;
}

interface SubscriberQueue {
  factCursor: number;
  readonly progressBuffer: BufferedProgressEntry[];
  totalBufferedBytes: number;
  droppedProgress: boolean;
  closed: boolean;
  notify?: () => void;
}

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
  private modelProgress?: { window: ProgressCut["window"]; hold: boolean; allowed: () => boolean };

  /** Keep speculative deltas in the existing bounded queues. A watcher can release
   * only the prefix already present when its authority read began. */
  beginModelProgress(hold: boolean, allowed: () => boolean) {
    const window = { batch: 1, visible: 0, closed: false };
    this.modelProgress = { window, hold, allowed };
    return () => {
      if (this.modelProgress?.window === window) this.modelProgress = undefined;
      window.closed = true;
      if (allowed()) window.visible = window.batch;
      for (const sub of this.subscribers) sub.notify?.();
    };
  }

  progressCut() {
    const progress = this.modelProgress;
    if (!progress || !this.subscribers.size) return;
    const { window, allowed } = progress;
    const batch = window.batch++;
    return () => {
      if (!window.closed && allowed()) {
        window.visible = batch;
        for (const sub of this.subscribers) sub.notify?.();
      }
    };
  }
  private finished = false;
  get hasTerminal(): boolean { return this.finished; }
  private maxProgressBufferSize: number;
  private maxProgressEventBytes: number;
  private maxProgressBufferBytes: number;

  constructor(optionsOrSize: number | DualSpeedEventHubOptions = RUN_LIMITS.maxProgressBufferSize) {
    if (typeof optionsOrSize === "number") {
      this.maxProgressBufferSize = Math.max(1, Math.floor(optionsOrSize));
      this.maxProgressEventBytes = RUN_LIMITS.maxProgressEventBytes;
      this.maxProgressBufferBytes = Math.max(
        this.maxProgressEventBytes,
        Math.min(RUN_LIMITS.maxProgressBufferBytes, this.maxProgressBufferSize * 8192),
      );
    } else {
      this.maxProgressBufferSize = Math.max(
        1,
        Math.floor(optionsOrSize.maxProgressBufferSize ?? RUN_LIMITS.maxProgressBufferSize),
      );
      this.maxProgressEventBytes = Math.max(
        256,
        Math.floor(optionsOrSize.maxProgressEventBytes ?? RUN_LIMITS.maxProgressEventBytes),
      );
      this.maxProgressBufferBytes = Math.max(
        this.maxProgressEventBytes,
        Math.floor(
          optionsOrSize.maxProgressBufferBytes ??
            Math.min(
              RUN_LIMITS.maxProgressBufferBytes,
              this.maxProgressBufferSize * this.maxProgressEventBytes,
            ),
        ),
      );
    }
  }

  /** A new holder can narrow the live stream. Never trim a committed fact. */
  tightenProgressLimits(options: DualSpeedEventHubOptions): void {
    const size = Math.min(this.maxProgressBufferSize, Math.max(1, Math.floor(options.maxProgressBufferSize ?? Infinity)));
    const bytes = Math.min(this.maxProgressEventBytes, Math.max(256, Math.floor(options.maxProgressEventBytes ?? Infinity)));
    const total = Math.min(this.maxProgressBufferBytes, Math.max(bytes, Math.floor(options.maxProgressBufferBytes ?? Infinity)));
    if (size === this.maxProgressBufferSize && bytes === this.maxProgressEventBytes && total === this.maxProgressBufferBytes) return;
    this.maxProgressBufferSize = size;
    this.maxProgressEventBytes = bytes;
    this.maxProgressBufferBytes = total;
    for (const sub of this.subscribers) {
      const buffer = sub.progressBuffer;
      const start = Math.max(buffer.length - size, buffer.findLastIndex(e => e.bytes > bytes) + 1);
      const keep = buffer.length - start;
      while (buffer.length > keep || sub.totalBufferedBytes > total) {
        sub.totalBufferedBytes -= buffer.shift()!.bytes;
        sub.droppedProgress = true;
      }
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
      this.modelProgress = undefined;
      this.finished = true;
    }
    for (const sub of this.subscribers) {
      sub.notify?.();
    }
  }

  publishProgress(rawEvent: ProgressEvent): void {
    if (this.finished || !this.subscribers.size) return;
    const after = this.facts.length;
    const progress = rawEvent.type !== "tool_progress" && this.modelProgress;
    const cut = progress && (progress.hold || !progress.allowed())
      ? { window: progress.window, batch: progress.window.batch } : undefined;
    const { event, bytes } = clipProgressEventToBytes(
      rawEvent,
      this.maxProgressEventBytes,
    );

    for (const sub of this.subscribers) {
      if (sub.closed) continue;

      const buf = sub.progressBuffer;
      const last = buf[buf.length - 1];
      const merged = last?.after === after &&
        last.cut?.window === cut?.window && last.cut?.batch === cut?.batch &&
        last.bytes + bytes <= this.maxProgressEventBytes &&
        sub.totalBufferedBytes + bytes <= this.maxProgressBufferBytes &&
        mergeProgress(last.event, event);
      if (merged) {
        const mergedBytes = measureProgressPayloadBytes(merged);
        sub.totalBufferedBytes += mergedBytes - last.bytes;
        buf[buf.length - 1] = { after, event: merged, bytes: mergedBytes, cut };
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
        buf.push({ after, event, bytes, cut });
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

        return serializeObservation({
          async next(): Promise<IteratorResult<ObservedEventEnvelope>> {
            while (!sub.closed) {
              const fact = hub.facts[sub.factCursor];
              const buffer = sub.progressBuffer;
              const head = buffer[0];
              if (head && head.after <= sub.factCursor) {
                const { cut } = head;
                let index = 0;
                if (cut && cut.batch > cut.window.visible) {
                  if (cut.window.closed || hub.finished || fact?.type === "turn_committed") {
                    sub.totalBufferedBytes -= buffer.shift()!.bytes;
                    sub.droppedProgress = true;
                    continue;
                  }
                  // Speculative model output cannot delay an independent tool or a committed fact.
                  index = buffer.findIndex(entry => entry.after <= sub.factCursor && entry.event.type === "tool_progress");
                }
                if (index >= 0) {
                  const entry = index ? buffer.splice(index, 1)[0]! : buffer.shift()!;
                  sub.totalBufferedBytes -= entry.bytes;
                  const event = sub.droppedProgress ? { ...entry.event, progressGap: true } : entry.event;
                  sub.droppedProgress = false;
                  return { done: false, value: { cursor: sub.factCursor, event } };
                }
              }
              if (fact) return { done: false, value: { cursor: ++sub.factCursor, event: fact } };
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
        });
      },
    };
  }
}

function measureProgressPayloadBytes(event: ProgressEvent): number {
  if (event.type === "model_idle_warning") return 3 * Float64Array.BYTES_PER_ELEMENT;
  return Buffer.byteLength(event.type === "tool_progress" ? event.delta : event.text);
}

function clipProgressEventToBytes(
  event: ProgressEvent,
  maxBytes: number,
): { readonly event: ProgressEvent; readonly bytes: number } {
  const bytes = measureProgressPayloadBytes(event);
  if (bytes <= maxBytes || event.type === "model_idle_warning") return { event, bytes };
  // Buffer.write stops before a partial UTF-8 character and never copies the discarded tail.
  const prefix = Buffer.alloc(maxBytes);
  const written = prefix.write(event.type === "tool_progress" ? event.delta : event.text);
  const text = prefix.toString("utf8", 0, written);
  return {
    event: event.type === "tool_progress"
      ? { ...event, delta: text, progressGap: true }
      : { ...event, text, progressGap: true },
    bytes: written,
  };
}

function mergeProgress(a: ProgressEvent, b: ProgressEvent): ProgressEvent | undefined {
  if (a.type !== b.type || a.runId !== b.runId) return;
  const gap = a.progressGap || b.progressGap ? { progressGap: true } : {};
  if ((a.type === "text_delta" && b.type === "text_delta" && a.blockId === b.blockId &&
      (a.offset === undefined ? b.offset === undefined : b.offset === a.offset + a.text.length)) ||
      (a.type === "reasoning_delta" && b.type === "reasoning_delta" && !!a.redacted === !!b.redacted))
    return { ...a, text: a.text + b.text, ...gap };
  if (a.type === "tool_progress" && b.type === "tool_progress" && a.callKey === b.callKey)
    return { ...a, delta: a.delta + b.delta, ...gap };
}
