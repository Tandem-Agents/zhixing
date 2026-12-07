import crypto from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as net from "node:net";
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
  readonly count: number;
}

const DEFAULT_MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_ARTIFACT_COUNT = 1024;
const DEFAULT_MAX_TOTAL_BYTES = 512 * 1024 * 1024;
const DEFAULT_RETENTION_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
const DEFAULT_STALE_LOCK_MS = 30_000;
const SPILL_ID_PREFIX = "sha256-";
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
    const next = (this.pinCounts.get(spillId) ?? 0) + 1;
    this.pinCounts.set(spillId, next);
    this.syncPinFile(sha256, next);
  }

  /** Release one reader pin for `spillId`. */
  unpin(spillId: string): void {
    const sha256 = parseSpillSha256(spillId);
    const next = (this.pinCounts.get(spillId) ?? 0) - 1;
    if (next <= 0) {
      this.pinCounts.delete(spillId);
      this.syncPinFile(sha256, 0);
    } else {
      this.pinCounts.set(spillId, next);
      this.syncPinFile(sha256, next);
    }
  }

  isPinned(spillId: string): boolean {
    if ((this.pinCounts.get(spillId) ?? 0) > 0) return true;
    const sha256 = parseSpillSha256(spillId);
    return this.isPinnedOnDiskSync(sha256);
  }

  async openSpillStream(): Promise<ArtifactSpillStreamWriter> {
    await this.ensureDirs();
    const tmpPath = path.join(
      this.tmpDir,
      `spill-${process.pid}-${threadId}-${crypto.randomUUID()}.part`,
    );
    const tmpNormKey = normalizeFilesystemPathKey(tmpPath);
    activeInCurrentThreadTmpFiles.add(tmpNormKey);
    // Bind the OS-kernel liveness endpoint (Windows named pipe / POSIX Unix domain socket)
    // STRICTLY BEFORE creating the `.part` file on disk so there is ZERO window where another
    // thread/process scanning `tmpDir` can observe `.part` before its liveness endpoint is live!
    const livenessEndpoint = getStreamLivenessEndpoint(tmpPath, tmpNormKey);
    const livenessServer = net.createServer((sock) => {
      sock.destroy();
    });
    livenessServer.unref();
    try {
      await new Promise<void>((resolve, reject) => {
        const onErr = (err: Error): void => {
          livenessServer.off("listening", onListen);
          reject(err);
        };
        const onListen = (): void => {
          livenessServer.off("error", onErr);
          resolve();
        };
        livenessServer.once("error", onErr);
        livenessServer.once("listening", onListen);
        livenessServer.listen(livenessEndpoint);
      });
    } catch (err) {
      activeInCurrentThreadTmpFiles.delete(tmpNormKey);
      throw err;
    }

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
            await this.withSharedLock(async () => {
              if (failed) throw failed;
              if (closed) {
                throw new Error("Cannot write to a closed ArtifactSpillStreamWriter.");
              }
              const nextTotal = writtenBytes + chunk.byteLength;
              if (nextTotal > this.maxArtifactBytes) {
                throw new ArtifactLimitExceededError(
                  "max_artifact_bytes",
                  this.maxArtifactBytes,
                  nextTotal,
                );
              }
              if (nextTotal > this.maxTotalBytes) {
                throw new ArtifactLimitExceededError(
                  "max_total_bytes",
                  this.maxTotalBytes,
                  nextTotal,
                );
              }
              const now = Date.now();
              const index = await this.readIndex();
              let publishedBytes = Object.values(index.entries).reduce(
                (sum, e) => sum + e.totalBytes,
                0,
              );
              const otherInFlightBytes = await this.sweepAndMeasureInFlightTmpBytesLocked(
                now,
                tmpNormKey,
              );
              let projectedTotal = publishedBytes + otherInFlightBytes + nextTotal;
              if (projectedTotal > this.maxTotalBytes) {
                const evictedShas: string[] = [];
                for (const entry of Object.values(index.entries)) {
                  if (this.isPinned(entry.spillId)) continue;
                  if (now - entry.lastAccessAtMs >= this.retentionTtlMs) {
                    delete index.entries[entry.spillId];
                    evictedShas.push(entry.sha256);
                  }
                }
                if (evictedShas.length > 0) {
                  for (const sha of evictedShas) {
                    await fs.unlink(this.blobPath(sha)).catch(() => undefined);
                  }
                  await this.writeIndex(index);
                  publishedBytes = Object.values(index.entries).reduce(
                    (sum, e) => sum + e.totalBytes,
                    0,
                  );
                  projectedTotal = publishedBytes + otherInFlightBytes + nextTotal;
                }
              }
              if (projectedTotal > this.maxTotalBytes) {
                throw new ArtifactLimitExceededError(
                  "max_total_bytes",
                  this.maxTotalBytes,
                  projectedTotal,
                );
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
          if (writtenBytes > this.maxArtifactBytes) {
            await cleanupTmp();
            throw new ArtifactLimitExceededError(
              "max_artifact_bytes",
              this.maxArtifactBytes,
              writtenBytes,
            );
          }
          if (writtenBytes > this.maxTotalBytes) {
            await cleanupTmp();
            throw new ArtifactLimitExceededError(
              "max_total_bytes",
              this.maxTotalBytes,
              writtenBytes,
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
    if (input.totalBytes > this.maxArtifactBytes) {
      throw new ArtifactLimitExceededError(
        "max_artifact_bytes",
        this.maxArtifactBytes,
        input.totalBytes,
      );
    }
    if (input.totalBytes > this.maxTotalBytes) {
      throw new ArtifactLimitExceededError(
        "max_total_bytes",
        this.maxTotalBytes,
        input.totalBytes,
      );
    }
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
    this.pin(spillId);
    try {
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
      this.unpin(spillId);
    }
  }

  async prune(nowMs = Date.now()): Promise<{ readonly removedIds: readonly string[] }> {
    return this.withSharedLock(async () => {
      await this.ensureDirs();
      await this.sweepAndMeasureInFlightTmpBytesLocked(nowMs);
      const index = await this.readIndex();
      const removedIds: string[] = [];

      for (const entry of Object.values(index.entries)) {
        if (this.isPinned(entry.spillId)) continue;
        if (nowMs - entry.lastAccessAtMs >= this.retentionTtlMs) {
          await fs.unlink(this.blobPath(entry.sha256)).catch(() => undefined);
          delete index.entries[entry.spillId];
          removedIds.push(entry.spillId);
        }
      }

      if (removedIds.length > 0) {
        await this.writeIndex(index);
      }
      return { removedIds };
    });
  }

  private async publishBlobFromTmp(input: {
    readonly tmpPath: string;
    readonly tmpNormKey: string;
    readonly sha256: string;
    readonly totalBytes: number;
    readonly inlineBytes: number;
  }): Promise<ArtifactSpillRef> {
    const spillId = `${SPILL_ID_PREFIX}${input.sha256}`;
    return this.withSharedLock(async () => {
      await this.ensureDirs();
      const index = await this.readIndex();
      const now = Date.now();
      const existing = index.entries[spillId];
      const finalBlobPath = this.blobPath(input.sha256);

      if (existing) {
        existing.lastAccessAtMs = now;
        await fs.unlink(input.tmpPath).catch(() => undefined);
        await this.writeIndex(index);
        return {
          spillId,
          sha256: input.sha256,
          totalBytes: input.totalBytes,
          inlineBytes: input.inlineBytes,
        };
      }

      const otherInFlightBytes = await this.sweepAndMeasureInFlightTmpBytesLocked(
        now,
        input.tmpNormKey,
      );
      const toUnlink: string[] = [];
      for (const entry of Object.values(index.entries)) {
        if (this.isPinned(entry.spillId)) continue;
        if (now - entry.lastAccessAtMs >= this.retentionTtlMs) {
          delete index.entries[entry.spillId];
          toUnlink.push(entry.sha256);
        }
      }

      const remainingCount = Object.keys(index.entries).length;
      const remainingBytes = Object.values(index.entries).reduce((sum, e) => sum + e.totalBytes, 0);

      if (remainingCount + 1 > this.maxArtifactCount) {
        throw new ArtifactLimitExceededError(
          "max_artifact_count",
          this.maxArtifactCount,
          remainingCount + 1,
        );
      }
      if (remainingBytes + otherInFlightBytes + input.totalBytes > this.maxTotalBytes) {
        throw new ArtifactLimitExceededError(
          "max_total_bytes",
          this.maxTotalBytes,
          remainingBytes + otherInFlightBytes + input.totalBytes,
        );
      }

      for (const oldSha of toUnlink) {
        if (oldSha !== input.sha256) {
          await fs.unlink(this.blobPath(oldSha)).catch(() => undefined);
        }
      }

      await atomicRenameWithRetry(input.tmpPath, finalBlobPath);
      index.entries[spillId] = {
        spillId,
        sha256: input.sha256,
        totalBytes: input.totalBytes,
        createdAtMs: now,
        lastAccessAtMs: now,
      };
      await this.writeIndex(index);

      return {
        spillId,
        sha256: input.sha256,
        totalBytes: input.totalBytes,
        inlineBytes: input.inlineBytes,
      };
    });
  }

  private async sweepAndMeasureInFlightTmpBytesLocked(
    nowMs: number,
    excludeNormKey?: string,
  ): Promise<number> {
    let files: string[];
    try {
      files = await fs.readdir(this.tmpDir);
    } catch {
      return 0;
    }
    let totalInFlight = 0;
    for (const file of files) {
      if (!file.endsWith(".part")) continue;
      const fullPath = path.join(this.tmpDir, file);
      const normKey = normalizeFilesystemPathKey(fullPath);
      const threadTagged = /^spill-(\d+)-(\d+)-.+\.part$/u.exec(file);
      if (threadTagged) {
        const ownerPid = Number(threadTagged[1]);
        const alive = await isStreamEndpointAlive(fullPath, normKey, ownerPid);
        if (!alive) {
          await fs.unlink(fullPath).catch(() => undefined);
          if (process.platform !== "win32") {
            await fs.unlink(getStreamLivenessEndpoint(fullPath, normKey)).catch(() => undefined);
          }
          continue;
        }
      } else {
        const stUnknown = await fs.stat(fullPath).catch(() => undefined);
        if (!stUnknown) continue;
        if (nowMs - stUnknown.mtimeMs >= this.staleLockAgeMs) {
          await fs.unlink(fullPath).catch(() => undefined);
          continue;
        }
      }
      if (excludeNormKey && normKey === excludeNormKey) {
        continue;
      }
      const st = await fs.stat(fullPath).catch(() => undefined);
      if (st) {
        totalInFlight += st.size;
      }
    }
    return totalInFlight;
  }

  private pinFilePath(sha256: string): string {
    return path.join(this.pinsDir, `${sha256}.${this.holderId}.pin.json`);
  }

  private syncPinFile(sha256: string, count: number): void {
    const filePath = this.pinFilePath(sha256);
    if (count <= 0) {
      try {
        fsSync.unlinkSync(filePath);
      } catch {
        // already removed
      }
      return;
    }
    fsSync.mkdirSync(this.pinsDir, { recursive: true });
    const tmpPath = `${filePath}.tmp-${process.pid}-${crypto.randomUUID()}`;
    const doc: PersistedPinDoc = { pid: process.pid, count };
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
    } catch {
      return false;
    }
    const prefix = `${sha256}.`;
    for (const file of files) {
      if (!file.startsWith(prefix) || !file.endsWith(".pin.json")) continue;
      const fullPath = path.join(this.pinsDir, file);
      try {
        const raw = fsSync.readFileSync(fullPath, "utf8");
        const parsed = JSON.parse(raw) as Partial<PersistedPinDoc>;
        if (typeof parsed.count === "number" && parsed.count > 0 && typeof parsed.pid === "number") {
          if (parsed.pid === process.pid || isOsProcessAlive(parsed.pid)) {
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
      if (parsed && parsed.schemaVersion === 1 && parsed.entries) {
        return parsed;
      }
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

function parseSpillSha256(spillId: string): string {
  const sha = spillId.startsWith(SPILL_ID_PREFIX) ? spillId.slice(SPILL_ID_PREFIX.length) : spillId;
  if (!/^[a-f0-9]{64}$/u.test(sha)) {
    throw new Error(`Invalid content-addressed spillId "${spillId}".`);
  }
  return sha;
}

function getStreamLivenessEndpoint(_tmpPath: string, tmpNormKey: string): string {
  const digest = crypto.createHash("sha256").update(tmpNormKey, "utf8").digest("hex");
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\zhixing-spill-${digest.slice(0, 32)}`;
  }
  return `/tmp/zx-spill-${digest.slice(0, 32)}.sock`;
}

async function isStreamEndpointAlive(
  tmpPath: string,
  tmpNormKey: string,
  ownerPid?: number,
): Promise<boolean> {
  if (activeInCurrentThreadTmpFiles.has(tmpNormKey)) {
    return true;
  }
  if (ownerPid !== undefined && ownerPid !== process.pid && !isOsProcessAlive(ownerPid)) {
    return false;
  }
  const endpoint = getStreamLivenessEndpoint(tmpPath, tmpNormKey);
  if (process.platform === "win32") {
    const probe = net.createServer();
    try {
      await new Promise<void>((resolve, reject) => {
        const onErr = (err: Error): void => {
          probe.off("listening", onListen);
          reject(err);
        };
        const onListen = (): void => {
          probe.off("error", onErr);
          resolve();
        };
        probe.once("error", onErr);
        probe.once("listening", onListen);
        probe.listen(endpoint);
      });
      await new Promise<void>((resolve) => probe.close(() => resolve()));
      return false;
    } catch {
      try {
        probe.close();
      } catch {
        // ignore
      }
      return true;
    }
  }
  return await new Promise<boolean>((resolve) => {
    let settled = false;
    const done = (alive: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(alive);
    };
    const socket = net.connect(endpoint);
    const timer = setTimeout(() => {
      done(ownerPid === undefined || ownerPid === process.pid || isOsProcessAlive(ownerPid));
    }, 80);
    timer.unref?.();
    socket.once("connect", () => done(true));
    socket.once("error", (err) => {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ECONNREFUSED" || code === "ENOENT") {
        void fs.unlink(endpoint).catch(() => undefined);
        done(false);
        return;
      }
      done(true);
    });
  });
}
