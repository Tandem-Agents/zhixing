import { createTempDir } from "@zhixing-ai/test-utils";
import { expect, it, vi } from "vitest";
import {
  createAgentEngine, DefaultPolicyGate, FileTransactionalJournal, InMemoryBudgetLease, MemoryJournal, SharedBudgetLineageCoordinator,
  type BudgetLease, type EngineToolSpec, type JournalPort, type ModelPort,
} from "../durable.js";

const target = { provider: "fixture", endpoint: "local", model: "model", authDomain: "test", protocol: "openai-responses" };
const pricing = { inputPerMillionMicros: 1e6, outputPerMillionMicros: 1e6,
  cacheReadPerMillionMicros: 1e6, cacheWritePerMillionMicros: 1e6 };
const usage = (n: number) => ({ totalInputTokens: n - 1, uncachedInputTokens: 0, cacheReadTokens: n - 1,
  cacheWriteTokens: 0, outputTokens: 1, authoritative: true });

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { open, wait };
}

function fixture() {
  const sent: string[] = [];
  const run = async (id: string, lease: BudgetLease, quote: number, journal?: JournalPort,
    hooks: { before?: () => Promise<void>; pause?: () => Promise<void>; bill?: number; anonymous?: boolean;
      price?: "unknown" | "free"; charge?: number; entered?: () => Promise<void> } = {}) => {
    const modelPort: ModelPort = {
      canContinue: () => false, countInputTokensUpperBound: () => quote - 1,
      beforeStream: hooks.before,
      async *stream() {
        sent.push(id);
        if (hooks.entered) await hooks.entered();
        const amount = usage(hooks.bill ?? quote);
        if (hooks.pause) { yield { type: "usage", usage: amount }; await hooks.pause(); }
        yield { type: "turn_end", stopReason: "end_turn", usage: { ...amount, costMicros: hooks.charge } };
      },
    };
    const engine = createAgentEngine({ journal, modelPort });
    const rates = hooks.price === "unknown" ? undefined : hooks.price === "free"
      ? { inputPerMillionMicros: 0, outputPerMillionMicros: 0, cacheReadPerMillionMicros: 0, cacheWritePerMillionMicros: 0 }
      : pricing;
    const spec = { input: id, maxOutputTokens: 1, pricing: rates, target, governance: { budgetLease: lease } };
    return hooks.anonymous ? engine.run(spec) : (await engine.open(id, spec, id)).waitForTerminal();
  };
  return { sent, run };
}

function client(root: InMemoryBudgetLease, options: Partial<BudgetLease> = {}): BudgetLease {
  return {
    authorityId: root.leaseId, snapshot: () => root.snapshot(),
    reserve(request) {
      const { granted, reservedTokens, reservedCostMicros } = root.reserve(request);
      return { granted, reservedTokens, reservedCostMicros };
    },
    settle: input => root.settle(input), releaseUndelivered: id => root.releaseUndelivered(id), ...options,
  };
}

function cappedClient(root: InMemoryBudgetLease) {
  return client(root, { snapshot: () => ({ ...root.snapshot(), maxCostMicros: 10 }) });
}

it.each(["direct", "client", "queued", "alias", "free", "slice"])(
  "checks an account cost ceiling at reservation and contact (%s)", async path => {
    const { run, sent } = fixture();
    const root = new InMemoryBudgetLease({ maxTotalTokens: 20 });
    const store = path === "alias" ? new MemoryJournal() : undefined;
    const prior = store ? new InMemoryBudgetLease({ leaseId: root.leaseId, maxTotalTokens: 20 })
      : path === "client" ? client(root, { reserve: request => root.reserve(request) }) : root;
    if (store) expect((await run("bind", root, 1, store, { price: "free" })).status).toBe("completed");
    const ready = gate(), start = gate(), entered = gate(), finish = gate();
    const next = () => run("new", path === "slice" ? root.deriveChildLease({ childRunId: "part", maxCostMicros: 10 })
      : cappedClient(root), 5, undefined, { before: () => { ready.open(); return start.wait; } });
    const queued = path === "queued" ? next() : undefined;
    if (queued) await Promise.race([ready.wait, queued.then(() => { throw Error("missed queued reservation"); })]);
    const first = run("prior", prior, 6, store, {
      price: path === "free" ? "free" : "unknown", charge: path === "free" ? 0 : 6,
      entered: () => { entered.open(); return finish.wait; },
    });
    const allowed = path === "free" || path === "slice";
    try {
      await Promise.race([entered.wait, first.then(() => { throw Error("missed first contact"); })]);
      start.open();
      const result = await (queued ?? next());
      expect(result.status).toBe(allowed ? "completed" : "limit_exceeded");
      if (!allowed && !queued) expect(result.error?.code).toBe("cost_upper_bound_unverifiable");
      expect(sent.includes("new")).toBe(allowed);
    } finally { finish.open(); start.open(); await first; }
    expect((await first).status).toBe("completed");
    expect(root.snapshot().reservedPendingTokens).toBe(0);
    if (!allowed) expect((await run("exact", cappedClient(root), 4)).status).toBe("completed");
  });

it.each(["direct", "client", "retired", "reported zero"])(
  "distinguishes an unpriced payment from a confirmed zero (%s)", async path => {
    const { run, sent } = fixture();
    const root = new InMemoryBudgetLease({ maxTotalTokens: 20 });
    const retired = path === "retired", free = path === "reported zero";
    const first = await run("prior", path === "client" ? client(root) : root, 6, retired ? new MemoryJournal() : undefined,
      { anonymous: retired, price: "unknown", charge: free ? 0 : undefined });
    expect(first.status).toBe("completed");
    if (retired) expect(root.getTrackedAttemptIds()).toEqual([]);
    const result = await run("new", cappedClient(root), 5);
    expect(result.status).toBe(free ? "completed" : "limit_exceeded");
    if (!free) expect(result.error?.code).toBe("cost_upper_bound_unverifiable");
    expect((await run("unrestricted", client(root), 3)).status).toBe("completed");
    expect(sent).toEqual(free ? ["prior", "new", "unrestricted"] : ["prior", "unrestricted"]);
    expect(root.snapshot()).toMatchObject({ consumedCostMicros: free ? 8 : 3, reservedPendingTokens: 0 });
  });

it.each(["unpriced", "expired", "priced", "confirmed"])(
  "retains the cost evidence of a partial reading through recovery (%s)", async state => {
    const store = new MemoryJournal();
    const old = new InMemoryBudgetLease({ maxTotalTokens: 20, defaultReconcileWindowMs: state === "expired" ? 1 : 60_000 });
    let contacts = 0;
    const engine = createAgentEngine({ journal: store, modelPort: {
      canContinue: () => false, countInputTokensUpperBound: () => 4,
      async *stream() {
        contacts++;
        yield { type: "usage", usage: { ...usage(3), costMicros: 2 } };
        if (state === "confirmed") yield { type: "turn_end", stopReason: "end_turn", usage: { ...usage(5), costMicros: 5 } };
      },
    } });
    const prior = await engine.open("prior", { target, input: "x", maxOutputTokens: 1, governance: { budgetLease: old },
      ...(state === "priced" && { pricing }) }, "i");
    expect((await prior.waitForTerminal()).status).toBe(state === "confirmed" ? "completed" : "failed");
    expect(contacts).toBe(1);
    if (state === "expired") await vi.waitFor(() => expect(old.snapshot().reservedPendingTokens).toBe(0));
    const records = Object.values((await store.snapshot("prior"))!.budgetIntents!);
    expect(records).toHaveLength(1);
    const restored = new InMemoryBudgetLease({ maxTotalTokens: 20 });
    restored.restorePersistedAttempts(records);
    const allowed = state === "priced" || state === "confirmed";
    const balance = restored.snapshot();
    expect(balance.consumedCostMicros + balance.reservedPendingCostMicros).toBe(allowed ? 5 : 2);
    const { run, sent } = fixture();
    const result = await run("new", cappedClient(restored), 5);
    const shared = await new SharedBudgetLineageCoordinator(store).reserveSharedRootBudget({
      rootLeaseId: old.leaseId, runId: "other", attemptId: "other", hardBudget: true, rootMaxCostMicros: 10,
      reservedTokens: 5, reservedCostMicros: 5,
    });
    expect([shared.granted, result.status, sent]).toEqual(allowed
      ? [true, "completed", ["new"]] : [false, "limit_exceeded", []]);
  });

it.each([true, false])("rechecks a delegated payment after its ancestor acquires a cost ceiling (%s)", async tighten => {
  const root = new InMemoryBudgetLease({ maxTotalTokens: 20 }), store = new MemoryJournal();
  const child = root.deriveChildLease({ childRunId: crypto.randomUUID(), maxCostMicros: 10 });
  const payer = client(child.deriveChildLease({ childRunId: crypto.randomUUID() }));
  const { run, sent } = fixture();
  const entered = gate(), finish = gate(), queued = gate(), start = gate();
  const prior = run("prior", root, 6, store, {
    price: "unknown", charge: 6, entered: () => { entered.open(); return finish.wait; },
  });
  try {
    await Promise.race([entered.wait, prior.then(() => { throw Error("missed first contact"); })]);
    const next = run("child", payer, 5, undefined, { before: () => { queued.open(); return start.wait; } });
    await Promise.race([queued.wait, next.then(() => { throw Error("missed child reservation"); })]);
    if (tighten) {
      const alias = new InMemoryBudgetLease({ leaseId: root.leaseId, maxCostMicros: 10 });
      expect((await run("alias", alias, 5, store)).status).toBe("limit_exceeded");
      expect(root.snapshot().maxCostMicros).toBe(10);
    }
    start.open();
    expect((await next).status).toBe(tighten ? "limit_exceeded" : "completed");
  } finally { start.open(); finish.open(); await prior; }
  expect((await prior).status).toBe("completed");
  expect(sent).toEqual(tighten ? ["prior"] : ["prior", "child"]);
  expect(root.snapshot()).toMatchObject({ consumedCostMicros: tighten ? 6 : 11, reservedPendingTokens: 0 });
});

for (const metric of ["maxTotalTokens", "maxCostMicros"] as const) {
  it.each(["private", "memory", "separate"])("keeps the " + metric + " ceiling on its own external client (%s)", async mode => {
    const { run, sent } = fixture();
    const account = new InMemoryBudgetLease({ [metric]: 10 });
    const store = mode === "private" ? undefined : new MemoryJournal();
    const narrow = client(account, { snapshot: () => ({ ...account.snapshot(), [metric]: 4 }) });
    expect((await run("denied", narrow, 12, store)).status).toBe("limit_exceeded");
    expect((await run("small", narrow, 4, store)).status).toBe("completed");
    expect((await run("independent", client(account), 6, mode === "separate" ? new MemoryJournal() : store)).status)
      .toBe("completed");
    expect((await run("spent", client(account), 1, store)).status).toBe("limit_exceeded");
    expect(sent).toEqual(["small", "independent"]);
    expect(account.snapshot().consumedTokens).toBe(10);
  });

  it.each(["new", "queued", "direct", "observed"].flatMap(entry => [6, 7].map(bill => ({ entry, bill }))))(
    "counts independent " + metric + " holds beside an amended quote ($entry, bill=$bill)", async ({ entry, bill }) => {
      const account = new InMemoryBudgetLease({ [metric]: 10 });
      const { run, sent } = fixture();
      const live = gate(), reading = gate(), waiting = gate(), enter = gate(), end = gate();
      const other = run("other", account, 2, undefined, { pause: () => { live.open(); return end.wait; } });
      await live.wait;
      const payer = client(account, entry === "observed" ? { reserve: request => account.reserve(request) } : {});
      const queued = entry === "queued";
      const first = run("first", payer, 5, new MemoryJournal(), {
        before: queued ? () => waiting.wait : undefined, bill, pause: () => { reading.open(); return end.wait; },
      });
      const start = () => run("next", entry === "direct" ? account : client(account), 2, new MemoryJournal(), {
        before: queued ? () => { waiting.open(); return enter.wait; } : undefined,
      });
      try {
        const pending = queued ? start() : undefined;
        await Promise.race([reading.wait, first.then(() => { throw Error("missed the reading"); })]);
        enter.open();
        expect((await (pending ?? start())).status).toBe(bill === 6 ? "completed" : "limit_exceeded");
        expect(sent).toEqual(bill === 6 ? ["other", "first", "next"] : ["other", "first"]);
      } finally {
        waiting.open(); enter.open(); end.open();
        await Promise.all([first, other]);
      }
      expect(account.snapshot()).toMatchObject({ consumedTokens: bill === 6 ? 10 : 9, reservedPendingTokens: 0 });
    });

  it.each(["memory", "file", "private", "retired"].flatMap(path => [true, false].map(reverse => ({ path, reverse }))))(
    "uses one " + metric + " balance across account aliases and journals ($path, reverse=$reverse)", async ({ path, reverse }) => {
      const id = crypto.randomUUID();
      const account = () => new InMemoryBudgetLease({ leaseId: id, [metric]: 10 });
      const shared = account(), alias = account();
      const journal = path === "file" ? new FileTransactionalJournal({ rootDir: await createTempDir("alias") }) : new MemoryJournal();
      const other = path === "private" ? undefined : new MemoryJournal();
      const { run, sent } = fixture();
      const inside = (name: string, n: number) => run(name, alias, n, journal, { anonymous: path === "retired" });
      const outside = (name: string, n: number) => run(name, shared, n, other);
      expect((await run("anchor", shared, 1, journal)).status).toBe("completed");
      expect((await (reverse ? outside : inside)("middle", 5)).status).toBe("completed");
      expect((await (reverse ? inside : outside)("too much", 5)).status).toBe("limit_exceeded");
      expect((await (reverse ? inside : outside)("exact", 4)).status).toBe("completed");
      expect((await run("unrelated", account(), 10, new MemoryJournal())).status).toBe("completed");
      expect(sent).toEqual(["anchor", "middle", "exact", "unrelated"]);
    });
}

it("commits an acknowledged withdrawal even when local storage takes longer than the payer grace", async () => {
  const account = new InMemoryBudgetLease({ maxTotalTokens: 10 });
  const journal = new MemoryJournal();
  const posted = gate(), allow = gate();
  const append = journal.append.bind(journal);
  journal.append = async (id, version, epoch, entries) => {
    if (typeof id !== "string" && entries.some(entry => entry.kind === "coordination_state" &&
      Object.values(entry.doc.attempts as Record<string, {status: string}>).some(hold => hold.status === "released"))) {
      posted.open();
      await allow.wait;
    }
    return append(id, version, epoch, entries);
  };
  const release = vi.fn((id: string) => { account.releaseUndelivered(id); });
  const budgetLease = client(account, {
    reserve(request) { account.reserve(request); throw Error("lost receipt"); },
    releaseUndelivered: release,
  });
  const stream = vi.fn(async function* () { yield { type: "turn_end", stopReason: "end_turn" } as const; });
  const engine = createAgentEngine({ journal, modelPort: { canContinue: () => false, countInputTokensUpperBound: () => 4, stream } });
  const handle = await engine.open("r", { target, input: "x", maxOutputTokens: 1,
    limits: { budgetRevocationGraceMs: 1 }, governance: { budgetLease } }, "i");
  const done = handle.waitForTerminal();
  try {
    await Promise.race([posted.wait, done.then(() => { throw Error("missed the local withdrawal"); })]);
    await new Promise(resolve => setTimeout(resolve, 15));
    const state = (await journal.snapshot("r"))!;
    expect(state.facts.some(f => f.type === "budget_revocation_pending")).toBe(false);
    expect(state.terminal).toBeUndefined();
  } finally { allow.open(); }
  expect((await done).status).toBe("failed");
  expect(stream).not.toHaveBeenCalled();
  expect(release).toHaveBeenCalledTimes(1);
  expect(account.snapshot().reservedPendingTokens).toBe(0);
  expect(Object.values((await journal.snapshot("r"))!.budgetIntents!)).toMatchObject([{
    attemptId: release.mock.calls[0]![0], status: "released",
  }]);
});

it("carries the hard input check through a soft alias on an independent journal", async () => {
  const journal = new MemoryJournal(), root = new InMemoryBudgetLease({ maxTotalTokens: 1000 });
  const alias = new InMemoryBudgetLease({ leaseId: root.leaseId, hardBudget: false, maxCostMicros: 1 });
  const { run } = fixture();
  expect((await run("first", root, 5, journal)).status).toBe("completed");
  expect((await run("second", alias, 5, journal)).status).toBe("completed");
  const stream = vi.fn(async function* () { yield { type: "turn_end", stopReason: "end_turn", usage: usage(5) } as const; });
  const result = await createAgentEngine({ modelPort: {
    canContinue: () => false, countInputTokensUpperBound: () => NaN, stream,
  } }).run({ target, input: "x", maxOutputTokens: 1, governance: { budgetLease: alias } });
  expect(result.error?.code).toBe("token_upper_bound_unverifiable");
  expect(stream).not.toHaveBeenCalled();
});

it.each(["pending", "paid"])("takes an existing %s ledger charge to a new authority", async mode => {
  const journal = new MemoryJournal(), coordinator = new SharedBudgetLineageCoordinator(journal);
  const rootLeaseId = crypto.randomUUID();
  const charge = { rootLeaseId, attemptId: "earlier", runId: "earlier" };
  const hold = await coordinator.reserveSharedRootBudget({ ...charge, hardBudget: true, rootMaxTotalTokens: 10,
    reservedTokens: 5 });
  expect(hold.granted).toBe(true);
  if (mode === "paid") await coordinator.settleSharedRootBudget({ ...charge, actualTokens: 5 });
  const account = new InMemoryBudgetLease({ leaseId: rootLeaseId, maxTotalTokens: 10 });
  const { run, sent } = fixture();
  expect((await run("anchor", account, 1, journal)).status).toBe("completed");
  expect((await run("too much", account, 5, new MemoryJournal())).status).toBe("limit_exceeded");
  expect((await run("exact", account, 4)).status).toBe("completed");
  expect(sent).toEqual(["anchor", "exact"]);
  if (mode === "pending") await coordinator.releaseSharedRootBudget(charge);
  expect((await run("after", account, 5)).status).toBe(mode === "pending" ? "completed" : "limit_exceeded");
  expect(sent).toEqual(mode === "pending" ? ["anchor", "exact", "after"] : ["anchor", "exact"]);
});

it.each([5, 6])("applies a fresh external limit to all prior receipts behind its payer (alias paid %i)", async amount => {
  const leaseId = crypto.randomUUID();
  const fresh = () => new InMemoryBudgetLease({ leaseId, maxTotalTokens: 20 });
  const account = fresh(), journal = new MemoryJournal(), { run, sent } = fixture();
  expect((await run("anchor", account, 1, journal)).status).toBe("completed");
  expect((await run("prior", fresh(), amount, journal)).status).toBe("completed");
  const capped = client(account, { snapshot: () => ({ ...account.snapshot(), maxTotalTokens: 10 }) });
  expect((await run("external", capped, 4)).status).toBe(amount === 5 ? "completed" : "limit_exceeded");
  expect(sent).toEqual(amount === 5 ? ["anchor", "prior", "external"] : ["anchor", "prior"]);
});

it.each(["ack", "raised", "other", "aggregate", "aggregate with room"])(
  "combines the original grant with independent liabilities before acknowledgement (%s)", async mode => {
    const account = new InMemoryBudgetLease({ maxTotalTokens: 10 });
    const charging = gate(), finish = gate();
    const legacy = mode.startsWith("aggregate");
    const independent = mode === "other" || legacy;
    const other = { runId: "outside", attemptId: "outside", estimatedInputTokens: 1,
      effectiveMaxOutputTokens: 1, pricingKnown: false };
    const { run, sent } = fixture();
    let raise!: () => void;
    const payer = client(account, {
      reserve(request) {
        const granted = account.reserve(legacy ? { ...request, commitment: undefined } : request);
        if (request.runId === "a") raise = () => { granted.observer!.observe(usage(7)); };
        return { granted: granted.granted, reservedTokens: granted.reservedTokens };
      },
      async settle(input) {
        if (mode === "ack") account.settle(input);
        if (mode === "raised") raise();
        if (independent) expect(account.reserve(other).granted).toBe(true);
        charging.open();
        await finish.wait;
        if (mode !== "ack") account.settle(input);
      },
    });
    const a = run("a", payer, 5, new MemoryJournal(), { bill: 7 });
    const amount = mode === "aggregate with room" ? 1 : 3;
    const covered = !independent || amount === 1;
    try {
      await Promise.race([charging.wait, a.then(() => { throw Error("missed payment"); })]);
      const next = await run("b", client(account), amount);
      expect(next.status).toBe(covered ? "completed" : "limit_exceeded");
      expect(sent).toEqual(covered ? ["a", "b"] : ["a"]);
    } finally {
      finish.open();
      await a;
      if (independent) account.settle({ ...other, usage: usage(2), terminalUsageMissing: false });
    }
    expect(account.snapshot()).toMatchObject({ consumedTokens: covered ? 10 : 9, reservedPendingTokens: 0 });
  });

it("keeps a reduced client limit across claims without restricting a new delegation", async () => {
  const account = new InMemoryBudgetLease({ maxTotalTokens: 10 });
  const narrow = client(account, { snapshot: () => ({ ...account.snapshot(), maxTotalTokens: 4 }) });
  const journal = new FileTransactionalJournal({ rootDir: await createTempDir("external-claim") });
  const gate = new DefaultPolicyGate({ allowedTools: ["save"], approvalRequiredTools: ["save"] });
  const execute = vi.fn(async () => "ok");
  const tools: EngineToolSpec[] = [{ name: "save", effectClass: "stateful_local", schema: { type: "object" }, execute }];
  const sent: string[] = [];
  const engine = () => createAgentEngine({ journal, autoResumeParked: false, modelPort: {
    canContinue: () => false, countInputTokensUpperBound: () => 2,
    async *stream({ runId }) {
      if (sent.push(runId) === 1) {
        const call = { sourceIndex: 0, providerCallId: "save" };
        yield { type: "tool_call_start", ...call, name: "save" };
        yield { type: "tool_call_delta", ...call, argsFragment: "{}" };
        yield { type: "tool_call_end", ...call };
        yield { type: "turn_end", stopReason: "tool_use", usage: usage(3) };
      } else yield { type: "turn_end", stopReason: "end_turn", usage: usage(3) };
    },
  } });
  const policy = (budgetLease: BudgetLease) => ({ tools, governance: { policyGate: gate, budgetLease } });
  await engine().open("old", { target, input: "save", maxOutputTokens: 1, ...policy(client(account)) }, "old");
  const parked = (n: number) => vi.waitFor(async () => {
    const state = await journal.snapshot("old");
    expect(state?.facts.filter(f => f.type === "run_parked")).toHaveLength(n);
    return state!.pendingApprovals![0]!.ticket.requestId;
  }, { timeout: 3_000, interval: 10 });
  await parked(1);
  await engine().resume("old", policy(narrow));
  const requestId = await parked(2);
  await journal.compactRun("old");
  await engine().submit("old", "approve", { type: "approval_decision", requestId, approved: true });
  const result = await (await engine().resume("old", policy(client(account)))).waitForTerminal();
  expect(result.status).toBe("limit_exceeded");
  expect(execute).toHaveBeenCalledTimes(1);
  expect(sent).toEqual(["old"]);
  const next = fixture();
  expect((await next.run("new", client(account), 7, journal)).status).toBe("completed");
  expect(account.snapshot().consumedTokens).toBe(10);
}, 12_000);
