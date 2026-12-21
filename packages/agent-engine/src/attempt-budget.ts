import { beginAtAuthority, type PendingControl } from "./start-admission.js";
import type { ActiveRunContext } from "./durable-control-plane.js";
import { permitsTurnCalls } from "./attempt-actions.js";
import { verifiedPricing } from "./run-spec.js";
import { closedResponse, completedStep, paid, paymentAction, paymentReceipt, type PaymentEntry } from "./attempt-state.js";
import { nextControlSeq } from "./journal-state-reducer.js";
import { type RunCommitChannel, waitForReceipt } from "./commit-channel.js";
import type { MemoryJournal } from "./memory-journal.js";
import {
  StaleWriterEpochError, CapabilityMismatchError,
  type AdmitStart,
  addNormalizedUsage,
  checkedAttemptUsage,
  emptyNormalizedUsage,
  ModelFrameSequence,
  type ModelChargeObserver,
  type ModelChargeScope,
  type BudgetLease,
  type BudgetReservationReceipt,
  type BudgetSettlementInput,
  type BudgetSnapshot,
  type DurableInFlightTurnState,
  type EngineRunSpec,
  type JournalRecord,
  type ModelPort,
  type InputPart,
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
  affordableOutput,
  modelHeadroom,
  ExternalBudgetLease,
  isLocalMeter,
  isHardBudgetExceeded,
  JournalBackedSharedBudgetLease,
  reservationAmounts,
  billableUsage,
  paymentSnapshot,
  retainedAmounts,
  unwrapInMemoryBudgetLease,
} from "./retry-and-budget.js";
import { racePromiseWithAbortSignal, readWhileActive, type ConsumeModelAttemptStreamInput } from "./stream-consumer.js";

/** Per-key proof is for the account holder only. Facts report totals. */
function budgetTotals(snapshot: ReturnType<BudgetLease["snapshot"]>): BudgetSnapshot {
  if (!snapshot.pendingByAttempt && !snapshot.committed) return snapshot;
  const { pendingByAttempt: _evidence, committed: _account, ...totals } = snapshot;
  return totals;
}

/** A confirmed refusal never needs a refund. An unknown reply still owns
 * its original key. An early cancellation hint cannot stand in for a grant
 * that may arrive later with its own, independent revocation handle. */
async function withdrawAttempt(
  channel: RunCommitChannel, lease: BudgetLease, attemptId: string, graceMs: number,
  released: PaymentEntry | undefined, grant?: BudgetReservationReceipt | Promise<BudgetReservationReceipt>,
): Promise<boolean> {
  const external = lease instanceof ExternalBudgetLease ? lease : undefined;
  const release = () => (external?.payer ?? lease).releaseUndelivered(attemptId);
  const revoke = async (): Promise<void> => {
    let receipt: BudgetReservationReceipt | undefined;
    if (grant instanceof Promise) {
      void Promise.resolve().then(release).catch(() => undefined);
      receipt = await grant.catch(() => undefined);
    } else receipt = grant;
    if (receipt && !receipt.granted && !receipt.revoke) return;
    const undo = receipt?.revoke ? () => receipt.revoke!() : release;
    try { await undo(); } catch { await undo(); }
  };
  const known = released && followReceipt(channel, released);
  const failed = async (error: unknown) => {
    if (released && known && await confirmedPayment(channel, released)) return true;
    await channel.appendFactLocked(seq => ({
      channel: "fact", runId: channel.runId, seq, version: 0,
      type: "budget_revocation_failed", attemptId, snapshot: budgetTotals(lease.snapshot()),
      error: error instanceof Error ? error.message : String(error),
    }));
    return false;
  };
  const contact = revoke().then(() => true, failed);
  // Bound an outside contact separately from the subsequent local commit.
  // A slow journal cannot turn an acknowledged release into another payer call.
  const meter = external?.meter;
  const finished = meter ? contact.then(async ok => {
    if (ok) await meter.releaseUndelivered(attemptId);
    return ok;
  }).catch(failed) : contact;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = graceMs <= 0 ? Promise.resolve().then(() => null)
      : new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), graceMs); });
    const work = Promise.race([contact, timeout]);
    const outcome = known ? await racePromiseWithAbortSignal(work, known.signal).then(r => r.aborted || r.value) : await work;
    if (outcome !== null) {
      if (!outcome || !meter || known?.signal.aborted) return outcome;
      const committed = await waitForReceipt(finished);
      if (committed !== undefined) return committed;
    }
  } finally {
    known?.stop();
    if (timer !== undefined) clearTimeout(timer);
  }
  if (released && known && await confirmedPayment(channel, released)) return true;
  await channel.appendFactLocked(seq => ({
    channel: "fact", runId: channel.runId, seq, version: 0,
    type: "budget_revocation_pending", attemptId, snapshot: budgetTotals(lease.snapshot()),
  }));
  void finished.then(ok => {
    if (ok) return reportPayment(channel, released, lease.snapshot());
  }).catch(() => undefined);
  return false;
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
      readonly observer: ModelChargeObserver;
      readonly start: ConsumeModelAttemptStreamInput["start"];
      readonly admitDirection?: (parts: readonly InputPart[], signal: AbortSignal) => boolean | Promise<boolean>;
      readonly reservationEpoch: number;
      readonly withdraw: () => Promise<boolean>;
      /** Authoritative budget lease bound AFTER async metering & right before reservation. */
      readonly boundBudgetLease: BudgetLease;
      /** Single unified pre-stream abort/revocation exit path (eliminating 4x duplicated cleanup blocks). */
      readonly revokeBeforeStream: () => Promise<void>;
    };

interface AttemptRequest extends PendingControl {
  readonly admitStart?: AdmitStart;
  readonly contact: NonNullable<PersistedBudgetIntentRecord["contact"]>;
  readonly minOutputTokens?: number;
  readonly runId: string;
  readonly attemptId: string;
  readonly spec: EngineRunSpec;
  readonly effectiveMaxOutputTokens: number;
  readonly budgetLease: BudgetLease;
  readonly localAttempts?: Pick<MemoryJournal, "trackLocalAttempt">;
  /** Optional post-metering & post-intent resolver returning the live authoritative BudgetLease right before reserving. */
  readonly resolveBudgetLease?: (attemptId: string) => Promise<BudgetLease> | BudgetLease;
  readonly commitChannel: RunCommitChannel;
  readonly runAbortSignal: AbortSignal;
  readonly isRunAborted: () => boolean;
  readonly getEffectiveBudgetRevocationGraceMs: () => number;
  readonly persistBudgetIntents?: boolean;
}

export async function prepareAndReserveAttemptBudget(input: AttemptRequest & {
  readonly projected: ProjectedSendView;
  readonly visibilityPlan: ToolVisibilityPlan;
  readonly toolChoice?: "auto" | "none";
  readonly modelPort: ModelPort;
}): Promise<PrepareAttemptBudgetResult> {
  const { runId, attemptId, spec, projected, visibilityPlan, toolChoice, modelPort, runAbortSignal } = input;
  const messages = projected.fullProjectedMessages;
  const { visibleTools: tools, inlineToolDeltas } = visibilityPlan;
  let view: number | PreparedModelInput | undefined;
  if (modelPort.countInputTokensUpperBound) {
    const result = await racePromiseWithAbortSignal(Promise.resolve().then(() =>
      modelPort.countInputTokensUpperBound!({
        runId, attemptId, target: spec.target, systemPrompt: spec.systemPrompt, messages, tools,
        maxOutputTokens: input.effectiveMaxOutputTokens, ...(toolChoice && { toolChoice }),
        ...(spec.temperature !== undefined && { temperature: spec.temperature }),
        ...(spec.stopSequences && { stopSequences: spec.stopSequences }),
        ...(projected.continuationToken && { continuationToken: projected.continuationToken }),
        ...(inlineToolDeltas && { inlineToolDeltas }),
      }),
    ).catch(error => {
      // An unavailable estimate permits a conservative fallback. An invalid
      // send view must be rejected before any reservation or contact.
      if (error instanceof CapabilityMismatchError) throw error;
      return undefined;
    }), runAbortSignal);
    if (result.aborted) return { kind: "aborted" };
    view = result.value;
  }
  if (input.isRunAborted()) return { kind: "aborted" };
  const cap = measuredOutputLimit(input.effectiveMaxOutputTokens, view);
  if (cap === undefined) return { kind: "terminal", nominalStatus: "failed",
    error: { code: "model_error", message: "Invalid output ceiling on measured model input." } };
  const measured = measuredInputTokens(view);
  const verified = measured !== undefined || (!modelPort.countInputTokensUpperBound && !requestContainsMediaParts(messages));
  if (!verified && input.budgetLease.snapshot().hardBudget) {
    return { kind: "terminal", nominalStatus: "limit_exceeded", error: {
      code: "token_upper_bound_unverifiable", message: "Hard budget requires a verifiable input token upper bound before dispatch.",
    } };
  }
  const upperBound = measured ?? computeFrozenRequestUpperBoundTokens({
    systemPrompt: spec.systemPrompt, fullProjectedMessages: messages, tools, inlineToolDeltas, toolChoice,
  });
  return reserveMeasured(input, upperBound, cap, typeof view === "object" ? view : undefined, verified, modelPort);
}

async function reserveMeasured(
  input: AttemptRequest,
  upperBoundInputTokens: number, effectiveMaxOutputTokens: number,
  preparedInput?: PreparedModelInput, tokenUpperBoundKnown = true, modelPort?: ModelPort,
): Promise<PrepareAttemptBudgetResult> {
  const { budgetLease: initialBudgetLease, runId, attemptId, spec, resolveBudgetLease, commitChannel, runAbortSignal,
    isRunAborted, getEffectiveBudgetRevocationGraceMs, persistBudgetIntents = false } = input;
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
  const verifiedRates = input.contact === "auxiliary" ? undefined : verifiedPricing(spec);
  const minimum = preparedInput?.minOutputTokens ?? input.minOutputTokens;
  if (minimum !== undefined) {
    if (!Number.isSafeInteger(minimum) || minimum < 1 || effectiveMaxOutputTokens < minimum)
      return { kind: "terminal", nominalStatus: "failed", error: { code: "model_error", message: "Invalid output interval." } };
    const room = await racePromiseWithAbortSignal(modelHeadroom(budgetLease, runId), runAbortSignal);
    if (room.aborted || isRunAborted()) return { kind: "aborted" };
    effectiveMaxOutputTokens = affordableOutput(room.value, upperBoundInputTokens, effectiveMaxOutputTokens, verifiedRates);
    if (effectiveMaxOutputTokens < minimum) return { kind: "terminal", nominalStatus: "limit_exceeded",
      error: { code: "budget_exceeded", message: "The remaining budget cannot cover the request and its minimum output." } };
  }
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
    if (persistBudgetIntents) await recordPayment(budgetLease, commitChannel, releasedIntent(epoch)).catch(() => undefined);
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
  const withdraw = (receipt?: BudgetReservationReceipt | Promise<BudgetReservationReceipt>) =>
    withdrawAttempt(commitChannel, budgetLease, attemptId, getEffectiveBudgetRevocationGraceMs(),
      persistBudgetIntents ? releasedIntent(reservationEpoch) : undefined, receipt);
  const finalizeRevokedBeforeStream = async (receipt?: BudgetReservationReceipt | Promise<BudgetReservationReceipt>) => {
    if (!await withdraw(receipt)) return;
    await recordPayment(budgetLease, commitChannel, persistBudgetIntents ? releasedIntent(reservationEpoch) : undefined,
      { snapshot: budgetLease.snapshot() });
  };

  let rawReservePromise: Promise<BudgetReservationReceipt>;
  try {
    if (isLocalMeter(budgetLease)) {
      const receipt = budgetLease.reserve(request);
      if (receipt.granted) input.localAttempts?.trackLocalAttempt(runId, attemptId, budgetLease, reservationEpoch);
      rawReservePromise = Promise.resolve(receipt);
    } else if (budgetLease instanceof JournalBackedSharedBudgetLease) {
      rawReservePromise = budgetLease.reserve(request, reservationEpoch, undefined, false,
        persistBudgetIntents && !persistedPendingIntent ? commitChannel : undefined,
        resolveBudgetLease && (async () => {
          const payer = await resolveBudgetLease(attemptId);
          if (!(payer instanceof JournalBackedSharedBudgetLease)) throw new Error("Cannot bind promoted budget.");
          budgetLease = payer;
          return payer;
        }));
    } else {
      rawReservePromise = Promise.resolve(budgetLease instanceof ExternalBudgetLease
        ? budgetLease.reserveAttempt(request, reservationEpoch) : budgetLease.reserve(request));
    }
  } catch (err) {
    rawReservePromise = Promise.reject(err);
  }

  let racedReservation:
    | { readonly aborted: true }
    | { readonly aborted: false; readonly value: BudgetReservationReceipt };
  try {
    racedReservation = await racePromiseWithAbortSignal(rawReservePromise, runAbortSignal);
  } catch (reserveErr) {
    const errorObj = reserveErr instanceof Error ? reserveErr : new Error(String(reserveErr));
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
    await finalizeRevokedBeforeStream(racedReservation.aborted ? rawReservePromise : racedReservation.value);
    return { kind: "aborted" };
  }

  let reservation = racedReservation.value;
  if (budgetLease instanceof ExternalBudgetLease && isLocalMeter(budgetLease.meter) && reservation.granted)
    input.localAttempts?.trackLocalAttempt(runId, attemptId, budgetLease.meter, reservationEpoch);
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

  // Growth beyond the quote is a change of the original reservation.
  // Display frames, replays and readings covered by it do no journal work.
  const external = budgetLease instanceof ExternalBudgetLease ? budgetLease : undefined;
  const meter = external ? external.meter : budgetLease;
  const outer = external ? reservation.observer : undefined;
  let raised: ReturnType<typeof retainedAmounts> | undefined;
  const observer: ModelChargeObserver = {
    signal: outer?.signal,
    reading: outer?.reading,
    observe(usage) {
      const amount = billableUsage({ runId, attemptId, usage, pricing: verifiedRates, terminalUsageMissing: true });
      const current = raised ?? reservation;
      const grows = amount.tokens > current.reservedTokens ||
        (amount.costMicros ?? 0) > (current.reservedCostMicros ?? raised?.actualCostMicros ?? 0);
      if (!grows) return outer?.observe(usage);
      raised = retainedAmounts(current, amount);
      unwrapInMemoryBudgetLease(meter)?.retain(attemptId, amount);
      const update = outer?.observe(usage);
      if (!persistBudgetIntents || (!external && !(meter instanceof JournalBackedSharedBudgetLease))) return update;
      // No definitive bill, expiry timer or permission to act at this cut.
      // Keep the original quote for a payer that requires overage evidence.
      const entry: PaymentEntry = {
        ...hold, ...raised, undelivered: false, contact: input.contact,
        paymentBasis: { usage, terminalUsageMissing: true, reservedTokens: reservation.reservedTokens,
          ...(reservation.reservedCostMicros !== undefined && { reservedCostMicros: reservation.reservedCostMicros }) },
      };
      const shared = meter instanceof JournalBackedSharedBudgetLease ? meter : undefined;
      const post = commitChannel.commitKnownOutcome([entry], shared?.canReserveAtomically
        ? { commitWith: run => shared.retain(attemptId, amount, run) } : undefined)
        .then(() => shared && !shared.canReserveAtomically ? shared.retain(attemptId, amount) : undefined);
      return update ? Promise.all([update, post]).then(() => undefined) : post;
    },
  };
  return {
    kind: "reserved",
    observer,
    effectiveMaxOutputTokens,
    preparedInput,
    get reservation() { return reservation; },
    start: (request, signal, begin) => beginAtAuthority(input.admitStart,
      () => ({ kind: "model", runId, attemptId, ...request() }), signal, begin,
      input.isCancelPending, () => readWhileActive(signal, input.waitForPendingCancel), budgetLease),
    // A native direction is another send under this same attempt. Only a
    // locally verifiable text quote and an extensible hold can cover it.
    admitDirection: modelPort?.steerInFlight && ((parts: readonly InputPart[], signal: AbortSignal) => {
      if (raised || parts.some(part => part.type !== "text")) return false;
      const limits = budgetLease.snapshot();
      const capped = limits.hardBudget && (limits.maxTotalTokens !== undefined || limits.maxCostMicros !== undefined);
      if (modelPort.countInputTokensUpperBound && capped) return false;
      const next = upperBoundInputTokens + computeFrozenRequestUpperBoundTokens({
        fullProjectedMessages: [{ role: "user", blocks: parts }], tools: [],
      });
      if (next + effectiveMaxOutputTokens > (spec.target.contextWindow ?? Infinity)) return false;
      const quote = { ...request, estimatedInputTokens: next };
      if (isLocalMeter(budgetLease) && !persistBudgetIntents) {
        const updated = budgetLease.reserve(quote, reservation);
        if (!updated.granted) return false;
        reservation = updated;
      } else if (budgetLease instanceof JournalBackedSharedBudgetLease) {
        if (modelPort.countInputTokensUpperBound) return false;
        return budgetLease.reserve(quote, reservationEpoch, reservation).then(async updated => {
          if (!updated.granted || signal.aborted || raised) return false;
          const posted = await commitChannel.commitEntries([{
            ...hold, estimatedInputTokens: next, reservedTokens: updated.reservedTokens,
            reservedCostMicros: updated.reservedCostMicros, contact: input.contact, undelivered: false, confirmOutcome: true,
          }], { abortIf: () => signal.aborted || !!raised });
          if (!posted.committed) return false;
          upperBoundInputTokens = next;
          reservation = updated;
          return true;
        });
      } else if (budgetLease instanceof ExternalBudgetLease) {
        // There is no amendment protocol for an external quote. A payer
        // without a token or cost ceiling still permits native text.
        return modelHeadroom(budgetLease, runId).then(room => {
          if (room.tokens !== Infinity || room.cost !== Infinity) return false;
          upperBoundInputTokens = next;
          return true;
        });
      } else if (capped) return false;
      upperBoundInputTokens = next;
      return true;
    }),
    reservationEpoch,
    withdraw: () => withdraw(reservation),
    boundBudgetLease: budgetLease,
    revokeBeforeStream,
  };
}

/** The transport owns the live handle. Its charge survives independently
 * of that handle and never creates a conversational step. */
export function modelCharges(ctx: ActiveRunContext, account: () => Omit<AttemptRequest,
  "contact" | "attemptId" | "effectiveMaxOutputTokens" | "runAbortSignal" | "isRunAborted">): ModelChargeScope {
  const { runId, commitChannel } = ctx;
  return {
    async reserve({ estimatedInputTokens, effectiveMaxOutputTokens, minOutputTokens, abortSignal }) {
      const signal = abortSignal ? AbortSignal.any([ctx.abortController.signal, abortSignal]) : ctx.abortController.signal;
      const attemptId = "aux:" + crypto.randomUUID();
      const terms = account();
      const inactive = () => !!(signal.aborted || ctx.cancelAccepted || ctx.deadlineExceeded ||
        ctx.closingTerminalParams || ctx.driverExited || ctx.superseded || ctx.terminal || ctx.budgetAuthorityMissing);
      while (!inactive() && terms.isCancelPending()) await readWhileActive(signal, terms.waitForPendingCancel);
      const result = await reserveMeasured({
        ...terms, contact: "auxiliary", attemptId, effectiveMaxOutputTokens, minOutputTokens,
        runAbortSignal: signal, isRunAborted: inactive,
      }, estimatedInputTokens, effectiveMaxOutputTokens);
      if (result.kind !== "reserved") throw signal.reason ?? new Error(result.kind === "terminal"
        ? result.error.message : "The run is no longer available for model work.");
      const lease = result.boundBudgetLease;
      const persist = !!terms.persistBudgetIntents;
      let phase: "reserved" | "started" | "closed" = "reserved";
      let pending: Promise<void> | undefined;
      let latest: NormalizedTokenUsage | undefined;
      let payment: Promise<void> | undefined;
      const active = result.observer.signal ? AbortSignal.any([signal, result.observer.signal]) : signal;
      const observer: ModelChargeObserver = {
        signal: active,
        reading(reply) {
          pending = reply;
          result.observer.reading?.(reply);
        },
        observe(usage) {
          if (phase !== "started") return;
          latest = usage;
          const receipt = result.observer.observe(usage);
          if (receipt) return ModelFrameSequence.acknowledge(active, receipt);
        },
      };
      const abort = () => {
        // Wait only for the race at the outstanding physical pull. A stalled
        // iterator cannot win after cancellation or postpone the run's seal.
        const close = () => { if (!ctx.superseded) void finish(latest).catch(() => undefined); };
        if (!pending) return close();
        const accepted = pending.then(close, close);
        const reads = ctx.finishingReads ??= new Set();
        reads.add(accepted);
        void accepted.then(() => reads.delete(accepted));
      };
      const finish = (usage?: NormalizedTokenUsage | "undelivered") => payment ??= post(usage);
      const post = async (usage?: NormalizedTokenUsage | "undelivered") => {
        const release = phase === "reserved" || (usage === "undelivered" && !latest);
        phase = "closed";
        active.removeEventListener("abort", abort);
        if (release) return result.revokeBeforeStream();
        const reading = usage && usage !== "undelivered" ? checkedAttemptUsage(usage, latest) : latest;
        const prepared = preparePayment(lease, { runId, attemptId, ...paymentBasis(reading) },
          result.reservation, result.reservationEpoch);
        const entries = [budgetUpdate(commitChannel, lease.snapshot(), { attemptId, usage: prepared.usageDelta })];
        if (persist) entries.push({ ...prepared.pending, contact: "auxiliary" });
        ctx.totalUsage = addNormalizedUsage(ctx.totalUsage, prepared.usageDelta);
        await recordEvidence(lease, prepared, commitChannel, entries);
        const refused = await settlePayment(lease, prepared, commitChannel, active, persist, { metered: prepared.meterNow });
        if (refused) throw refused.failure;
        if (persist) await recordPayment(lease, commitChannel, prepared.intent);
      };
      if (active.aborted) abort();
      else active.addEventListener("abort", abort, { once: true });
      return {
        attemptId, effectiveMaxOutputTokens: result.effectiveMaxOutputTokens, finish, observer,
        enter<T>(begin: () => Promise<T>, verify?: () => void) {
          const enter = () => result.start(() => ({
            writerEpoch: result.reservationEpoch, deadlineAtMs: ctx.overrideDeadlineAtMs,
          }), active, () => {
            if (phase !== "reserved" || inactive())
              throw new Error("The model call is no longer authorized.");
            verify?.();
            phase = "started";
            return begin();
          });
          return result.reservation.enter ? ModelFrameSequence.enter(active, result.reservation.enter, enter) : enter();
        },
      };
    },
  };
}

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
  const hold = {
    reservedTokens: input.reservedTokens ?? reservation?.reservedTokens ?? 0,
    reservedCostMicros: input.reservedCostMicros ?? reservation?.reservedCostMicros,
  };
  const amounts = billableUsage(input);
  const meter = unwrapInMemoryBudgetLease(lease instanceof ExternalBudgetLease ? lease.meter : lease);
  const deadline = input.reconcileDeadlineMs ??
    meter?.settlementDeadline(attemptId) ?? Date.now() + DEFAULT_RECONCILE_WINDOW_MS;
  const usageDelta = amounts.complete && usage ? usage :
    { ...(usage ?? emptyNormalizedUsage()), authoritative: false };
  const basis = {
    ...(usage && { usage }), terminalUsageMissing: !amounts.complete,
    ...(!amounts.complete && { reservedTokens: hold.reservedTokens,
      ...(hold.reservedCostMicros !== undefined && { reservedCostMicros: hold.reservedCostMicros }) }),
  };
  const payment = { ...input, ...basis, ...(!amounts.complete && { reconcileDeadlineMs: deadline }) };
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
    paymentBasis: basis,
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
  const chargeChanged = amounts.tokens !== hold.reservedTokens || amounts.costMicros !== hold.reservedCostMicros;
  const meterNow = amounts.complete
    ? chargeChanged || lease instanceof ExternalBudgetLease
    : amounts.tokens > hold.reservedTokens || (amounts.costMicros ?? 0) > (hold.reservedCostMicros ?? 0);
  return { intent, usageDelta, payment, pending, meterNow };
}

// This timer covers one outstanding port interaction. Reader references
// manage process lifetime independently from the run and stream deadlines.
export function contactDeadline(expire: () => void, onTimer?: (timer?: ReturnType<typeof setTimeout>) => void) {
  const timer = setTimeout(expire, DEFAULT_RECONCILE_WINDOW_MS);
  onTimer?.(timer);
  return () => { clearTimeout(timer); onTimer?.(); };
}

export async function withContactDeadline<T>(
  work: () => Promise<T>, expire: () => void, onTimer?: (timer?: ReturnType<typeof setTimeout>) => void,
): Promise<T> {
  const clear = contactDeadline(expire, onTimer);
  try { return await work(); }
  finally { clear(); }
}

/** Only the original reservation can receive this evidence. No turn state,
 * permission or usage delta travels from a departed writer to its successor. */
async function reportPayment(channel: RunCommitChannel, receipt?: PaymentEntry, snapshot?: BudgetSnapshot) {
  if (!receipt) {
    if (snapshot) await channel.appendFactLocked(seq => ({
      channel: "fact", runId: channel.runId, seq, version: 0, type: "budget_updated", snapshot: budgetTotals(snapshot),
    }));
    return;
  }
  return channel.deliver(head => {
    const status = paymentReceipt(head.budgetIntents?.[receipt.attemptId], receipt);
    if (!status) return;
    if (status === "confirmed") return [];
    return snapshot ? [{ kind: "fact", event: {
      channel: "fact", type: "budget_updated", runId: head.runId, seq: nextControlSeq(head),
      version: head.version + 1, snapshot: budgetTotals(snapshot),
    } }, receipt] : [receipt];
  });
}

async function confirmedPayment(channel: RunCommitChannel, receipt: PaymentEntry) {
  const state = await waitForReceipt(channel.decisionSnapshot(true));
  return paymentReceipt(state?.budgetIntents?.[receipt.attemptId], receipt) === "confirmed";
}

/** An earlier contact can confirm a payment or a withdrawal while the
 * succeeding driver is still waiting for the same original key. */
function followReceipt(channel: RunCommitChannel, receipt: PaymentEntry) {
  if (!channel.observe || (!channel.closed && channel.writerEpoch === receipt.writerEpoch)) return;
  const accepted = new AbortController();
  const stop = channel.observe(head => {
    if (!head) return;
    if (head.budgetIntents) {
      if (paymentReceipt(head.budgetIntents[receipt.attemptId], receipt) === "confirmed") accepted.abort();
    } else void confirmedPayment(channel, receipt).then(ok => { if (ok) accepted.abort(); }, () => undefined);
  });
  return { signal: accepted.signal, stop };
}

async function settlePayment(
  lease: BudgetLease, prepared: ReturnType<typeof preparePayment>, channel: RunCommitChannel,
  signal: AbortSignal, persist: boolean,
  { onTimer, metered }: { onTimer?: (timer?: ReturnType<typeof setTimeout>) => void; metered?: boolean } = {},
): Promise<void | { failure: unknown }> {
  const { payment, intent } = prepared;
  if (!(lease instanceof ExternalBudgetLease)) return metered ? undefined : await lease.settle(payment);
  // Meter the original scope before contacting the payer, including a cold
  // handoff. Cancellation can retire a writer while that local commit settles.
  if (!metered) await lease.meter?.settle(payment);
  if (persist && signal.aborted) {
    const current = await channel.snapshot();
    if (current?.writerEpoch !== channel.writerEpoch)
      throw new StaleWriterEpochError(channel.runId, channel.writerEpoch, current?.writerEpoch ?? -1);
  }
  const cutoff = new AbortController();
  const known = followReceipt(channel, intent);
  try {
    const work = lease.pay(payment);
    // Bound each contact even without a run deadline. This must not extend
    // the original accounting deadline or block a retry after that deadline.
    const wait = AbortSignal.any(known ? [signal, cutoff.signal, known.signal] : [signal, cutoff.signal]);
    const outcome = await withContactDeadline(() => racePromiseWithAbortSignal(work, wait),
      () => cutoff.abort(new DOMException("Payment timed out", "TimeoutError")), onTimer);
    if (!outcome.aborted || known?.signal.aborted) return;
    // A cancelled driver can still be reconciling a previous contact.
    // At handoff, an already settled promise wins over the ready stop signal.
    if (await Promise.race([work, wait]) !== wait) return;
    void work.then(() => reportPayment(channel, persist ? intent : undefined, lease.snapshot()), () => undefined);
    throw wait.reason;
  } catch (error) {
    if (known && !signal.aborted && await confirmedPayment(channel, intent)) return;
    // The payment basis is already durable. An absent acknowledgement
    // leaves it pending, without re-appending the same evidence.
    return { failure: error };
  } finally {
    known?.stop();
  }
}

type PaymentSource = {
  readonly items: readonly import("./contracts.js").CanonicalItem[];
  readonly parkedState?: import("./contracts.js").DurableParkedRunState | null;
};

function budgetUpdate(
  channel: RunCommitChannel, snapshot: BudgetSnapshot,
  turn?: DurableInFlightTurnState | Pick<DurableInFlightTurnState, "attemptId" | "usage">,
  retry?: import("./contracts.js").RetryCheckpoint,
): JournalRecord["entry"] {
  return { kind: "fact", event: {
    channel: "fact", runId: channel.runId, seq: channel.nextSeq(), version: 0, type: "budget_updated", snapshot: budgetTotals(snapshot),
    ...(turn && {
      attemptId: turn.attemptId, ...(turn.usage && { usageDelta: turn.usage }),
      ...("step" in turn && { completedStep: completedStep(turn.step, retry),
        requiresFullReplay: !!turn.requiresFullReplay, ...(retry && { retry }) }),
    }),
  } };
}

/** Keep the hot writer's single commit. A detached receipt can only settle
 * the original bill. Only the current driver may advance the closed turn. */
async function recordPayment(
  lease: BudgetLease, channel: RunCommitChannel, receipt: PaymentEntry | undefined,
  { turn, limit, snapshot, persist }: {
    turn?: DurableInFlightTurnState; limit?: UsageLimitCode; snapshot?: BudgetSnapshot; persist?: boolean;
  } = {},
) {
  const external = receipt && lease instanceof ExternalBudgetLease;
  const detached = external && (channel.closed || receipt.writerEpoch !== channel.writerEpoch);
  if (detached) {
    const result = await reportPayment(channel, receipt);
    if (result !== "recorded" && !await confirmedPayment(channel, receipt))
      throw Error("Payment acknowledgement has not reached the original reservation.");
  }
  try {
    const entries: JournalRecord["entry"][] = [];
    if (turn) snapshot = await paymentSnapshot(lease, channel.runId);
    const exceeded = !!turn?.hardBudgetExceededAfterSettle || (!!snapshot && isHardBudgetExceeded(snapshot));
    const closed = turn && closedResponse(turn);
    if (turn && closed) {
      turn = {
        ...turn, budgetSettled: true, ...(exceeded && { hardBudgetExceededAfterSettle: true }),
        mutationsUnlocked: !exceeded && !limit && permitsTurnCalls(turn) &&
          !turn.requiresFullReplay && !turn.turnText,
      };
      if (persist) entries.push({ kind: "in_flight_turn", state: turn });
    }
    if (snapshot) entries.push(budgetUpdate(channel, snapshot, closed ? turn : undefined));
    if (receipt && !detached) entries.push(receipt);
    if (entries.length) await channel.commitConfirmedOutcome(entries);
    return { turn, exceeded, limit };
  } catch (error) {
    if (external && !detached) void reportPayment(channel, receipt, snapshot);
    throw error;
  }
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
  if (action === "none") {
    if (turn && closedResponse(turn) && !turn.budgetSettled && !missingPayer && paid(hold)) {
      const posted = await recordPayment(lease, channel, undefined, { persist: true, turn, limit: input.usageLimit });
      return { turn: posted.turn };
    }
    return { turn };
  }
  if (missingPayer && (!hold.contact || action === "withdraw" || hold.paymentPending)) return { turn, blocked: true };
  if (action === "withdraw") {
    const released = { kind: "budget_intent" as const, status: "released" as const, attemptId, writerEpoch,
      estimatedInputTokens: hold.estimatedInputTokens, effectiveMaxOutputTokens: hold.effectiveMaxOutputTokens, reservedTokens: 0 };
    if (lease instanceof ExternalBudgetLease) {
      if (!await withdrawAttempt(channel, lease, attemptId, input.grace(), released)) {
        if (signal.aborted) return { turn };
        throw new Error("The previous reservation could not be withdrawn.");
      }
    } else await lease.releaseUndelivered(attemptId);
    await recordPayment(lease, channel, released);
    return { turn };
  }

  let basis = turn?.usage && !hold.paymentPending ? paymentBasis(turn.usage) : hold.paymentBasis;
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
    runId: channel.runId, attemptId, pricing: hold.contact === "auxiliary" ? undefined : pricing,
    reservedCostMicros: hold.paymentBasis?.reservedCostMicros, ...basis,
    reconcileDeadlineMs: hold.reconcileDeadlineMs ?? turn?.reconcileDeadlineMs,
  }, hold, writerEpoch);
  if (!hold.paymentPending && (hold.contact || lease instanceof ExternalBudgetLease)) {
    // On takeover an unfinished stream has no turn to carry its reading.
    // Keep that evidence when the payer retires the provisional bill.
    const entries: JournalRecord["entry"][] = [];
    if (!turn && hold.contact && hold.paymentBasis?.usage && hold.reconcileDeadlineMs === undefined)
      entries.push(budgetUpdate(channel, lease.snapshot(), { attemptId, usage: prepared.usageDelta }));
    entries.push({ ...prepared.pending, contact: hold.contact,
      ...((missingPayer || lease instanceof ExternalBudgetLease) && { paymentPending: true as const }) });
    await channel.commitKnownOutcome(entries);
  }
  if (missingPayer) return { turn, blocked: true };
  const refusal = await settlePayment(lease, prepared, channel, signal, true);
  if (refusal) return { turn, refusal };
  const posted = await recordPayment(lease, channel, {
    ...prepared.intent, ...(hold.contact && !turn && { contact: hold.contact }),
  }, { persist: true, turn: turn && { ...turn, usage: prepared.usageDelta }, limit: input.usageLimit });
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

async function recordEvidence(
  budgetLease: BudgetLease, prepared: ReturnType<typeof preparePayment> | undefined,
  commitChannel: RunCommitChannel, entries: JournalRecord["entry"][],
) {
  const meter = budgetLease instanceof ExternalBudgetLease ? budgetLease.meter : budgetLease;
  if (prepared?.meterNow && meter instanceof JournalBackedSharedBudgetLease &&
      meter.canReserveAtomically && entries.length) {
    await commitChannel.commitKnownOutcome(entries, { commitWith: run => meter.settle(prepared.payment, run) });
    return;
  }
  // Without a joint transaction, a visible charge must already have a recoverable basis.
  if (entries.length) await commitChannel.commitKnownOutcome(entries);
  if (prepared?.meterNow && meter) await meter.settle(prepared.payment);
}

export async function settleAttemptBudgetAfterStream(input: {
  readonly turn: DurableInFlightTurnState;
  readonly disposition: "pay" | "withdraw";
  readonly unconfirmedUsage?: NormalizedTokenUsage;
  readonly onUsage: (usage: NormalizedTokenUsage) => UsageLimitCode | undefined;
  readonly afterEvidence: () => Promise<void>;
  readonly retry?: import("./contracts.js").RetryCheckpoint;
  readonly onTimer?: (timer?: ReturnType<typeof setTimeout>) => void;
  readonly runAbortSignal: AbortSignal;
  readonly pricing?: EngineRunSpec["pricing"];
  readonly budgetLease: BudgetLease;
  readonly withdraw: () => Promise<boolean>;
  readonly reservation: BudgetReservationReceipt;
  readonly reservationEpoch: number;
  readonly commitChannel: RunCommitChannel;
  readonly persistBudgetIntents: boolean;
}) {
  const { pricing, budgetLease, reservation, commitChannel, persistBudgetIntents, retry } = input;
  const { attemptId } = input.turn;
  const runId = commitChannel.runId;
  let turn = input.turn;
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
    await recordEvidence(budgetLease, prepared, commitChannel, entries);
  };
  if (input.disposition === "withdraw") {
    const intent: PaymentEntry = {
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
    const released = await input.withdraw();
    const receipt = released ? { ...intent, status: "released" as const, reservedTokens: 0, reservedCostMicros: 0 }
      : retry ? undefined : intent;
    return recordPayment(budgetLease, commitChannel, persistBudgetIntents ? receipt : undefined,
      { turn, persist: persistBudgetIntents });
  }
  const prepared = preparePayment(budgetLease, {
    runId, attemptId, pricing, ...paymentBasis(turn.usage ?? input.unconfirmedUsage),
  }, reservation, input.reservationEpoch);
  // Until admission is proved, retain the exposure without adopting a result.
  const reported = input.unconfirmedUsage ? { ...emptyNormalizedUsage(), authoritative: false } : prepared.usageDelta;
  turn = { ...turn, usage: reported };
  const limit = input.onUsage(reported);
  if (retry || prepared.meterNow || (persistBudgetIntents && !isLocalMeter(budgetLease))) {
    await saveEvidence(prepared.pending, prepared);
  }
  const pay = async () => {
    const refusal = await settlePayment(budgetLease, prepared, commitChannel, input.runAbortSignal, persistBudgetIntents, {
      onTimer: input.onTimer, metered: prepared.meterNow,
    });
    if (refusal) throw refusal.failure;
    return recordPayment(budgetLease, commitChannel, persistBudgetIntents ? prepared.intent : undefined,
      { turn, limit, persist: persistBudgetIntents });
  };
  const [payment, cleanup] = await Promise.allSettled([pay(), input.afterEvidence()]);
  if (cleanup.status === "rejected") throw cleanup.reason;
  if (payment.status === "rejected") throw payment.reason;
  return payment.value;
}
