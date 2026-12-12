import crypto from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { currentWorkerKey, holderMayBeAlive, isOsProcessAlive } from "./owner-liveness.js";

export { isOsProcessAlive };

/** Lossless disk identity. UTF-8 folds lone surrogates into U+FFFD.
 * Keep all unambiguous addresses; distinguish both sides of that collision. */
export function fileKeyHash(value: string): string {
  return legacyFileKeyHash(value) === undefined
    ? crypto.createHash("sha256").update(value).digest("hex")
    : crypto.createHash("sha256").update(Buffer.from([0xff])).update(value, "utf16le").digest("hex");
}

export function legacyFileKeyHash(value: string): string | undefined {
  if (/[\uD800-\uDFFF\uFFFD]/u.test(value)) return crypto.createHash("sha256").update(value).digest("hex");
}

export const WINDOWS_RENAME_RETRY_DELAYS_MS = [5, 10, 20, 40, 80] as const;

export interface CrossProcessFileLockOptions {
  /** A late read must never recreate a removed journal. */
  readonly createParent?: boolean;
  readonly lockAcquireTimeoutMs?: number;
  readonly staleLockAgeMs?: number;
  readonly label?: string;
  readonly signal?: AbortSignal;
}

export interface CrossProcessFileLockHandle {
  readonly release: () => Promise<void>;
  readonly setAuxPid: (auxPid: number | undefined) => Promise<void>;
}

const DEFAULT_LOCK_ACQUIRE_TIMEOUT_MS = 10_000;
const DEFAULT_STALE_LOCK_AGE_MS = 30_000;

function ownerToken() {
  const workerKey = currentWorkerKey();
  return `${process.pid}:${crypto.randomUUID()}${workerKey ? ":w:" + workerKey : ""}`;
}

function acquisition(file: string, options?: CrossProcessFileLockOptions) {
  const ms = Math.max(50, options?.lockAcquireTimeoutMs ?? DEFAULT_LOCK_ACQUIRE_TIMEOUT_MS);
  const deadline = Date.now() + ms;
  const timeout = () => new Error(
    `Timed out after ${ms}ms acquiring ${options?.label ?? "CrossProcessFileLock"} lock at "${file}".`,
  );
  return { ms, deadline, timeout };
}

/** In-process FIFO serialization per normalized lockfile path. */
const inProcessLockQueues = new Map<string, Set<() => void>>();
/** In-process FIFO serialization per `.reclaim` mutex path. */
const inProcessReclaimQueues = new Map<string, Set<() => void>>();
/** Lock/reclaim tokens already released by THIS host process (for transient EIO/EBUSY handback). */
const releasedOwnLockTokens = new Set<string>();

function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", cancel);
      resolve();
    }, ms);
    const cancel = (): void => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    signal?.addEventListener("abort", cancel, { once: true });
  });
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
  beforeAttempt?: () => Promise<void>,
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    if (beforeAttempt) await beforeAttempt();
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

/** Only the running owner advances the FIFO. Cancelling a waiter removes just that waiter. */
async function inPathQueue<T>(
  queues: Map<string, Set<() => void>>,
  file: string,
  fn: () => Promise<T>,
  signal?: AbortSignal,
  limit?: ReturnType<typeof acquisition>,
): Promise<T> {
  signal?.throwIfAborted();
  const key = normalizeFilesystemPathKey(file);
  let queue = queues.get(key);
  if (queue) {
    const waiting = queue;
    await new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const leave = () => {
        clearTimeout(timer);
        waiting.delete(enter);
        signal?.removeEventListener("abort", cancel);
      };
      const enter = () => { leave(); resolve(); };
      const cancel = () => { leave(); reject(signal!.reason); };
      const expire = () => {
        if (!limit) return;
        const remaining = limit.deadline - Date.now();
        if (remaining > 0) timer = setTimeout(expire, Math.min(remaining, 2_147_483_647));
        else { leave(); reject(limit.timeout()); }
      };
      waiting.add(enter);
      signal?.addEventListener("abort", cancel, { once: true });
      expire();
    });
  } else {
    queue = new Set();
    queues.set(key, queue);
  }
  try {
    signal?.throwIfAborted();
    return await fn();
  } finally {
    const next = queue.values().next().value;
    if (next) next();
    else queues.delete(key);
  }
}

export function withCrossProcessFileLock<T>(
  lockFilePath: string,
  fn: (handle: CrossProcessFileLockHandle) => Promise<T>,
  options?: CrossProcessFileLockOptions,
): Promise<T> {
  const limit = acquisition(lockFilePath, options);
  return inPathQueue(inProcessLockQueues, lockFilePath, async () => {
    if (options?.createParent !== false) await fs.mkdir(path.dirname(lockFilePath), { recursive: true });
    const handle = await acquireLock(lockFilePath, limit, options);
    try {
      options?.signal?.throwIfAborted();
      return await fn(handle);
    } finally {
      await handle.release();
    }
  }, options?.signal, limit);
}

export async function acquireCrossProcessFileLock(
  lockFilePath: string,
  options?: CrossProcessFileLockOptions,
): Promise<CrossProcessFileLockHandle> {
  return acquireLock(lockFilePath, acquisition(lockFilePath, options), options);
}

async function acquireLock(
  lockFilePath: string,
  { ms: lockAcquireTimeoutMs, deadline, timeout }: ReturnType<typeof acquisition>,
  options?: CrossProcessFileLockOptions,
): Promise<CrossProcessFileLockHandle> {
  const staleLockAgeMs = Math.max(100, options?.staleLockAgeMs ?? DEFAULT_STALE_LOCK_AGE_MS);
  const uninitializedGraceMs = Math.min(
    staleLockAgeMs,
    Math.max(200, Math.min(1_000, Math.floor(lockAcquireTimeoutMs / 5))),
  );
  const lockToken = ownerToken();
  const createdAtMs = Date.now();
  const signal = options?.signal;
  let sweptDeadInits = false;

  while (true) {
    signal?.throwIfAborted();
    if (Date.now() >= deadline) throw timeout();
    try {
      await atomicCreatePopulatedLockFile(
        lockFilePath,
        { pid: process.pid, token: lockToken, createdAtMs },
        () => handbackAbortedOrReleasedOwnLock(
          lockFilePath, lockToken, createdAtMs, uninitializedGraceMs, lockAcquireTimeoutMs,
        ),
      );
      if (signal?.aborted || Date.now() >= deadline) {
        await handbackAbortedOrReleasedOwnLock(
          lockFilePath, lockToken, createdAtMs, uninitializedGraceMs, lockAcquireTimeoutMs,
        );
        signal?.throwIfAborted();
        throw timeout();
      }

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
          await writeHelperPid(lockFilePath, lockToken, auxPid);
          currentAuxPid = auxPid;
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
                    },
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
            uninitializedGraceMs,
            lockAcquireTimeoutMs,
          );
        },
      };
    } catch (err) {
      signal?.throwIfAborted();
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST" && code !== "EPERM" && code !== "EACCES") throw err;
      if (!sweptDeadInits) {
        sweptDeadInits = true;
        await sweepDeadInitLockFiles(lockFilePath).catch(() => undefined);
      }
      const reclaimed = await reclaimDeadOwner(
        lockFilePath, uninitializedGraceMs, deadline, signal,
      );
      signal?.throwIfAborted();
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) throw timeout();
      if (!reclaimed) {
        await sleepMs(Math.min(remainingMs, 5 + Math.floor(Math.random() * 10)), signal);
      }
    }
  }
}

// Windows may deny replacement of a newly hard-linked lock. Keep the inode
// and immutable owner record. No helper can start until its PID is durable.
const helperField = '{"auxPid":';
const pidWidth = 10; // unsigned 32-bit OS PID

async function writeHelperPid(file: string, token: string, pid?: number): Promise<void> {
  if (pid !== undefined && (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0xffffffff)) {
    throw new RangeError("Invalid auxiliary process ID.");
  }
  const handle = await fs.open(file, "r+");
  try {
    const raw = await handle.readFile("utf8");
    if (!raw.startsWith(helperField) || JSON.parse(raw).token !== token) throw new Error("Lock owner changed.");
    const field = Buffer.from(String(pid ?? 0).padStart(pidWidth));
    const { bytesWritten } = await handle.write(field, 0, field.length, helperField.length);
    if (bytesWritten !== field.length) throw new Error("Incomplete auxiliary process registration.");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function atomicCreatePopulatedLockFile(
  lockPath: string,
  payload: Readonly<{
    readonly pid: number;
    readonly token: string;
    readonly createdAtMs: number;
  }>,
  onPostLinkVerificationFailed: (token: string) => Promise<void>,
): Promise<void> {
  const initPath = `${lockPath}.init-${process.pid}-${crypto.randomUUID()}`;
  const serialized = `${helperField}${"0".padStart(pidWidth)},${JSON.stringify(payload).slice(1)}`;
  const fh = await fs.open(initPath, "wx");
  try {
    try {
      await fh.writeFile(serialized, "utf8");
      await fh.sync();
    } finally {
      await fh.close();
    }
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

  try {
    const parsed = JSON.parse(await fs.readFile(lockPath, "utf8")) as { pid?: unknown; token?: unknown };
    if (parsed.pid !== payload.pid || parsed.token !== payload.token) {
      throw new Error(`Published lock at "${lockPath}" failed ownership verification after link.`);
    }
  } catch (err) {
    await onPostLinkVerificationFailed(payload.token).catch(() => undefined);
    throw new Error(`Failed to verify published lock at "${lockPath}": ${String(err)}`, { cause: err });
  }
}

async function handbackAbortedOrReleasedOwnLock(
  lockPath: string,
  lockToken: string,
  createdAtMs: number,
  uninitializedGraceMs: number,
  lockAcquireTimeoutMs: number,
): Promise<void> {
  const boundedWaitMs = Math.min(80, Math.max(20, Math.floor(lockAcquireTimeoutMs / 2)));
  const cleaned = await tryReclaimObservedLock(
    lockPath,
    { kind: "owned_release", token: lockToken },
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
          { kind: "owned_release", token: lockToken },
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
    void inPathQueue(inProcessReclaimQueues, reclaimPath, async () => {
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

type LockObservation = {
  readonly raw: string;
  readonly token?: string;
  readonly auxAlive: boolean;
  readonly abandoned: boolean;
};

async function observeLock(file: string, graceMs: number): Promise<LockObservation | undefined> {
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  let record: { pid?: number; token?: string; auxPid?: number; hostReleased?: boolean } | undefined;
  try {
    record = JSON.parse(raw);
  } catch {
    // Only a successfully read, incomplete legacy initialization can age out.
  }
  const auxAlive = typeof record?.auxPid === "number" && isOsProcessAlive(record.auxPid);
  const token = record?.token;
  const worker = typeof token === "string" ? /:w:([\da-f-]{36})$/u.exec(token)?.[1] : undefined;
  const abandoned = typeof record?.pid === "number"
    ? record.hostReleased === true || (token !== undefined && releasedOwnLockTokens.has(token)) ||
      !holderMayBeAlive(record.pid, worker)
    : Date.now() - (await fs.stat(file)).mtimeMs >= graceMs;
  return { raw, token, auxAlive, abandoned: abandoned && !auxAlive };
}

async function reclaimDeadOwner(
  file: string,
  graceMs: number,
  deadline: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (Date.now() >= deadline || signal?.aborted) return false;
  const owner = await observeLock(file, graceMs).catch(() => undefined);
  if (!owner?.abandoned) return false;
  return tryReclaimObservedLock(file, { kind: "abandoned", raw: owner.raw }, graceMs, deadline, signal);
}

/** Every abandoned owner, including a dead reclaimer, needs its own exclusive guard.
 * A contender that saw the previous owner must re-read under this guard before moving it. */
async function tryReclaimObservedLock(
  file: string,
  expected: { kind: "owned_release"; token: string } | { kind: "abandoned"; raw: string },
  graceMs: number,
  deadline: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const guard = `${file}.reclaim`;
  return inPathQueue(inProcessReclaimQueues, guard, async () => {
    while (Date.now() < deadline && !signal?.aborted) {
      const token = ownerToken();
      try {
        await atomicCreatePopulatedLockFile(
          guard, { pid: process.pid, token, createdAtMs: Date.now() },
          () => releaseOwnReclaimLockInsideQueue(guard, token),
        );
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "EEXIST" && code !== "EPERM" && code !== "EACCES") return false;
        if (await reclaimDeadOwner(guard, graceMs, deadline, signal)) continue;
        return false;
      }

      try {
        const suffix = expected.kind === "owned_release" ? "rel" : "dead";
        const retired = `${file}.${suffix}-${process.pid}-${crypto.randomUUID()}`;
        let replaced = false;
        try {
          await atomicRenameKeepSrcOnFail(file, retired, undefined, async () => {
            const current = await observeLock(file, graceMs);
            replaced = !current || (expected.kind === "owned_release"
              ? current.token !== expected.token
              : current.raw !== expected.raw);
            // The acquisition deadline fences a takeover. Once our own release
            // has the guard, finish the bounded rename attempts under it.
            if (replaced || current?.auxAlive || signal?.aborted ||
                (expected.kind === "abandoned" && (!current?.abandoned || Date.now() >= deadline))) {
              throw new Error("Lock owner changed or recovery expired.");
            }
          });
        } catch {
          return replaced;
        }
        await fs.unlink(retired).catch(() => undefined);
        return true;
      } finally {
        await releaseOwnReclaimLockInsideQueue(guard, token);
      }
    }
    return false;
  }, signal);
}
