import { createHash } from "node:crypto";
import { appendFile, readFile, readdir, rename, stat, truncate, writeFile } from "node:fs/promises";
import { createTempDir } from "@zhixing-ai/test-utils";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StaleWriterEpochError, type JournalRecord } from "../contracts.js";
import { FileTransactionalJournal } from "../durable-journal.js";
import { createInitialReducedRunState } from "../journal-state-reducer.js";

const hooks = vi.hoisted(() => ({
  beforeRead: undefined as ((path: string) => Promise<void>) | undefined,
  afterRead: undefined as ((path: string, value: string) => Promise<void>) | undefined,
  truncated: undefined as ((path: string) => Promise<void>) | undefined,
}));
vi.mock("node:fs/promises", async original => {
  const real = await original<typeof import("node:fs/promises")>();
  return {
    ...real,
    async readFile(...args: Parameters<typeof real.readFile>) {
      await hooks.beforeRead?.(String(args[0]));
      const value = await real.readFile(...args);
      if (typeof value === "string") await hooks.afterRead?.(String(args[0]), value);
      return value;
    },
    async truncate(...args: Parameters<typeof real.truncate>) {
      await real.truncate(...args);
      await hooks.truncated?.(String(args[0]));
    },
  };
});
afterEach(() => { hooks.beforeRead = hooks.afterRead = hooks.truncated = undefined; });

let rootDir: string;
const fresh = () => new FileTransactionalJournal({ rootDir });
const address = (runId: string) => ({ runId, inputId: "input", payloadDigest: "digest", writerEpoch: 1 });
const runPath = (id: string) => join(rootDir, "runs", createHash("sha256").update(id).digest("hex") + ".json");
const markerPath = (id: string) => join(rootDir, "tx", id + ".commit.json");
const note = (seq: number, value: string): JournalRecord["entry"] => ({
  kind: "canonical", item: { kind: "context_delta", key: "note", value, seq, digest: "digest" },
});

describe("file journal transaction tails", () => {
  beforeEach(async () => {
    rootDir = await createTempDir("journal-tail");
    await fresh().openRun(address("a"));
  });

  it("rereads under authority after the append commits between the last short read and the idle check", async () => {
    const path = runPath("a");
    let reader!: () => void, holdRead!: () => void, holdWrite!: () => void;
    const reading = new Promise<void>(resolve => { reader = resolve; });
    const interrupted = new Promise<void>(resolve => { holdRead = resolve; });
    const drained = new Promise<void>(resolve => { holdWrite = resolve; });
    let shortened = 0;
    let committed!: Promise<unknown>;
    hooks.beforeRead = async file => {
      if (file !== path) return;
      hooks.beforeRead = undefined;
      reader();
      await interrupted;
    };
    hooks.truncated = async file => {
      if (file !== path) return;
      holdRead();
      await drained;
    };
    hooks.afterRead = async (file, raw) => {
      if (file !== path || raw.includes("\n")) return;
      if (++shortened === 3) {
        holdWrite();
        await committed;
      }
    };
    const observed = fresh().snapshot("a");
    await reading;
    committed = fresh().append("a", 0, 1, [note(1, "written")]);
    try {
      expect(await observed).toMatchObject({ version: 1, items: [{ value: "written" }] });
      expect(shortened).toBe(3);
    } finally {
      holdWrite();
      await committed;
    }
  });

  it("does not recreate a vanished journal on a late read", async () => {
    const absent = join(rootDir, "absent");
    const reader = new FileTransactionalJournal({ rootDir: absent });
    expect(await reader.snapshot("a")).toBeUndefined();
    await expect(stat(absent)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("preserves independent writers across runs, transaction boundaries and UTF-16 identities", async () => {
    const domains = ["\ud800", "\ud801", "\ufffd", "\ud800\udc00"];
    for (const [i, conflictDomain] of domains.entries()) {
      const journal = fresh();
      const { version, created } = await journal.openRun(address(conflictDomain));
      expect(created).toBe(true);
      await journal.append(conflictDomain, version, 1, [{
        kind: "dispatch_intent", callKey: "same", toolName: "save", effectIdempotencyKey: "effect" + i,
        dispatchPermit: "permit" + i, argsDigest: "d", effectClass: "external", conflictDomain,
        targetResources: ["file:" + i], effectOutcome: "pending", writerLiveness: "alive",
      }]);
    }
    const reopened = fresh();
    for (const id of domains) {
      expect((await reopened.snapshot(id))?.runId).toBe(id);
      expect((await reopened.listUnverifiedWritersInDomain(id)).map(w => w.runId)).toEqual([id]);
    }
    expect((await reopened.listUnverifiedWritersInDomain("*")).map(w => w.runId).sort()).toEqual([...domains].sort());

    // Recreate the prior UTF-8 collision with just one surviving index row.
    const dir = join(rootDir, "domains");
    const legacy = createHash("sha256").update(domains[0]!).digest("hex") + ".json";
    for (const file of await readdir(dir)) {
      const row = JSON.parse(await readFile(join(dir, file), "utf8"));
      if (!domains.slice(0, 3).includes(row.conflictDomain)) continue;
      await rename(join(dir, file), join(dir, row.conflictDomain === domains[0] ? legacy : file + ".fixture"));
    }
    expect((await fresh().listUnverifiedWritersInDomain("*")).map(w => w.runId).sort()).toEqual([...domains].sort());
    for (const id of domains)
      expect((await fresh().listUnverifiedWritersInDomain(id)).map(w => w.runId)).toEqual([id]);
  });

  it("limits the redo marker and file growth to the new 4 KiB entry across 32 commits", async () => {
    const sizes: number[] = [];
    const journal = new FileTransactionalJournal({
      rootDir, onAfterMultiRunCommitMarker: async id => { sizes.push((await stat(markerPath(id))).size); },
    });
    const observer = fresh();
    expect(await observer.peekRunVersionHint("a")).toBe(0);
    const entries = Array.from({ length: 32 }, (_, i) => note(i + 1, "a".repeat(4096)));
    for (const [i, entry] of entries.entries()) {
      await journal.commitMultiRun([{ runId: "a", expectedVersion: i, writerEpoch: 1, entries: [entry] }]);
    }
    expect(sizes).toHaveLength(32);
    expect(Math.max(...sizes)).toBeLessThan(8192);
    expect((await stat(runPath("a"))).size).toBeLessThan(32 * 5120);
    expect(await observer.peekRunVersionHint("a")).toBe(32);
    expect((await fresh().read("a")).map(r => r.entry)).toEqual(entries);
  }, 15000);

  it("repairs a torn UTF-8 suffix, finishes the other run and never replays an older marker over newer work", async () => {
    await fresh().openRun(address("b"));
    await fresh().append("a", 0, 1, [note(1, "旧记录")]);
    let path = "";
    const crash = new FileTransactionalJournal({
      rootDir, onAfterMultiRunCommitMarker: async id => {
        path = markerPath(id);
        throw new Error("lost acknowledgement");
      },
    });
    await expect(crash.commitMultiRun([
      { runId: "a", expectedVersion: 1, writerEpoch: 1, entries: [note(2, "下一条")] },
      { runId: "b", expectedVersion: 0, writerEpoch: 1, entries: [note(1, "同时提交")] },
    ])).rejects.toThrow("lost acknowledgement");
    const marker = await readFile(path, "utf8");
    const { offset, batch } = JSON.parse(marker).runUpdates[0].doc;
    const bytes = Buffer.from("," + JSON.stringify(batch));
    await truncate(runPath("a"), offset);
    await appendFile(runPath("a"), bytes.subarray(0, bytes.indexOf("下") + 1));
    expect(await fresh().peekRunVersionHint("a")).toBe(Number.MAX_SAFE_INTEGER);
    expect((await fresh().read("b")).map(r => r.entry)).toEqual([note(1, "同时提交")]);
    expect((await fresh().read("a")).map(r => r.entry)).toEqual([note(1, "旧记录"), note(2, "下一条")]);
    await fresh().append("a", 2, 1, [note(3, "后续")]);
    await writeFile(path, marker);
    expect((await fresh().read("a", 2)).map(r => r.entry)).toEqual([note(3, "后续")]);
    expect(await readdir(join(rootDir, "tx"))).toEqual([]);
  });

  it("preserves receipts, consumed permits and live writers through a cut and an epoch-only claim", async () => {
    const claim = { runId: "a", writerEpoch: 1, callKey: "writer", dispatchPermit: "permit" };
    const receipt = { runId: "a", commandId: "__proto__", status: "consumed" } as const;
    await fresh().append("a", 0, 1, [
      { kind: "dispatch_intent", callKey: claim.callKey, dispatchPermit: claim.dispatchPermit,
        toolName: "store", effectIdempotencyKey: "effect", argsDigest: "digest", targetResources: [],
        conflictDomain: "x", effectOutcome: "pending", writerLiveness: "alive" },
      { kind: "command_receipt", commandId: receipt.commandId, digest: "d", receipt },
    ]);
    await fresh().claimDispatchPermit(claim);
    await expect(fresh().claimDispatchPermit(claim)).rejects.toThrow(/already consumed/);
    await fresh().compactRun("a");
    await expect(fresh().claimDispatchPermit(claim)).rejects.toThrow(/already consumed/);
    await fresh().claimRun("a", 2);
    await expect(fresh().append("a", 2, 1, [note(1, "stale")])).rejects.toBeInstanceOf(StaleWriterEpochError);
    expect((await fresh().getCommandReceipt("a", receipt.commandId))?.receipt).toEqual(receipt);
    expect(await fresh().listUnverifiedWritersInDomain("x")).toMatchObject([{ callKey: claim.callKey }]);
    await fresh().append("a", 2, 2, [
      { kind: "writer_state_update", callKey: claim.callKey, writerLiveness: "terminated_verified" },
    ]);
    expect(await fresh().isWriterVerifiedTerminated("a", claim.callKey)).toBe(true);
    expect(await fresh().listUnverifiedWritersInDomain("x")).toEqual([]);
  });

  it("reads a v1 checkpoint and rejects valid JSON with damaged committed contents", async () => {
    const path = runPath("a");
    await writeFile(path, JSON.stringify({ schemaVersion: 1, ...createInitialReducedRunState(address("a")) }));
    await fresh().append("a", 0, 1, [note(1, "alpha")]);
    await fresh().append("a", 1, 1, [note(2, "bravo")]);
    expect((await fresh().read("a")).map(r => r.entry)).toEqual([note(1, "alpha"), note(2, "bravo")]);
    await writeFile(path, (await readFile(path, "utf8")).replace("bravo", "wrong"));
    await expect(fresh().snapshot("a")).rejects.toThrow(/checksum/);
    expect(await fresh().peekRunVersionHint("a")).toBe(Number.MAX_SAFE_INTEGER);
    await expect(fresh().append("a", 2, 1, [note(3, "bad")])).rejects.toThrow(/checksum/);
  });
});
