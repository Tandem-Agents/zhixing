import path from "node:path";
import { copyFile, mkdir, stat } from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import { createTempDir } from "@zhixing-ai/test-utils";
import { canonicalize } from "../../protocol/index.js";
import { ArtifactLifecycleIndex } from "../artifact-lifecycle-index.js";
import { FileArtifactStore } from "../artifact-store.js";
import { FileArtifactTemporaryPresenceStore } from "../artifact-temporary-presence.js";
import { FileResumableArtifactReceiver } from "../assignment-artifacts.js";
import { FileAuthorityCommitLog } from "../commit-log.js";
import { AuthenticatedFrameIndex, decodeFrameIndexRow } from "../frame-index.js";
import { AUTHORITY_RECOVERY_BUDGET } from "../recovery-work.js";
import { AuthorityCacheIntegrity } from "../startup-proofs.js";
import { AUTHORITY_WAL_HEADER_BYTES } from "../wal-frame.js";

const projection = "authority-retained-references";
const budget = AUTHORITY_RECOVERY_BUDGET;
const opened: (FileAuthorityCommitLog | ArtifactLifecycleIndex)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const resource of opened.splice(0).reverse()) await resource.stopStorageMaintenance();
});

async function fixture() {
  const root = await createTempDir("checkpoint-replay");
  const artifacts = new FileArtifactStore(path.join(root, "artifacts"));
  const integrity = new AuthorityCacheIntegrity(Buffer.alloc(32, 57));
  const open = (directory = "authority") => {
    const log = new FileAuthorityCommitLog(path.join(root, directory), artifacts, {
      integrity, verifiedViewLimits: { bytes: 0, frames: 0 }, lockSessionLingerMs: 60_000, lockSessionMaxHoldMs: 60_000,
    });
    const temporaryArtifacts = new FileArtifactStore(path.join(root, "temporary"));
    const lifecycle = new ArtifactLifecycleIndex({
      rootDir: path.join(root, directory, "derived"), artifacts, logs: [log], ownsSourceLogs: false,
      temporaryArtifacts,
      temporaryPresence: new FileArtifactTemporaryPresenceStore(path.join(root, "temporary", ".presence")),
      receiver: new FileResumableArtifactReceiver(temporaryArtifacts, path.join(root, "partials"), { maxArtifactBytes: 1_024 }),
    });
    opened.push(log, lifecycle);
    return { log, lifecycle };
  };
  const backup = async (checkpointId: string, payload = checkpointId) => {
    const chunk = await artifacts.put(Buffer.from(payload));
    const envelopeRef = await artifacts.put(Buffer.from(canonicalize({ v: 1, checkpointId, chunks: [{ ...chunk, seq: 0 }] })));
    return {
      refs: [envelopeRef, chunk], envelopeRef,
      created: { stream: "checkpoint", body: { t: "checkpoint-created", checkpointId, envelopeRef } },
      released: { stream: "checkpoint", body: { t: "checkpoint-superseded", checkpointId } },
    };
  };
  // 同一日志、不同派生目录，模拟旧版本尚无当前投影。制品仍在同一仓。
  const rebuild = async (source: FileAuthorityCommitLog, directory: string) => {
    const target = open(directory);
    await mkdir(target.log.rootDir);
    await copyFile(source.logPath, target.log.logPath);
    await target.log.checkpoint();
    return target;
  };
  return { artifacts, open, backup, rebuild };
}

/** 逐个数实际进入回调的帧，按物理锁累计；只看外层 readTail 参数会漏掉归约内的回扫。 */
function observe(log: FileAuthorityCommitLog) {
  const pages = new Map<string, { rows: number[]; bytes: number }>();
  const scan = AuthenticatedFrameIndex.prototype.scanRows;
  const spy = vi.spyOn(AuthenticatedFrameIndex.prototype, "scanRows").mockImplementation(
    async function (this: AuthenticatedFrameIndex, from, to, visit) {
      const { ino, birthtimeNs } = await stat(path.join(log.rootDir, ".commit-log.lock"), { bigint: true });
      const key = `${ino}/${birthtimeNs}`;
      const page = pages.get(key) ?? { rows: [], bytes: 0 };
      pages.set(key, page);
      return scan.call(this, from, to, (lsn, bytes) => {
        const row = decodeFrameIndexRow(bytes, lsn);
        page.rows.push(lsn);
        page.bytes += row.frameEndOffset - row.payloadOffset + AUTHORITY_WAL_HEADER_BYTES;
        return visit(lsn, bytes);
      });
    });
  return () => {
    spy.mockRestore();
    for (const { rows, bytes } of pages.values()) {
      expect(rows.length).toBeLessThanOrEqual(budget.pageFrames);
      if (rows.length > 1) expect(bytes).toBeLessThanOrEqual(budget.pageBytes);
    }
    return [...pages.values()].flatMap(page => page.rows);
  };
}

it("replays only the two new frames after a healthy restart and reads nothing after the next checkpoint", async () => {
  const { open, backup } = await fixture();
  const first = open();
  const n = 8;
  for (let i = 0; i < n; i++) await first.log.append([{ stream: "control", body: { i } }]);
  await first.lifecycle.catchUp();
  await first.lifecycle.checkpoint();
  const current = await backup("current");
  await first.log.append([current.created]);
  await first.log.append([{ stream: "checkpoint", body: { t: "checkpoint-replicated", checkpointId: "current" } }]);
  await first.lifecycle.stopStorageMaintenance();
  await first.log.stopStorageMaintenance();

  for (const expected of [[n + 1, n + 2], []]) {
    const { log, lifecycle } = open();
    await log.prepareProjections([projection], "writer-ready");
    const finish = observe(log);
    await lifecycle.catchUp();
    expect(finish()).toEqual(expected);
    expect(await lifecycle.retainedAtCurrentHead(current.refs)).toEqual({ status: "current", retained: current.refs });
    await lifecycle.checkpoint();
    await lifecycle.stopStorageMaintenance();
    await log.stopStorageMaintenance();
  }
});

it("bounds each source lock across distant disaster and supersession facts, even with lifecycle replay first", async () => {
  const { open, artifacts, backup, rebuild } = await fixture();
  const source = open().log;
  const archived = await backup("reused", "archive");
  const current = await backup("reused", "local");
  const gone = await backup("gone");
  const present = await backup("present");
  const sameFrame = await backup("same-frame");
  await source.append<unknown>([archived.created, archived.released]);
  const pad = async () => {
    for (let i = 0; i < budget.pageFrames; i++) await source.append([{ stream: "control", body: { i, text: "x".repeat(18_000) } }]);
  };
  await pad();
  await source.append([{ stream: "transfer:anchor-current", body: {
    v: 1, t: "disaster-anchor-installed", transferId: "restore", sourceHead: await source.checkpoint(),
    commit: { mode: "disaster-recovery", transferId: "restore" },
  } }]);
  await source.append([current.created, gone.created, present.created]);
  await pad();
  await source.append<unknown>([gone.released, present.released, sameFrame.created, sameFrame.released]);
  await source.stopStorageMaintenance();
  for (const item of [archived, gone, sameFrame]) await artifacts.delete(item.envelopeRef);
  const candidates = [archived, current, gone, present, sameFrame].flatMap(item => item.refs);
  for (const first of ["single", "lifecycle"]) {
    const { log, lifecycle } = await rebuild(source, first);
    const finish = observe(log);
    if (first === "lifecycle") await lifecycle.synchronize();
    await log.prepareProjections([projection], "writer-ready");
    if (first === "single") await lifecycle.synchronize();
    expect(finish().length).toBeGreaterThan(budget.pageFrames);
    expect(await log.retainedArtifactReferences(candidates)).toEqual(current.refs);
    expect(await log.releasedLeafReferences()).toEqual(expect.arrayContaining(present.refs));
    expect(await lifecycle.retainedAtCurrentHead(candidates)).toEqual({ status: "current", retained: current.refs });
  }
}, 60_000);

it("rejects an absent active package even after a different package is superseded", async () => {
  const { open, artifacts, backup, rebuild } = await fixture();
  const source = open().log;
  const active = await backup("active");
  const other = await backup("other");
  await source.append([active.created, other.created]);
  await source.append([other.released]);
  await source.stopStorageMaintenance();
  await artifacts.delete(active.envelopeRef);
  const { log, lifecycle } = await rebuild(source, "cold");
  await expect(log.prepareProjections([projection])).rejects.toMatchObject({ code: "artifact-missing" });
  await expect(lifecycle.catchUp()).rejects.toMatchObject({ code: "artifact-missing" });
});
