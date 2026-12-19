import { watchDeadline } from "./deadline.js";
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { LogRecordPort } from "../logging/contracts.js";
import { windowsProcessPlan } from "./windows-process-plan.js";
import {
  ensureWin32JobRunnerExe,
  ensureWin32JobRunnerExeSync,
  prepareWin32Runner,
  type Win32JobRunnerProof,
} from "./win32-job-runner.js";

export interface ProcessTreeExitProof {
  readonly rootPid?: number;
  readonly rootExited: boolean;
  readonly descendantsExited: boolean;
  readonly pipesClosed: boolean;
  /** True ONLY when `rootExited && descendantsExited && pipesClosed` are ALL independently verified. */
  readonly writerStopped: boolean;
  readonly jobObjectBound?: boolean;
  readonly suspendedSpawn?: boolean;
  readonly effectNotStarted?: true;
  readonly detachedBackground?: boolean;
  readonly activeProcessesRemaining?: number;
}

export type ProcessStopReason = "abort" | "timeout" | "output_limit" | "natural_exit";

/**
 * Thrown when a managed child process tree fails to verify all 3 exit proofs
 * (`rootExited`, `descendantsExited`, `pipesClosed`) — whether on forced termination OR natural exit!
 * Structurally compatible with `@zhixing-ai/agent-engine`'s `ThrownToolExecutionEvidence`.
 */
export class UnverifiedProcessTerminationError extends Error {
  override readonly name = "UnverifiedProcessTerminationError";
  readonly writerStopped = false as const;
  readonly effectNotStarted = false as const;
  readonly effectFailedCleanly = false as const;
  readonly noExternalJob = true as const;

  constructor(
    message: string,
    readonly proof: ProcessTreeExitProof,
    readonly stopReason: ProcessStopReason,
  ) {
    super(message);
  }
}

/**
 * Thrown when Win32 Job Object binding fails while the process is STILL `CREATE_SUSPENDED`
 * (0 user instructions executed; cleanly terminated before `ResumeThread`).
 */
export class Win32JobBindFailedError extends Error {
  override readonly name = "Win32JobBindFailedError";
  readonly writerStopped = true as const;
  readonly effectNotStarted = true as const;
  readonly effectFailedCleanly = true as const;
  readonly noExternalJob = true as const;

  constructor(
    message: string,
    readonly proof: ProcessTreeExitProof,
  ) {
    super(message);
  }
}

export interface ManagedCommandResult {
  readonly exitCode: number;
  readonly terminatedBy?: "abort" | "timeout" | "output_limit";
  readonly proof: ProcessTreeExitProof;
}

export interface ExecManagedCommandOptions {
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly records?: LogRecordPort;
  /** Escalation grace (ms) for SIGTERM->SIGKILL / Job Object drain (default 1500ms). */
  readonly killGraceMs?: number;
  /** Bounded wait (ms) for stdout/stderr pipes to emit `close` after process exit (default 500ms). */
  readonly pipeDrainGraceMs?: number;
  /** Called for each raw stdout chunk; return `false` to trigger bounded `output_limit` termination. */
  readonly onStdoutChunk?: (chunk: Buffer) => boolean | void;
  /** Called for each raw stderr chunk; return `false` to trigger bounded `output_limit` termination. */
  readonly onStderrChunk?: (chunk: Buffer) => boolean | void;
  /** Optional test hook to override proof verification (e.g., simulate unverified descendant/pipe handle). */
  readonly overrideExitProofForTest?: (proof: ProcessTreeExitProof) => ProcessTreeExitProof;
  /** Optional test hook to simulate Win32 AssignProcessToJobObject failure while CREATE_SUSPENDED. */
  readonly simulateWin32BindFailureForTest?: boolean;
}

const DEFAULT_KILL_GRACE_MS = 1_500;
const DEFAULT_PIPE_DRAIN_GRACE_MS = 500;

/**
 * Executes a shell command inside a platform-managed OS process tree:
 *   - Windows (`win32`): suspended `CreateProcessW` bound into a Win32 Job Object BEFORE `ResumeThread`
 *     (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`), failing closed without resuming if bind fails, and verifying
 *     root exit + `ActiveProcesses === 0` + stdio EOF on BOTH forced termination AND natural exit;
 *   - POSIX (`linux`/`darwin`): dedicated detached process group (`-pid`), escalating `SIGTERM -> grace -> SIGKILL`,
 *     verifying root PID dead + `-pid` process group `ESRCH` + stdio EOF on BOTH forced termination AND natural exit.
 */
export async function execManagedCommand(
  command: string,
  options: ExecManagedCommandOptions,
): Promise<ManagedCommandResult> {
  return runManaged(command, options);
}

interface StdioConnection {
  readonly child: ChildProcessWithoutNullStreams;
  readonly terminate: () => void;
}

/** A protocol owns the byte streams until it ends stdin. The process owner
 * retains tree termination and exit verification, including on natural EOF. */
export async function spawnManagedStdio(
  executable: string, args: readonly string[], env: NodeJS.ProcessEnv, signal?: AbortSignal,
): Promise<StdioConnection & { readonly closed: Promise<ManagedCommandResult> }> {
  signal?.throwIfAborted();
  const cwd = process.cwd();
  let command = executable;
  if (process.platform === "win32") {
    if ([executable, ...args].some(part => part.includes("\0"))) throw new TypeError("Invalid process argument");
    const plan = await windowsProcessPlan(executable, args, env, cwd);
    command = [quoteWin32Arg(plan.executable), ...(plan.verbatim ? plan.args : plan.args.map(quoteWin32Arg))].join(" ");
  }
  return new Promise((resolve, reject) => {
    const closed = runManaged(command, { cwd, timeoutMs: 10_000, signal }, {
      env, args, ready: connection => resolve({ ...connection, closed }),
    });
    void closed.then(() => reject(Error("Process stopped before opening stdio")), reject);
  });
}

async function runManaged(
  command: string, options: ExecManagedCommandOptions,
  stdio?: { env: NodeJS.ProcessEnv; args: readonly string[]; ready(connection: StdioConnection): void },
): Promise<ManagedCommandResult> {
  const deadline = Date.now() + Math.max(1, options.timeoutMs);
  const notStarted = (): ManagedCommandResult => ({
    exitCode: options.signal?.aborted ? 130 : 124,
    terminatedBy: options.signal?.aborted ? "abort" : "timeout",
    proof: {
      effectNotStarted: true, rootExited: true, descendantsExited: true, pipesClosed: true, writerStopped: true,
    },
  });
  if (options.signal?.aborted) return notStarted();

  const killGraceMs = Math.max(50, Math.floor(options.killGraceMs ?? DEFAULT_KILL_GRACE_MS));
  const pipeDrainGraceMs = Math.max(
    50,
    Math.floor(options.pipeDrainGraceMs ?? DEFAULT_PIPE_DRAIN_GRACE_MS),
  );

  const isWin = process.platform === "win32";
  let winRunnerExe: string | undefined;
  let winProofPath: string | undefined;

  if (isWin) {
    winRunnerExe = await prepareWin32Runner(options.signal, deadline - Date.now());
    if (!winRunnerExe || options.signal?.aborted || Date.now() >= deadline) return notStarted();
    winProofPath = path.join(
      os.tmpdir(),
      `zhixing-proc-proof-${process.pid}-${crypto.randomUUID()}.json`,
    );
  }

  return new Promise<ManagedCommandResult>((resolve, reject) => {
    let settled = false;
    let terminating = false;
    let onAbort: (() => void) | null = null;
    let timeoutTimer: (() => void) | null = null;
    let stdoutClosed = false;
    let stderrClosed = false;
    let childExited = false;
    let childExitCode: number | null = null;

    const winArgs = [
      "--cwd",
      options.cwd,
      "--proof",
      winProofPath!,
      "--grace-ms",
      String(killGraceMs),
      "--command-b64",
      Buffer.from(command, "utf8").toString("base64"),
      ...(stdio ? ["--stdio"] : []),
      ...(options.simulateWin32BindFailureForTest ? ["--simulate-bind-failure"] : []),
    ];

    if (options.signal?.aborted || Date.now() >= deadline) return resolve(notStarted());
    const child: ChildProcess = isWin
      ? spawn(winRunnerExe!, winArgs, {
          cwd: options.cwd,
          env: stdio?.env,
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
        })
      : stdio ? spawn(command, stdio.args, { cwd: options.cwd, env: stdio.env, detached: true, stdio: "pipe" })
      : spawn(command, {
          cwd: options.cwd,
          shell: true,
          windowsHide: true,
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
        });

    // A closed control pipe must still be resolved by real exit evidence.
    child.stdin?.on("error", () => undefined);

    const pipeWaiters: (() => void)[] = [];
    const notifyPipeClosed = (): void => {
      if (stdoutClosed && stderrClosed) {
        const waiters = pipeWaiters.splice(0);
        for (const wake of waiters) wake();
      }
    };

    const waitForPipesClosed = (maxMs: number): Promise<boolean> => {
      if (stdoutClosed && stderrClosed) return Promise.resolve(true);
      return new Promise<boolean>((done) => {
        let finished = false;
        const finish = (val: boolean): void => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          done(val);
        };
        const timer = setTimeout(() => finish(stdoutClosed && stderrClosed), maxMs);
        pipeWaiters.push(() => finish(true));
      });
    };

    const exitWaiters: (() => void)[] = [];
    const waitForChildExit = (maxMs: number): Promise<boolean> => {
      if (childExited) return Promise.resolve(true);
      return new Promise<boolean>((done) => {
        let finished = false;
        const finish = (val: boolean): void => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          done(val);
        };
        const timer = setTimeout(() => finish(childExited), maxMs);
        exitWaiters.push(() => finish(true));
      });
    };

    const cleanup = (): void => {
      if (onAbort && options.signal) {
        options.signal.removeEventListener("abort", onAbort);
        onAbort = null;
      }
      if (timeoutTimer !== null) {
        timeoutTimer();
        timeoutTimer = null;
      }
    };

    const cleanupWinProof = async (): Promise<Win32JobRunnerProof | undefined> => {
      if (!winProofPath) return undefined;
      try {
        const raw = await fs.readFile(winProofPath, "utf8");
        return JSON.parse(raw) as Win32JobRunnerProof;
      } catch {
        return undefined;
      } finally {
        await fs.unlink(winProofPath).catch(() => undefined);
      }
    };

    const finishSuccess = (result: ManagedCommandResult): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const finishError = (err: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const buildVerifiedProof = async (): Promise<{
      readonly proof: ProcessTreeExitProof;
      readonly bindFailedBeforeStart: boolean;
      readonly bindError?: string;
    }> => {
      const pipesClosed = await waitForPipesClosed(pipeDrainGraceMs);
      let proof: ProcessTreeExitProof;
      let bindFailedBeforeStart = false;
      let bindError: string | undefined;

      if (isWin) {
        const winProof = await cleanupWinProof();
        if (
          winProof &&
          winProof.jobObjectBound === false &&
          winProof.suspendedSpawn === true &&
          winProof.effectNotStarted === true
        ) {
          bindFailedBeforeStart = true;
          bindError = winProof.error || "Win32 AssignProcessToJobObject failed while suspended.";
        }
        const rootPid = winProof?.rootPid || child.pid;
        const rootExited =
          childExited &&
          winProof?.rootExited === true &&
          (rootPid === undefined || !isPidAlive(rootPid));
        const descendantsExited =
          (winProof?.jobObjectBound === true || bindFailedBeforeStart) &&
          winProof?.descendantsExited === true &&
          winProof?.activeProcessesRemaining === 0;
        proof = {
          ...(rootPid !== undefined ? { rootPid } : {}),
          rootExited,
          descendantsExited,
          pipesClosed,
          writerStopped: rootExited && descendantsExited && pipesClosed,
          ...(winProof?.effectNotStarted ? { effectNotStarted: true } : {}),
          jobObjectBound: winProof?.jobObjectBound === true,
          suspendedSpawn: winProof?.suspendedSpawn === true,
          ...(winProof ? { activeProcessesRemaining: winProof.activeProcessesRemaining } : {}),
        };
      } else {
        const pid = child.pid;
        const rootExited = childExited && (pid === undefined || !isPidAlive(pid));
        const descendantsExited = pid === undefined || !isPosixProcessGroupAlive(pid);
        proof = {
          ...(pid !== undefined ? { rootPid: pid } : {}),
          rootExited,
          descendantsExited,
          pipesClosed,
          writerStopped: rootExited && descendantsExited && pipesClosed,
        };
      }

      if (options.overrideExitProofForTest) {
        proof = options.overrideExitProofForTest(proof);
      }
      return { proof, bindFailedBeforeStart, bindError };
    };

    let outputLimitDuringDrain = false;
    const finishAfterExit = async (reason: ProcessStopReason): Promise<void> => {
      const { proof, bindFailedBeforeStart, bindError } = await buildVerifiedProof();
      if (outputLimitDuringDrain) reason = "output_limit";
      if (!proof.writerStopped) {
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
        options.records?.record({
          event: "unverified_process_termination",
          result: "failure",
          data: {
            rootExited: proof.rootExited, descendantsExited: proof.descendantsExited,
            pipesClosed: proof.pipesClosed, writerStopped: false, stopReason: reason,
          },
        });
        throw new UnverifiedProcessTerminationError(
          `Managed process ${reason} failed 3-proof verification (rootExited=${proof.rootExited}, descendantsExited=${proof.descendantsExited}, pipesClosed=${proof.pipesClosed}).`,
          proof, reason,
        );
      }
      if (bindFailedBeforeStart || (reason === "natural_exit" && proof.effectNotStarted)) {
        throw new Win32JobBindFailedError(
          `Win32 Job Object command did not start: ${bindError ?? "resume failed"}`, proof,
        );
      }
      if (reason !== "natural_exit") {
        options.records?.record({
          event: "stopped", result: "success", data: { pid: proof.rootPid, stopReason: reason },
        });
      }
      finishSuccess({
        exitCode: childExitCode ?? (reason === "natural_exit" ? 1 : 137),
        ...(reason === "natural_exit" ? {} : { terminatedBy: reason }),
        proof,
      });
    };

    const escalateAndTerminate = (reason: "abort" | "timeout" | "output_limit"): void => {
      if (settled || terminating) return;
      terminating = true;
      if (childExited && reason === "output_limit") {
        outputLimitDuringDrain = true;
        return;
      }
      cleanup();

      void (async () => {
        try {
          if (isWin) {
            try {
              if (!stdio) child.stdin?.write("KILL\n");
              child.stdin?.end();
            } catch {
              // runner stdin already closed
            }
            const runnerExited = await waitForChildExit(killGraceMs + 1_000);
            if (!runnerExited) {
              try {
                child.kill("SIGKILL");
              } catch {
                // ignore
              }
              await waitForChildExit(500);
            }
          } else {
            const pid = child.pid;
            if (pid !== undefined) {
              try {
                process.kill(-pid, "SIGTERM");
              } catch {
                try {
                  child.kill("SIGTERM");
                } catch {
                  // ignore
                }
              }
              const exitedAfterTerm = await waitForChildExit(killGraceMs);
              if (!exitedAfterTerm || isPosixProcessGroupAlive(pid)) {
                try {
                  process.kill(-pid, "SIGKILL");
                } catch {
                  try {
                    child.kill("SIGKILL");
                  } catch {
                    // ignore
                  }
                }
                await waitForChildExit(500);
                const groupDeadline = Date.now() + 250;
                while (isPosixProcessGroupAlive(pid) && Date.now() < groupDeadline) {
                  await sleepMs(15);
                }
              }
            }
          }

          await finishAfterExit(reason);
        } catch (err) {
          finishError(err);
        }
      })();
    };

    const connected = () => {
      if (!stdio || settled || terminating) return;
      // The deadline bounds startup, not the lifetime of a shared service.
      timeoutTimer?.();
      timeoutTimer = null;
      stdio.ready({ child: child as ChildProcessWithoutNullStreams, terminate: () => escalateAndTerminate("abort") });
    };
    let awaitingResume = isWin;
    const readOutput = (chunk: Buffer | string) => {
      if (settled || terminating) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (awaitingResume) {
        // The native runner is bound and suspended. It cannot emit command
        // output until GO, so this one byte never enters the output stream.
        if (buf.length !== 1 || buf[0] !== 0x52 || options.signal?.aborted) {
          return escalateAndTerminate("abort");
        }
        if (Date.now() >= deadline) return escalateAndTerminate("timeout");
        awaitingResume = false;
        if (stdio) child.stdout!.pause().off("data", readOutput);
        child.stdin!.write(stdio ? "G" : "GO\n");
        connected();
        return;
      }
      const keepGoing = options.onStdoutChunk?.(buf);
      if (keepGoing === false) {
        escalateAndTerminate("output_limit");
      }
    };
    if (isWin || !stdio) child.stdout?.on("data", readOutput);
    else child.once("spawn", connected);
    if (!stdio) child.stderr?.on("data", (chunk: Buffer | string) => {
      if (settled || terminating) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const keepGoing = options.onStderrChunk?.(buf);
      if (keepGoing === false) {
        escalateAndTerminate("output_limit");
      }
    });

    child.stdout?.once("close", () => {
      stdoutClosed = true;
      notifyPipeClosed();
    });
    child.stderr?.once("close", () => {
      stderrClosed = true;
      notifyPipeClosed();
    });
    if (!child.stdout) stdoutClosed = true;
    if (!child.stderr) stderrClosed = true;

    child.once("error", (err) => {
      void cleanupWinProof().finally(() => finishError(err));
    });

    child.once("exit", (code) => {
      childExited = true;
      childExitCode = code ?? 1;
      const waiters = exitWaiters.splice(0);
      for (const wake of waiters) wake();

      if (terminating || settled) return;
      // Exit and cancellation must never race to consume the same native proof.
      cleanup();

      void (async () => {
        try {
          // On POSIX, if root exited naturally while descendants still live in process group, wait briefly for group drain.
          if (!isWin && child.pid !== undefined && isPosixProcessGroupAlive(child.pid)) {
            const drainDeadline = Date.now() + Math.min(killGraceMs, 300);
            while (isPosixProcessGroupAlive(child.pid) && Date.now() < drainDeadline) {
              await sleepMs(15);
            }
          }
          if (stdio && !isWin && child.pid !== undefined && isPosixProcessGroupAlive(child.pid)) {
            return escalateAndTerminate("abort");
          }
          await finishAfterExit("natural_exit");
        } catch (err) {
          finishError(err);
        }
      })();
    });

    timeoutTimer = watchDeadline(deadline, () => escalateAndTerminate("timeout"));

    if (options.signal) {
      onAbort = () => {
        escalateAndTerminate("abort");
      };
      options.signal.addEventListener("abort", onAbort, { once: true });
      if (options.signal.aborted) {
        onAbort();
      }
    }
  });
}

export interface DetachedBackgroundProcessHandle {
  readonly jobId: string;
  readonly pid: number;
  readonly startedAtMs: number;
  isAlive(): boolean;
  terminateAndVerify(graceMs?: number): Promise<ProcessTreeExitProof>;
}

function quoteWin32Arg(arg: string): string {
  if (arg.length === 0) return '""';
  if (!/[\s"]/u.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, "$1$1")}"`;
}

/**
 * Spawns an explicitly detached background process that survives ordinary parent/turn exit
 * while retaining REAL process-tree/Job-Object descendant tracking & termination proofs:
 *   - Windows: dedicated detached Job Object watcher (NO `KILL_ON_JOB_CLOSE` tied to parent stdio)
 *     providing genuine `QueryInformationJobObject(ActiveProcesses == 0)` descendant verification;
 *   - POSIX: detached process group (`pgid === pid`) verifying BOTH `!isPidAlive(pid)` AND
 *     `!isPosixProcessGroupAlive(pid)` even if root exited before descendants!
 */
function buildWin32DetachedHandle(input: {
  readonly jobId: string;
  readonly startedAtMs: number;
  readonly stateDir: string;
  readonly watcher: ReturnType<typeof spawn>;
  readonly rootPid: number;
}): DetachedBackgroundProcessHandle {
  const { jobId, startedAtMs, stateDir, watcher, rootPid } = input;
  const killPath = path.join(stateDir, "kill.signal");
  const proofPath = path.join(stateDir, "proof.json");
  const watcherPid = watcher.pid ?? 0;
  let cachedVerifiedProof: ProcessTreeExitProof | undefined;
  const getCachedVerifiedProof = (): ProcessTreeExitProof | undefined => cachedVerifiedProof;

  const tryAdoptAndCleanNaturalExit = async (): Promise<void> => {
    if (cachedVerifiedProof?.writerStopped === true) return;
    try {
      const raw = await fs.readFile(proofPath, "utf8");
      const parsed = JSON.parse(raw) as Win32JobRunnerProof;
      const rootDead = parsed.rootExited && (rootPid <= 0 || !isPidAlive(rootPid));
      if (
        parsed.jobObjectBound &&
        rootDead &&
        parsed.descendantsExited &&
        parsed.activeProcessesRemaining === 0
      ) {
        cachedVerifiedProof = {
          rootPid: parsed.rootPid || rootPid,
          rootExited: true,
          descendantsExited: true,
          pipesClosed: true,
          writerStopped: true,
          jobObjectBound: parsed.jobObjectBound,
          suspendedSpawn: parsed.suspendedSpawn,
          detachedBackground: true,
          activeProcessesRemaining: 0,
        };
        await fs.rm(stateDir, { recursive: true, force: true }).catch(() => undefined);
      }
    } catch {
      // proof not ready or already cleaned up
    }
  };

  // Automatically clean up `%TEMP%\zhixing-bg-job-*` when the detached Job Object watcher exits naturally,
  // even if the caller never calls `isAlive()` or `terminateAndVerify()`.
  if (watcher.exitCode !== null || watcher.signalCode !== null) void tryAdoptAndCleanNaturalExit();
  else watcher.once("exit", () => { void tryAdoptAndCleanNaturalExit(); });

  return {
    jobId,
    pid: rootPid,
    startedAtMs,
    isAlive: () => {
      if (cachedVerifiedProof?.writerStopped === true) return false;
      if (fsSync.existsSync(proofPath)) {
        try {
          const parsed = JSON.parse(fsSync.readFileSync(proofPath, "utf8")) as Win32JobRunnerProof;
          const rootDead = parsed.rootExited && (rootPid <= 0 || !isPidAlive(rootPid));
          if (
            parsed.jobObjectBound &&
            rootDead &&
            parsed.descendantsExited &&
            parsed.activeProcessesRemaining === 0
          ) {
            cachedVerifiedProof = {
              rootPid: parsed.rootPid || rootPid,
              rootExited: true,
              descendantsExited: true,
              pipesClosed: true,
              writerStopped: true,
              jobObjectBound: parsed.jobObjectBound,
              suspendedSpawn: parsed.suspendedSpawn,
              detachedBackground: true,
              activeProcessesRemaining: 0,
            };
            void fs.rm(stateDir, { recursive: true, force: true }).catch(() => undefined);
            return false;
          }
        } catch {
          // proof file mid-write; fall through conservatively
        }
      }
      return (watcherPid > 0 && isPidAlive(watcherPid)) || (rootPid > 0 && isPidAlive(rootPid));
    },
    terminateAndVerify: async (graceMs = 1_500): Promise<ProcessTreeExitProof> => {
      const initialCached = getCachedVerifiedProof();
      if (initialCached?.writerStopped === true) {
        return initialCached;
      }
      try {
        await fs.writeFile(killPath, "KILL\n", "utf8");
      } catch {
        // stateDir may already be gone
      }
      const deadline = Date.now() + Math.max(200, graceMs) + 1_000;
      let winProof: Win32JobRunnerProof | undefined;
      while (Date.now() < deadline) {
        const loopCached = getCachedVerifiedProof();
        if (loopCached?.writerStopped === true) {
          return loopCached;
        }
        try {
          const raw = await fs.readFile(proofPath, "utf8");
          winProof = JSON.parse(raw) as Win32JobRunnerProof;
          break;
        } catch {
          if (watcherPid > 0 && !isPidAlive(watcherPid)) {
            const exitCached = getCachedVerifiedProof();
            if (exitCached?.writerStopped === true) {
              return exitCached;
            }
            try {
              const raw = await fs.readFile(proofPath, "utf8");
              winProof = JSON.parse(raw) as Win32JobRunnerProof;
            } catch {
              // watcher died without writing proof
            }
            break;
          }
          await sleepMs(20);
        }
      }

      if (winProof) {
        const rootExited = winProof.rootExited && (rootPid <= 0 || !isPidAlive(rootPid));
        const descendantsExited =
          winProof.jobObjectBound &&
          winProof.descendantsExited &&
          winProof.activeProcessesRemaining === 0;
        const proof: ProcessTreeExitProof = {
          rootPid: winProof.rootPid || rootPid,
          rootExited,
          descendantsExited,
          pipesClosed: true,
          writerStopped: rootExited && descendantsExited,
          jobObjectBound: winProof.jobObjectBound,
          suspendedSpawn: winProof.suspendedSpawn,
          detachedBackground: true,
          activeProcessesRemaining: winProof.activeProcessesRemaining,
        };
        if (proof.writerStopped) {
          cachedVerifiedProof = proof;
          await fs.rm(stateDir, { recursive: true, force: true }).catch(() => undefined);
        }
        return proof;
      }

      const rootExited = rootPid > 0 ? !isPidAlive(rootPid) : true;
      return {
        rootPid,
        rootExited,
        descendantsExited: false,
        pipesClosed: true,
        writerStopped: false,
        detachedBackground: true,
      };
    },
  };
}

interface BackgroundRequest {
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd: string;
  readonly jobId?: string;
}

function startWin32Watcher(input: BackgroundRequest, runner: string, stateDir: string) {
  const jobId = input.jobId ?? `bg-proc-${crypto.randomUUID()}`;
  const startedAtMs = Date.now();
  const readyPath = path.join(stateDir, "ready.json");
  const cmdLine = [input.command, ...(input.args ?? [])].map(quoteWin32Arg).join(" ");
  const watcher = spawn(runner, [
    "--detached-bg", "--state-dir", stateDir, "--cwd", input.cwd, "--grace-ms", "1500",
    "--cmdline-b64", Buffer.from(cmdLine).toString("base64"),
  ], { cwd: input.cwd, detached: true, windowsHide: true, stdio: "ignore" });
  let failure: Error | undefined;
  watcher.once("error", error => { failure = error; });
  watcher.unref();

  function ready(raw?: string): DetachedBackgroundProcessHandle | undefined {
    if (failure) throw failure;
    if (raw !== undefined) {
      const result = JSON.parse(raw) as { ok?: boolean; rootPid?: number; jobBound?: boolean; error?: string };
      if (!result.ok || !result.jobBound || !Number.isSafeInteger(result.rootPid) || !(result.rootPid! > 0)) {
        throw new Error(`Failed to spawn detached Windows Job Object process for "${jobId}": ${result.error ?? "missing root proof"}`);
      }
      return buildWin32DetachedHandle({ jobId, startedAtMs, stateDir, watcher, rootPid: result.rootPid! });
    }
    if (!watcher.pid || watcher.exitCode !== null || watcher.signalCode !== null || Date.now() - startedAtMs >= 3000) {
      throw new Error(`No ready Windows Job Object root for "${jobId}".`);
    }
    return undefined;
  }

  return { readyPath, ready, watcher };
}

function abortWin32Startup(stateDir: string, watcher?: ChildProcess) {
  const clean = () => void fs.rm(stateDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  if (!watcher?.pid || watcher.exitCode !== null || watcher.signalCode !== null) return clean();
  // Leave the stop request in place until the detached helper has exited.
  const stop = setTimeout(() => watcher.kill(), 3000);
  stop.unref();
  watcher.once("exit", () => { clearTimeout(stop); clean(); });
  try {
    fsSync.writeFileSync(path.join(stateDir, "kill.signal"), "");
  } catch {
    watcher.kill();
  }
}

function missingReady(error: unknown): undefined {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  return undefined;
}

export async function spawnDetachedBackgroundProcessAsync(input: BackgroundRequest): Promise<DetachedBackgroundProcessHandle> {
  if (process.platform !== "win32") return spawnDetachedBackgroundProcess(input);
  const runner = await ensureWin32JobRunnerExe();
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), `zhixing-bg-job-${process.pid}-`));
  let attempt: ReturnType<typeof startWin32Watcher> | undefined;
  try {
    attempt = startWin32Watcher(input, runner, stateDir);
    for (;;) {
      const raw = await fs.readFile(attempt.readyPath, "utf8").catch(missingReady);
      const handle = attempt.ready(raw);
      if (handle) return handle;
      await sleepMs(10);
    }
  } catch (error) {
    abortWin32Startup(stateDir, attempt?.watcher);
    throw error;
  }
}

export function spawnDetachedBackgroundProcess(input: BackgroundRequest): DetachedBackgroundProcessHandle {
  if (process.platform === "win32") {
    const runner = ensureWin32JobRunnerExeSync();
    const stateDir = fsSync.mkdtempSync(path.join(os.tmpdir(), `zhixing-bg-job-${process.pid}-`));
    let attempt: ReturnType<typeof startWin32Watcher> | undefined;
    try {
      attempt = startWin32Watcher(input, runner, stateDir);
      const wait = new Int32Array(new SharedArrayBuffer(4));
      for (;;) {
        let raw: string | undefined;
        try { raw = fsSync.readFileSync(attempt.readyPath, "utf8"); }
        catch (error) { missingReady(error); }
        const handle = attempt.ready(raw);
        if (handle) return handle;
        Atomics.wait(wait, 0, 0, 10);
      }
    } catch (error) {
      abortWin32Startup(stateDir, attempt?.watcher);
      throw error;
    }
  }

  const jobId = input.jobId ?? `bg-proc-${crypto.randomUUID()}`;
  const startedAtMs = Date.now();
  // POSIX detached process group (`pgid === pid`) tracking BOTH root AND entire process group!
  const child = spawn(input.command, input.args ? [...input.args] : [], {
    cwd: input.cwd,
    detached: true,
    windowsHide: true,
    stdio: "ignore",
  });
  child.once("error", () => { /* A failed spawn below has no pid. */ });
  child.unref();

  if (child.pid === undefined) {
    throw new Error(`Failed to spawn detached background process for job "${jobId}".`);
  }
  const pid = child.pid;
  let cachedVerifiedProof: ProcessTreeExitProof | undefined;

  return {
    jobId,
    pid,
    startedAtMs,
    isAlive: () => {
      if (cachedVerifiedProof?.writerStopped) return false;
      return isPidAlive(pid) || isPosixProcessGroupAlive(pid);
    },
    terminateAndVerify: async (graceMs = 1_500): Promise<ProcessTreeExitProof> => {
      if (cachedVerifiedProof?.writerStopped) {
        return cachedVerifiedProof;
      }
      if (isPidAlive(pid) || isPosixProcessGroupAlive(pid)) {
        try {
          process.kill(-pid, "SIGTERM");
        } catch {
          try {
            process.kill(pid, "SIGTERM");
          } catch {
            // ignore
          }
        }
        const termDeadline = Date.now() + Math.max(50, graceMs);
        while ((isPidAlive(pid) || isPosixProcessGroupAlive(pid)) && Date.now() < termDeadline) {
          await sleepMs(20);
        }
        if (isPidAlive(pid) || isPosixProcessGroupAlive(pid)) {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            try {
              process.kill(pid, "SIGKILL");
            } catch {
              // ignore
            }
          }
        }
      }

      const verifyDeadline = Date.now() + 500;
      while ((isPidAlive(pid) || isPosixProcessGroupAlive(pid)) && Date.now() < verifyDeadline) {
        await sleepMs(20);
      }
      const rootExited = !isPidAlive(pid);
      const descendantsExited = !isPosixProcessGroupAlive(pid);
      const proof: ProcessTreeExitProof = {
        rootPid: pid,
        rootExited,
        descendantsExited,
        pipesClosed: true,
        writerStopped: rootExited && descendantsExited,
        detachedBackground: true,
      };
      if (proof.writerStopped) {
        cachedVerifiedProof = proof;
      }
      return proof;
    },
  };
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function isPosixProcessGroupAlive(pgid: number): boolean {
  if (process.platform === "win32" || !Number.isInteger(pgid) || pgid <= 0) {
    return false;
  }
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
