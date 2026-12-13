import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  listGrepCandidateFiles,
  toGrepCandidateRelativePath,
} from "./candidate-files.js";
import { GREP_DEFAULT_TIMEOUT_MS } from "./constants.js";
import { GrepResultCollector } from "./collector.js";
import type {
  GrepSearchError,
  GrepSearchExecution,
  GrepSearchExecutor,
  GrepSearchOptions,
  GrepSearchPlan,
} from "./types.js";

interface RipgrepCommand {
  pathCount: number;
  args: string[];
  cwd: string;
}

const RIPGREP_MAX_PATH_ARGS = 200;
const RIPGREP_MAX_PATH_ARG_CHARS = 16_000;

class GrepSearchThrownError extends Error {
  constructor(readonly searchError: GrepSearchError) {
    super(searchError.message);
  }
}

export const ripgrepSearchExecutor: GrepSearchExecutor = {
  name: "ripgrep",

  async qualify(_plan, signal) {
    if (!(await isRipgrepAvailable(signal))) {
      return {
        executable: false,
        reason: "unavailable",
        notes: ["ripgrep executable was not found."],
      };
    }

    return { executable: true, capabilityMode: "native" };
  },

  async search(
    plan: GrepSearchPlan,
    options: GrepSearchOptions = {},
  ): Promise<GrepSearchExecution> {
    const collector = new GrepResultCollector(
      plan,
      {
        executor: "ripgrep",
        capabilityMode: "native",
        trackScannedFileCount: false,
      },
      options,
    );

    const initial = collector.checkExecutionState();
    if (initial) return { ok: false, error: initial };
    try {
      for await (const absolutePath of discoverRipgrepCandidateFiles(
        plan,
        collector,
        options,
      )) {
        const stateError = collector.checkExecutionState();
        if (stateError !== null) return { ok: false, error: stateError };

        const scanError = await collector.collectFile(absolutePath);
        if (scanError !== null) return { ok: false, error: scanError };
        if (collector.hasTruncated) break;
      }
    } catch (err) {
      if (err instanceof GrepSearchThrownError) {
        return { ok: false, error: err.searchError };
      }
      throw err;
    }

    return collector.result();
  },
};

async function stopProcess(child: ChildProcess, closed: Promise<unknown>) {
  if (child.exitCode === null && child.signalCode === null && !child.killed) child.kill();
  child.stdin?.destroy();
  child.stdout?.destroy();
  child.stderr?.destroy();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([closed, new Promise<void>(resolve => {
      timer = setTimeout(() => { child.unref(); resolve(); }, 500);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

export async function isRipgrepAvailable(signal = AbortSignal.timeout(GREP_DEFAULT_TIMEOUT_MS)): Promise<boolean> {
  if (signal.aborted) return false;
  const child = spawn("rg", ["--version"], { windowsHide: true, stdio: "ignore" });
  const closed = new Promise<boolean>(resolve => {
    child.once("error", () => resolve(false));
    child.once("close", code => resolve(code === 0));
  });
  let abort!: () => void;
  const cancelled = new Promise<false>(resolve => { abort = () => resolve(false); });
  signal.addEventListener("abort", abort, { once: true });
  try {
    return signal.aborted ? false : await Promise.race([closed, cancelled]);
  } finally {
    signal.removeEventListener("abort", abort);
    await stopProcess(child, closed);
  }
}

async function* discoverRipgrepCandidateFiles(
  plan: GrepSearchPlan,
  collector: GrepResultCollector,
  options: GrepSearchOptions,
): AsyncIterable<string> {
  const stat = await fs.stat(plan.absoluteSearchPath);
  const seen = new Set<string>();
  if (stat.isFile()) {
    if (!await collector.canRead(plan.absoluteSearchPath)) return;
    yield* runRipgrepCommand(
      buildRipgrepCommand(plan, path.dirname(plan.absoluteSearchPath), [
        path.basename(plan.absoluteSearchPath),
      ]),
      collector,
      options,
      seen,
    );
    return;
  }

  for await (const paths of listRipgrepPathBatches(
    plan,
    collector,
    options,
  )) {
    yield* runRipgrepCommand(
      buildRipgrepCommand(plan, plan.absoluteSearchPath, paths),
      collector,
      options,
      seen,
    );
    if (collector.hasTruncated) break;
  }
}

async function* runRipgrepCommand(
  command: RipgrepCommand,
  collector: GrepResultCollector,
  options: GrepSearchOptions,
  seen: Set<string>,
): AsyncIterable<string> {
  const child = spawn("rg", command.args, {
    cwd: command.cwd,
    windowsHide: true,
  });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");

  let stderr = "";
  let processError: GrepSearchError | null = null;

  const fail = (error: GrepSearchError) => {
    processError ??= error;
    child.kill();
  };
  const abort = () => {
    fail({ code: "aborted", message: "Grep search was aborted." });
  };
  const timeoutMs = collector.getRemainingTimeoutMs();
  const timeout = setTimeout(() => {
    fail({
      code: "timeout",
      message: `Grep search timed out after ${collector.getTimeoutMs()}ms.`,
      elapsedMs: collector.getElapsedMs(),
    });
  }, timeoutMs);

  const exit = new Promise<number | null>((resolve) => {
    child.once("close", (code) => resolve(code));
  });

  child.stderr.on("data", (chunk: string) => {
    if (stderr.length < 4096) stderr += chunk.slice(0, 4096 - stderr.length);
  });
  child.once("error", () => {
    fail({
      code: "executor-unavailable",
      message: "ripgrep executable was not found.",
    });
  });

  if (options.abortSignal?.aborted) abort();
  options.abortSignal?.addEventListener("abort", abort, { once: true });

  try {
    // One NUL-delimited path per supplied candidate, never the matching line.
    let pending = "";
    for await (const chunk of child.stdout) {
      if (processError !== null) throw new GrepSearchThrownError(processError);
      const names = (pending + chunk).split("\0");
      pending = names.pop()!;
      for (const name of names) {
        const candidate = path.resolve(command.cwd, name);
        if (seen.has(candidate)) continue;
        seen.add(candidate);
        yield candidate;
      }
    }

    const exitCode = await exit;
    if (processError !== null) throw new GrepSearchThrownError(processError);
    if (exitCode !== 0 && exitCode !== 1) {
      throw new GrepSearchThrownError({
        code: "internal-error",
        message: stderr.trim() || `ripgrep exited with code ${exitCode}.`,
      });
    }
    collector.addScannedFileCount(command.pathCount);
  } finally {
    clearTimeout(timeout);
    options.abortSignal?.removeEventListener("abort", abort);
    await stopProcess(child, exit);
  }
}

async function* listRipgrepPathBatches(
  plan: GrepSearchPlan,
  collector: GrepResultCollector,
  options: GrepSearchOptions,
): AsyncIterable<string[]> {
  let paths: string[] = [];
  let pathArgChars = 0;

  for await (const absolutePath of listGrepCandidateFiles(
    plan.absoluteSearchPath,
    plan.query.glob,
    options.authorizeFileAccess, collector.stopped, options.abortSignal,
  )) {
    const stateError = collector.checkExecutionState();
    if (stateError !== null) throw new GrepSearchThrownError(stateError);

    const relativePath = toGrepCandidateRelativePath(
      plan.absoluteSearchPath,
      absolutePath,
    );
    if (relativePath === null) continue;

    if (
      paths.length > 0 &&
      (paths.length >= RIPGREP_MAX_PATH_ARGS ||
        pathArgChars + relativePath.length + 1 > RIPGREP_MAX_PATH_ARG_CHARS)
    ) {
      yield paths;
      paths = [];
      pathArgChars = 0;
    }

    paths.push(relativePath);
    pathArgChars += relativePath.length + 1;
  }

  if (paths.length > 0 && !collector.checkExecutionState()) yield paths;
}

function buildRipgrepCommand(
  plan: GrepSearchPlan,
  cwd: string,
  paths: readonly string[],
): RipgrepCommand {
  const args = [
    "--files-with-matches",
    "--null",
    "--color=never",
    "--no-messages",
    "--hidden",
    "--no-ignore",
    "--crlf",
    "--max-count",
    "1",
  ];

  args.push("--", plan.regexp.ripgrepSource, ...paths);
  return { args, cwd, pathCount: paths.length };
}
