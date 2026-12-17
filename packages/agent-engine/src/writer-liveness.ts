import { ExecutionStartRefusedError, type EngineToolSpec, type ToolCompletedOutcome, type ToolSettlementItem, type WriterIdentity, type WriterStopState } from "./contracts.js";
import { applyWriterStop, beginWriterRecovery, writersStopped } from "./journal-state-reducer.js";
import { resourceKeysWithin } from "./resource-lock.js";
import { NON_COOPERATIVE_ABORT_GRACE_MS } from "./run-limits.js";
import { type JobInspector, shouldStopJob } from "./job-actions.js";
import type {
  ExternalJobCancelOutcome,
  ThrownToolExecutionEvidence,
  ToolAcceptedOutcome,
  ToolExecutionOutcome,
} from "./contracts.js";

export type LateToolExecutionResult =
  | { readonly kind: "resolved"; readonly outcome: ToolExecutionOutcome | string }
  | { readonly kind: "rejected"; readonly error: unknown };

export interface WriterLocalOutcomeFacts {
  /** True ONLY when local execution verified this writer never started or has fully stopped. */
  readonly writerStopped: boolean;
  /**
   * Local knowledge of whether this call created an external jobId:
   * - `"no_job"`: no execution, a completed result or an explicit noExternalJob proof.
   * - `"unknown_job"`: post-dispatch failure without `noExternalJob: true` (an external jobId may exist).
   */
  readonly jobOutcome: "no_job" | "unknown_job";
}

export class BoundedToolAbortError extends Error {
  override readonly name = "BoundedToolAbortError";
  constructor(
    message: string,
    readonly kind: "timeout" | "peer_terminated" | "run_abort",
    readonly onExecOutcome?: Promise<LateToolExecutionResult>,
    cause?: unknown,
  ) {
    super(message, cause !== undefined ? { cause } : undefined);
  }
}

export function completedFields(outcome: ToolCompletedOutcome) {
  // Only copy the declared receipt fields. A tool cannot supply a call identity or a decision.
  const { content, isError, writeReceipt, outputTruncated, outputSha256, totalOutputBytes, spillRef, spillStatus, spillError } = outcome;
  return {
    status: isError ? "error" as const : "ok" as const,
    content: typeof content === "string" ? [{ type: "text" as const, text: content }] : content,
    isError: isError === true, executionStarted: true as const,
    ...(writeReceipt ? { writeReceipt: { ...writeReceipt } } : {}),
    ...(outputTruncated !== undefined ? { outputTruncated } : {}),
    ...(outputSha256 ? { outputSha256 } : {}),
    ...(totalOutputBytes !== undefined ? { totalOutputBytes } : {}),
    ...(spillRef ? { spillRef: { ...spillRef } } : {}),
    ...(spillStatus ? { spillStatus } : {}),
    ...(spillError ? { spillError } : {}),
  };
}

export function effectOutcomeOf(result: Pick<ToolSettlementItem, "status">) {
  return result.status === "uncertain" ? "uncertain" : result.status === "ok" ? "committed" : "failed";
}

interface ExecutionContext {
  readonly callKey: string;
  readonly dispatchPermit: string;
  readonly writer: boolean;
  readonly executionMode?: EngineToolSpec["executionMode"];
  readonly inspectJob?: JobInspector;
  readonly writerEpoch: number;
  readonly targetResources: readonly string[];
  readonly invoked: boolean;
  readonly aborted: boolean;
  readonly peerTerminated?: boolean;
  readonly durabilityBlocked?: boolean;
  readonly priorEffectUnknown?: boolean;
  readonly releaseLockOnce?: () => void;
  readonly tryCancel: () => boolean;
  readonly onLateStop?: () => void;
}

type ExecutionResult = ToolCompletedOutcome | ToolAcceptedOutcome | { kind: "rejected"; error: unknown };
type ExecutionDecision =
  | { kind: "accepted"; outcome: ToolAcceptedOutcome; stopped: Promise<boolean> }
  | { kind: "settled"; writerStopped: boolean;
      fields: Omit<ToolSettlementItem, "kind" | "seq" | "callKey" | "toolName" | "providerCallId"> };

interface NormalizedThrownWriterEvidence {
  readonly effectNotStarted: boolean;
  readonly writerStopped: boolean;
  readonly effectFailedCleanly: boolean;
  readonly noExternalJob: boolean;
}

interface ActiveWriterHolder {
  readonly callKey: string;
  boundJobId?: string;
  readonly releaseOnce: () => void;
  released: boolean;
}

interface BoundControl {
  readonly dispatchPermit: string;
  readonly dispatchVersion?: number;
  readonly outcome: ToolAcceptedOutcome;
  readonly onLateStop?: () => void;
}

interface CallKeyTerminationProof {
  execution?: WriterStopState;
  control?: BoundControl;
  pendingQualified?: WriterIdentity[];
  byCallKeyOnly: boolean;
  readonly attestedJobIds: Set<string>;
}

type LocalJobOutcome = "unstarted" | "in_flight" | "no_job" | "unknown_job" | "accepted_job";

type DerivedCallKeyJobResolution =
  | { readonly status: "no_job" }
  | { readonly status: "ambiguous" }
  | { readonly status: "known_job"; readonly jobId: string }
  | { readonly status: "conflict" };

interface RunWriterLivenessState {
  /** Axis 2 (local liveness): callKeys whose local execution verified writer stopped / never started. */
  readonly localStoppedCallKeys: Set<string>;
  /** Axis 3 (local job-ID knowledge): orthogonal to `localStoppedCallKeys`. */
  readonly localJobOutcomeByCallKey: Map<string, LocalJobOutcome>;
  readonly acceptedJobIdsByCallKey: Map<string, Set<string>>;
  readonly proofsByCallKey: Map<string, CallKeyTerminationProof>;
  readonly pendingBareJobProofs: Set<string>;
  readonly activeHoldersByCallKey: Map<string, ActiveWriterHolder>;
}

function extractThrownWriterEvidence(err: unknown): NormalizedThrownWriterEvidence {
  const candidate =
    err instanceof BoundedToolAbortError && err.cause !== undefined ? err.cause : err;
  const raw =
    candidate && typeof candidate === "object"
      ? (candidate as ThrownToolExecutionEvidence)
      : undefined;
  // Strictly zero cross-axis inference once `spec.execute()` has been invoked:
  //   - Axis 2 (writerStopped): ONLY explicit `writerStopped: true` or `finalCommitEpochFenced: true`.
  //   - Axis 1 (effectFailedCleanly / effectNotStarted): honored ONLY when writer is also stopped/fenced.
  //   - Axis 3 (noExternalJob): ONLY explicit `noExternalJob: true`.
  const writerStopped = raw?.writerStopped === true || raw?.finalCommitEpochFenced === true;
  const effectNotStarted = writerStopped && raw?.effectNotStarted === true;
  const effectFailedCleanly =
    writerStopped && (raw?.effectFailedCleanly === true || raw?.effectNotStarted === true);
  const noExternalJob = raw?.noExternalJob === true;
  return {
    effectNotStarted,
    writerStopped,
    effectFailedCleanly,
    noExternalJob,
  };
}

function isVerifiedExternalJobSafe(
  outcome: ToolAcceptedOutcome,
  cancelRes: void | ExternalJobCancelOutcome | undefined,
): boolean {
  if (outcome.finalCommitEpochFenced === true) return true;
  if (cancelRes && typeof cancelRes === "object") {
    return cancelRes.writerStopped === true || cancelRes.finalCommitEpochFenced === true;
  }
  return false;
}

/**
 * Per-run scoped facade over `WriterLivenessTracker` passed into `CausalToolScheduler`.
 * Encapsulates all 3-axis writer liveness / lock retention / late-settlement / Accepted(jobId) logic
 * in ONE cohesive module so lock release invariants are locally verifiable without cross-file callbacks.
 */
export class RunWriterLivenessGuard {
  constructor(
    private readonly tracker: WriterLivenessTracker,
    readonly runId: string,
  ) {}

  confirmJobStopped(callKey: string, jobId: string, dispatchPermit?: string, dispatchVersion?: number): void {
    this.tracker.markWriterTerminated(this.runId, { callKey, jobId, dispatchPermit, dispatchVersion });
  }

  markDispatchedUnbound(callKey: string, dispatchPermit?: string): void {
    this.tracker.markWriterDispatchedUnbound(this.runId, callKey, dispatchPermit);
  }

  recordLocalStoppedNoJob(callKey: string): void {
    this.tracker.recordWriterLocalOutcome(this.runId, callKey, {
      writerStopped: true,
      jobOutcome: "no_job",
    });
  }

  recordLocalOutcome(callKey: string, facts: WriterLocalOutcomeFacts): void {
    this.tracker.recordWriterLocalOutcome(this.runId, callKey, facts);
  }

  controlFor(callKey: string, jobId: string) {
    return this.tracker.controlFor(this.runId, callKey, jobId);
  }

  /** Effect certainty and the right to unlock the target are independent. */
  finishExecution(result: ExecutionResult, ctx: ExecutionContext): ExecutionDecision {
    const { callKey, dispatchPermit, invoked, writer, releaseLockOnce } = ctx;
    if (result.kind === "accepted") {
      if (result.ownerEpoch !== ctx.writerEpoch ||
          (result.targetResources.length && !resourceKeysWithin(ctx.targetResources, result.targetResources))) {
        result = { kind: "rejected", error: new Error("Job acceptance does not match the authorized dispatch.") };
      } else {
        const stop = shouldStopJob(result, Date.now(), ctx.tryCancel());
        return { kind: "accepted", outcome: result, stopped: this.retainOrReleaseAcceptedJobLock({
          callKey, dispatchPermit, outcome: result, releaseLockOnce, tryCancel: stop, onLateStop: ctx.onLateStop,
          inspectJob: ctx.inspectJob, controllerEpoch: ctx.writerEpoch,
        }) };
      }
    }
    if (result.kind === "completed") {
      if (writer) this.recordLocalStoppedNoJob(callKey);
      const fields = completedFields(result);
      return { kind: "settled", writerStopped: true,
        fields: ctx.priorEffectUnknown && fields.isError && !result.writeReceipt?.committed
          ? { ...fields, status: "uncertain" } : fields };
    }
    const error = result.error;
    const bounded = error instanceof BoundedToolAbortError ? error : undefined;
    // Completion can race nested settlement after the grace timer wins.
    const pending = bounded?.onExecOutcome;
    const evidence = extractThrownWriterEvidence(pending ? undefined : error);
    const writerStopped = !writer || !invoked || evidence.writerStopped;
    const uncertain = ctx.priorEffectUnknown || (invoked && !evidence.effectFailedCleanly &&
      (writer || (!!pending && ctx.executionMode === "background_job")));
    if (writer) {
      // A still-running call may yet identify its job. Until then it remains in flight.
      if (!pending) this.recordLocalOutcome(callKey, {
        writerStopped, jobOutcome: !invoked || evidence.noExternalJob ? "no_job" : "unknown_job",
      });
      if (!writerStopped && releaseLockOnce) this.tracker.registerLiveWriterLock(this.runId, callKey, releaseLockOnce);
    }
    if (pending && invoked) this.observeLate(pending, ctx);
    const refused = (!invoked || evidence.effectNotStarted) && error instanceof ExecutionStartRefusedError ? error : undefined;
    const peer = bounded?.kind === "peer_terminated" || ctx.peerTerminated;
    const aborted = bounded || ctx.aborted || (error instanceof Error && error.name === "AbortError");
    const status = uncertain ? "uncertain" : refused?.status ??
      (bounded?.kind !== "timeout" && (aborted || peer) ? "cancelled" : "error");
    const reason = uncertain ? undefined : refused?.reason ?? (!invoked || evidence.effectNotStarted
      ? peer ? "terminated_by_peer_call" : !invoked && ctx.durabilityBlocked ? "durability_required"
        : aborted ? "cancelled_before_dispatch" : "dispatch_failed" : undefined);
    return {
      kind: "settled", writerStopped, fields: {
        status, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
        isError: reason !== "terminated_by_peer_call",
        ...(reason ? { notStartedReason: reason } : {}),
        ...(invoked ? { executionStarted: true } : {}),
      },
    };
  }

  private observeLate(outcome: Promise<LateToolExecutionResult>, ctx: ExecutionContext): void {
    const { callKey, dispatchPermit } = ctx;
    void outcome.then(async result => {
      if (result.kind === "resolved" && typeof result.outcome !== "string") {
        if (result.outcome.kind === "accepted") {
          // This attempt already lost the bounded wait, even if its parent run is still live.
          if (result.outcome.ownerEpoch !== ctx.writerEpoch ||
              (result.outcome.targetResources.length && !resourceKeysWithin(ctx.targetResources, result.outcome.targetResources))) return;
          const decision = await ctx.inspectJob?.(callKey, result.outcome.jobId, {
            dispatchPermit, ownerEpoch: result.outcome.ownerEpoch, deadlineMs: result.outcome.deadlineMs,
            targetResources: result.outcome.targetResources,
          });
          if (decision?.kind === "leave") return;
          if (decision?.kind === "receipt" && decision.writerStopped) {
            this.confirmJobStopped(callKey, result.outcome.jobId, dispatchPermit);
            ctx.onLateStop?.();
            return;
          }
          await this.retainOrReleaseAcceptedJobLock({
            callKey, dispatchPermit, outcome: result.outcome, tryCancel: decision?.kind !== "receipt",
            onLateStop: ctx.onLateStop, late: true,
          });
          return;
        }
        if (result.outcome.kind !== "completed") return;
      }
      if (!ctx.writer) return;
      const facts = result.kind === "rejected" ? extractThrownWriterEvidence(result.error) : undefined;
      const writerStopped = facts?.writerStopped ?? true;
      this.tracker.recordWriterLocalOutcome(this.runId, callKey, {
        writerStopped, jobOutcome: !facts || facts.noExternalJob ? "no_job" : "unknown_job",
      }, dispatchPermit);
      if (writerStopped) ctx.onLateStop?.();
    }).catch(() => undefined);
  }

  /**
   * Bounded stop attempt (when `tryCancel` is true) or durable-journal lock retention for an
   * `Accepted(jobId)` handoff (§4.2 3.2-3.3):
   *   - Never lets a slow/hung `controlHandle.cancel()` block execution slot release past `NON_COOPERATIVE_ABORT_GRACE_MS`;
   *   - Treats bare `void` resolution from `cancel()` as stop-request acknowledgement ONLY (NOT writer termination proof);
   *   - Reconciles immediately against any early-arrived verified `writer_termination_proof` for `callKey` or `jobId`;
   *   - Routes all automatic and manual termination releases through the single unified `markWriterTerminated` path.
   */
  async retainOrReleaseAcceptedJobLock(input: {
    readonly callKey: string;
    readonly outcome: ToolAcceptedOutcome;
    readonly dispatchPermit?: string;
    readonly dispatchVersion?: number;
    readonly releaseLockOnce?: () => void;
    readonly onLateStop?: () => void;
    readonly late?: boolean;
    readonly inspectJob?: JobInspector;
    readonly controllerEpoch?: number;
    readonly tryCancel: boolean;
  }): Promise<boolean> {
    const { callKey, outcome, releaseLockOnce, dispatchPermit, tryCancel } = input;
    // Acceptance establishes the job even for a pure reader with no writer lock.
    this.tracker.markWriterDispatchedUnbound(this.runId, callKey, dispatchPermit);
    this.tracker.bindWriterJobId(this.runId, callKey, outcome.jobId);
    let verified = false;
    const releaseUnified = (): void => {
      if (verified) return;
      verified = true;
      this.confirmJobStopped(callKey, outcome.jobId, dispatchPermit, input.dispatchVersion);
      input.onLateStop?.();
    };
    const handle = this.tracker.bindControl(this.runId, callKey, input);
    if (!tryCancel && dispatchPermit && outcome.controlHandle?.cancel && input.inspectJob) {
      // The physical controller survives a writer claim. Only a new capable holder,
      // a completion receipt, or the bounded stop obligation retires it.
      const { inspectJob, controllerEpoch, onLateStop } = input;
      void inspectJob(callKey, outcome.jobId, {
        dispatchPermit, controllerEpoch, attached: true, ownerEpoch: outcome.ownerEpoch,
        deadlineMs: outcome.deadlineMs, targetResources: outcome.targetResources,
      }).then(async action => {
        if (action.kind === "receipt" && action.writerStopped) releaseUnified();
        if (action.kind !== "stop") return;
        await this.retainOrReleaseAcceptedJobLock({
          callKey, dispatchPermit, outcome: { ...outcome, controlHandle: handle }, tryCancel: true, late: true, onLateStop,
        });
      }).catch(() => undefined);
    }
    if (outcome.finalCommitEpochFenced === true) {
      if (input.late) releaseUnified();
      verified = true;
    } else if (releaseLockOnce) {
      verified = this.tracker.registerLiveWriterLock(this.runId, callKey, releaseLockOnce, outcome.jobId);
    }
    if (outcome.controlHandle?.onSettled) {
      void outcome.controlHandle.onSettled.then(releaseUnified, () => undefined);
    }
    if (!tryCancel || !handle?.cancel) return verified;
    // The call may have returned Accepted after the host already delivered
    // its completion. Never stop a completed job, including on cancellation.
    if (input.inspectJob && dispatchPermit && !input.late) {
      const action = await input.inspectJob(callKey, outcome.jobId, {
        dispatchPermit, controllerEpoch: input.controllerEpoch, ownerEpoch: outcome.ownerEpoch,
        deadlineMs: outcome.deadlineMs, targetResources: outcome.targetResources,
      });
      if (action.kind === "receipt" && action.writerStopped) releaseUnified();
      if (action.kind !== "stop") return verified;
    }
    const cancelPromise = Promise.resolve().then(() => handle.cancel!());
    void cancelPromise.then(
      (res) => {
        if (isVerifiedExternalJobSafe(outcome, res)) {
          releaseUnified();
        }
      },
      () => undefined,
    );

    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const verifiedWithinGrace = await Promise.race([
        cancelPromise.then(
          (res) => isVerifiedExternalJobSafe(outcome, res),
          () => false,
        ),
        new Promise<boolean>((resolve) => {
          graceTimer = setTimeout(() => resolve(false), NON_COOPERATIVE_ABORT_GRACE_MS);
        }),
      ]);
      if (verifiedWithinGrace) {
        releaseUnified();
      }
      return verified;
    } finally {
      if (graceTimer !== undefined) clearTimeout(graceTimer);
    }
  }

}

/**
 * Engine-level commutative 3-axis writer liveness & lock-retention tracker.
 * Survives across run open/close boundaries so early AND post-terminal `writer_termination_proof` commands
 * commute cleanly while active resource-lock holders prevent premature closed-run metadata eviction.
 */
export class WriterLivenessTracker {
  private readonly byRun = new Map<string, RunWriterLivenessState>();

  constructor(private readonly onReconciled?: (changedHolderRunId?: string) => void) {}

  forRun(runId: string): RunWriterLivenessGuard {
    return new RunWriterLivenessGuard(this, runId);
  }

  hasActiveHolders(runId: string): boolean {
    const state = this.byRun.get(runId);
    return state !== undefined && state.activeHoldersByCallKey.size > 0;
  }

  hasActiveHolder(runId: string, callKey: string): boolean {
    const holder = this.byRun.get(runId)?.activeHoldersByCallKey.get(callKey);
    return holder !== undefined && !holder.released;
  }

  listActiveHolders(onlyRunId?: string): readonly {
    readonly runId: string;
    readonly callKey: string;
    readonly jobId?: string;
  }[] {
    const out: { readonly runId: string; readonly callKey: string; readonly jobId?: string }[] = [];
    const states = onlyRunId === undefined ? this.byRun : [[onlyRunId,this.byRun.get(onlyRunId)] as const];
    for (const [runId,state] of states) {
      if (!state) continue;
      for (const holder of state.activeHoldersByCallKey.values()) {
        if (!holder.released) {
          out.push({
            runId,
            callKey: holder.callKey,
            ...(holder.boundJobId !== undefined ? { jobId: holder.boundJobId } : {}),
          });
        }
      }
    }
    return out;
  }

  deleteRun(runId: string): void {
    this.byRun.delete(runId);
  }

  markWriterDispatchedUnbound(runId: string, callKey: string, dispatchPermit?: string): void {
    const state = this.getOrCreateState(runId);
    if (dispatchPermit !== undefined) {
      const proof = this.getOrCreateCallKeyProof(state, callKey);
      proof.execution ??= { dispatchPermit, recoveryAttemptCount: 0, writerLiveness: "alive" };
      for (const early of proof.pendingQualified ?? []) applyWriterStop(proof.execution, early);
    }
    const prev = state.localJobOutcomeByCallKey.get(callKey);
    if (!prev || prev === "unstarted") {
      state.localJobOutcomeByCallKey.set(callKey, "in_flight");
    }
  }

  recordWriterLocalOutcome(runId: string, callKey: string, facts: WriterLocalOutcomeFacts, dispatchPermit?: string): void {
    const state = this.getOrCreateState(runId);
    const execution = state.proofsByCallKey.get(callKey)?.execution;
    if (dispatchPermit !== undefined && execution) {
      if (facts.writerStopped) applyWriterStop(execution, { dispatchPermit });
      if (execution.dispatchPermit !== dispatchPermit) {
        this.reconcile(state);
        return;
      }
    }
    if (facts.writerStopped) {
      state.localStoppedCallKeys.add(callKey);
    }
    const prev = state.localJobOutcomeByCallKey.get(callKey) ?? "unstarted";
    if (facts.jobOutcome === "no_job") {
      state.localJobOutcomeByCallKey.set(callKey, "no_job");
    } else if (prev === "unstarted" || prev === "in_flight") {
      state.localJobOutcomeByCallKey.set(callKey, "unknown_job");
    }
    this.reconcile(state);
  }

  controlFor(runId: string, callKey: string, jobId: string) {
    const control = this.byRun.get(runId)?.proofsByCallKey.get(callKey)?.control;
    return control?.outcome.jobId === jobId &&
      this.acceptedJobForPermit(runId, callKey, control.dispatchPermit) === jobId ? control : undefined;
  }

  // A live lock and the ability to stop a job are different resources.
  bindControl(runId: string, callKey: string, input: Parameters<RunWriterLivenessGuard["retainOrReleaseAcceptedJobLock"]>[0]) {
    const { dispatchPermit, outcome: job, dispatchVersion, onLateStop } = input;
    const proof = this.byRun.get(runId)?.proofsByCallKey.get(callKey);
    if (!proof || !dispatchPermit) return job.controlHandle;
    if (this.acceptedJobForPermit(runId, callKey, dispatchPermit) !== job.jobId) return undefined;
    const prior = this.controlFor(runId, callKey, job.jobId);
    if (prior) return prior.outcome.controlHandle;
    const source = job.controlHandle;
    if (!source?.cancel) return undefined;
    let requested: Promise<void | ExternalJobCancelOutcome> | undefined;
    const handle = { cancel: () => requested ??= Promise.resolve().then(() => source.cancel!()) };
    proof.control = { dispatchPermit, dispatchVersion, outcome: { ...job, controlHandle: handle }, onLateStop };
    return handle;
  }

  bindWriterJobId(runId: string, callKey: string, jobId: string): void {
    const state = this.getOrCreateState(runId);
    let accepted = state.acceptedJobIdsByCallKey.get(callKey);
    if (!accepted) {
      accepted = new Set();
      state.acceptedJobIdsByCallKey.set(callKey, accepted);
    }
    accepted.add(jobId);
    const proof = state.proofsByCallKey.get(callKey);
    if (proof?.execution) {
      proof.execution.jobId = jobId;
      if (proof.attestedJobIds.has(jobId)) applyWriterStop(proof.execution, { jobId });
      for (const early of proof.pendingQualified ?? []) applyWriterStop(proof.execution, early);
    }

    if (state.localJobOutcomeByCallKey.get(callKey) !== "no_job") {
      state.localJobOutcomeByCallKey.set(callKey, "accepted_job");
    }

    const holder = state.activeHoldersByCallKey.get(callKey);
    const bindingChanged = holder && !holder.released && holder.boundJobId === undefined;
    if (bindingChanged) holder.boundJobId = jobId;
    this.reconcile(state, bindingChanged ? runId : undefined);
  }

  /**
   * Single unified commutative external writer-termination path: records monotonic termination/identity facts
   * and delegates ALL derivation & unlocking to `reconcile` so arrival order NEVER affects the outcome.
   */
  markWriterTerminated(
    runId: string,
    identity: WriterIdentity & { readonly callKey?: string },
  ): void {
    const { callKey, jobId } = identity;
    if (callKey === undefined && jobId === undefined) return;

    const state = this.getOrCreateState(runId);
    if (callKey !== undefined) {
      const proof = this.getOrCreateCallKeyProof(state, callKey);
      if (proof.execution) applyWriterStop(proof.execution, identity);
      if (identity.dispatchPermit !== undefined || identity.dispatchVersion !== undefined) {
        if ((!proof.execution || (jobId !== undefined && proof.execution.jobId === undefined)) &&
          !proof.pendingQualified?.some(p => p.jobId === jobId && p.dispatchPermit === identity.dispatchPermit && p.dispatchVersion === identity.dispatchVersion)) {
          (proof.pendingQualified ??= []).push({ dispatchPermit: identity.dispatchPermit, dispatchVersion: identity.dispatchVersion, jobId });
        }
      } else if (jobId !== undefined) {
        proof.attestedJobIds.add(jobId);
      } else if (!proof.execution?.recoveryAttemptCount) {
        proof.byCallKeyOnly = true;
      }
    } else if (jobId !== undefined) {
      state.pendingBareJobProofs.add(jobId);
    }

    this.reconcile(state);
  }

  hasAcceptedJob(runId: string, callKey: string): boolean {
    return Boolean(this.byRun.get(runId)?.acceptedJobIdsByCallKey.get(callKey)?.size);
  }

  acceptedJobForPermit(runId: string, callKey: string, permit: string): string | undefined {
    const state = this.byRun.get(runId);
    const execution = state?.proofsByCallKey.get(callKey)?.execution;
    if (execution?.dispatchPermit === permit && state?.acceptedJobIdsByCallKey.get(callKey)?.size === 1)
      return execution.jobId;
    return undefined;
  }

  beginProvenFirstStart(runId: string, callKey: string): void {
    this.beginRecoveryExecution(runId, callKey, true);
  }

  /** Only a job-specific proof can apply when an idempotent endpoint returns the same job. */
  beginRecoveryExecution(
    runId: string, callKey: string, confirmedUnstarted: boolean,
    dispatch?: { dispatchPermit: string; previousPermit?: string; previousVersion?: number; previousWriterStopped: boolean },
  ): void {
    const state = this.getOrCreateState(runId);
    const locallyStopped = state.localStoppedCallKeys.delete(callKey);
    const proof = this.getOrCreateCallKeyProof(state, callKey);
    if (dispatch) {
      const previousJobs = state.acceptedJobIdsByCallKey.get(callKey);
      const previousJob = proof.execution?.jobId ?? (previousJobs?.size === 1 ? [...previousJobs][0] : undefined);
      proof.control = undefined;
      proof.execution = beginWriterRecovery(dispatch.dispatchPermit, 1,
        { dispatchPermit: dispatch.previousPermit, dispatchVersion: dispatch.previousVersion, jobId: previousJob },
        dispatch.previousWriterStopped || locallyStopped || proof.byCallKeyOnly || proof.execution?.writerLiveness === "terminated_verified");
      for (const jobId of proof.attestedJobIds) applyWriterStop(proof.execution, { jobId });
      for (const early of proof.pendingQualified ?? []) applyWriterStop(proof.execution, early);
    }
    if (confirmedUnstarted) proof.attestedJobIds.clear();
    proof.byCallKeyOnly = false;
    state.localJobOutcomeByCallKey.set(callKey, "in_flight");
  }

  hasOutstandingPredecessor(runId: string, callKey: string): boolean {
    return this.byRun.get(runId)?.proofsByCallKey.get(callKey)?.execution?.priorWriter !== undefined;
  }

  restoreWriter(runId: string, callKey: string, writer: Readonly<WriterStopState>): void {
    const state = this.getOrCreateState(runId);
    const proof = this.getOrCreateCallKeyProof(state, callKey);
    proof.execution = { ...writer, ...(writer.priorWriter ? { priorWriter: { ...writer.priorWriter } } : {}) };
    proof.byCallKeyOnly = false;
  }

  /** Consume a committed aggregate stop only for the same registered holder checked by the caller. */
  captureHolderStop(runId: string, callKey: string): (() => void) | undefined {
    const state = this.byRun.get(runId);
    const holder = state?.activeHoldersByCallKey.get(callKey);
    if (!state || !holder) return undefined;
    const conflicts = (): boolean => !state.proofsByCallKey.get(callKey)?.execution?.recoveryAttemptCount &&
      this.deriveCallKeyResolution(state, callKey).status === "conflict";
    if (conflicts()) return undefined;
    const permit = state.proofsByCallKey.get(callKey)?.execution?.dispatchPermit;
    const job = holder.boundJobId;
    return () => {
      if (conflicts() || state.activeHoldersByCallKey.get(callKey) !== holder || holder.boundJobId !== job ||
          state.proofsByCallKey.get(callKey)?.execution?.dispatchPermit !== permit) return;
      state.activeHoldersByCallKey.delete(callKey);
      holder.released = true;
      holder.releaseOnce();
      this.onReconciled?.();
    };
  }

  /**
   * Atomically registers a live-writer lock holder OR reconciles immediately against an early-arrived
   * verified termination proof strictly scoped to `(runId, callKey)`.
   * Returns `true` when the holder was immediately verified and released.
   */
  registerLiveWriterLock(
    runId: string,
    callKey: string,
    releaseLock: () => void,
    jobId?: string,
  ): boolean {
    const state = this.getOrCreateState(runId);
    if (jobId !== undefined) {
      this.bindWriterJobId(runId, callKey, jobId);
    } else if (!state.localJobOutcomeByCallKey.has(callKey)) {
      state.localJobOutcomeByCallKey.set(callKey, "in_flight");
    }

    const derived = this.deriveCallKeyResolution(state, callKey);
    const effectiveBoundJobId =
      jobId ?? (derived.status === "known_job" ? derived.jobId : undefined);
    const existing = state.activeHoldersByCallKey.get(callKey);
    const newlyBound = effectiveBoundJobId !== undefined && existing?.boundJobId === undefined;
    if (!existing || existing.released) {
      const holder: ActiveWriterHolder = {
        callKey,
        ...(effectiveBoundJobId !== undefined ? { boundJobId: effectiveBoundJobId } : {}),
        releaseOnce: releaseLock,
        released: false,
      };
      state.activeHoldersByCallKey.set(callKey, holder);
    } else if (effectiveBoundJobId !== undefined && existing.boundJobId === undefined) {
      existing.boundJobId = effectiveBoundJobId;
    }

    this.reconcile(state, !existing || existing.released || newlyBound ? runId : undefined);
    return !state.activeHoldersByCallKey.has(callKey);
  }

  private getOrCreateState(runId: string): RunWriterLivenessState {
    let state = this.byRun.get(runId);
    if (!state) {
      state = {
        localStoppedCallKeys: new Set(),
        localJobOutcomeByCallKey: new Map(),
        acceptedJobIdsByCallKey: new Map(),
        proofsByCallKey: new Map(),
        pendingBareJobProofs: new Set(),
        activeHoldersByCallKey: new Map(),
      };
      this.byRun.set(runId, state);
    }
    return state;
  }

  private getOrCreateCallKeyProof(
    state: RunWriterLivenessState,
    callKey: string,
  ): CallKeyTerminationProof {
    let proof = state.proofsByCallKey.get(callKey);
    if (!proof) {
      proof = { byCallKeyOnly: false, attestedJobIds: new Set() };
      state.proofsByCallKey.set(callKey, proof);
    }
    return proof;
  }

  private deriveCallKeyResolution(
    state: RunWriterLivenessState,
    callKey: string,
  ): DerivedCallKeyJobResolution {
    const jobOutcome = state.localJobOutcomeByCallKey.get(callKey) ?? "unstarted";
    const accepted = state.acceptedJobIdsByCallKey.get(callKey);
    const acceptedSize = accepted?.size ?? 0;
    const proof = state.proofsByCallKey.get(callKey);
    const attestedSize = proof?.attestedJobIds.size ?? 0;
    const holder = state.activeHoldersByCallKey.get(callKey);

    if (acceptedSize > 1) {
      return { status: "conflict" };
    }
    if (jobOutcome === "no_job") {
      return acceptedSize > 0 || attestedSize > 0 ? { status: "conflict" } : { status: "no_job" };
    }
    if (acceptedSize === 1) {
      const acceptedJobId = accepted!.values().next().value as string;
      if (holder?.boundJobId !== undefined && holder.boundJobId !== acceptedJobId) {
        return { status: "conflict" };
      }
      return { status: "known_job", jobId: acceptedJobId };
    }
    if (jobOutcome === "in_flight") {
      return { status: "ambiguous" };
    }
    if (jobOutcome === "unknown_job") {
      if (!proof || attestedSize === 0) {
        return { status: "ambiguous" };
      }
      if (attestedSize === 1) {
        return {
          status: "known_job",
          jobId: proof.attestedJobIds.values().next().value as string,
        };
      }
      return { status: "conflict" };
    }
    // `jobOutcome === "unstarted"` (not dispatched yet, or early proof arrived before dispatch):
    if (attestedSize > 1) {
      return { status: "conflict" };
    }
    if (attestedSize === 1) {
      return {
        status: "known_job",
        jobId: proof!.attestedJobIds.values().next().value as string,
      };
    }
    return { status: "no_job" };
  }

  private isCallKeyVerified(
    state: RunWriterLivenessState,
    callKey: string,
    resolution: DerivedCallKeyJobResolution,
  ): boolean {
    const proof = state.proofsByCallKey.get(callKey);
    if (proof?.execution?.recoveryAttemptCount) return writersStopped(proof.execution);
    if (resolution.status === "conflict") return false;
    if (proof?.execution && writersStopped(proof.execution)) return true;
    if (state.localStoppedCallKeys.has(callKey)) return true;
    if (proof?.byCallKeyOnly === true) return true;
    if (resolution.status === "known_job") {
      return proof?.attestedJobIds.has(resolution.jobId) === true;
    }
    return false;
  }

  private reconcile(state: RunWriterLivenessState, changedHolderRunId?: string): void {
    const collectAllCallKeys = (): Set<string> =>
      new Set([
        ...state.localStoppedCallKeys,
        ...state.localJobOutcomeByCallKey.keys(),
        ...state.acceptedJobIdsByCallKey.keys(),
        ...state.proofsByCallKey.keys(),
        ...state.activeHoldersByCallKey.keys(),
      ]);

    const releaseVerifiedHolders = (
      resolutions: ReadonlyMap<string, DerivedCallKeyJobResolution>,
    ): void => {
      for (const [holderCallKey, holder] of [...state.activeHoldersByCallKey.entries()]) {
        const res =
          resolutions.get(holderCallKey) ?? this.deriveCallKeyResolution(state, holderCallKey);
        if (res.status === "known_job" && holder.boundJobId === undefined) {
          holder.boundJobId = res.jobId;
        }
        if (this.isCallKeyVerified(state, holderCallKey, res)) {
          state.activeHoldersByCallKey.delete(holderCallKey);
          if (!holder.released) {
            holder.released = true;
            holder.releaseOnce();
          }
        }
      }
    };

    const computeResolutions = (): Map<string, DerivedCallKeyJobResolution> => {
      const map = new Map<string, DerivedCallKeyJobResolution>();
      for (const ck of collectAllCallKeys()) {
        map.set(ck, this.deriveCallKeyResolution(state, ck));
      }
      return map;
    };

    // Phase 1: Derive Axis-3 resolutions & release any holders already satisfied on Axis 2.
    const resolutionsBeforeBare = computeResolutions();
    releaseVerifiedHolders(resolutionsBeforeBare);

    // Phase 2: Build Axis-3 jobId ownership table across all known callKeys.
    const ownersByJobId = new Map<string, Set<string>>();
    const addOwner = (jobId: string, callKey: string): void => {
      let owners = ownersByJobId.get(jobId);
      if (!owners) {
        owners = new Set();
        ownersByJobId.set(jobId, owners);
      }
      owners.add(callKey);
    };

    let hasAmbiguousOrConflicted = false;
    for (const [ck, res] of resolutionsBeforeBare.entries()) {
      if (res.status === "ambiguous" || res.status === "conflict") {
        hasAmbiguousOrConflicted = true;
      } else if (res.status === "known_job") {
        addOwner(res.jobId, ck);
      }
    }
    for (const [ck, accepted] of state.acceptedJobIdsByCallKey.entries()) {
      for (const jid of accepted) {
        addOwner(jid, ck);
      }
    }

    // Phase 3: Promote unambiguous bare jobId proofs ONLY when zero ambiguous/conflicted writers exist.
    if (!hasAmbiguousOrConflicted) {
      for (const bareJobId of [...state.pendingBareJobProofs]) {
        const owners = ownersByJobId.get(bareJobId);
        if (owners && owners.size === 1) {
          const soleCallKey = owners.values().next().value as string;
          const soleRes = resolutionsBeforeBare.get(soleCallKey);
          if (soleRes?.status === "known_job" && soleRes.jobId === bareJobId) {
            const proof = this.getOrCreateCallKeyProof(state, soleCallKey);
            proof.attestedJobIds.add(bareJobId);
            if (proof.execution) applyWriterStop(proof.execution, { jobId: bareJobId });
          }
          state.pendingBareJobProofs.delete(bareJobId);
        }
      }
    }

    // Phase 4: Release any holders newly satisfied by promoted bare jobId proofs.
    releaseVerifiedHolders(computeResolutions());
    this.onReconciled?.(state.activeHoldersByCallKey.size > 0 ? changedHolderRunId : undefined);
  }
}
