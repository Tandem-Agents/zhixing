import { setImmediate as yieldTurn, setTimeout as wait } from "node:timers/promises";
import { UnconfirmedJournalAppend, appendCommandBatch, checkCommandAdmission, definitiveAppendError, inspectOutcome, JournalOperationFailure, nextControlSeq, readDecisionSnapshot, type JournalAppendAttempt } from "./journal-state-reducer.js";
import { journalResources } from "./resource-lock.js";
import {
  VersionConflictError,
  StaleWriterEpochError,
  type CanonicalItem,
  type FactEvent,
  type JournalPort,
  type JournalRecord,
  type JournalRunSnapshot,
  type RunTerminal,
  type ToolSettlementItem,
} from "./contracts.js";
import type { DualSpeedEventHub } from "./memory-journal.js";
import { paymentReceipt } from "./attempt-state.js";

export { CommandAlreadyAdmittedExternallyError } from "./contracts.js";

/**
 * Thrown by `RunCommitChannel` when a same-epoch cross-engine `cancel_accepted` or `input_accepted`
 * landed on disk before a `run_terminal` append, signaling the run driver to re-evaluate terminal
 * sealing (or run another step for newly admitted input) from the merged authoritative state.
 */
export class ExternalStateInvalidatedTerminalError extends Error {
  constructor(readonly runId: string) {
    super(`Run "${runId}" terminal draft invalidated by external same-epoch control-plane commit.`);
    this.name = "ExternalStateInvalidatedTerminalError";
  }
}

export type JointOutcome = (run: import("./contracts.js").JournalTransactionOperation) => Promise<void>;

export interface PendingOutcomeCommit {
  readonly commitWith?: JointOutcome;
  readonly entries: readonly JournalRecord["entry"][];
  readonly onCanonical?: (item: CanonicalItem) => void;
  readonly onCommitted?: () => void;
}

type QueuedOutcome = PendingOutcomeCommit & { attempted?: JournalAppendAttempt };

const COMMIT_WAIT_MS = 3_000;

/** The caller owns a command until confirmation. A driver can also retry
 * a known outcome at its original position before relinquishing it. */
export async function commitResult<T>(owner: "driver" | "caller", send: () => Promise<T>): Promise<T> {
  const until = performance.now() + COMMIT_WAIT_MS;
  let version = -1, pause = 2;
  for (;;) {
    try { return await send(); }
    catch (error) {
      if (performance.now() >= until) throw error;
      if (error instanceof VersionConflictError) {
        // The original stream is gone. A late payer must not retry its
        // recorded position against a future run with the same name.
        if (error.actualVersion === -1 && error.expectedVersion >= 0) throw error;
        if (error.actualVersion > version) {
          version = error.actualVersion;
          continue;
        }
      } else if (owner === "caller" || definitiveAppendError(error)) throw error;
      await wait(pause);
      pause = Math.min(100, pause * 2);
    }
  }
}

/** Derive only missing facts. A retry (including a lost acknowledgement)
 * always reads the committed projection before making another proposal.
 * Undefined means the dispatch is ineligible, [] means it is already recorded. */
type Receipt = (head: JournalRunSnapshot) => readonly JournalRecord["entry"][] | undefined;
type ReceiptResult = "recorded" | "inapplicable";
class PendingReceipts extends Map<Receipt, (result: ReceiptResult) => void> {
  private readonly retries = new WeakMap<JournalPort, { version: number; done: Promise<unknown> }>();

  // Only contenders that lost to the same version share a retry turn. Fresh
  // deliveries, a newer head and reattachments bypass any outstanding reply.
  retry(journal: JournalPort, runId: string, receipt: Receipt, version: number) {
    const send = () => this.has(receipt) ? submitReceipt(journal, runId, receipt) : undefined;
    const prior = this.retries.get(journal);
    const attempt = prior?.version === version ? prior.done.then(send) : Promise.resolve(send());
    this.retries.set(journal, { version, done: waitForReceipt(attempt).catch(() => undefined) });
    return attempt;
  }
}
const undelivered = new WeakMap<object, Map<string, PendingReceipts>>();

async function submitReceipt(journal: JournalPort, runId: string, prepare: Receipt) {
  const head = await readDecisionSnapshot(journal, runId, undefined, true);
  const entries = head && prepare(head);
  if (!head || !entries) return "inapplicable" as const;
  if (entries.length) {
    const { version, writerEpoch: epoch } = head;
    try { await journal.append(runId, version, epoch, entries); }
    catch (error) {
      if (definitiveAppendError(error) ||
          await inspectOutcome(journal, runId, { version, epoch, entries }) !== "committed") throw error;
    }
  }
  return "recorded" as const;
}

export function waitForReceipt<T>(work: Promise<T>) {
  const cancel = new AbortController();
  const deadline = wait(COMMIT_WAIT_MS, undefined, { signal: cancel.signal }).catch(() => undefined);
  return Promise.race([work, deadline]).finally(() => cancel.abort());
}

/** A caller can stop waiting without retiring the evidence. Only its origin
 * retries. A new port can help immediately, even during a stalled original
 * read. Each proposal rechecks the ledger, never repeats the business action. */
export function deliverReceipts(journal: JournalPort, runId: string, add?: Receipt,
  onSettled?: (result: ReceiptResult) => void | Promise<void>) {
  const authority = journalResources(journal);
  let runs = undelivered.get(authority);
  let pending = runs?.get(runId);
  if (!pending && !add) return;
  if (!runs) undelivered.set(authority, runs = new Map());
  if (!pending) runs.set(runId, pending = new PendingReceipts());
  const deliver = async (receipt: Receipt) => {
    let pause = 2, version = -1;
    while (pending.has(receipt)) {
      try {
        const result = version < 0 ? await submitReceipt(journal, runId, receipt)
          : await pending.retry(journal, runId, receipt, version);
        if (!result) return;
        const finish = pending.get(receipt);
        if (pending.delete(receipt) && !pending.size) runs.delete(runId);
        return finish?.(result);
      } catch (error) {
        if (!add || !pending.has(receipt)) return;
        if (error instanceof VersionConflictError && error.actualVersion > version) {
          version = error.actualVersion;
          await yieldTurn();
        } else {
          await wait(pause, undefined, { ref: false });
          pause = Math.min(1_000, pause * 2);
        }
      }
    }
  };
  if (!add) return waitForReceipt(Promise.all(Array.from(pending.keys(), deliver)));
  const work = new Promise<ReceiptResult>(resolve => {
    pending.set(add, resolve);
    void deliver(add);
  });
  return waitForReceipt(onSettled ? work.then(async result => { await onSettled(result); return result; }) : work);
}

/**
 * Single authoritative per-run serialized journal commit channel.
 *
 * Sole owner of:
 *   - monotonic `writerEpoch`, `version`, `nextSeq`, `closed`, and serialized `commitTail`;
 *   - authoritative `FactEvent.version` (and embedded `RunTerminal.version`) stamping inside the
 *     serialized append queue so concurrent commits never collide, invert, or drift from `JournalRecord.version`;
 *   - strict separation between fail-closed pre-action commits (`commitEntries`) and ordered post-action
 *     known-outcome backfill commits (`commitKnownOutcome` / `flushPendingOutcomes`) so a transient journal
 *     append fault NEVER drops already-delivered inputs or falsifies already-completed tool receipts;
 *   - lightweight post-terminal reconciliation via `appendFactLocked()` after heavy `eventHub` is detached.
 */
export class RunCommitChannel {
  private _writerEpoch: number;
  private _version: number;
  private _nextSeq = 0;
  // Drafts reserve numbers before entering the queue. A later reservation can commit first.
  private committedSeq = 0;
  private _closed = false;
  private _commitTail: Promise<void> = Promise.resolve();
  private readonly _pendingOutcomes: QueuedOutcome[] = [];
  private _eventHub?: DualSpeedEventHub;
  private _onExternalRecords?: (
    records: readonly JournalRecord[],
    snap: JournalRunSnapshot,
    previousVersion: number,
  ) => void;
  private _shouldInvalidateTerminal?: (snap: JournalRunSnapshot, draft: RunTerminal) => boolean;

  constructor(
    readonly runId: string,
    private readonly journal: JournalPort,
    initialWriterEpoch: number,
    initialVersion: number,
    eventHub: DualSpeedEventHub,
    private readonly withControlLock: <T>(fn: () => Promise<T>) => Promise<T>,
    readonly observe?: (listener: (state?: JournalRunSnapshot) => void) => () => void,
  ) {
    this._writerEpoch = initialWriterEpoch;
    this._version = initialVersion;
    this._eventHub = eventHub;
  }

  setOnExternalRecords(
    handler: (records: readonly JournalRecord[], snap: JournalRunSnapshot, previousVersion: number) => void,
  ): void {
    this._onExternalRecords = handler;
  }

  setShouldInvalidateTerminal(
    predicate: (snap: JournalRunSnapshot, draft: RunTerminal) => boolean,
  ): void {
    this._shouldInvalidateTerminal = predicate;
  }

  get writerEpoch(): number {
    return this._writerEpoch;
  }

  get version(): number {
    return this._version;
  }

  get nextSeqValue(): number {
    return this._nextSeq;
  }

  get closed(): boolean {
    return this._closed;
  }

  advanceWriterEpoch(epoch: number): void {
    if (epoch > this._writerEpoch) {
      this._writerEpoch = epoch;
    }
  }

  /** Restores authoritative version, epoch, and seq counters when resuming a durable run. */
  restoreCounters(input: {
    readonly version: number;
    readonly writerEpoch: number;
    readonly nextSeq: number;
  }): void {
    this._version = input.version;
    this._writerEpoch = input.writerEpoch;
    this._nextSeq = input.nextSeq;
    this.committedSeq = input.nextSeq;
  }

  private observeSequence(seq: number): void {
    if (seq > this.committedSeq) this.committedSeq = seq;
    if (seq > this._nextSeq) this._nextSeq = seq;
  }

  snapshot() {
    return this.journal.snapshot(this.runId);
  }

  decisionSnapshot(withDispatch = false) {
    return readDecisionSnapshot(this.journal, this.runId, undefined, withDispatch);
  }

  /** An execution guard can still send proof when its driver loses the run. */
  commitWriterOutcome(entries: readonly JournalRecord["entry"][], onCommitted?: () => void): Promise<void | false> {
    return this.commitConfirmedOutcome(entries, onCommitted).catch(() => false as const);
  }

  /** Retry the original queued position. A transient failure does not turn
   * a normal completion into a second, late result. */
  async commitConfirmedOutcome(entries: readonly JournalRecord["entry"][], onCommitted?: () => void): Promise<void> {
    const batch = { entries, onCommitted };
    this._pendingOutcomes.push(batch);
    try { await commitResult("driver", () => this.flushPendingOutcomes()); }
    catch (error) { if (this._pendingOutcomes.includes(batch)) throw error; }
  }

  /**
   * Executes `fn` serialized on this run's commit queue (draining pending post-action outcomes first)
   * so multi-run atomic commits (`commitMultiRun`) never race with in-flight single-run `append`s.
   */
  runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    return this.enqueueSerialized(async () => {
      await this.drainPendingOutcomesInternal();
      return fn();
    });
  }

  /** Synchronizes version and eventHub after an atomic multi-run journal commit (e.g. `detachSubRun`). */
  syncExternalCommit(newVersion: number, facts: readonly FactEvent[]): void {
    if (newVersion > this._version) {
      this._version = newVersion;
    }
    for (const fact of facts) {
      this.observeSequence(fact.seq);
      this._eventHub?.publishFact(fact);
    }
  }

  /**
   * Synchronizes local version, seq, and fact stream to an externally advanced same-epoch
   * snapshot AFTER the caller has reconciled external control-plane state (`reconcileExternalStateLocked`),
   * ensuring NO intermediate control facts (`append_input`, `cancel_accepted`, etc.) are ever skipped!
   */
  syncExternalSnapshot(snap: JournalRunSnapshot, rawDelta: readonly JournalRecord[]): void {
    if (this._closed || snap.closed || snap.writerEpoch !== this._writerEpoch) {
      return;
    }
    const prevVersion = this._version;
    if (snap.version <= prevVersion) {
      return;
    }
    this._version = snap.version;
    for (const item of snap.items) this.observeSequence(item.seq);
    for (const fact of snap.facts) {
      if (fact.version <= snap.version) this.observeSequence(fact.seq);
    }
    for (const fact of collectOrderedExternalFactsInWindow(prevVersion, snap, rawDelta)) {
      this.observeSequence(fact.seq);
      this._eventHub?.publishFact(fact);
    }
  }

  nextSeq(count = 1): number {
    const first = this._nextSeq + 1;
    this._nextSeq += count;
    return first;
  }

  markClosed(): void {
    this._closed = true;
  }

  detachEventHub(): void {
    this._eventHub = undefined;
  }

  /**
   * Fail-closed pre-action / gate / terminal commit: drains any earlier pending post-action
   * known-outcome batches first in exact FIFO order, then appends `entries`.
   * If `journal.append` throws on `entries`, `entries` is NOT buffered and caller state stays intact.
   */
  commitEntries(
    entries: readonly JournalRecord["entry"][],
    commitOpts?: {
      readonly abortIf?: () => boolean;
      readonly validateAdmission?: () => void;
      readonly onCanonical?: (item: CanonicalItem) => void;
      readonly onFactCommitted?: (fact: FactEvent) => void;
      readonly onCommitted?: () => void;
    },
  ): Promise<{ readonly committed: boolean; readonly version: number }> {
    if (entries.length === 0 && this._pendingOutcomes.length === 0) {
      commitOpts?.onCommitted?.();
      return Promise.resolve({ committed: true, version: this._version });
    }
    return this.enqueueSerialized(async () => {
      if (commitOpts?.abortIf?.()) {
        return { committed: false, version: this._version };
      }
      await this.drainPendingOutcomesInternal();
      if (entries.length > 0) {
        await this.appendStampedBatch(
          entries,
          commitOpts?.onCanonical,
          commitOpts?.onFactCommitted,
          commitOpts?.validateAdmission,
        );
      }
      commitOpts?.onCommitted?.();
      return { committed: true, version: this._version };
    });
  }

  /**
   * Post-action known-outcome commit (already-delivered inputs, completed tool settlements,
   * settled budget updates): queues the batch in strict FIFO order and attempts immediate journal
   * commit. If `journal.append` transiently rejects, the batch stays queued for automatic backfill
   * before any subsequent commit or `run_terminal`, and `onCommitted` runs ONLY once persisted.
   */
  commitKnownOutcome(
    entries: readonly JournalRecord["entry"][],
    opts?: Omit<PendingOutcomeCommit, "entries">,
  ): Promise<number> {
    if (entries.length > 0) {
      this._pendingOutcomes.push({ entries, ...opts });
    } else {
      opts?.onCommitted?.();
    }
    return this.flushPendingOutcomes();
  }

  /**
   * Drains all queued post-action known-outcome batches in exact FIFO order inside the serialized
   * commit queue. Throws if `journal.append` still rejects (keeping failed batch intact at queue head).
   */
  flushPendingOutcomes(): Promise<number> {
    return this.enqueueSerialized(async () => {
      await this.drainPendingOutcomesInternal();
      return this._version;
    });
  }

  deliver(receipt: Receipt) {
    return deliverReceipts(this.journal, this.runId, receipt);
  }

  async appendFactLocked(buildFact: (seq: number) => FactEvent): Promise<void> {
    const event = buildFact(this.nextSeq());
    try {
      await this.withControlLock(() => this.commitEntries([{ kind: "fact", event }]));
    } catch {
      await this.deliver(head => head.facts.some(f => f.type === event.type &&
        "attemptId" in f && "attemptId" in event && f.attemptId === event.attemptId) ? [] :
        [{ kind: "fact", event: { ...event, seq: nextControlSeq(head), version: head.version + 1 } }]);
    }
  }

  private enqueueSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this._commitTail.then(fn, fn);
    this._commitTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async drainPendingOutcomesInternal(): Promise<void> {
    while (this._pendingOutcomes.length > 0) {
      const head = this._pendingOutcomes[0]!;
      await this.appendStampedBatch(head.entries, head.onCanonical, undefined, undefined, head);
      this._pendingOutcomes.shift();
      head.onCommitted?.();
    }
  }

  private async checkAttempt(attempted: JournalAppendAttempt, failure?: unknown): Promise<"committed" | "absent"> {
    let error: unknown = failure ?? new Error("Journal batch could not be confirmed at its original position.");
    for (let read = 0; read < 3; read++) {
      try {
        // A historical match proves the batch was written. Only the current
        // writer may continue from it (including starting an external payment).
        const records = await this.journal.read(this.runId, attempted.version);
        const snapshot = await this.journal.snapshot(this.runId);
        if (!snapshot) break;
        if (snapshot.writerEpoch !== this._writerEpoch)
          throw new StaleWriterEpochError(this.runId, this._writerEpoch, snapshot.writerEpoch);
        const status = await inspectOutcome(this.journal, this.runId, attempted, { records, snapshot });
        if (status !== "unknown") return status;
        break;
      } catch (cause) {
        if (cause instanceof StaleWriterEpochError) throw cause;
        error = failure ?? cause;
      }
    }
    throw new UnconfirmedJournalAppend(error, attempted);
  }

  private publishBatch(version: number, entries: readonly JournalRecord["entry"][],
    onCanonical?: (item: CanonicalItem) => void, onFactCommitted?: (fact: FactEvent) => void): void {
    this._version = Math.max(this._version, version);
    for (const entry of entries) {
      if (entry.kind === "canonical") {
        this.observeSequence(entry.item.seq);
        onCanonical?.(entry.item);
      } else if (entry.kind === "fact") {
        this.observeSequence(entry.event.seq);
        this._eventHub?.publishFact(entry.event);
        onFactCommitted?.(entry.event);
      }
    }
  }

  /** Stamp in journal order. Only displaced identities need their paired references updated. */
  private stampBatch(entries: readonly JournalRecord["entry"][], baseVersion: number): JournalRecord["entry"][] {
    let cursor = this.committedSeq;
    let accepted: Map<string, number> | undefined;
    let settlements: Map<string, ToolSettlementItem> | undefined;
    let checkpoints: Map<number, Extract<CanonicalItem, { kind: "compaction_checkpoint" }>> | undefined;
    const stamped = entries.map((entry, index): JournalRecord["entry"] => {
      if (entry.kind === "canonical") {
        cursor = Math.max(cursor + 1, entry.item.seq);
        if (cursor === entry.item.seq) return entry;
        const item = { ...entry.item, seq: cursor };
        if (item.kind === "tool_settlement") (settlements ??= new Map()).set(item.callKey, item);
        if (item.kind === "compaction_checkpoint") (checkpoints ??= new Map()).set(entry.item.seq, item);
        return { ...entry, item };
      }
      if (entry.kind !== "fact") return entry;
      const fact = entry.event;
      cursor = Math.max(cursor + 1, fact.seq);
      const seq = cursor;
      const version = baseVersion + index + 1;
      if (seq !== fact.seq && (fact.type === "input_accepted" || fact.type === "cancel_accepted")) {
        (accepted ??= new Map()).set(fact.commandId, seq);
      }
      if (fact.type === "tool_settled" && fact.settlement.seq === 0) {
        return { ...entry, event: { ...fact, seq, version, settlement: { ...fact.settlement, seq } } };
      }
      if (fact.type === "run_terminal") {
        const terminal = { ...fact.terminal, terminalSeq: seq, version };
        return { ...entry, event: { ...fact, seq, version, terminal } };
      }
      return { ...entry, event: { ...fact, seq, version } };
    });
    this._nextSeq = Math.max(this._nextSeq, cursor);
    if (!accepted && !settlements && !checkpoints) return stamped;
    for (const [index, entry] of stamped.entries()) {
      if (entry.kind === "command_receipt" && entry.receipt.acceptedSeq !== undefined) {
        const acceptedSeq = accepted?.get(entry.commandId);
        if (acceptedSeq !== undefined) stamped[index] = { ...entry, receipt: { ...entry.receipt, acceptedSeq } };
      } else if (entry.kind === "fact") {
        const event = entry.event;
        if (event.type === "tool_settled" && event.settlement.seq !== event.seq) {
          const settlement = settlements?.get(event.settlement.callKey);
          if (settlement) stamped[index] = { ...entry, event: { ...event, settlement } };
        } else if (event.type === "compaction_adopted") {
          const checkpoint = checkpoints?.get(event.checkpoint.seq);
          if (checkpoint) stamped[index] = { ...entry, event: { ...event, checkpoint } };
        } else if (event.type === "run_terminal" && settlements) {
          const paired = event.terminal.settlements.map(item => settlements?.get(item.callKey) ?? item);
          stamped[index] = { ...entry, event: { ...event, terminal: { ...event.terminal, settlements: paired } } };
        }
      }
    }
    return stamped;
  }

  private async appendStampedBatch(
    entries: readonly JournalRecord["entry"][],
    onCanonical?: (item: CanonicalItem) => void,
    onFactCommitted?: (fact: FactEvent) => void,
    validateAdmission?: () => void,
    outcome?: QueuedOutcome,
  ): Promise<void> {
    let retry = outcome?.attempted;
    if (retry && await this.checkAttempt(retry) === "committed") {
      this.publishBatch(retry.version + retry.entries.length, retry.entries, onCanonical, onFactCommitted);
      return;
    }
    if (retry && retry.epoch !== this._writerEpoch) throw new StaleWriterEpochError(this.runId, retry.epoch, this._writerEpoch);

    const maxSyncRetries = 6;
    for (let attempt = 0; attempt <= maxSyncRetries; attempt++) {
      validateAdmission?.();
      const baseVersion = retry?.version ?? this._version;
      // A previously attempted batch keeps its exact payload and CAS position through readback.
      const stampedEntries = retry ? retry.entries.slice() : this.stampBatch(entries, baseVersion);
      if (!retry && outcome && stampedEntries.some(e => e.kind !== "fact" && e.kind !== "canonical") &&
          stampedEntries.some(e => e.kind !== "parked_state" && e.kind !== "in_flight_turn" && e.kind !== "pending_terminal_after_turn")) {
        // A confirmed result can include removable state transitions. A checkpoint alone has no such result.
        stampedEntries[0] = { ...stampedEntries[0]!, confirmOutcome: true };
      }
      const actual = { version: baseVersion, epoch: this._writerEpoch, entries: stampedEntries };
      const confirmOriginal = outcome !== undefined || stampedEntries.some(entry => entry.confirmOutcome);
      const retryingOriginal = retry !== undefined;
      retry = undefined;
      if (outcome) outcome.attempted = actual;
      let version: number;
      try {
        if (outcome?.commitWith) {
          await outcome.commitWith({ runId: this.runId, expectedVersion: baseVersion,
            writerEpoch: actual.epoch, entries: stampedEntries });
          version = baseVersion + stampedEntries.length;
        } else {
          const result = confirmOriginal ? await this.journal.append(this.runId, baseVersion, actual.epoch, stampedEntries)
            : await appendCommandBatch(this.journal, this.runId, baseVersion, actual.epoch, stampedEntries);
          version = result.version;
        }
      } catch (err) {
        if (confirmOriginal && (!definitiveAppendError(err) || retryingOriginal)) {
          if (await this.checkAttempt(actual, err) === "committed") {
            this.publishBatch(baseVersion + stampedEntries.length, stampedEntries, onCanonical, onFactCommitted);
            return;
          }
          if (!definitiveAppendError(err)) throw new JournalOperationFailure(err);
        }
        if (!(err instanceof VersionConflictError) || attempt >= maxSyncRetries) {
          throw err;
        }
        // Same-authority cross-engine governance/control-plane commits (even if `compactRun` pruned
        // raw `doc.records`!) legitimately advance `version` under the SAME writerEpoch without fencing.
        const [head, rawDelta] = await Promise.all([
          this.journal.snapshot(this.runId),
          this.journal.read(this.runId, baseVersion),
        ]);
        const snap = head && !head.budgetIntents && rawDelta.some(r => r.entry.kind === "budget_intent")
          ? await readDecisionSnapshot(this.journal, this.runId, head, true) : head;
        const delta = snap
          ? rawDelta.filter((rec) => rec.version > baseVersion && rec.version <= snap.version)
          : [];
        if (
          !snap ||
          snap.closed ||
          snap.writerEpoch !== this._writerEpoch ||
          snap.version <= baseVersion ||
          (entries.some((e) => e.kind === "fact" && e.event.type === "run_opened") &&
            snap.facts.some((f) => f.type === "run_opened")) ||
          !delta.every((rec) => isSafeSameEpochExternalRecord(rec.entry, snap))
        ) {
          throw err;
        }
        // Merge external control-plane state (from BOTH `delta` AND compacted `snap`) BEFORE deciding!
        this._onExternalRecords?.(delta, snap, baseVersion);
        this.syncExternalSnapshot(snap, delta);

        await checkCommandAdmission(this.journal, this.runId, entries);

        // If this batch was attempting to seal `run_terminal` and external same-epoch state (in
        // `delta` OR surviving in `snap` after `compactRun`!) invalidated the draft, NEVER commit!
        const terminalEntry = entries.find(
          (
            entry,
          ): entry is {
            readonly kind: "fact";
            readonly event: Extract<FactEvent, { type: "run_terminal" }>;
          } => entry.kind === "fact" && entry.event.type === "run_terminal",
        );
        const deltaInvalidatesTerminal = delta.some(
          (rec) =>
            rec.entry.kind === "fact" &&
            (rec.entry.event.type === "cancel_accepted" ||
              rec.entry.event.type === "input_accepted"),
        );
        if (
          terminalEntry &&
          (deltaInvalidatesTerminal ||
            this._shouldInvalidateTerminal?.(snap, terminalEntry.event.terminal) === true)
        ) {
          throw new ExternalStateInvalidatedTerminalError(this.runId);
        }

        continue;
      }
      this.publishBatch(version, stampedEntries, onCanonical, onFactCommitted);
      return;
    }
  }
}

function collectOrderedExternalFactsInWindow(
  prevVersion: number,
  snap: JournalRunSnapshot,
  clampedDelta: readonly JournalRecord[],
): readonly FactEvent[] {
  const byKey = new Map<string, FactEvent>();
  for (const fact of snap.facts) {
    if (fact.version > prevVersion && fact.version <= snap.version) {
      byKey.set(`${fact.version}:${fact.seq}:${fact.type}`, fact);
    }
  }
  for (const rec of clampedDelta) {
    if (rec.version > prevVersion && rec.version <= snap.version && rec.entry.kind === "fact") {
      const f = rec.entry.event;
      byKey.set(`${f.version}:${f.seq}:${f.type}`, f);
    }
  }
  return [...byKey.values()].sort((a, b) => a.version - b.version || a.seq - b.seq);
}

function isSafeSameEpochExternalRecord(entry: JournalRecord["entry"], snap: JournalRunSnapshot): boolean {
  if (
    entry.kind === "compacted_outcome" ||
    (entry.kind === "budget_intent" && ((entry.status === "pending" && entry.undelivered === true) ||
      paymentReceipt(snap.budgetIntents?.[entry.attemptId], entry) === "confirmed")) ||
    entry.kind === "buffered_notification" ||
    (entry.kind === "notification_consumed" && entry.slot?.kind === "approval" &&
      entry.slot.requestId === entry.requestId && entry.commandId !== undefined) ||
    entry.kind === "command_receipt" ||
    entry.kind === "writer_state_update"
  ) {
    return true;
  }
  if (entry.kind === "fact") {
    return (
      (entry.event.type === "budget_updated" && !entry.event.attemptId && !entry.event.usageDelta && !entry.event.retry) ||
      entry.event.type === "budget_revocation_failed" ||
      entry.event.type === "budget_revocation_pending" ||
      entry.event.type === "subrun_detached_from_parent" ||
      entry.event.type === "subrun_promoted_to_background" ||
      entry.event.type === "cancel_accepted" ||
      entry.event.type === "permission_revoked" ||
      entry.event.type === "input_accepted" ||
      entry.event.type === "writer_termination_verified" ||
      entry.event.type === "late_effect_reconciled"
    );
  }
  return false;
}
