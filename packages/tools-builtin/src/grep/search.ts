import { GREP_DEFAULT_TIMEOUT_MS } from "./constants.js";
import { createGrepSearchPlan } from "./plan.js";
import { nodeGrepSearchExecutor } from "./node-executor.js";
import { ripgrepSearchExecutor } from "./ripgrep-executor.js";
import type {
  GrepExecutorQualification,
  GrepQuery,
  GrepSearchError,
  GrepSearchExecution,
  GrepSearchExecutor,
  GrepSearchOptions,
} from "./types.js";

export interface ExecuteGrepSearchOptions extends GrepSearchOptions {
  executors?: readonly GrepSearchExecutor[];
}

const DEFAULT_EXECUTORS: readonly GrepSearchExecutor[] = [
  ripgrepSearchExecutor,
  nodeGrepSearchExecutor,
];

export async function executeGrepSearch(
  query: GrepQuery,
  options: ExecuteGrepSearchOptions = {},
): Promise<GrepSearchExecution> {
  const started = Date.now();
  const planCreation = await createGrepSearchPlan(query);
  if (!planCreation.ok) return { ok: false, error: planCreation.error };

  const timeoutMs = query.timeoutMs ?? GREP_DEFAULT_TIMEOUT_MS;
  const deadline = new AbortController();
  const signal = options.abortSignal ? AbortSignal.any([options.abortSignal, deadline.signal]) : deadline.signal;
  const elapsed = () => Date.now() - started;
  const stopped = (): GrepSearchError | undefined => {
    if (options.abortSignal?.aborted) return { code: "aborted", message: "Grep search was aborted." };
    if (deadline.signal.aborted || elapsed() >= timeoutMs)
      return { code: "timeout", message: `Grep search timed out after ${timeoutMs}ms.`, elapsedMs: elapsed() };
  };
  const timer = setTimeout(() => deadline.abort(), Math.min(2_147_483_647, Math.max(0, timeoutMs - elapsed())));
  try {
    const rejected: string[] = [];
    for (const executor of options.executors ?? DEFAULT_EXECUTORS) {
      const before = stopped();
      if (before) return { ok: false, error: before };
      const qualification = await executor.qualify(planCreation.plan, signal);
      const after = stopped();
      if (after) return { ok: false, error: after };
      if (!qualification.executable) {
        rejected.push(formatRejectedExecutor(executor.name, qualification));
        continue;
      }
      const result = await executor.search(planCreation.plan, { ...options, abortSignal: signal });
      const error = stopped();
      return error ? { ok: false, error } : result;
    }
    return { ok: false, error: noExecutorError(rejected) };
  } finally {
    clearTimeout(timer);
  }
}

function formatRejectedExecutor(
  name: GrepSearchExecutor["name"],
  qualification: Extract<GrepExecutorQualification, { executable: false }>,
): string {
  const noteText =
    qualification.notes !== undefined && qualification.notes.length > 0
      ? ` (${qualification.notes.join("; ")})`
      : "";
  return `${name}: ${qualification.reason}${noteText}`;
}

function noExecutorError(rejected: readonly string[]): GrepSearchError {
  if (rejected.length === 0) {
    return {
      code: "executor-unavailable",
      message: "No grep search executors are configured.",
    };
  }

  return {
    code: "executor-unavailable",
    message: "No grep search executor can satisfy this query.",
    notes: [...rejected],
  };
}
