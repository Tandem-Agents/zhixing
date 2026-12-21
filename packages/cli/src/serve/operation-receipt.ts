import type { ToolResult } from "@zhixing-ai/core";

/** Only the binding doing the preflight can assert that a command was never submitted. */
export class OperationNotSubmitted extends Error {
  readonly effectNotStarted = true;
  readonly writerStopped = true;
  readonly noExternalJob = true;
}

export function preflight<T>(validate: () => T): T {
  try { return validate(); }
  catch (error) { throw new OperationNotSubmitted(error instanceof Error ? error.message : String(error)); }
}

export function unconfirmedOperation(error: unknown): ToolResult {
  const content = error instanceof Error ? error.message : "操作回执不可用";
  return { content, isError: true, executionEvidence: {
    effectFailedCleanly: false, writerStopped: false,
  } };
}
