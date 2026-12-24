import { admitExecutionStart, backgroundPromotion } from "./start-admission.js";
import { journalResources, onSlotGrant, trackRunIO, localLockKeys, nestedCycleError, verifiedAuthority, resourceKeySetsOverlap, resourcesConflict, writerKey } from "./resource-lock.js";
import { RUN_LIMITS } from "./run-limits.js";
import crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { applyRunDelta, decodeRun, encodeCheckpoint, stageRun, type PersistedRunDoc } from "./run-file.js";
import {
  IdempotencyConflictError,
  ExecutionStartRefusedError,
  StaleWriterEpochError,
  VersionConflictError,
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
  type AdmitStart,
  type ExecutionStartRequest,
  type JournalRecord,
  type JournalTransactionOperation,
  type JournalRunSnapshot,
  type PersistedRunSpecHeader,
} from "./contracts.js";
import {
  atomicRenameWithRetry,
  atomicRenameKeepSrcOnFail,
  fileKeyHash, legacyFileKeyHash,
  normalizeFilesystemPathKey,
  withCrossProcessFileLock,
} from "./file-lock.js";
import { currentWorkerKey, holderMayBeAlive } from "./owner-liveness.js";
import {
  applyJournalEntriesToState,
  readRunRecords,
  recordedParent,
  runnableAt,
  waitingChildren,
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

interface DomainWriterIndexDoc {
  readonly schemaVersion: 1;
  readonly conflictDomain: string;
  readonly writers: Record<string, DurableActiveWriterEntry>;
  lastAppliedTxSeq?: number;
}

type SegmentRequest = Parameters<NonNullable<JournalPort["tryAcquireExecutionSlot"]>>[0];
interface ActiveSegment {
  readonly pid: number;
  readonly workerKey?: string;
  readonly scopes: string[];
  readonly callKey: string;
  readonly writerEpoch: number;
  readonly resources?: Pick<NonNullable<SegmentRequest["resources"]>, "mode" | "keys" | "parentCallKey" | "segmentId">;
}

interface WaitingSegment extends ActiveSegment {
  readonly resources: NonNullable<ActiveSegment["resources"]>;
  readonly waiting: { parent: string; order: number; local: readonly string[] };
}

/** Only a live parent can be waiting. A closed job with an unknown writer can
 * obstruct the request, but is never itself a vertex waiting for a child. */
function closesSharedCycle(
  request: WaitingSegment, queue: WaitingSegment[], holders: ReadonlyMap<string, ActiveSegment>,
): boolean {
  const pending = new Set([request]);
  for (const item of pending) {
    for (const [id, holder] of holders) {
      const physical = holder.resources && resourcesConflict(item.resources, holder.resources);
      // Only the local observer can corroborate a projected in-process chain.
      if (!physical && (!item.waiting.local.includes(id) ||
          (item !== request && request.waiting.local.length === 0))) continue;
      if (id === request.waiting.parent) return true;
      for (const next of queue) if (next.waiting.parent === id) pending.add(next);
    }
    for (const earlier of queue) {
      if (earlier.waiting.order < item.waiting.order && resourcesConflict(earlier.resources, item.resources))
        pending.add(earlier);
    }
  }
  return false;
}

interface RunnableIndexEntry {
  readonly runId: string;
  /** Absent only on the previous index format. */
  readonly runnableAt?: number | null;
  readonly waitingFor?: readonly string[];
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
  readonly schemaVersion: 1 | 2;
  readonly checksum?: string;
  readonly txId: string;
  readonly txSeq: number;
  readonly runUpdates: readonly {
    readonly runFileName: string;
    readonly doc: ReturnType<typeof stageRun>;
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

/** Exit the short journal transaction before waiting on a writer or its native helper. */
class FinalWritePending extends Error {
  constructor(readonly lock: string) { super("A final write is still in flight."); }
}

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

  async admitStart(request: ExecutionStartRequest, begin: Parameters<AdmitStart>[1]): Promise<void> {
    await this.withExclusiveTx(() => this.checkStartLocked(request, begin));
  }

  private async checkStartLocked(
    request: ExecutionStartRequest, begin: Parameters<AdmitStart>[1], observe?: (scope: PersistedRunDoc) => void,
    dispatched?: PersistedRunDoc,
  ): Promise<void> {
    const admission = admitExecutionStart(request, begin, !!observe || !!dispatched);
    let run: PersistedRunDoc | undefined;
    let hop = admission.next();
    while (!hop.done) {
      const scope = dispatched && hop.value === request.runId ? dispatched : await this.readRunDoc(hop.value);
      if (hop.value === request.runId) run = scope;
      if (scope && typeof hop.value === "string") observe?.(scope);
      hop = admission.next(scope);
    }
    if (run && hop.value) {
      run.modelAdmission = hop.value;
      await this.commitMarkerLocked({
        runUpdates: [{ runFileName: this.runFileName(request.runId), doc: run }], domainUpdates: [],
      });
    }
  }

  async tryAcquireExecutionSlot(
    request: SegmentRequest,
  ): Promise<(() => Promise<void>) | undefined> {
    return this.withExclusiveTx(async () => {
      const remaining = new Map<string, number>();
      const parents = new Map<string, string | undefined>();
      const remember = (doc: PersistedRunDoc) =>
        parents.set(doc.runId, backgroundPromotion(doc) ? undefined : recordedParent(doc));
      await this.checkStartLocked(request, () => {}, doc => {
        remaining.set(doc.runId, doc.persistedSpec?.limits?.maxConcurrentTools ?? RUN_LIMITS.maxConcurrentTools);
        remember(doc);
      });

      const { callKey, writerEpoch, resources } = request;
      const parent = resources?.parentCallKey;
      let parentSegment: ActiveSegment | undefined;
      let blocked = false;
      const holders = new Map<string, ActiveSegment>();
      const waiters: WaitingSegment[] = [];
      // A crashed or parked writer no longer occupies capacity. Its intent still protects
      // the target. Only the exact intent under reconciliation can retain its own hold.
      if (resources?.keys.length) {
        const { replay, keys } = resources;
        for (const writer of await this.readWritersLocked(resources.conflictDomain)) {
          if (!resourceKeySetsOverlap(keys, localLockKeys(writer))) continue;
          // Same-generation, unentered work can yield its segment to an
          // earlier edited call. A prior generation or an actual writer cannot.
          if (writer.runId === request.runId && writer.writerEpoch === writerEpoch &&
              !writer.writerScope?.priorWriter && writer.jobId === undefined && resources.ownsPendingStart?.(writer.callKey)) continue;
          if (!replay || writer.runId !== request.runId || writer.callKey !== callKey ||
              writer.writerEpoch !== replay.writerEpoch || writer.effectIdempotencyKey !== replay.effectIdempotencyKey) {
            if (!resources.waiting) return undefined;
            blocked = true;
          }
        }
      }

      // Only issuers serialize. A simultaneous release can at worst defer a grant for one probe.
      const dir = path.join(this.rootDir, "executions");
      await fs.mkdir(dir, { recursive: true });
      for (const name of await readRequiredDirStrict(dir)) {
        const file = path.join(dir, name);
        if (name.includes(".tmp-")) {
          await this.tryUnlinkMarkerWithRetry(file);
          continue;
        }
        const owner = await readJsonIfExists<ActiveSegment>(file);
        if (owner === undefined) continue;
        if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0 || !Array.isArray(owner.scopes) ||
            !owner.scopes.length || !owner.scopes.every(id => typeof id === "string") ||
            (owner.resources && (!Array.isArray(owner.resources.keys) ||
              !owner.resources.keys.every(key => typeof key === "string") ||
              (owner.resources.mode !== "read" && owner.resources.mode !== "write"))))
          throw new Error("Invalid execution slot owner.");
        if (!holderMayBeAlive(owner.pid, owner.workerKey)) {
          await this.tryUnlinkMarkerWithRetry(file);
          continue;
        }
        if ("waiting" in owner) {
          waiters.push(owner as WaitingSegment);
          continue;
        }
        if (owner.resources?.segmentId) holders.set(owner.resources.segmentId, owner);
        // Even a superseded generation keeps its physical segment until exit.
        if (resources && owner.resources && resourcesConflict(resources, owner.resources)) {
          if (!resources.waiting) return undefined;
          blocked = true;
        }
        if (parent !== undefined) {
          if (owner.pid === process.pid && owner.workerKey === currentWorkerKey() &&
              owner.scopes[0] === request.runId &&
              owner.writerEpoch === writerEpoch && owner.callKey === parent && owner.resources &&
              owner.resources.parentCallKey === undefined) parentSegment = owner;
          continue;
        }
        if (owner.resources?.parentCallKey !== undefined) continue;
        // Promotion can only shorten the original path. Skip unrelated roots without
        // reading their histories, then charge the live path regardless of epoch or cancellation.
        if (!owner.scopes.some(id => remaining.has(id))) continue;
        const seen = new Set<string>();
        for (let id = owner.scopes[0]; id !== undefined; id = parents.get(id)) {
          if (seen.has(id)) throw new Error("Cyclic execution slot ancestry.");
          seen.add(id);
          const free = remaining.get(id);
          if (free !== undefined) {
            if (free <= 1) return undefined;
            remaining.set(id, free - 1);
          }
          if (!parents.has(id)) {
            const doc = await this.readRunDoc(id);
            if (!doc) throw new Error("Missing execution slot ancestry.");
            remember(doc);
          }
        }
      }
      if (parent !== undefined && !parentSegment) throw new ExecutionStartRefusedError(
        "execution_slot_unavailable", "denied", "The parent execution segment is no longer active.",
      );
      const file = path.join(dir, crypto.randomUUID() + ".json");
      const segment: ActiveSegment = {
        pid: process.pid, workerKey: currentWorkerKey(), scopes: [...remaining.keys()], callKey, writerEpoch,
        ...(resources ? { resources: { mode: resources.mode, keys: resources.keys, parentCallKey: parent,
          segmentId: resources.segmentId } } : {}),
      };

      const live = waiters.filter(w => holders.has(w.waiting.parent));
      const own = live.find(w => w.resources.segmentId === resources?.segmentId);
      const position = own?.waiting.order ?? Infinity;
      if (resources && live.some(w => w.waiting.order < position && resourcesConflict(w.resources, resources)))
        blocked = true;
      if (resources?.waiting && resources.segmentId && parentSegment?.resources?.segmentId) {
        const token = path.join(dir, "wait-" + fileKeyHash(resources.segmentId) + ".json");
        const withdraw = this.slotWithdrawal(request.runId, token);
        if (blocked || resources.waiting.localBlockers) {
          const local = resources.waiting.localBlockers?.() ?? [];
          const order = own?.waiting.order ?? live.reduce((n, w) => Math.max(n, w.waiting.order + 1), 1);
          const row: WaitingSegment = { ...segment, resources: segment.resources!,
            waiting: { parent: parentSegment.resources.segmentId, local, order } };
          if (closesSharedCycle(row, live.filter(w => w !== own), holders)) {
            if (own) await withdraw();
            throw nestedCycleError();
          }
          if (!own || JSON.stringify(own.waiting) !== JSON.stringify(row.waiting)) await atomicWriteJson(token, row);
          resources.waiting.register(withdraw);
          return undefined;
        }
        if (own) await withdraw();
      } else if (blocked) return undefined;
      await atomicWriteJson(file, segment);
      const release = this.slotWithdrawal(request.runId, file);
      if (onSlotGrant in request && typeof request[onSlotGrant] === "function") request[onSlotGrant](release);
      return release;
    });
  }

  private slotWithdrawal(runId: string, file: string) {
    let pending: Promise<void> | undefined;
    return () => pending ??= trackRunIO(this, runId, this.releaseExecutionSlot(file));
  }

  private async releaseExecutionSlot(file: string): Promise<void> {
    if (await this.tryUnlinkMarkerWithRetry(file)) return;
    // Retire a busy token before garbage collection so this live PID cannot strand capacity.
    const retired = file + ".tmp-released";
    try {
      await atomicRenameKeepSrcOnFail(file, retired);
      await this.tryUnlinkMarkerWithRetry(retired);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        setTimeout(() => void this.releaseExecutionSlot(file), 250).unref();
      }
    }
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
        const admit = (expectedLock?: string) => this.withExclusiveTx(async () => {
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
            if (expectedLock !== undefined && expectedLock !== this.finalWritePath(runId, intent.targetResources)) {
              throw new StaleWriterEpochError(runId, writerEpoch, doc.writerEpoch, "The dispatch target has changed.");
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
            if (requiresFullCallIdentity) {
              // The tool already passed dynamic admission. Recheck the same durable
              // cancellation, expiry and revocation frontier at the physical commit.
              await this.checkStartLocked({
                kind: "tool", runId, writerEpoch, callKey, dispatchPermit, toolName: intent.toolName,
                effectClass: intent.effectClass, approvalDeadlineMs: intent.approval?.deadlineMs,
              }, () => {}, undefined, doc);
            }
          }
          if (dispatchPermit !== undefined && consumePermit) {
            doc.consumedPermits[dispatchPermit] = true;
            await this.commitMarkerLocked({
              runUpdates: [{ runFileName: this.runFileName(runId), doc, permit: dispatchPermit }],
              domainUpdates: [],
            });
          }
        });
        if (!executeUnderFence) {
          await admit();
          return undefined as T;
        }
        // The first read locates the target. The authority check and one-use
        // permit consumption take place only after acquiring its physical lock.
        const candidate = callKey && (await this.readCommittedRun(runId))?.intentStates[callKey];
        const lock = this.finalWritePath(runId, candidate ? candidate.targetResources : []);
        return withCrossProcessFileLock(lock, async holder => {
          await admit(lock);
          return executeUnderFence({ setLockAuxPid: holder.setAuxPid });
        }, this.lockOptions());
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
    readonly expectedAuthorityId?: string;
    readonly runId: JournalAddress;
    readonly inputId: string;
    readonly payloadDigest: string;
    readonly writerEpoch: number;
    readonly initialEntries?: readonly import("./contracts.js").RunOpeningEntry[];
    readonly persistedSpec?: PersistedRunSpecHeader;
  }): Promise<{ readonly authorityId?: string; readonly created: boolean; readonly version: number; readonly writerEpoch: number; readonly initialEntriesCommitted?: true }> {
    verifiedAuthority(this.authorityId, input.expectedAuthorityId);
    return this.withExclusiveTx(async () => {
      const existing = await this.readRunDoc(input.runId);
      if (existing) {
        if (existing.openInputId === input.inputId) {
          if (existing.openPayloadDigest !== input.payloadDigest) {
            throw new IdempotencyConflictError(input.inputId);
          }
          return {
            authorityId: this.authorityId, created: false,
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

      await this.commitMarkerLocked({
        runUpdates: [{ runFileName: this.runFileName(input.runId), doc }],
        domainUpdates: [],
        runnableIndex: await this.changedRunnableIndex([doc]),
      });

      return {
        authorityId: this.authorityId, created: true,
        ...(input.initialEntries?.length ? { initialEntriesCommitted: true as const } : {}),
        version: doc.version,
        writerEpoch: input.writerEpoch,
      };
    });
  }

  private async commitRun(doc: PersistedRunDoc, prevWriters: Record<string, DurableActiveWriterEntry>) {
    const runId = doc.coordination ? { coordinationId: doc.runId } : doc.runId;
    const touchedDomains = collectTouchedDomains(prevWriters, doc.activeWriters);
    const domainUpdates: { readonly domainFileName: string; readonly doc: DomainWriterIndexDoc }[] =
      [];
    for (const domain of touchedDomains) {
      const domainDoc = await this.readDomainIndex(domain);
      applyRunWritersToDomainDoc(domainDoc, journalAddressId(runId), prevWriters, doc.activeWriters);
      domainUpdates.push({
        domainFileName: `${fileKeyHash(domain)}.json`,
        doc: domainDoc,
      });
    }

    await this.commitMarkerLocked({
      runUpdates: [{ runFileName: this.runFileName(runId), doc }],
      domainUpdates,
      runnableIndex: await this.changedRunnableIndex([doc]),
    });
  }

  async claimRun(
    runId: string,
    requestedWriterEpoch?: number,
    claimId?: string,
    maxInputQueueSize?: number,
  ): Promise<{ readonly authorityId?: string; readonly version: number; readonly writerEpoch: number; readonly closed: boolean }> {
    return this.withExclusiveTx(async () => {
      const doc = await this.readRunDoc(runId);
      if (!doc) {
        throw new VersionConflictError(runId, 0, -1);
      }
      if (doc.closed && requestedWriterEpoch === undefined) {
        return {
          authorityId: this.authorityId,
          version: doc.version,
          writerEpoch: doc.writerEpoch,
          closed: true,
        };
      }
      const nextEpoch = requestedWriterEpoch ?? doc.writerEpoch + 1;
      if (nextEpoch <= doc.writerEpoch) {
        throw new StaleWriterEpochError(runId, nextEpoch, doc.writerEpoch);
      }
      await this.guardEpochChange(doc, nextEpoch);
      const previous = { ...doc.activeWriters };
      applyJournalEntriesToState(doc, nextEpoch, claimId === undefined ? [] : [{ kind: "writer_claim", claimId, maxInputQueueSize }]);
      await this.commitRun(doc, previous);
      return {
        authorityId: this.authorityId,
        version: doc.version,
        writerEpoch: doc.writerEpoch,
        closed: doc.closed,
      };
    });
  }

  async getCurrentWriterEpoch(runId: string): Promise<number | undefined> {
    const doc = await this.readCommittedRun(runId);
    return doc?.writerEpoch;
  }

  async getCommandReceipt(
    runId: string,
    commandId: string,
  ): Promise<{ readonly digest: string; readonly receipt: CommandReceipt } | undefined> {
    const doc = await this.readCommittedRun(runId);
    const entry = doc?.commandReceipts?.[commandId];
    return entry ? deepCloneAndFreeze(entry) : undefined;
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
      await this.guardEpochChange(doc, writerEpoch);
      assertJournalPreconditions(doc, entries, writerEpoch);
      if (doc.version !== expectedVersion) {
        throw new VersionConflictError(journalAddressId(runId), expectedVersion, doc.version);
      }
      validateNotificationSlotsBeforeApply(doc, entries);

      const prevWriters = { ...doc.activeWriters };
      applyJournalEntriesToState(doc, writerEpoch, entries);

      await this.commitRun(doc, prevWriters);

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
        await this.guardEpochChange(doc, op.writerEpoch);
        assertJournalPreconditions(doc, op.entries, op.writerEpoch);
        validateNotificationSlotsBeforeApply(doc, op.entries);
        loadedDocs.set(journalAddressKey(op.runId), doc);
        prevWritersByRun.set(journalAddressKey(op.runId), { ...doc.activeWriters });
      }

      const touchedDomains = new Set<string>();
      const runUpdates: { readonly runFileName: string; readonly doc: PersistedRunDoc }[] = [];

      for (const op of ops) {
        if (!op.create && op.entries.length === 0) continue;
        const doc = loadedDocs.get(journalAddressKey(op.runId))!;
        const prevWriters = prevWritersByRun.get(journalAddressKey(op.runId))!;
        applyJournalEntriesToState(doc, op.writerEpoch, op.entries);
        for (const d of collectTouchedDomains(prevWriters, doc.activeWriters)) {
          touchedDomains.add(d);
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
          domainFileName: `${fileKeyHash(domain)}.json`,
          doc: domainDoc,
        });
      }

      await this.commitMarkerLocked(
        {
          runUpdates,
          domainUpdates,
          runnableIndex: await this.changedRunnableIndex(runUpdates.map(update => update.doc)),
        },
        this.onAfterMultiRunCommitMarker,
      );
    });
  }

  async read(runId: JournalAddress, fromVersion = 0): Promise<readonly JournalRecord[]> {
    const doc = await this.readCommittedRun(runId);
    if (!doc) return deepCloneAndFreeze([]);
    return deepCloneAndFreeze(readRunRecords(doc, fromVersion));
  }

  async snapshot(runId: JournalAddress, options?: { readonly checkpoint?: boolean }): Promise<JournalRunSnapshot | undefined> {
    const doc = await this.readCommittedRun(runId, true);
    if (!doc) return undefined;
    return buildSnapshotFromReducedState(doc, { authorityId: this.authorityId, checkpoint: options?.checkpoint });
  }

  async scanRunnable(
    nowMs = Date.now(),
    cursor = 0,
  ): Promise<{ readonly runIds: readonly string[]; readonly nextCursor?: number }> {
    return this.withExclusiveTx(async () => {
      const index = await this.readRunnableIndex();
      const runnable: string[] = [];
      for (const entry of Object.values(index.runs)) {
        let at = entry.runnableAt;
        if (at === undefined) {
          // Old indexes used "pending input", which is true even after re-parking.
          const doc = await this.readRunDoc(entry.runId);
          if (!doc || doc.closed || !isRunReady(doc)) continue;
          at = runnableAt(doc);
        }
        // Closed children leave the active index. Only follow affected references,
        // confirming the authoritative terminal instead of treating absence as success.
        for (const child of entry.waitingFor ?? []) {
          if (!index.runs[child] && (await this.readRunDoc(child))?.terminal) {
            at = 0;
            break;
          }
        }
        if (at !== null && at <= nowMs) runnable.push(entry.runId);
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
    return this.withExclusiveTx(async () => deepCloneAndFreeze(await this.readWritersLocked(conflictDomain)));
  }

  private async readWritersLocked(conflictDomain: string): Promise<DurableActiveWriterEntry[]> {
    const entries: DurableActiveWriterEntry[] = [];
    if (conflictDomain === "*") {
      const legacy = new Set<string>();
      const names = await readRequiredDirStrict(this.domainsDir);
      for (const name of names) {
        if (!name.endsWith(".json") || name.includes(".tmp-")) continue;
        const doc = await readListedJsonStrict<DomainWriterIndexDoc>(path.join(this.domainsDir, name));
        const address = path.basename(this.domainFilePath(doc.conflictDomain));
        if (address !== name) {
          if (legacyFileKeyHash(doc.conflictDomain) + ".json" !== name) throw new Error("Unexpected writer domain address.");
          legacy.add(name);
          continue;
        }
        entries.push(...Object.values(doc.writers));
      }
      if (legacy.size) {
        await this.repairDomains(legacy);
        return this.readWritersLocked(conflictDomain);
      }
    } else {
      entries.push(...Object.values((await this.readDomainIndex(conflictDomain)).writers));
      entries.push(...Object.values((await this.readDomainIndex("*")).writers));
    }
    return entries;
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
        if (st.writerLiveness !== "terminated_verified") {
          return true;
        }
        return false;
      };

      const latestBudgetIntentVersion = new Map<string, number>();
      let latestInFlightTurnVersion = -1;
      let latestPendingTerminalVersion = -1;
      let lastParkThroughCut = -1;
      let latestCoordVersion = -1;
      for (const r of doc.records) {
        if (r.entry.kind === "parked_state" && r.version <= targetVersion) lastParkThroughCut = r.version;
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
        // Keep exactly the last transition at the cut, including an unpark. A narrow reader can verify its position.
        if (r.entry.kind === "parked_state") return r.version === lastParkThroughCut;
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
      });
      return { compactedThroughVersion: targetVersion };
    });
  }

  async isWriterVerifiedTerminated(
    runId: string,
    callKey: string,
    jobId?: string,
  ): Promise<boolean> {
    const doc = await this.readCommittedRun(runId);
    if (!doc) return false;
    return hasVerifiedWriterStop(doc,callKey,jobId);
  }

  /**
   * Stat-cached lightweight version hint: avoids `readdir` and `JSON.parse` whenever
   * `runs/<hash>.json` `(mtimeMs, size)` and `tx/` `mtimeMs` are unchanged since last poll.
   */
  peekRunVersionHint(runId: string): Promise<number | undefined> {
    return trackRunIO(this, runId, this.readVersionHint(runId));
  }

  private async readVersionHint(runId: string): Promise<number | undefined> {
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
      const parsed = decodeRun(raw);
      if (parsed.runId === runId) {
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
    const doc = await this.readCommittedRun(runId);
    if (!doc) return undefined;
    return doc.parkedState ? deepCloneAndFreeze(doc.parkedState) : null;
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
    const doc = await this.readCommittedRun(runId);
    if (!doc) return {};
    return formatExposedBufferedNotifications(doc);
  }

  private lockOptions(lockAcquireTimeoutMs = this.lockAcquireTimeoutMs) {
    return { lockAcquireTimeoutMs, staleLockAgeMs: this.staleLockAgeMs, label: "FileTransactionalJournal" };
  }

  private finalWriteDirectory(runId: string) {
    return path.join(this.rootDir, "final", fileKeyHash(runId));
  }

  private finalWritePath(runId: string, resources: readonly string[]) {
    return path.join(this.finalWriteDirectory(runId), fileKeyHash(JSON.stringify([...resources].sort())) + ".lock");
  }

  private async finalWriteLocks(runId: string): Promise<string[]> {
    const directory = this.finalWriteDirectory(runId);
    try {
      return (await fs.readdir(directory)).filter(name => name.endsWith(".lock")).map(name => path.join(directory, name));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
  }

  /** Called under the admission lock. No new final commit can pass verification
   * until this transaction has either advanced the epoch or let the old writer drain. */
  private async guardEpochChange(doc: PersistedRunDoc, next: number) {
    if (doc.coordination || next <= doc.writerEpoch) return;
    const [lock] = await this.finalWriteLocks(doc.runId);
    if (lock) throw new FinalWritePending(lock);
  }

  private async withExclusiveTx<T>(fn: () => Promise<T>, existingOnly = false): Promise<T> {
    const end = Date.now() + this.lockAcquireTimeoutMs;
    for (;;) {
      try {
        return await withCrossProcessFileLock(this.lockFilePath, async () => {
          if (!existingOnly) {
            await fs.mkdir(this.runsDir, { recursive: true });
            await fs.mkdir(this.domainsDir, { recursive: true });
            await fs.mkdir(this.txDir, { recursive: true });
          }
          await this.rollForwardPendingTxLocked();
          return fn();
        }, { ...this.lockOptions(end - Date.now()), createParent: !existingOnly });
      } catch (error) {
        if (!(error instanceof FinalWritePending)) throw error;
        const remaining = end - Date.now();
        if (remaining <= 0) throw new Error("Timed out waiting for in-flight writes during journal handoff.");
        await withCrossProcessFileLock(error.lock, async () => {}, this.lockOptions(remaining));
      }
    }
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
        readonly permit?: string;
      }[];
      readonly domainUpdates: readonly {
        readonly domainFileName: string;
        readonly doc: DomainWriterIndexDoc;
      }[];
      readonly runnableIndex?: RunnableIndexDoc;
    },
    onAfterMarker?: (txId: string) => void | Promise<void>,
  ): Promise<void> {
    localTxCounter += 1;
    const ledger = await this.readTxLedgerLocked();
    const prevIssued = lastIssuedTxSeqByRoot.get(this.canonicalRootKey) ?? 0;
    let maxPayloadPrevTxSeq = 0;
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
      doc: stageRun(u.doc, txSeq, u.permit),
    }));
    const stampedDomainUpdates = payload.domainUpdates.map((d) => ({
      domainFileName: d.domainFileName,
      doc: { ...d.doc, lastAppliedTxSeq: txSeq },
    }));
    const stampedRunnableIndex = payload.runnableIndex
      ? { ...payload.runnableIndex, lastAppliedTxSeq: txSeq }
      : undefined;
    const markerDoc: WriteAheadCommitMarkerDoc = {
      schemaVersion: 2,
      txId,
      txSeq,
      runUpdates: stampedRunUpdates,
      domainUpdates: stampedDomainUpdates,
      ...(stampedRunnableIndex ? { runnableIndex: stampedRunnableIndex } : {}),
    };
    await atomicWriteJson(markerPath, { ...markerDoc, checksum: hashKey(JSON.stringify(markerDoc)) });

    const controls = journalResources(this).controls;
    if (controls) for (const { doc } of payload.runUpdates) {
      if (!doc.coordination) controls.get(doc.runId)?.commit(doc);
    }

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
      const { checksum, ...marker } = await readListedJsonStrict<WriteAheadCommitMarkerDoc>(markerPath);
      if (
        (marker.schemaVersion !== 1 &&
          (marker.schemaVersion !== 2 || checksum !== hashKey(JSON.stringify(marker)))) ||
        !Number.isSafeInteger(marker.txSeq) || txFile !== marker.txId + ".commit.json"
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
      if (upd.doc.schemaVersion === 2) {
        await applyRunDelta(targetPath, upd.doc);
        continue;
      }
      const existing = await readJsonIfExists(targetPath, decodeRun);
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
      const doc = { ...upd.doc, lastAppliedTxSeq: markerTxSeq };
      // A pending v1 marker may address an old shared namespace. Upgrade on its next addressed write.
      await atomicWriteText(targetPath, marker.schemaVersion === 1 ? JSON.stringify(doc) : encodeCheckpoint(doc));
    }
    for (const dom of marker.domainUpdates) {
      const name = dom.domainFileName;
      if (name !== fileKeyHash(dom.doc.conflictDomain) + ".json" &&
          name !== hashKey(dom.doc.conflictDomain) + ".json") throw new Error("Invalid domain redo address.");
      const domPath = path.join(this.domainsDir, name);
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

  private runFileName(key: JournalAddress, legacyHash?: string): string {
    const id = journalAddressId(key);
    const prefix = typeof key !== "string" ? "coord-" : isInternalCoordinationStreamId(id) ? "user-" : "";
    return prefix + (legacyHash ?? fileKeyHash(id)) + ".json";
  }

  private runFilePath(key: JournalAddress): string {
    return path.join(this.runsDir, this.runFileName(key));
  }

  private domainFilePath(conflictDomain: string): string {
    return path.join(this.domainsDir, `${fileKeyHash(conflictDomain)}.json`);
  }

  private readCommittedRun(key: JournalAddress, snapshot = false) {
    const read = this.readPublishedRun(key, snapshot);
    return typeof key === "string" ? trackRunIO(this, key, read) : read;
  }

  // Read one published cut. Writers publish the redo marker before touching a run
  // and retire it only after all participants are durable. A concurrent writer,
  // missing opening, incomplete redo, or stale retirement needs the exclusive path.
  private async readPublishedRun(key: JournalAddress, snapshot: boolean): Promise<PersistedRunDoc | undefined> {
    // An authoritative cut of the affected run cannot straddle a file write and its receipt.
    if (snapshot && typeof key === "string") {
      for (const file of await this.finalWriteLocks(key)) {
        await withCrossProcessFileLock(file, async () => {}, this.lockOptions());
      }
    }
    const idle = async (): Promise<boolean> => {
      const locked = await fs.lstat(this.lockFilePath).then(
        () => true, (err: NodeJS.ErrnoException) => err.code !== "ENOENT",
      );
      if (locked) return false;
      try {
        const names = await fs.readdir(this.txDir);
        if (names.some(name => name.endsWith(".commit.json"))) return false;
        const ledger = await readJsonIfExists<TxLedgerDoc>(this.txLedgerPath);
        return !ledger?.retiredTxIds.length;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
        throw error;
      }
    };
    if (await idle()) {
      try {
        const doc = await this.readRunDoc(key);
        if ((!doc || doc.coordination || isRunReady(doc)) && await idle()) return doc;
      } catch {
        // An append can finish after the last short read but before the next
        // idle check. A locked reread distinguishes that race from real damage.
      }
    }
    try {
      return await this.withExclusiveTx(() => this.readRunDoc(key), true);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        const missing = (file: string) => fs.lstat(file).then(() => false, (err: NodeJS.ErrnoException) => err.code === "ENOENT");
        if (await missing(this.runsDir) && await missing(this.txDir) && await missing(this.txLedgerPath)) return undefined;
      }
      throw error;
    }
  }

  private async readRunDoc(key: JournalAddress): Promise<PersistedRunDoc | undefined> {
    const id = journalAddressId(key);
    let doc = await readJsonIfExists(this.runFilePath(key), decodeRun);
    const legacy = !doc && legacyFileKeyHash(id);
    if (legacy) {
      const prior = await readJsonIfExists(path.join(this.runsDir, this.runFileName(key, legacy)), raw => decodeRun(raw, false));
      if (prior?.runId === id && !!prior.coordination === (typeof key === "object")) doc = prior;
    }
    if (!doc && isInternalCoordinationStreamId(id)) {
      // Earlier versions hashed both namespaces to the same path. The internal open
      // identity, unlike the string prefix, distinguishes an actual coordination row.
      const old = await readJsonIfExists(path.join(this.runsDir, hashKey(id) + ".json"), raw => decodeRun(raw, false));
      if (old?.runId === id) {
        const internal = old.openInputId === "coord-open:" + id && old.openPayloadDigest === "coord-v1";
        if (internal === (typeof key === "object")) doc = internal ? {...old,coordination:true} : old;
      }
    }
    if (doc && doc.runId !== id) throw new Error("Unexpected journal run identity.");
    return doc;
  }

  /** The old UTF-8 address could merge several logical domains. Only
   * surviving legacy buckets require a pass over authoritative run heads,
   * including closed runs. The retained bucket makes interruption retryable. */
  private async repairDomains(buckets: Set<string>): Promise<void> {
    const rows = new Map<string, DomainWriterIndexDoc>();
    const runs = new Set(await readRequiredDirStrict(this.runsDir));
    for (const name of runs) {
      if (!name.endsWith(".json") || name.startsWith("coord-") || name.includes(".tmp-")) continue;
      const doc = decodeRun(await fs.readFile(path.join(this.runsDir, name), "utf8"));
      if (doc.coordination) continue;
      const current = this.runFileName(doc.runId);
      if (current !== name && runs.has(current)) continue;
      for (const writer of Object.values(doc.activeWriters)) {
        const { conflictDomain, callKey } = writer;
        const hash = legacyFileKeyHash(conflictDomain);
        if (!hash || !buckets.has(hash + ".json")) continue;
        let row = rows.get(conflictDomain);
        if (!row) {
          row = { schemaVersion: 1, conflictDomain, writers: dictionary() };
          rows.set(conflictDomain, row);
        }
        row.writers[writerKey(doc.runId, callKey)] = writer;
      }
    }
    // Replace stale exact copies as well, including those now empty.
    for (const name of await readRequiredDirStrict(this.domainsDir)) {
      if (!name.endsWith(".json") || name.includes(".tmp-")) continue;
      const prior = await readListedJsonStrict<DomainWriterIndexDoc>(path.join(this.domainsDir, name));
      const key = prior.conflictDomain;
      if (!buckets.has(legacyFileKeyHash(key) + ".json")) continue;
      const row = rows.get(key) ?? { schemaVersion: 1 as const, conflictDomain: key, writers: dictionary<DurableActiveWriterEntry>() };
      rows.set(key, { ...row, lastAppliedTxSeq: Math.max(row.lastAppliedTxSeq ?? 0, prior.lastAppliedTxSeq ?? 0) });
    }
    await this.commitMarkerLocked({ runUpdates: [], domainUpdates: [...rows.values()].map(doc =>
      ({ doc, domainFileName: path.basename(this.domainFilePath(doc.conflictDomain)) })) });
    for (const name of buckets) await fs.unlink(path.join(this.domainsDir, name));
  }

  private async readDomainIndex(conflictDomain: string): Promise<DomainWriterIndexDoc> {
    const legacy = legacyFileKeyHash(conflictDomain);
    if (legacy && await readJsonIfExists(path.join(this.domainsDir, legacy + ".json")))
      await this.repairDomains(new Set([legacy + ".json"]));
    const existing = await readJsonIfExists<DomainWriterIndexDoc>(this.domainFilePath(conflictDomain));
    if (existing) {
      if (existing.schemaVersion !== 1 || existing.conflictDomain !== conflictDomain)
        throw new Error("Ambiguous writer domain index.");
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

  private async changedRunnableIndex(docs: readonly PersistedRunDoc[]): Promise<RunnableIndexDoc | undefined> {
    let index: RunnableIndexDoc | undefined;
    let changed = false;
    for (const doc of docs) {
      if (doc.coordination) continue;
      index ??= await this.readRunnableIndex();
      const prior = index.runs[doc.runId];
      this.updateRunnableIndexEntry(index, doc);
      changed ||= JSON.stringify(prior) !== JSON.stringify(index.runs[doc.runId]);
    }
    return changed ? index : undefined;
  }

  private updateRunnableIndexEntry(index: RunnableIndexDoc, doc: PersistedRunDoc): void {
    if (doc.coordination) return;
    if (doc.closed || !isRunReady(doc)) {
      delete index.runs[doc.runId];
      return;
    }

    const waitingFor = doc.parked ? waitingChildren(doc.parkedState) : [];
    index.runs[doc.runId] = {
      runId: doc.runId, runnableAt: runnableAt(doc), ...(waitingFor.length ? { waitingFor } : {}),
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
  for (const callKey of Object.keys(prevWriters)) {
    const prev = prevWriters[callKey];
    if (prev?.conflictDomain === domainDoc.conflictDomain) {
      delete domainDoc.writers[writerKey(runId, callKey)];
      const legacy = `${runId}::${callKey}`;
      if (domainDoc.writers[legacy]?.runId === runId && domainDoc.writers[legacy]?.callKey === callKey)
        delete domainDoc.writers[legacy];
    }
  }
  for (const [callKey, next] of Object.entries(nextWriters)) {
    if (next.conflictDomain === domainDoc.conflictDomain) {
      domainDoc.writers[writerKey(runId, callKey)] = next;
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

async function readJsonIfExists<T>(filePath: string, parse: (raw: string) => T = JSON.parse): Promise<T | undefined> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= STRICT_IO_RETRY_DELAYS_MS.length; attempt++) {
    try {
      const raw = await fs.readFile(filePath, "utf8");
      return parse(raw);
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

function atomicWriteJson(targetPath: string, value: unknown): Promise<void> {
  return atomicWriteText(targetPath, JSON.stringify(value));
}

async function atomicWriteText(targetPath: string, serialized: string): Promise<void> {
  const tmpPath = `${targetPath}.tmp-${process.pid}-${crypto.randomUUID()}`;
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
