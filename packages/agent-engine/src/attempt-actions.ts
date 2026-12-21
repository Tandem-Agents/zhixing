import { isCompleteTurn, type DurableTurnHeader, type ToolActivity, type ToolCallItem, type ToolEffectClass, type ToolSettlementItem } from "./contracts.js";

/** Decide from the original finish reason before treating a proposal as a completed turn. */
export function permitsTurnCalls(turn: DurableTurnHeader): boolean {
  return isCompleteTurn(turn.stopReason, turn.assistantBlocks) && !turn.isConvergenceStep && !turn.hardBudgetExceededAfterSettle;
}

export function requiresClosedTurn(effect: ToolEffectClass | undefined, wrapper?: boolean) {
  return effect !== "pure_read" || wrapper === true;
}

/** An intent alone proves neither that a tool started nor that it was skipped. */
export function priorToolActivity(settlements: readonly ToolSettlementItem[]): ToolActivity {
  let activity: ToolActivity = "none";
  for (const result of settlements) {
    if (result.executionStarted) return "started";
    if (result.executionStarted === null || !result.notStartedReason) activity = "unknown";
  }
  return activity;
}

/** A restored call and a live call have the same pre-admission obligations. */
export function decideCall(input: {
  readonly call: ToolCallItem;
  readonly effectClass: ToolEffectClass;
  readonly complete: boolean;
  readonly predecessor: boolean;
  readonly needsTarget?: boolean;
  readonly prior?: ToolSettlementItem;
}) {
  if (input.prior) return { action: "settled", result: input.prior } as const;
  const { call } = input;
  if (!input.complete && call.repairedFromText) return { action: "wait" } as const;
  if (!input.complete && (requiresClosedTurn(input.effectClass, call.isMetaWrapper) || call.release === "after_turn"))
    return input.needsTarget ? { action: "preview" } as const : { action: "wait" } as const;
  if (input.needsTarget) return { action: "locate" } as const;
  if (input.predecessor) return { action: "wait" } as const;
  return { action: "admit", callKey: call.callKey } as const;
}
