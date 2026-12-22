import { expect, it } from "vitest";
import { createTempDir } from "@zhixing-ai/test-utils";
import { createAgentEngine, FileTransactionalJournal, MemoryJournal, type BudgetLease,
  type FactEvent, type JournalPort, type ModelPort } from "../durable.js";
import { emptyNormalizedUsage, type PersistedBudgetIntentRecord } from "../contracts.js";
import { decideAttempt, paymentAction, paymentReceipt, projectAttempts } from "../attempt-state.js";

const hold: PersistedBudgetIntentRecord = {
  attemptId: "id", writerEpoch: 1, estimatedInputTokens: 1, effectiveMaxOutputTokens: 3, reservedTokens: 4,
  status: "reserved", undelivered: false, contact: { step: 1, used: 1 },
};
const stream = {
  contact: "received" as const, receivedTurnEnd: false,
  turnText: "", assistantBlocks: [], stopReason: "incomplete" as const,
  streamErrorFrame: { type: "stream_error" as const, error: Error("capacity"), retryable: true, retryAfterMs: 200 },
};
const request = {
  step: 1, retryIndex: 0, nowMs: 100, retryBaseDelayMs: 1, retryMaxDelayMs: 2000, maxModelRetriesPerStep: 2, cancelled: false,
  canRepairOverflow: false, repaired: false, hasCalls: false,
  fullReplay: false, usedContinuationToken: false, stream,
};

it("separates attempt outcome, held amount and payer acknowledgement", () => {
  expect(paymentAction({ ...hold, undelivered: true })).toBe("withdraw");
  expect(paymentAction({ ...hold, status: "released" })).toBe("none");
  expect(paymentAction(hold)).toBe("pay");
  expect(paymentAction({ ...hold, contact: undefined })).toBe("none");
  expect(paymentAction({ ...hold, status: "settled" })).toBe("none");
  expect(paymentAction({ ...hold, status: "settled", paymentPending: true })).toBe("pay");
  expect(paymentAction({ ...hold, conservativeSettled: true, paymentPending: true })).toBe("pay");
  const partial = { ...hold, actualCostMicros: 2 };
  const retained = { ...partial, kind: "budget_intent" as const, conservativeSettled: true };
  expect(paymentReceipt({ ...partial, paymentPending: true }, retained)).toBe("outstanding");
  expect(paymentReceipt({ ...partial, paymentPending: true }, { ...retained, actualCostMicros: 0 })).toBeUndefined();
  const paid = { ...hold, status: "settled" as const, actualTokens: 3, actualCostMicros: 5 };
  const pending = { ...paid, paymentPending: true as const };
  const receipt = { ...paid, kind: "budget_intent" as const };
  expect(paymentReceipt(pending, receipt)).toBe("outstanding");
  expect(paymentReceipt(paid, receipt)).toBe("confirmed");
  for (const other of [{ writerEpoch: 2 }, { attemptId: "other" }, { actualTokens: 2 }, { actualCostMicros: 3 },
    { status: "released" as const }, { paymentPending: true as const }]) {
    expect(paymentReceipt(pending, { ...receipt, ...other })).toBeUndefined();
  }
});

it("records one retry decision, respecting intervening tools, steering and the original deadline", () => {
  expect(decideAttempt(request).retry).toMatchObject({
    earliestMs: 300, backoff: { maxRetries: 2, maxDelayMs: 2000, delayMs: 200 },
  });
  for (const [change, stopped] of [
    [{ retryIndex: 2 }, "exhausted"], [{ deadlineAtMs: 300 }, "deadline"], [{ retryMaxDelayMs: 100 }, "delay_limit"],
  ] as const) {
    const { retry } = decideAttempt({ ...request, ...change });
    expect(retry?.backoff).toMatchObject({ stopped });
    expect(retry?.earliestMs).toBeUndefined();
  }
  for (const change of [{ cancelled: true }, { hasCalls: true }, { preemptedBy: "change" }])
    expect(decideAttempt({ ...request, ...change }).retry?.backoff).toBeUndefined();
  const repair = decideAttempt({ ...request, canRepairOverflow: true, stream: {
    ...stream, streamErrorFrame: { ...stream.streamErrorFrame, contextOverflow: true },
  } }).retry;
  expect(repair?.earliestMs).toBeDefined();
  expect(repair?.backoff).toBeUndefined();
  expect(decideAttempt({ ...request, hasCalls: true }).retry?.earliestMs).toBeUndefined();
  expect(decideAttempt({ ...request, preemptedBy: "change" }).retry).toEqual({ step: 1, used: 1, preemptedBy: "change" });
  for (const contact of ["unstarted", "undelivered", "started", "received"] as const) {
    expect(decideAttempt({ ...request, stream: { ...stream, contact } }).disposition)
      .toBe(contact === "started" || contact === "received" ? "pay" : "withdraw");
  }
});

it.each(["direct", "hot", "compact", "cancel", "refused"] as const)(
  "replays one backoff decision and only a confirmed successful step (%s)", async mode => {
    const rootDir = mode === "compact" ? await createTempDir("attempt-observer") : undefined;
    const journal: JournalPort = rootDir ? new FileTransactionalJournal({ rootDir }) : new MemoryJournal();
    const calls: string[] = [];
    let signal!: () => void, release!: () => void;
    const atPayer = new Promise<void>(resolve => { signal = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    const modelPort: ModelPort = {
      canContinue: () => false, countInputTokensUpperBound: () => 2,
      async *stream(input) {
        const usage = { ...emptyNormalizedUsage(), totalInputTokens: 2, uncachedInputTokens: 2, outputTokens: 1 };
        if (calls.push(input.attemptId) === 1) {
          yield { type: "stream_error", error: Error("slow down"), category: "rate_limit",
            retryable: true, status: 429, retryAfterMs: 15, usage };
        } else yield { type: "turn_end", stopReason: "end_turn", usage };
      },
    };
    let first = true;
    const budgetLease: BudgetLease = {
      authorityId: "payer",
      reserve() { return { granted: true, reservedTokens: 4 }; },
      async settle() {
        if (!first) return;
        first = false;
        signal();
        await wait;
        if (mode === "refused") throw Error("payment not acknowledged");
      },
      releaseUndelivered() {},
      snapshot: () => ({ hardBudget: false, consumedTokens: 0, reservedPendingTokens: 0,
        consumedCostMicros: 0, reservedPendingCostMicros: 0 }),
    };
    const initial = createAgentEngine({ modelPort, journal });
    const governance = { budgetLease };
    const handle = await initial.open("r", {
      target: { provider: "test", endpoint: "local", model: "m", authDomain: "test", protocol: "test" },
      input: "start", maxOutputTokens: 2, governance, limits: { maxModelRetriesPerStep: 1, retryMaxDelayMs: 50 },
    }, "input");
    let reader = initial, latest = handle;
    try {
      await atPayer;
      if (mode === "hot") latest = await initial.resume("r", { writerEpoch: 2 });
      if (rootDir) {
        await journal.compactRun!("r");
        reader = createAgentEngine({ journal: new FileTransactionalJournal({ rootDir }), modelPort });
        latest = await reader.resume("r", { governance });
      }
      if (mode === "cancel") await initial.submit("r", "cancel", { type: "cancel" });
    } finally { release(); }
    const result = await latest.waitForTerminal();
    const success = mode !== "cancel" && mode !== "refused";
    expect(result.status).toBe(success ? "completed" : mode === "cancel" ? "cancelled" : "failed");
    if (mode === "refused") {
      reader = createAgentEngine({ journal, modelPort });
      expect(await (await reader.resume("r", { governance })).waitForTerminal()).toEqual(result);
    }
    expect(calls).toHaveLength(success ? 2 : 1);
    const outcomes: Extract<FactEvent, { type: "budget_updated" }>[] = [];
    for await (const { event } of reader.observe("r", 0))
      if (event.type === "budget_updated" && event.attemptId) outcomes.push(event);
    expect(outcomes.map(f => f.attemptId)).toEqual(calls);
    expect(outcomes[0]).toMatchObject({ completedStep: 0, retry: { step: 1, used: 1,
      backoff: { maxRetries: 1, maxDelayMs: 50, delayMs: 15 },
      failure: { error: { details: { category: "rate_limit", status: 429 } } } } });
    if (success) {
      expect(outcomes[1]?.completedStep).toBe(1);
      expect(outcomes[1]?.retry).toBeUndefined();
    }
    await handle.waitForTerminal();
  }, 12000);

it("restores an interrupted attempt from its record without counting its pairs or a late payment twice", () => {
  const usage = { ...emptyNormalizedUsage(), outputTokens: 3, authoritative: false };
  const facts = [{
    channel: "fact" as const, type: "budget_updated" as const, version: 2, runId: "r", seq: 2, attemptId: "id",
    retry: { step: 1, used: 1, preemptedBy: "steer" }, completedStep: 1, requiresFullReplay: true, usageDelta: usage,
    snapshot: { hardBudget: false, consumedTokens: 3, consumedCostMicros: 0, reservedPendingTokens: 0, reservedPendingCostMicros: 0 },
  }];
  const turn = {
    kind: "assistant_turn" as const, seq: 3, attemptId: "id", stopReason: "interrupted" as const,
    blocks: [], usage, origin: { provider: "local", authDomain: "test", protocol: "script", endpoint: "test", model: "test" },
  };
  for (const items of [[], [turn]]) {
    expect(projectAttempts({ items, facts, holds: [hold] })).toMatchObject({
      currentStep: 1, requiresFullReplay: true, totalUsage: usage,
    });
  }
  expect(projectAttempts({ items: [turn], facts: [], holds: [hold] }).currentStep).toBe(0);
});
