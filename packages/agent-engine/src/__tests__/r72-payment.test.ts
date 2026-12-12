import { describe, expect, it } from "vitest";
import {
  createAgentEngine, InMemoryBudgetLease, MemoryJournal, rootBudgetCoordStreamId,
  type EngineToolSpec, type ModelPort,
} from "../durable.js";

const target = { provider: "fixture", endpoint: "local", protocol: "openai-responses", authDomain: "test", model: "m" };
const usage = { totalInputTokens: 3, uncachedInputTokens: 2, cacheReadTokens: 1, cacheWriteTokens: 0,
  outputTokens: 2, authoritative: true };
const pricing = { inputPerMillionMicros: 2e6, cacheReadPerMillionMicros: 1e6,
  cacheWritePerMillionMicros: 2e6, outputPerMillionMicros: 3e6 };
const spec = { target, input: "start", maxOutputTokens: 2, pricing };

function delegate(slice: boolean): EngineToolSpec {
  return { name: "delegate", version: "1", schema: { type: "object" }, executionMode: "foreground",
    effectClass: "pure_read", execute: async () => ({ kind: "delegate", input: "child", allowedTools: [],
      ...(slice ? { budgetSlice: { maxTotalTokens: 10 } } : {}) }) };
}

function fixture(journal?: MemoryJournal, missingUsage = false) {
  const calls: string[] = [];
  const modelPort: ModelPort = {
    canContinue: () => false, countInputTokensUpperBound: () => 3,
    async *stream(req) {
      const first = req.tools.length > 0 && !calls.includes(req.runId);
      calls.push(req.runId);
      if (first) {
        const call = { sourceIndex: 0, providerCallId: "k" };
        yield { type: "tool_call_start", ...call, name: "delegate" };
        yield { type: "tool_call_delta", ...call, argsFragment: "{}" };
        yield { type: "tool_call_end", ...call };
      } else {
        yield { type: "text_delta", text: "done" };
      }
      yield { type: "turn_end", stopReason: first ? "tool_use" : "end_turn", usage: missingUsage ? undefined : usage };
    },
  };
  return { calls, engine: createAgentEngine({ journal, maxRetainedClosedRuns: 1, modelPort }) };
}

describe("retiring anonymous payments", () => {
  for (const shared of [false, true]) for (const slice of [false, true]) {
    it.each(["default", "soft", "hard"])(`returns the slot and keeps actuals (shared=${shared}, slice=${slice}, %s)`, async mode => {
      const journal = shared ? new MemoryJournal({ maxClosedRuns: 1, maxCompactedClosedRuns: 0 }) : undefined;
      const { engine, calls } = fixture(journal);
      const lease = mode === "default" ? undefined : new InMemoryBudgetLease(
        mode === "hard" ? { maxTotalTokens: 60 } : { hardBudget: false });
      for (let n = 1; n <= 3; n++) {
        const terminal = await engine.run({ ...spec, tools: [delegate(slice)], governance: { budgetLease: lease } });
        expect(terminal.status).toBe("completed");
        expect(terminal.settlements.map(s => s.status)).toEqual(["ok"]);
        expect(calls).toHaveLength(n * 3);
        if (journal) expect(journal.retainedRunCount).toBe(0);
        if (lease) {
          expect(lease.getTrackedAttemptIds()).toEqual([]);
          expect(lease.snapshot()).toMatchObject({ consumedTokens: n * 15, consumedCostMicros: n * 33 });
        }
      }
    });
  }

  it.each(["mixed", "hard", "named"])("keeps the balance through soft payments and a hard rebind (%s)", async mode => {
    const journal = new MemoryJournal();
    const { engine, calls } = fixture(journal);
    const lease = new InMemoryBudgetLease(mode === "hard" ? { maxTotalTokens: 20 } :
      { hardBudget: false, leaseId: mode === "named" ? "soft" : undefined });
    await engine.run({ ...spec, tools: [delegate(mode === "mixed")], governance: { budgetLease: lease } });
    const soft = mode === "mixed" ? lease : new InMemoryBudgetLease({ leaseId: lease.leaseId, hardBudget: false });
    expect((await engine.run({ ...spec, governance: { budgetLease: soft } })).status).toBe("completed");
    expect(soft.snapshot()).toMatchObject({ consumedTokens: 20, consumedCostMicros: 44 });
    const alias = new InMemoryBudgetLease({ leaseId: lease.leaseId, maxTotalTokens: 20 });
    expect((await engine.run({ ...spec, governance: { budgetLease: alias } })).status).toBe("limit_exceeded");
    expect(calls).toHaveLength(4);
    expect(alias.snapshot()).toMatchObject({ consumedTokens: 20, consumedCostMicros: 44 });
    const doc = (await journal.snapshot({ coordinationId: rootBudgetCoordStreamId(lease.leaseId) }))?.coordinationState;
    expect(doc?.retiredByScopeId).toEqual({ [lease.leaseId]: { tokens: 20, costMicros: 44 } });
    expect(doc?.attempts).toEqual({});
    expect(doc?.runs).toEqual({});
    expect(journal.retainedRunCount).toBe(0);
  });

  it("keeps the entire tree when a projected settlement has no actual local payment", async () => {
    const journal = new MemoryJournal();
    const { engine } = fixture(journal);
    const lease = new InMemoryBudgetLease({ hardBudget: false });
    const settle = lease.settle.bind(lease);
    let omit = true;
    lease.settle = input => {
      if (!omit) settle(input);
      omit = false;
    };
    await engine.run({ ...spec, tools: [delegate(true)], governance: { budgetLease: lease } });
    expect(journal.retainedRunCount).toBe(2);
    expect(lease.snapshot()).toMatchObject({ consumedTokens: 10, reservedPendingTokens: 5 });
    expect(lease.getTrackedAttemptIds()).toHaveLength(3);
  });

  it("protects a caller's unbounded lease when usage is unknown", async () => {
    const journal = new MemoryJournal();
    const { engine } = fixture(journal, true);
    const lease = new InMemoryBudgetLease({ hardBudget: false });
    await engine.run({ ...spec, governance: { budgetLease: lease } });
    expect(journal.retainedRunCount).toBe(1);
    expect(lease.snapshot().reservedPendingTokens).toBe(5);
    expect(lease.getTrackedAttemptIds()).toHaveLength(1);
  });
});
