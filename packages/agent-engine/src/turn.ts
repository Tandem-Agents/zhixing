import {
  emptyNormalizedUsage, type AssistantTurnItem, type DurableInFlightTurnState, type DurableParkedRunState,
  type DurablePendingTerminalAfterTurn, type DurableTurnHeader, type EngineToolSpec, type JournalRecord, type ToolSettlementItem,
  type ToolCallItem, type UnconfirmedEffectRecord, type UsageLimitCode,
} from "./contracts.js";
import { permitsTurnCalls } from "./attempt-actions.js";
import type { ActiveRunContext } from "./durable-control-plane.js";
import { JournalOperationFailure } from "./journal-state-reducer.js";
import type { CausalToolScheduler, StepScheduleOutcome } from "./scheduler.js";
import { readWhileActive } from "./stream-consumer.js";
import { prepareToolOutput } from "./tool-output.js";

export interface TurnProgress {
  readonly turn?: DurableTurnHeader;
  readonly outcome: Omit<StepScheduleOutcome, "toolCalls">;
  readonly catalogByName?: ReadonlyMap<string, EngineToolSpec>;
  readonly extraEntries?: readonly JournalRecord["entry"][];
  readonly consumedCommandIds?: readonly string[];
  readonly clearParkedState?: boolean;
}

/** Both producers submit the recorded turn, never a locally inferred success flag. */
export function finishCalls(
  scheduler: CausalToolScheduler,
  turn: DurableTurnHeader | undefined,
  stop?: UsageLimitCode | "dispatch_failed",
): Promise<StepScheduleOutcome> {
  const blocked = stop ?? (turn?.hardBudgetExceededAfterSettle ? "budget_exceeded" : undefined);
  return scheduler.finalizeStep(!blocked && (!turn || permitsTurnCalls(turn)), blocked);
}

export function decideTurn(
  { turn, outcome }: Pick<TurnProgress, "turn" | "outcome">,
  durable: boolean,
  budgetExceeded: boolean,
): { readonly action: "park"; readonly checkpoint: DurableParkedRunState }
  | { readonly action: "pair"; readonly pending?: DurablePendingTerminalAfterTurn } {
  const { fatalDispatchError: failure, durabilityRequired } = outcome;
  if (failure !== undefined) return { action: "pair", pending: {
    reason: "failed_after_turn",
    errorMessage: failure instanceof Error ? failure.message : String(failure),
    ...(failure instanceof JournalOperationFailure ? { errorCode: "journal_error" } : {}),
  } };
  if (durabilityRequired) return { action: "pair", pending: { reason: "durability_required", durabilityRequired } };
  if (outcome.terminateAfterCallTriggered) return { action: "pair", pending: {
    reason: "terminate_after_call", ...(outcome.terminateCallFailed ? { terminateCallFailed: true } : {}),
  } };
  if (turn && durable && (outcome.parkedApprovals?.length || outcome.parkedExternalJobs?.length)) {
    return { action: "park", checkpoint: parkedTurn(turn, outcome) };
  }
  if (turn?.hardBudgetExceededAfterSettle || outcome.hardBudgetExceeded || budgetExceeded) {
    return { action: "pair", pending: { reason: "hard_budget_exceeded" } };
  }
  if (turn && turn.stopReason !== "interrupted") {
    if (turn.isConvergenceStep) return { action: "pair", pending: { reason: "convergence_step" } };
    if (!turn.assistantBlocks.some(block => block.type === "tool_call")) {
      return { action: "pair", pending: { reason: "natural_end_turn" } };
    }
  }
  return { action: "pair" };
}

/** A tighter claim can change why a run must stop, even after its turn
 * was paired. Keep failures and hard limits; neither can be relaxed. */
export function applyUsageLimit(
  pending: DurablePendingTerminalAfterTurn | undefined, limit?: UsageLimitCode,
): DurablePendingTerminalAfterTurn | undefined {
  if (!limit || pending?.reason === "failed_after_turn" || pending?.reason === "durability_required" ||
      pending?.reason === "hard_budget_exceeded" || pending?.reason === "budget_exceeded" ||
      pending?.terminateCallFailed) return pending;
  return { reason: limit };
}

export function assistantItem(turn: DurableTurnHeader, seq: number): AssistantTurnItem {
  return {
    kind: "assistant_turn", seq, attemptId: turn.attemptId, origin: turn.origin,
    blocks: turn.assistantBlocks, stopReason: turn.stopReason,
    ...(turn.usage ? { usage: turn.usage } : {}),
    ...(turn.continuationToken ? { continuationToken: turn.continuationToken } : {}),
  };
}

/** A completed tool is observable before its siblings. Keep the result with
 * its writer proof when possible. Pairing later consumes no extra event. */
export function completionEntries(
  ctx: ActiveRunContext, entries: readonly JournalRecord["entry"][], ready?: ToolSettlementItem,
): JournalRecord["entry"][] {
  const out: JournalRecord["entry"][] = [];
  const notify = (result: ToolSettlementItem) => {
    const sent = ctx.reportedCalls ??= new Set();
    if (sent.has(result.callKey)) return;
    sent.add(result.callKey);
    out.push({ kind: "fact", event: {
      channel: "fact", runId: ctx.runId, version: 0, seq: ctx.commitChannel.nextSeq(),
      type: "tool_settled", settlement: { ...result, seq: 0 }, atMs: Date.now(),
    } });
  };
  for (const entry of entries) {
    if (entry.kind === "fact" && entry.event.type === "tool_settled") {
      notify(entry.event.settlement);
      continue;
    }
    out.push(entry);
    if (entry.kind === "writer_state_update" && entry.settledSnapshot &&
        entry.settledSnapshot.spillStatus !== "spill_incomplete") notify(entry.settledSnapshot);
    if (entry.kind === "canonical" && entry.item.kind === "tool_settlement") notify(entry.item);
  }
  if (ready) notify(ready);
  return out;
}

export function recordToolOutcome(
  ctx: ActiveRunContext, entries: readonly JournalRecord["entry"][], ready?: ToolSettlementItem,
) {
  const batch = completionEntries(ctx, entries, ready);
  if (batch.length) return ctx.commitChannel.commitWriterOutcome(batch);
}

/** The model gets every pair in declaration order, independent of completion order. */
export function pairedTurnEntries(
  turn: DurableTurnHeader, settlements: readonly ToolSettlementItem[], firstSeq: number,
): JournalRecord["entry"][] {
  const entries: JournalRecord["entry"][] = [{ kind: "canonical", item: assistantItem(turn, firstSeq) }];
  for (const result of settlements) entries.push({ kind: "canonical", item: { ...result, seq: ++firstSeq } });
  return entries;
}

export function parkedTurn(turn: DurableTurnHeader, outcome: TurnProgress["outcome"]): DurableParkedRunState {
  return {
    step: turn.step, attemptId: turn.attemptId, lastAssistantText: turn.lastAssistantText,
    ...(turn.requiresFullReplay !== undefined ? { requiresFullReplay: turn.requiresFullReplay } : {}),
    origin: turn.origin, stopReason: turn.stopReason, assistantBlocks: turn.assistantBlocks,
    ...(turn.usage ? { usage: turn.usage } : {}),
    ...(turn.continuationToken ? { continuationToken: turn.continuationToken } : {}),
    ...(turn.isConvergenceStep ? { isConvergenceStep: true } : {}),
    ...(turn.hardBudgetExceededAfterSettle ? { hardBudgetExceededAfterSettle: true } : {}),
    ...(turn.stepToolSnapshots ? { stepToolSnapshots: turn.stepToolSnapshots } : {}),
    completedSettlements: outcome.settlements, unconfirmedEffects: outcome.unconfirmedEffects,
    pendingApprovals: outcome.parkedApprovals ?? [], pendingExternalJobs: outcome.parkedExternalJobs ?? [],
    deferredCalls: outcome.deferredCalls ?? [],
  };
}

/** Reuse durable results exactly. Only a newly synthesized failure needs an inline limit. */
export function failurePairs(
  turn: DurableTurnHeader,
  known: (key: string) => ToolSettlementItem | undefined,
  missing: (call: ToolCallItem) => ToolSettlementItem,
): ToolSettlementItem[] {
  return turn.assistantBlocks.filter((b): b is ToolCallItem => b.type === "tool_call")
    .sort((a, b) => a.sourceIndex - b.sourceIndex)
    .map(call => known(call.callKey) ?? prepareToolOutput(missing(call),
      call.maxOutputBytes ?? turn.stepToolSnapshots?.[call.name]?.maxOutputBytes).snapshot);
}

export function turnFailure(
  turn: DurableTurnHeader, failure: unknown,
  known: (key: string) => ToolSettlementItem | undefined, unconfirmedEffects: readonly UnconfirmedEffectRecord[],
  dispatched?: (key: string) => boolean,
): TurnProgress {
  const { usage } = turn;
  const settlements = failurePairs(turn, known, call => ({
    kind: "tool_settlement", seq: 0, callKey: call.callKey, providerCallId: call.providerCallId,
    toolName: call.name, ...(call.isMetaWrapper ? { isMetaWrapper: true } : {}),
    status: "cancelled", isError: true,
    ...(dispatched?.(call.callKey) ? {
      content: [{ type: "text" as const, text: "No confirmed result was available for the dispatched call." }],
    } : {
      notStartedReason: turn.stopReason === "interrupted" ? "truncated_before_turn_end" : "dispatch_failed",
      content: [{ type: "text" as const, text: "Tool call was not executed because the turn could not proceed." }],
    }),
  }));
  return {
    turn: { ...turn, usage: usage ?? { ...emptyNormalizedUsage(), authoritative: false } },
    outcome: { settlements, unconfirmedEffects, terminateAfterCallTriggered: false, terminateCallFailed: false,
      fatalDispatchError: failure },
  };
}

/** Only an uncommitted text-only turn can acquire a repair. Its new tail isn't covered by the provider response. */
export async function unlockTurn(
  ctx: ActiveRunContext, turn: DurableInFlightTurnState,
  catalog: ReadonlyMap<string, EngineToolSpec>, scheduler: () => CausalToolScheduler,
  prepare: <T>(work: () => Promise<T>) => Promise<T>,
): Promise<DurableInFlightTurnState | TurnProgress> {
  const stopped = () => ctx.abortController.signal.aborted || ctx.cancelAccepted || ctx.deadlineExceeded;
  if (turn.mutationsUnlocked || !turn.budgetSettled || !permitsTurnCalls(turn) || stopped()) return turn;
  if (turn.assistantBlocks.some(b => b.type === "tool_call")) return { ...turn, mutationsUnlocked: true };
  const text = turn.turnText;
  const transform = ctx.spec.contextTransform;
  if (!text || !transform?.afterTextOnlyTurn) return turn;
  try {
    const repaired = await prepare(() => readWhileActive(ctx.abortController.signal, () => transform.afterTextOnlyTurn?.({
      step: turn.step, text, target: ctx.spec.target, allowedToolNames: new Set(catalog.keys()),
    })));
    if (stopped() || !repaired?.length) return turn;
    const queue = scheduler();
    for (const [index, proposal] of repaired.entries()) {
      const id = `repaired_${turn.step}_${index}`;
      queue.onToolCallStart(index, id, proposal.name, { repairedFromText: true });
      queue.onToolCallDelta(index, id, JSON.stringify(proposal.args));
      await queue.onToolCallEnd(index, id);
    }
    const { toolCalls, invalidCallErrors } = queue.closeCalls();
    const { continuationToken: _token, ...original } = turn;
    return {
      ...original, assistantBlocks: [...turn.assistantBlocks, ...toolCalls], mutationsUnlocked: !stopped(),
      ...(Object.keys(invalidCallErrors).length ? { invalidCallErrors } : {}),
    };
  } catch (error) {
    // Repaired proposals cannot start until finalizeStep. Discard the
    // uncommitted proposals but always finish the underlying model turn.
    return turnFailure(turn, stopped() ? undefined : error ?? new Error("Text repair failed"), () => undefined, []);
  }
}
