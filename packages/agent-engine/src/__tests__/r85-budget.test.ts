import { createTempDir } from "@zhixing-ai/test-utils";
import { expect, it, vi } from "vitest";
import {
  createAgentEngine, DefaultPolicyGate, FileTransactionalJournal, InMemoryBudgetLease, MemoryJournal, rootBudgetCoordStreamId,
  SharedBudgetLineageCoordinator, type EngineToolSpec, type ModelPort,
} from "../durable.js";

const target = { provider: "fixture", endpoint: "local", model: "m", authDomain: "fixture", protocol: "openai-responses" };
const usage = { totalInputTokens: 3, uncachedInputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0,
  outputTokens: 2, authoritative: true };
const pricing = { inputPerMillionMicros: 1e6, outputPerMillionMicros: 1e6,
  cacheReadPerMillionMicros: 1e6, cacheWritePerMillionMicros: 1e6 };
const spec = { target, input: "work", maxOutputTokens: 2, pricing };
const request = { runId: "r", attemptId: "attempt", estimatedInputTokens: 3,
  effectiveMaxOutputTokens: 2, pricing, pricingKnown: true };
const address = { coordinationId: rootBudgetCoordStreamId("pool") };

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { open, wait };
}

it.each([
  { hardBudget: true, costMicros: 5, allowed: true },
  { hardBudget: false, costMicros: 5, allowed: true },
  { hardBudget: true, costMicros: 8, allowed: false },
  { hardBudget: false, costMicros: 8, allowed: false },
])("checks the committed balance after payment (hard=$hardBudget, price=$costMicros)", async ({
  hardBudget, costMicros, allowed,
}) => {
  const journal = new MemoryJournal(), writes: string[] = [], sent: string[] = [];
  const tool: EngineToolSpec = { name: "save", version: "1", schema: { type: "object" },
    async execute() { writes.push("save"); return "ok"; } };
  const run = async (runId: string, budgetLease: InMemoryBudgetLease) => {
    const engine = createAgentEngine({ journal, modelPort: {
      canContinue: () => false, countInputTokensUpperBound: () => 3,
      async *stream() {
        sent.push(runId);
        if (runId === "first") { yield { type: "turn_end", stopReason: "end_turn", usage }; return; }
        const call = { sourceIndex: 0, providerCallId: "key" };
        yield { type: "tool_call_start", ...call, name: "save" };
        yield { type: "tool_call_delta", ...call, argsFragment: "{}" };
        yield { type: "tool_call_end", ...call };
        yield { type: "turn_end", stopReason: "tool_use", usage: { ...usage, costMicros } };
      },
    } });
    return (await engine.open(runId, { ...spec, tools: [tool], governance: { budgetLease } }, runId)).waitForTerminal();
  };
  const root = { leaseId: "pool", maxCostMicros: 10 };
  expect((await run("first", new InMemoryBudgetLease(root))).status).toBe("completed");
  const result = await run("second", new InMemoryBudgetLease({ ...root, hardBudget }));
  expect(sent).toEqual(["first", "second"]);
  expect(writes).toEqual(allowed ? ["save"] : []);
  expect(result.status).toBe("limit_exceeded");
  expect(result.settlements).toHaveLength(1);
  expect(result.settlements[0]?.status).toBe(allowed ? "ok" : "cancelled");
});

it("rechecks an already queued write when a different engine pays above its reservation", async () => {
  const journal = new MemoryJournal(), ready = gate(), release = gate();
  const admit = journal.admitStart.bind(journal);
  journal.admitStart = async (req, begin) => {
    if (req.kind === "tool") { ready.open(); await release.wait; }
    return admit(req, begin);
  };
  let writes = 0;
  const tool: EngineToolSpec = { name: "save", schema: { type: "object" }, async execute() { writes++; return "ok"; } };
  const open = (id: string) => createAgentEngine({ journal, modelPort: {
    canContinue: () => false, countInputTokensUpperBound: () => 3,
    async *stream() {
      if (id === "queued") {
        const call = { sourceIndex: 0, providerCallId: "save" };
        yield { type: "tool_call_start", ...call, name: "save" };
        yield { type: "tool_call_delta", ...call, argsFragment: "{}" };
        yield { type: "tool_call_end", ...call };
      }
      yield { type: "turn_end", stopReason: id === "queued" ? "tool_use" : "end_turn",
        usage: { ...usage, costMicros: id === "queued" ? 5 : 8 } };
    },
  } }).open(id, { ...spec, tools: [tool], governance: {
    budgetLease: new InMemoryBudgetLease({ leaseId: "pool", maxCostMicros: 10 }),
  } }, id);
  const queued = await open("queued");
  try {
    await ready.wait;
    expect((await (await open("peer")).waitForTerminal()).status).toBe("limit_exceeded");
  } finally { release.open(); }
  const result = await queued.waitForTerminal();
  expect(writes).toBe(0);
  expect(result.status).toBe("limit_exceeded");
  expect(result.settlements[0]).toMatchObject({ notStartedReason: "budget_exceeded" });
});

it.each([4, 5, 10])("binds the narrower account at approval takeover before any spend (cap=%i)", async cap => {
  const journal = new FileTransactionalJournal({ rootDir: await createTempDir("budget-claim") });
  const policyGate = new DefaultPolicyGate({ allowedTools: ["save"], approvalRequiredTools: ["save"] });
  const execute = vi.fn(async () => "ok");
  const tools: EngineToolSpec[] = [{ name: "save", effectClass: "stateful_local", schema: { type: "object" }, execute }];
  const sent: string[] = [];
  const modelPort: ModelPort = {
    canContinue: () => false, countInputTokensUpperBound: () => 3,
    async *stream({ runId }) {
      if (sent.push(runId) === 1) {
        const call = { sourceIndex: 0, providerCallId: "save" };
        yield { type: "tool_call_start", ...call, name: "save" };
        yield { type: "tool_call_delta", ...call, argsFragment: "{}" };
        yield { type: "tool_call_end", ...call };
        yield { type: "turn_end", stopReason: "tool_use", usage };
      } else yield { type: "turn_end", stopReason: "end_turn", usage };
    },
  };
  const engine = createAgentEngine({ journal, modelPort, autoResumeParked: false });
  const lease = (maxTotalTokens: number) => new InMemoryBudgetLease({ leaseId: "pool", maxTotalTokens });
  const run = await engine.open("r", { ...spec, tools, governance: { policyGate, budgetLease: lease(20) } }, "i");
  const parked = (epoch: number) => vi.waitFor(async () => {
    const state = await journal.snapshot("r");
    expect(state?.facts.filter(f => f.type === "run_parked")).toHaveLength(epoch);
    expect(engine.getActiveDriverCount?.()).toBe(0);
    return state!.pendingApprovals![0]!.ticket.requestId;
  }, { timeout: 3000, interval: 10 });
  await parked(1);
  await engine.resume("r", { tools, governance: { policyGate, budgetLease: lease(15) } });
  const requestId = await parked(2);
  await journal.compactRun("r");
  await engine.submit(run, "approve", { type: "approval_decision", requestId, approved: true });
  const budgetLease = lease(cap);
  const resumed = await engine.resume("r", { tools, governance: { policyGate, budgetLease } });
  const terminal = await resumed.waitForTerminal();
  expect(terminal.status).toBe(cap === 10 ? "completed" : "limit_exceeded");
  expect(execute).toHaveBeenCalledTimes(cap < 5 ? 0 : 1);
  expect(budgetLease.snapshot().consumedTokens).toBe(cap === 10 ? 10 : 5);
  expect((await journal.snapshot(address))?.coordinationState?.scopeCaps).toMatchObject({ pool: { maxTotalTokens: cap } });
  const peer = createAgentEngine({ journal, modelPort });
  const next = await peer.open("next", { ...spec, governance: { budgetLease: lease(20) } }, "next");
  expect((await next.waitForTerminal()).status).toBe("limit_exceeded");
  expect(sent).toEqual(cap === 10 ? ["r", "r"] : ["r"]);
});

it("keeps a soft reference off the ancestor's hard ceiling and binds the transfer edge in the opening", async () => {
  const journal = new MemoryJournal();
  const root = new InMemoryBudgetLease({ leaseId: "pool", maxTotalTokens: 100 });
  const engine = createAgentEngine({ journal, modelPort: {
    canContinue: () => false, countInputTokensUpperBound: () => 3,
    async *stream() { yield { type: "turn_end", stopReason: "end_turn", usage }; },
  } });
  const open = (id: string, budgetLease: InMemoryBudgetLease) => engine.open(id, { ...spec, governance: { budgetLease } }, id);
  const soft = new InMemoryBudgetLease({ parent: root, hardBudget: false, maxTotalTokens: 1 });
  expect((await (await open("soft", soft)).waitForTerminal()).status).toBe("completed");
  expect(root.snapshot().consumedTokens).toBe(5);
  const ordinary = root.deriveChildLease({ childRunId: "team", leaseId: "detached:team", maxTotalTokens: 10 });
  const moved = root.transferUnusedSliceOnce({ transferId: "move", childRunId: "team", requestedMaxTotalTokens: 10 });
  await (await open("team", ordinary)).waitForTerminal();
  expect((await open("team", ordinary)).created).toBe(false);
  await expect(open("team", moved.detachedLease)).rejects.toMatchObject({ code: "idempotency_conflict" });
});

it.each(["missing", "partial", "reasoning"])("keeps the original deadline after a cold read (%s)", async mode => {
  const rootDir = await createTempDir("budget-unknown");
  const journal = new FileTransactionalJournal({ rootDir });
  const terms = { ...pricing, ...(mode === "reasoning" && { reasoningPerMillionMicros: 10e6 }) };
  const budgetLease = new InMemoryBudgetLease({ leaseId: "pool", maxTotalTokens: 10, defaultReconcileWindowMs: 300_000 });
  const modelPort: ModelPort = {
    canContinue: () => false, countInputTokensUpperBound: () => 3,
    async *stream() {
      yield { type: "turn_end", stopReason: "end_turn", usage: mode === "missing" ? undefined :
        { ...usage, authoritative: false, outputTokens: mode === "partial" ? 6 : usage.outputTokens } };
    },
  };
  const engine = createAgentEngine({ journal, modelPort });
  const handle = await engine.open("r", { ...spec, pricing: terms, governance: { budgetLease } }, "r");
  expect((await handle.waitForTerminal()).usage.authoritative).toBe(false);
  const first = Object.values((await handle.getSnapshot())!.budgetIntents!)[0]!;
  const deadline = first.reconcileDeadlineMs!;
  const tokens = mode === "partial" ? 9 : 5, cost = mode === "reasoning" ? 23 : tokens;
  expect(deadline).toBeGreaterThan(Date.now());
  expect(first).toMatchObject({ status: "reserved", reservedTokens: tokens, reservedCostMicros: cost });
  const peer = new FileTransactionalJournal({ rootDir });
  const now = vi.spyOn(Date, "now").mockReturnValue(deadline - 1);
  try {
    const cold = new SharedBudgetLineageCoordinator(peer);
    const lease = (await cold.hydrateRunBudgetLease({ runId: "r", snap: (await peer.snapshot("r"))! })).budgetLease;
    expect(lease.snapshot()).toMatchObject({ reservedPendingTokens: tokens, reservedPendingCostMicros: cost });
    now.mockReturnValue(deadline);
    await engine.scanRunnable();
    for (const account of [lease, budgetLease]) {
      expect(account.snapshot()).toMatchObject({ reservedPendingTokens: 0, consumedTokens: tokens, consumedCostMicros: cost });
    }
    const closed = { status: "settled", usageUnknown: true, actualTokens: tokens,
      actualCostMicros: cost, reconcileDeadlineMs: deadline };
    expect((await peer.snapshot("r"))?.budgetIntents?.[first.attemptId]).toMatchObject(closed);
    await lease.settle({ runId: "r", attemptId: first.attemptId, usage, pricing, terminalUsageMissing: false });
    expect((await peer.snapshot(address))?.coordinationState?.attempts).toMatchObject({ [first.attemptId]: closed });
    expect(budgetLease.closedUnreconciledAttemptCount).toBe(1);
  } finally { now.mockRestore(); }
});

it("keeps undated legacy holds pending and never restarts a dated reconciliation window", () => {
  const account = new InMemoryBudgetLease({ defaultReconcileWindowMs: 1 });
  account.restorePersistedAttempts([{ ...request, status: "reserved", reservedTokens: 5, conservativeSettled: true }]);
  expect(account.closeExpiredUnreconciled(Number.MAX_SAFE_INTEGER)).toBe(0);
  expect(account.snapshot().reservedPendingTokens).toBe(5);
  const fresh = new InMemoryBudgetLease({ defaultReconcileWindowMs: 100_000 });
  fresh.reserve(request);
  const first = Date.now() + 60_000;
  fresh.settle({ ...request, terminalUsageMissing: true, reconcileDeadlineMs: first });
  fresh.settle({ ...request, terminalUsageMissing: true, reconcileDeadlineMs: first + 5_000 });
  expect(fresh.closeExpiredUnreconciled(first)).toBe(1);
  expect(fresh.snapshot()).toMatchObject({ consumedTokens: 5, reservedPendingTokens: 0 });
});
