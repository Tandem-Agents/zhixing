import crypto from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";

export const WINDOWS_RENAME_RETRY_DELAYS_MS = [5, 10, 20, 40, 80] as const;

export interface CrossProcessFileLockOptions {
  readonly lockAcquireTimeoutMs?: number;
  readonly staleLockAgeMs?: number;
  readonly label?: string;
}

export interface CrossProcessFileLockHandle {
  readonly release: () => Promise<void>;
  readonly setAuxPid: (auxPid: number | undefined) => Promise<void>;
}

const DEFAULT_LOCK_ACQUIRE_TIMEOUT_MS = 10_000;
const DEFAULT_STALE_LOCK_AGE_MS = 30_000;

/** In-process FIFO serialization per normalized lockfile path. */
const inProcessLockQueues = new Map<string, Promise<void>>();
/** In-process FIFO serialization per `.reclaim` mutex path. */
const inProcessReclaimQueues = new Map<string, Promise<void>>();
/** Lock/reclaim tokens already released by THIS host process (for transient EIO/EBUSY handback). */
const releasedOwnLockTokens = new Set<string>();

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isOsProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Resolves a filesystem path to a canonical key using `realpathSync.native` on the path
 * (or on the nearest existing ancestor directory when leaf components do not yet exist),
 * ensuring symlinks, Windows junctions, and pre/post-create paths map to the exact same key.
 */
export function normalizeFilesystemPathKey(targetPath: string): string {
  const abs = path.resolve(targetPath);
  let resolved: string;
  try {
    resolved = fsSync.realpathSync.native(abs);
  } catch {
    const tail: string[] = [];
    let cur = abs;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) {
        resolved = abs;
        break;
      }
      tail.push(path.basename(cur));
      cur = parent;
      try {
        const realAnc = fsSync.realpathSync.native(cur);
        tail.reverse();
        resolved = path.join(realAnc, ...tail);
        break;
      } catch {
        // continue walking upward
      }
    }
  }
  const normalized = resolved.replace(/\\/g, "/");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export async function atomicRenameKeepSrcOnFail(
  src: string,
  dst: string,
  retryDelaysMs: readonly number[] = WINDOWS_RENAME_RETRY_DELAYS_MS,
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(src, dst);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // Windows can hold a newly linked lock beyond the initial 155ms.
      // Retry only this rename, before the helper is allowed to write.
      const delay = retryDelaysMs[attempt] ??
        (process.platform === "win32" && code === "EPERM" && dst.endsWith(".lock")
          ? [160, 320][attempt - retryDelaysMs.length]
          : undefined);
      if (
        (code === "EPERM" || code === "EACCES" || code === "EBUSY" || code === "EIO") &&
        delay !== undefined
      ) {
        await sleepMs(delay);
        continue;
      }
      throw err;
    }
  }
}

export async function atomicRenameWithRetry(
  src: string,
  dst: string,
  retryDelaysMs: readonly number[] = WINDOWS_RENAME_RETRY_DELAYS_MS,
): Promise<void> {
  try {
    await atomicRenameKeepSrcOnFail(src, dst, retryDelaysMs);
  } catch (err) {
    await fs.unlink(src).catch(() => undefined);
    throw err;
  }
}

export async function atomicWriteTextFile(
  filePath: string,
  content: string,
  options?: { readonly sync?: boolean },
): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.tmp-${path.basename(filePath)}-${process.pid}-${crypto.randomUUID()}`,
  );
  const fh = await fs.open(tmpPath, "w");
  try {
    await fh.writeFile(content, "utf8");
    if (options?.sync !== false) {
      await fh.sync();
    }
  } catch (err) {
    await fh.close().catch(() => undefined);
    await fs.unlink(tmpPath).catch(() => undefined);
    throw err;
  }
  await fh.close();
  await atomicRenameWithRetry(tmpPath, filePath);
}

export async function atomicWriteJsonFile(
  filePath: string,
  value: unknown,
  options?: { readonly sync?: boolean },
): Promise<void> {
  await atomicWriteTextFile(filePath, JSON.stringify(value), options);
}

function withReclaimPathQueue<T>(reclaimPath: string, fn: () => Promise<T>): Promise<T> {
  const key = normalizeFilesystemPathKey(reclaimPath);
  const prev = inProcessReclaimQueues.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const settled = next.then(
    () => {
      if (inProcessReclaimQueues.get(key) === settled) {
        inProcessReclaimQueues.delete(key);
      }
    },
    () => {
      if (inProcessReclaimQueues.get(key) === settled) {
        inProcessReclaimQueues.delete(key);
      }
    },
  );
  inProcessReclaimQueues.set(key, settled);
  return next;
}

export function withCrossProcessFileLock<T>(
  lockFilePath: string,
  fn: (handle: CrossProcessFileLockHandle) => Promise<T>,
  options?: CrossProcessFileLockOptions,
): Promise<T> {
  const key = normalizeFilesystemPathKey(lockFilePath);
  const prev = inProcessLockQueues.get(key) ?? Promise.resolve();
  const run = async (): Promise<T> => {
    await fs.mkdir(path.dirname(lockFilePath), { recursive: true });
    const handle = await acquireCrossProcessFileLock(lockFilePath, options);
    try {
      return await fn(handle);
    } finally {
      await handle.release();
    }
  };
  const next = prev.then(run, run);
  const settled = next.then(
    () => {
      if (inProcessLockQueues.get(key) === settled) {
        inProcessLockQueues.delete(key);
      }
    },
    () => {
      if (inProcessLockQueues.get(key) === settled) {
        inProcessLockQueues.delete(key);
      }
    },
  );
  inProcessLockQueues.set(key, settled);
  return next;
}

export async function acquireCrossProcessFileLock(
  lockFilePath: string,
  options?: CrossProcessFileLockOptions,
): Promise<CrossProcessFileLockHandle> {
  const lockAcquireTimeoutMs = Math.max(
    50,
    options?.lockAcquireTimeoutMs ?? DEFAULT_LOCK_ACQUIRE_TIMEOUT_MS,
  );
  const staleLockAgeMs = Math.max(100, options?.staleLockAgeMs ?? DEFAULT_STALE_LOCK_AGE_MS);
  const label = options?.label ?? "CrossProcessFileLock";
  const deadline = Date.now() + lockAcquireTimeoutMs;
  const uninitializedGraceMs = Math.min(
    staleLockAgeMs,
    Math.max(200, Math.min(1_000, Math.floor(lockAcquireTimeoutMs / 5))),
  );
  const lockToken = `${process.pid}:${crypto.randomUUID()}`;
  const createdAtMs = Date.now();
  let unreadableObs:
    | { readonly mtimeMs: number; readonly size: number; readonly firstSeenAtMs: number }
    | undefined;
  let sweptDeadInits = false;

  while (true) {
    try {
      await atomicCreatePopulatedLockFile(
        lockFilePath,
        {
          pid: process.pid,
          token: lockToken,
          createdAtMs,
        },
        async (abortedToken) => {
          await handbackAbortedOrReleasedOwnLock(
            lockFilePath,
            abortedToken,
            createdAtMs,
            staleLockAgeMs,
            uninitializedGraceMs,
            lockAcquireTimeoutMs,
          );
        },
      );

      let released = false;
      let currentAuxPid: number | undefined;
      const heartbeatIntervalMs = Math.max(250, Math.min(1_000, Math.floor(staleLockAgeMs / 3)));
      const heartbeat = setInterval(() => {
        if (released) return;
        const now = new Date();
        void fs.utimes(lockFilePath, now, now).catch(() => undefined);
      }, heartbeatIntervalMs);
      heartbeat.unref?.();

      return {
        setAuxPid: async (auxPid: number | undefined): Promise<void> => {
          if (released) return;
          currentAuxPid = auxPid;
          await atomicWriteJsonFile(lockFilePath, {
            pid: process.pid,
            ...(auxPid !== undefined ? { auxPid } : {}),
            token: lockToken,
            createdAtMs,
          });
        },
        release: async () => {
          if (released) return;
          released = true;
          clearInterval(heartbeat);
          const releaseWaitReclaimMs = Math.min(80, Math.max(20, Math.floor(lockAcquireTimeoutMs / 2)));
          if (typeof currentAuxPid === "number" && isOsProcessAlive(currentAuxPid)) {
            const waitingAuxPid = currentAuxPid;
            try {
              const raw = await fs.readFile(lockFilePath, "utf8");
              const parsed = JSON.parse(raw) as { token?: string };
              if (parsed.token === lockToken) {
                await atomicWriteJsonFile(lockFilePath, {
                  pid: process.pid,
                  auxPid: waitingAuxPid,
                  hostReleased: true,
                  token: lockToken,
                  createdAtMs,
                });
              }
            } catch {
              // ignore
            }
            let reaping = false;
            const reaper = setInterval(() => {
              if (reaping || isOsProcessAlive(waitingAuxPid)) return;
              reaping = true;
              void (async () => {
                try {
                  const cleaned = await tryReclaimObservedLock(
                    lockFilePath,
                    {
                      kind: "owned_release",
                      token: lockToken,
                      waitReclaimMs: releaseWaitReclaimMs,
                    },
                    staleLockAgeMs,
                    uninitializedGraceMs,
                    Date.now() + releaseWaitReclaimMs,
                  );
                  if (cleaned) {
                    clearInterval(reaper);
                  }
                } finally {
                  reaping = false;
                }
              })();
            }, 25);
            reaper.unref?.();
            return;
          }

          await handbackAbortedOrReleasedOwnLock(
            lockFilePath,
            lockToken,
            createdAtMs,
            staleLockAgeMs,
            uninitializedGraceMs,
            lockAcquireTimeoutMs,
          );
        },
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST" && code !== "EPERM" && code !== "EACCES") {
        throw err;
      }
      if (!sweptDeadInits) {
        sweptDeadInits = true;
        await sweepDeadInitLockFiles(lockFilePath).catch(() => undefined);
      }
      try {
        const raw = await fs.readFile(lockFilePath, "utf8");
        const parsed = JSON.parse(raw) as {
          pid?: number;
          auxPid?: number;
          hostReleased?: boolean;
          token?: string;
        };
        unreadableObs = undefined;
        if (typeof parsed.pid === "number") {
          const ownReleased =
            typeof parsed.token === "string" && releasedOwnLockTokens.has(parsed.token);
          const primaryAlive =
            parsed.hostReleased !== true &&
            !ownReleased &&
            (parsed.pid === process.pid || isOsProcessAlive(parsed.pid));
          const auxAlive =
            typeof parsed.auxPid === "number" &&
            (parsed.auxPid === process.pid || isOsProcessAlive(parsed.auxPid));
          if (!primaryAlive && !auxAlive) {
            const reclaimed = await tryReclaimObservedLock(
              lockFilePath,
              { kind: "dead_pid", pid: parsed.pid, token: parsed.token },
              staleLockAgeMs,
              uninitializedGraceMs,
              deadline,
            );
            if (reclaimed && ownReleased && parsed.token) {
              releasedOwnLockTokens.delete(parsed.token);
            }
            if (reclaimed && Date.now() < deadline) {
              continue;
            }
          }
        }
      } catch {
        try {
          const st = await fs.stat(lockFilePath);
          const now = Date.now();
          if (
            !unreadableObs ||
            unreadableObs.mtimeMs !== st.mtimeMs ||
            unreadableObs.size !== st.size
          ) {
            unreadableObs = { mtimeMs: st.mtimeMs, size: st.size, firstSeenAtMs: now };
          }
          if (
            now - unreadableObs.firstSeenAtMs >= uninitializedGraceMs ||
            now - st.mtimeMs > staleLockAgeMs
          ) {
            const reclaimed = await tryReclaimObservedLock(
              lockFilePath,
              {
                kind: "corrupt_stale",
                observedMtimeMs: st.mtimeMs,
                observedSize: st.size,
              },
              staleLockAgeMs,
              uninitializedGraceMs,
              deadline,
            );
            unreadableObs = undefined;
            if (reclaimed && Date.now() < deadline) {
              continue;
            }
          }
        } catch {
          unreadableObs = undefined;
        }
      }

      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new Error(
          `Timed out after ${lockAcquireTimeoutMs}ms acquiring ${label} lock at "${lockFilePath}".`,
        );
      }
      const waitMs = Math.max(1, Math.min(remainingMs, 5 + Math.floor(Math.random() * 10)));
      await sleepMs(waitMs);
    }
  }
}

async function atomicCreatePopulatedLockFile(
  lockPath: string,
  payload: Readonly<{
    readonly pid: number;
    readonly token?: string;
    readonly createdAtMs: number;
  }>,
  onPostLinkVerificationFailed?: (token: string) => Promise<void>,
): Promise<void> {
  const initPath = `${lockPath}.init-${process.pid}-${crypto.randomUUID()}`;
  const serialized = JSON.stringify(payload);
  const fh = await fs.open(initPath, "wx");
  try {
    await fh.writeFile(serialized, "utf8");
    await fh.sync();
  } finally {
    await fh.close().catch(() => undefined);
  }
  try {
    await fs.link(initPath, lockPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOSYS" || code === "ENOTSUP" || code === "EXDEV") {
      const unsupportedErr = new Error(
        `Atomic populated hardlink lock publishing is unsupported on filesystem for "${lockPath}" (${code}); refusing unsafe 2-step wx fallback.`,
      ) as NodeJS.ErrnoException;
      unsupportedErr.code = code;
      throw unsupportedErr;
    }
    throw err;
  } finally {
    await fs.unlink(initPath).catch(() => undefined);
  }

  let verified = false;
  let observedForeignOwner = false;
  try {
    const raw = await fs.readFile(lockPath, "utf8");
    const parsed = JSON.parse(raw) as { pid?: unknown; token?: unknown };
    verified =
      parsed.pid === payload.pid &&
      (payload.token === undefined || parsed.token === payload.token);
    if (!verified && typeof parsed.token === "string" && parsed.token !== payload.token) {
      observedForeignOwner = true;
    }
  } catch {
    verified = false;
  }
  if (!verified) {
    if (!observedForeignOwner && payload.token !== undefined && onPostLinkVerificationFailed) {
      await onPostLinkVerificationFailed(payload.token).catch(() => undefined);
    }
    throw new Error(`Published lock at "${lockPath}" failed ownership verification after link.`);
  }
}

async function handbackAbortedOrReleasedOwnLock(
  lockPath: string,
  lockToken: string,
  createdAtMs: number,
  staleLockAgeMs: number,
  uninitializedGraceMs: number,
  lockAcquireTimeoutMs: number,
): Promise<void> {
  const boundedWaitMs = Math.min(80, Math.max(20, Math.floor(lockAcquireTimeoutMs / 2)));
  const cleaned = await tryReclaimObservedLock(
    lockPath,
    { kind: "owned_release", token: lockToken, waitReclaimMs: boundedWaitMs },
    staleLockAgeMs,
    uninitializedGraceMs,
    Date.now() + boundedWaitMs,
  );
  if (cleaned) {
    releasedOwnLockTokens.delete(lockToken);
    return;
  }
  try {
    const raw = await fs.readFile(lockPath, "utf8");
    const parsed = JSON.parse(raw) as { token?: string };
    if (parsed.token === lockToken) {
      await atomicWriteJsonFile(lockPath, {
        pid: process.pid,
        hostReleased: true,
        token: lockToken,
        createdAtMs,
      });
    }
  } catch {
    // ignore; in-process token set + background reaper still recover safely
  }
  releasedOwnLockTokens.add(lockToken);
  let reaping = false;
  const reaper = setInterval(() => {
    if (reaping) return;
    if (!releasedOwnLockTokens.has(lockToken)) {
      clearInterval(reaper);
      return;
    }
    reaping = true;
    void (async () => {
      try {
        const done = await tryReclaimObservedLock(
          lockPath,
          { kind: "owned_release", token: lockToken, waitReclaimMs: boundedWaitMs },
          staleLockAgeMs,
          uninitializedGraceMs,
          Date.now() + boundedWaitMs,
        );
        if (done) {
          releasedOwnLockTokens.delete(lockToken);
          clearInterval(reaper);
        }
      } finally {
        reaping = false;
      }
    })();
  }, 25);
  reaper.unref?.();
}

async function sweepDeadInitLockFiles(lockPath: string): Promise<void> {
  const dir = path.dirname(lockPath);
  const prefix = `${path.basename(lockPath)}.init-`;
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const rest = name.slice(prefix.length);
    const dash = rest.indexOf("-");
    if (dash <= 0) continue;
    const pid = Number(rest.slice(0, dash));
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && !isOsProcessAlive(pid)) {
      await fs.unlink(path.join(dir, name)).catch(() => undefined);
    }
  }
}

async function tryReleaseOwnReclaimOnceLocked(
  reclaimPath: string,
  reclaimToken: string,
): Promise<boolean> {
  if (!releasedOwnLockTokens.has(reclaimToken)) {
    return true;
  }
  try {
    const raw = await fs.readFile(reclaimPath, "utf8");
    const parsed = JSON.parse(raw) as { token?: string };
    if (parsed.token !== reclaimToken) {
      releasedOwnLockTokens.delete(reclaimToken);
      return true;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      releasedOwnLockTokens.delete(reclaimToken);
      return true;
    }
    return false;
  }
  try {
    await fs.unlink(reclaimPath);
    releasedOwnLockTokens.delete(reclaimToken);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      releasedOwnLockTokens.delete(reclaimToken);
      return true;
    }
    return false;
  }
}

async function releaseOwnReclaimLockInsideQueue(
  reclaimPath: string,
  reclaimToken: string,
): Promise<void> {
  releasedOwnLockTokens.add(reclaimToken);
  if (await tryReleaseOwnReclaimOnceLocked(reclaimPath, reclaimToken)) {
    return;
  }
  let reaping = false;
  const reaper = setInterval(() => {
    if (reaping) return;
    if (!releasedOwnLockTokens.has(reclaimToken)) {
      clearInterval(reaper);
      return;
    }
    reaping = true;
    void withReclaimPathQueue(reclaimPath, async () => {
      try {
        if (await tryReleaseOwnReclaimOnceLocked(reclaimPath, reclaimToken)) {
          clearInterval(reaper);
        }
      } finally {
        reaping = false;
      }
    });
  }, 25);
  reaper.unref?.();
}

async function tryReclaimObservedLock(
  lockPath: string,
  expected:
    | { readonly kind: "owned_release"; readonly token: string; readonly waitReclaimMs?: number }
    | { readonly kind: "dead_pid"; readonly pid: number; readonly token: string | undefined }
    | {
        readonly kind: "corrupt_stale";
        readonly observedMtimeMs: number;
        readonly observedSize: number;
      },
  staleLockAgeMs: number,
  uninitializedGraceMs: number,
  outerDeadlineMs?: number,
): Promise<boolean> {
  const reclaimPath = `${lockPath}.reclaim`;
  return withReclaimPathQueue(reclaimPath, async () => {
    const attemptStartMs = Date.now();
    const waitDeadline =
      expected.kind === "owned_release" && expected.waitReclaimMs
        ? attemptStartMs + expected.waitReclaimMs
        : 0;
    const hardDeadline =
      outerDeadlineMs !== undefined
        ? waitDeadline > 0
          ? Math.min(waitDeadline, outerDeadlineMs)
          : outerDeadlineMs
        : waitDeadline > 0
          ? waitDeadline
          : attemptStartMs + 80;
    let acquiredReclaimToken: string | undefined;
    while (true) {
      const candidateReclaimToken = `${process.pid}:${crypto.randomUUID()}`;
      try {
        await atomicCreatePopulatedLockFile(
          reclaimPath,
          {
            pid: process.pid,
            token: candidateReclaimToken,
            createdAtMs: Date.now(),
          },
          async (abortedReclaimToken) => {
            await releaseOwnReclaimLockInsideQueue(reclaimPath, abortedReclaimToken);
          },
        );
        acquiredReclaimToken = candidateReclaimToken;
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "EEXIST" || code === "EPERM" || code === "EACCES") {
          let cleanedDeadReclaim = false;
          let transientCleanupRetryable = false;
          let accessFaultWithoutFile = false;
          try {
            const raw = await fs.readFile(reclaimPath, "utf8");
            const parsed = JSON.parse(raw) as { pid?: number; token?: string };
            const ownReleasedReclaim =
              typeof parsed.token === "string" && releasedOwnLockTokens.has(parsed.token);
            if (
              ownReleasedReclaim ||
              (typeof parsed.pid === "number" &&
                parsed.pid !== process.pid &&
                !isOsProcessAlive(parsed.pid))
            ) {
              try {
                await fs.unlink(reclaimPath);
                if (ownReleasedReclaim && parsed.token) {
                  releasedOwnLockTokens.delete(parsed.token);
                }
                cleanedDeadReclaim = true;
              } catch (unlinkErr) {
                if ((unlinkErr as NodeJS.ErrnoException).code === "ENOENT") {
                  if (ownReleasedReclaim && parsed.token) {
                    releasedOwnLockTokens.delete(parsed.token);
                  }
                  cleanedDeadReclaim = true;
                } else {
                  transientCleanupRetryable = true;
                }
              }
            }
          } catch {
            const st = await fs.stat(reclaimPath).catch(() => undefined);
            if (!st) {
              if (code === "EEXIST") {
                cleanedDeadReclaim = true;
              } else {
                accessFaultWithoutFile = true;
              }
            } else if (Date.now() - st.mtimeMs > Math.min(staleLockAgeMs, uninitializedGraceMs)) {
              try {
                await fs.unlink(reclaimPath);
                cleanedDeadReclaim = true;
              } catch (unlinkErr) {
                if ((unlinkErr as NodeJS.ErrnoException).code === "ENOENT") {
                  cleanedDeadReclaim = true;
                } else {
                  transientCleanupRetryable = true;
                }
              }
            }
          }
          if (cleanedDeadReclaim && Date.now() < hardDeadline) {
            continue;
          }
          const effectiveWaitDeadline = accessFaultWithoutFile
            ? Math.min(hardDeadline, attemptStartMs + 20)
            : Math.min(
                hardDeadline,
                transientCleanupRetryable ? Math.max(waitDeadline, attemptStartMs + 80) : waitDeadline,
              );
          const remainingMs = effectiveWaitDeadline - Date.now();
          if (remainingMs > 0) {
            await sleepMs(Math.min(5, remainingMs));
            continue;
          }
        }
        return false;
      }
    }
    if (!acquiredReclaimToken) return false;

    try {
      if (expected.kind === "owned_release") {
        let rawNow: string;
        try {
          rawNow = await fs.readFile(lockPath, "utf8");
        } catch (err) {
          return (err as NodeJS.ErrnoException).code === "ENOENT";
        }
        const parsedNow = JSON.parse(rawNow) as {
          auxPid?: number;
          token?: string;
        };
        if (parsedNow.token !== expected.token) {
          return true;
        }
        const auxAliveNow =
          typeof parsedNow.auxPid === "number" &&
          (parsedNow.auxPid === process.pid || isOsProcessAlive(parsedNow.auxPid));
        if (auxAliveNow) {
          return false;
        }
        const relTmp = `${lockPath}.rel-${process.pid}-${crypto.randomUUID()}`;
        await atomicRenameKeepSrcOnFail(lockPath, relTmp);
        await fs.unlink(relTmp).catch(() => undefined);
        return true;
      }
      if (expected.kind === "dead_pid") {
        let rawNow: string;
        try {
          rawNow = await fs.readFile(lockPath, "utf8");
        } catch (err) {
          return (err as NodeJS.ErrnoException).code === "ENOENT";
        }
        const parsedNow = JSON.parse(rawNow) as {
          pid?: number;
          auxPid?: number;
          hostReleased?: boolean;
          token?: string;
        };
        const ownReleasedNow =
          typeof parsedNow.token === "string" && releasedOwnLockTokens.has(parsedNow.token);
        const primaryAliveNow =
          parsedNow.hostReleased !== true &&
          !ownReleasedNow &&
          typeof parsedNow.pid === "number" &&
          (parsedNow.pid === process.pid || isOsProcessAlive(parsedNow.pid));
        const auxAliveNow =
          typeof parsedNow.auxPid === "number" &&
          (parsedNow.auxPid === process.pid || isOsProcessAlive(parsedNow.auxPid));
        if (
          parsedNow.pid === expected.pid &&
          parsedNow.token === expected.token &&
          !primaryAliveNow &&
          !auxAliveNow
        ) {
          const deadTmp = `${lockPath}.dead-${process.pid}-${crypto.randomUUID()}`;
          await atomicRenameKeepSrcOnFail(lockPath, deadTmp);
          await fs.unlink(deadTmp).catch(() => undefined);
          return true;
        }
        return parsedNow.token !== expected.token;
      }
      let nowReadableLive = false;
      try {
        const rawNow = await fs.readFile(lockPath, "utf8");
        const parsedNow = JSON.parse(rawNow) as {
          pid?: number;
          auxPid?: number;
          hostReleased?: boolean;
        };
        const primaryAliveNow =
          parsedNow.hostReleased !== true &&
          typeof parsedNow.pid === "number" &&
          (parsedNow.pid === process.pid || isOsProcessAlive(parsedNow.pid));
        const auxAliveNow =
          typeof parsedNow.auxPid === "number" &&
          (parsedNow.auxPid === process.pid || isOsProcessAlive(parsedNow.auxPid));
        if (primaryAliveNow || auxAliveNow) {
          nowReadableLive = true;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          return true;
        }
      }
      if (!nowReadableLive) {
        const stNow = await fs.stat(lockPath).catch(() => undefined);
        if (!stNow) return true;
        if (
          stNow.mtimeMs === expected.observedMtimeMs &&
          stNow.size === expected.observedSize
        ) {
          const deadTmp = `${lockPath}.corrupt-${process.pid}-${crypto.randomUUID()}`;
          await atomicRenameKeepSrcOnFail(lockPath, deadTmp);
          await fs.unlink(deadTmp).catch(() => undefined);
          return true;
        }
      }
      return false;
    } catch {
      return false;
    } finally {
      await releaseOwnReclaimLockInsideQueue(reclaimPath, acquiredReclaimToken);
    }
  });
}
