import type { RunCommitChannel } from "./commit-channel.js";
import {
  emptyNormalizedUsage,
  type BudgetLease,
  type BudgetReservationReceipt,
  type BudgetSnapshot,
  type DurableInFlightTurnState,
  type EngineRunSpec,
  type FactEvent,
  type JournalRecord,
  type ModelPort,
  type NormalizedTokenUsage,
  type StructuredEngineError,
  type ToolVisibilityPlan,
} from "./contracts.js";
import {
  computeFrozenRequestUpperBoundTokens,
  requestContainsMediaParts,
  type ProjectedSendView,
} from "./projector.js";
import {
  InMemoryBudgetLease,
  JournalBackedSharedBudgetLease,
  calculateUpperBoundCostMicros,
} from "./retry-and-budget.js";
import { racePromiseWithAbortSignal } from "./stream-consumer.js";

export interface AttemptBudgetReconciler {
  attachReservePromise(rawReservePromise: Promise<BudgetReservationReceipt>): void;
  notifyReserveRejected(error: Error): void;
  revokeUndeliveredBounded(knownGrantedReceipt?: BudgetReservationReceipt): Promise<void>;
  isReleaseVerified(): boolean;
}

/**
 * Per-attempt evidence-based budget reservation reconciler:
 *   - Captures ONLY the lightweight `RunCommitChannel` and `BudgetLease` (ZERO reference to
 *     heavy `ActiveRunContext`) so post-terminal delayed revocation NEVER pins run contexts;
 *   - Pre-grant eager `releaseUndelivered(attemptId)` tombstones cooperative leases independently
 *     WITHOUT falsely marking release verified while `reserve()` is still pending and WITHOUT blocking
 *     the independent post-grant `res.revoke()` path;
 *   - Post-grant revocation retries once on transient error, appends `budget_updated` when resolved
 *     after `pending`/terminal, or records explicit `budget_revocation_failed` if both tries fail;
 *   - Foreground wait is strictly bounded by `effectiveGraceMs` (clamped to `0` on expired deadline),
 *     emitting `budget_revocation_pending` before sealing `RunTerminal` if still unverified.
 */
export function createAttemptBudgetReconciler(
  channel: RunCommitChannel,
  budgetLease: BudgetLease,
  attemptId: string,
  getEffectiveGraceMs: () => number,
): AttemptBudgetReconciler {
  type ReserveOutcome =
    | { readonly kind: "pending" }
    | { readonly kind: "granted"; readonly receipt: BudgetReservationReceipt }
    | { readonly kind: "denied" }
    | { readonly kind: "rejected"; readonly error: Error };

  let reserveOutcome: ReserveOutcome = { kind: "pending" };
  let needsRevocation = false;
  let eagerPreGrantTombstoneSent = false;
  let finalRevokeStarted = false;
  let releaseVerified = false;
  let loggedPending = false;
  let resolvedFlag = false;
  let resolveVerified!: (ok: boolean) => void;
  const verifiedPromise = new Promise<boolean>((resolve) => {
    resolveVerified = (ok) => {
      if (resolvedFlag) return;
      resolvedFlag = true;
      resolve(ok);
    };
  });

  const runFinalRevoke = async (receipt?: BudgetReservationReceipt): Promise<void> => {
    const doRevoke = async (): Promise<void> => {
      if (receipt?.revoke) {
        await receipt.revoke();
        return;
      }
      if (typeof budgetLease.releaseUndelivered !== "function") {
        throw new Error(
          "BudgetLease does not implement required idempotent releaseUndelivered(attemptId).",
        );
      }
      await budgetLease.releaseUndelivered(attemptId);
    };

    let lastErr: unknown;
    for (let tryNum = 0; tryNum < 2; tryNum++) {
      try {
        await doRevoke();
        releaseVerified = true;
        if (loggedPending || channel.closed) {
          await channel.appendFactLocked((seq) => ({
            channel: "fact",
            runId: channel.runId,
            seq,
            version: 0,
            type: "budget_updated",
            snapshot: budgetLease.snapshot(),
          }));
        }
        resolveVerified(true);
        return;
      } catch (err) {
        lastErr = err;
      }
    }

    const errMsg = lastErr instanceof Error ? lastErr.message : String(lastErr);
    await channel.appendFactLocked((seq) => ({
      channel: "fact",
      runId: channel.runId,
      seq,
      version: 0,
      type: "budget_revocation_failed",
      attemptId,
      error: errMsg,
      snapshot: budgetLease.snapshot(),
    }));
    resolveVerified(false);
  };

  const stepReconcile = (): void => {
    if (reserveOutcome.kind === "denied") {
      if (!releaseVerified) {
        releaseVerified = true;
        if (loggedPending) {
          void channel
            .appendFactLocked((seq) => ({
              channel: "fact",
              runId: channel.runId,
              seq,
              version: 0,
              type: "budget_updated",
              snapshot: budgetLease.snapshot(),
            }))
            .finally(() => resolveVerified(true));
        } else {
          resolveVerified(true);
        }
      }
      return;
    }

    if (!needsRevocation) return;

    if (reserveOutcome.kind === "pending") {
      if (
        !eagerPreGrantTombstoneSent &&
        typeof budgetLease.releaseUndelivered === "function"
      ) {
        eagerPreGrantTombstoneSent = true;
        void Promise.resolve()
          .then(() => budgetLease.releaseUndelivered!(attemptId))
          .catch(() => undefined);
      }
      return;
    }

    if (
      (reserveOutcome.kind === "granted" || reserveOutcome.kind === "rejected") &&
      !finalRevokeStarted
    ) {
      finalRevokeStarted = true;
      const receipt = reserveOutcome.kind === "granted" ? reserveOutcome.receipt : undefined;
      void runFinalRevoke(receipt);
    }
  };

  const attachReservePromise = (rawReservePromise: Promise<BudgetReservationReceipt>): void => {
    void rawReservePromise.then(
      (res) => {
        if (reserveOutcome.kind === "pending") {
          reserveOutcome = res.granted
            ? { kind: "granted", receipt: res }
            : { kind: "denied" };
        }
        stepReconcile();
      },
      (err) => {
        if (reserveOutcome.kind === "pending") {
          reserveOutcome = {
            kind: "rejected",
            error: err instanceof Error ? err : new Error(String(err)),
          };
        }
        stepReconcile();
      },
    );
  };

  const notifyReserveRejected = (error: Error): void => {
    if (reserveOutcome.kind === "pending") {
      reserveOutcome = { kind: "rejected", error };
    }
  };

  const revokeUndeliveredBounded = async (
    knownGrantedReceipt?: BudgetReservationReceipt,
  ): Promise<void> => {
    needsRevocation = true;
    if (knownGrantedReceipt !== undefined && reserveOutcome.kind === "pending") {
      reserveOutcome = knownGrantedReceipt.granted
        ? { kind: "granted", receipt: knownGrantedReceipt }
        : { kind: "denied" };
    }
    stepReconcile();

    if (releaseVerified) return;

    const graceMs = Math.max(0, getEffectiveGraceMs());
    let outcome: boolean | null;
    if (graceMs <= 0) {
      outcome = await Promise.race([verifiedPromise, Promise.resolve().then(() => null)]);
    } else {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        outcome = await Promise.race([
          verifiedPromise,
          new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), graceMs);
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }

    if (outcome === null && !releaseVerified) {
      loggedPending = true;
      await channel.appendFactLocked((seq) => ({
        channel: "fact",
        runId: channel.runId,
        seq,
        version: 0,
        type: "budget_revocation_pending",
        attemptId,
        snapshot: budgetLease.snapshot(),
      }));
    }
  };

  return {
    attachReservePromise,
    notifyReserveRejected,
    revokeUndeliveredBounded,
    isReleaseVerified: () => releaseVerified,
  };
}

export type PrepareAttemptBudgetResult =
  | { readonly kind: "aborted" }
  | {
      readonly kind: "terminal";
      readonly nominalStatus: "limit_exceeded" | "failed";
      readonly error: StructuredEngineError;
    }
  | {
      readonly kind: "reserved";
      readonly reservation: BudgetReservationReceipt;
      readonly reconciler: AttemptBudgetReconciler;
      /** Authoritative budget lease bound AFTER async metering & right before reservation. */
      readonly boundBudgetLease: BudgetLease;
      /** Single unified pre-stream abort/revocation exit path (eliminating 4x duplicated cleanup blocks). */
      readonly revokeBeforeStream: () => Promise<void>;
    };

/**
 * Verifies verifiable token upper bound, fail-closed revocable hard-budget lease, and reserves
 * per-attempt budget with ONE unified pre-stream revocation exit path.
 */
export async function prepareAndReserveAttemptBudget(input: {
  readonly runId: string;
  readonly attemptId: string;
  readonly spec: EngineRunSpec;
  readonly projected: ProjectedSendView;
  readonly visibilityPlan: ToolVisibilityPlan;
  readonly toolChoice?: "auto" | "none";
  readonly effectiveMaxOutputTokens: number;
  readonly modelPort: ModelPort;
  readonly budgetLease: BudgetLease;
  /** Optional post-metering & post-intent resolver returning the live authoritative BudgetLease right before reserving. */
  readonly resolveBudgetLease?: (attemptId: string) => Promise<BudgetLease> | BudgetLease;
  readonly commitChannel: RunCommitChannel;
  readonly runAbortSignal: AbortSignal;
  readonly isRunAborted: () => boolean;
  readonly getEffectiveBudgetRevocationGraceMs: () => number;
  readonly onBeforeExitCleanup: () => void;
  readonly persistBudgetIntents?: boolean;
}): Promise<PrepareAttemptBudgetResult> {
  const {
    runId,
    attemptId,
    spec,
    projected,
    visibilityPlan,
    toolChoice,
    effectiveMaxOutputTokens,
    modelPort,
    budgetLease: initialBudgetLease,
    resolveBudgetLease,
    commitChannel,
    runAbortSignal,
    isRunAborted,
    getEffectiveBudgetRevocationGraceMs,
    onBeforeExitCleanup,
    persistBudgetIntents = false,
  } = input;

  const isHardBudget = initialBudgetLease.snapshot().hardBudget;
  let upperBoundInputTokens: number;

  if (modelPort.countInputTokensUpperBound) {
    let exactUpper: number | undefined;
    try {
      const raced = await racePromiseWithAbortSignal(
        Promise.resolve().then(() =>
          modelPort.countInputTokensUpperBound!({
            runId,
            attemptId,
            target: spec.target,
            systemPrompt: spec.systemPrompt,
            messages: projected.fullProjectedMessages,
            tools: visibilityPlan.visibleTools,
            ...(toolChoice ? { toolChoice } : {}),
            maxOutputTokens: effectiveMaxOutputTokens,
            ...(spec.temperature !== undefined ? { temperature: spec.temperature } : {}),
            ...(spec.stopSequences ? { stopSequences: spec.stopSequences } : {}),
            ...(projected.continuationToken
              ? { continuationToken: projected.continuationToken }
              : {}),
            ...(visibilityPlan.inlineToolDeltas
              ? { inlineToolDeltas: visibilityPlan.inlineToolDeltas }
              : {}),
          }),
        ),
        runAbortSignal,
      );
      if (raced.aborted || isRunAborted()) {
        onBeforeExitCleanup();
        return { kind: "aborted" };
      }
      exactUpper = raced.value;
    } catch {
      if (isRunAborted()) {
        onBeforeExitCleanup();
        return { kind: "aborted" };
      }
      exactUpper = undefined;
    }
    if (exactUpper === undefined || !Number.isFinite(exactUpper) || exactUpper < 0) {
      if (isHardBudget) {
        onBeforeExitCleanup();
        return {
          kind: "terminal",
          nominalStatus: "limit_exceeded",
          error: {
            code: "token_upper_bound_unverifiable",
            message:
              "Hard budget rejected model request before dispatch because input token upper bound cannot be verified.",
          },
        };
      }
      upperBoundInputTokens = computeFrozenRequestUpperBoundTokens({
        systemPrompt: spec.systemPrompt,
        fullProjectedMessages: projected.fullProjectedMessages,
        tools: visibilityPlan.visibleTools,
        inlineToolDeltas: visibilityPlan.inlineToolDeltas,
        toolChoice,
      });
    } else {
      upperBoundInputTokens = exactUpper;
    }
  } else if (isHardBudget && requestContainsMediaParts(projected.fullProjectedMessages)) {
    onBeforeExitCleanup();
    return {
      kind: "terminal",
      nominalStatus: "limit_exceeded",
      error: {
        code: "token_upper_bound_unverifiable",
        message:
          "Hard budget rejected model request containing media inputs before dispatch because ModelPort cannot provide a verifiable media token upper bound.",
      },
    };
  } else {
    upperBoundInputTokens = computeFrozenRequestUpperBoundTokens({
      systemPrompt: spec.systemPrompt,
      fullProjectedMessages: projected.fullProjectedMessages,
      tools: visibilityPlan.visibleTools,
      inlineToolDeltas: visibilityPlan.inlineToolDeltas,
      toolChoice,
    });
  }

  if (isRunAborted()) {
    onBeforeExitCleanup();
    return { kind: "aborted" };
  }

  // Bind the LIVE authoritative BudgetLease AFTER async metering (`countInputTokensUpperBound`)
  // so any self/parent/ancestor detach that committed while metering was in flight immediately
  // governs THIS reservation and its subsequent settlement! If lineage verification fails due to
  // journal I/O error, fail closed BEFORE reserving or invoking ModelPort!
  let budgetLease: BudgetLease;
  try {
    budgetLease = resolveBudgetLease
      ? await resolveBudgetLease(attemptId)
      : initialBudgetLease;
  } catch (resolveErr) {
    onBeforeExitCleanup();
    return {
      kind: "terminal",
      nominalStatus: "failed",
      error: {
        code: "model_error",
        message:
          resolveErr instanceof Error
            ? `Failed to verify authoritative budget lineage before reservation: ${resolveErr.message}`
            : `Failed to verify authoritative budget lineage before reservation: ${String(resolveErr)}`,
      },
    };
  }

  if (isRunAborted()) {
    onBeforeExitCleanup();
    return { kind: "aborted" };
  }

  // Persist durable `budget_intent` (`status: "pending"`) BEFORE calling external `budgetLease.reserve`
  // so crash or fault right after reserve never leaves an unrecorded external reservation, AND THEN
  // re-evaluate `resolveBudgetLease(attemptId)` against the exact post-append journal cutpoint so any
  // detach that committed right before `budget_intent(pending)` landed immediately binds the post-detach slice!
  const upperBoundReservedTokens =
    Math.max(0, Math.ceil(upperBoundInputTokens)) +
    Math.max(0, Math.ceil(effectiveMaxOutputTokens));
  const upperBoundReservedCostMicros =
    spec.pricing !== undefined
      ? calculateUpperBoundCostMicros(upperBoundInputTokens, effectiveMaxOutputTokens, spec.pricing)
      : undefined;
  let persistedPendingIntent = false;
  if (persistBudgetIntents && !(budgetLease instanceof JournalBackedSharedBudgetLease)) {
    await commitChannel.commitEntries([
      {
        kind: "budget_intent",
        attemptId,
        estimatedInputTokens: upperBoundInputTokens,
        effectiveMaxOutputTokens,
        reservedTokens: upperBoundReservedTokens,
        ...(upperBoundReservedCostMicros !== undefined
          ? { reservedCostMicros: upperBoundReservedCostMicros }
          : {}),
        writerEpoch: commitChannel.writerEpoch,
        status: "pending",
      },
    ]);
    persistedPendingIntent = true;
    if (resolveBudgetLease) {
      try {
        budgetLease = await resolveBudgetLease(attemptId);
      } catch (resolveErr) {
        onBeforeExitCleanup();
        try {
          await commitChannel.commitKnownOutcome([
            {
              kind: "budget_intent",
              attemptId,
              estimatedInputTokens: upperBoundInputTokens,
              effectiveMaxOutputTokens,
              reservedTokens: 0,
              writerEpoch: commitChannel.writerEpoch,
              status: "released",
            },
          ]);
        } catch {
          // Best-effort release marker before any lease reservation was requested.
        }
        return {
          kind: "terminal",
          nominalStatus: "failed",
          error: {
            code: "model_error",
            message:
              resolveErr instanceof Error
                ? `Failed to verify authoritative budget lineage after intent commit: ${resolveErr.message}`
                : `Failed to verify authoritative budget lineage after intent commit: ${String(resolveErr)}`,
          },
        };
      }
    }
    if (isRunAborted()) {
      onBeforeExitCleanup();
      try {
        await commitChannel.commitKnownOutcome([
          {
            kind: "budget_intent",
            attemptId,
            estimatedInputTokens: upperBoundInputTokens,
            effectiveMaxOutputTokens,
            reservedTokens: 0,
            writerEpoch: commitChannel.writerEpoch,
            status: "released",
          },
        ]);
      } catch {
        // Best-effort release marker before any lease reservation was requested.
      }
      return { kind: "aborted" };
    }
  }

  const activeIsHardBudget = budgetLease.snapshot().hardBudget;

  // Fail closed BEFORE reserving if a hard-budget lease omits required idempotent releaseUndelivered!
  if (activeIsHardBudget && typeof budgetLease.releaseUndelivered !== "function") {
    onBeforeExitCleanup();
    if (persistedPendingIntent) {
      try {
        await commitChannel.commitKnownOutcome([
          {
            kind: "budget_intent",
            attemptId,
            estimatedInputTokens: upperBoundInputTokens,
            effectiveMaxOutputTokens,
            reservedTokens: 0,
            writerEpoch: commitChannel.writerEpoch,
            status: "released",
          },
        ]);
      } catch {
        // Best-effort release marker before any lease reservation was requested.
      }
    }
    return {
      kind: "terminal",
      nominalStatus: "failed",
      error: {
        code: "budget_lease_non_revocable",
        message:
          "Hard budget rejected before reservation because BudgetLease does not implement required idempotent releaseUndelivered(attemptId).",
      },
    };
  }

  const reconciler = createAttemptBudgetReconciler(
    commitChannel,
    budgetLease,
    attemptId,
    getEffectiveBudgetRevocationGraceMs,
  );

  // Single unified pre-stream revocation exit path across ALL 4 pre-stream cancellation/error branches.
  const finalizeRevokedBeforeStream = async (
    knownGrantedReceipt?: BudgetReservationReceipt,
  ): Promise<void> => {
    onBeforeExitCleanup();
    await reconciler.revokeUndeliveredBounded(knownGrantedReceipt);
    if (reconciler.isReleaseVerified()) {
      const entries: JournalRecord["entry"][] = [
        {
          kind: "fact",
          event: {
            channel: "fact",
            runId,
            seq: commitChannel.nextSeq(),
            version: 0,
            type: "budget_updated",
            snapshot: budgetLease.snapshot(),
          },
        },
      ];
      if (persistBudgetIntents) {
        entries.push({
          kind: "budget_intent",
          attemptId,
          estimatedInputTokens: upperBoundInputTokens,
          effectiveMaxOutputTokens,
          reservedTokens: knownGrantedReceipt?.reservedTokens ?? 0,
          ...(knownGrantedReceipt?.reservedCostMicros !== undefined
            ? { reservedCostMicros: knownGrantedReceipt.reservedCostMicros }
            : {}),
          writerEpoch: commitChannel.writerEpoch,
          status: "released",
        });
      }
      await commitChannel.commitKnownOutcome(entries);
    }
  };

  let rawReservePromise: Promise<BudgetReservationReceipt>;
  try {
    rawReservePromise = Promise.resolve(
      budgetLease.reserve({
        runId,
        attemptId,
        estimatedInputTokens: upperBoundInputTokens,
        effectiveMaxOutputTokens,
        pricing: spec.pricing,
        pricingKnown: spec.pricingKnown ?? spec.pricing !== undefined,
        abortSignal: runAbortSignal,
      }),
    );
  } catch (err) {
    rawReservePromise = Promise.reject(err);
  }
  reconciler.attachReservePromise(rawReservePromise);

  let racedReservation:
    | { readonly aborted: true }
    | { readonly aborted: false; readonly value: BudgetReservationReceipt };
  try {
    racedReservation = await racePromiseWithAbortSignal(rawReservePromise, runAbortSignal);
  } catch (reserveErr) {
    const errorObj = reserveErr instanceof Error ? reserveErr : new Error(String(reserveErr));
    reconciler.notifyReserveRejected(errorObj);
    await finalizeRevokedBeforeStream();
    if (isRunAborted()) {
      return { kind: "aborted" };
    }
    return {
      kind: "terminal",
      nominalStatus: "failed",
      error: {
        code: "model_error",
        message: errorObj.message,
      },
    };
  }

  if (racedReservation.aborted || isRunAborted()) {
    const knownReceipt = !racedReservation.aborted ? racedReservation.value : undefined;
    await finalizeRevokedBeforeStream(knownReceipt);
    return { kind: "aborted" };
  }

  const reservation = racedReservation.value;
  if (!reservation.granted) {
    onBeforeExitCleanup();
    if (persistBudgetIntents) {
      try {
        await commitChannel.commitKnownOutcome([
          {
            kind: "budget_intent",
            attemptId,
            estimatedInputTokens: upperBoundInputTokens,
            effectiveMaxOutputTokens,
            reservedTokens: 0,
            writerEpoch: commitChannel.writerEpoch,
            status: "released",
          },
        ]);
      } catch {
        // Best-effort release marker; reservation was not granted on lease.
      }
    }
    return {
      kind: "terminal",
      nominalStatus: "limit_exceeded",
      error: {
        code: reservation.reason ?? "budget_exceeded",
        message:
          reservation.reason === "cost_upper_bound_unverifiable"
            ? "Hard budget rejected model request before dispatch because remote cost upper bound cannot be verified."
            : "Hard token or cost budget exceeded before model dispatch.",
      },
    };
  }

  // Re-verify dispatch eligibility immediately before entering ModelPort.stream (proven undelivered if aborted!).
  if (isRunAborted()) {
    await finalizeRevokedBeforeStream(reservation);
    return { kind: "aborted" };
  }

  // Durably record `budget_intent` (`reserved`) BEFORE ModelPort.stream; if journal append rejects,
  // immediately revoke the external reservation so 0 tokens leak on the external lease!
  if (persistBudgetIntents) {
    try {
      await commitChannel.commitEntries([
        {
          kind: "budget_intent",
          attemptId,
          estimatedInputTokens: upperBoundInputTokens,
          effectiveMaxOutputTokens,
          reservedTokens: reservation.reservedTokens,
          ...(reservation.reservedCostMicros !== undefined
            ? { reservedCostMicros: reservation.reservedCostMicros }
            : {}),
          writerEpoch: commitChannel.writerEpoch,
          status: "reserved",
        },
      ]);
    } catch (commitErr) {
      await finalizeRevokedBeforeStream(reservation).catch(() => undefined);
      throw commitErr;
    }
  }

  return {
    kind: "reserved",
    reservation,
    reconciler,
    boundBudgetLease: budgetLease,
    revokeBeforeStream: () => finalizeRevokedBeforeStream(reservation),
  };
}

export function isHardBudgetExceeded(snap: BudgetSnapshot): boolean {
  if (snap.ancestorHardBudgetExceeded === true) {
    return true;
  }
  return (
    snap.hardBudget &&
    ((snap.maxTotalTokens !== undefined &&
      snap.consumedTokens + snap.reservedPendingTokens + (snap.transferredOutTokens ?? 0) >
        snap.maxTotalTokens) ||
      (snap.maxCostMicros !== undefined &&
        snap.consumedCostMicros +
          snap.reservedPendingCostMicros +
          (snap.transferredOutCostMicros ?? 0) >
          snap.maxCostMicros))
  );
}

/**
 * 4-state transport delivery budget settlement + `budget_updated` fact commit:
 *   - `not_started` or `proven_undelivered` (without remote frame) -> revoke reservation;
 *   - `remote_delivered` with authoritative `turn_end` usage -> authoritative settle;
 *   - `contacted_unknown` OR missing/non-authoritative terminal usage -> conservative settle + `authoritative: false`.
 */
export async function settleAttemptBudgetAfterStream(input: {
  readonly runId: string;
  readonly attemptId: string;
  readonly pricing?: EngineRunSpec["pricing"];
  readonly budgetLease: BudgetLease;
  readonly reconciler: AttemptBudgetReconciler;
  readonly reservation: BudgetReservationReceipt;
  readonly streamStarted: boolean;
  readonly remoteDelivered: boolean;
  readonly provenUndelivered: boolean;
  readonly receivedTurnEnd: boolean;
  readonly attemptUsage?: NormalizedTokenUsage;
  readonly commitChannel: RunCommitChannel;
  readonly persistBudgetIntents?: boolean;
  readonly buildInFlightTurnState?: (ctx: {
    readonly usageDelta?: NormalizedTokenUsage;
    readonly hardBudgetExceededAfterSettle: boolean;
    readonly isPreSettleAnchor: boolean;
  }) => DurableInFlightTurnState | undefined;
}): Promise<{
  readonly usageDelta?: NormalizedTokenUsage;
  readonly postBudgetSnap: BudgetSnapshot;
  readonly hardBudgetExceededAfterSettle: boolean;
}> {
  const {
    runId,
    attemptId,
    pricing,
    budgetLease,
    reconciler,
    reservation,
    streamStarted,
    remoteDelivered,
    provenUndelivered,
    receivedTurnEnd,
    attemptUsage,
    commitChannel,
    persistBudgetIntents = false,
    buildInFlightTurnState,
  } = input;

  let usageDelta: NormalizedTokenUsage | undefined;
  let budgetIntentStatus: "released" | "settled" | "reserved" = "reserved";
  let budgetIntentConservativeSettled = false;
  let settledActualTokens: number | undefined;
  let settledActualCostMicros: number | undefined;
  const attemptProvenUndelivered = !streamStarted || (provenUndelivered && !remoteDelivered);
  const requiresPreSettleJournalAnchor =
    persistBudgetIntents &&
    receivedTurnEnd &&
    !attemptProvenUndelivered &&
    buildInFlightTurnState !== undefined &&
    !(budgetLease instanceof InMemoryBudgetLease);
  if (requiresPreSettleJournalAnchor) {
    const preSettleUsage =
      attemptUsage && attemptUsage.authoritative
        ? attemptUsage
        : attemptUsage
          ? { ...attemptUsage, authoritative: false }
          : { ...emptyNormalizedUsage(), authoritative: false };
    const preSettleTurn = buildInFlightTurnState({
      usageDelta: preSettleUsage,
      hardBudgetExceededAfterSettle: false,
      isPreSettleAnchor: true,
    });
    if (preSettleTurn) {
      await commitChannel.commitEntries([{ kind: "in_flight_turn", state: preSettleTurn }]);
    }
  }
  if (attemptProvenUndelivered) {
    await reconciler.revokeUndeliveredBounded(reservation);
    if (reconciler.isReleaseVerified()) {
      budgetIntentStatus = "released";
    }
  } else if (receivedTurnEnd && attemptUsage && attemptUsage.authoritative) {
    await budgetLease.settle({
      runId,
      attemptId,
      usage: attemptUsage,
      pricing,
      terminalUsageMissing: false,
    });
    usageDelta = attemptUsage;
    budgetIntentStatus = "settled";
    settledActualTokens = attemptUsage.totalInputTokens + attemptUsage.outputTokens;
    settledActualCostMicros = attemptUsage.costMicros;
  } else {
    await budgetLease.settle({
      runId,
      attemptId,
      usage: attemptUsage,
      pricing,
      terminalUsageMissing: true,
    });
    usageDelta = attemptUsage
      ? { ...attemptUsage, authoritative: false }
      : { ...emptyNormalizedUsage(), authoritative: false };
    budgetIntentStatus = "reserved";
    budgetIntentConservativeSettled = true;
  }

  const postBudgetSnap = budgetLease.snapshot();
  const hardBudgetExceededAfterSettle = isHardBudgetExceeded(postBudgetSnap);
  const budgetFact: FactEvent = {
    channel: "fact",
    runId,
    seq: commitChannel.nextSeq(),
    version: 0,
    type: "budget_updated",
    snapshot: postBudgetSnap,
  };
  const outcomeEntries: JournalRecord["entry"][] = [];
  if (persistBudgetIntents && receivedTurnEnd && !attemptProvenUndelivered && buildInFlightTurnState) {
    const postSettleTurn = buildInFlightTurnState({
      usageDelta,
      hardBudgetExceededAfterSettle,
      isPreSettleAnchor: false,
    });
    if (postSettleTurn) {
      outcomeEntries.push({ kind: "in_flight_turn", state: postSettleTurn });
    }
  }
  outcomeEntries.push({ kind: "fact", event: budgetFact });
  if (persistBudgetIntents) {
    outcomeEntries.push({
      kind: "budget_intent",
      attemptId,
      estimatedInputTokens: Math.max(0, reservation.reservedTokens),
      effectiveMaxOutputTokens: 0,
      reservedTokens: reservation.reservedTokens,
      ...(reservation.reservedCostMicros !== undefined
        ? { reservedCostMicros: reservation.reservedCostMicros }
        : {}),
      ...(settledActualTokens !== undefined ? { actualTokens: settledActualTokens } : {}),
      ...(settledActualCostMicros !== undefined
        ? { actualCostMicros: settledActualCostMicros }
        : {}),
      writerEpoch: commitChannel.writerEpoch,
      ...(budgetIntentConservativeSettled ? { conservativeSettled: true } : {}),
      status: budgetIntentStatus,
    });
  }
  await commitChannel.commitKnownOutcome(outcomeEntries);

  return {
    ...(usageDelta ? { usageDelta } : {}),
    postBudgetSnap,
    hardBudgetExceededAfterSettle,
  };
}
