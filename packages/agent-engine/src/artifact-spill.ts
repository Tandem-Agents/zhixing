import crypto from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import { currentWorkerKey, holderMayBeAlive, listenForOwner, ownerEndpoint, ownerMayBeAlive } from "./owner-liveness.js";
import * as path from "node:path";
import { threadId } from "node:worker_threads";
import {
  ArtifactLimitExceededError,
  type ArtifactSpillPort,
  type ArtifactSpillRef,
  type ArtifactSpillStreamWriter,
} from "./contracts.js";
import {
  atomicRenameWithRetry,
  atomicWriteJsonFile,
  isOsProcessAlive,
  normalizeFilesystemPathKey,
  withCrossProcessFileLock,
} from "./file-lock.js";

export interface FileArtifactSpillStoreOptions {
  /** Root directory where content-addressed spill blobs and index metadata live. */
  readonly rootDir: string;
  /** Maximum bytes permitted for a single spilled artifact (default 64 MiB). */
  readonly maxArtifactBytes?: number;
  /** Maximum number of stored spilled artifacts (default 1024). */
  readonly maxArtifactCount?: number;
  /** Maximum cumulative bytes across all stored spilled artifacts (default 512 MiB). */
  readonly maxTotalBytes?: number;
  /** Retention TTL (ms) before unpinned artifacts become eligible for pruning (default 24h). */
  readonly retentionTtlMs?: number;
  /** Maximum wait (ms) to acquire shared cross-process lockfile (default 10_000). */
  readonly lockAcquireTimeoutMs?: number;
  /** Threshold (ms) before an unreadable/corrupt lockfile without a live PID is reclaimed (default 30_000). */
  readonly staleLockAgeMs?: number;
}

interface SpillMetaEntry {
  readonly spillId: string;
  readonly sha256: string;
  readonly totalBytes: number;
  createdAtMs: number;
  lastAccessAtMs: number;
}

interface SpillIndexDoc {
  readonly schemaVersion: 1;
  readonly entries: Record<string, SpillMetaEntry>;
}

interface PersistedPinDoc {
  readonly pid: number;
  readonly workerKey?: string;
  readonly count: number;
}

const DEFAULT_MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_ARTIFACT_COUNT = 1024;
const DEFAULT_MAX_TOTAL_BYTES = 512 * 1024 * 1024;
const DEFAULT_RETENTION_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
const DEFAULT_STALE_LOCK_MS = 30_000;
const SPILL_ID_PREFIX = "sha256-";

// A transient deletion error must not recreate a logical reader. A path is
// private to one holder; re-pinning that path cancels its pending handback.
const pendingUnpins = new Map<string, ReturnType<typeof setTimeout>>();
function cancelUnpin(file: string): void {
  clearTimeout(pendingUnpins.get(file));
  pendingUnpins.delete(file);
}

function retirePin(file: string, delay = 100): void {
  cancelUnpin(file);
  try {
    fsSync.unlinkSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    const timer = setTimeout(() => {
      if (pendingUnpins.get(file) === timer) retirePin(file, Math.min(30_000, delay * 2));
    }, delay);
    pendingUnpins.set(file, timer.unref());
  }
}
const ACTIVE_TMP_FILES_SYM = Symbol.for("zhixing.artifactSpill.activeTmpFiles");

/** Normalized `.part` paths actively open in the CURRENT JS thread (shared across src/dist loads in this isolate). */
function getActiveInCurrentThreadTmpFiles(): Set<string> {
  const g = globalThis as Record<symbol, unknown>;
  let set = g[ACTIVE_TMP_FILES_SYM] as Set<string> | undefined;
  if (!(set instanceof Set)) {
    set = new Set<string>();
    g[ACTIVE_TMP_FILES_SYM] = set;
  }
  return set;
}
const activeInCurrentThreadTmpFiles = getActiveInCurrentThreadTmpFiles();

/**
 * Content-addressed bounded `ArtifactSpillPort` (§4.2 1.2, 2.3, 3.3):
 *   - Writes streaming chunks to a synced temporary file, enforces strict `maxArtifactBytes`,
 *     `maxArtifactCount`, and `maxTotalBytes` (never widening `maxTotalBytes` to `maxArtifactBytes`),
 *     and atomically publishes `<rootDir>/blobs/<sha256>.bin` BEFORE returning `ArtifactSpillRef`;
 *   - Coordinates publication, capacity accounting, and pruning under the shared ownership-verified
 *     cross-process file lock (0 lost concurrent index entries);
 *   - Persists active reader `pin(spillId)` / `unpin(spillId)` leases under `<rootDir>/pins/`
 *     so ALL instances and processes honor active pins and retention TTL before evicting blobs.
 */
export class FileArtifactSpillStore implements ArtifactSpillPort {
  readonly rootDir: string;
  private readonly holderId: string;
  private readonly blobsDir: string;
  private readonly tmpDir: string;
  private readonly pinsDir: string;
  private readonly indexPath: string;
  private readonly pendingPath: string;
  private readonly lockFilePath: string;
  private readonly maxArtifactBytes: number;
  private readonly maxArtifactCount: number;
  private readonly maxTotalBytes: number;
  private readonly retentionTtlMs: number;
  private readonly lockAcquireTimeoutMs: number;
  private readonly staleLockAgeMs: number;
  private readonly pinCounts = new Map<string, number>();

  constructor(options: FileArtifactSpillStoreOptions) {
    this.rootDir = path.resolve(options.rootDir);
    this.holderId = `${process.pid}-${crypto.randomUUID()}`;
    this.blobsDir = path.join(this.rootDir, "blobs");
    this.tmpDir = path.join(this.rootDir, "tmp");
    this.pinsDir = path.join(this.rootDir, "pins");
    this.indexPath = path.join(this.rootDir, "index.json");
    this.pendingPath = path.join(this.tmpDir, "pending");
    this.lockFilePath = path.join(this.rootDir, "spill.lock");
    this.maxArtifactBytes = Math.max(
      1,
      Math.floor(options.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES),
    );
    this.maxArtifactCount = Math.max(
      1,
      Math.floor(options.maxArtifactCount ?? DEFAULT_MAX_ARTIFACT_COUNT),
    );
    this.maxTotalBytes = Math.max(
      1,
      Math.floor(options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES),
    );
    this.retentionTtlMs = Math.max(
      0,
      Math.floor(options.retentionTtlMs ?? DEFAULT_RETENTION_TTL_MS),
    );
    this.lockAcquireTimeoutMs = Math.max(
      100,
      options.lockAcquireTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS,
    );
    this.staleLockAgeMs = Math.max(1_000, options.staleLockAgeMs ?? DEFAULT_STALE_LOCK_MS);
  }

  /** Pin an artifact across ALL instances/processes sharing `rootDir` so `prune()` never deletes it. */
  pin(spillId: string): void {
    const sha256 = parseSpillSha256(spillId);
    const next = (this.pinCounts.get(sha256) ?? 0) + 1;
    if (next === 1) this.publishPin(sha256);
    this.pinCounts.set(sha256, next);
  }

  /** Release one reader pin for `spillId`. */
  unpin(spillId: string): void {
    const sha256 = parseSpillSha256(spillId);
    const next = (this.pinCounts.get(sha256) ?? 0) - 1;
    if (next < 0) return;
    if (next === 0) {
      this.pinCounts.delete(sha256);
      retirePin(this.pinFilePath(sha256));
    } else this.pinCounts.set(sha256, next);
  }

  isPinned(spillId: string): boolean {
    const sha256 = parseSpillSha256(spillId);
    return (this.pinCounts.get(sha256) ?? 0) > 0 || this.isPinnedOnDiskSync(sha256);
  }

  async openSpillStream(): Promise<ArtifactSpillStreamWriter> {
    await this.ensureDirs();
    const tmpPath = path.join(
      this.tmpDir,
      `spill-${process.pid}-${threadId}-${crypto.randomUUID()}.part`,
    );
    const tmpNormKey = normalizeFilesystemPathKey(tmpPath);
    // Bind the OS-kernel liveness endpoint (Windows named pipe / POSIX Unix domain socket)
    // STRICTLY BEFORE creating the `.part` file on disk so there is ZERO window where another
    // thread/process scanning `tmpDir` can observe `.part` before its liveness endpoint is live!
    const livenessEndpoint = ownerEndpoint(tmpNormKey);
    const livenessServer = listenForOwner(tmpNormKey);
    activeInCurrentThreadTmpFiles.add(tmpNormKey);

    let fh: fs.FileHandle;
    try {
      fh = await fs.open(tmpPath, "w");
    } catch (err) {
      activeInCurrentThreadTmpFiles.delete(tmpNormKey);
      try {
        livenessServer.close();
      } catch {
        // ignore
      }
      if (process.platform !== "win32") {
        await fs.unlink(livenessEndpoint).catch(() => undefined);
      }
      throw err;
    }
    const hasher = crypto.createHash("sha256");
    let writtenBytes = 0;
    let closed = false;
    let failed: Error | undefined;
    let streamQueue: Promise<void> = Promise.resolve();
    let livenessClosed = false;

    const closeLivenessEndpointSync = (): void => {
      if (livenessClosed) return;
      livenessClosed = true;
      try {
        livenessServer.close();
      } catch {
        // ignore
      }
      if (process.platform !== "win32") {
        try {
          fsSync.unlinkSync(livenessEndpoint);
        } catch {
          // ignore
        }
      }
    };

    const onThreadExitSyncCleanup = (): void => {
      if (closed) return;
      closed = true;
      closeLivenessEndpointSync();
      activeInCurrentThreadTmpFiles.delete(tmpNormKey);
      try {
        fsSync.unlinkSync(tmpPath);
      } catch {
        // ignore
      }
    };
    process.once("exit", onThreadExitSyncCleanup);

    const stopStreamLiveness = (): void => {
      closeLivenessEndpointSync();
      process.off("exit", onThreadExitSyncCleanup);
      activeInCurrentThreadTmpFiles.delete(tmpNormKey);
    };

    const enqueueStreamOp = <T>(op: () => Promise<T>): Promise<T> => {
      const next = streamQueue.then(op, op);
      streamQueue = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    };

    const cleanupTmp = async (): Promise<void> => {
      stopStreamLiveness();
      if (!closed) {
        closed = true;
        await fh.close().catch(() => undefined);
      }
      await fs.unlink(tmpPath).catch(() => undefined);
    };

    return {
      write: (chunk: Uint8Array): Promise<void> =>
        enqueueStreamOp(async () => {
          if (failed) throw failed;
          if (closed) throw new Error("Cannot write to a closed ArtifactSpillStreamWriter.");
          if (chunk.byteLength === 0) return;
          try {
            const nextTotal = writtenBytes + chunk.byteLength;
            this.checkSize(nextTotal);
            await this.withSharedLock(async () => {
              const now = Date.now();
              const { index, inFlightBytes } = await this.inventoryLocked(
                now, writtenBytes === 0, tmpNormKey,
              );
              const requested = inFlightBytes + nextTotal;
              if (publishedBytes(index) + requested > this.maxTotalBytes) {
                await this.evictLocked(index, now);
                this.checkTotal(publishedBytes(index) + requested);
              }

              let offset = 0;
              while (offset < chunk.byteLength) {
                const { bytesWritten } = await fh.write(chunk, offset, chunk.byteLength - offset);
                if (!Number.isInteger(bytesWritten) || bytesWritten <= 0) {
                  throw new Error(
                    `Short/zero write to artifact spill stream "${tmpPath}" at offset ${offset}/${chunk.byteLength}.`,
                  );
                }
                offset += bytesWritten;
              }
              hasher.update(chunk);
              writtenBytes = nextTotal;
            });
          } catch (err) {
            failed = err instanceof Error ? err : new Error(String(err));
            await cleanupTmp();
            throw failed;
          }
        }),

      abort: (): Promise<void> =>
        enqueueStreamOp(async () => {
          await cleanupTmp();
        }),

      finish: (meta): Promise<ArtifactSpillRef> =>
        enqueueStreamOp(async () => {
          if (failed) throw failed;
          if (closed) throw new Error("ArtifactSpillStreamWriter already closed.");
          const computedSha256 = hasher.digest("hex");
          if (writtenBytes !== meta.totalBytes || computedSha256 !== meta.sha256) {
            await cleanupTmp();
            throw new Error(
              `Artifact spill integrity mismatch: expected (${meta.totalBytes}B, ${meta.sha256}), wrote (${writtenBytes}B, ${computedSha256}).`,
            );
          }
          try {
            await fh.sync();
            closed = true;
            await fh.close();
            const published = await this.publishBlobFromTmp({
              tmpPath,
              tmpNormKey,
              sha256: computedSha256,
              totalBytes: writtenBytes,
              inlineBytes: meta.inlineBytes,
            });
            stopStreamLiveness();
            return published;
          } catch (err) {
            await cleanupTmp();
            throw err;
          }
        }),
    };
  }

  async writeSpill(input: {
    readonly chunks: readonly Uint8Array[];
    readonly totalBytes: number;
    readonly sha256: string;
  }): Promise<ArtifactSpillRef> {
    this.checkSize(input.totalBytes);
    const writer = await this.openSpillStream();
    try {
      for (const chunk of input.chunks) {
        await writer.write(chunk);
      }
      return await writer.finish({
        totalBytes: input.totalBytes,
        sha256: input.sha256,
        inlineBytes: 0,
      });
    } catch (err) {
      await writer.abort?.();
      throw err;
    }
  }

  async readPage(spillId: string, offset: number, limit: number): Promise<Uint8Array> {
    const sha256 = parseSpillSha256(spillId);
    const blobPath = this.blobPath(sha256);
    const safeOffset = Math.max(0, Math.floor(offset));
    const safeLimit = Math.max(0, Math.floor(limit));
    if (safeLimit === 0) {
      return new Uint8Array(0);
    }
    let pinned = false;
    try {
      await this.withSharedLock(async () => {
        const index = await this.readIndex();
        if (!index.entries[`${SPILL_ID_PREFIX}${sha256}`]) {
          throw Object.assign(new Error(`No published artifact "${spillId}".`), { code: "ENOENT" });
        }
        this.pin(spillId);
        pinned = true;
      });
      const fh = await fs.open(blobPath, "r");
      try {
        const st = await fh.stat();
        if (safeOffset >= st.size) {
          return new Uint8Array(0);
        }
        const toRead = Math.min(safeLimit, st.size - safeOffset);
        const buf = Buffer.allocUnsafe(toRead);
        const { bytesRead } = await fh.read(buf, 0, toRead, safeOffset);
        return new Uint8Array(buf.buffer, buf.byteOffset, bytesRead);
      } finally {
        await fh.close();
      }
    } finally {
      if (pinned) this.unpin(spillId);
    }
  }

  async prune(nowMs = Date.now()): Promise<{ readonly removedIds: readonly string[] }> {
    return this.withSharedLock(async () => {
      const { index } = await this.inventoryLocked(nowMs, true);
      return { removedIds: await this.evictLocked(index, nowMs) };
    });
  }

  private checkSize(bytes: number): void {
    if (bytes > this.maxArtifactBytes) {
      throw new ArtifactLimitExceededError("max_artifact_bytes", this.maxArtifactBytes, bytes);
    }
    this.checkTotal(bytes);
  }

  private checkTotal(bytes: number): void {
    if (bytes > this.maxTotalBytes) {
      throw new ArtifactLimitExceededError("max_total_bytes", this.maxTotalBytes, bytes);
    }
  }

  private async publishBlobFromTmp(input: {
    readonly tmpPath: string;
    readonly tmpNormKey: string;
    readonly sha256: string;
    readonly totalBytes: number;
    readonly inlineBytes: number;
  }): Promise<ArtifactSpillRef> {
    const { sha256, totalBytes, inlineBytes } = input;
    const spillId = `${SPILL_ID_PREFIX}${sha256}`;
    return this.withSharedLock(async () => {
      const now = Date.now();
      const { index, inFlightBytes } = await this.inventoryLocked(now, true, input.tmpNormKey);
      const existing = index.entries[spillId];
      if (existing) {
        if (existing.totalBytes !== totalBytes) throw new Error("Artifact size mismatch.");
        existing.lastAccessAtMs = now;
        await fs.unlink(input.tmpPath);
        await this.writeIndex(index);
      } else {
        await this.evictLocked(index, now);
        const count = Object.keys(index.entries).length + 1;
        if (count > this.maxArtifactCount) {
          throw new ArtifactLimitExceededError("max_artifact_count", this.maxArtifactCount, count);
        }
        this.checkTotal(publishedBytes(index) + inFlightBytes + totalBytes);
        await this.changeBlobsLocked(async () => {
          await atomicRenameWithRetry(input.tmpPath, this.blobPath(sha256));
          index.entries[spillId] = {
            spillId, sha256, totalBytes, createdAtMs: now, lastAccessAtMs: now,
          };
          await this.writeIndex(index);
        });
      }
      return { spillId, sha256, totalBytes, inlineBytes };
    });
  }

  /** Under spill.lock, a leftover marker means a peer may have died between blob and
   * index changes. Even an already open stream must repair that gap before growing. */
  private async changeBlobsLocked(change: () => Promise<void>): Promise<void> {
    await fs.writeFile(this.pendingPath, "", { flush: true });
    await change();
    await fs.unlink(this.pendingPath);
  }

  private async evictLocked(index: SpillIndexDoc, now: number): Promise<string[]> {
    const expired = Object.values(index.entries).filter(
      (entry) => now - entry.lastAccessAtMs >= this.retentionTtlMs && !this.isPinned(entry.spillId),
    );
    if (!expired.length) return [];
    const removed: string[] = [];
    await this.changeBlobsLocked(async () => {
      for (const entry of expired) delete index.entries[entry.spillId];
      await this.writeIndex(index);
      for (const entry of expired) {
        // A synchronous pin can arrive while the replacement index is being synced.
        if (this.isPinned(entry.spillId)) {
          index.entries[entry.spillId] = entry;
        } else {
          await unlinkIfPresent(this.blobPath(entry.sha256));
          removed.push(entry.spillId);
        }
      }
      if (removed.length < expired.length) await this.writeIndex(index);
    });
    return removed;
  }

  private async inventoryLocked(
    nowMs: number,
    reconcile: boolean,
    excludeNormKey?: string,
  ): Promise<{ index: SpillIndexDoc; inFlightBytes: number }> {
    const files = await fs.readdir(this.tmpDir);
    const index = await this.readIndex();
    const interrupted = files.includes(path.basename(this.pendingPath));
    if (reconcile || interrupted) {
      await this.reconcileBlobsLocked(index);
      if (interrupted) await fs.unlink(this.pendingPath);
    }
    let inFlightBytes = 0;
    for (const file of files) {
      if (!file.endsWith(".part")) continue;
      const fullPath = path.join(this.tmpDir, file);
      const normKey = normalizeFilesystemPathKey(fullPath);
      if (normKey === excludeNormKey) continue;
      const st = await statIfPresent(fullPath);
      if (!st) continue;
      const threadTagged = /^spill-(\d+)-(\d+)-.+\.part$/u.exec(file);
      const active = threadTagged
        ? activeInCurrentThreadTmpFiles.has(normKey) ||
          (isOsProcessAlive(Number(threadTagged[1])) && await ownerMayBeAlive(normKey))
        : nowMs - st.mtimeMs < this.staleLockAgeMs;
      if (active) {
        inFlightBytes += st.size;
      } else {
        await unlinkIfPresent(fullPath);
        if (threadTagged && process.platform !== "win32") {
          await fs.unlink(ownerEndpoint(normKey)).catch(() => undefined);
        }
      }
    }
    return { index, inFlightBytes };
  }

  /** The index is the publication boundary. Discard missing entries and reclaim
   * unpublished/retired blobs unless a reader still owns one. Never ignore a failed unlink. */
  private async reconcileBlobsLocked(index: SpillIndexDoc): Promise<void> {
    let changed = false;
    const missing = new Set(Object.keys(index.entries));
    for await (const file of await fs.opendir(this.blobsDir)) {
      const sha256 = /^([a-f0-9]{64})\.bin$/u.exec(file.name)?.[1];
      if (!sha256) continue;
      if (!file.isFile()) throw new Error(`Expected a regular blob for ${sha256}.`);
      const spillId = `${SPILL_ID_PREFIX}${sha256}`;
      const blob = this.blobPath(sha256);
      const entry = index.entries[spillId];
      if (!entry && !this.isPinned(spillId)) {
        await unlinkIfPresent(blob);
        continue;
      }
      const st = await fs.stat(blob);
      if (!entry) {
        index.entries[spillId] = {
          spillId, sha256, totalBytes: st.size, createdAtMs: st.mtimeMs, lastAccessAtMs: st.mtimeMs,
        };
        changed = true;
      } else if (entry.totalBytes !== st.size || entry.sha256 !== sha256 || entry.spillId !== spillId) {
        throw new Error(`Invalid published artifact "${spillId}".`);
      }
      missing.delete(spillId);
    }
    for (const id of missing) delete index.entries[id];
    if (changed || missing.size) await this.writeIndex(index);
  }

  private pinFilePath(sha256: string): string {
    return path.join(this.pinsDir, `${sha256}.${this.holderId}.pin.json`);
  }

  private publishPin(sha256: string): void {
    const filePath = this.pinFilePath(sha256);
    if (pendingUnpins.has(filePath) && fsSync.existsSync(filePath)) {
      cancelUnpin(filePath);
      return;
    }
    cancelUnpin(filePath);
    fsSync.mkdirSync(this.pinsDir, { recursive: true });
    const tmpPath = `${filePath}.tmp-${process.pid}-${crypto.randomUUID()}`;
    const doc: PersistedPinDoc = { pid: process.pid, workerKey: currentWorkerKey(), count: 1 };
    fsSync.writeFileSync(tmpPath, JSON.stringify(doc), "utf8");
    try {
      fsSync.renameSync(tmpPath, filePath);
    } catch {
      fsSync.writeFileSync(filePath, JSON.stringify(doc), "utf8");
      try {
        fsSync.unlinkSync(tmpPath);
      } catch {
        // ignore
      }
    }
  }

  private isPinnedOnDiskSync(sha256: string): boolean {
    let files: string[];
    try {
      files = fsSync.readdirSync(this.pinsDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw err;
    }
    const prefix = `${sha256}.`;
    for (const file of files) {
      if (!file.startsWith(prefix) || !file.endsWith(".pin.json")) continue;
      const fullPath = path.join(this.pinsDir, file);
      if (pendingUnpins.has(fullPath)) {
        retirePin(fullPath);
        if (!pendingUnpins.has(fullPath)) continue;
      }
      try {
        const raw = fsSync.readFileSync(fullPath, "utf8");
        const parsed = JSON.parse(raw) as Partial<PersistedPinDoc>;
        if (typeof parsed.count === "number" && parsed.count > 0 && typeof parsed.pid === "number") {
          if (holderMayBeAlive(parsed.pid, parsed.workerKey)) {
            return true;
          }
          try {
            fsSync.unlinkSync(fullPath);
          } catch {
            // ignore race
          }
        }
      } catch {
        return true;
      }
    }
    return false;
  }

  private blobPath(sha256: string): string {
    return path.join(this.blobsDir, `${sha256}.bin`);
  }

  private async ensureDirs(): Promise<void> {
    await fs.mkdir(this.blobsDir, { recursive: true });
    await fs.mkdir(this.tmpDir, { recursive: true });
    await fs.mkdir(this.pinsDir, { recursive: true });
  }

  private async readIndex(): Promise<SpillIndexDoc> {
    try {
      const raw = await fs.readFile(this.indexPath, "utf8");
      const parsed = JSON.parse(raw) as SpillIndexDoc;
      if (parsed?.schemaVersion !== 1 || !parsed.entries ||
          typeof parsed.entries !== "object" || Array.isArray(parsed.entries)) {
        throw new Error("Invalid spill index.");
      }
      return parsed;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }
    return { schemaVersion: 1, entries: {} };
  }

  private async writeIndex(doc: SpillIndexDoc): Promise<void> {
    await atomicWriteJsonFile(this.indexPath, doc);
  }

  private withSharedLock<T>(fn: () => Promise<T>): Promise<T> {
    return withCrossProcessFileLock(
      this.lockFilePath,
      async () => {
        await this.ensureDirs();
        return await fn();
      },
      {
        lockAcquireTimeoutMs: this.lockAcquireTimeoutMs,
        staleLockAgeMs: this.staleLockAgeMs,
        label: "FileArtifactSpillStore",
      },
    );
  }
}

function publishedBytes(index: SpillIndexDoc): number {
  return Object.values(index.entries).reduce((sum, entry) => sum + entry.totalBytes, 0);
}

async function unlinkIfPresent(file: string): Promise<void> {
  try {
    await fs.unlink(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

async function statIfPresent(file: string): Promise<fsSync.Stats | undefined> {
  try {
    return await fs.stat(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return undefined;
  }
}

function parseSpillSha256(spillId: string): string {
  const sha = spillId.startsWith(SPILL_ID_PREFIX) ? spillId.slice(SPILL_ID_PREFIX.length) : spillId;
  if (!/^[a-f0-9]{64}$/u.test(sha)) {
    throw new Error(`Invalid content-addressed spillId "${spillId}".`);
  }
  return sha;
}

