import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs/promises";
import { createTempDir } from "@zhixing-ai/test-utils";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FileArtifactSpillStore } from "../artifact-spill.js";
import {
  acquireCrossProcessFileLock,
  atomicRenameKeepSrcOnFail,
  withCrossProcessFileLock,
} from "../file-lock.js";

const hooks = vi.hoisted(() => ({
  before: undefined as ((op: string, file: string) => void) | undefined,
}));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return {
    ...real,
    readFile: (...args: Parameters<typeof real.readFile>) => {
      hooks.before?.("read", String(args[0]));
      return real.readFile(...args);
    },
    rename: (from: string, to: string) => {
      hooks.before?.("rename", to);
      return real.rename(from, to);
    },
    unlink: (file: string) => {
      hooks.before?.("unlink", file);
      return real.unlink(file);
    },
    opendir: (file: string) => {
      hooks.before?.("scan", file);
      return real.opendir(file);
    },
  };
});

let root: string;
beforeEach(async () => {
  root = await createTempDir("artifact-reclaim");
});
afterEach(async () => {
  hooks.before = undefined;
});

const moduleUrl = (name: string) => pathToFileURL(resolve(__dirname, "../../dist", name)).href;
const child = (source: string, ...args: string[]) => promisify(execFile)(
  process.execPath, ["--input-type=module", "-e", source, root, ...args],
  { env: {}, encoding: "utf8", windowsHide: true, timeout: 12_000 },
);
const fault = (code: string) => Object.assign(new Error(code), { code });

it("revalidates the abandoned guard under its own guard before retiring the main owner", async () => {
  const seed = spawn(process.execPath, ["-e", ""], { env: {}, windowsHide: true, stdio: "ignore" });
  await once(seed, "exit");
  for (const name of ["main.lock", "main.lock.reclaim"]) {
    await fs.writeFile(join(root, name), JSON.stringify({ pid: seed.pid, token: name }));
  }

  // Pause B with the *old* guard in hand while A installs its live guard. Resume A on
  // B's attempt (never on B's entry). The old implementation would retire A's main lock.
  const contender = `
    import fs from "node:fs/promises";
    import { join } from "node:path";
    import { syncBuiltinESMExports } from "node:module";
    import { setTimeout as pause } from "node:timers/promises";
    const [root, url, who] = process.argv.slice(1);
    const file = join(root, "main.lock"), guard = file + ".reclaim";
    const reach = name => fs.writeFile(join(root, name), "");
    async function wait(name) {
      const deadline = Date.now() + 5000;
      while (!await fs.stat(join(root, name)).catch(() => undefined)) {
        if (Date.now() >= deadline) throw Error("Missing checkpoint " + name);
        await pause(5);
      }
    }
    const { readFile, link, rename } = fs;
    let paused = false;
    fs.readFile = async (path, ...args) => {
      const raw = await readFile(path, ...args);
      if (who === "B" && path === guard && !paused) {
        paused = true;
        await reach("old-read");
        await wait("A-retiring");
      }
      return raw;
    };
    fs.link = async (from, to) => {
      try { return await link(from, to); }
      catch (error) {
        if (who === "B" && paused && to === guard) await reach("B-attempt");
        throw error;
      }
    };
    fs.rename = async (from, to) => {
      if (from === file && to.includes(".dead-")) {
        if (who === "A") {
          await reach("A-retiring");
          await wait("B-attempt");
        } else {
          await reach("B-attempt");
          await wait("A-entered");
        }
      }
      return rename(from, to);
    };
    syncBuiltinESMExports();
    const { withCrossProcessFileLock } = await import(url);
    if (who === "A") await wait("old-read");
    await withCrossProcessFileLock(file, async () => {
      const inside = join(root, "inside");
      await fs.mkdir(inside);
      await reach(who + "-entered");
      await pause(100);
      if (JSON.parse(await readFile(file, "utf8")).pid !== process.pid) throw Error("owner changed");
      await fs.rmdir(inside);
      console.log(who);
    }, { lockAcquireTimeoutMs: 8000 });
  `;
  const done = await Promise.allSettled(
    ["A", "B"].map((who) => child(contender, moduleUrl("file-lock.js"), who)),
  );
  expect(done.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value.stdout.trim();
  })).toEqual(["A", "B"]);
  expect((await fs.readdir(root)).filter((name) => name.startsWith("main.lock"))).toEqual([]);
}, 16_000);

it.each(["EIO", "EACCES"])("never treats %s while reading an aged guard or main owner as proof of death", async (code) => {
  const lock = join(root, "main.lock");
  for (const target of [lock, lock + ".reclaim"]) {
    if (target !== lock) {
      await fs.writeFile(lock, JSON.stringify({ pid: process.pid, token: "old", hostReleased: true }));
    }
    const live = JSON.stringify({ pid: process.pid, token: "alive" });
    await fs.writeFile(target, live);
    await fs.utimes(target, new Date(0), new Date(0));
    let hits = 0;
    hooks.before = (op, file) => {
      if (op === "read" && file === target) {
        hits++;
        throw fault(code);
      }
    };
    await expect(withCrossProcessFileLock(lock, async () => "unexpected", {
      lockAcquireTimeoutMs: 160, staleLockAgeMs: 100,
    })).rejects.toThrow(/Timed out/);
    hooks.before = undefined;
    expect(hits).toBeGreaterThan(0);
    expect(await fs.readFile(target, "utf8")).toBe(live);
  }
});

it("cancels queued and cross-process waits without letting a successor bypass the owner", async () => {
  const lock = join(root, "fifo.lock");
  let release!: () => void;
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const first = withCrossProcessFileLock(lock, async () => { entered(); await hold; });
  await ready;
  const queued = new AbortController();
  const direct = new AbortController();
  const log: string[] = [];
  const waiting = withCrossProcessFileLock(lock, async () => log.push("cancelled"), { signal: queued.signal });
  const successor = withCrossProcessFileLock(lock, async () => log.push("next"));
  const other = acquireCrossProcessFileLock(lock, { signal: direct.signal });
  try {
    queued.abort();
    await expect(waiting).rejects.toBe(queued.signal.reason);
    await pause(40);
    direct.abort();
    await expect(other).rejects.toBe(direct.signal.reason);
    expect(log).toEqual([]);
  } finally {
    release();
    await Promise.all([first, successor]);
  }
  expect(log).toEqual(["next"]);
});

it("checks cancellation before each rename and keeps the source when retry is vetoed", async () => {
  const src = join(root, "source"), dst = join(root, "target");
  await fs.writeFile(src, "payload");
  let checks = 0, attempts = 0;
  hooks.before = (op, file) => {
    if (op === "rename" && file === dst) {
      attempts++;
      throw fault("EBUSY");
    }
  };
  await expect(atomicRenameKeepSrcOnFail(src, dst, [1], async () => {
    if (++checks === 2) throw fault("cancelled");
  })).rejects.toThrow("cancelled");
  expect([checks, attempts]).toEqual([2, 1]);
  expect(await fs.readFile(src, "utf8")).toBe("payload");
});

const store = (maxTotalBytes = 20) => new FileArtifactSpillStore({
  rootDir: root, maxArtifactCount: 1, maxTotalBytes, retentionTtlMs: 60_000,
});
const put = (s: FileArtifactSpillStore, payload: string) => s.writeSpill({
  chunks: [Buffer.from(payload)], totalBytes: Buffer.byteLength(payload),
  sha256: createHash("sha256").update(payload).digest("hex"),
});
const page = async (s: FileArtifactSpillStore, id: string) =>
  Buffer.from(await s.readPage(id, 0, 5)).toString();
const blobs = () => fs.readdir(join(root, "blobs"));
const indexIds = async () => Object.keys(JSON.parse(await fs.readFile(join(root, "index.json"), "utf8")).entries);

it.each(["prune", "pressure", "publish"])("survives index EIO during %s and reopens with one readable blob", async (at) => {
  const s = at === "pressure"
    ? new FileArtifactSpillStore({ rootDir: root, retentionTtlMs: 0, maxTotalBytes: 5 })
    : store();
  if (at !== "publish") await put(s, "hello");
  hooks.before = (op, file) => {
    if (op === "rename" && file === join(root, "index.json")) throw fault("EIO");
  };
  await expect(at === "prune" ? s.prune(Date.now() + 90_000) : put(s, "old"))
    .rejects.toMatchObject({ code: "EIO" });
  hooks.before = undefined;
  expect(await blobs()).toHaveLength(1);
  const fresh = store();
  if (at !== "publish") expect(await page(fresh, (await indexIds())[0]!)).toBe("hello");
  const ref = await put(fresh, "hello");
  expect(await page(fresh, ref.spillId)).toBe("hello");
  expect(await blobs()).toEqual([ref.sha256 + ".bin"]);
  expect(await indexIds()).toEqual([ref.spillId]);
  await fs.unlink(join(root, "blobs", ref.sha256 + ".bin"));
  expect(await put(fresh, "hello")).toEqual(ref);
  expect(await page(fresh, ref.spillId)).toBe("hello");
});

it("blocks growth after failed physical deletion, including a stream opened before retirement", async () => {
  const s = store(8);
  const ref = await put(s, "hello");
  const writer = await s.openSpillStream();
  await writer.write(Buffer.from("a"));
  hooks.before = (op, file) => {
    if (op === "unlink" && file.endsWith(".bin")) throw fault("EACCES");
  };
  await expect(s.prune(Date.now() + 90_000)).rejects.toMatchObject({ code: "EACCES" });
  expect(await indexIds()).toEqual([]);
  expect(await blobs()).toEqual([ref.sha256 + ".bin"]);
  await expect(writer.write(Buffer.from("bcde"))).rejects.toMatchObject({ code: "EACCES" });
  await expect(put(store(8), "abcde")).rejects.toMatchObject({ code: "EACCES" });
  hooks.before = undefined;
  const replacement = await put(store(8), "abcde");
  expect(await blobs()).toEqual([replacement.sha256 + ".bin"]);
  expect(await indexIds()).toEqual([replacement.spillId]);
});

it("reconciles a real kill after blob sync and before publication", async () => {
  const source = `
    import fs from "node:fs/promises";
    import { join } from "node:path";
    import { createHash } from "node:crypto";
    import { syncBuiltinESMExports } from "node:module";
    const [rootDir, url] = process.argv.slice(1);
    const rename = fs.rename;
    fs.rename = async (from, to) => {
      if (to === join(rootDir, "index.json")) {
        await fs.writeFile(join(rootDir, "cut"), "blob-ready");
        process.kill(process.pid, "SIGKILL");
      }
      return rename(from, to);
    };
    syncBuiltinESMExports();
    const { FileArtifactSpillStore } = await import(url);
    await new FileArtifactSpillStore({ rootDir, maxTotalBytes: 5, maxArtifactCount: 1 })
      .writeSpill({ chunks: [Buffer.from("first")], totalBytes: 5,
        sha256: createHash("sha256").update("first").digest("hex") });
  `;
  await expect(child(source, moduleUrl("durable.js"))).rejects.toThrow();
  expect(await fs.readFile(join(root, "cut"), "utf8")).toBe("blob-ready");
  expect(await blobs()).toHaveLength(1);
  const fresh = store(5);
  const ref = await put(fresh, "other");
  expect(await page(fresh, ref.spillId)).toBe("other");
  expect(await blobs()).toEqual([ref.sha256 + ".bin"]);
  expect(await indexIds()).toEqual([ref.spillId]);
}, 16_000);

it("honours a pin arriving during index replacement and enforces count and byte ceilings", async () => {
  const a = store(8), b = store(8);
  const ref = await put(a, "hello");
  let pinned = false;
  hooks.before = (op, file) => {
    if (op === "rename" && file === join(root, "index.json") && !pinned) {
      pinned = true;
      a.pin(ref.spillId);
    }
  };
  expect((await b.prune(Date.now() + 90_000)).removedIds).toEqual([]);
  hooks.before = undefined;
  expect(pinned).toBe(true);
  try {
    expect(await page(b, ref.spillId)).toBe("hello");
    await expect(put(b, "abc")).rejects.toMatchObject({ limitKind: "max_artifact_count" });
    await expect(put(b, "abcd")).rejects.toMatchObject({ limitKind: "max_total_bytes" });
  } finally {
    a.unpin(ref.spillId);
  }
  expect((await b.prune(Date.now() + 90_000)).removedIds).toEqual([ref.spillId]);
});

it("streams 100 MiB with bounded blob inventory work and exact page boundaries", async () => {
  const chunk = Buffer.alloc(1024 * 1024, 7);
  const totalBytes = 100 * chunk.length;
  const s = new FileArtifactSpillStore({
    rootDir: root, maxTotalBytes: totalBytes, maxArtifactBytes: totalBytes,
  });
  const writer = await s.openSpillStream();
  const hash = createHash("sha256");
  let scans = 0;
  hooks.before = (op, file) => {
    if (op === "scan" && file === join(root, "blobs")) scans++;
  };
  try {
    for (let i = 0; i < 100; i++) {
      chunk[0] = i;
      hash.update(chunk);
      await writer.write(chunk);
    }
    const ref = await writer.finish({ sha256: hash.digest("hex"), totalBytes, inlineBytes: 32 });
    expect(scans).toBeLessThanOrEqual(2);
    expect(Array.from(await s.readPage(ref.spillId, 99 * chunk.length - 1, 3))).toEqual([7, 99, 7]);
    expect(Array.from(await s.readPage(ref.spillId, totalBytes - 1, 3))).toEqual([7]);
  } finally {
    await writer.abort?.();
  }
}, 40_000);
