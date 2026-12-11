import { UnconfirmedJournalAppend, appendCommandBatch, definitiveAppendError, inspectOutcome, JournalOperationFailure, readJournalCommandReceipt, type JournalAppendAttempt } from "./journal-state-reducer.js";
import {
  CommandAlreadyAdmittedExternallyError,
  IdempotencyConflictError,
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

export interface PendingOutcomeCommit {
  readonly entries: readonly JournalRecord["entry"][];
  readonly onCanonical?: (item: CanonicalItem) => void;
  readonly onCommitted?: () => void;
}

type QueuedOutcome = PendingOutcomeCommit & { attempted?: JournalAppendAttempt };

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
  private _closed = false;
  private _commitTail: Promise<void> = Promise.resolve();
  private readonly _pendingOutcomes: QueuedOutcome[] = [];
  private _eventHub?: DualSpeedEventHub;
  private _onExternalRecords?: (
    records: readonly JournalRecord[],
    snap: JournalRunSnapshot,
  ) => void;
  private _shouldInvalidateTerminal?: (snap: JournalRunSnapshot, draft: RunTerminal) => boolean;

  constructor(
    readonly runId: string,
    private readonly journal: JournalPort,
    initialWriterEpoch: number,
    initialVersion: number,
    eventHub: DualSpeedEventHub,
    private readonly withControlLock: <T>(fn: () => Promise<T>) => Promise<T>,
  ) {
    this._writerEpoch = initialWriterEpoch;
    this._version = initialVersion;
    this._eventHub = eventHub;
  }

  setOnExternalRecords(
    handler: (records: readonly JournalRecord[], snap: JournalRunSnapshot) => void,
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
      if (fact.seq > this._nextSeq) {
        this._nextSeq = fact.seq;
      }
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
    const clampedDelta = rawDelta.filter(
      (rec) => rec.version > prevVersion && rec.version <= snap.version,
    );
    this._version = snap.version;
    let maxExternalSeq = 0;
    for (const item of snap.items) {
      if (item.seq > maxExternalSeq) maxExternalSeq = item.seq;
    }
    for (const fact of snap.facts) {
      if (fact.version <= snap.version && fact.seq > maxExternalSeq) {
        maxExternalSeq = fact.seq;
      }
    }
    for (const fact of collectOrderedExternalFactsInWindow(prevVersion, snap, clampedDelta)) {
      if (fact.seq > maxExternalSeq) maxExternalSeq = fact.seq;
      this._eventHub?.publishFact(fact);
    }
    if (maxExternalSeq > this._nextSeq) {
      this._nextSeq = maxExternalSeq;
    }
  }

  nextSeq(): number {
    this._nextSeq += 1;
    return this._nextSeq;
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
      readonly validateAfterExternalSync?: () => void;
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
          commitOpts?.validateAfterExternalSync,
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
    opts?: {
      readonly onCanonical?: (item: CanonicalItem) => void;
      readonly onCommitted?: () => void;
    },
  ): Promise<number> {
    if (entries.length > 0) {
      this._pendingOutcomes.push({
        entries,
        ...(opts?.onCanonical ? { onCanonical: opts.onCanonical } : {}),
        ...(opts?.onCommitted ? { onCommitted: opts.onCommitted } : {}),
      });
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

  /**
   * Append a single fact under the per-run control lock without ever propagating unhandled
   * rejections during post-terminal budget reconciliation.
   */
  async appendFactLocked(buildFact: (seq: number) => FactEvent): Promise<void> {
    try {
      await this.withControlLock(async () => {
        const fact = buildFact(this.nextSeq());
        await this.commitEntries([{ kind: "fact", event: fact }]);
      });
    } catch {
      // Journal write failure on post-terminal reconciliation cannot throw unhandled rejection.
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
        const status = await inspectOutcome(this.journal, this.runId, attempted);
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
      if (entry.kind === "canonical") onCanonical?.(entry.item);
      else if (entry.kind === "fact") {
        this._eventHub?.publishFact(entry.event);
        onFactCommitted?.(entry.event);
      }
    }
  }

  private async appendStampedBatch(
    entries: readonly JournalRecord["entry"][],
    onCanonical?: (item: CanonicalItem) => void,
    onFactCommitted?: (fact: FactEvent) => void,
    validateAfterExternalSync?: () => void,
    outcome?: QueuedOutcome,
  ): Promise<void> {
    let retry = outcome?.attempted;
    if (retry && await this.checkAttempt(retry) === "committed") {
      this.publishBatch(retry.version + retry.entries.length, retry.entries, onCanonical, onFactCommitted);
      return;
    }
    if (retry && retry.epoch !== this._writerEpoch) throw new StaleWriterEpochError(this.runId, retry.epoch, this._writerEpoch);
    let workingEntries: readonly JournalRecord["entry"][] = retry?.entries ?? entries;
    const maxSyncRetries = 6;
    for (let attempt = 0; attempt <= maxSyncRetries; attempt++) {
      const baseVersion = retry?.version ?? this._version;
      const stampedEntries: JournalRecord["entry"][] = workingEntries.map((entry, idx) => {
        if (entry.kind !== "fact") return entry;
        const entryVersion = baseVersion + idx + 1;
        if (entry.event.type === "run_terminal") {
          return {
            kind: "fact",
            event: {
              ...entry.event,
              version: entryVersion,
              terminal: {
                ...entry.event.terminal,
                version: entryVersion,
              },
            },
          };
        }
        return {
          kind: "fact",
          event: {
            ...entry.event,
            version: entryVersion,
          },
        };
      });
      if (outcome && stampedEntries.some(e => e.kind !== "fact" && e.kind !== "canonical") &&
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
        const result = confirmOriginal ? await this.journal.append(this.runId, baseVersion, actual.epoch, stampedEntries)
          : await appendCommandBatch(this.journal, this.runId, baseVersion, actual.epoch, stampedEntries);
        version = result.version;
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
        const [snap, rawDelta] = await Promise.all([
          this.journal.snapshot(this.runId),
          this.journal.read(this.runId, baseVersion),
        ]);
        const delta = snap
          ? rawDelta.filter((rec) => rec.version > baseVersion && rec.version <= snap.version)
          : [];
        if (
          !snap ||
          snap.closed ||
          snap.writerEpoch !== this._writerEpoch ||
          snap.version <= baseVersion ||
          (workingEntries.some((e) => e.kind === "fact" && e.event.type === "run_opened") &&
            snap.facts.some((f) => f.type === "run_opened")) ||
          !delta.every((rec) => isSafeSameEpochExternalRecord(rec.entry))
        ) {
          throw err;
        }
        this._version = snap.version;
        let maxExternalSeq = 0;
        for (const item of snap.items) {
          if (item.seq > maxExternalSeq) maxExternalSeq = item.seq;
        }
        for (const fact of snap.facts) {
          if (fact.version <= snap.version && fact.seq > maxExternalSeq) {
            maxExternalSeq = fact.seq;
          }
        }
        for (const fact of collectOrderedExternalFactsInWindow(baseVersion, snap, delta)) {
          if (fact.seq > maxExternalSeq) maxExternalSeq = fact.seq;
          this._eventHub?.publishFact(fact);
        }
        if (maxExternalSeq >= this._nextSeq) {
          this._nextSeq = maxExternalSeq;
        }
        // Merge external control-plane state (from BOTH `delta` AND compacted `snap`) BEFORE deciding!
        this._onExternalRecords?.(delta, snap);
        validateAfterExternalSync?.();

        // If this batch is an initial command admission (has `command_receipt`, no `canonical` or
        // `notification_consumed`), re-check authoritative command ownership on disk BEFORE retrying
        // so concurrent same-ID submits NEVER double-admit or mask digest conflicts!
        const isPostConsumptionUpdate = workingEntries.some(
          (entry) => entry.kind === "canonical" || entry.kind === "notification_consumed",
        );
        if (!isPostConsumptionUpdate) {
          const cmdReceiptEntry = workingEntries.find(
            (entry): entry is Extract<JournalRecord["entry"], { kind: "command_receipt" }> =>
              entry.kind === "command_receipt",
          );
          if (cmdReceiptEntry) {
            const persistedCmd = await readJournalCommandReceipt(
              this.journal,
              this.runId,
              cmdReceiptEntry.commandId,
            );
            if (persistedCmd) {
              if (persistedCmd.digest !== cmdReceiptEntry.digest) {
                throw new IdempotencyConflictError(cmdReceiptEntry.commandId);
              }
              throw new CommandAlreadyAdmittedExternallyError(
                cmdReceiptEntry.commandId,
                persistedCmd.receipt,
              );
            }
          }
        }

        // If this batch was attempting to seal `run_terminal` and external same-epoch state (in
        // `delta` OR surviving in `snap` after `compactRun`!) invalidated the draft, NEVER commit!
        const terminalEntry = workingEntries.find(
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

        // If ANY entry in this batch has `seq <= maxExternalSeq`, rebase ALL seq-bearing entries
        // in strict batch order AND keep paired `tool_settled.settlement.seq`, `run_terminal.terminalSeq`,
        // AND `command_receipt.receipt.acceptedSeq` 100% identical to their authoritative facts/items!
        const needsSeqRebase = workingEntries.some(
          (entry) =>
            (entry.kind === "canonical" && entry.item.seq <= maxExternalSeq) ||
            (entry.kind === "fact" && entry.event.seq <= maxExternalSeq),
        );
        if (needsSeqRebase) {
          const rebasedSettlementByCallKey = new Map<string, ToolSettlementItem>();
          const rebasedAcceptedSeqByCmdId = new Map<string, number>();
          const pass1 = workingEntries.map((entry) => {
            if (entry.kind === "canonical") {
              const newSeq = this.nextSeq();
              const nextItem: CanonicalItem = {
                ...entry.item,
                seq: newSeq,
              };
              if (nextItem.kind === "tool_settlement") {
                rebasedSettlementByCallKey.set(nextItem.callKey, nextItem);
              }
              return {
                kind: "canonical" as const,
                item: nextItem,
              };
            }
            if (entry.kind === "fact") {
              const newSeq = this.nextSeq();
              if (entry.event.type === "input_accepted" || entry.event.type === "cancel_accepted") {
                rebasedAcceptedSeqByCmdId.set(entry.event.commandId, newSeq);
              }
              if (entry.event.type === "tool_settled") {
                const updatedSettlement =
                  rebasedSettlementByCallKey.get(entry.event.settlement.callKey) ??
                  entry.event.settlement;
                return {
                  kind: "fact" as const,
                  event: {
                    ...entry.event,
                    seq: newSeq,
                    settlement: updatedSettlement,
                  },
                };
              }
              if (entry.event.type === "run_terminal") {
                return {
                  kind: "fact" as const,
                  event: {
                    ...entry.event,
                    seq: newSeq,
                    terminal: {
                      ...entry.event.terminal,
                      terminalSeq: newSeq,
                    },
                  },
                };
              }
              return {
                kind: "fact" as const,
                event: {
                  ...entry.event,
                  seq: newSeq,
                },
              };
            }
            return entry;
          });
          workingEntries =
            rebasedAcceptedSeqByCmdId.size === 0
              ? pass1
              : pass1.map((entry) => {
                  if (entry.kind === "command_receipt") {
                    const newAcceptedSeq = rebasedAcceptedSeqByCmdId.get(entry.commandId);
                    if (newAcceptedSeq !== undefined && entry.receipt.acceptedSeq !== undefined) {
                      return {
                        ...entry,
                        receipt: {
                          ...entry.receipt,
                          acceptedSeq: newAcceptedSeq,
                        },
                      };
                    }
                  }
                  return entry;
                });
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

function isSafeSameEpochExternalRecord(entry: JournalRecord["entry"]): boolean {
  if (
    entry.kind === "compacted_outcome" ||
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
