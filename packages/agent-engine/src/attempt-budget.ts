import { permitsTurnCalls } from "./attempt-actions.js";
import { verifiedPricing } from "./run-spec.js";
import { closedResponse, completedStep, paymentAction } from "./attempt-state.js";
import type { RunCommitChannel } from "./commit-channel.js";
import type { MemoryJournal } from "./memory-journal.js";
import {
  emptyNormalizedUsage,
  type BudgetLease,
  type BudgetReservationReceipt,
  type BudgetSettlementInput,
  type BudgetSnapshot,
  type DurableInFlightTurnState,
  type EngineRunSpec,
  type JournalRecord,
  type ModelPort,
  type PreparedModelInput,
  type PersistedBudgetIntentRecord,
  type NormalizedTokenUsage,
  type StructuredEngineError,
  type ToolVisibilityPlan,
  type UsageLimitCode,
} from "./contracts.js";
import {
  computeFrozenRequestUpperBoundTokens,
  measuredInputTokens,
  measuredOutputLimit,
  requestContainsMediaParts,
  type ProjectedSendView,
} from "./projector.js";
import {
  DEFAULT_RECONCILE_WINDOW_MS,
  ExternalBudgetLease,
  InMemoryBudgetLease,
  isHardBudgetExceeded,
  JournalBackedSharedBudgetLease,
  reservationAmounts,
  billableUsage,
  paymentSnapshot,
  retainedAmounts,
  unwrapInMemoryBudgetLease,
} from "./retry-and-budget.js";
import { racePromiseWithAbortSignal } from "./stream-consumer.js";

export interface AttemptBudgetReconciler {
  bindPayer(lease: BudgetLease): void;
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
  releasedIntent?: Extract<JournalRecord["entry"], { kind: "budget_intent" }>,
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

  const recordRelease = () => channel.appendFactLocked(seq => ({
    channel: "fact", runId: channel.runId, seq, version: 0,
    type: "budget_updated", snapshot: budgetLease.snapshot(),
  }), releasedIntent);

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
        if (loggedPending || channel.closed) await recordRelease();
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
          void recordRelease().finally(() => resolveVerified(true));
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
          reserveOutcome = res.granted || res.revoke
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
      reserveOutcome = knownGrantedReceipt.granted || knownGrantedReceipt.revoke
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
    bindPayer(lease) { budgetLease = lease; },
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
      readonly effectiveMaxOutputTokens: number;
      readonly preparedInput?: PreparedModelInput;
      readonly reservation: BudgetReservationReceipt;
      readonly reservationEpoch: number;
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
  readonly contact: NonNullable<PersistedBudgetIntentRecord["contact"]>;
  readonly runId: string;
  readonly attemptId: string;
  readonly spec: EngineRunSpec;
  readonly projected: ProjectedSendView;
  readonly visibilityPlan: ToolVisibilityPlan;
  readonly toolChoice?: "auto" | "none";
  readonly effectiveMaxOutputTokens: number;
  readonly modelPort: ModelPort;
  readonly budgetLease: BudgetLease;
  readonly localAttempts?: Pick<MemoryJournal, "trackLocalAttempt">;
  /** Optional post-metering & post-intent resolver returning the live authoritative BudgetLease right before reserving. */
  readonly resolveBudgetLease?: (attemptId: string) => Promise<BudgetLease> | BudgetLease;
  readonly commitChannel: RunCommitChannel;
  readonly runAbortSignal: AbortSignal;
  readonly isRunAborted: () => boolean;
  readonly getEffectiveBudgetRevocationGraceMs: () => number;
  readonly persistBudgetIntents?: boolean;
}): Promise<PrepareAttemptBudgetResult> {
  const {
    runId,
    attemptId,
    spec,
    projected,
    visibilityPlan,
    toolChoice,
    modelPort,
    budgetLease: initialBudgetLease,
    resolveBudgetLease,
    commitChannel,
    runAbortSignal,
    isRunAborted,
    getEffectiveBudgetRevocationGraceMs,
    persistBudgetIntents = false,
  } = input;

  const isHardBudget = initialBudgetLease.snapshot().hardBudget;
  let upperBoundInputTokens: number;
  let effectiveMaxOutputTokens = input.effectiveMaxOutputTokens;
  let preparedInput: PreparedModelInput | undefined;
  let tokenUpperBoundKnown = true;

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
        return { kind: "aborted" };
      }
      exactUpper = measuredInputTokens(raced.value);
      if (typeof raced.value === "object") preparedInput = raced.value;
    } catch {
      if (isRunAborted()) {
        return { kind: "aborted" };
      }
      exactUpper = undefined;
    }
    const cap = measuredOutputLimit(effectiveMaxOutputTokens, preparedInput);
    if (cap === undefined) return { kind: "terminal", nominalStatus: "failed", error: {
      code: "model_error", message: "Invalid output ceiling on measured model input.",
    } };
    effectiveMaxOutputTokens = cap;
    if (exactUpper === undefined) {
      tokenUpperBoundKnown = false;
      if (isHardBudget) {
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
  } else {
    tokenUpperBoundKnown = !requestContainsMediaParts(projected.fullProjectedMessages);
    if (isHardBudget && !tokenUpperBoundKnown) {
      return {
        kind: "terminal",
        nominalStatus: "limit_exceeded",
        error: {
          code: "token_upper_bound_unverifiable",
          message: "Hard budget requires a verifiable media token upper bound before dispatch.",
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
  }

  if (isRunAborted()) {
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
    return { kind: "aborted" };
  }

  // Persist durable `budget_intent` (`status: "pending"`) BEFORE calling external `budgetLease.reserve`
  // so crash or fault right after reserve never leaves an unrecorded external reservation, AND THEN
  // re-evaluate `resolveBudgetLease(attemptId)` against the exact post-append journal cutpoint so any
  // detach that committed right before `budget_intent(pending)` landed immediately binds the post-detach slice!
  const verifiedRates = verifiedPricing(spec);
  const request = {
    runId, attemptId, estimatedInputTokens: upperBoundInputTokens, effectiveMaxOutputTokens,
    pricing: verifiedRates, pricingKnown: verifiedRates !== undefined, abortSignal: runAbortSignal,
    ...(!tokenUpperBoundKnown && { tokenUpperBoundKnown }),
  };
  const releasedIntent = (writerEpoch: number) => ({
    kind: "budget_intent" as const, attemptId, estimatedInputTokens: upperBoundInputTokens,
    effectiveMaxOutputTokens, reservedTokens: 0, writerEpoch, status: "released" as const,
  });
  const markNotGranted = async (epoch: number) => {
    if (persistBudgetIntents) await commitChannel.commitKnownOutcome([releasedIntent(epoch)]).catch(() => undefined);
  };
  const bounds = reservationAmounts(request, false);
  if (!bounds) {
    return { kind: "terminal", nominalStatus: "limit_exceeded",
      error: { code: "token_upper_bound_unverifiable", message: "Invalid model token reservation." } };
  }
  let persistedPendingIntent = false;
  if (persistBudgetIntents && !(budgetLease instanceof JournalBackedSharedBudgetLease && budgetLease.canReserveAtomically)) {
    await commitChannel.commitEntries([
      {
        kind: "budget_intent",
        attemptId,
        estimatedInputTokens: upperBoundInputTokens,
        effectiveMaxOutputTokens,
        reservedTokens: bounds.reservedTokens,
        ...(bounds.costKnown && { reservedCostMicros: bounds.reservedCostMicros }),
        writerEpoch: commitChannel.writerEpoch,
        status: "pending",
        undelivered: true,
      },
    ]);
    persistedPendingIntent = true;
    if (resolveBudgetLease) {
      try {
        budgetLease = await resolveBudgetLease(attemptId);
      } catch (resolveErr) {
        await markNotGranted(commitChannel.writerEpoch);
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
      await markNotGranted(commitChannel.writerEpoch);
      return { kind: "aborted" };
    }
  }

  const payer = budgetLease instanceof ExternalBudgetLease ? budgetLease.payer : budgetLease;
  if (budgetLease.snapshot().hardBudget && typeof payer.releaseUndelivered !== "function") {
    if (persistedPendingIntent) await markNotGranted(commitChannel.writerEpoch);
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

  // A writer can advance while reserve or the stream is in flight. The commit
  // channel fences the append separately from the identity of this payment.
  const reservationEpoch = commitChannel.writerEpoch;
  const reconciler = createAttemptBudgetReconciler(
    commitChannel,
    budgetLease,
    attemptId,
    getEffectiveBudgetRevocationGraceMs,
    persistBudgetIntents ? releasedIntent(reservationEpoch) : undefined,
  );

  // Single unified pre-stream revocation exit path across ALL 4 pre-stream cancellation/error branches.
  const finalizeRevokedBeforeStream = async (
    knownGrantedReceipt?: BudgetReservationReceipt,
  ): Promise<void> => {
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
          writerEpoch: reservationEpoch,
          status: "released",
        });
      }
      await commitChannel.commitKnownOutcome(entries);
    }
  };

  let rawReservePromise: Promise<BudgetReservationReceipt>;
  try {
    if (budgetLease instanceof InMemoryBudgetLease) {
      const receipt = budgetLease.reserve(request);
      if (receipt.granted) input.localAttempts?.trackLocalAttempt(runId, attemptId, budgetLease, reservationEpoch);
      rawReservePromise = Promise.resolve(receipt);
    } else if (budgetLease instanceof JournalBackedSharedBudgetLease) {
      rawReservePromise = budgetLease.reserve(request, reservationEpoch, undefined, false,
        persistBudgetIntents && !persistedPendingIntent ? commitChannel : undefined,
        resolveBudgetLease && (async () => {
          const payer = await resolveBudgetLease(attemptId);
          if (!(payer instanceof JournalBackedSharedBudgetLease)) throw new Error("Cannot bind promoted budget.");
          reconciler.bindPayer(payer);
          budgetLease = payer;
          return payer;
        }));
    } else {
      rawReservePromise = Promise.resolve(budgetLease instanceof ExternalBudgetLease
        ? budgetLease.reserve(request, reservationEpoch) : budgetLease.reserve(request));
    }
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
    if (reservation.revoke) await finalizeRevokedBeforeStream(reservation);
    else await markNotGranted(reservationEpoch);
    return {
      kind: "terminal",
      nominalStatus: "limit_exceeded",
      error: {
        code: !tokenUpperBoundKnown && budgetLease instanceof JournalBackedSharedBudgetLease
          ? "token_upper_bound_unverifiable" : reservation.reason ?? "budget_exceeded",
        message:
          !tokenUpperBoundKnown && budgetLease instanceof JournalBackedSharedBudgetLease
            ? "Hard budget requires a verifiable token upper bound before dispatch."
          : reservation.reason === "cost_upper_bound_unverifiable"
            ? "Hard budget rejected model request before dispatch because remote cost upper bound cannot be verified."
            : "Hard token or cost budget exceeded before model dispatch.",
      },
    };
  }

  // Persist possible contact before dispatch. A refused start proves the hold
  // undelivered even if the payer cannot acknowledge its release immediately.
  const hold = {
    kind: "budget_intent" as const, attemptId, writerEpoch: reservationEpoch, status: "reserved" as const,
    estimatedInputTokens: upperBoundInputTokens, effectiveMaxOutputTokens,
    reservedTokens: reservation.reservedTokens,
    ...(reservation.reservedCostMicros !== undefined && { reservedCostMicros: reservation.reservedCostMicros }),
  };
  const revokeBeforeStream = async () => {
    // A superseded writer cannot retire a reservation now owned by a
    // recovery driver. Commit the non-entry proof before releasing funds.
    if (persistBudgetIntents) await commitChannel.commitKnownOutcome([{ ...hold, undelivered: true }]);
    await finalizeRevokedBeforeStream(reservation);
  };
  if (persistBudgetIntents) {
    try {
      await commitChannel.commitEntries([{ ...hold, undelivered: false, contact: input.contact, confirmOutcome: true }]);
    } catch (commitErr) {
      await revokeBeforeStream().catch(() => undefined);
      throw commitErr;
    }
  }

  return {
    kind: "reserved",
    effectiveMaxOutputTokens,
    preparedInput,
    reservation,
    reservationEpoch,
    reconciler,
    boundBudgetLease: budgetLease,
    revokeBeforeStream,
  };
}

// Only a verified turn_end produces authoritative usage. A failed tail,
// a retry decision or a change of driver cannot revoke a known bill.
function paymentBasis(usage?: NormalizedTokenUsage) {
  return { usage, terminalUsageMissing: !usage?.authoritative };
}

/** Both a completed stream and its replacement driver settle the original hold. */
function preparePayment(
  lease: BudgetLease, input: BudgetSettlementInput,
  reservation: Pick<BudgetReservationReceipt, "reservedTokens" | "reservedCostMicros"> | undefined,
  writerEpoch: number,
) {
  const { attemptId, usage } = input;
  const hold = reservation ?? { reservedTokens: 0 };
  const amounts = billableUsage(input);
  const meter = unwrapInMemoryBudgetLease(lease instanceof ExternalBudgetLease ? lease.meter : lease);
  const deadline = input.reconcileDeadlineMs ??
    meter?.settlementDeadline(attemptId) ?? Date.now() + DEFAULT_RECONCILE_WINDOW_MS;
  const usageDelta = amounts.complete && usage ? usage :
    { ...(usage ?? emptyNormalizedUsage()), authoritative: false };
  const payment = { ...input, terminalUsageMissing: !amounts.complete,
    ...(!amounts.complete && { reconcileDeadlineMs: deadline }) };
  const pending: Extract<JournalRecord["entry"], { kind: "budget_intent" }> = {
    kind: "budget_intent", attemptId, writerEpoch, status: "reserved", undelivered: false,
    estimatedInputTokens: hold.reservedTokens, effectiveMaxOutputTokens: 0,
    ...(amounts.complete ? {
      reservedTokens: amounts.tokens,
      ...(amounts.costMicros !== undefined && { reservedCostMicros: amounts.costMicros }),
    } : retainedAmounts(hold, amounts)), reconcileDeadlineMs: deadline,
    ...(usage && { actualTokens: amounts.tokens }),
    ...(amounts.costMicros !== undefined && { actualCostMicros: amounts.costMicros }),
    ...(lease instanceof ExternalBudgetLease && { paymentPending: true }),
    paymentBasis: { ...(usage && { usage }), terminalUsageMissing: payment.terminalUsageMissing },
  };
  const intent: Extract<JournalRecord["entry"], { kind: "budget_intent" }> = {
    kind: "budget_intent", attemptId, writerEpoch,
    estimatedInputTokens: hold.reservedTokens, effectiveMaxOutputTokens: 0,
    ...(amounts.complete ? {
      status: "settled", reservedTokens: hold.reservedTokens,
      ...(hold.reservedCostMicros !== undefined && { reservedCostMicros: hold.reservedCostMicros }),
      actualTokens: amounts.tokens, ...(amounts.costMicros !== undefined && { actualCostMicros: amounts.costMicros }),
    } : {
      status: "reserved", conservativeSettled: true, reconcileDeadlineMs: deadline, ...retainedAmounts(hold, amounts),
    }),
  };
  // A trusted charge replaces its estimate in either direction before waiting for a receipt.
  const chargeChanged = amounts.tokens !== hold.reservedTokens ||
    (amounts.costMicros ?? 0) !== (hold.reservedCostMicros ?? 0);
  const meterNow = amounts.complete
    ? chargeChanged || lease instanceof ExternalBudgetLease
    : amounts.tokens > hold.reservedTokens || (amounts.costMicros ?? 0) > (hold.reservedCostMicros ?? 0);
  return { intent, usageDelta, payment, pending, meterNow };
}

// This timer covers one outstanding port interaction. Reader references
// manage process lifetime independently from the run and stream deadlines.
export async function withContactDeadline<T>(
  work: () => Promise<T>, expire: () => void, onTimer?: (timer?: ReturnType<typeof setTimeout>) => void,
): Promise<T> {
  const timer = setTimeout(expire, DEFAULT_RECONCILE_WINDOW_MS);
  onTimer?.(timer);
  try { return await work(); }
  finally { clearTimeout(timer); onTimer?.(); }
}

/** Wait only while the run can make progress. A late acknowledgement owns the same
 * attempt, never the model output, tool permissions or terminal. */
async function settlePayment(
  lease: BudgetLease, prepared: ReturnType<typeof preparePayment>, channel: RunCommitChannel,
  signal: AbortSignal, persist: boolean, onTimer?: (timer?: ReturnType<typeof setTimeout>) => void, metered = false,
): Promise<void | { failure: unknown }> {
  const { payment, pending, intent } = prepared;
  const meter = lease instanceof ExternalBudgetLease ? lease.meter : undefined;
  const retain = () => meter?.settle({ ...payment, terminalUsageMissing: true,
    reconcileDeadlineMs: pending.reconcileDeadlineMs });
  let late: Promise<void> | undefined;
  try {
    if (!(lease instanceof ExternalBudgetLease)) return metered ? undefined : await lease.settle(payment);
    const result = metered ? lease.pay(payment) : lease.settle(payment);
    const work = Promise.resolve(result);
    // Bound each contact even without a run deadline. This must not extend
    // the original accounting deadline or block a retry after that deadline.
    const cutoff = new AbortController();
    const wait = AbortSignal.any([signal, cutoff.signal]);
    const outcome = await withContactDeadline(() => racePromiseWithAbortSignal(work, wait),
      () => cutoff.abort(new DOMException("Payment timed out", "TimeoutError")), onTimer);
    if (!outcome.aborted) return;
    late = work;
    throw wait.reason;
  } catch (error) {
    if (late) {
      void late.then(() => channel.appendFactLocked(seq => ({
        channel: "fact", type: "budget_updated", runId: payment.runId, seq, version: 0, snapshot: lease.snapshot(),
      }), persist ? intent : undefined), () => undefined);
    }
    if (persist) await channel.commitKnownOutcome([pending]);
    // The external owner may still collect the charge. Keep the same bound on every local slice.
    if (meter && !metered && !prepared.meterNow) await retain();
    if (lease instanceof ExternalBudgetLease) return { failure: error };
    throw error;
  }
}

type PaymentEntry = Extract<JournalRecord["entry"], { kind: "budget_intent" }>;
type PaymentSource = {
  readonly items: readonly import("./contracts.js").CanonicalItem[];
  readonly parkedState?: import("./contracts.js").DurableParkedRunState | null;
};

function budgetUpdate(
  channel: RunCommitChannel, snapshot: BudgetSnapshot, turn?: DurableInFlightTurnState,
  retry?: import("./contracts.js").RetryCheckpoint,
): JournalRecord["entry"] {
  return { kind: "fact", event: {
    channel: "fact", runId: channel.runId, seq: channel.nextSeq(), version: 0, type: "budget_updated", snapshot,
    ...(turn && {
      attemptId: turn.attemptId, completedStep: completedStep(turn.step, retry),
      requiresFullReplay: !!turn.requiresFullReplay, ...(turn.usage && { usageDelta: turn.usage }), ...(retry && { retry }),
    }),
  } };
}

/** Commit a single payment outcome. The immutable model result can precede the
 * payer, but the mutation release and the first confirmed settlement cannot split. */
async function recordPayment(
  lease: BudgetLease, channel: RunCommitChannel, intent: PaymentEntry,
  persist: boolean, turn?: DurableInFlightTurnState, limit?: UsageLimitCode,
) {
  if (!turn) {
    await channel.commitKnownOutcome([intent]);
    return { turn, exceeded: false, limit };
  }
  const snapshot = await paymentSnapshot(lease, channel.runId);
  const exceeded = !!turn?.hardBudgetExceededAfterSettle || isHardBudgetExceeded(snapshot);
  const closed = closedResponse(turn);
  const state = closed ? {
    ...turn, budgetSettled: true, ...(exceeded && { hardBudgetExceededAfterSettle: true }),
    mutationsUnlocked: !exceeded && !limit && permitsTurnCalls(turn) &&
      !turn.requiresFullReplay && !turn.turnText,
  } : turn;
  const entries: JournalRecord["entry"][] = [];
  if (persist && closed) entries.push({ kind: "in_flight_turn", state });
  entries.push(budgetUpdate(channel, snapshot, closed ? state : undefined));
  if (persist) entries.push(intent);
  if (entries.length) await channel.commitKnownOutcome(entries);
  return { turn: state, exceeded, limit };
}

/** Both recovery and sealed reattachment operate on the original reservation.
 * No newly derived reservation, attempt or synthetic assistant turn is needed. */
export async function settleRecordedAttempt(input: {
  readonly usageLimit?: UsageLimitCode;
  readonly lease: BudgetLease;
  readonly hold: PersistedBudgetIntentRecord;
  readonly source: PaymentSource;
  readonly channel: RunCommitChannel;
  readonly signal: AbortSignal;
  readonly grace: () => number;
  readonly pricing: BudgetSettlementInput["pricing"];
  readonly missingPayer?: boolean;
  readonly turn?: DurableInFlightTurnState;
}) {
  const { lease, hold, channel, signal, source, pricing, turn, missingPayer } = input;
  const action = paymentAction(hold, turn);
  const { attemptId } = hold;
  const writerEpoch = hold.writerEpoch ?? channel.writerEpoch;
  if (action === "none") return { turn };
  if (missingPayer && (!hold.contact || action === "withdraw" || hold.paymentPending)) return { turn, blocked: true };
  if (action === "withdraw") {
    const released = { kind: "budget_intent" as const, status: "released" as const, attemptId, writerEpoch,
      estimatedInputTokens: hold.estimatedInputTokens, effectiveMaxOutputTokens: hold.effectiveMaxOutputTokens, reservedTokens: 0 };
    if (lease instanceof ExternalBudgetLease) {
      const revoke = createAttemptBudgetReconciler(channel, lease, attemptId, input.grace, released);
      await revoke.revokeUndeliveredBounded({ granted: true, reservedTokens: hold.reservedTokens });
      if (!revoke.isReleaseVerified()) {
        if (signal.aborted) return { turn };
        throw new Error("The previous reservation could not be withdrawn.");
      }
    } else await lease.releaseUndelivered(attemptId);
    await channel.commitKnownOutcome([released]);
    return { turn };
  }

  let basis = hold.paymentBasis;
  if (!basis) {
    let usage = turn?.usage;
    if (hold.paymentPending && !usage) {
      const posted = source.parkedState?.attemptId === attemptId ? source.parkedState :
        source.items.findLast(item => item.kind === "assistant_turn" && item.attemptId === attemptId);
      if (posted && "usage" in posted) usage = posted.usage;
      if (!usage && hold.actualTokens !== undefined) throw new Error("Cannot reconstruct the original usage for a pending payment.");
    }
    basis = paymentBasis(usage);
  }
  const prepared = preparePayment(lease, {
    runId: channel.runId, attemptId, pricing, ...basis, reconcileDeadlineMs: hold.reconcileDeadlineMs ?? turn?.reconcileDeadlineMs,
  }, hold, writerEpoch);
  if (hold.contact && !hold.paymentPending) {
    await channel.commitKnownOutcome([{ ...prepared.pending, contact: hold.contact,
      ...((missingPayer || lease instanceof ExternalBudgetLease) && { paymentPending: true as const }) }]);
  }
  if (missingPayer) return { turn, blocked: true };
  const refusal = await settlePayment(lease, prepared, channel, signal, true);
  if (refusal) return { turn, refusal };
  const posted = await recordPayment(lease, channel, {
    ...prepared.intent, ...(hold.contact && !turn && { contact: hold.contact }),
  }, true, turn && { ...turn, usage: prepared.usageDelta }, input.usageLimit);
  return { turn: posted.turn };
}

export async function reconcileAttempts(
  lease: BudgetLease, intents: readonly PersistedBudgetIntentRecord[], source: PaymentSource & {
    readonly inFlightTurn?: DurableInFlightTurnState | null;
  },
  channel: RunCommitChannel, signal: AbortSignal, grace: () => number,
  pricing: BudgetSettlementInput["pricing"], missingPayer = false,
): Promise<void | { failure: unknown }> {
  for (const hold of intents) {
    if (hold.attemptId === source.inFlightTurn?.attemptId || paymentAction(hold) === "none") continue;
    const result = await settleRecordedAttempt({ lease, hold, source, channel, signal, grace, pricing, missingPayer });
    if (result.refusal) return signal.aborted && result.refusal.failure === signal.reason ? undefined : result.refusal;
  }
}

export async function settleAttemptBudgetAfterStream(input: {
  readonly turn: DurableInFlightTurnState;
  readonly disposition: "pay" | "withdraw";
  readonly onUsage: (usage: NormalizedTokenUsage) => UsageLimitCode | undefined;
  readonly afterEvidence: () => Promise<void>;
  readonly retry?: import("./contracts.js").RetryCheckpoint;
  readonly onTimer?: (timer?: ReturnType<typeof setTimeout>) => void;
  readonly runAbortSignal: AbortSignal;
  readonly pricing?: EngineRunSpec["pricing"];
  readonly budgetLease: BudgetLease;
  readonly reconciler: AttemptBudgetReconciler;
  readonly reservation: BudgetReservationReceipt;
  readonly reservationEpoch: number;
  readonly commitChannel: RunCommitChannel;
  readonly persistBudgetIntents: boolean;
}) {
  const { pricing, budgetLease, reconciler, reservation, commitChannel, persistBudgetIntents, retry } = input;
  const { attemptId } = input.turn;
  const runId = commitChannel.runId;
  let turn = input.turn;
  let limit: UsageLimitCode | undefined;
  let intent: PaymentEntry;
  const saveEvidence = async (hold: PaymentEntry, prepared?: ReturnType<typeof preparePayment>) => {
    const entries: JournalRecord["entry"][] = [];
    if (retry) entries.push(budgetUpdate(commitChannel, budgetLease.snapshot(), turn, retry));
    if (persistBudgetIntents) {
      if (!retry || turn.assistantBlocks.some(b => b.type === "tool_call")) {
        if (hold.reconcileDeadlineMs !== undefined) turn = { ...turn, reconcileDeadlineMs: hold.reconcileDeadlineMs };
        entries.push({ kind: "in_flight_turn", state: { ...turn, budgetSettled: false } });
      }
      if (retry || budgetLease instanceof ExternalBudgetLease) entries.push(hold);
    }
    const meter = budgetLease instanceof ExternalBudgetLease ? budgetLease.meter : budgetLease;
    if (prepared?.meterNow && meter instanceof JournalBackedSharedBudgetLease &&
        meter.canReserveAtomically && entries.length) {
      await commitChannel.commitKnownOutcome(entries, { commitWith: run => meter.settle(prepared.payment, run) });
      return;
    }
    // Without a joint transaction, a visible charge must already have a recoverable basis.
    if (entries.length) await commitChannel.commitKnownOutcome(entries);
    if (prepared?.meterNow && meter) await meter.settle(prepared.payment);
  };
  if (input.disposition === "withdraw") {
    intent = {
      kind: "budget_intent", attemptId, writerEpoch: input.reservationEpoch,
      estimatedInputTokens: reservation.reservedTokens, effectiveMaxOutputTokens: 0,
      reservedTokens: reservation.reservedTokens,
      ...(reservation.reservedCostMicros !== undefined && { reservedCostMicros: reservation.reservedCostMicros }),
      status: "reserved", undelivered: true,
    };
    if (retry) {
      await saveEvidence(intent);
      await input.afterEvidence();
    }
    await reconciler.revokeUndeliveredBounded(reservation);
    if (reconciler.isReleaseVerified()) intent = { ...intent, status: "released", reservedTokens: 0, reservedCostMicros: 0 };
  } else {
    const prepared = preparePayment(budgetLease, {
      runId, attemptId, pricing, ...paymentBasis(turn.usage),
    }, reservation, input.reservationEpoch);
    intent = prepared.intent;
    turn = { ...turn, usage: prepared.usageDelta };
    limit = input.onUsage(prepared.usageDelta);
    if (retry || prepared.meterNow || (persistBudgetIntents && !(budgetLease instanceof InMemoryBudgetLease))) {
      await saveEvidence(prepared.pending, prepared);
    }
    const [paid, cleanup] = await Promise.allSettled([
      settlePayment(budgetLease, prepared, commitChannel, input.runAbortSignal, persistBudgetIntents, input.onTimer, prepared.meterNow),
      input.afterEvidence(),
    ]);
    if (cleanup.status === "rejected") throw cleanup.reason;
    if (paid.status === "rejected") throw paid.reason;
    if (paid.value) throw paid.value.failure;
  }
  return recordPayment(budgetLease, commitChannel, intent, persistBudgetIntents, turn, limit);
}
