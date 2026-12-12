import crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  atomicRenameKeepSrcOnFail,
  atomicWriteTextFile,
  normalizeFilesystemPathKey,
  withCrossProcessFileLock,
} from "@zhixing-ai/agent-engine/file-lock";
import type { ReconcileResult } from "@zhixing-ai/agent-engine/contracts";
import { runWin32KernelCasWrite } from "@zhixing-ai/core/interrupt";

export const ABSENT_FILE_VERSION = "absent" as const;

export type UnmanagedWriterProtectionMode =
  | "os_mandatory_or_absent"
  | "exclusive_managed_scope"
  | "none";

export interface DurableFileWriteReceipt {
  readonly schemaVersion: 1;
  readonly callKey?: string;
  readonly effectIdempotencyKey: string;
  readonly target: string;
  readonly committed: true;
  readonly resourceVersionBefore: string;
  readonly resourceVersionAfter: string;
  readonly writerEpoch?: number;
  readonly dispatchPermit?: string;
  readonly contentSummary: string;
  readonly timestampMs: number;
}

interface PendingFileWriteReceipt {
  readonly schemaVersion: 1;
  readonly callKey?: string;
  readonly effectIdempotencyKey: string;
  readonly target: string;
  readonly committed: false;
  readonly resourceVersionBefore: string;
  readonly expectedResourceVersionAfter: string;
  readonly writerPid?: number;
  readonly lockPath?: string;
  readonly writerEpoch?: number;
  readonly dispatchPermit?: string;
  readonly contentSummary: string;
  readonly timestampMs: number;
}

/**
 * Thrown when `target` HAS ALREADY BEEN MUTATED on disk, and finalizing the durable receipt
 * failed afterward. Callers MUST propagate `effectFailedCleanly: false` (`uncertain`) and NEVER
 * downgrade into a clean failure allowing blind replay!
 */
export class PostCommitReceiptPersistenceError extends Error {
  override readonly name = "PostCommitReceiptPersistenceError";
  readonly code = "post_commit_receipt_failed" as const;
  readonly writerStopped: boolean;
  readonly effectNotStarted = false as const;
  readonly effectFailedCleanly = false as const;
  readonly noExternalJob = true as const;

  constructor(
    message: string,
    readonly target: string,
    readonly resourceVersionAfter: string,
    writerStopped = true,
  ) {
    super(message);
    this.writerStopped = writerStopped;
  }
}

/**
 * Thrown when durable receipt staging fails BEFORE touching `target` (0 bytes mutated).
 */
export class PreCommitReceiptUnavailableError extends Error {
  override readonly name = "PreCommitReceiptUnavailableError";
  readonly code = "pre_commit_receipt_unavailable" as const;
  readonly writerStopped = true as const;
  readonly effectNotStarted = true as const;
  readonly effectFailedCleanly = true as const;
  readonly noExternalJob = true as const;

  constructor(message: string) {
    super(message);
  }
}

/**
 * Thrown pre-effect when a strong `expectedResourceVersion` precondition is requested on a target
 * whose filesystem/scope cannot protect against concurrent unmanaged external writers.
 */
export class CasGuaranteeUnsupportedError extends Error {
  override readonly name = "CasGuaranteeUnsupportedError";
  readonly code = "cas_precondition_unsupported" as const;
  readonly writerStopped = true as const;
  readonly effectNotStarted = true as const;
  readonly effectFailedCleanly = true as const;
  readonly noExternalJob = true as const;

  constructor(message: string) {
    super(message);
  }
}

/**
 * Thrown pre-effect when an external process holds a conflicting OS share/mandatory lock on `target`
 * (`ERROR_SHARING_VIOLATION` / `ERROR_LOCK_VIOLATION`, 0 bytes mutated; distinct from CAS mismatch).
 */
export class FileSharingViolationError extends Error {
  override readonly name = "FileSharingViolationError";
  readonly code = "file_sharing_violation" as const;
  readonly writerStopped = true as const;
  readonly effectNotStarted = true as const;
  readonly effectFailedCleanly = true as const;
  readonly noExternalJob = true as const;

  constructor(
    message: string,
    readonly target: string,
    readonly win32Error?: number,
  ) {
    super(message);
  }
}

export interface WriteFileWithCasInput {
  readonly filePath: string;
  readonly content: string | Buffer;
  readonly expectedResourceVersion?: string;
  /**
   * Whether `expectedResourceVersion` comes from an explicit caller/context strong CAS precondition
   * requiring OS mandatory / exclusive-scope guarantee (default `true`). Internal best-effort
   * read-modify-write snapshots (e.g. non-preconditioned `edit` on POSIX) pass `false`.
   */
  readonly requireStrongCasGuarantee?: boolean;
  readonly callKey?: string;
  readonly effectIdempotencyKey?: string;
  readonly writerEpoch?: number;
  readonly dispatchPermit?: string;
  readonly verifyDispatchFence?: <T = void>(opts?: {
    readonly consumePermit?: boolean;
    readonly executeUnderFence?: (ctx?: {
      readonly setLockAuxPid?: (auxPid: number | undefined) => Promise<void>;
    }) => Promise<T>;
  }) => Promise<T> | T;
  readonly durableReceiptDir?: string;
  readonly unmanagedWriterProtection?: UnmanagedWriterProtectionMode;
  readonly supportsCasForTarget?: (resolvedPath: string) => boolean;
  readonly platformOverrideForTest?: NodeJS.Platform;
  readonly contentSummary?: string;
  readonly onBeforeFinalCommitForTest?: () => Promise<void> | void;
  readonly onAfterTargetMutationBeforeReceiptForTest?: () => Promise<void> | void;
  readonly readWin32CasResultForTest?: (resultPath: string) => Promise<string>;
}

export type WriteFileWithCasResult =
  | {
      readonly ok: true;
      readonly idempotentReplay: boolean;
      readonly resourceVersionBefore: string;
      readonly resourceVersionAfter: string;
      readonly target: string;
      readonly effectIdempotencyKey?: string;
    }
  | {
      readonly ok: false;
      readonly reason: "cas_version_mismatch";
      readonly expectedResourceVersion: string;
      readonly actualResourceVersion: string;
      readonly target: string;
    };

const CAS_LOCK_TIMEOUT_MS = 5_000;
const CAS_STALE_LOCK_MS = 30_000;
const CAS_SHARED_LOCK_DIR = path.join(os.tmpdir(), "zhixing-cas-locks");

export async function computeFileResourceVersion(filePath: string): Promise<string> {
  try {
    const raw = await fs.readFile(filePath);
    return `sha256:${crypto.createHash("sha256").update(raw).digest("hex")}`;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return ABSENT_FILE_VERSION;
    }
    throw err;
  }
}

export function canGuaranteeFileCasForTarget(input: {
  readonly targetPath: string;
  readonly expectedResourceVersion?: string;
  readonly unmanagedWriterProtection?: UnmanagedWriterProtectionMode;
  readonly supportsCasForTarget?: (resolvedPath: string) => boolean;
  readonly platform?: NodeJS.Platform;
}): { readonly supported: boolean; readonly reason?: string } {
  const mode = input.unmanagedWriterProtection ?? "os_mandatory_or_absent";
  const effectivePlatform = input.platform ?? process.platform;
  if (mode === "none") {
    return {
      supported: false,
      reason: `CAS protection disabled (unmanagedWriterProtection="none") for target "${input.targetPath}".`,
    };
  }
  if (input.supportsCasForTarget && !input.supportsCasForTarget(input.targetPath)) {
    return {
      supported: false,
      reason: `Target "${input.targetPath}" is outside CAS-protected writer scope.`,
    };
  }
  if (
    input.expectedResourceVersion !== undefined &&
    input.expectedResourceVersion !== ABSENT_FILE_VERSION &&
    mode === "os_mandatory_or_absent" &&
    effectivePlatform !== "win32"
  ) {
    return {
      supported: false,
      reason: `Existing-file strong CAS on POSIX requires exclusive managed writer scope (unmanagedWriterProtection="exclusive_managed_scope") for "${input.targetPath}".`,
    };
  }
  return { supported: true };
}

/**
 * Resolves the real underlying write target (penetrating existing/dangling symlinks so POSIX
 * atomic rename updates the symlink target identically to Win32 `CreateFileW`) and returns
 * deterministic sorted cross-process lock paths covering BOTH canonical path AND `(dev, ino)`
 * hardlink identity.
 */
export async function resolveCasTargetAndLockPaths(filePath: string): Promise<{
  readonly requestedTarget: string;
  readonly realWriteTarget: string;
  readonly lockPaths: readonly string[];
}> {
  const requestedTarget = path.resolve(filePath);
  let realWriteTarget = requestedTarget;
  const lstat = await fs.lstat(requestedTarget).catch(() => undefined);
  if (lstat?.isSymbolicLink()) {
    try {
      realWriteTarget = await fs.realpath(requestedTarget);
    } catch {
      let cur = requestedTarget;
      for (let hop = 0; hop < 16; hop++) {
        const curStat = await fs.lstat(cur).catch(() => undefined);
        if (!curStat?.isSymbolicLink()) break;
        const linkRaw = await fs.readlink(cur);
        cur = path.resolve(path.dirname(cur), linkRaw);
      }
      realWriteTarget = cur;
    }
  }

  const keyTokens = new Set<string>();
  keyTokens.add(`path:${normalizeFilesystemPathKey(realWriteTarget)}`);
  try {
    const st = await fs.stat(realWriteTarget, { bigint: true });
    if (st.ino !== 0n) {
      keyTokens.add(`id:${st.dev.toString()}:${st.ino.toString()}`);
    }
  } catch {
    // Non-existent target: canonical real ancestor path key already serializes concurrent creators.
  }

  const lockPaths = [...keyTokens]
    .map((tok) => {
      const digest = crypto.createHash("sha256").update(tok, "utf8").digest("hex").slice(0, 20);
      return path.join(CAS_SHARED_LOCK_DIR, `.zhixing-cas-${digest}.lock`);
    })
    .sort((a, b) => a.localeCompare(b, "en-US"));

  return { requestedTarget, realWriteTarget, lockPaths };
}

async function withOrderedCasLocks<T>(
  lockPaths: readonly string[],
  fn: (setCasLockAuxPid: (auxPid: number | undefined) => Promise<void>) => Promise<T>,
): Promise<T> {
  const handles: { readonly setAuxPid: (auxPid: number | undefined) => Promise<void> }[] = [];
  const runAt = async (idx: number): Promise<T> => {
    if (idx >= lockPaths.length) {
      return await fn(async (auxPid) => {
        for (const h of handles) {
          await h.setAuxPid(auxPid);
        }
      });
    }
    return await withCrossProcessFileLock(
      lockPaths[idx]!,
      async (handle) => {
        handles.push(handle);
        return await runAt(idx + 1);
      },
      {
        lockAcquireTimeoutMs: CAS_LOCK_TIMEOUT_MS,
        staleLockAgeMs: CAS_STALE_LOCK_MS,
        label: "FileCas",
      },
    );
  };
  return await runAt(0);
}

export async function writeFileWithCas(
  input: WriteFileWithCasInput,
): Promise<WriteFileWithCasResult> {
  const target = path.resolve(input.filePath);
  const effectivePlatform = input.platformOverrideForTest ?? process.platform;
  const requireStrongCas = input.requireStrongCasGuarantee ?? true;

  if (input.expectedResourceVersion !== undefined && requireStrongCas) {
    const cap = canGuaranteeFileCasForTarget({
      targetPath: target,
      expectedResourceVersion: input.expectedResourceVersion,
      unmanagedWriterProtection: input.unmanagedWriterProtection,
      supportsCasForTarget: input.supportsCasForTarget,
      platform: effectivePlatform,
    });
    if (!cap.supported) {
      throw new CasGuaranteeUnsupportedError(
        cap.reason ?? `Target "${target}" cannot guarantee strong CAS precondition.`,
      );
    }
  }

  await fs.mkdir(path.dirname(target), { recursive: true });
  const { realWriteTarget, lockPaths } = await resolveCasTargetAndLockPaths(target);
  const writeDir = path.dirname(realWriteTarget);
  await fs.mkdir(writeDir, { recursive: true });

  return withOrderedCasLocks(lockPaths, async (setCasLockAuxPid) => {
    const effectKey = input.effectIdempotencyKey ?? input.callKey;

    if (input.durableReceiptDir && effectKey) {
      let existing: DurableFileWriteReceipt | undefined;
      let pending: PendingFileWriteReceipt | undefined;
      try {
        existing = await readReceiptEvidence(input.durableReceiptDir, effectKey, true);
        if (!existing) pending = await readReceiptEvidence(input.durableReceiptDir, effectKey, false);
        const prior = existing ?? pending;
        if (prior && (prior.effectIdempotencyKey !== effectKey || path.resolve(prior.target) !== target)) {
          throw new Error("The durable receipt belongs to a different operation or target.");
        }
      } catch (err) {
        throw new PostCommitReceiptPersistenceError(
          `Unable to establish prior effect for "${effectKey}": ${err instanceof Error ? err.message : String(err)}`, target, "unknown", false);
      }
      if (existing && existing.committed) {
        return {
          ok: true,
          idempotentReplay: true,
          resourceVersionBefore: existing.resourceVersionBefore,
          resourceVersionAfter: existing.resourceVersionAfter,
          target: existing.target,
          effectIdempotencyKey: existing.effectIdempotencyKey,
        };
      }
      if (pending) {
        const liveVer = await computeFileResourceVersion(pending.target);
        throw new PostCommitReceiptPersistenceError(
          `Found unfinished pending write receipt for "${effectKey}" on target "${pending.target}" (liveVersion="${liveVer}"); refusing blind replay without authoritative .receipt.json.`,
          pending.target,
          liveVer,
        );
      }
    }

    if (input.verifyDispatchFence) {
      await input.verifyDispatchFence({ consumePermit: false });
    }

    let actualVersion: string;
    {
      const shareRetryDelaysMs = [15, 35, 75];
      let attempt = 0;
      while (true) {
        try {
          actualVersion = await computeFileResourceVersion(realWriteTarget);
          break;
        } catch (readErr) {
          const code = (readErr as NodeJS.ErrnoException | undefined)?.code;
          if (code === "EBUSY") {
            if (attempt < shareRetryDelaysMs.length) {
              await new Promise((r) => setTimeout(r, shareRetryDelaysMs[attempt]!));
              attempt += 1;
              continue;
            }
            throw new FileSharingViolationError(
              `Target "${target}" is locked by an incompatible external file share handle (EBUSY); refused before write with zero bytes mutated.`,
              target,
            );
          }
          throw readErr;
        }
      }
    }
    if (
      input.expectedResourceVersion !== undefined &&
      actualVersion !== input.expectedResourceVersion
    ) {
      return {
        ok: false,
        reason: "cas_version_mismatch",
        expectedResourceVersion: input.expectedResourceVersion,
        actualResourceVersion: actualVersion,
        target,
      };
    }

    const rawBytes = Buffer.isBuffer(input.content)
      ? input.content
      : Buffer.from(input.content, "utf8");
    const newVersion = `sha256:${crypto.createHash("sha256").update(rawBytes).digest("hex")}`;

    let stagedPending: PendingFileWriteReceipt | undefined;
    if (input.durableReceiptDir && effectKey) {
      stagedPending = {
        schemaVersion: 1,
        ...(input.callKey ? { callKey: input.callKey } : {}),
        effectIdempotencyKey: effectKey,
        target,
        committed: false,
        resourceVersionBefore: actualVersion,
        expectedResourceVersionAfter: newVersion,
        writerPid: process.pid,
        lockPath: lockPaths[0],
        ...(input.writerEpoch !== undefined ? { writerEpoch: input.writerEpoch } : {}),
        ...(input.dispatchPermit ? { dispatchPermit: input.dispatchPermit } : {}),
        contentSummary: input.contentSummary ?? `Committed write to ${target}`,
        timestampMs: Date.now(),
      };
      try {
        await persistPendingReceipt(input.durableReceiptDir, stagedPending);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new PreCommitReceiptUnavailableError(
          `Durable receipt directory "${input.durableReceiptDir}" is unwritable before file mutation: ${msg}`,
        );
      }
    }

    let tmpPath: string | undefined;
    const needsStagedTmp = input.expectedResourceVersion !== ABSENT_FILE_VERSION;
    if (needsStagedTmp) {
      tmpPath = path.join(writeDir, `.zhixing-tmp-${process.pid}-${crypto.randomUUID()}`);
      const fh = await fs.open(tmpPath, "w");
      try {
        await fh.writeFile(rawBytes);
        await fh.sync();
      } catch (err) {
        await fh.close().catch(() => undefined);
        await fs.unlink(tmpPath).catch(() => undefined);
        if (stagedPending && input.durableReceiptDir) {
          await removePendingReceipt(input.durableReceiptDir, stagedPending).catch(() => undefined);
        }
        throw err;
      }
      await fh.close();
    }

    if (input.onBeforeFinalCommitForTest) {
      await input.onBeforeFinalCommitForTest();
    }

    const cleanupGuaranteedPreEffect = async (): Promise<void> => {
      if (tmpPath) {
        await fs.unlink(tmpPath).catch(() => undefined);
        tmpPath = undefined;
      }
      if (stagedPending && input.durableReceiptDir) {
        await removePendingReceipt(input.durableReceiptDir, stagedPending).catch(() => undefined);
      }
    };

    const performMutationAndReceipt = async (fenceCtx?: {
      readonly setLockAuxPid?: (auxPid: number | undefined) => Promise<void>;
    }): Promise<WriteFileWithCasResult> => {
      let committedBeforeVersion = actualVersion;
      let targetMayBeMutated = false;

      try {
        if (input.expectedResourceVersion === ABSENT_FILE_VERSION) {
          let wxHandle: fs.FileHandle;
          try {
            wxHandle = await fs.open(realWriteTarget, "wx");
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "EEXIST") {
              await cleanupGuaranteedPreEffect();
              const liveActual = await computeFileResourceVersion(realWriteTarget);
              return {
                ok: false,
                reason: "cas_version_mismatch",
                expectedResourceVersion: ABSENT_FILE_VERSION,
                actualResourceVersion: liveActual,
                target,
              };
            }
            await cleanupGuaranteedPreEffect();
            throw err;
          }
          targetMayBeMutated = true;
          try {
            await wxHandle.writeFile(rawBytes);
            await wxHandle.sync();
          } finally {
            await wxHandle.close().catch(() => undefined);
          }
        } else if (
          input.expectedResourceVersion !== undefined &&
          effectivePlatform === "win32" &&
          input.expectedResourceVersion.startsWith("sha256:")
        ) {
          const expectedHex = input.expectedResourceVersion.slice("sha256:".length);
          targetMayBeMutated = true;
          const winRes = await runWin32KernelCasWrite({
            targetPath: realWriteTarget,
            expectedSha256Hex: expectedHex,
            stagedContentPath: tmpPath!,
            onHelperReadyBeforeOpen: async (helperPid) => {
              await setCasLockAuxPid(helperPid);
              await fenceCtx?.setLockAuxPid?.(helperPid);
            },
            ...(input.readWin32CasResultForTest
              ? { readResultTextForTest: input.readWin32CasResultForTest }
              : {}),
          });
          if (winRes.ok || winRes.helperAlive !== true) {
            await setCasLockAuxPid(undefined).catch(() => undefined);
            await fenceCtx?.setLockAuxPid?.(undefined).catch(() => undefined);
          }
          await fs.unlink(tmpPath!).catch(() => undefined);
          tmpPath = undefined;
          if (!winRes.ok) {
            if (winRes.mutated !== false) {
              targetMayBeMutated = true;
              const liveAfterErr = await computeFileResourceVersion(realWriteTarget).catch(
                () => "unknown",
              );
              throw new PostCommitReceiptPersistenceError(
                `Win32 kernel CAS write did not confirm clean outcome for "${target}": ${winRes.reason} (win32Error=${winRes.win32Error ?? "unknown"}); retaining pending receipt evidence.`,
                target,
                liveAfterErr,
                winRes.helperAlive !== true,
              );
            }
            targetMayBeMutated = false;
            await cleanupGuaranteedPreEffect();
            if (winRes.reason === "sharing_violation") {
              throw new FileSharingViolationError(
                `Target "${target}" is currently locked by another process (Win32 error ${winRes.win32Error ?? 32}); refused before write without mutating target.`,
                target,
                winRes.win32Error,
              );
            }
            if (winRes.reason === "cas_mismatch" || winRes.reason === "absent") {
              const liveActual =
                winRes.actualVersion ??
                (winRes.reason === "absent"
                  ? ABSENT_FILE_VERSION
                  : await computeFileResourceVersion(realWriteTarget));
              return {
                ok: false,
                reason: "cas_version_mismatch",
                expectedResourceVersion: input.expectedResourceVersion,
                actualResourceVersion: liveActual,
                target,
              };
            }
            throw new Error(
              `Win32 kernel CAS write failed before mutation for "${target}": ${winRes.reason} (win32Error=${winRes.win32Error ?? "unknown"}).`,
            );
          }
          targetMayBeMutated = true;
          committedBeforeVersion = winRes.beforeVersion;
        } else {
          if (input.expectedResourceVersion !== undefined) {
            const liveNow = await computeFileResourceVersion(realWriteTarget);
            if (liveNow !== input.expectedResourceVersion) {
              await cleanupGuaranteedPreEffect();
              return {
                ok: false,
                reason: "cas_version_mismatch",
                expectedResourceVersion: input.expectedResourceVersion,
                actualResourceVersion: liveNow,
                target,
              };
            }
          }
          try {
            await atomicRenameKeepSrcOnFail(tmpPath!, realWriteTarget);
            tmpPath = undefined;
            targetMayBeMutated = true;
          } catch (renameErr) {
            const tmpStillExists = await fs.stat(tmpPath!).then(
              () => true,
              () => false,
            );
            if (tmpStillExists) {
              await cleanupGuaranteedPreEffect();
              throw renameErr;
            }
            targetMayBeMutated = true;
            tmpPath = undefined;
            throw renameErr;
          }
        }
      } catch (err) {
        if (tmpPath) {
          await fs.unlink(tmpPath).catch(() => undefined);
          tmpPath = undefined;
        }
        if (targetMayBeMutated) {
          if (err instanceof PostCommitReceiptPersistenceError) {
            throw err;
          }
          const msg = err instanceof Error ? err.message : String(err);
          const liveVer = await computeFileResourceVersion(realWriteTarget).catch(() => "unknown");
          throw new PostCommitReceiptPersistenceError(
            `Target "${target}" may have been partially or fully mutated before error: ${msg}`,
            target,
            liveVer,
          );
        }
        await cleanupGuaranteedPreEffect();
        throw err;
      }

      try {
        if (input.onAfterTargetMutationBeforeReceiptForTest) {
          await input.onAfterTargetMutationBeforeReceiptForTest();
        }

        if (input.durableReceiptDir && effectKey) {
          const receipt: DurableFileWriteReceipt = {
            schemaVersion: 1,
            ...(input.callKey ? { callKey: input.callKey } : {}),
            effectIdempotencyKey: effectKey,
            target,
            committed: true,
            resourceVersionBefore: committedBeforeVersion,
            resourceVersionAfter: newVersion,
            ...(input.writerEpoch !== undefined ? { writerEpoch: input.writerEpoch } : {}),
            ...(input.dispatchPermit ? { dispatchPermit: input.dispatchPermit } : {}),
            contentSummary: input.contentSummary ?? `Committed write to ${target}`,
            timestampMs: Date.now(),
          };
          await persistDurableReceipt(input.durableReceiptDir, receipt);
          if (stagedPending) {
            await removePendingReceipt(input.durableReceiptDir, stagedPending).catch(() => undefined);
          }
        }
      } catch (recErr) {
        if (recErr instanceof PostCommitReceiptPersistenceError) {
          throw recErr;
        }
        const msg = recErr instanceof Error ? recErr.message : String(recErr);
        throw new PostCommitReceiptPersistenceError(
          `File "${target}" was already mutated to ${newVersion}, but finalizing the durable write receipt failed: ${msg}`,
          target,
          newVersion,
        );
      }

      return {
        ok: true,
        idempotentReplay: false,
        resourceVersionBefore: committedBeforeVersion,
        resourceVersionAfter: newVersion,
        target,
        ...(input.effectIdempotencyKey ? { effectIdempotencyKey: input.effectIdempotencyKey } : {}),
      };
    };

    let enteredUnderFence = false;
    try {
      if (input.verifyDispatchFence) {
        return await input.verifyDispatchFence({
          consumePermit: true,
          executeUnderFence: async (fenceCtx) => {
            enteredUnderFence = true;
            return await performMutationAndReceipt(fenceCtx);
          },
        });
      }
      if (input.durableReceiptDir && input.dispatchPermit) {
        await claimLocalPermitFile(input.durableReceiptDir, input.dispatchPermit);
      }
      enteredUnderFence = true;
      return await performMutationAndReceipt();
    } catch (fenceOrExecErr) {
      if (!enteredUnderFence) {
        await cleanupGuaranteedPreEffect();
      }
      throw fenceOrExecErr;
    }
  });
}

export async function reconcileDurableWriteReceipt(
  durableReceiptDir: string,
  callKeyOrEffectKey: string,
): Promise<ReconcileResult> {
  try {
    const receipt = await readReceiptEvidence(durableReceiptDir, callKeyOrEffectKey, true);
    if (receipt && receipt.committed) {
      return {
        state: "committed",
        writerStopped: true,
        outcome: {
          kind: "completed",
          content: receipt.contentSummary,
          isError: false,
          writeReceipt: {
            committed: true,
            target: receipt.target,
            effectIdempotencyKey: receipt.effectIdempotencyKey,
            resourceVersionAfter: receipt.resourceVersionAfter,
          },
        },
      };
    }
  } catch {
    // Corrupt or unreadable `.receipt.json` fails closed to `{ state: "unknown", writerStopped: false }`.
  }
  return {
    state: "unknown",
    writerStopped: false,
  };
}

function receiptPathForKey(dir: string, key: string): string {
  const hash = crypto.createHash("sha256").update(key, "utf8").digest("hex");
  return path.join(dir, `${hash}.receipt.json`);
}

function pendingReceiptPathForKey(dir: string, key: string): string {
  const hash = crypto.createHash("sha256").update(key, "utf8").digest("hex");
  return path.join(dir, `${hash}.pending.json`);
}

async function claimLocalPermitFile(receiptDir: string, dispatchPermit: string): Promise<void> {
  const permitsDir = path.join(receiptDir, "permits");
  await fs.mkdir(permitsDir, { recursive: true });
  const hash = crypto.createHash("sha256").update(dispatchPermit, "utf8").digest("hex");
  const permitPath = path.join(permitsDir, `${hash}.permit.json`);
  try {
    const fh = await fs.open(permitPath, "wx");
    try {
      await fh.writeFile(
        JSON.stringify({ dispatchPermit, pid: process.pid, claimedAtMs: Date.now() }),
        "utf8",
      );
      await fh.sync();
    } finally {
      await fh.close();
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      const staleErr = new Error(
        `Dispatch permit "${dispatchPermit}" was already consumed across instances.`,
      ) as Error & { code: string };
      staleErr.code = "stale_writer_epoch";
      throw staleErr;
    }
    throw err;
  }
}

async function readReceiptEvidence(dir: string, key: string, committed: true): Promise<DurableFileWriteReceipt | undefined>;
async function readReceiptEvidence(dir: string, key: string, committed: false): Promise<PendingFileWriteReceipt | undefined>;
async function readReceiptEvidence(dir: string, key: string, committed: boolean): Promise<DurableFileWriteReceipt | PendingFileWriteReceipt | undefined> {
  const entryPath = committed ? receiptPathForKey(dir, key) : pendingReceiptPathForKey(dir, key);
  let raw: string;
  try {
    raw = await fs.readFile(entryPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  const row: unknown = JSON.parse(raw);
  if (!row || typeof row !== "object") throw new Error("Invalid durable file receipt.");
  const r = row as Record<string, unknown>;
  const hash = (v: unknown) => typeof v === "string" && /^sha256:[0-9a-f]{64}$/u.test(v);
  if (r.schemaVersion !== 1 || r.committed !== committed ||
      typeof r.effectIdempotencyKey !== "string" || !r.effectIdempotencyKey ||
      (r.callKey !== undefined && typeof r.callKey !== "string") ||
      (key !== r.effectIdempotencyKey && key !== r.callKey) ||
      typeof r.target !== "string" || !path.isAbsolute(r.target) ||
      typeof r.contentSummary !== "string" || typeof r.timestampMs !== "number" || !Number.isFinite(r.timestampMs) ||
      (r.resourceVersionBefore !== ABSENT_FILE_VERSION && !hash(r.resourceVersionBefore)) ||
      !hash(committed ? r.resourceVersionAfter : r.expectedResourceVersionAfter)) {
    throw new Error("Invalid or mismatched durable file receipt.");
  }
  return row as DurableFileWriteReceipt | PendingFileWriteReceipt;
}

async function persistPendingReceipt(dir: string, pending: PendingFileWriteReceipt): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  const keys = new Set<string>([pending.effectIdempotencyKey]);
  if (pending.callKey) keys.add(pending.callKey);
  const serialized = JSON.stringify(pending);
  for (const key of keys) {
    await atomicWriteTextFile(pendingReceiptPathForKey(dir, key), serialized);
  }
}

async function removePendingReceipt(dir: string, pending: PendingFileWriteReceipt): Promise<void> {
  const keys = new Set<string>([pending.effectIdempotencyKey]);
  if (pending.callKey) keys.add(pending.callKey);
  for (const key of keys) {
    await fs.unlink(pendingReceiptPathForKey(dir, key)).catch(() => undefined);
  }
}

async function persistDurableReceipt(
  dir: string,
  receipt: DurableFileWriteReceipt,
): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  const keys = new Set<string>([receipt.effectIdempotencyKey]);
  if (receipt.callKey) keys.add(receipt.callKey);
  const serialized = JSON.stringify(receipt);
  for (const key of keys) {
    await atomicWriteTextFile(receiptPathForKey(dir, key), serialized);
  }
}
