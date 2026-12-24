import { copyFile, lstat, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  type DurableLogCheckpoint,
  FileArtifactStore,
  FileAuthorityCommitLog,
} from "@zhixing-ai/core/authority";
import type { ArtifactRef } from "@zhixing-ai/core/contracts";
import { acquireFileLock, ensureDurableDirectory, syncDirectory } from "@zhixing-ai/core/persistence";
import { canonicalize } from "@zhixing-ai/core/protocol";

interface RestorePoint {
  readonly transferId: string;
  readonly checkpoint: DurableLogCheckpoint;
  readonly identity?: Buffer;
}

const durableWrite = { flag: "wx", mode: 0o600, flush: true } as const;

async function inspect(file: string) {
  try {
    return await lstat(file);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function readIdentity(file: string): Promise<Buffer | undefined> {
  const info = await inspect(file);
  if (!info) return undefined;
  if (!info.isFile() || !info.size) throw new Error("Invalid authority identity companion");
  return readFile(file);
}

function manifest(
  point: RestorePoint,
  origin: DurableLogCheckpoint,
  envelopeCount: number,
  retained: readonly ArtifactRef[],
  createdAt: string,
) {
  return {
    v: 1,
    transferId: point.transferId,
    createdAt,
    checkpoint: point.checkpoint,
    checkpointLsn: point.checkpoint.lsn,
    ...(point.checkpoint.lsn > 0 ? { originCheckpoint: origin } : {}),
    envelopeCount,
    hasAuthorityLog: true,
    hasAuthorityWal: true,
    hasAuthorityIdentity: point.identity !== undefined,
    authorityLogFile: "authority.log",
    artifacts: [...retained].sort((left, right) => left.digest.localeCompare(right.digest)),
  };
}

/** 新写与复用都只从副本冷开，不能依赖原日志、原制品或清单自报的文件存在性。 */
async function verifyRestorePointRecoverable(dir: string, point: RestorePoint): Promise<boolean> {
  try {
    const wal = await inspect(path.join(dir, "authority.log"));
    if (!wal?.isFile() || wal.size !== point.checkpoint.frameEndOffset) return false;
    const identity = await readIdentity(path.join(dir, "authority.log.identity"));
    if (point.identity ? !identity?.equals(point.identity) : identity !== undefined) return false;

    const artifacts = new FileArtifactStore(path.join(dir, "artifacts"));
    const probe = new FileAuthorityCommitLog(dir, artifacts, { readOnly: true, owner: false });
    try {
      if (canonicalize(await probe.checkpoint()) !== canonicalize(point.checkpoint)) return false;
      const replay = await probe.readAll();
      const envelopes: unknown = JSON.parse(await readFile(path.join(dir, "authority-envelopes.json"), "utf8"));
      if (!Array.isArray(envelopes) || envelopes.length !== replay.length ||
          replay.some((item, index) => canonicalize(item) !== canonicalize(envelopes[index]))) return false;

      const saved = JSON.parse(await readFile(path.join(dir, "restore-point.json"), "utf8"));
      if (typeof saved?.createdAt !== "string" || !Array.isArray(saved.artifacts)) return false;
      const expected = manifest(point, await probe.originCheckpoint(), replay.length,
        await probe.retainedArtifactReferences(), new Date(saved.createdAt).toISOString());
      saved.artifacts.sort((left: { digest: string }, right: { digest: string }) => left.digest.localeCompare(right.digest));
      if (canonicalize(saved) !== canonicalize(expected)) return false;
      for (const ref of expected.artifacts) {
        if (!(await inspect(artifacts.pathFor(ref)))?.isFile()) return false;
        if (!await artifacts.has(ref)) return false; // 文件仓流式核验实际字节数和 SHA-256。
      }
      return true;
    } finally {
      await probe.stopStorageMaintenance();
    }
  } catch {
    return false;
  }
}

async function* readArtifact(store: FileArtifactStore, ref: ArtifactRef) {
  const limit = 1024 * 1024;
  // 空制品同样须验证源文件存在，不能从引用凭空生成。
  let offset = 0;
  do {
    const bytes = await store.readRange(ref, offset, limit);
    yield bytes;
    offset += bytes.length;
  } while (offset < ref.bytes);
}

export async function preserveFileRestorePoint(input: Readonly<{
  root: string;
  transferId: string;
  log: FileAuthorityCommitLog;
  checkpoint: DurableLogCheckpoint;
  now?: () => number;
}>): Promise<void> {
  const { root, transferId, log, checkpoint } = input;
  const dir = path.join(root, transferId);
  const pending = path.join(root, `.${transferId}.pending`);
  await ensureDurableDirectory(root);
  // 同一转移重放共用一个发布位置，复制和冷验期间不占用本机权威写锁。
  const release = await acquireFileLock(path.join(root, `.${transferId}.lock`), {
    staleMs: 30_000, waitMs: 10_000, resourceName: "Disaster recovery restore point",
  });
  try {
    const wal = await inspect(log.logPath);
    if (!wal?.isFile() || wal.size !== checkpoint.frameEndOffset) {
      throw new Error("Live authority WAL is missing or has changed");
    }
    const point = { transferId, checkpoint, identity: await readIdentity(log.identityPath) };
    const existing = await inspect(dir);
    if (existing && !existing.isDirectory()) throw new Error("Invalid restore point directory");
    if (existing && await verifyRestorePointRecoverable(dir, point)) return;

    await rm(pending, { recursive: true, force: true });
    await ensureDurableDirectory(path.join(pending, "artifacts"));
    try {
      const envelopes = await log.readAll();
      const saved = manifest(point, await log.originCheckpoint(), envelopes.length,
        await log.retainedArtifactReferences(), new Date(input.now?.() ?? Date.now()).toISOString());
      const artifacts = new FileArtifactStore(path.join(pending, "artifacts"));
      for (const ref of saved.artifacts) {
        await artifacts.putVerifiedStream(ref, readArtifact(log.artifactStore, ref));
      }

      const walCopy = path.join(pending, "authority.log");
      await copyFile(log.logPath, walCopy);
      const handle = await open(walCopy, "r+");
      try { await handle.sync(); } finally { await handle.close(); }
      if (point.identity) await writeFile(path.join(pending, "authority.log.identity"), point.identity, durableWrite);
      await writeFile(path.join(pending, "authority-envelopes.json"), JSON.stringify(envelopes), durableWrite);
      await writeFile(path.join(pending, "restore-point.json"), JSON.stringify(saved), durableWrite);
      if (!await verifyRestorePointRecoverable(pending, point)) {
        throw new Error("Preserved live restore point failed recoverability verification");
      }
      await syncDirectory(pending);
      if (existing) await rm(dir, { recursive: true, force: true });
      await rename(pending, dir);
      await syncDirectory(root);
    } catch (error) {
      await rm(pending, { recursive: true, force: true });
      throw error;
    }
  } finally {
    await release();
  }
}
