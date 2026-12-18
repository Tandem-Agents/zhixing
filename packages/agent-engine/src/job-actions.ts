import {
  getNotificationSlotRawId, StaleWriterEpochError, type JournalRunSnapshot, type ToolCompletedOutcome,
  type ReconcileResult, type EngineToolSpec,
  type ToolAcceptedOutcome, type ToolSettlementItem, type DurableParkedExternalJobRecord,
} from "./contracts.js";
import type { RunCommitChannel } from "./commit-channel.js";
import { matchingParkedDecision, projectRunControls } from "./journal-state-reducer.js";
import { resourceKeysWithin } from "./resource-lock.js";
import { scheduleDeadline } from "./run-limits.js";

export const JOB_QUERY_LIMIT_MS = 3_000;

/** The original key is the only allowed query. A late or mismatched
 * response cannot establish an outcome or transfer a control handle. */
export async function queryEffect(
  spec: EngineToolSpec | undefined, callKey: string, jobId?: string, until?: number,
  original?: { args: Readonly<Record<string, unknown>>; targetResources: readonly string[] },
): Promise<ReconcileResult> {
  const unknown = { state: "unknown" } as const;
  if (!spec?.reconcile) return unknown;
  const deadline = until ?? Date.now() + JOB_QUERY_LIMIT_MS;
  const remaining = Math.max(0, deadline - Date.now());
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      (async () => {
        if (jobId !== undefined && original && spec.resolveResources) {
          const current = await spec.resolveResources(original.args);
          if (Date.now() >= deadline || !current.length || !resourceKeysWithin(current, original.targetResources)) return unknown;
        }
        return spec.reconcile!(jobId ?? callKey);
      })(),
      new Promise<ReconcileResult>(resolve => { timer = setTimeout(() => resolve(unknown), remaining); }),
    ]);
    return jobId !== undefined && "jobId" in result && result.jobId !== undefined && result.jobId !== jobId ? unknown : result;
  } catch {
    return unknown;
  } finally {
    clearTimeout(timer);
  }
}

type JobAddress = Pick<DurableParkedExternalJobRecord, "ownerEpoch" | "deadlineMs" | "targetResources" | "controllerEpoch">;

export function acceptedJobBinding(job: JobAddress, fallback: readonly string[] = []) {
  return {
    ownerEpoch: job.ownerEpoch, deadlineMs: job.deadlineMs,
    targetResources: job.targetResources.length ? job.targetResources : fallback,
    ...(job.controllerEpoch !== undefined && { controllerEpoch: job.controllerEpoch }),
  };
}

type JobCall = Pick<DurableParkedExternalJobRecord,
  "callKey" | "providerCallId" | "toolName" | "effectIdempotencyKey" | "sourceIndex" |
  "conflictDomain" | "targetResources" | "terminateAfterCall" | "finalCommitEpochFenced">;

export function parkJob(call: JobCall, job: ToolAcceptedOutcome, controllerEpoch?: number): DurableParkedExternalJobRecord {
  const { callKey, providerCallId, toolName, effectIdempotencyKey, sourceIndex, conflictDomain } = call;
  return {
    callKey, providerCallId, toolName, effectIdempotencyKey, sourceIndex, conflictDomain,
    jobId: job.jobId, ...acceptedJobBinding({ ...job, controllerEpoch }, call.targetResources),
    ...((job.finalCommitEpochFenced || call.finalCommitEpochFenced) && { finalCommitEpochFenced: true }),
    ...(call.terminateAfterCall && { terminateAfterCall: true }),
  };
}

export function jobReceipt(
  callKey: string, jobId: string, lookup: Parameters<typeof matchingParkedDecision>[1],
  owners: Iterable<string> | undefined,
) {
  const known = owners && [...owners];
  return matchingParkedDecision({ kind: "extjob_keyed", callKey, jobId }, lookup,
    known?.length === 1 && known[0] === callKey);
}

interface LocalControl extends JobAddress {
  readonly dispatchPermit: string;
  /** A regular acceptance is already supervised by the driver until it leaves. */
  readonly attached?: boolean;
}

export function decideJob(
  head: JournalRunSnapshot | undefined, callKey: string, jobId: string, readerEpoch: number, local?: LocalControl,
) {
  const sent = local && head?.facts.findLast(f => f.type === "tool_dispatched" && f.callKey === callKey);
  if (local) {
    const current = head?.recoveredWriters?.[callKey];
    if (!head || sent?.type !== "tool_dispatched" ||
        (current?.dispatchPermit ?? sent.dispatchPermit) !== local.dispatchPermit ||
        (current?.dispatchEpoch ?? sent.writerEpoch) !== local.ownerEpoch ||
        (current?.jobId !== undefined && current.jobId !== jobId) ||
        (local.targetResources.length && !resourceKeysWithin(sent.targetResources, local.targetResources))) {
      return { kind: "leave" } as const;
    }
    const epoch = local.controllerEpoch ?? local.ownerEpoch;
    if (current?.controllerEpoch !== undefined && current.controllerEpoch > epoch) return { kind: "leave" } as const;
    const known = head.facts.findLast(f => f.type === "tool_settled" && f.settlement.callKey === callKey);
    if (known?.type === "tool_settled" && known.settlement.status !== "uncertain") return { kind: "leave" } as const;
  }
  const match = jobReceipt(callKey, jobId, key => head?.bufferedNotifications?.[key], head?.historicalJobCallKeys?.[jobId]);
  if (match) return { kind: "receipt" as const, ...match };
  // Only a displaced reader waits for a possible takeover. The current
  // reader, still holding the verified original handle, can stop it now.
  if (head && sent?.type === "tool_dispatched" && !head.closed && (local?.attached || head.writerEpoch > readerEpoch)) {
    const controls = projectRunControls(head);
    const interrupted = head.cancelAccepted || controls.allToolsRevoked || controls.revokedTools.includes(sent.toolName);
    return { kind: "follow", interrupted, runDeadline: head.runDeadlineAtMs } as const;
  }
  return { kind: "stop" } as const;
}

/** A claim is a reason to wait for durable evidence. It is not evidence of job takeover. */
async function observeJob(
  channel: RunCommitChannel, callKey: string, jobId: string, local?: LocalControl,
) {
  const read = () => channel.jobSnapshot();
  const head = await read();
  if (!local && head && head.writerEpoch > channel.writerEpoch) {
    throw new StaleWriterEpochError(channel.runId, channel.writerEpoch, head.writerEpoch);
  }
  const decide = (state?: JournalRunSnapshot) => decideJob(state, callKey, jobId, channel.writerEpoch, local);
  const initial = decide(head);
  if (initial.kind !== "follow" || !local || !channel.observe) return initial;
  const observe = channel.observe;
  return new Promise<ReturnType<typeof decideJob>>((resolve, reject) => {
    let due = Infinity;
    let cancel: (() => void) | undefined;
    const schedule = ({ interrupted, runDeadline }: typeof initial) => {
      const deadline = Math.min(local.deadlineMs, runDeadline ?? Infinity,
        interrupted ? Date.now() + JOB_QUERY_LIMIT_MS : Infinity);
      if (deadline >= due) return;
      cancel?.();
      due = deadline;
      cancel = scheduleDeadline(deadline, () => {
        unsubscribe();
        void read().then(current => {
          const next = decide(current);
          resolve(next.kind === "follow" ? { kind: "stop" } : next);
        }, reject);
      }, true);
    };
    const unsubscribe = observe(state => {
      const next = decide(state);
      if (next.kind === "follow") return schedule(next);
      unsubscribe();
      cancel?.();
      resolve(next);
    });
    schedule(initial);
  });
}

export function jobInspector(channel: RunCommitChannel, consumed?: (id: string) => void) {
  return async (callKey: string, jobId: string, control?: LocalControl, spec?: EngineToolSpec, until?: number) => {
    let decision = await observeJob(channel, callKey, jobId, control);
    let proof: ReconcileResult | undefined;
    if (decision.kind === "stop" && spec?.reconcile) {
      proof = await queryEffect(spec, callKey, jobId, until);
      // A notification may have won while read-only reconciliation waited.
      decision = await observeJob(channel, callKey, jobId, control);
    }
    if (decision.kind === "leave" || decision.kind === "follow") return decision;
    const match = decision.kind === "receipt" ? decision : undefined;
    const writerStopped = match?.entry.payload.writerStopped === true || proof?.writerStopped === true;
    if (!match && proof?.state !== "committed") return { kind: "stop" as const, writerStopped };
    const outcome = match?.entry.payload.outcome as ToolCompletedOutcome | undefined ?? proof?.outcome ??
      { kind: "completed" as const, content: "Confirmed prior effect." };
    const commandId = match?.entry.commandId;
    const notification = match && {
      kind: "notification_consumed" as const, requestId: getNotificationSlotRawId(match.slot), slot: match.slot, commandId,
    };
    return {
      kind: "receipt" as const, outcome, writerStopped, notification,
      commit: (settledSnapshot: ToolSettlementItem) => channel.commitKnownOutcome([
        { kind: "writer_state_update", callKey, jobId, settledSnapshot,
          effectOutcome: settledSnapshot.status === "ok" ? "committed" : "failed",
          ...(writerStopped && { writerLiveness: "terminated_verified" as const }) },
        ...(notification ? [notification] : []),
      ], { onCommitted: () => { if (commandId !== undefined) consumed?.(commandId); } }),
    };
  };
}

export type JobInspector = ReturnType<typeof jobInspector>;

export function shouldStopJob(
  job: Pick<ToolAcceptedOutcome, "deadlineMs">, now: number, interrupted: boolean,
) {
  return interrupted || !Number.isFinite(job.deadlineMs) || now >= job.deadlineMs;
}
