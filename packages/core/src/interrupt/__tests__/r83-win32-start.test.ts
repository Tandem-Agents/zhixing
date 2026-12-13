import cp from "node:child_process";
import { createHash } from "node:crypto";
import { getEventListeners } from "node:events";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { createTempDir } from "@zhixing-ai/test-utils";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execManagedCommand, spawnDetachedBackgroundProcess, spawnDetachedBackgroundProcessAsync } from "../managed-process.js";
import { ensureWin32JobRunnerExe, runWin32KernelCasWrite } from "../win32-job-runner.js";

describe.runIf(process.platform === "win32")("Win32 parent release gates", () => {
  let cwd: string;
  beforeEach(async () => { cwd = await createTempDir("win32-ack"); });
  afterEach(async () => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  });

  it.each([258, 259])("distinguishes process exit from its numeric result %i", async code => {
    const result = await execManagedCommand("exit /b " + code, { cwd, timeoutMs: 5000 });
    expect(result.exitCode).toBe(code);
    expect(result.proof).toMatchObject({ rootExited: true, descendantsExited: true, pipesClosed: true, writerStopped: true });
    const job = await spawnDetachedBackgroundProcessAsync({
      command: process.execPath, args: ["-e", "process.exit(" + code + ")"], cwd,
    });
    await vi.waitFor(() => expect(job.isAlive()).toBe(false), { timeout: 4000 });
    expect((await job.terminateAndVerify()).writerStopped).toBe(true);
  }, 12000);

  it("keeps a distant deadline through preparation and real process startup", async () => {
    const result = await execManagedCommand("echo ok", { cwd, timeoutMs: 30 * 86_400_000 });
    expect(result.terminatedBy).toBeUndefined();
    expect(result.exitCode).toBe(0);
    expect(result.proof.writerStopped).toBe(true);
  });

  it.each(["missing root", "missing directory"])("never delivers a watcher as root on %s", async reason => {
    const request = reason === "missing root"
      ? { command: join(cwd, "missing-program.exe"), cwd }
      : { command: process.execPath, cwd: join(cwd, "missing-directory"), args: ["-e", ""] };
    await ensureWin32JobRunnerExe();
    await expect(spawnDetachedBackgroundProcessAsync(request)).rejects.toThrow();
    expect(() => spawnDetachedBackgroundProcess(request)).toThrow();
    await new Promise(resolve => setImmediate(resolve));
  });

  it("does not spawn when cancellation wins during asynchronous preparation", async () => {
    const ac = new AbortController();
    const spawn = vi.spyOn(cp, "spawn");
    syncBuiltinESMExports();
    const result = execManagedCommand("echo ran > executed.txt", { cwd, signal: ac.signal, timeoutMs: 8000 });
    ac.abort();
    expect(await result).toMatchObject({ terminatedBy: "abort", proof: { effectNotStarted: true, writerStopped: true } });
    expect(spawn.mock.calls.some(([, args]) => Array.isArray(args) && args.includes("--command-b64"))).toBe(false);
    expect(getEventListeners(ac.signal, "abort")).toHaveLength(0);
    expect(await fs.readdir(cwd)).toEqual([]);
  });

  it("a bound suspended command never executes when cancelled on the ready byte", async () => {
    await ensureWin32JobRunnerExe();
    const ac = new AbortController();
    const spawn = cp.spawn.bind(cp);
    vi.spyOn(cp, "spawn").mockImplementation(((...args: Parameters<typeof cp.spawn>) => {
      const child = spawn(...args);
      child.stdout?.once("data", () => ac.abort());
      return child;
    }) as typeof cp.spawn);
    syncBuiltinESMExports();
    const result = await execManagedCommand("echo ran > executed.txt", { cwd, signal: ac.signal, timeoutMs: 8000 });
    expect(result).toMatchObject({
      terminatedBy: "abort",
      proof: { suspendedSpawn: true, jobObjectBound: true, effectNotStarted: true,
        rootExited: true, descendantsExited: true, pipesClosed: true, writerStopped: true },
    });
    expect(await fs.readdir(cwd)).toEqual([]);
  }, 15000);

  it("does not leak control bytes into stdout", async () => {
    const chunks: Buffer[] = [];
    const result = await execManagedCommand("echo ok", {
      cwd, timeoutMs: 8000, onStdoutChunk: chunk => { chunks.push(chunk); },
    });
    expect(result.proof.writerStopped).toBe(true);
    expect(Buffer.concat(chunks).toString().trim()).toBe("ok");
  }, 15000);

  it.each(["pid", "open", "write"])("checks cancellation at the %s boundary of native CAS", async step => {
    const targetPath = join(cwd, "target"), stagedContentPath = join(cwd, "staged");
    await fs.writeFile(targetPath, "old");
    await fs.writeFile(stagedContentPath, "new");
    const ac = new AbortController();
    let checks = 0;
    const result = await runWin32KernelCasWrite({
      targetPath, stagedContentPath,
      expectedSha256Hex: createHash("sha256").update("old").digest("hex"),
      signal: ac.signal,
      onHelperReadyBeforeOpen: () => { if (step === "pid") ac.abort(); },
      beforeCommit: async () => { if (++checks === (step === "open" ? 1 : 2)) ac.abort(); },
    });
    expect(checks).toBe(step === "pid" ? 0 : step === "open" ? 1 : 2);
    expect(result).toMatchObject({ ok: false, mutated: false });
    expect(await fs.readFile(targetPath, "utf8")).toBe("old");
  }, 15000);
});
