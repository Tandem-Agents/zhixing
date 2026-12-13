import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { getEventListeners } from "node:events";
import { ResourceLockCoordinator, resourceKeySetsOverlap } from "@zhixing-ai/agent-engine";
import { createAgentEngine, FileTransactionalJournal } from "@zhixing-ai/agent-engine/durable";
import { withCrossProcessFileLock } from "@zhixing-ai/agent-engine/file-lock";
import { createTempDir } from "@zhixing-ai/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEditTool } from "../edit.js";
import {
  computeFileResourceVersion, reconcileDurableWriteReceipt,
  resolveCasTargetAndLockPaths, writeFileWithCas,
} from "../file-cas.js";
import { resolveCanonicalFileResourceKeys } from "../file-identity.js";
import { createGlobTool } from "../glob.js";
import { createWriteTool } from "../write.js";

describe("file effects retain their admitted identity through the last write gate", () => {
  let cwd: string;
  beforeEach(async () => { cwd = await createTempDir("r83-files"); });
  afterEach(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });

  it("lets independent CAS and cancellation finish while a submitted write drains its receipt", async () => {
    const rootDir = join(cwd, "journal");
    const journal = new FileTransactionalJournal({ rootDir });
    const peer = new FileTransactionalJournal({ rootDir });
    const app = createAgentEngine({ journal: peer, modelPort: {
      canContinue: () => false,
      async *stream(request) {
        yield { type: "turn_start" };
        if (!request.abortSignal.aborted) await new Promise<void>(resolve =>
          request.abortSignal.addEventListener("abort", () => resolve(), { once: true }));
      },
    } });
    const other = await app.open("other", {
      target: { provider: "script", endpoint: "test", protocol: "openai-responses", model: "fixture", authDomain: "test" },
      input: "unrelated",
    }, "input");
    const runId = "files";
    await journal.openRun({ runId, inputId: "input", payloadDigest: "files", writerEpoch: 1 });
    const targets = ["a", "b", "stale"];
    for (const name of targets) await fs.writeFile(join(cwd, name), "initial");
    const entries = await Promise.all(targets.map(async name => ({
      kind: "dispatch_intent" as const, callKey: name, toolName: "write", argsDigest: name,
      effectIdempotencyKey: name, dispatchPermit: "permit-" + name, effectClass: "stateful_local" as const,
      targetResources: await resolveCanonicalFileResourceKeys(join(cwd, name), cwd),
      conflictDomain: "files", effectOutcome: "pending" as const, writerLiveness: "alive" as const,
    })));
    await journal.append(runId, 0, 1, entries);
    const receipts = join(cwd, "receipts");
    const write = async (name: string, pause?: () => Promise<void>) => writeFileWithCas({
      filePath: join(cwd, name), callKey: name, effectIdempotencyKey: name, content: "done-" + name,
      expectedResourceVersion: await computeFileResourceVersion(join(cwd, name)), requireStrongCasGuarantee: process.platform === "win32",
      writerEpoch: 1, dispatchPermit: "permit-" + name, durableReceiptDir: receipts,
      verifyDispatchFence: opts => peer.createFenceVerifier().verify({
        runId, callKey: name, writerEpoch: 1, dispatchPermit: "permit-" + name, ...opts,
      }),
      onAfterTargetMutationBeforeReceiptForTest: pause,
    });
    let leave!: () => void, mark!: () => void;
    const hold = new Promise<void>(resolve => { leave = resolve; });
    const entered = new Promise<void>(resolve => { mark = resolve; });
    const a = write("a", async () => { mark(); await hold; });
    await Promise.race([entered, a.then(() => { throw new Error("missing target commit"); })]);
    let claimed = false;
    const takeover = journal.claimRun(runId, 2).then(() => { claimed = true; });
    const b = write("b");
    const cancelled = app.submit("other", "stop", { type: "cancel" }).then(() => other.waitForTerminal());
    try {
      const progress = await Promise.race([
        Promise.all([b, cancelled]),
        new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), 1800)),
      ]);
      expect(progress?.[0].ok).toBe(true);
      expect(progress?.[1].status).toBe("cancelled");
      expect(claimed).toBe(false);
    } finally {
      leave();
      await Promise.allSettled([a, b, cancelled, takeover]);
    }
    expect((await a).ok).toBe(true);
    await takeover;
    expect((await reconcileDurableWriteReceipt(receipts, "a")).state).toBe("committed");
    await expect(write("stale")).rejects.toThrow();
    expect(await fs.readFile(join(cwd, "stale"), "utf8")).toBe("initial");
  }, 15000);

  it("keeps an old writer exclusive through alias mkdir, creation, replacement and a cold lock rebuild", async () => {
    const dir = join(cwd, "real"), alias = join(cwd, "alias");
    await fs.mkdir(dir);
    await fs.symlink(dir, alias, process.platform === "win32" ? "junction" : "dir");
    const file = join(dir, "a", "b", "item"), link = join(alias, "a", "b", "item");
    const keys = (target: string) => resolveCanonicalFileResourceKeys(target, cwd);
    const before = await keys(link);
    const beforeLocks = (await resolveCasTargetAndLockPaths(link)).lockPaths;
    await fs.mkdir(join(dir, "a", "b"), { recursive: true });
    const middle = await keys(file);
    await fs.writeFile(file, "one");
    const hard = join(cwd, "hard");
    await fs.link(file, hard);
    const after = await keys(file);
    expect(resourceKeySetsOverlap(after, await keys(hard))).toBe(true);
    expect(resourceKeySetsOverlap(before, middle)).toBe(true);
    expect(resourceKeySetsOverlap(before, after)).toBe(true);
    expect((await resolveCasTargetAndLockPaths(file)).lockPaths.some(k => beforeLocks.includes(k))).toBe(true);
    await fs.rename(file, join(dir, "old"));
    await fs.writeFile(file, "two");
    const coordinator = new ResourceLockCoordinator();
    const hold = await coordinator.acquire(JSON.parse(JSON.stringify(before)), "write");
    try {
      expect(coordinator.tryLocal({ keys: await keys(file), mode: "read" })).toBeFalsy();
      const other = coordinator.tryLocal({ keys: await keys(file + "2"), mode: "write" });
      expect(other).toBeTruthy();
      other?.release();
    } finally { hold.release(); }
  });

  it.each(["write", "edit"])("cancels a queued %s without a late commit", async kind => {
    const file = join(cwd, "item");
    await fs.writeFile(file, "before");
    const { lockPaths } = await resolveCasTargetAndLockPaths(file);
    const ac = new AbortController();
    const tool = kind === "write" ? createWriteTool() : createEditTool();
    await withCrossProcessFileLock(lockPaths[0]!, async () => {
      const call = tool.call({ path: file, content: "after", old_string: "before", new_string: "after" },
        { workingDirectory: cwd, abortSignal: ac.signal });
      await vi.waitFor(() => expect(getEventListeners(ac.signal, "abort")).not.toHaveLength(0));
      ac.abort();
      expect(await call).toMatchObject({
        isError: true, writeReceipt: { committed: false },
        executionEvidence: { writerStopped: true, effectNotStarted: true, effectFailedCleanly: true },
      });
    });
    await withCrossProcessFileLock(lockPaths[0]!, async () => {
      expect(await fs.readFile(file, "utf8")).toBe("before");
    });
  });

  it.each(["absent", "replace", "edit"])("cancels %s inside the final epoch fence and clears temporary evidence", async mode => {
    const file = join(cwd, "item"), receipts = join(cwd, "receipts");
    const ac = new AbortController();
    if (mode !== "absent") await fs.writeFile(file, "before");
    const expected = mode === "replace" ? undefined : await computeFileResourceVersion(file);
    await expect(writeFileWithCas({
      filePath: file, content: "after", callKey: "c", durableReceiptDir: receipts,
      abortSignal: ac.signal, expectedResourceVersion: expected, unmanagedWriterProtection: "exclusive_managed_scope",
      async verifyDispatchFence<T>(opts?: { executeUnderFence?: () => Promise<T> }) {
        if (!opts?.executeUnderFence) return undefined as T;
        ac.abort();
        return opts.executeUnderFence();
      },
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(await fs.readFile(file, "utf8").catch(() => "missing")).toBe(mode === "absent" ? "missing" : "before");
    expect(await fs.readdir(receipts)).toEqual([]);
    expect((await fs.readdir(cwd)).filter(f => f.startsWith(".zhixing-tmp"))).toEqual([]);
  });

  it("does not retry a failed rename after cancellation", async () => {
    const file = join(cwd, "item"), ac = new AbortController();
    const rename = fs.rename.bind(fs);
    let attempts = 0;
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (String(to).toLowerCase() === file.toLowerCase()) {
        attempts++;
        ac.abort();
        throw Object.assign(new Error("sharing"), { code: "EBUSY" });
      }
      return rename(from, to);
    });
    syncBuiltinESMExports();
    const result = await createWriteTool().call({ path: file, content: "after" },
      { workingDirectory: cwd, abortSignal: ac.signal });
    expect(result.writeReceipt?.committed).toBe(false);
    expect(attempts).toBe(1);
    await expect(fs.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses a different file at the same authorized path even with identical bytes", async () => {
    const file = join(cwd, "item");
    await fs.writeFile(file, "old");
    const targetResources = await resolveCanonicalFileResourceKeys(file, cwd);
    const swap = async () => {
      await fs.rename(file, join(cwd, "saved"));
      await fs.writeFile(file, "old");
    };
    await expect(writeFileWithCas({
      filePath: file, content: "new", targetResources, onBeforeFinalCommitForTest: swap,
    })).rejects.toMatchObject({ effectNotStarted: true });
    const result = await createWriteTool().call({ path: file, content: "new" }, { workingDirectory: cwd, targetResources });
    expect(result.writeReceipt?.committed).toBe(false);
    expect(await fs.readFile(file, "utf8")).toBe("old");
  });

  it("uses one committed receipt for either identifier without folding lone surrogates", async () => {
    const dir = join(cwd, "receipts");
    const ids = ["\ud800", "\ud801", "\ufffd"];
    for (const [i, id] of ids.entries()) {
      const filePath = join(cwd, "item" + i);
      const args = { filePath, content: "data", durableReceiptDir: dir, callKey: "call" + id, effectIdempotencyKey: id };
      expect((await writeFileWithCas(args)).ok).toBe(true);
      for (const key of [id, args.callKey]) {
        expect(await reconcileDurableWriteReceipt(dir, key)).toMatchObject({
          state: "committed", outcome: { writeReceipt: { target: filePath, effectIdempotencyKey: id } },
        });
      }
    }
    expect((await fs.readdir(dir)).filter(name => name.endsWith(".receipt.json"))).toHaveLength(ids.length);
  });

  it("preserves a real receipt when cancellation arrives after mutation", async () => {
    const file = join(cwd, "item"), receipts = join(cwd, "receipts");
    const ac = new AbortController();
    const result = await writeFileWithCas({
      filePath: file, content: "after", callKey: "c", durableReceiptDir: receipts,
      abortSignal: ac.signal, onAfterTargetMutationBeforeReceiptForTest: () => ac.abort(),
    });
    expect(result.ok).toBe(true);
    expect(await fs.readFile(file, "utf8")).toBe("after");
    expect(await reconcileDurableWriteReceipt(receipts, "c")).toMatchObject({ state: "committed" });
  });

  it("limits stat concurrency, counts allowed paths, retains the newest 200 and stops traversal on abort", async () => {
    for (let i = 0; i < 220; i++) await fs.writeFile(join(cwd, String(i) + ".txt"), "x");
    const stat = fs.stat.bind(fs);
    let active = 0, peak = 0, allowed = 0;
    const order = new Map<string, number>();
    vi.spyOn(fs, "stat").mockImplementation((async (file: string) => {
      peak = Math.max(peak, ++active);
      try {
        const value = await stat(file);
        value.mtimeMs = order.get(file)!;
        return value;
      } finally { active--; }
    }) as typeof fs.stat);
    syncBuiltinESMExports();
    const tool = createGlobTool();
    const result = await tool.call({ pattern: "*.txt" }, {
      workingDirectory: cwd, authorizeFileAccess: async ({ path }) => {
        if (path === join(cwd, "9.txt")) throw Object.assign(new Error("deny"), { name: "SecurityBlockError" });
        order.set(path, ++allowed);
      },
    });
    const lines = result.content.split("\n");
    expect(peak).toBeGreaterThan(0);
    expect(peak).toBeLessThanOrEqual(16);
    expect(allowed).toBe(219);
    expect(lines[0]).toContain("Found 219 files, showing first 200");
    expect(lines.slice(1)).toEqual([...order.keys()].reverse().slice(0, 200).map(f => f.slice(cwd.length + 1) + "  (1 B)"));
    const ac = new AbortController();
    let visits = 0;
    const aborted = await tool.call({ pattern: "*.txt" }, {
      workingDirectory: cwd, abortSignal: ac.signal,
      authorizeFileAccess: async () => { if (++visits === 3) ac.abort(); },
    });
    expect(aborted.isError).toBe(true);
    expect(visits).toBe(3);
  });
});
