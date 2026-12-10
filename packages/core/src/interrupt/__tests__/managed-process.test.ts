import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  UnverifiedProcessTerminationError,
  Win32JobBindFailedError,
  execManagedCommand,
  isPidAlive,
  spawnDetachedBackgroundProcess,
  spawnDetachedBackgroundProcessAsync,
} from "../managed-process.js";

describe("Managed OS Process Tree (Win32 Suspended-Spawn Job Object / POSIX Process Group)", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "zx-managed-proc-"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  });

  it("kills BOTH root shell and spawned grandchild process tree on abort and verifies all 3 proofs (rootExited, descendantsExited, pipesClosed)", async () => {
    const pidFile = path.join(tmpDir, "grandchild.pid");
    const tickFile = path.join(tmpDir, "grandchild.ticks");
    const childScript = path.join(tmpDir, "spawn-tree.cjs");

    await fs.writeFile(
      childScript,
      [
        'const fs = require("node:fs");',
        'const { spawn } = require("node:child_process");',
        `const pidFile = ${JSON.stringify(pidFile)};`,
        `const tickFile = ${JSON.stringify(tickFile)};`,
        'if (process.argv[2] === "--grandchild") {',
        '  fs.writeFileSync(pidFile, String(process.pid), "utf8");',
        '  setInterval(() => { fs.appendFileSync(tickFile, "t\\n"); }, 50);',
        '  setTimeout(() => {}, 60000);',
        "} else {",
        '  const gc = spawn(process.execPath, [__filename, "--grandchild"], { stdio: "inherit" });',
        '  setTimeout(() => {}, 60000);',
        "}",
      ].join("\n"),
      "utf8",
    );

    const ac = new AbortController();
    const runPromise = execManagedCommand(`node "${childScript}"`, {
      cwd: tmpDir,
      timeoutMs: 15_000,
      signal: ac.signal,
      killGraceMs: 1_500,
      pipeDrainGraceMs: 800,
    });

    // Wait until grandchild has definitely started and written its PID.
    const waitDeadline = Date.now() + 8_000;
    let grandchildPid = 0;
    while (Date.now() < waitDeadline) {
      try {
        const raw = await fs.readFile(pidFile, "utf8");
        const parsed = Number.parseInt(raw.trim(), 10);
        if (Number.isInteger(parsed) && parsed > 0) {
          grandchildPid = parsed;
          break;
        }
      } catch {
        // wait
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(grandchildPid).toBeGreaterThan(0);
    expect(isPidAlive(grandchildPid)).toBe(true);

    ac.abort();
    const res = await runPromise;

    expect(res.terminatedBy).toBe("abort");
    expect(res.proof.rootExited).toBe(true);
    expect(res.proof.descendantsExited).toBe(true);
    expect(res.proof.pipesClosed).toBe(true);
    expect(res.proof.writerStopped).toBe(true);
    if (process.platform === "win32") {
      expect(res.proof.jobObjectBound).toBe(true);
      expect(res.proof.suspendedSpawn).toBe(true);
      expect(res.proof.activeProcessesRemaining).toBe(0);
    }

    // Confirm grandchild is genuinely dead and writes ZERO further ticks.
    expect(isPidAlive(grandchildPid)).toBe(false);
    const ticksAfterKill = await fs.readFile(tickFile, "utf8").catch(() => "");
    await new Promise((r) => setTimeout(r, 200));
    const ticksLater = await fs.readFile(tickFile, "utf8").catch(() => "");
    expect(ticksLater).toBe(ticksAfterKill);
  }, 15_000);

  it("throws UnverifiedProcessTerminationError (writerStopped=false) without hanging when any of the 3 exit proofs fails", async () => {
    const ac = new AbortController();
    const cmd = process.platform === "win32" ? "ping -n 30 127.0.0.1" : "sleep 30";
    setTimeout(() => ac.abort(), 150);

    await expect(
      execManagedCommand(cmd, {
        cwd: tmpDir,
        timeoutMs: 10_000,
        signal: ac.signal,
        overrideExitProofForTest: (proof) => ({
          ...proof,
          pipesClosed: false,
          writerStopped: false,
        }),
      }),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof UnverifiedProcessTerminationError &&
        err.writerStopped === false &&
        err.noExternalJob === true &&
        err.proof.pipesClosed === false
      );
    });
  }, 10_000);

  it("allows explicitly detached background tasks to survive and be independently verified & terminated", async () => {
    const handle = spawnDetachedBackgroundProcess({
      command: process.execPath,
      args: ["-e", "setTimeout(() => {}, 30000)"],
      cwd: tmpDir,
      jobId: "bg-detached-1",
    });

    try {
      expect(handle.jobId).toBe("bg-detached-1");
      expect(handle.isAlive()).toBe(true);

      // Survives briefly without holding any stdio pipes.
      await new Promise((r) => setTimeout(r, 150));
      expect(handle.isAlive()).toBe(true);

      const proof = await handle.terminateAndVerify(1_000);
      expect(proof.detachedBackground).toBe(true);
      expect(proof.rootExited).toBe(true);
      expect(proof.descendantsExited).toBe(true);
      expect(proof.writerStopped).toBe(true);
      expect(handle.isAlive()).toBe(false);
    } finally {
      if (handle.isAlive()) {
        await handle.terminateAndVerify(500);
      }
    }
  }, 10_000);

  it("throws UnverifiedProcessTerminationError (stopReason=natural_exit, writerStopped=false) even on exitCode 0 when any of the 3 exit proofs fails", async () => {
    const cmd = process.platform === "win32" ? "cmd /c echo ok" : "echo ok";
    await expect(
      execManagedCommand(cmd, {
        cwd: tmpDir,
        timeoutMs: 10_000,
        overrideExitProofForTest: (proof) => ({
          ...proof,
          descendantsExited: false,
          writerStopped: false,
        }),
      }),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof UnverifiedProcessTerminationError &&
        err.stopReason === "natural_exit" &&
        err.writerStopped === false &&
        err.proof.descendantsExited === false
      );
    });
  }, 10_000);

  it("fails closed before ResumeThread (zero side effect) when Win32 Job Object binding fails while CREATE_SUSPENDED", async () => {
    if (process.platform !== "win32") return;
    const markerFile = path.join(tmpDir, "must-not-exist.txt");
    const cmd = `node -e "require('fs').writeFileSync(${JSON.stringify(markerFile)}, 'RAN')"`;
    await expect(
      execManagedCommand(cmd, {
        cwd: tmpDir,
        timeoutMs: 10_000,
        simulateWin32BindFailureForTest: true,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof Win32JobBindFailedError &&
        err.effectNotStarted === true &&
        err.effectFailedCleanly === true &&
        err.writerStopped === true &&
        err.proof.jobObjectBound === false
      );
    });
    await expect(fs.access(markerFile)).rejects.toThrow();
  }, 15_000);

  it("tracks and terminates detached background descendant trees even after the detached root process exits", async () => {
    const gcPidFile = path.join(tmpDir, "detached-gc.pid");
    const spawnerScript = path.join(tmpDir, "detached-tree.cjs");
    await fs.writeFile(
      spawnerScript,
      [
        'const fs = require("node:fs");',
        'const { spawn } = require("node:child_process");',
        `const gcPidFile = ${JSON.stringify(gcPidFile)};`,
        'if (process.argv[2] === "--gc") {',
        '  fs.writeFileSync(gcPidFile, String(process.pid), "utf8");',
        "  setTimeout(() => {}, 60000);",
        "} else {",
        '  const child = spawn(process.execPath, [__filename, "--gc"], { detached: true, stdio: "ignore", windowsHide: true });',
        "  child.unref();",
        "  setTimeout(() => process.exit(0), 250);",
        "}",
      ].join("\n"),
      "utf8",
    );

    const handle = spawnDetachedBackgroundProcess({
      command: process.execPath,
      args: [spawnerScript],
      cwd: tmpDir,
      jobId: "bg-detached-tree-1",
    });

    try {
      let gcPid = 0;
      const deadline = Date.now() + 8_000;
      while (Date.now() < deadline) {
        try {
          const parsed = Number.parseInt((await fs.readFile(gcPidFile, "utf8")).trim(), 10);
          if (Number.isInteger(parsed) && parsed > 0) {
            gcPid = parsed;
            break;
          }
        } catch {
          // wait
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(gcPid).toBeGreaterThan(0);
      expect(isPidAlive(gcPid)).toBe(true);

      // Wait for root script to exit while grandchild is STILL alive.
      await new Promise((r) => setTimeout(r, 450));
      expect(isPidAlive(gcPid)).toBe(true);
      expect(handle.isAlive()).toBe(true);

      const proof = await handle.terminateAndVerify(2_000);
      expect(proof.detachedBackground).toBe(true);
      expect(proof.rootExited).toBe(true);
      expect(proof.descendantsExited).toBe(true);
      expect(proof.writerStopped).toBe(true);
      expect(isPidAlive(gcPid)).toBe(false);
      expect(handle.isAlive()).toBe(false);

      // R2 #7: Repeat terminateAndVerify() on the same detached handle MUST idempotently return writerStopped: true!
      const proofRepeat = await handle.terminateAndVerify(2_000);
      expect(proofRepeat.writerStopped).toBe(true);
      expect(proofRepeat.rootExited).toBe(true);
      expect(proofRepeat.descendantsExited).toBe(true);
      expect(handle.isAlive()).toBe(false);
    } finally {
      if (handle.isAlive()) {
        await handle.terminateAndVerify(1_000);
      }
    }
  }, 15_000);

  it("[BUG-7.1] non-mock: terminates lingering child holding stdio pipes when foreground root exits naturally and reports verified writerStopped=true", async () => {
    const gcPidFile = path.join(tmpDir, "fg-natural-gc.pid");
    const rootScript = path.join(tmpDir, "fg-natural-root.cjs");
    await fs.writeFile(
      rootScript,
      [
        'const fs = require("node:fs");',
        'const { spawn } = require("node:child_process");',
        `const pidFile = ${JSON.stringify(gcPidFile)};`,
        'if (process.argv[2] === "--lingering-child") {',
        '  fs.writeFileSync(pidFile, String(process.pid), "utf8");',
        "  setInterval(() => {}, 1000);",
        "} else {",
        '  const c = spawn(process.execPath, [__filename, "--lingering-child"], { stdio: "inherit", windowsHide: true });',
        "  c.unref();",
        "  const waitStart = Date.now() + 3000;",
        "  while (!fs.existsSync(pidFile) && Date.now() < waitStart) {}",
        '  fs.writeSync(1, "root-done\\n");',
        "  process.exit(0);",
        "}",
      ].join("\n"),
      "utf8",
    );

    const chunks: string[] = [];
    const res = await execManagedCommand(`"${process.execPath}" "${rootScript}"`, {
      cwd: tmpDir,
      timeoutMs: 15_000,
      killGraceMs: 400,
      pipeDrainGraceMs: 600,
      onStdoutChunk: (buf) => {
        chunks.push(buf.toString("utf8"));
      },
    });

    const gcPid = Number.parseInt((await fs.readFile(gcPidFile, "utf8")).trim(), 10);
    expect(gcPid).toBeGreaterThan(0);
    expect(chunks.join("")).toContain("root-done");
    expect(res.exitCode).toBe(0);
    expect(res.proof.rootExited).toBe(true);
    expect(res.proof.descendantsExited).toBe(true);
    expect(res.proof.pipesClosed).toBe(true);
    expect(res.proof.writerStopped).toBe(true);
    expect(isPidAlive(gcPid)).toBe(false);
  }, 15_000);

  it("spawns detached background process asynchronously and auto-cleans stateDir on natural exit without terminateAndVerify()", async () => {
    const beforeDirs = new Set(
      (await fs.readdir(os.tmpdir())).filter((n) =>
        n.startsWith(`zhixing-bg-job-${process.pid}-`),
      ),
    );
    const doneMarker = path.join(tmpDir, "async-bg-done.txt");
    const handle = await spawnDetachedBackgroundProcessAsync({
      command: process.execPath,
      args: [
        "-e",
        `setTimeout(() => { require('node:fs').writeFileSync(${JSON.stringify(doneMarker)}, 'ok'); process.exit(0); }, 120);`,
      ],
      cwd: tmpDir,
      jobId: "bg-async-auto-clean",
    });

    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      try {
        if ((await fs.readFile(doneMarker, "utf8")) === "ok") break;
      } catch {
        // wait
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(await fs.readFile(doneMarker, "utf8")).toBe("ok");

    // Wait briefly for watcher `exit` callback to clean `stateDir` WITHOUT calling `terminateAndVerify()` or `isAlive()`!
    const cleanDeadline = Date.now() + 5_000;
    let leakedDirs: string[] = [];
    while (Date.now() < cleanDeadline) {
      const nowDirs = (await fs.readdir(os.tmpdir())).filter(
        (n) => n.startsWith(`zhixing-bg-job-${process.pid}-`) && !beforeDirs.has(n),
      );
      leakedDirs = nowDirs;
      if (leakedDirs.length === 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(leakedDirs).toEqual([]);
    expect(handle.isAlive()).toBe(false);
  }, 15_000);
});
