import { createTempDir } from "@zhixing-ai/test-utils";
import { describe, expect, it } from "vitest";
import {
  createAgentEngine, FileTransactionalJournal, InMemoryBudgetLease, MemoryJournal, rootBudgetCoordStreamId,
  type JournalPort, type ModelPort,
} from "../durable.js";

const target = { provider: "fixture", endpoint: "local", authDomain: "fixture", model: "m", protocol: "openai-responses" };
const usage = { totalInputTokens: 3, uncachedInputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0,
  outputTokens: 2, authoritative: true };
const price = (rate: number) => ({ inputPerMillionMicros: rate, cacheReadPerMillionMicros: rate,
  cacheWritePerMillionMicros: rate, outputPerMillionMicros: rate });
const account = (leaseId: string) => ({ coordinationId: rootBudgetCoordStreamId(leaseId) });

function fixture(storage: () => JournalPort) {
  const calls: string[] = [];
  function run(budgetLease: InMemoryBudgetLease, rates?: number, opts: {
    pricingKnown?: boolean; actual?: number; meterFailed?: boolean; block?: () => Promise<void>;
  } = {}) {
    const modelPort: ModelPort = {
      canContinue: () => false, countInputTokensUpperBound: () => opts.meterFailed ? NaN : 3,
      async *stream({ attemptId }) {
        calls.push(attemptId);
        await opts.block?.();
        yield { type: "turn_end", stopReason: "end_turn", usage: { ...usage, costMicros: opts.actual } };
      },
    };
    return createAgentEngine({ journal: storage(), modelPort }).run({
      target, input: "test", maxOutputTokens: 2, governance: { budgetLease },
      ...(rates !== undefined && { pricing: price(rates) }), pricingKnown: opts.pricingKnown,
    });
  }
  return { calls, run };
}

describe("budget account ceilings across clients", () => {
  it.each(["memory", "forwarder", "file"])("charges the same account through a fresh %s client", async backend => {
    const memory = new MemoryJournal({ maxClosedRuns: 1, maxCompactedClosedRuns: 0 });
    const rootDir = backend === "file" ? await createTempDir("account") : undefined;
    const { calls, run } = fixture(() => rootDir ? new FileTransactionalJournal({ rootDir })
      : backend === "memory" ? memory : {
        isDurable: false, openRun: memory.openRun.bind(memory), read: memory.read.bind(memory),
        snapshot: memory.snapshot.bind(memory), append: memory.append.bind(memory), admitStart: memory.admitStart.bind(memory),
      });
    const first = new InMemoryBudgetLease({ leaseId: "shared", maxTotalTokens: 10 });
    expect((await run(first)).status).toBe("completed");
    const alias = (limits = {}) => new InMemoryBudgetLease({ leaseId: first.leaseId, ...limits });
    expect((await run(alias({ hardBudget: false }), undefined, { meterFailed: true })).error?.code)
      .toBe("token_upper_bound_unverifiable");
    expect((await run(alias({ hardBudget: false }))).status).toBe("completed");
    for (const terms of [{}, { hardBudget: false }, { maxTotalTokens: 500 }]) {
      expect((await run(alias(terms))).status).toBe("limit_exceeded");
    }
    expect(calls).toHaveLength(2);
    if (!rootDir) {
      expect(first.snapshot().consumedTokens).toBe(10);
      expect(memory.retainedRunCount).toBe(0);
      const doc = (await memory.snapshot(account(first.leaseId)))!.coordinationState!;
      expect(doc).toMatchObject({
        scopeCaps: { shared: { scopeId: "shared", hardBudget: true, maxTotalTokens: 10 } },
        attempts: {}, runs: {}, retiredByScopeId: { shared: { tokens: 10 } },
      });
    }
  }, 15_000);

  it.each([true, false])("keeps an unbounded generated account until its last live handle (hard=%s)", async hardBudget => {
    const memory = new MemoryJournal({ maxClosedRuns: 1, maxCompactedClosedRuns: 0 });
    const { calls, run } = fixture(() => memory);
    const first = new InMemoryBudgetLease({ hardBudget });
    expect((await run(first)).status).toBe("completed");
    expect(await memory.snapshot(account(first.leaseId))).toBeUndefined();
    const tight = new InMemoryBudgetLease({ leaseId: first.leaseId, maxTotalTokens: 5 });
    expect((await run(tight)).status).toBe("limit_exceeded");
    expect((await run(first)).status).toBe("limit_exceeded");
    for (const lease of [first, tight]) {
      expect(lease.snapshot()).toMatchObject({ consumedTokens: 5, reservedPendingTokens: 0 });
      expect(lease.getTrackedAttemptIds()).toEqual([]);
    }
    expect(memory.retainedRunCount).toBe(0);
    expect(calls).toHaveLength(1);
  });

  it("checks effective cost limits even when the alias declares only tokens", async () => {
    const memory = new MemoryJournal();
    const { calls, run } = fixture(() => memory);
    const first = new InMemoryBudgetLease({ leaseId: "meter", maxCostMicros: 5 });
    const alias = () => new InMemoryBudgetLease({ leaseId: first.leaseId, maxTotalTokens: 100 });
    expect((await run(first, 1e6)).status).toBe("completed");
    expect((await run(alias(), undefined, { actual: 5 })).error?.code).toBe("cost_upper_bound_unverifiable");
    expect((await run(alias(), 0, { pricingKnown: false })).error?.code).toBe("cost_upper_bound_unverifiable");
    expect((await run(alias(), 1e6)).status).toBe("limit_exceeded");
    expect((await run(alias(), 0)).status).toBe("completed");
    expect(first.snapshot()).toMatchObject({ consumedTokens: 10, consumedCostMicros: 5 });
    expect(calls).toHaveLength(2);
  });

  it("keeps a subtree ceiling separate from unrelated siblings and the unbounded root", async () => {
    const memory = new MemoryJournal();
    const { calls, run } = fixture(() => memory);
    const root = () => new InMemoryBudgetLease({ leaseId: "root" });
    const scope = (maxCostMicros?: number) => root().deriveChildLease({ childRunId: "team", maxCostMicros });
    expect((await run(scope(5), 1e6)).status).toBe("completed");
    expect((await run(scope().deriveChildLease({ childRunId: "worker" }))).error?.code)
      .toBe("cost_upper_bound_unverifiable");
    expect((await run(scope(50), 1e6)).status).toBe("limit_exceeded");
    expect((await run(root().deriveChildLease({ childRunId: "sibling" }))).status).toBe("completed");
    expect((await run(root())).status).toBe("completed");
    expect(calls).toHaveLength(3);
  });

  it("does not invent free usage when an in-flight unpriced account becomes cost limited", async () => {
    const memory = new MemoryJournal();
    const { calls, run } = fixture(() => memory);
    let started!: () => void, release!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    const first = new InMemoryBudgetLease({ hardBudget: false });
    const payment = run(first, undefined, { block: async () => { started(); await wait; } });
    const alias = () => new InMemoryBudgetLease({ leaseId: first.leaseId, maxCostMicros: 10 });
    await ready;
    try {
      expect((await run(alias(), 1e6)).error?.code).toBe("cost_upper_bound_unverifiable");
    } finally {
      release();
    }
    expect((await payment).status).toBe("completed");
    expect((await run(alias(), 1e6)).error?.code).toBe("cost_upper_bound_unverifiable");
    expect(calls).toHaveLength(1);
    expect(memory.retainedRunCount).toBe(0);
  });

  it("lets only one soft alias spend the final grant", async () => {
    const memory = new MemoryJournal();
    const { calls, run } = fixture(() => memory);
    const first = new InMemoryBudgetLease({ maxTotalTokens: 10 });
    await run(first);
    const results = await Promise.all([true, false].map(hardBudget =>
      run(new InMemoryBudgetLease({ leaseId: first.leaseId, hardBudget }))));
    expect(results.map(result => result.status).sort()).toEqual(["completed", "limit_exceeded"]);
    expect(calls).toHaveLength(2);
    expect(first.snapshot().consumedTokens).toBe(10);
    expect(memory.retainedRunCount).toBe(0);
  });
});
