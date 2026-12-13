import { createHash } from "node:crypto";
import { once } from "node:events";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { createTempDir } from "@zhixing-ai/test-utils";
import { expect, it } from "vitest";
import { FileArtifactSpillStore, FileTransactionalJournal } from "../durable.js";

it("retires a stopped worker's reader, active segment and wait without retiring an unresolved write", async () => {
  const rootDir = await createTempDir("worker-hold");
  const journal = new FileTransactionalJournal({ rootDir });
  const artifacts = { rootDir: join(rootDir, "artifacts"), maxArtifactCount: 1, retentionTtlMs: 0 };
  const store = new FileArtifactSpillStore(artifacts);
  const bytes = Buffer.from("first");
  const { spillId } = await store.writeSpill({
    chunks: [bytes], totalBytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"),
  });
  for (const runId of ["old", "new"]) {
    await journal.openRun({ runId, writerEpoch: 1, inputId: runId, payloadDigest: runId });
  }
  const call = { kind: "tool", toolName: "work", runId: "old", callKey: "p", writerEpoch: 1 } as const;
  const moduleUrl = new URL("../../dist/durable.js", import.meta.url).href;
  const worker = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    const { rootDir, artifacts, spillId, call, moduleUrl } = workerData;
    (async () => {
      const { FileArtifactSpillStore, FileTransactionalJournal } = await import(moduleUrl);
      const journal = new FileTransactionalJournal({rootDir});
      new FileArtifactSpillStore(artifacts).pin(spillId);
      if (!await journal.tryAcquireExecutionSlot({ ...call, resources: {
        conflictDomain: "report", mode: "read", keys: ["report:A"], segmentId: "parent" } })) throw Error("no segment");
      await journal.tryAcquireExecutionSlot({ ...call, callKey: "child", resources: {
        conflictDomain: "report", mode: "write", keys: ["report:B"], segmentId: "child", parentCallKey: "p",
        waiting: { localBlockers: () => ["other"], register() {} } } });
      parentPort.postMessage("held");
      parentPort.on("message", () => {});
    })();
  `, { eval: true, execArgv: [], env: {}, workerData: { rootDir, artifacts, spillId, call, moduleUrl } });
  const take = (name: string) => journal.tryAcquireExecutionSlot({ ...call, runId: "new",
    resources: { mode: "write", keys: ["report:" + name], conflictDomain: "report" } });
  const markers = () => readdir(join(rootDir, "executions"));
  try {
    await once(worker, "message");
    expect(store.isPinned(spillId)).toBe(true);
    expect((await store.prune(Date.now() + 1000)).removedIds).toEqual([]);
    expect(await take("A")).toBeUndefined();
    expect(await take("B")).toBeUndefined();
    expect(await markers()).toHaveLength(2);
    await journal.append("old", 0, 1, [{ kind: "dispatch_intent", callKey: "w", toolName: "work",
      effectClass: "external", effectIdempotencyKey: "effect", argsDigest: "{}", conflictDomain: "report",
      targetResources: ["report:C"], writerLiveness: "alive", effectOutcome: "pending", dispatchPermit: "w" }]);
  } finally {
    await worker.terminate();
  }
  const peer = new FileArtifactSpillStore(artifacts);
  expect(peer.isPinned(spillId)).toBe(false);
  expect((await peer.prune(Date.now() + 1000)).removedIds).toEqual([spillId]);
  for (const name of ["A", "B"]) {
    const release = await take(name);
    expect(release).toBeDefined();
    await release!();
  }
  expect(await markers()).toEqual([]);
  expect(await take("C")).toBeUndefined();
  await journal.append("old", 1, 1, [
    { kind: "writer_state_update", callKey: "w", writerLiveness: "terminated_verified" },
  ]);
  const release = await take("C");
  expect(release).toBeDefined();
  await release!();
}, 15_000);
