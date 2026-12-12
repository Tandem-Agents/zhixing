import { randomUUID } from "node:crypto";
import type { NestedCallOrigin } from "./contracts.js";

export interface CallIdentity {
  readonly callKey: string;
  readonly providerCallId: string;
  readonly nested?: NestedCallOrigin;
  readonly effectIdempotencyKey?: string;
}

// A colon separates components. Escape the escape character first, including in run IDs.
function component(value: string): string {
  return value.replaceAll("%", "%25").replaceAll(":", "%3A");
}

export function toolAttemptId(runId: string, epoch: number, step: number, retry: number): string {
  // A run name and writer epoch are local to one journal. Allocate once
  // before reserving; every replay and reconciliation uses the persisted ID.
  return `${component(runId)}:${randomUUID()}${epoch > 1 ? `:e${epoch}` : ""}:step-${step}:try-${retry}`;
}

export function modelCall(attemptId: string, providerCallId: string, sourceIndex: number, repaired = false): CallIdentity {
  const source = repaired ? `repair:${sourceIndex}` : providerCallId ? component(providerCallId) : `index:${sourceIndex}`;
  return { callKey: `${attemptId}:${source}`, providerCallId };
}

export function nestedCall(parent: CallIdentity, index: number): CallIdentity {
  const suffix = `:nested:${index}`;
  return {
    callKey: parent.callKey + suffix,
    providerCallId: parent.providerCallId + suffix,
    nested: { parentCallKey: parent.callKey, index },
  };
}

export function effectKey(runId: string, call: Pick<CallIdentity, "callKey" | "effectIdempotencyKey">): string {
  return call.effectIdempotencyKey ?? `${runId}:${call.callKey}`;
}

export function subrunCallKey(childRunId: string): string {
  return `subrun:${component(childRunId)}`;
}
