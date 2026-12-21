import { ExecutionStartRefusedError, type EngineToolSpec, type ToolCompletedOutcome, type ToolSettlementItem, type WriterIdentity, type WriterStopState } from "./contracts.js";
import { deliverReceipts } from "./commit-channel.js";
import { applyWriterStop, beginWriterRecovery, completionReceipt, sameEffect, writerEvidenceEntries, writersStopped,
  type Completion, type DispatchEvidence, type IssuedWriter } from "./journal-state-reducer.js";
import { resourceKeysWithin } from "./resource-lock.js";
import { NON_COOPERATIVE_ABORT_GRACE_MS } from "./run-limits.js";
import { type JobInspector, shouldStopJob } from "./job-actions.js";
import type {
  ExternalJobCancelOutcome,
  JournalPort,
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

export function normalizeExecution(outcome: ToolExecutionOutcome | string): ToolExecutionOutcome {
  return typeof outcome === "string" ? { kind: "completed", content: outcome, isError: false } : outcome;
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

export function committedOutcome(tool: string, outcome?: ToolCompletedOutcome): ToolCompletedOutcome {
  return outcome ?? { kind: "completed", content: `Reconciled committed effect for "${tool}".` };
}

export function effectOutcomeOf(result: Pick<ToolSettlementItem, "status" | "writeReceipt">) {
  if (result.status === "uncertain") return "uncertain";
  return (result.writeReceipt?.committed ?? result.status === "ok") ? "committed" : "failed";
}

interface ExecutionContext {
  readonly callKey: string;
  readonly effectIdempotencyKey: string;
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
  readonly releaseLockOnce?: (jobId?: string) => void;
  readonly tryCancel: () => boolean;
}

type ExecutionResult = ToolCompletedOutcome | ToolAcceptedOutcome | { kind: "rejected"; error: unknown };
type ExecutionDecision =
  | { kind: "accepted"; outcome: ToolAcceptedOutcome; stopped: Promise<boolean> }
  | { kind: "settled"; writerStopped: boolean; noExternalJob?: true; finalCommitEpochFenced?: boolean;
      fields: Omit<ToolSettlementItem, "kind" | "seq" | "callKey" | "toolName" | "providerCallId"> };

interface NormalizedThrownWriterEvidence {
  readonly finalCommitEpochFenced: boolean;
  readonly effectNotStarted: boolean;
  readonly writerStopped: boolean;
  readonly effectFailedCleanly: boolean;
  readonly noExternalJob: boolean;
}

interface ActiveWriterHolder {
  readonly callKey: string;
  boundJobId?: string;
  readonly releaseOnce: (jobId?: string) => void;
}

interface BoundControl {
  readonly dispatchPermit: string;
  readonly dispatchVersion?: number;
  readonly outcome: ToolAcceptedOutcome;
}

/** One local owner per call. A stopped writer can still have an unknown job
 * number, and a verified job number alone never proves that writing stopped. */
interface LocalWriter {
  execution?: WriterStopState;
  job?: "in_flight" | "no_job" | "unknown_job" | "conflict" | { jobId: string };
  control?: BoundControl;
  pendingQualified?: WriterIdentity[];
  earlyStop?: true;
  readonly attestedJobIds: Set<string>;
}

interface RunWriterLivenessState {
  readonly calls: Map<string, LocalWriter>;
  readonly pendingBareJobProofs: Set<string>;
  readonly holders: Map<string, ActiveWriterHolder>;
}

function jobOwnership(call: LocalWriter, holder?: ActiveWriterHolder) {
  const { job, attestedJobIds: ids } = call;
  if (typeof job === "object")
    return holder?.boundJobId !== undefined && holder.boundJobId !== job.jobId ? "conflict" : job;
  if (job === "in_flight") return "ambiguous";
  if (job === "conflict" || ids.size > 1 || (job === "no_job" && ids.size)) return "conflict";
  if (ids.size === 1) return { jobId: ids.values().next().value! };
  return job === "unknown_job" ? "ambiguous" : "no_job";
}

function attestJob(call: LocalWriter, jobId: string) {
  call.attestedJobIds.add(jobId);
  if (call.execution) applyWriterStop(call.execution, { jobId });
}

function applyEarlyProofs(call: LocalWriter) {
  if (!call.execution) return;
  if (call.earlyStop) applyWriterStop(call.execution, {});
  for (const jobId of call.attestedJobIds) applyWriterStop(call.execution, { jobId });
  for (const proof of call.pendingQualified ?? []) applyWriterStop(call.execution, proof);
}

function extractThrownWriterEvidence(err: unknown): NormalizedThrownWriterEvidence {
  const candidate =
    err instanceof BoundedToolAbortError && err.cause !== undefined ? err.cause : err;
  const raw =
    candidate && typeof candidate === "object"
      ? (candidate as ThrownToolExecutionEvidence)
      : undefined;
  // Strictly zero cross-axis inference once `spec.execute()` has been invoked:
  //   - Axis 2: same-epoch admission remains live until the writer has drained.
  //   - Axis 1 (effectFailedCleanly / effectNotStarted): honored ONLY when writer is also stopped/fenced.
  //   - Axis 3 (noExternalJob): ONLY explicit `noExternalJob: true`.
  const writerStopped = raw?.writerStopped === true;
  const effectNotStarted = writerStopped && raw?.effectNotStarted === true;
  const effectFailedCleanly =
    writerStopped && (raw?.effectFailedCleanly === true || raw?.effectNotStarted === true);
  const noExternalJob = raw?.noExternalJob === true;
  return {
    effectNotStarted,
    finalCommitEpochFenced: raw?.finalCommitEpochFenced === true,
    writerStopped,
    effectFailedCleanly,
    noExternalJob,
  };
}


type SaveProof = (writer: IssuedWriter & { readonly callKey: string }, proof: DispatchEvidence) => Promise<void>;
export type WriterUpdate = Omit<Extract<import("./contracts.js").JournalRecord["entry"], { kind: "writer_state_update" }>, "kind">;

function matchesAcceptance(job: ToolAcceptedOutcome, ctx: ExecutionContext) {
  return job.ownerEpoch === ctx.writerEpoch &&
    (!job.targetResources.length || resourceKeysWithin(ctx.targetResources, job.targetResources));
}

export class RunWriterLivenessGuard {
  constructor(
    private readonly tracker: WriterLivenessTracker,
    readonly runId: string,
    private readonly saveProof?: SaveProof,
  ) {}

  withJournal(journal: JournalPort, refresh?: SaveProof) {
    const { runId } = this;
    return new RunWriterLivenessGuard(this.tracker, runId, async (issued, proof) => {
      await deliverReceipts(journal, runId, head => writerEvidenceEntries(head, issued, proof),
        () => refresh?.(issued, proof).catch(() => undefined));
    });
  }

  /** Publish evidence with the outcome. After displacement relay only the
   * proof for the original permit, never a stale settlement or a new grant. */
  async publish<T extends WriterUpdate, R = void | false>(owner: IssuedWriter | undefined, update: T,
    save?: (entry: T) => Promise<R> | R) {
    let received = false;
    try {
      const answer = await save?.(update);
      received = !!save && answer !== false;
      return answer;
    } finally {
      const result = update.settledSnapshot;
      if (!received && owner) void this.relayProof({
        ...owner, callKey: update.callKey, jobId: update.jobId ?? owner.jobId,
      }, {
        writerStopped: update.writerLiveness === "terminated_verified",
        noExternalJob: update.noExternalJob,
        finalCommitEpochFenced: update.finalCommitEpochFenced,
      }, result?.executionStarted && (result.status === "ok" || result.status === "error") ? result : undefined);
    }
  }

  relayProof(writer: IssuedWriter & { readonly callKey: string }, evidence: Omit<DispatchEvidence, "completion">, result?: Completion) {
    // Failure to publish is not proof of a stop.
    const writerStopped = evidence.writerStopped === true;
    const finalCommitEpochFenced = evidence.finalCommitEpochFenced === true;
    const noExternalJob = evidence.noExternalJob === true;
    const { callKey, writerEpoch, dispatchPermit, dispatchVersion, jobId } = writer;
    if (result || writerStopped || finalCommitEpochFenced || noExternalJob || jobId !== undefined)
      return this.saveProof?.({ callKey, writerEpoch, dispatchPermit, dispatchVersion, jobId }, {
        writerStopped, finalCommitEpochFenced, noExternalJob, completion: result && completionReceipt(result),
      });
  }

  confirmJobStopped(callKey: string, jobId: string, dispatchPermit?: string, dispatchVersion?: number): void {
    this.tracker.markWriterTerminated(this.runId, { callKey, jobId, dispatchPermit, dispatchVersion });
  }

  markDispatchedUnbound(callKey: string, dispatchPermit?: string): void {
    this.tracker.markWriterDispatchedUnbound(this.runId, callKey, dispatchPermit);
  }

  recordLocalStoppedNoJob(callKey: string, dispatchPermit?: string): void {
    this.recordLocalOutcome(callKey, { writerStopped: true, jobOutcome: "no_job" }, dispatchPermit);
  }

  recordLocalOutcome(callKey: string, facts: WriterLocalOutcomeFacts, dispatchPermit?: string): void {
    this.tracker.recordWriterLocalOutcome(this.runId, callKey, facts, dispatchPermit);
  }

  controlFor(callKey: string, jobId: string) {
    return this.tracker.controlFor(this.runId, callKey, jobId);
  }

  /** Effect certainty and the right to unlock the target are independent. */
  finishExecution(result: ExecutionResult, ctx: ExecutionContext): ExecutionDecision {
    const { callKey, dispatchPermit, invoked, writer, releaseLockOnce } = ctx;
    if (result.kind === "accepted") {
      if (!matchesAcceptance(result, ctx)) {
        result = { kind: "rejected", error: new Error("Job acceptance does not match the authorized dispatch.") };
      } else {
        const stop = shouldStopJob(result, Date.now(), ctx.tryCancel());
        return { kind: "accepted", outcome: result, stopped: this.retainOrReleaseAcceptedJobLock({
          callKey, dispatchPermit, outcome: result, releaseLockOnce, tryCancel: stop,
          inspectJob: ctx.inspectJob, controllerEpoch: ctx.writerEpoch,
        }) };
      }
    }
    if (result.kind === "completed") {
      if (writer) this.recordLocalStoppedNoJob(callKey, dispatchPermit);
      if (!sameEffect(ctx, result)) return {
        kind: "settled", writerStopped: true, noExternalJob: true,
        fields: { status: writer ? "uncertain" : "error", executionStarted: true, isError: true,
          content: [{ type: "text", text: "The tool returned a receipt for a different operation." }] },
      };
      const fields = completedFields(result);
      return { kind: "settled", writerStopped: true, noExternalJob: true,
        fields: ctx.priorEffectUnknown && fields.isError && !result.writeReceipt?.committed
          ? { ...fields, status: "uncertain" } : fields };
    }
    const error = result.error;
    const bounded = error instanceof BoundedToolAbortError ? error : undefined;
    // Completion can race nested settlement after the grace timer wins.
    const pending = bounded?.onExecOutcome;
    const evidence = extractThrownWriterEvidence(pending ? undefined : error);
    const noExternalJob = !invoked || evidence.noExternalJob;
    const writerStopped = !writer || !invoked || evidence.writerStopped;
    const uncertain = ctx.priorEffectUnknown || (invoked && !evidence.effectFailedCleanly &&
      (writer || (!!pending && ctx.executionMode === "background_job")));
    if (writer) {
      // A still-running call may yet identify its job. Until then it remains in flight.
      if (!pending) this.recordLocalOutcome(callKey, {
        writerStopped, jobOutcome: noExternalJob ? "no_job" : "unknown_job",
      }, dispatchPermit);
      if (!writerStopped && releaseLockOnce) this.tracker.registerLiveWriterLock(this.runId, callKey, releaseLockOnce);
    }
    if (pending && invoked) this.observeLate(pending, ctx);
    const refusal = bounded?.cause ?? error;
    const refused = (!invoked || evidence.effectNotStarted) && refusal instanceof ExecutionStartRefusedError ? refusal : undefined;
    const peer = bounded?.kind === "peer_terminated" || ctx.peerTerminated;
    const aborted = bounded || ctx.aborted || (error instanceof Error && error.name === "AbortError");
    const status = uncertain ? "uncertain" : refused?.status ??
      (bounded?.kind !== "timeout" && (aborted || peer) ? "cancelled" : "error");
    const reason = uncertain ? undefined : refused?.reason ?? (!invoked || evidence.effectNotStarted
      ? peer ? "terminated_by_peer_call" : !invoked && ctx.durabilityBlocked ? "durability_required"
        : aborted ? "cancelled_before_dispatch" : "dispatch_failed" : undefined);
    return {
      kind: "settled", writerStopped, ...(noExternalJob && { noExternalJob: true }), finalCommitEpochFenced: evidence.finalCommitEpochFenced, fields: {
        status, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
        isError: reason !== "terminated_by_peer_call",
        ...(reason ? { notStartedReason: reason } : {}),
        ...(invoked && !refused ? { executionStarted: true } : {}),
      },
    };
  }

  /** A late handle is still a stop obligation until a durable controller
   * supersedes it. Only the original dispatch may accept its proof. */
  async finishLateJob(outcome: ToolAcceptedOutcome, ctx: Pick<ExecutionContext, "callKey" | "dispatchPermit" | "inspectJob">) {
    const { callKey, dispatchPermit } = ctx;
    const { ownerEpoch, deadlineMs, targetResources, jobId } = outcome;
    const owner = { callKey, writerEpoch: ownerEpoch, dispatchPermit, jobId };
    void this.relayProof(owner, { finalCommitEpochFenced: outcome.finalCommitEpochFenced });
    const decision = await ctx.inspectJob?.(callKey, jobId, { dispatchPermit, ownerEpoch, deadlineMs, targetResources });
    if (decision?.kind === "leave") return;
    if (decision?.kind === "stopped") {
      this.tracker.bindWriterJobId(this.runId, callKey, jobId);
      this.confirmJobStopped(callKey, jobId, dispatchPermit);
      return;
    }
    await this.retainOrReleaseAcceptedJobLock({
      callKey, dispatchPermit, outcome, tryCancel: decision?.kind !== "receipt", late: true,
    });
  }

  private observeLate(outcome: Promise<LateToolExecutionResult>, ctx: ExecutionContext): void {
    const { callKey, dispatchPermit } = ctx;
    void outcome.then(async result => {
      let completed: ToolCompletedOutcome | undefined;
      if (result.kind === "resolved") {
        const response = normalizeExecution(result.outcome);
        if (response.kind === "accepted") {
          if (matchesAcceptance(response, ctx)) await this.finishLateJob(response, ctx);
          return;
        }
        if (response.kind !== "completed") return;
        completed = response;
      }
      const facts = result.kind === "rejected" ? extractThrownWriterEvidence(result.error) : undefined;
      const writerStopped = facts?.writerStopped ?? true;
      const noExternalJob = !facts || facts.noExternalJob;
      if (ctx.writer) this.recordLocalOutcome(callKey, {
        writerStopped, jobOutcome: noExternalJob ? "no_job" : "unknown_job",
      }, dispatchPermit);
      if (ctx.writer || noExternalJob)
        await this.relayProof({ callKey, writerEpoch: ctx.writerEpoch, dispatchPermit },
          facts ?? { writerStopped, noExternalJob }, ctx.writer ? completed : undefined);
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
    readonly releaseLockOnce?: (jobId?: string) => void;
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
      if (!releaseLockOnce) void this.relayProof({ callKey, writerEpoch: outcome.ownerEpoch, dispatchPermit,
        dispatchVersion: input.dispatchVersion, jobId: outcome.jobId }, { writerStopped: true });
    };
    const handle = this.tracker.bindControl(this.runId, callKey, input);
    if (!tryCancel && dispatchPermit && outcome.controlHandle?.cancel && input.inspectJob) {
      // The physical controller survives a writer claim. Only a new capable holder,
      // a completion receipt, or the bounded stop obligation retires it.
      const { inspectJob, controllerEpoch } = input;
      void inspectJob(callKey, outcome.jobId, {
        dispatchPermit, controllerEpoch, attached: true, ownerEpoch: outcome.ownerEpoch,
        deadlineMs: outcome.deadlineMs, targetResources: outcome.targetResources,
      }).then(async action => {
        if (action.kind === "stopped") releaseUnified();
        if (action.kind !== "stop") return;
        await this.retainOrReleaseAcceptedJobLock({
          callKey, dispatchPermit, outcome: { ...outcome, controlHandle: handle }, tryCancel: true, late: true,
        });
      }).catch(() => undefined);
    }
    if (releaseLockOnce) {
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
      if (action.kind === "stopped") releaseUnified();
      if (action.kind !== "stop") return verified;
    }
    const cancelled = Promise.resolve().then(() => handle.cancel!()).then(
      res => {
        if (res?.writerStopped === true) return releaseUnified();
        if (res?.finalCommitEpochFenced === true)
          return this.relayProof({ callKey, writerEpoch: outcome.ownerEpoch, dispatchPermit,
            dispatchVersion: input.dispatchVersion, jobId: outcome.jobId }, { finalCommitEpochFenced: true });
      }, () => undefined,
    );
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([cancelled, new Promise<void>(resolve => {
        graceTimer = setTimeout(resolve, NON_COOPERATIVE_ABORT_GRACE_MS);
      })]);
      return verified;
    } finally {
      if (graceTimer !== undefined) clearTimeout(graceTimer);
    }
  }

}

/** Physical holders survive a driver handoff until the matching dispatch
 * and its predecessor can no longer write. */
export class WriterLivenessTracker {
  private readonly byRun = new Map<string, RunWriterLivenessState>();

  constructor(private readonly onReconciled?: (changedHolderRunId?: string) => void) {}

  forRun(runId: string): RunWriterLivenessGuard {
    return new RunWriterLivenessGuard(this, runId);
  }

  private state(runId: string) {
    let state = this.byRun.get(runId);
    if (!state) {
      state = { calls: new Map(), holders: new Map(), pendingBareJobProofs: new Set() };
      this.byRun.set(runId, state);
    }
    return state;
  }

  private call(state: RunWriterLivenessState, key: string): LocalWriter {
    let call = state.calls.get(key);
    if (!call) {
      call = { attestedJobIds: new Set() };
      state.calls.set(key, call);
    }
    return call;
  }

  hasActiveHolders(runId: string): boolean {
    return !!this.byRun.get(runId)?.holders.size;
  }

  hasActiveHolder(runId: string, callKey: string): boolean {
    return this.byRun.get(runId)?.holders.has(callKey) === true;
  }

  listActiveHolders(onlyRunId?: string): readonly { readonly runId: string; readonly callKey: string; readonly jobId?: string }[] {
    const out: { runId: string; callKey: string; jobId?: string }[] = [];
    const states = onlyRunId === undefined ? this.byRun : [[onlyRunId, this.byRun.get(onlyRunId)] as const];
    for (const [runId, state] of states) {
      if (!state) continue;
      for (const { callKey, boundJobId } of state.holders.values())
        out.push({ runId, callKey, ...(boundJobId !== undefined && { jobId: boundJobId }) });
    }
    return out;
  }

  deleteRun(runId: string): void {
    this.byRun.delete(runId);
  }

  markWriterDispatchedUnbound(runId: string, callKey: string, dispatchPermit?: string): void {
    const call = this.call(this.state(runId), callKey);
    if (dispatchPermit !== undefined && !call.execution) {
      call.execution = { dispatchPermit, recoveryAttemptCount: 0, writerLiveness: "alive" };
      applyEarlyProofs(call);
    }
    call.job ??= "in_flight";
  }

  recordWriterLocalOutcome(runId: string, callKey: string, facts: WriterLocalOutcomeFacts, dispatchPermit?: string): void {
    const state = this.state(runId);
    const call = this.call(state, callKey);
    if (facts.writerStopped) {
      if (call.execution) applyWriterStop(call.execution, { dispatchPermit });
      else call.earlyStop = true;
    }
    // A late outcome can drain a predecessor, but never changes its successor's job.
    if (!call.execution || dispatchPermit === undefined || call.execution.dispatchPermit === dispatchPermit) {
      if (facts.jobOutcome === "no_job")
        call.job = typeof call.job === "object" || call.job === "conflict" ? "conflict" : "no_job";
      else if (!call.job || call.job === "in_flight") call.job = facts.jobOutcome;
    }
    this.reconcile(state);
  }

  controlFor(runId: string, callKey: string, jobId: string) {
    const control = this.byRun.get(runId)?.calls.get(callKey)?.control;
    return control?.outcome.jobId === jobId &&
      this.acceptedJobForPermit(runId, callKey, control.dispatchPermit) === jobId ? control : undefined;
  }

  // Multiple observers of the same physical handle share its single cancellation request.
  bindControl(runId: string, callKey: string, input: Parameters<RunWriterLivenessGuard["retainOrReleaseAcceptedJobLock"]>[0]) {
    const { dispatchPermit, outcome: job, dispatchVersion } = input;
    const call = this.byRun.get(runId)?.calls.get(callKey);
    if (!call || !dispatchPermit) return job.controlHandle;
    if (this.acceptedJobForPermit(runId, callKey, dispatchPermit) !== job.jobId) return undefined;
    if (call.control) return call.control.outcome.controlHandle;
    const source = job.controlHandle;
    if (!source?.cancel) return undefined;
    let requested: Promise<void | ExternalJobCancelOutcome> | undefined;
    const handle = { cancel: () => requested ??= Promise.resolve().then(() => source.cancel!()) };
    call.control = { dispatchPermit, dispatchVersion, outcome: { ...job, controlHandle: handle } };
    return handle;
  }

  bindWriterJobId(runId: string, callKey: string, jobId: string): void {
    const state = this.state(runId);
    const call = this.call(state, callKey);
    if (call.job === "no_job" || call.job === "conflict" || (typeof call.job === "object" && call.job.jobId !== jobId)) {
      call.job = "conflict";
    } else {
      call.job = { jobId };
      if (call.execution) call.execution.jobId = jobId;
      applyEarlyProofs(call);
    }
    const holder = state.holders.get(callKey);
    const changed = holder && holder.boundJobId === undefined;
    if (changed) holder.boundJobId = jobId;
    this.reconcile(state, changed ? runId : undefined);
  }

  markWriterTerminated(runId: string, identity: WriterIdentity & { readonly callKey?: string }): void {
    const { callKey, jobId, dispatchPermit, dispatchVersion } = identity;
    if (callKey === undefined && jobId === undefined) return;
    const state = this.state(runId);
    if (callKey === undefined) {
      state.pendingBareJobProofs.add(jobId!);
    } else {
      const call = this.call(state, callKey);
      if (call.execution) applyWriterStop(call.execution, identity);
      if (dispatchPermit !== undefined || dispatchVersion !== undefined) {
        if ((!call.execution || (jobId !== undefined && call.execution.jobId === undefined)) &&
          !call.pendingQualified?.some(p => p.jobId === jobId && p.dispatchPermit === dispatchPermit && p.dispatchVersion === dispatchVersion))
          (call.pendingQualified ??= []).push({ dispatchPermit, dispatchVersion, jobId });
      } else if (jobId !== undefined) call.attestedJobIds.add(jobId);
      else if (!call.execution) call.earlyStop = true;
    }
    this.reconcile(state);
  }

  hasAcceptedJob(runId: string, callKey: string): boolean {
    const job = this.byRun.get(runId)?.calls.get(callKey)?.job;
    return typeof job === "object" || job === "conflict";
  }

  acceptedJobForPermit(runId: string, callKey: string, permit: string): string | undefined {
    const call = this.byRun.get(runId)?.calls.get(callKey);
    return call?.execution?.dispatchPermit === permit && typeof call.job === "object" ? call.job.jobId : undefined;
  }

  beginProvenFirstStart(runId: string, callKey: string): void {
    this.beginRecoveryExecution(runId, callKey, true);
  }

  beginRecoveryExecution(
    runId: string, callKey: string, confirmedUnstarted: boolean,
    dispatch?: { dispatchPermit: string; previousPermit?: string; previousVersion?: number; previousWriterStopped: boolean },
  ): void {
    const call = this.call(this.state(runId), callKey);
    const previous = call.execution;
    const jobId = previous?.jobId ?? (typeof call.job === "object" ? call.job.jobId : undefined);
    call.control = undefined;
    call.execution = dispatch && beginWriterRecovery(dispatch.dispatchPermit, 1,
      { dispatchPermit: dispatch.previousPermit, dispatchVersion: dispatch.previousVersion, jobId },
      dispatch.previousWriterStopped || !!call.earlyStop || previous?.writerLiveness === "terminated_verified");
    call.earlyStop = undefined;
    if (confirmedUnstarted) call.attestedJobIds.clear();
    if (confirmedUnstarted || typeof call.job !== "object") call.job = "in_flight";
    applyEarlyProofs(call);
  }

  hasOutstandingPredecessor(runId: string, callKey: string): boolean {
    return !!this.byRun.get(runId)?.calls.get(callKey)?.execution?.priorWriter;
  }

  restoreWriter(runId: string, callKey: string, writer: Readonly<WriterStopState>): void {
    const call = this.call(this.state(runId), callKey);
    call.execution = { ...writer, ...(writer.priorWriter ? { priorWriter: { ...writer.priorWriter } } : {}) };
    call.earlyStop = undefined;
    applyEarlyProofs(call);
  }

  /** Never release a replacement while a read of its predecessor is pending. */
  captureHolderStop(runId: string, callKey: string): (() => void) | undefined {
    const state = this.byRun.get(runId);
    const holder = state?.holders.get(callKey);
    if (!state || !holder) return;
    const call = state.calls.get(callKey)!;
    const conflicts = () => !call.execution?.recoveryAttemptCount && jobOwnership(call, holder) === "conflict";
    if (conflicts()) return;
    const permit = call.execution?.dispatchPermit;
    const job = holder.boundJobId;
    return () => {
      if (conflicts() || state.holders.get(callKey) !== holder || holder.boundJobId !== job ||
          call.execution?.dispatchPermit !== permit) return;
      state.holders.delete(callKey);
      holder.releaseOnce(holder.boundJobId);
      this.onReconciled?.();
    };
  }

  registerLiveWriterLock(runId: string, callKey: string, releaseOnce: (jobId?: string) => void, jobId?: string): boolean {
    const state = this.state(runId);
    const call = this.call(state, callKey);
    if (jobId !== undefined) this.bindWriterJobId(runId, callKey, jobId);
    else call.job ??= "in_flight";
    if (!state.holders.has(callKey)) state.holders.set(callKey, { callKey, releaseOnce, boundJobId: jobId });
    this.reconcile(state, runId);
    return !state.holders.has(callKey);
  }

  /** Call-less attestations are usable only after every potential owner is
   * known. Ordinary evidence never has to scan historical calls. */
  private assignBareProofs(state: RunWriterLivenessState) {
    const owners = new Map<string, LocalWriter | null>();
    for (const [key, call] of state.calls) {
      const job = jobOwnership(call, state.holders.get(key));
      if (job === "ambiguous" || job === "conflict") return;
      if (job !== "no_job" && state.pendingBareJobProofs.has(job.jobId))
        owners.set(job.jobId, owners.has(job.jobId) ? null : call);
    }
    for (const [jobId, call] of owners) if (call) {
      attestJob(call, jobId);
      state.pendingBareJobProofs.delete(jobId);
    }
  }

  private reconcile(state: RunWriterLivenessState, changedHolderRunId?: string): void {
    if (state.pendingBareJobProofs.size) this.assignBareProofs(state);
    for (const [key, holder] of state.holders) {
      const call = state.calls.get(key)!;
      const job = jobOwnership(call, holder);
      if (typeof job === "object") holder.boundJobId ??= job.jobId;
      const stopped = call.execution && writersStopped(call.execution);
      const firstStop = call.earlyStop || (typeof job === "object" && call.attestedJobIds.has(job.jobId));
      const verified = call.execution?.recoveryAttemptCount ? stopped : job !== "conflict" && (stopped || firstStop);
      if (!verified) continue;
      state.holders.delete(key);
      holder.releaseOnce(holder.boundJobId);
    }
    this.onReconciled?.(state.holders.size ? changedHolderRunId : undefined);
  }
}
