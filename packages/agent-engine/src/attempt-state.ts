import {
  addNormalizedUsage, assistantTurnText, emptyNormalizedUsage,
  type CanonicalItem, type DurableInFlightTurnState, type DurableTurnHeader, type ExecutionStartRefusedError,
  type FactEvent, type JournalRecord, type NormalizedTokenUsage, type PersistedBudgetIntentRecord, type RetryCheckpoint,
} from "./contracts.js";
import { computeRetryDelayMs } from "./retry-and-budget.js";
import { ModelStreamLimitError } from "./run-limits.js";
import type { ModelAttemptStreamResult } from "./stream-consumer.js";
import type { QueuedInput } from "./run-inbox.js";

/** A handoff only ceases to fence this attempt when its input has been consumed. */
export function pendingSteer(inputs: readonly QueuedInput[], attemptId: string, through = Infinity) {
  return inputs.findLast(q => q.kind === "steer" && q.activeAttemptId === attemptId && q.seq <= through);
}

export function closedResponse(turn: DurableTurnHeader): boolean {
  return turn.stopReason !== "interrupted" || ("closedThroughSeq" in turn && turn.closedThroughSeq !== undefined);
}

/** A terminal usage report remains payable even if the response lost its authority to act. */
export function resolveTurnControl(turn: DurableInFlightTurnState, inputs: readonly QueuedInput[]) {
  if (turn.closedThroughSeq === undefined ||
      (turn.stopReason !== "interrupted" && !pendingSteer(inputs, turn.attemptId, turn.closedThroughSeq))) return turn;
  return { ...turn, stopReason: "interrupted" as const, continuationToken: undefined, mutationsUnlocked: false,
    assistantBlocks: turn.assistantBlocks.filter(block => block.type === "tool_call"), turnText: undefined, lastAssistantText: "" };
}

/** Decide the model result before awaiting a payer or a slow reader. */
export function decideAttempt(input: {
  readonly stream: ModelAttemptStreamResult;
  readonly startRefusal?: ExecutionStartRefusedError;
  readonly step: number;
  readonly retryIndex: number;
  readonly nowMs: number;
  readonly deadlineAtMs?: number;
  readonly retryBaseDelayMs: number;
  readonly retryMaxDelayMs: number;
  readonly maxModelRetriesPerStep: number;
  readonly cancelled: boolean;
  readonly canRepairOverflow: boolean;
  readonly repaired: boolean;
  readonly hasCalls: boolean;
  readonly preemptedBy?: string;
  readonly fullReplay: boolean;
  readonly usedContinuationToken: boolean;
}) {
  const { stream, startRefusal, retryIndex, step, nowMs, preemptedBy, repaired } = input;
  const frame = stream.streamErrorFrame;
  const ended = stream.receivedTurnEnd && !frame;
  const disposition = stream.contact === "unstarted" || stream.contact === "undelivered"
    ? "withdraw" as const : "pay" as const;
  const requiresFullReplay = preemptedBy !== undefined ||
    (input.usedContinuationToken && disposition === "withdraw" && !!frame?.retryable) ||
    (input.fullReplay && (!ended || stream.contact !== "received" || input.usedContinuationToken));
  let retry: RetryCheckpoint | undefined;
  if (!ended && preemptedBy !== undefined) {
    retry = { step, used: retryIndex + 1, preemptedBy };
  } else if (!ended) {
    const overflow = frame?.contextOverflow === true;
    const delay = computeRetryDelayMs({
      retryIndex, maxRetries: input.maxModelRetriesPerStep, retryAfterMs: frame?.retryAfterMs, baseDelayMs: overflow ? 0 : input.retryBaseDelayMs,
      maxDelayMs: input.retryMaxDelayMs, deadlineAtMs: input.deadlineAtMs, nowMs,
    });
    const limit = startRefusal?.reason === "budget_exceeded" || startRefusal?.reason === "deadline_exceeded" ? startRefusal.reason :
      frame?.error instanceof ModelStreamLimitError ? frame.error.code : overflow ? "context_overflow" : undefined;
    const used = retryIndex + 1;
    const eligible = !input.cancelled && !input.hasCalls && !frame?.streamInterrupted &&
      (overflow ? !repaired && input.canRepairOverflow : !!frame?.retryable);
    const details = {
      ...(frame?.error instanceof ModelStreamLimitError && frame.error.details),
      ...(frame?.category && { category: frame.category }),
      ...(frame?.status !== undefined && { status: frame.status }),
    };
    retry = {
      step, used, overflow, repaired, ...(eligible && delay.allowed && { earliestMs: nowMs + delay.delayMs }),
      ...(eligible && !overflow && { backoff: {
        maxRetries: input.maxModelRetriesPerStep, maxDelayMs: input.retryMaxDelayMs,
        ...(delay.allowed ? { delayMs: delay.delayMs } : { stopped: delay.reason }),
      } }),
      failure: { nominalStatus: limit ? "limit_exceeded" : "failed", error: {
        code: limit ?? startRefusal?.code ?? "model_error", message: frame?.error.message ?? "Model stream ended without terminal frame.",
        ...(Object.keys(details).length && { details }),
      } },
    };
  }
  return { ended, disposition, requiresFullReplay, retry };
}

export function paid(hold: PersistedBudgetIntentRecord) {
  return !hold.paymentPending && (hold.status === "settled" || hold.conservativeSettled === true);
}

/** An expired local estimate never acknowledges an outstanding external bill. */
export function paymentAction(hold: PersistedBudgetIntentRecord, turn?: DurableInFlightTurnState) {
  if (hold.status === "released" || paid(hold)) return "none";
  if (hold.paymentPending) return "pay";
  if (turn?.budgetSettled) return "none";
  if (hold.undelivered) return "withdraw";
  return turn || hold.paymentBasis || (hold.undelivered === false && hold.contact) ? "pay" : "none";
}

export type PaymentEntry = Extract<JournalRecord["entry"], { kind: "budget_intent" }>;

/** Confirmation belongs to the original bill. A paid bill can outlive the
 * writer that received it, without having authorized the turn. */
export function paymentReceipt(hold: PersistedBudgetIntentRecord | undefined, receipt: PaymentEntry) {
  if (!hold || hold.attemptId !== receipt.attemptId || hold.writerEpoch !== receipt.writerEpoch ||
      receipt.paymentPending) return;
  if (receipt.status === "released") {
    if (hold.status === "released") return "confirmed";
    if (paymentAction(hold) === "withdraw") return "outstanding";
    return;
  }
  if (receipt.status === "settled") {
    if (hold.actualTokens !== receipt.actualTokens || hold.actualCostMicros !== receipt.actualCostMicros) return;
  } else if (receipt.conservativeSettled) {
    if (hold.reservedTokens !== receipt.reservedTokens || hold.reservedCostMicros !== receipt.reservedCostMicros ||
        (hold.reservedCostMicros === undefined && hold.actualCostMicros !== receipt.actualCostMicros)) return;
  } else return;
  if (hold.paymentPending) return "outstanding";
  if (paid(hold)) return "confirmed";
}

export function completedStep(step: number, retry?: RetryCheckpoint) {
  return retry && retry.preemptedBy === undefined ? step - 1 : step;
}

/** Rebuild from a checkpoint plus new entries without deriving delivery, retry or cost from pairing. */
export function projectAttempts(input: {
  readonly items: Iterable<CanonicalItem>;
  readonly facts: readonly FactEvent[];
  readonly holds: readonly PersistedBudgetIntentRecord[];
  readonly checkpoint?: DurableTurnHeader | null;
  readonly pendingInputs?: readonly QueuedInput[];
  readonly modelAdmission?: import("./contracts.js").JournalRunSnapshot["modelAdmission"];
}) {
  let currentStep = 0;
  let requiresFullReplay = false;
  let lastAssistantText = "";
  let totalUsage = emptyNormalizedUsage();
  const results = new Map<string, NormalizedTokenUsage | undefined>();
  const readings = new Map<string, NormalizedTokenUsage>();
  let reported: Extract<FactEvent, { type: "budget_updated" }> | undefined;
  const dispatched = new Set<string>();
  let interruptedAttemptId: string | undefined;
  for (const fact of input.facts) {
    if (fact.type === "tool_dispatched" && fact.attemptId) dispatched.add(fact.attemptId);
    if (fact.type !== "budget_updated" || !fact.attemptId) continue;
    // A reading without a transport outcome cannot spend or reset a retry.
    if (fact.usageDelta && fact.completedStep === undefined && !fact.retry) {
      readings.set(fact.attemptId, fact.usageDelta);
      continue;
    }
    results.set(fact.attemptId, fact.usageDelta ?? results.get(fact.attemptId));
    currentStep = Math.max(currentStep, fact.completedStep ?? (fact.retry ? completedStep(fact.retry.step, fact.retry) : 0));
    if (fact.retry) reported = fact;
    if (fact.requiresFullReplay !== undefined) requiresFullReplay = fact.requiresFullReplay;
  }
  for (const item of input.items) {
    if (item.kind !== "assistant_turn") continue;
    results.set(item.attemptId, results.get(item.attemptId) ?? item.usage);
    if (item.stopReason === "interrupted") continue;
    lastAssistantText = assistantTurnText(item.blocks) || lastAssistantText;
  }
  const checkpoint = input.checkpoint;
  if (checkpoint) {
    results.set(checkpoint.attemptId, results.get(checkpoint.attemptId) ?? checkpoint.usage);
    if (closedResponse(checkpoint))
      currentStep = Math.max(currentStep, checkpoint.step);
    if (checkpoint.stopReason !== "interrupted") lastAssistantText = checkpoint.lastAssistantText || lastAssistantText;
    if (checkpoint.requiresFullReplay !== undefined) requiresFullReplay = checkpoint.requiresFullReplay;
  }
  let retry = reported?.retry?.step === currentStep + 1 && reported.retry.preemptedBy === undefined ? reported.retry : undefined;
  for (const hold of input.holds) {
    if (!hold.contact || hold.undelivered || hold.status === "released" || results.has(hold.attemptId)) continue;
    const usage = hold.paymentBasis?.usage ?? emptyNormalizedUsage();
    results.set(hold.attemptId, readings.get(hold.attemptId) ?? { ...usage, authoritative: false });
    if (hold.contact === "auxiliary") continue;
    // Both an admitted steer and an actual early call spend this step, not a retry.
    const steer = input.pendingInputs && pendingSteer(input.pendingInputs, hold.attemptId);
    if (steer || dispatched.has(hold.attemptId)) {
      if (steer) requiresFullReplay = true;
      interruptedAttemptId = hold.attemptId;
      currentStep = Math.max(currentStep, hold.contact.step);
      if (retry && retry.step <= currentStep) retry = undefined;
    } else if (hold.contact.step === currentStep + 1 && hold.contact.used > (retry?.used ?? 0)) {
      // A later reservation can predate admission. It counts against retry
      // limits but cannot replace an earlier, actually entered request.
      if (!input.modelAdmission || input.modelAdmission.attemptId === hold.attemptId)
        interruptedAttemptId = hold.attemptId;
      retry = { ...hold.contact, earliestMs: 0 };
    }
  }
  for (const [id, usage] of readings) if (!results.has(id)) results.set(id, usage);
  for (const usage of results.values()) if (usage) totalUsage = addNormalizedUsage(totalUsage, usage);
  const overflowAdopted = retry?.overflow && reported &&
    input.facts.some(f => f.type === "compaction_adopted" && f.version > reported.version);
  return { currentStep, requiresFullReplay, totalUsage, retry, lastAssistantText, overflowAdopted, interruptedAttemptId };
}
