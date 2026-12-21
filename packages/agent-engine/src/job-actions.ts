import {
  getNotificationSlotRawId, VersionConflictError, StaleWriterEpochError, type JournalRunSnapshot, type ToolCompletedOutcome,
  type ToolAcceptedOutcome, type DurableParkedExternalJobRecord,
} from "./contracts.js";
import type { WriterUpdate } from "./writer-liveness.js";
import type { RunCommitChannel } from "./commit-channel.js";
import { jobReceipt, jobStopReported, projectRunControls } from "./journal-state-reducer.js";
import { resourceKeysWithin } from "./resource-lock.js";
import { scheduleDeadline } from "./run-limits.js";

export const JOB_QUERY_LIMIT_MS = 3_000;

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
    ...((job.finalCommitEpochFenced === true || call.finalCommitEpochFenced === true) && { finalCommitEpochFenced: true }),
    ...(call.terminateAfterCall && { terminateAfterCall: true }),
  };
}

/** The loss of a result says nothing about whether the original job has stopped. */
export function unconfirmedJob(call: Pick<JobCall, "callKey" | "toolName" | "effectIdempotencyKey" | "targetResources">,
  jobId: string, targetResources = call.targetResources) {
  const { callKey, toolName, effectIdempotencyKey } = call;
  const reason = `No confirmed result for job "${jobId}" of "${toolName}".`;
  return {
    effect: { callKey, toolName, effectIdempotencyKey, targetResources, reason },
    fields: { status: "uncertain", executionStarted: true, content: [{ type: "text", text: reason }], isError: true } as const,
  };
}

interface LocalControl extends JobAddress {
  readonly dispatchPermit: string;
  /** A regular acceptance is already supervised by the driver until it leaves. */
  readonly attached?: boolean;
}

export function decideJob(
  head: JournalRunSnapshot | undefined, callKey: string, jobId: string, readerEpoch: number, local?: LocalControl,
) {
  const sent = head?.facts.findLast(f => f.type === "tool_dispatched" && f.callKey === callKey);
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
  const issued = head?.checkpoint?.intentStates[callKey] ?? (sent?.type === "tool_dispatched" ? sent : { callKey });
  const match = jobReceipt(issued, jobId, key => head?.bufferedNotifications?.[key]);
  // Only the physical controller acts on a pure stop proof. The settlement
  // driver still needs a completion to confirm an effect.
  if (local && head && jobStopReported(head.facts, {
    callKey, jobId, dispatchPermit: local.dispatchPermit, recoveryAttemptCount: head.recoveredWriters?.[callKey]?.recoveryAttemptCount ?? 0,
  }, match)) return { kind: "stopped" } as const;
  if (match) return { kind: "receipt" as const, ...match };
  // Only a displaced reader waits for a possible takeover. The current
  // reader, still holding the verified original handle, can stop it now.
  if (local && head && sent?.type === "tool_dispatched" && !head.closed && (local.attached || head.writerEpoch > readerEpoch)) {
    const controls = projectRunControls(head);
    const interrupted = head.cancelAccepted || controls.allToolsRevoked || controls.revokedTools.includes(sent.toolName);
    return { kind: "follow", interrupted, runDeadline: head.runDeadlineAtMs } as const;
  }
  return { kind: "stop" } as const;
}

/** A claim is a reason to wait for durable evidence. It is not evidence of job takeover. */
async function observeJob(
  channel: RunCommitChannel, callKey: string, jobId: string, local?: LocalControl, initialHead?: JournalRunSnapshot,
) {
  const read = () => channel.decisionSnapshot();
  const head = initialHead ?? await read();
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
  const inspect = async (callKey: string, jobId: string, control?: LocalControl,
    withDispatch = false, initial?: JournalRunSnapshot) => {
    const head = initial ?? (withDispatch ? await channel.decisionSnapshot(true) : undefined);
    const decision = await observeJob(channel, callKey, jobId, control, head);
    if (decision.kind === "stop") {
      const dispatch = head?.checkpoint?.intentStates[callKey];
      return { kind: "stop" as const, dispatch: dispatch?.jobId === jobId ? dispatch : undefined };
    }
    if (decision.kind !== "receipt") return decision;
    const match = decision;
    const writerStopped = match.entry.payload.writerStopped === true;
    const outcome = match.entry.payload.outcome as ToolCompletedOutcome;
    const commandId = match.entry.commandId;
    const notification = {
      kind: "notification_consumed" as const, requestId: getNotificationSlotRawId(match.slot), slot: match.slot, commandId,
    };
    return {
      kind: "receipt" as const, outcome, writerStopped, notification,
      commit: (update: WriterUpdate) => channel.commitWriterOutcome([
        { kind: "writer_state_update", ...update },
        notification,
      ], () => { if (commandId !== undefined) consumed?.(commandId); }),
    };
  };

  // A missing result is a versioned decision, never a known outcome that can
  // be carried across a concurrent notification. A stale plan performs no I/O.
  async function commitMissing(update: WriterUpdate & { jobId: string }) {
    for (let retry = 0; ; retry++) {
      const head = await channel.decisionSnapshot();
      if (!head || head.closed || head.writerEpoch !== channel.writerEpoch)
        throw new StaleWriterEpochError(channel.runId, channel.writerEpoch, head?.writerEpoch ?? -1);
      const latest = await inspect(update.callKey, update.jobId, undefined, false, head);
      if (latest.kind === "receipt") return latest;
      try {
        await channel.commitEntries([{ kind: "writer_state_update", ...update, confirmOutcome: true }], {
          validateAdmission() {
            if (channel.writerEpoch !== head.writerEpoch)
              throw new StaleWriterEpochError(channel.runId, head.writerEpoch, channel.writerEpoch);
            if (channel.version > head.version)
              throw new VersionConflictError(channel.runId, head.version, channel.version);
          },
        });
        return;
      } catch (error) {
        if (!(error instanceof VersionConflictError) || retry >= 8) throw error;
      }
    }
  }
  return Object.assign(inspect, { commitMissing });
}

export type JobInspector = ReturnType<typeof jobInspector>;

export function shouldStopJob(
  job: Pick<ToolAcceptedOutcome, "deadlineMs">, now: number, interrupted: boolean,
) {
  return interrupted || !Number.isFinite(job.deadlineMs) || now >= job.deadlineMs;
}
