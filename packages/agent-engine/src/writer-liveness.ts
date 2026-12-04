import type { WriterIdentity, WriterStopState } from "./contracts.js";
import { applyWriterStop, beginWriterRecovery, writersStopped } from "./journal-state-reducer.js";
import type {
  ExternalJobCancelOutcome,
  ThrownToolExecutionEvidence,
  ToolAcceptedOutcome,
  ToolExecutionOutcome,
} from "./contracts.js";

export const NON_COOPERATIVE_ABORT_GRACE_MS = 50;

export type LateToolExecutionResult =
  | { readonly kind: "resolved"; readonly outcome: ToolExecutionOutcome | string }
  | { readonly kind: "rejected"; readonly error: unknown };

export interface WriterLocalOutcomeFacts {
  /** True ONLY when local execution verified this writer never started or has fully stopped. */
  readonly writerStopped: boolean;
  /**
   * Local knowledge of whether this call created an external jobId:
   * - `"no_job"`: verified zero external jobId was created (`!toolExecuteInvoked`, `effectNotStarted`, `noExternalJob: true`, or normal `ToolCompletedOutcome`).
   * - `"unknown_job"`: post-dispatch failure without `noExternalJob: true` (an external jobId may exist).
   */
  readonly jobOutcome: "no_job" | "unknown_job";
}

export class BoundedToolAbortError extends Error {
  override readonly name = "BoundedToolAbortError";
  constructor(
    message: string,
    readonly kind: "timeout" | "peer_terminated" | "run_abort",
    readonly onExecOutcome: Promise<LateToolExecutionResult>,
    readonly isStillRunning: () => boolean,
    cause?: unknown,
  ) {
    super(message, cause !== undefined ? { cause } : undefined);
  }
}

export interface ReconcileRejectedWriterInput {
  readonly callKey: string;
  readonly err: unknown;
  readonly isNonReadWriter: boolean;
  readonly isMetaBatchWrapper: boolean;
  readonly toolExecuteInvoked: boolean;
  readonly lockLeaseHeld: boolean;
  readonly releaseLockOnce: () => void;
  readonly holderAlreadyRegistered: boolean;
}

export interface ReconcileRejectedWriterResult {
  readonly isMutationUncertain: boolean;
  readonly treatAsNotStarted: boolean;
  readonly retainLockUntilWriterStops: boolean;
}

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

interface CallKeyTerminationProof {
  execution?: WriterStopState;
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

  /**
   * Single shared 3-axis writer exception interpreter across direct, nested CodeMode, and post-timeout
   * late-rejection paths:
   *   - Engine-proved pre-dispatch (`!toolExecuteInvoked` or `isMetaBatchWrapper`): engine itself guarantees
   *     `{ writerStopped: true, jobOutcome: "no_job" }` and zero unconfirmed effect.
   *   - Post-dispatch (`toolExecuteInvoked === true`): strictly zero cross-axis inference:
   *       - Axis 1 (effectOutcome): `isMutationUncertain` is false ONLY when `writerStopped` AND (`effectFailedCleanly` or `effectNotStarted`);
   *       - Axis 2 (writerLiveness): `writerStopped` ONLY on explicit `writerStopped: true` or `finalCommitEpochFenced: true`;
   *       - Axis 3 (jobIdOwnership): `jobOutcome: "no_job"` ONLY on explicit `noExternalJob: true`.
   */
  reconcileRejectedWriter(input: ReconcileRejectedWriterInput): ReconcileRejectedWriterResult {
    if (!input.isNonReadWriter) {
      return {
        isMutationUncertain: false,
        treatAsNotStarted: !input.toolExecuteInvoked,
        retainLockUntilWriterStops: false,
      };
    }

    if (!input.toolExecuteInvoked || input.isMetaBatchWrapper) {
      this.recordLocalStoppedNoJob(input.callKey);
      if (input.holderAlreadyRegistered) {
        input.releaseLockOnce();
      }
      return {
        isMutationUncertain: false,
        treatAsNotStarted: !input.toolExecuteInvoked,
        retainLockUntilWriterStops: false,
      };
    }

    const ev = extractThrownWriterEvidence(input.err);
    const isMutationUncertain = !ev.effectFailedCleanly;
    const treatAsNotStarted = ev.effectNotStarted;

    this.recordLocalOutcome(input.callKey, {
      writerStopped: ev.writerStopped,
      jobOutcome: ev.noExternalJob ? "no_job" : "unknown_job",
    });

    if (ev.writerStopped) {
      if (input.holderAlreadyRegistered) {
        input.releaseLockOnce();
      }
      return {
        isMutationUncertain,
        treatAsNotStarted,
        retainLockUntilWriterStops: false,
      };
    }

    let retainLockUntilWriterStops = false;
    if (input.lockLeaseHeld) {
      if (input.holderAlreadyRegistered) {
        retainLockUntilWriterStops = true;
      } else {
        const alreadyVerified = this.tracker.registerLiveWriterLock(
          this.runId,
          input.callKey,
          input.releaseLockOnce,
        );
        retainLockUntilWriterStops = !alreadyVerified;
      }
    }

    return {
      isMutationUncertain,
      treatAsNotStarted: false,
      retainLockUntilWriterStops,
    };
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
    readonly releaseLockOnce: () => void;
    readonly hasLockLease: boolean;
    readonly tryCancel: boolean;
  }): Promise<boolean> {
    const { callKey, outcome, releaseLockOnce, hasLockLease, tryCancel } = input;
    this.tracker.bindWriterJobId(this.runId, callKey, outcome.jobId);
    const releaseUnified = (): void => {
      this.tracker.markWriterTerminated(this.runId, { callKey, jobId: outcome.jobId });
      releaseLockOnce();
    };
    if (outcome.finalCommitEpochFenced === true) {
      releaseUnified();
      return true;
    }
    if (hasLockLease) {
      const alreadyVerified = this.tracker.registerLiveWriterLock(
        this.runId,
        callKey,
        releaseLockOnce,
        outcome.jobId,
      );
      if (alreadyVerified) {
        releaseLockOnce();
        return true;
      }
      if (outcome.controlHandle?.onSettled) {
        void outcome.controlHandle.onSettled.then(
          () => releaseUnified(),
          () => undefined,
        );
      }
    }
    if (!tryCancel || !outcome.controlHandle?.cancel) {
      return false;
    }
    const cancelPromise = Promise.resolve().then(() => outcome.controlHandle!.cancel!());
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
      return verifiedWithinGrace;
    } finally {
      if (graceTimer !== undefined) clearTimeout(graceTimer);
    }
  }

  /**
   * Inspects the late settlement of a non-cooperative writer after abort/timeout grace (§4.2 3.3):
   *   - Immediately reconciles against any early-arrived verified `writer_termination_proof`;
   *   - If the function late-rejects, routes through the single shared `reconcileRejectedWriter` path;
   *   - If the function late-completes (`Completed` / string), records `{ writerStopped: true, jobOutcome: "no_job" }`;
   *   - If the function late-returns `Accepted(jobId)`, binds `jobId` & reconciles against early proofs.
   */
  retainLockForLateWriter(input: {
    readonly callKey: string;
    readonly err: BoundedToolAbortError;
    readonly releaseLockOnce: () => void;
    readonly shouldTryCancelAccepted: () => boolean;
  }): void {
    const { callKey, err, releaseLockOnce, shouldTryCancelAccepted } = input;
    const alreadyVerified = this.tracker.registerLiveWriterLock(
      this.runId,
      callKey,
      releaseLockOnce,
    );
    if (alreadyVerified) {
      releaseLockOnce();
    }
    void err.onExecOutcome.then((res) => {
      if (res.kind === "rejected") {
        this.reconcileRejectedWriter({
          callKey,
          err: res.error,
          isNonReadWriter: true,
          isMetaBatchWrapper: false,
          toolExecuteInvoked: true,
          lockLeaseHeld: true,
          releaseLockOnce,
          holderAlreadyRegistered: true,
        });
        return;
      }
      if (
        typeof res.outcome === "string" ||
        res.outcome.kind === "completed" ||
        res.outcome.kind === "nested_batch"
      ) {
        this.recordLocalStoppedNoJob(callKey);
        releaseLockOnce();
        return;
      }
      void this.retainOrReleaseAcceptedJobLock({
        callKey,
        outcome: res.outcome,
        releaseLockOnce,
        hasLockLease: true,
        tryCancel: shouldTryCancelAccepted(),
      }).then(
        (verifiedSafe) => {
          if (verifiedSafe) {
            releaseLockOnce();
          }
        },
        () => undefined,
      );
    });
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
            ...(holder.boundJobId ? { jobId: holder.boundJobId } : {}),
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
    if (!callKey) return;
    const state = this.getOrCreateState(runId);
    if (dispatchPermit) {
      const proof = this.getOrCreateCallKeyProof(state, callKey);
      proof.execution ??= { dispatchPermit, recoveryAttemptCount: 0, writerLiveness: "alive" };
      for (const early of proof.pendingQualified ?? []) applyWriterStop(proof.execution, early);
    }
    const prev = state.localJobOutcomeByCallKey.get(callKey);
    if (!prev || prev === "unstarted") {
      state.localJobOutcomeByCallKey.set(callKey, "in_flight");
    }
  }

  recordWriterLocalOutcome(runId: string, callKey: string, facts: WriterLocalOutcomeFacts): void {
    if (!callKey) return;
    const state = this.getOrCreateState(runId);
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

  bindWriterJobId(runId: string, callKey: string, jobId: string): void {
    const cleanCallKey = callKey.length > 0 ? callKey : undefined;
    const cleanJobId = jobId.length > 0 ? jobId : undefined;
    if (!cleanCallKey || !cleanJobId) return;

    const state = this.getOrCreateState(runId);
    let accepted = state.acceptedJobIdsByCallKey.get(cleanCallKey);
    if (!accepted) {
      accepted = new Set();
      state.acceptedJobIdsByCallKey.set(cleanCallKey, accepted);
    }
    accepted.add(cleanJobId);
    const proof = state.proofsByCallKey.get(cleanCallKey);
    if (proof?.execution) {
      proof.execution.jobId = cleanJobId;
      if (proof.attestedJobIds.has(cleanJobId)) applyWriterStop(proof.execution, { jobId: cleanJobId });
      for (const early of proof.pendingQualified ?? []) applyWriterStop(proof.execution, early);
    }

    if (state.localJobOutcomeByCallKey.get(cleanCallKey) !== "no_job") {
      state.localJobOutcomeByCallKey.set(cleanCallKey, "accepted_job");
    }

    const holder = state.activeHoldersByCallKey.get(cleanCallKey);
    const bindingChanged = holder && !holder.released && holder.boundJobId === undefined;
    if (bindingChanged) holder.boundJobId = cleanJobId;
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
    const cleanCallKey =
      identity.callKey && identity.callKey.length > 0 ? identity.callKey : undefined;
    const cleanJobId = identity.jobId && identity.jobId.length > 0 ? identity.jobId : undefined;
    if (!cleanCallKey && !cleanJobId) return;

    const state = this.getOrCreateState(runId);
    if (cleanCallKey) {
      const proof = this.getOrCreateCallKeyProof(state, cleanCallKey);
      if (proof.execution) applyWriterStop(proof.execution, identity);
      if (identity.dispatchPermit !== undefined || identity.dispatchVersion !== undefined) {
        if ((!proof.execution || (cleanJobId && !proof.execution.jobId)) &&
          !proof.pendingQualified?.some(p => p.jobId === cleanJobId && p.dispatchPermit === identity.dispatchPermit && p.dispatchVersion === identity.dispatchVersion)) {
          (proof.pendingQualified ??= []).push({ dispatchPermit: identity.dispatchPermit, dispatchVersion: identity.dispatchVersion, jobId: cleanJobId });
        }
      } else if (cleanJobId) {
        proof.attestedJobIds.add(cleanJobId);
      } else if (!proof.execution?.recoveryAttemptCount) {
        proof.byCallKeyOnly = true;
      }
    } else if (cleanJobId) {
      state.pendingBareJobProofs.add(cleanJobId);
    }

    this.reconcile(state);
  }

  hasAcceptedJob(runId: string, callKey: string): boolean {
    return Boolean(this.byRun.get(runId)?.acceptedJobIdsByCallKey.get(callKey)?.size);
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
    const cleanJobId = jobId && jobId.length > 0 ? jobId : undefined;
    if (cleanJobId) {
      this.bindWriterJobId(runId, callKey, cleanJobId);
    } else if (!state.localJobOutcomeByCallKey.has(callKey)) {
      state.localJobOutcomeByCallKey.set(callKey, "in_flight");
    }

    const derived = this.deriveCallKeyResolution(state, callKey);
    const effectiveBoundJobId =
      cleanJobId ?? (derived.status === "known_job" ? derived.jobId : undefined);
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
