import { expect, it } from "vitest";
import { createAgentEngine, InMemoryBudgetLease, MemoryJournal } from "../index.js";

it.each(["maxTotalTokens", "maxCostMicros"] as const)(
  "binds each declared scope on open, ignoring balances and generated identifiers (%s)", async metric => {
    let calls = 0;
    const journal = new MemoryJournal();
    const engine = createAgentEngine({ journal, modelPort: {
      canContinue: () => false, countInputTokensUpperBound: () => 3,
      async *stream() {
        calls++;
        yield { type: "text_delta", text: "done" };
        yield { type: "turn_end", stopReason: "end_turn", usage: {
          totalInputTokens: 3, uncachedInputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0,
          outputTokens: 2, costMicros: 5, authoritative: true,
        } };
      },
    } });
    const lease = (rootId?: string, teamId = "team", hard = false, reference = 7, cap = 10) => {
      const root = new InMemoryBudgetLease({ leaseId: rootId, [metric]: reference, hardBudget: hard });
      return root.deriveChildLease({ childRunId: teamId, maxTotalTokens: 20 })
        .deriveChildLease({ childRunId: "worker", maxTotalTokens: cap });
    };
    const open = (id: string, budgetLease: InMemoryBudgetLease) => engine.open(id, {
      target: { provider: "fixture", model: "m", endpoint: "local", protocol: "openai-responses", authDomain: "scope" },
      maxOutputTokens: 2, input: "go", governance: { budgetLease },
    }, "same");
    const initial = lease("pool");
    const first = await open("r", initial);
    expect((await first.waitForTerminal()).status).toBe("completed");
    expect(initial.snapshot().consumedTokens).toBe(5);
    expect(journal.pruneClosedRuns(0)).toBe(1);
    for (const same of [initial, lease("pool")]) {
      expect((await open("r", same)).created).toBe(false);
    }
    for (const changed of [
      lease("other"), lease(), lease("pool", "other"), lease("pool", "team", true),
      lease("pool", "team", false, 8), lease("pool", "team", false, 7, 11),
    ]) {
      await expect(open("r", changed)).rejects.toMatchObject({ code: "idempotency_conflict" });
    }
    const generated = await open("generated", lease());
    expect((await generated.waitForTerminal()).status).toBe("completed");
    expect((await open("generated", lease())).created).toBe(false);
    await expect(open("generated", lease("pool"))).rejects.toMatchObject({ code: "idempotency_conflict" });
    expect(calls).toBe(2);
  },
);
