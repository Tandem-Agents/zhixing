import { admitExecutionStart } from "./start-admission.js";
import crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  IdempotencyConflictError,
  StaleWriterEpochError,
  VersionConflictError,
  encodeNotificationSlotKey,
  resolveBufferedNotificationSlotKey,
  type CommandReceipt,
  type DispatchFenceExecutionContext,
  type DispatchFenceVerifier,
  type DurableActiveWriterEntry,
  type DurableParkedRunState,
  type JournalAddress,
  journalAddressId,
  journalAddressKey,
  type JournalPort,
  type ExecutionStartRequest,
  type JournalRecord,
  type JournalTransactionOperation,
  type JournalRunSnapshot,
  type PersistedRunSpecHeader,
} from "./contracts.js";
import {
  atomicRenameWithRetry,
  normalizeFilesystemPathKey,
  withCrossProcessFileLock,
} from "./file-lock.js";
import {
  applyJournalEntriesToState,
  applyRunOpening,
  assertJournalPreconditions,
  buildSnapshotFromReducedState,
  isRunReady,
  itemsAfterOpening,
  projectOpening,
  compactRecords,
  createInitialReducedRunState,
  deepCloneAndFreeze,
  formatExposedBufferedNotifications,
  dictionary,
  hasVerifiedWriterStop,
  isInternalCoordinationStreamId,
  validateNotificationSlotsBeforeApply,
  type ReducedRunJournalState,
} from "./journal-state-reducer.js";

export interface FileTransactionalJournalOptions {
  /** Directory storing transactional run states, multi-run redo commits, and per-domain active-writer indexes. */
  readonly rootDir: string;
  /** Optional explicit authority identifier (defaults to normalized `file:<rootDir>`). */
  readonly authorityId?: string;
  /** Maximum wait (ms) to acquire cross-process lockfile (default 10_000). */
  readonly lockAcquireTimeoutMs?: number;
  /** Threshold (ms) before an unreadable/corrupt lockfile without a live PID is reclaimed (default 30_000). */
  readonly staleLockAgeMs?: number;
  /** Optional test fault hook fired immediately AFTER writing multi-run `tx/<txId>.commit.json` and BEFORE applying run files. */
  readonly onAfterMultiRunCommitMarker?: (txId: string) => void | Promise<void>;
}

interface PersistedRunDoc extends ReducedRunJournalState {
  readonly schemaVersion: 1;
}

interface DomainWriterIndexDoc {
  readonly schemaVersion: 1;
  readonly conflictDomain: string;
  readonly writers: Record<string, DurableActiveWriterEntry>;
  lastAppliedTxSeq?: number;
}

interface RunnableIndexEntry {
  readonly ready?: true;
  readonly runId: string;
  readonly status: "active_unparked" | "parked";
  readonly wakeAtMs?: number;
  readonly pendingRequestIds: readonly string[];
  readonly hasMatchedNotification: boolean;
  readonly hasUnconsumedInput: boolean;
  readonly cancelAccepted: boolean;
}

interface RunnableIndexDoc {
  readonly schemaVersion: 1;
  readonly runs: Record<string, RunnableIndexEntry>;
  lastAppliedTxSeq?: number;
}

interface TxLedgerDoc {
  readonly schemaVersion: 1;
  readonly lastTxSeq: number;
  readonly retiredTxIds: readonly string[];
}

interface WriteAheadCommitMarkerDoc {
  readonly schemaVersion: 1;
  readonly txId: string;
  readonly txSeq: number;
  readonly runUpdates: readonly {
    readonly runFileName: string;
    readonly doc: PersistedRunDoc;
  }[];
  readonly domainUpdates: readonly {
    readonly domainFileName: string;
    readonly doc: DomainWriterIndexDoc;
  }[];
  readonly runnableIndex?: RunnableIndexDoc;
}

const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
const DEFAULT_STALE_LOCK_MS = 30_000;
const ATOMIC_WRITE_RENAME_RETRY_DELAYS_MS = [5, 10, 20, 40, 80, 120, 180, 250, 350] as const;

const lastIssuedTxSeqByRoot = new Map<string, number>();
let localTxCounter = 0;

/**
 * Embedded crash-safe file-backed transactional `JournalPort` (§4.2 1.2, 3.3, 4.1):
 *   - Narrow transactional log & atomic multi-stream conditional commit (`commitMultiRun`) — zero domain budget logic;
 *   - Unified write-ahead redo commit marker (`tx/<txId>.commit.json`) for single-run and multi-run commits;
 *   - Shared ownership-verified cross-process lock (`file-lock.ts`) and pure state reducer (`journal-state-reducer.ts`);
 *   - Metadata-cached `peekRunVersionHint` avoiding idle `readdir`/`JSON.parse` churn.
 */
export class FileTransactionalJournal implements JournalPort {
  readonly isDurable = true as const;
  readonly authorityId: string;
  readonly rootDir: string;

  private readonly canonicalRootKey: string;
  private readonly runsDir: string;
  private readonly domainsDir: string;
  private readonly txDir: string;
  private readonly lockFilePath: string;
  private readonly runnableIndexPath: string;
  private readonly txLedgerPath: string;
  private readonly lockAcquireTimeoutMs: number;
  private readonly staleLockAgeMs: number;
  private readonly onAfterMultiRunCommitMarker?: (txId: string) => void | Promise<void>;
  private readonly versionHintCache = new Map<
    string,
    {
      readonly runInode: number;
      readonly runMtimeMs: number;
      readonly runSize: number;
      readonly txMtimeMs: number;
      readonly version: number;
    }
  >();

  constructor(options: FileTransactionalJournalOptions) {
    this.rootDir = path.resolve(options.rootDir);
    this.canonicalRootKey = normalizeFilesystemPathKey(this.rootDir);
    this.authorityId = options.authorityId ?? `file:${this.canonicalRootKey}`;
    this.runsDir = path.join(this.rootDir, "runs");
    this.domainsDir = path.join(this.rootDir, "domains");
    this.txDir = path.join(this.rootDir, "tx");
    this.lockFilePath = path.join(this.rootDir, "journal.lock");
    this.runnableIndexPath = path.join(this.rootDir, "runnable-index.json");
    this.txLedgerPath = path.join(this.rootDir, "tx-ledger.json");
    this.lockAcquireTimeoutMs = Math.max(
      100,
      options.lockAcquireTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS,
    );
    this.staleLockAgeMs = Math.max(1_000, options.staleLockAgeMs ?? DEFAULT_STALE_LOCK_MS);
    this.onAfterMultiRunCommitMarker = options.onAfterMultiRunCommitMarker;
  }

  async admitStart(request: ExecutionStartRequest, begin: () => void): Promise<void> {
    await this.withExclusiveTx(async () => {
      const admission = admitExecutionStart(request, begin);
      let hop = admission.next();
      while (!hop.done) hop = admission.next(await this.readRunDoc(hop.value));
    });
  }

  createFenceVerifier(): DispatchFenceVerifier {
    return {
      verify: async <T = void>({
        runId,
        callKey,
        writerEpoch,
        dispatchPermit,
        consumePermit,
        executeUnderFence,
      }: {
        readonly runId: string;
        readonly callKey?: string;
        readonly writerEpoch: number;
        readonly dispatchPermit?: string;
        readonly consumePermit?: boolean;
        readonly executeUnderFence?: (ctx: DispatchFenceExecutionContext) => Promise<T>;
      }): Promise<T> => {
        return this.withExclusiveTx(async (txCtx) => {
          const doc = await this.readRunDoc(runId);
          if (!doc) {
            throw new StaleWriterEpochError(
              runId,
              writerEpoch,
              -1,
              `Authoritative run "${runId}" does not exist in durable journal; dispatch fence refused.`,
            );
          }
          if (writerEpoch !== doc.writerEpoch) {
            throw new StaleWriterEpochError(runId, writerEpoch, doc.writerEpoch);
          }
          const requiresFullCallIdentity =
            consumePermit === true || executeUnderFence !== undefined;
          if (requiresFullCallIdentity) {
            if (typeof callKey !== "string" || callKey.trim().length === 0) {
              throw new StaleWriterEpochError(
                runId,
                writerEpoch,
                doc.writerEpoch,
                "Authoritative callKey is required when consuming a dispatch permit or executing under dispatch fence.",
              );
            }
            if (typeof dispatchPermit !== "string" || dispatchPermit.trim().length === 0) {
              throw new StaleWriterEpochError(
                runId,
                writerEpoch,
                doc.writerEpoch,
                `Authoritative dispatchPermit is required for callKey "${callKey}" when consuming a permit or executing under dispatch fence.`,
              );
            }
          }
          if (dispatchPermit !== undefined && doc.consumedPermits[dispatchPermit]) {
            throw new StaleWriterEpochError(
              runId,
              writerEpoch,
              doc.writerEpoch,
              `Dispatch permit "${dispatchPermit}" was already consumed.`,
            );
          }
          if (callKey !== undefined) {
            const intent = doc.intentStates[callKey];
            if (!intent) {
              throw new StaleWriterEpochError(
                runId,
                writerEpoch,
                doc.writerEpoch,
                `No authoritative dispatch_intent recorded for "${callKey}" in run "${runId}".`,
              );
            }
            if (intent.writerEpoch !== writerEpoch) {
              throw new StaleWriterEpochError(runId, writerEpoch, intent.writerEpoch);
            }
            if (intent.dispatchPermit !== undefined) {
              if (!dispatchPermit || intent.dispatchPermit !== dispatchPermit) {
                throw new StaleWriterEpochError(
                  runId,
                  writerEpoch,
                  doc.writerEpoch,
                  `Dispatch permit "${dispatchPermit ?? "<missing>"}" does not match authoritative intent permit for "${callKey}".`,
                );
              }
            } else if (dispatchPermit !== undefined || requiresFullCallIdentity) {
              throw new StaleWriterEpochError(
                runId,
                writerEpoch,
                doc.writerEpoch,
                `Dispatch permit "${dispatchPermit ?? "<missing>"}" has no matching authoritative permit on intent "${callKey}".`,
              );
            }
          }
          if (dispatchPermit !== undefined && consumePermit) {
            doc.consumedPermits[dispatchPermit] = true;
            await this.commitMarkerLocked({
              runUpdates: [{ runFileName: this.runFileName(runId), doc }],
              domainUpdates: [],
            });
          }
          if (executeUnderFence) {
            return await executeUnderFence({ setLockAuxPid: txCtx.setLockAuxPid });
          }
          return undefined as T;
        });
      },
    };
  }

  async claimDispatchPermit(input: {
    readonly runId: string;
    readonly callKey?: string;
    readonly writerEpoch: number;
    readonly dispatchPermit: string;
  }): Promise<void> {
    await this.createFenceVerifier().verify({
      runId: input.runId,
      ...(input.callKey ? { callKey: input.callKey } : {}),
      writerEpoch: input.writerEpoch,
      dispatchPermit: input.dispatchPermit,
      consumePermit: true,
    });
  }

  async openRun(input: {
    readonly runId: JournalAddress;
    readonly inputId: string;
    readonly payloadDigest: string;
    readonly writerEpoch: number;
    readonly initialEntries?: readonly import("./contracts.js").RunOpeningEntry[];
    readonly persistedSpec?: PersistedRunSpecHeader;
  }): Promise<{ readonly created: boolean; readonly version: number; readonly writerEpoch: number; readonly initialEntriesCommitted?: true }> {
    return this.withExclusiveTx(async () => {
      const existing = await this.readRunDoc(input.runId);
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
          journalAddressId(input.runId),
          `Run "${journalAddressId(input.runId)}" already exists with a different inputId ("${existing.openInputId}").`,
        );
      }

      const doc: PersistedRunDoc = {
        schemaVersion: 1,
        ...createInitialReducedRunState({
          runId: input.runId,
          inputId: input.inputId,
          payloadDigest: input.payloadDigest,
          writerEpoch: input.writerEpoch,
          ...(input.persistedSpec ? { persistedSpec: input.persistedSpec } : {}),
        }),
      };

      if (input.initialEntries) applyRunOpening(doc, input.initialEntries);

      let runnableIndex: RunnableIndexDoc | undefined;
      if (!doc.coordination) {
        runnableIndex = await this.readRunnableIndex();
        this.updateRunnableIndexEntry(runnableIndex, doc);
      }

      await this.commitMarkerLocked({
        runUpdates: [{ runFileName: this.runFileName(input.runId), doc }],
        domainUpdates: [],
        ...(runnableIndex ? { runnableIndex } : {}),
      });

      return {
        created: true,
        ...(input.initialEntries?.length ? { initialEntriesCommitted: true as const } : {}),
        version: doc.version,
        writerEpoch: input.writerEpoch,
      };
    });
  }

  async claimRun(
    runId: string,
    requestedWriterEpoch?: number,
    claimId?: string,
  ): Promise<{ readonly version: number; readonly writerEpoch: number; readonly closed: boolean }> {
    return this.withExclusiveTx(async () => {
      const doc = await this.readRunDoc(runId);
      if (!doc) {
        throw new VersionConflictError(runId, 0, -1);
      }
      if (doc.closed && requestedWriterEpoch === undefined) {
        return {
          version: doc.version,
          writerEpoch: doc.writerEpoch,
          closed: true,
        };
      }
      const nextEpoch = requestedWriterEpoch ?? doc.writerEpoch + 1;
      if (nextEpoch <= doc.writerEpoch) {
        throw new StaleWriterEpochError(runId, nextEpoch, doc.writerEpoch);
      }
      if (claimId !== undefined) {
        applyJournalEntriesToState(doc, nextEpoch, [{ kind: "writer_claim", claimId, previousWriterEpoch: doc.writerEpoch }]);
      }
      doc.writerEpoch = nextEpoch;
      await this.commitMarkerLocked({
        runUpdates: [{ runFileName: this.runFileName(runId), doc }],
        domainUpdates: [],
      });
      return {
        version: doc.version,
        writerEpoch: doc.writerEpoch,
        closed: doc.closed,
      };
    });
  }

  async getCurrentWriterEpoch(runId: string): Promise<number | undefined> {
    return this.withExclusiveTx(async () => {
      const doc = await this.readRunDoc(runId);
      return doc?.writerEpoch;
    });
  }

  async getCommandReceipt(
    runId: string,
    commandId: string,
  ): Promise<{ readonly digest: string; readonly receipt: CommandReceipt } | undefined> {
    return this.withExclusiveTx(async () => {
      const doc = await this.readRunDoc(runId);
      const entry = doc?.commandReceipts?.[commandId];
      return entry ? deepCloneAndFreeze(entry) : undefined;
    });
  }

  async append(
    runId: JournalAddress,
    expectedVersion: number,
    writerEpoch: number,
    entries: readonly JournalRecord["entry"][],
  ): Promise<{ readonly version: number }> {
    return this.withExclusiveTx(async () => {
      const doc = await this.readRunDoc(runId);
      if (!doc) {
        throw new VersionConflictError(journalAddressId(runId), expectedVersion, -1);
      }
      if (writerEpoch < doc.writerEpoch) {
        throw new StaleWriterEpochError(journalAddressId(runId), writerEpoch, doc.writerEpoch);
      }
      assertJournalPreconditions(doc, entries, writerEpoch);
      if (doc.version !== expectedVersion) {
        throw new VersionConflictError(journalAddressId(runId), expectedVersion, doc.version);
      }
      validateNotificationSlotsBeforeApply(doc, entries);

      const prevWriters = { ...doc.activeWriters };
      doc.writerEpoch = writerEpoch;
      applyJournalEntriesToState(doc, writerEpoch, entries);

      const touchedDomains = collectTouchedDomains(prevWriters, doc.activeWriters);
      let runnableIndex: RunnableIndexDoc | undefined;
      if (!doc.coordination) {
        runnableIndex = await this.readRunnableIndex();
        this.updateRunnableIndexEntry(runnableIndex, doc);
      }

      const domainUpdates: { readonly domainFileName: string; readonly doc: DomainWriterIndexDoc }[] =
        [];
      for (const domain of touchedDomains) {
        const domainDoc = await this.readDomainIndex(domain);
        applyRunWritersToDomainDoc(domainDoc, journalAddressId(runId), prevWriters, doc.activeWriters);
        domainUpdates.push({
          domainFileName: `${hashKey(domain)}.json`,
          doc: domainDoc,
        });
      }

      await this.commitMarkerLocked({
        runUpdates: [{ runFileName: this.runFileName(runId), doc }],
        domainUpdates,
        ...(runnableIndex ? { runnableIndex } : {}),
      });

      return { version: doc.version };
    });
  }

  async commitMultiRun(ops: readonly JournalTransactionOperation[]): Promise<void> {
    if (ops.length === 0) return;
    return this.withExclusiveTx(async () => {
      const seenRunIds = new Set<string>();
      const loadedDocs = new Map<string, PersistedRunDoc>();
      const prevWritersByRun = new Map<string, Record<string, DurableActiveWriterEntry>>();

      for (const op of ops) {
        if (seenRunIds.has(journalAddressKey(op.runId))) {
          throw new Error(`commitMultiRun cannot contain duplicate runId "${op.runId}".`);
        }
        seenRunIds.add(journalAddressKey(op.runId));
        if (op.create && op.expectedVersion !== -1)
          throw new Error("A transactional open requires an absent address.");
        let doc = await this.readRunDoc(op.runId);
        if (!doc) {
          if (op.expectedVersion !== -1)
            throw new VersionConflictError(journalAddressId(op.runId), op.expectedVersion, -1);
          if (!op.create) {
            if (!op.entries.length) continue;
            throw new VersionConflictError(journalAddressId(op.runId), op.expectedVersion, -1);
          }
          doc = {
            schemaVersion: 1,
            ...createInitialReducedRunState({
              runId: op.runId,
              writerEpoch: op.writerEpoch,
              ...op.create,
            }),
          };
        } else if (op.expectedVersion === -1) {
          throw new VersionConflictError(journalAddressId(op.runId), -1, doc.version);
        }
        if (op.writerEpoch < doc.writerEpoch) {
          throw new StaleWriterEpochError(
            journalAddressId(op.runId),
            op.writerEpoch,
            doc.writerEpoch,
          );
        }
        if (!op.create && doc.version !== op.expectedVersion) {
          throw new VersionConflictError(
            journalAddressId(op.runId),
            op.expectedVersion,
            doc.version,
          );
        }
        assertJournalPreconditions(doc, op.entries, op.writerEpoch);
        validateNotificationSlotsBeforeApply(doc, op.entries);
        loadedDocs.set(journalAddressKey(op.runId), doc);
        prevWritersByRun.set(journalAddressKey(op.runId), { ...doc.activeWriters });
      }

      let runnableIndex: RunnableIndexDoc | undefined;
      const touchedDomains = new Set<string>();
      const runUpdates: { readonly runFileName: string; readonly doc: PersistedRunDoc }[] = [];

      for (const op of ops) {
        if (!op.create && op.entries.length === 0) continue;
        const doc = loadedDocs.get(journalAddressKey(op.runId))!;
        const prevWriters = prevWritersByRun.get(journalAddressKey(op.runId))!;
        doc.writerEpoch = op.writerEpoch;
        applyJournalEntriesToState(doc, op.writerEpoch, op.entries);
        for (const d of collectTouchedDomains(prevWriters, doc.activeWriters)) {
          touchedDomains.add(d);
        }
        if (!doc.coordination) {
          runnableIndex ??= await this.readRunnableIndex();
          this.updateRunnableIndexEntry(runnableIndex, doc);
        }
        runUpdates.push({
          runFileName: this.runFileName(op.runId),
          doc,
        });
      }

      if (runUpdates.length === 0) return;

      const domainUpdates: {
        readonly domainFileName: string;
        readonly doc: DomainWriterIndexDoc;
      }[] = [];
      for (const domain of touchedDomains) {
        const domainDoc = await this.readDomainIndex(domain);
        for (const op of ops) {
          if (!op.create && op.entries.length === 0) continue;
          const doc = loadedDocs.get(journalAddressKey(op.runId))!;
          const prevWriters = prevWritersByRun.get(journalAddressKey(op.runId))!;
          applyRunWritersToDomainDoc(
            domainDoc,
            journalAddressId(op.runId),
            prevWriters,
            doc.activeWriters,
          );
        }
        domainUpdates.push({
          domainFileName: `${hashKey(domain)}.json`,
          doc: domainDoc,
        });
      }

      await this.commitMarkerLocked(
        {
          runUpdates,
          domainUpdates,
          ...(runnableIndex ? { runnableIndex } : {}),
        },
        this.onAfterMultiRunCommitMarker,
      );
    });
  }

  async read(runId: JournalAddress, fromVersion = 0): Promise<readonly JournalRecord[]> {
    return this.withExclusiveTx(async () => {
      const doc = await this.readRunDoc(runId);
      if (!doc) return deepCloneAndFreeze([]);
      return deepCloneAndFreeze(doc.records.filter((r) => r.version > fromVersion));
    });
  }

  async snapshot(runId: JournalAddress): Promise<JournalRunSnapshot | undefined> {
    return this.withExclusiveTx(async () => {
      const doc = await this.readRunDoc(runId);
      if (!doc) return undefined;
      return buildSnapshotFromReducedState(doc);
    });
  }

  async scanRunnable(
    nowMs = Date.now(),
    cursor = 0,
  ): Promise<{ readonly runIds: readonly string[]; readonly nextCursor?: number }> {
    return this.withExclusiveTx(async () => {
      const index = await this.readRunnableIndex();
      const runnable: string[] = [];
      for (const entry of Object.values(index.runs)) {
        const isRunnable =
          entry.status === "active_unparked" ||
          entry.cancelAccepted ||
          entry.hasMatchedNotification ||
          entry.hasUnconsumedInput ||
          (entry.wakeAtMs !== undefined && nowMs >= entry.wakeAtMs);
        if (!isRunnable) continue;
        if (!entry.ready) {
          const legacy = await this.readRunDoc(entry.runId);
          if (!legacy || !isRunReady(legacy)) continue;
        }
        runnable.push(entry.runId);
      }
      runnable.sort((a, b) => a.localeCompare(b, "en-US"));
      const start = Math.max(0, Math.floor(cursor));
      return {
        runIds: runnable.slice(start),
      };
    });
  }

  async listUnverifiedWritersInDomain(
    conflictDomain: string,
  ): Promise<readonly DurableActiveWriterEntry[]> {
    return this.withExclusiveTx(async () => {
      const result = new Map<string, DurableActiveWriterEntry>();
      if (conflictDomain === "*") {
        const names = await readRequiredDirStrict(this.domainsDir);
        for (const name of names) {
          if (!name.endsWith(".json") || name.includes(".tmp-")) continue;
          const doc = await readListedJsonStrict<DomainWriterIndexDoc>(
            path.join(this.domainsDir, name),
          );
          if (!doc?.writers) continue;
          for (const [k, v] of Object.entries(doc.writers)) {
            result.set(k, v);
          }
        }
      } else {
        const exactDoc = await this.readDomainIndex(conflictDomain);
        for (const [k, v] of Object.entries(exactDoc.writers)) {
          result.set(k, v);
        }
        const wildcardDoc = await this.readDomainIndex("*");
        for (const [k, v] of Object.entries(wildcardDoc.writers)) {
          result.set(k, v);
        }
      }
      return deepCloneAndFreeze([...result.values()]);
    });
  }

  async compactRun(
    runId: string,
    upToVersion?: number,
  ): Promise<{ readonly compactedThroughVersion: number }> {
    return this.withExclusiveTx(async () => {
      const doc = await this.readRunDoc(runId);
      if (!doc) {
        throw new VersionConflictError(runId, 0, -1);
      }
      const targetVersion =
        upToVersion === undefined
          ? doc.version
          : Math.min(doc.version, Math.max(doc.compactedThroughVersion, Math.floor(upToVersion)));

      if (targetVersion <= doc.compactedThroughVersion) {
        return { compactedThroughVersion: doc.compactedThroughVersion };
      }

      const opening = projectOpening(doc, doc.records);
      if (opening.normalizedFacts) doc.facts = opening.normalizedFacts;

      const settledCallKeys = new Set<string>();
      for (const item of itemsAfterOpening(doc.items, opening.index)) {
        if (item.kind === "tool_settlement") {
          settledCallKeys.add(item.callKey);
        }
      }

      const mustKeepCallKey = (callKey: string): boolean => {
        if (doc.activeWriters[callKey] !== undefined) return true;
        const st = doc.intentStates[callKey];
        if (!st) return false;
        if (!settledCallKeys.has(callKey)) return true;
        if (st.effectOutcome === "uncertain") return true;
        if (st.writerLiveness !== "terminated_verified" && st.finalCommitEpochFenced !== true) {
          return true;
        }
        return false;
      };

      const latestBudgetIntentVersion = new Map<string, number>();
      let latestInFlightTurnVersion = -1;
      let latestPendingTerminalVersion = -1;
      let latestCoordVersion = -1;
      for (const r of doc.records) {
        if (r.entry.kind === "budget_intent") {
          latestBudgetIntentVersion.set(r.entry.attemptId, r.version);
        } else if (r.entry.kind === "in_flight_turn") {
          latestInFlightTurnVersion = r.version;
        } else if (r.entry.kind === "pending_terminal_after_turn") {
          latestPendingTerminalVersion = r.version;
        } else if (r.entry.kind === "coordination_state") {
          latestCoordVersion = r.version;
        }
      }

      doc.records = compactRecords(doc, opening.index, targetVersion, (r) => {
        if (r.version > targetVersion) return true;
        if (r.entry.kind === "coordination_state" && r.version === latestCoordVersion) {
          return true;
        }
        if (r.entry.kind === "dispatch_intent" && mustKeepCallKey(r.entry.callKey)) {
          return true;
        }
        if (r.entry.kind === "writer_state_update" && mustKeepCallKey(r.entry.callKey)) {
          return true;
        }
        if (
          r.entry.kind === "in_flight_turn" &&
          doc.inFlightTurn !== null &&
          doc.inFlightTurn !== undefined &&
          r.version === latestInFlightTurnVersion
        ) {
          return true;
        }
        if (
          r.entry.kind === "pending_terminal_after_turn" &&
          doc.pendingTerminalAfterTurn !== null &&
          doc.pendingTerminalAfterTurn !== undefined &&
          r.version === latestPendingTerminalVersion
        ) {
          return true;
        }
        if (r.entry.kind === "parked_state" && doc.parkedState !== null) {
          return true;
        }
        if (r.entry.kind === "writer_claim") return !doc.closed && r.writerEpoch === doc.writerEpoch;
        if (r.entry.kind === "command_receipt") {
          return true;
        }
        if (
          r.entry.kind === "budget_intent" &&
          latestBudgetIntentVersion.get(r.entry.attemptId) === r.version &&
          r.entry.status !== "released"
        ) {
          return true;
        }
        return false;
      });

      doc.records = doc.records.map((r) => {
        if (r.entry.kind === "buffered_notification") {
          const slotKey = resolveBufferedNotificationSlotKey(
            r.entry.requestId,
            r.entry.payload,
            r.entry.commandId,
            r.entry.slot,
          );
          const authBuf = doc.bufferedNotifications[slotKey];
          if (authBuf && authBuf.version === r.version) {
            return {
              ...r,
              entry: {
                ...r.entry,
                payload: authBuf.payload,
              },
            };
          }
        }
        return r;
      });
      doc.compactedThroughVersion = targetVersion;

      await this.commitMarkerLocked({
        runUpdates: [{ runFileName: this.runFileName(runId), doc }],
        domainUpdates: [],
        ...(doc.lastAppliedTxSeq !== undefined && doc.lastAppliedTxSeq > 0
          ? { minPrevTxSeq: doc.lastAppliedTxSeq }
          : {}),
      });
      return { compactedThroughVersion: targetVersion };
    });
  }

  async isWriterVerifiedTerminated(
    runId: string,
    callKey: string,
    jobId?: string,
  ): Promise<boolean> {
    return this.withExclusiveTx(async () => {
      const doc = await this.readRunDoc(runId);
      if (!doc) return false;
      return hasVerifiedWriterStop(doc,callKey,jobId);
    });
  }

  /**
   * Stat-cached lightweight version hint: avoids `readdir` and `JSON.parse` whenever
   * `runs/<hash>.json` `(mtimeMs, size)` and `tx/` `mtimeMs` are unchanged since last poll.
   */
  async peekRunVersionHint(runId: string): Promise<number | undefined> {
    try {
      const runPath = this.runFilePath(runId);
      const [txStat, runStat] = await Promise.all([
        fs.stat(this.txDir).catch(() => undefined),
        fs.stat(runPath).catch(() => undefined),
      ]);
      const txMtimeMs = txStat?.mtimeMs ?? -1;
      if (!runStat) {
        if (!txStat) return undefined;
        const txNames = await fs.readdir(this.txDir);
        return txNames.some((f) => f.endsWith(".commit.json"))
          ? Number.MAX_SAFE_INTEGER
          : undefined;
      }
      const cached = this.versionHintCache.get(runId);
      if (
        cached &&
        cached.runInode === runStat.ino &&
        cached.runMtimeMs === runStat.mtimeMs &&
        cached.runSize === runStat.size &&
        cached.txMtimeMs === txMtimeMs
      ) {
        return cached.version;
      }
      if (txStat) {
        const txNames = await fs.readdir(this.txDir);
        if (txNames.some((f) => f.endsWith(".commit.json"))) {
          return Number.MAX_SAFE_INTEGER;
        }
      }
      const raw = await fs.readFile(runPath, "utf8");
      const parsed = JSON.parse(raw) as { version?: number };
      if (typeof parsed.version === "number") {
        // Hints are disposable. Keep polling many short runs bounded.
        if (this.versionHintCache.size >= 256 && !this.versionHintCache.has(runId)) {
          this.versionHintCache.delete(this.versionHintCache.keys().next().value!);
        }
        this.versionHintCache.set(runId, {
          runInode: runStat.ino,
          runMtimeMs: runStat.mtimeMs,
          runSize: runStat.size,
          txMtimeMs,
          version: parsed.version,
        });
        return parsed.version;
      }
      return Number.MAX_SAFE_INTEGER;
    } catch {
      return Number.MAX_SAFE_INTEGER;
    }
  }

  /** Test & diagnostics helper: returns the latest durable `parkedState` for a run. */
  async getParkedState(runId: string): Promise<DurableParkedRunState | null | undefined> {
    return this.withExclusiveTx(async () => {
      const doc = await this.readRunDoc(runId);
      if (!doc) return undefined;
      return doc.parkedState ? deepCloneAndFreeze(doc.parkedState) : null;
    });
  }

  /** Test & diagnostics helper: returns all currently buffered unconsumed notifications for a run. */
  async getBufferedNotifications(
    runId: string,
  ): Promise<
    Readonly<
      Record<
        string,
        { readonly commandId?: string; readonly payload: Readonly<Record<string, unknown>> }
      >
    >
  > {
    return this.withExclusiveTx(async () => {
      const doc = await this.readRunDoc(runId);
      if (!doc) return {};
      return formatExposedBufferedNotifications(doc);
    });
  }

  private withExclusiveTx<T>(
    fn: (txCtx: {
      readonly setLockAuxPid: (auxPid: number | undefined) => Promise<void>;
    }) => Promise<T>,
  ): Promise<T> {
    return withCrossProcessFileLock(
      this.lockFilePath,
      async (lockHandle) => {
        await fs.mkdir(this.runsDir, { recursive: true });
        await fs.mkdir(this.domainsDir, { recursive: true });
        await fs.mkdir(this.txDir, { recursive: true });
        await this.rollForwardPendingTxLocked();
        return await fn({ setLockAuxPid: lockHandle.setAuxPid });
      },
      {
        lockAcquireTimeoutMs: this.lockAcquireTimeoutMs,
        staleLockAgeMs: this.staleLockAgeMs,
        label: "FileTransactionalJournal",
      },
    );
  }

  private async readTxLedgerLocked(): Promise<TxLedgerDoc> {
    const existing = await readJsonIfExists<TxLedgerDoc>(this.txLedgerPath);
    if (existing && existing.schemaVersion === 1) {
      return existing;
    }
    return {
      schemaVersion: 1,
      lastTxSeq: 0,
      retiredTxIds: [],
    };
  }

  private async tryUnlinkMarkerWithRetry(markerPath: string): Promise<boolean> {
    const retryDelaysMs = [5, 10, 20, 40] as const;
    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
      try {
        await fs.unlink(markerPath);
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          return true;
        }
        const waitMs = retryDelaysMs[attempt];
        if (waitMs !== undefined) {
          await delayMs(waitMs);
        }
      }
    }
    return false;
  }

  private async commitMarkerLocked(
    payload: {
      readonly runUpdates: readonly {
        readonly runFileName: string;
        readonly doc: PersistedRunDoc;
      }[];
      readonly domainUpdates: readonly {
        readonly domainFileName: string;
        readonly doc: DomainWriterIndexDoc;
      }[];
      readonly runnableIndex?: RunnableIndexDoc;
      readonly minPrevTxSeq?: number;
    },
    onAfterMarker?: (txId: string) => void | Promise<void>,
  ): Promise<void> {
    localTxCounter += 1;
    const ledger = await this.readTxLedgerLocked();
    const prevIssued = lastIssuedTxSeqByRoot.get(this.canonicalRootKey) ?? 0;
    let maxPayloadPrevTxSeq = payload.minPrevTxSeq ?? 0;
    for (const u of payload.runUpdates) {
      if ((u.doc.lastAppliedTxSeq ?? 0) > maxPayloadPrevTxSeq) {
        maxPayloadPrevTxSeq = u.doc.lastAppliedTxSeq!;
      }
    }
    for (const d of payload.domainUpdates) {
      if ((d.doc.lastAppliedTxSeq ?? 0) > maxPayloadPrevTxSeq) {
        maxPayloadPrevTxSeq = d.doc.lastAppliedTxSeq!;
      }
    }
    if ((payload.runnableIndex?.lastAppliedTxSeq ?? 0) > maxPayloadPrevTxSeq) {
      maxPayloadPrevTxSeq = payload.runnableIndex!.lastAppliedTxSeq!;
    }
    const txSeq = Math.max(
      prevIssued + 1,
      ledger.lastTxSeq + 1,
      maxPayloadPrevTxSeq + 1,
      Date.now() * 1_000,
    );
    lastIssuedTxSeqByRoot.set(this.canonicalRootKey, txSeq);
    const txId = `${String(txSeq).padStart(16, "0")}-${String(localTxCounter).padStart(6, "0")}-${crypto.randomUUID()}`;
    const markerPath = path.join(this.txDir, `${txId}.commit.json`);
    const stampedRunUpdates = payload.runUpdates.map((u) => ({
      runFileName: u.runFileName,
      doc: { ...u.doc, lastAppliedTxSeq: txSeq },
    }));
    const stampedDomainUpdates = payload.domainUpdates.map((d) => ({
      domainFileName: d.domainFileName,
      doc: { ...d.doc, lastAppliedTxSeq: txSeq },
    }));
    const stampedRunnableIndex = payload.runnableIndex
      ? { ...payload.runnableIndex, lastAppliedTxSeq: txSeq }
      : undefined;
    const markerDoc: WriteAheadCommitMarkerDoc = {
      schemaVersion: 1,
      txId,
      txSeq,
      runUpdates: stampedRunUpdates,
      domainUpdates: stampedDomainUpdates,
      ...(stampedRunnableIndex ? { runnableIndex: stampedRunnableIndex } : {}),
    };
    await atomicWriteJson(markerPath, markerDoc);

    if (onAfterMarker) {
      await onAfterMarker(txId);
    }

    await this.applyCommitMarker(markerDoc, markerPath);
  }

  private async rollForwardPendingTxLocked(): Promise<void> {
    const txFiles = (await readRequiredDirStrict(this.txDir))
      .filter((f) => f.endsWith(".commit.json"))
      .sort((a, b) => a.localeCompare(b, "en-US"));
    if (txFiles.length === 0) {
      const existingLedger = await readJsonIfExists<TxLedgerDoc>(this.txLedgerPath);
      if (
        existingLedger &&
        existingLedger.schemaVersion === 1 &&
        existingLedger.retiredTxIds.length > 0
      ) {
        await atomicWriteJson(this.txLedgerPath, {
          schemaVersion: 1,
          lastTxSeq: existingLedger.lastTxSeq,
          retiredTxIds: [],
        } satisfies TxLedgerDoc);
      }
      return;
    }

    for (const dir of [this.rootDir, this.runsDir, this.domainsDir, this.txDir]) {
      let names: string[];
      try {
        names = await fs.readdir(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        if (name.includes(".tmp-")) {
          await fs.unlink(path.join(dir, name)).catch(() => undefined);
        }
      }
    }

    for (const txFile of txFiles) {
      const markerPath = path.join(this.txDir, txFile);
      const marker = await readListedJsonStrict<WriteAheadCommitMarkerDoc>(markerPath);
      if (
        !marker ||
        marker.schemaVersion !== 1 ||
        typeof marker.txSeq !== "number" ||
        !Number.isFinite(marker.txSeq)
      ) {
        throw new Error(`Invalid or unreadable write-ahead commit marker "${markerPath}".`);
      }
      await this.applyCommitMarker(marker, markerPath);
    }
  }

  private async applyCommitMarker(
    marker: WriteAheadCommitMarkerDoc,
    markerPath: string,
  ): Promise<void> {
    const ledger = await this.readTxLedgerLocked();
    const markerTxSeq = marker.txSeq;
    const prevIssued = lastIssuedTxSeqByRoot.get(this.canonicalRootKey) ?? 0;
    if (markerTxSeq > prevIssued) {
      lastIssuedTxSeqByRoot.set(this.canonicalRootKey, markerTxSeq);
    }
    if (ledger.retiredTxIds.includes(marker.txId)) {
      const nowUnlinked = await this.tryUnlinkMarkerWithRetry(markerPath);
      const remainingMarkerIds = new Set(
        (await readRequiredDirStrict(this.txDir))
          .filter((f) => f.endsWith(".commit.json"))
          .map((f) => f.slice(0, -".commit.json".length)),
      );
      const remainingRetired = ledger.retiredTxIds.filter(
        (id) => (id !== marker.txId || !nowUnlinked) && remainingMarkerIds.has(id),
      );
      if (nowUnlinked || remainingRetired.length !== ledger.retiredTxIds.length) {
        await atomicWriteJson(this.txLedgerPath, {
          schemaVersion: 1,
          lastTxSeq: Math.max(ledger.lastTxSeq, markerTxSeq),
          retiredTxIds: remainingRetired,
        } satisfies TxLedgerDoc);
      }
      return;
    }

    for (const upd of marker.runUpdates) {
      const targetPath = path.join(this.runsDir, upd.runFileName);
      const existing = await readJsonIfExists<PersistedRunDoc>(targetPath);
      if (
        existing &&
        ((existing.lastAppliedTxSeq ?? 0) >= markerTxSeq ||
          existing.version > upd.doc.version ||
          (existing.version === upd.doc.version && existing.writerEpoch > upd.doc.writerEpoch) ||
          (existing.version === upd.doc.version &&
            existing.writerEpoch === upd.doc.writerEpoch &&
            (existing.compactedThroughVersion ?? 0) > (upd.doc.compactedThroughVersion ?? 0)))
      ) {
        continue;
      }
      await atomicWriteJson(targetPath, { ...upd.doc, lastAppliedTxSeq: markerTxSeq });
    }
    for (const dom of marker.domainUpdates) {
      const domPath = path.join(this.domainsDir, dom.domainFileName);
      const existingDom = await readJsonIfExists<DomainWriterIndexDoc>(domPath);
      if (existingDom && (existingDom.lastAppliedTxSeq ?? 0) >= markerTxSeq) {
        continue;
      }
      await atomicWriteJson(domPath, { ...dom.doc, lastAppliedTxSeq: markerTxSeq });
    }
    if (marker.runnableIndex) {
      const existingIdx = await readJsonIfExists<RunnableIndexDoc>(this.runnableIndexPath);
      if (!existingIdx || (existingIdx.lastAppliedTxSeq ?? 0) < markerTxSeq) {
        await atomicWriteJson(this.runnableIndexPath, {
          ...marker.runnableIndex,
          lastAppliedTxSeq: markerTxSeq,
        });
      }
    }

    const unlinked = await this.tryUnlinkMarkerWithRetry(markerPath);
    if (!unlinked || ledger.retiredTxIds.length > 0) {
      const remainingMarkerIds =
        ledger.retiredTxIds.length > 0
          ? new Set(
              (await readRequiredDirStrict(this.txDir))
                .filter((f) => f.endsWith(".commit.json"))
                .map((f) => f.slice(0, -".commit.json".length)),
            )
          : undefined;
      const prunedPriorRetired = remainingMarkerIds
        ? ledger.retiredTxIds.filter((id) => id !== marker.txId && remainingMarkerIds.has(id))
        : [];
      const nextRetired = unlinked
        ? prunedPriorRetired
        : [...new Set([...prunedPriorRetired, marker.txId])];
      await atomicWriteJson(this.txLedgerPath, {
        schemaVersion: 1,
        lastTxSeq: Math.max(ledger.lastTxSeq, markerTxSeq),
        retiredTxIds: nextRetired,
      } satisfies TxLedgerDoc);
    }
  }

  private runFileName(key: JournalAddress): string {
    const id = journalAddressId(key);
    const prefix = typeof key !== "string" ? "coord-" : isInternalCoordinationStreamId(id) ? "user-" : "";
    return prefix + hashKey(id) + ".json";
  }

  private runFilePath(key: JournalAddress): string {
    return path.join(this.runsDir, this.runFileName(key));
  }

  private domainFilePath(conflictDomain: string): string {
    return path.join(this.domainsDir, `${hashKey(conflictDomain)}.json`);
  }

  private async readRunDoc(key: JournalAddress): Promise<PersistedRunDoc | undefined> {
    const id = journalAddressId(key);
    let doc = await readJsonIfExists<PersistedRunDoc>(this.runFilePath(key));
    if (!doc && isInternalCoordinationStreamId(id)) {
      // Earlier versions hashed both namespaces to the same path. The internal open
      // identity, unlike the string prefix, distinguishes an actual coordination row.
      const old = await readJsonIfExists<PersistedRunDoc>(path.join(this.runsDir, hashKey(id) + ".json"));
      if (old) {
        const internal = old.openInputId === "coord-open:" + id && old.openPayloadDigest === "coord-v1";
        if (internal === (typeof key === "object")) doc = internal ? {...old,coordination:true} : old;
      }
    }
    if (doc) {
      for (const k of ["activeWriters","bufferedNotifications","consumedNotifications","notificationSlotByCommandId",
        "commandReceipts","consumedPermits","intentStates","budgetIntents"] as const) {
        Object.setPrototypeOf(doc[k] ??= Object.create(null), null);
      }
    }
    return doc;
  }

  private async readDomainIndex(conflictDomain: string): Promise<DomainWriterIndexDoc> {
    const existing = await readJsonIfExists<DomainWriterIndexDoc>(
      this.domainFilePath(conflictDomain),
    );
    if (existing && existing.schemaVersion === 1) {
      return { ...existing, writers: dictionary(existing.writers) };
    }
    return {
      schemaVersion: 1,
      conflictDomain,
      writers: dictionary(),
    };
  }

  private async readRunnableIndex(): Promise<RunnableIndexDoc> {
    const existing = await readJsonIfExists<RunnableIndexDoc>(this.runnableIndexPath);
    if (existing && existing.schemaVersion === 1) {
      return { ...existing, runs: dictionary(existing.runs) };
    }
    return {
      schemaVersion: 1,
      runs: dictionary(),
    };
  }

  private updateRunnableIndexEntry(index: RunnableIndexDoc, doc: PersistedRunDoc): void {
    if (doc.coordination) return;
    if (doc.closed || !isRunReady(doc)) {
      delete index.runs[doc.runId];
      return;
    }

    const pendingRequestIds: string[] = [];
    let earliestWakeMs = doc.runDeadlineAtMs;

    if (doc.parked && doc.parkedState) {
      for (const app of doc.parkedState.pendingApprovals) {
        pendingRequestIds.push(
          encodeNotificationSlotKey({ kind: "approval", requestId: app.ticket.requestId }),
        );
        if (Number.isFinite(app.ticket.deadlineMs) && app.ticket.deadlineMs > 0) {
          earliestWakeMs =
            earliestWakeMs === undefined
              ? app.ticket.deadlineMs
              : Math.min(earliestWakeMs, app.ticket.deadlineMs);
        }
      }
      for (const job of doc.parkedState.pendingExternalJobs) {
        pendingRequestIds.push(encodeNotificationSlotKey({ kind: "extjob_bare", jobId: job.jobId }));
        pendingRequestIds.push(
          encodeNotificationSlotKey({
            kind: "extjob_keyed",
            callKey: job.callKey,
            jobId: job.jobId,
          }),
        );
        if (Number.isFinite(job.deadlineMs) && job.deadlineMs > 0) {
          earliestWakeMs =
            earliestWakeMs === undefined
              ? job.deadlineMs
              : Math.min(earliestWakeMs, job.deadlineMs);
        }
      }
    }

    const historicalJobOwners = new Map<string, Set<string>>();
    const noteJobOwner = (jobId: string, callKey: string): void => {
      let set = historicalJobOwners.get(jobId);
      if (!set) {
        set = new Set();
        historicalJobOwners.set(jobId, set);
      }
      set.add(callKey);
    };
    for (const st of Object.values(doc.intentStates)) {
      if (st.jobId) noteJobOwner(st.jobId, st.callKey);
    }
    for (const j of doc.parkedState?.pendingExternalJobs ?? []) {
      noteJobOwner(j.jobId, j.callKey);
    }

    const isApprovalPayload = (payload: Readonly<Record<string, unknown>>): boolean => {
      const k = payload["notificationKind"];
      return (
        k === "approval_decision" || (k === undefined && typeof payload["approved"] === "boolean")
      );
    };
    const isExtJobPayload = (payload: Readonly<Record<string, unknown>>): boolean => {
      const k = payload["notificationKind"];
      return payload["outcome"] !== undefined && (k === "external_job_result" || k === undefined);
    };

    let hasMatchedNotification = false;
    if (doc.parked && doc.parkedState) {
      for (const app of doc.parkedState.pendingApprovals) {
        const approvalSlot = encodeNotificationSlotKey({
          kind: "approval",
          requestId: app.ticket.requestId,
        });
        const notif = doc.bufferedNotifications[approvalSlot];
        if (
          notif &&
          !doc.consumedNotifications[approvalSlot] &&
          isApprovalPayload(notif.payload) &&
          (notif.payload["approvalRequestId"] === undefined ||
            notif.payload["approvalRequestId"] === app.ticket.requestId)
        ) {
          hasMatchedNotification = true;
          break;
        }
      }
      if (!hasMatchedNotification) {
        for (const job of doc.parkedState.pendingExternalJobs) {
          const keyedSlot = encodeNotificationSlotKey({
            kind: "extjob_keyed",
            callKey: job.callKey,
            jobId: job.jobId,
          });
          const keyedNotif = doc.bufferedNotifications[keyedSlot];
          if (
            keyedNotif &&
            !doc.consumedNotifications[keyedSlot] &&
            isExtJobPayload(keyedNotif.payload) &&
            (keyedNotif.payload["callKey"] === undefined ||
              keyedNotif.payload["callKey"] === job.callKey) &&
            (keyedNotif.payload["jobId"] === undefined || keyedNotif.payload["jobId"] === job.jobId)
          ) {
            hasMatchedNotification = true;
            break;
          }
          const bareSlot = encodeNotificationSlotKey({
            kind: "extjob_bare",
            jobId: job.jobId,
          });
          const bareNotif = doc.bufferedNotifications[bareSlot];
          if (
            bareNotif &&
            !doc.consumedNotifications[bareSlot] &&
            isExtJobPayload(bareNotif.payload) &&
            bareNotif.payload["callKey"] === undefined &&
            (bareNotif.payload["jobId"] === undefined || bareNotif.payload["jobId"] === job.jobId) &&
            bareNotif.payload["ambiguousAtArrival"] !== true &&
            (historicalJobOwners.get(job.jobId)?.size ?? 0) <= 1
          ) {
            hasMatchedNotification = true;
            break;
          }
        }
      }
    }

    index.runs[doc.runId] = {
      ready: true,
      runId: doc.runId,
      status: doc.parked ? "parked" : "active_unparked",
      ...(earliestWakeMs !== undefined ? { wakeAtMs: earliestWakeMs } : {}),
      pendingRequestIds,
      hasMatchedNotification,
      hasUnconsumedInput: doc.pendingInputCommandIds.length > 0,
      cancelAccepted: doc.cancelAccepted,
    };
  }
}

function collectTouchedDomains(
  prevWriters: Readonly<Record<string, DurableActiveWriterEntry>>,
  nextWriters: Readonly<Record<string, DurableActiveWriterEntry>>,
): Set<string> {
  const domains = new Set<string>();
  const allKeys = new Set([...Object.keys(prevWriters), ...Object.keys(nextWriters)]);
  for (const callKey of allKeys) {
    const prev = prevWriters[callKey];
    const next = nextWriters[callKey];
    if (prev && next && JSON.stringify(prev) === JSON.stringify(next)) {
      continue;
    }
    if (prev) domains.add(prev.conflictDomain);
    if (next) domains.add(next.conflictDomain);
  }
  return domains;
}

function applyRunWritersToDomainDoc(
  domainDoc: DomainWriterIndexDoc,
  runId: string,
  prevWriters: Readonly<Record<string, DurableActiveWriterEntry>>,
  nextWriters: Readonly<Record<string, DurableActiveWriterEntry>>,
): void {
  const prefix = `${runId}::`;
  for (const callKey of Object.keys(prevWriters)) {
    const prev = prevWriters[callKey];
    if (prev?.conflictDomain === domainDoc.conflictDomain) {
      delete domainDoc.writers[`${prefix}${callKey}`];
    }
  }
  for (const [callKey, next] of Object.entries(nextWriters)) {
    if (next.conflictDomain === domainDoc.conflictDomain) {
      domainDoc.writers[`${prefix}${callKey}`] = next;
    }
  }
}

const STRICT_IO_RETRY_DELAYS_MS = [5, 10] as const;

async function readRequiredDirStrict(dirPath: string): Promise<string[]> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= STRICT_IO_RETRY_DELAYS_MS.length; attempt++) {
    try {
      return await fs.readdir(dirPath);
    } catch (err) {
      lastErr = err;
      const wait = STRICT_IO_RETRY_DELAYS_MS[attempt];
      if (wait !== undefined) {
        await delayMs(wait);
      }
    }
  }
  throw lastErr instanceof Error
    ? lastErr
    : new Error(`Failed to enumerate required journal directory "${dirPath}": ${String(lastErr)}`);
}

async function statRequiredDirStrict(dirPath: string): Promise<void> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= STRICT_IO_RETRY_DELAYS_MS.length; attempt++) {
    try {
      const st = await fs.stat(dirPath);
      if (!st.isDirectory()) {
        throw new Error(`Journal directory path "${dirPath}" is not a directory.`);
      }
      return;
    } catch (err) {
      lastErr = err;
      const wait = STRICT_IO_RETRY_DELAYS_MS[attempt];
      if (wait !== undefined) {
        await delayMs(wait);
      }
    }
  }
  throw lastErr instanceof Error
    ? lastErr
    : new Error(`Failed to stat required journal directory "${dirPath}": ${String(lastErr)}`);
}

async function readJsonIfExists<T>(filePath: string): Promise<T | undefined> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= STRICT_IO_RETRY_DELAYS_MS.length; attempt++) {
    try {
      const raw = await fs.readFile(filePath, "utf8");
      return JSON.parse(raw) as T;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        await statRequiredDirStrict(path.dirname(filePath));
        const stillExists = await fs
          .lstat(filePath)
          .then(() => true)
          .catch((statErr: NodeJS.ErrnoException) => {
            if (statErr?.code === "ENOENT") return false;
            throw statErr;
          });
        if (!stillExists) {
          return undefined;
        }
      }
      lastErr = err;
      const wait = STRICT_IO_RETRY_DELAYS_MS[attempt];
      if (wait !== undefined) {
        await delayMs(wait);
      }
    }
  }
  throw lastErr instanceof Error
    ? lastErr
    : new Error(`Failed to read existing journal file "${filePath}": ${String(lastErr)}`);
}

async function readListedJsonStrict<T>(filePath: string): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= STRICT_IO_RETRY_DELAYS_MS.length; attempt++) {
    try {
      const raw = await fs.readFile(filePath, "utf8");
      return JSON.parse(raw) as T;
    } catch (err) {
      lastErr = err;
      const wait = STRICT_IO_RETRY_DELAYS_MS[attempt];
      if (wait !== undefined) {
        await delayMs(wait);
      }
    }
  }
  throw lastErr instanceof Error
    ? lastErr
    : new Error(`Failed to read authoritative file "${filePath}": ${String(lastErr)}`);
}

async function atomicWriteJson(targetPath: string, value: unknown): Promise<void> {
  const tmpPath = `${targetPath}.tmp-${process.pid}-${crypto.randomUUID()}`;
  const serialized = JSON.stringify(value);
  const fh = await fs.open(tmpPath, "w");
  try {
    await fh.writeFile(serialized, "utf8");
    await fh.sync();
  } catch (err) {
    await fh.close().catch(() => undefined);
    await fs.unlink(tmpPath).catch(() => undefined);
    throw err;
  }
  await fh.close();
  await atomicRenameWithRetry(tmpPath, targetPath, ATOMIC_WRITE_RENAME_RETRY_DELAYS_MS);
}

function hashKey(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
