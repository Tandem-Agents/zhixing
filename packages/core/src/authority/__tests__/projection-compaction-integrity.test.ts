import { readFile, readdir, writeFile, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { createTempDir } from "@zhixing-ai/test-utils";
import { expect, it, vi } from "vitest";
import { canonicalize } from "../../protocol/index.js";
import { FileArtifactStore } from "../artifact-store.js";
import { FileAuthorityCommitLog } from "../commit-log.js";
import { FileDurableProjectionIndex, durableProjectionVersionDirectoryName } from "../durable-projection-index.js";
import { AuthorityCacheIntegrity, projectionIndexMac } from "../startup-proofs.js";

const fault = vi.hoisted(() => ({ point: "", handles: [] as FileHandle[] }));
vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, open: async (...args: Parameters<typeof fs.open>) => {
    const file = path.basename(String(args[0]));
    if (!fault.point || !/^\.?segment-[a-f0-9]+\.(data|offsets)(\.tmp)?$/u.test(file)) return fs.open(...args);
    if (fault.point === "offsets-open" && file.endsWith(".offsets.tmp")) throw Error(fault.point);
    const handle = await fs.open(...args);
    fault.handles.push(handle);
    if (fault.point === "write" && file.endsWith(".data.tmp")) handle.writeFile = async () => { throw Error("write"); };
    if (fault.point === "data-close" && file.endsWith(".data.tmp") ||
        fault.point === "offsets-close" && file.endsWith(".offsets.tmp") ||
        fault.point === "scan-close" && file.endsWith(".data") && fault.handles.length === 1) {
      const close = handle.close.bind(handle);
      handle.close = async () => { await close(); throw Error(fault.point); };
    }
    return handle;
  } };
});

const checkpoint = (lsn: number) => ({ source: { logId: "test", lsn, frameEndOffset: 64 + lsn,
  prefixDigest: `sha256:${lsn.toString(16).padStart(64, "0")}` as const } });

async function failsWithoutLeaks(point: string, expected: number, operation: () => Promise<unknown>) {
  fault.point = point;
  try {
    await expect(operation()).rejects.toThrow(point);
    expect(fault.handles).toHaveLength(expected);
    expect.soft(fault.handles.filter(handle => handle.fd !== -1), point).toHaveLength(0);
  } finally {
    fault.point = "";
    await Promise.allSettled(fault.handles.splice(0).map(handle => handle.close()));
  }
}

it("closes every segment file on partial open, failed write close and failed scan close", async () => {
  const rootDir = await createTempDir("projection-handle-failure");
  const index = new FileDurableProjectionIndex({ rootDir, projectionId: "files", reducerVersion: 1, managedRecovery: true });
  const value = "x".repeat(70_000);
  try {
    await index.initialize(checkpoint(0), checkpoint(1));
    index.publish(await index.prepare([{ kind: "put", key: "b", value }]), checkpoint(1));
    const rebuild = () => index.completeRebuild(checkpoint(1), false);
    await failsWithoutLeaks("offsets-open", 1, rebuild);
    for (const point of ["write", "data-close", "offsets-close"]) await failsWithoutLeaks(point, 2, rebuild);
    expect(index.publishedCheckpoints()).toEqual(checkpoint(0));
    expect(await readdir(rootDir)).toEqual(["manifest.json"]);
    expect(await rebuild()).toBe(true);
    index.publish(await index.prepare([{ kind: "put", key: "a", value }]), checkpoint(2));
    await index.flush();
    // 刚读完增量 a，基段 b 的两个文件尚在用。增量关闭报错时也要释放基段。
    await failsWithoutLeaks("scan-close", 4, () => index.scan({}, 1));
    expect((await index.scan({}, 3)).entries.map(row => row.key)).toEqual(["a", "b"]);
  } finally { await index.stopStorageMaintenance(); }
});

it("compacts the contiguous prefix before a short tail, with cold rows equal to the authority log", async () => {
  const root = await createTempDir("projection-mixed-prefix");
  const integrity = new AuthorityCacheIntegrity(Buffer.alloc(32, 37));
  const open = () => {
    const log = new FileAuthorityCommitLog(root, new FileArtifactStore(path.join(root, "artifacts")), { integrity });
    const index = log.durableProjection<{ key: string; value: string }>({
      projectionId: "mixed", reducerVersion: 1, authenticated: true, inputs: { streams: ["control"] },
      reduce: envelope => envelope.entries.map(({ body }) => ({ kind: "put", key: body.key, value: body.value })),
    });
    return { log, index };
  };
  const first = open();
  try {
    // 先写 49 条等长记录，末尾短键能塞进第一个 1 MiB 基段，之前的长键却放不下。
    for (let group = 0; group < 5; group++) {
      await first.log.append(Array.from({ length: 10 }, (_, i) => {
        const key = String(group * 10 + i).padStart(2, "0");
        return { stream: "control" as const, body: { key, value: key === "49" ? "ok" : key.repeat(11_000) } };
      }));
      await first.index.flushCheckpoint!();
    }
    await first.log.maintainIdleProjections(async () => {}, new AbortController().signal);
    expect((await first.index.scan({}, 51)).entries.map(row => row.key)).toEqual(
      Array.from({ length: 50 }, (_, i) => String(i).padStart(2, "0")));
  } finally { await first.log.stopStorageMaintenance(); }
  const cold = open();
  try {
    const rows = await cold.log.readStream<{ key: string; value: string }>("control");
    expect(rows).toHaveLength(50);
    expect(await cold.index.getMany(rows.map(row => row.body.key))).toEqual(rows.map(row => row.body.value));
    expect((await cold.index.checkpoints()).authority).toEqual(await cold.log.checkpoint());
  } finally { await cold.log.stopStorageMaintenance(); }
});

it("rebuilds a signed v3 manifest with a missing key once, retaining the published generation", async () => {
  const root = await createTempDir("projection-v3");
  const integrity = new AuthorityCacheIntegrity(Buffer.alloc(32, 39));
  const projectionId = "upgrade";
  const dir = path.join(root, "projections", durableProjectionVersionDirectoryName(projectionId, 1));
  const file = path.join(dir, "manifest.json");
  const writer = new FileAuthorityCommitLog(root, new FileArtifactStore(path.join(root, "artifacts")), { integrity });
  try {
    // 让清单、日志头和一条存活记录都成立，仅漏掉另一个应由同一事实生成的键。
    await writer.append([{ stream: "control", body: 1 }]);
    const projection = writer.durableProjection({ projectionId, reducerVersion: 1, authenticated: true, inputs: { streams: ["control"] },
      reduce: () => [{ kind: "put", key: "other", value: 1 }] });
    await projection.checkpoints();
  } finally { await writer.stopStorageMaintenance(); }
  const { integrity: _mac, ...legacy } = JSON.parse(await readFile(file, "utf8"));
  expect(legacy.baseRoot).toBeDefined();
  legacy.formatVersion = 3;
  const mac = projectionIndexMac("manifest", [Buffer.from(canonicalize(legacy))], integrity)!;
  await writeFile(file, canonicalize({ ...legacy, integrity: mac.toString("hex") }));
  let replayed = 0;
  for (const readOnly of [true, false, false]) {
    const log = new FileAuthorityCommitLog(root, new FileArtifactStore(path.join(root, "artifacts")), { integrity, readOnly });
    try {
      const projection = log.durableProjection({ projectionId, reducerVersion: 1, authenticated: true, inputs: { streams: ["control"] },
        reduce: () => { replayed++; return [{ kind: "put", key: "lost", value: 1 }, { kind: "put", key: "other", value: 1 }]; } });
      expect(await projection.getMany(["lost", "other"])).toEqual([1, 1]);
      const current = JSON.parse(await readFile(file, "utf8"));
      if (readOnly) expect(current.formatVersion).toBe(3);
      else expect(current.generation).toBeGreaterThan(legacy.generation);
    } finally { await log.stopStorageMaintenance(); }
  }
  expect(replayed).toBe(2);
});
