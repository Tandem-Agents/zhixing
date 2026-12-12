import { expect, it } from "vitest";
import { createAgentEngine, InMemoryBudgetLease, MemoryJournal, type BudgetLease, type ModelPort, type ModelPricingRates } from "../index.js";

function gate() {
  let open!: () => void;
  const promise = new Promise<void>(resolve => { open = resolve; });
  return { open, promise };
}

const target = { provider: "fixture", endpoint: "local", protocol: "openai-responses", authDomain: "scope", model: "m" };

async function fixture(largerGrant = false) {
  const parentReady = gate(), finish = gate(), granting = gate(), confirm = gate();
  const account = new InMemoryBudgetLease({ hardBudget: false });
  const charges: string[] = [], revoked: string[] = [], sent: string[] = [];
  const journal = new MemoryJournal();
  const budgetLease: BudgetLease = {
    authorityId: "root", snapshot: () => account.snapshot(),
    async reserve(req) {
      charges.push(req.runId);
      if (req.runId !== "p" && largerGrant) {
        granting.open();
        await confirm.promise;
        const receipt = account.reserve({ ...req, estimatedInputTokens: 20 });
        return { ...receipt, revoke() {
          revoked.push(req.attemptId);
          account.releaseUndelivered(req.attemptId);
        } };
      }
      return account.reserve(req);
    },
    releaseUndelivered: id => account.releaseUndelivered(id),
    settle: input => account.settle(input),
  };
  const modelPort: ModelPort = {
    canContinue: () => false, countInputTokensUpperBound: () => 3,
    async *stream({ runId }) {
      sent.push(runId);
      if (runId === "p") { parentReady.open(); await finish.promise; }
      yield { type: "text_delta", text: "done" };
      yield { type: "turn_end", stopReason: "end_turn", usage: {
        totalInputTokens: 3, uncachedInputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0,
        outputTokens: 2, authoritative: true,
      } };
    },
  };
  const engine = createAgentEngine({ modelPort, journal });
  const parent = await engine.open("p", { target, input: "parent", maxOutputTokens: 2, governance: { budgetLease } }, "pi");
  await parentReady.promise;
  const spawn = (budgetSlice: { maxTotalTokens?: number; maxCostMicros?: number }, pricing?: ModelPricingRates) =>
    engine.spawnSubRun!("p", { runId: "c", input: "child", budgetSlice, pricing }, "ci");
  const close = () => { confirm.open(); finish.open(); return parent.waitForTerminal(); };
  return { account, charges, revoked, sent, journal, granting, confirm, spawn, close };
}

it("checks the actual external grant before sending and revokes the oversized reservation", async () => {
  const f = await fixture(true);
  try {
    const child = await f.spawn({ maxTotalTokens: 10 });
    await f.granting.promise;
    expect(f.sent).toEqual(["p"]);
    f.confirm.open();
    expect((await child.waitForTerminal()).status).toBe("limit_exceeded");
    expect(f.charges).toEqual(["p", "c"]);
    expect(f.revoked).toHaveLength(1);
    expect(f.sent).toEqual(["p"]);
  } finally { await f.close(); }
  expect(f.account.snapshot()).toMatchObject({ reservedPendingTokens: 0, consumedTokens: 5 });
});

it("uses the declared child cap even if the caller reuses the options object", async () => {
  const f = await fixture();
  try {
    const slice = { maxTotalTokens: 1 };
    const opening = f.spawn(slice);
    slice.maxTotalTokens = 100;
    const child = await opening;
    expect((await child.waitForTerminal()).status).toBe("limit_exceeded");
    expect((await child.getSnapshot())?.persistedSpec?.budgetSpec?.maxTotalTokens).toBe(1);
    expect(f.charges).toEqual(["p"]);
    expect(f.sent).toEqual(["p"]);
  } finally { await f.close(); }
});

it.each([{ maxTotalTokens: Number.NaN }, { maxCostMicros: -1 }])("rejects invalid slices before opening (%j)", async cap => {
  const f = await fixture();
  try {
    await expect(f.spawn(cap)).rejects.toThrow();
    expect(await f.journal.snapshot("c")).toBeUndefined();
    expect(f.charges).toEqual(["p"]);
    expect(f.sent).toEqual(["p"]);
  } finally { await f.close(); }
});

it.each([-1, 0])("distinguishes an invalid input rate from a free request (%i)", async inputPerMillionMicros => {
  const f = await fixture();
  try {
    const child = await f.spawn({ maxCostMicros: 6 }, {
      inputPerMillionMicros, cacheReadPerMillionMicros: 0, cacheWritePerMillionMicros: 0, outputPerMillionMicros: 0,
    });
    const result = await child.waitForTerminal();
    if (inputPerMillionMicros === 0) {
      expect(result.status).toBe("completed");
      expect(f.sent).toEqual(["p", "c"]);
      expect(f.account.snapshot().consumedCostMicros).toBe(0);
    } else {
      expect(result.error?.code).toBe("cost_upper_bound_unverifiable");
      expect(f.sent).toEqual(["p"]);
      expect(f.charges).toEqual(["p"]);
    }
  } finally { await f.close(); }
});
