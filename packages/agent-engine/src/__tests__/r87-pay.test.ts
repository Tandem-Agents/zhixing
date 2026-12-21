import { createTempDir } from "@zhixing-ai/test-utils";
import { expect, it, vi } from "vitest";
import {
  createAgentEngine, FileTransactionalJournal, InMemoryBudgetLease, MemoryJournal, rootBudgetCoordStreamId,
  type BudgetLease, type EngineToolSpec, type JournalPort, type ModelPort,
} from "../durable.js";

const target = { provider: "fixture", endpoint: "local", model: "m", authDomain: "fixture", protocol: "openai-responses" };
const usage = { totalInputTokens: 3, uncachedInputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0,
  outputTokens: 2, authoritative: true };
const pricing = { inputPerMillionMicros: 1e6, outputPerMillionMicros: 1e6,
  cacheReadPerMillionMicros: 1e6, cacheWritePerMillionMicros: 1e6 };
const spec = { target, input: "go", maxOutputTokens: 2, pricing };
const root = { coordinationId: rootBudgetCoordStreamId("pool") };
const lease = (maxTotalTokens = 5, leaseId = "pool") => new InMemoryBudgetLease({ leaseId, maxTotalTokens });
function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { open, wait };
}

function external(account: InMemoryBudgetLease): BudgetLease {
  return { authorityId: "account", reserve: request => account.reserve(request), settle: input => account.settle(input),
    releaseUndelivered: id => account.releaseUndelivered(id), snapshot: () => account.snapshot() };
}
const model: ModelPort = { canContinue: () => false, countInputTokensUpperBound: () => 3,
  async *stream() { yield { type: "turn_end", stopReason: "end_turn", usage }; } };

it.each([
  ["private", 5], ["private", 8], ["alias", 5], ["alias", 8],
] as const)("rechecks the paying account after reservation on %s with a first charge of %i", async (mode, amount) => {
  const account = lease(10), ready = gate(), settle = gate(), waiting = gate(), go = gate();
  const sent: string[] = [];
  const open = (id: string) => createAgentEngine({
    journal: mode === "private" ? undefined : new MemoryJournal(),
    modelPort: {
      ...model,
      async beforeStream() { if (id === "b") { waiting.open(); await go.wait; } },
      async *stream() {
        sent.push(id);
        if (id === "a") { ready.open(); await settle.wait; }
        yield { type: "turn_end", stopReason: "end_turn", usage: id === "b" ? usage :
          { ...usage, totalInputTokens: amount - 2, cacheReadTokens: amount - 5 } };
      },
    },
  }).open(id, { ...spec, governance: { budgetLease: mode === "private" ? account : external(account) } }, id);

  const a = await open("a");
  await ready.wait;
  const b = await open("b");
  try {
    await waiting.wait;
    expect(account.snapshot().reservedPendingTokens).toBe(10);
    settle.open();
    await a.waitForTerminal();
    expect(account.snapshot()).toMatchObject({ consumedTokens: amount, reservedPendingTokens: 5 });
  } finally { settle.open(); go.open(); }
  expect((await b.waitForTerminal()).status).toBe(amount === 5 ? "completed" : "limit_exceeded");
  expect(sent).toEqual(amount === 5 ? ["a", "b"] : ["a"]);
  expect(account.snapshot()).toMatchObject({ consumedTokens: amount === 5 ? 10 : 8, reservedPendingTokens: 0 });
});

it.each([2, 3])("counts a shared hold once when another journal spends %i before entry", async outside => {
  const account = lease(10), journal = new MemoryJournal(), ready = gate(), release = gate();
  const sent: string[] = [];
  const open = (id: string, store: MemoryJournal, budgetLease: BudgetLease, tokens: number) =>
    createAgentEngine({ journal: store, modelPort: {
      ...model, countInputTokensUpperBound: () => tokens - 2,
      async beforeStream() { if (id === "queued") { ready.open(); await release.wait; } },
      async *stream() {
        sent.push(id);
        yield { type: "turn_end", stopReason: "end_turn",
          usage: { ...usage, totalInputTokens: tokens - 2, uncachedInputTokens: tokens - 2 } };
      },
    } }).open(id, { ...spec, governance: { budgetLease } }, id);
  const queued = await open("queued", journal, account, 5);
  try {
    await ready.wait;
    expect((await (await open("shared", journal, lease(10), 3)).waitForTerminal()).status).toBe("completed");
    expect((await (await open("other", new MemoryJournal(), account, outside)).waitForTerminal()).status).toBe("completed");
    expect(account.snapshot()).toMatchObject({ consumedTokens: outside, reservedPendingTokens: 5 });
  } finally { release.open(); }
  expect((await queued.waitForTerminal()).status).toBe(outside === 2 ? "completed" : "limit_exceeded");
  expect(sent).toEqual(outside === 2 ? ["shared", "other", "queued"] : ["shared", "other"]);
  expect(account.snapshot().reservedPendingTokens).toBe(0);
});

it.each([3, 5, 8])("charges the known %i tokens while the external acknowledgement is delayed", async amount => {
  const journal = new MemoryJournal();
  const entered = gate(), resume = gate();
  const account = new InMemoryBudgetLease({ leaseId: "original", maxTotalTokens: 10, hardBudget: true });
  const charged: string[] = [];
  const budgetLease: BudgetLease = {
    ...external(account),
    async settle(request) {
      account.settle(request);
      charged.push(request.attemptId);
      if (request.runId === "first") { entered.open(); await resume.wait; }
    },
  };
  const requests: string[] = [];
  const engine = createAgentEngine({ journal, modelPort: {
    ...model,
    countInputTokensUpperBound: ({ runId }) => runId === "first" ? 3 : 5,
    async *stream({ runId }) {
      requests.push(runId);
      const actual = runId === "first" ? amount : 7;
      yield { type: "turn_end", stopReason: "end_turn", usage: { ...usage, outputTokens: actual - 3 } };
    },
  } });
  const open = (id: string) => engine.open(id, { ...spec, governance: { budgetLease } }, "input");
  const first = await open("first");
  try {
    await entered.wait;
    const row = Object.values((await journal.snapshot("first"))!.budgetIntents!)[0]!;
    expect(row.paymentPending).toBe(true);
    expect(row.actualTokens).toBe(amount);
    const second = await (await open("second")).waitForTerminal();
    expect(second.status).toBe(amount === 3 ? "completed" : "limit_exceeded");
    expect(requests).toEqual(amount === 3 ? ["first", "second"] : ["first"]);
  } finally {
    resume.open();
    await first.waitForTerminal();
  }
  expect(new Set(charged).size).toBe(charged.length);
  expect(account.snapshot().consumedTokens).toBe(amount === 3 ? 10 : amount);
});

it.each(["retry", "forbid", "release", "repeated release"])("records response before waiting for %s", async mode => {
  const journal = new MemoryJournal(), entered = gate(), leave = gate(), account = lease(100);
  const bills: Array<[string, number | undefined]> = [];
  const waiting = mode.endsWith("release");
  const repeat = gate(), finish = gate();
  const releases: string[] = [];
  const payer: BudgetLease = {
    ...external(account),
    async settle(input) {
      bills.push([input.attemptId, input.usage?.totalInputTokens]);
      if (bills.length === 1 && !waiting) { entered.open(); await leave.wait; }
      account.settle(input);
    },
    async releaseUndelivered(id) {
      const contact = releases.push(id);
      if (contact === 1 && waiting) { entered.open(); await leave.wait; }
      if (contact === 2 && mode === "repeated release") { repeat.open(); await finish.wait; }
      account.releaseUndelivered(id);
    },
  };
  const calls: number[] = [];
  const governance = { budgetLease: payer };
  const create = () => createAgentEngine({ journal, modelPort: { ...model, async *stream() {
    calls.push(Date.now());
    if (calls.length === 1) {
      yield { type: "stream_error", error: new Error("fixture"), retryAfterMs: 280,
        status: mode === "forbid" ? 400 : 429, retryable: mode !== "forbid",
        ...(waiting ? { undelivered: true } : { usage: { ...usage, authoritative: false } }) };
      return;
    }
    yield { type: "turn_end", stopReason: "end_turn", usage };
  } } });
  const original = await create().open("r", { ...spec, governance,
    limits: { maxModelRetriesPerStep: 1, deadlineMs: 5000, budgetRevocationGraceMs: 2000 } }, "i");
  try {
    await entered.wait;
    const modelResult = (await journal.snapshot("r"))!.facts.find(f => f.type === "budget_updated" && f.retry);
    expect(modelResult).toBeDefined();
    const replacement = await create().resume("r", { governance });
    if (mode === "repeated release") await repeat.wait;
    leave.open();
    const t = await replacement.waitForTerminal();
    expect(t.status).toBe(mode === "forbid" ? "failed" : "completed");
    expect(calls).toHaveLength(mode === "forbid" ? 1 : 2);
    if (calls[1]) expect(calls[1] - calls[0]!).toBeGreaterThanOrEqual(280);
    expect(t.usage.totalInputTokens).toBe(mode === "retry" ? 6 : 3);
    if (mode === "repeated release") {
      expect(releases).toEqual([releases[0], releases[0]]);
      expect((await journal.snapshot("r"))!.budgetIntents![releases[0]!]!.status).toBe("released");
    }
    if (waiting) expect(bills).toHaveLength(1);
    else expect(bills.filter(([id]) => id === bills[0]![0]).every(([, n]) => n === 3)).toBe(true);
    await original.waitForTerminal();
  } finally { leave.open(); finish.open(); }
}, 10_000);

it.each(["before", "held", "lost", "sent"])("cold takeover at the joint reservation cut (%s)", async point => {
  const rootDir = await createTempDir("r87-hold");
  const journal = new FileTransactionalJournal({ rootDir }), peer = new FileTransactionalJournal({ rootDir });
  const entered = gate(), release = gate(), calls: string[] = [];
  const barrier = () => { entered.open(); return release.wait; };
  const joint = journal.commitMultiRun.bind(journal);
  let injected = false;
  journal.commitMultiRun = async ops => {
    const reservation = ops.find(op => op.runId === "r")?.entries.find(e => e.kind === "budget_intent");
    if (injected || !reservation) return joint(ops);
    injected = true;
    if (point === "before") await barrier();
    await joint(ops);
    if (point === "lost") throw new Error("lost joint acknowledgement");
    if (point === "held") await barrier();
  };
  const engine = (store: JournalPort) => createAgentEngine({ journal: store, modelPort: {
    ...model, async *stream({ attemptId }) {
      calls.push(attemptId);
      if (point === "sent" && store === journal) await barrier();
      yield { type: "turn_end", stopReason: "end_turn", usage };
    },
  } });
  const original = engine(journal);
  const handle = await original.open("r", { ...spec, governance: { budgetLease: lease() } }, "r");
  try {
    if (point === "lost") {
      expect((await handle.waitForTerminal()).status).toBe("completed");
      expect(injected).toBe(true);
    } else {
      await entered.wait;
      const before = Object.values((await peer.snapshot("r"))?.budgetIntents ?? {});
      expect(before).toHaveLength(point === "before" ? 0 : 1);
      if (point === "before") expect(await peer.snapshot(root)).toBeUndefined();
      else {
        expect(before[0]).toMatchObject({ reservedTokens: 5, undelivered: point === "held" });
        expect((await peer.snapshot(root))?.coordinationState?.attempts).toMatchObject({
          [before[0]!.attemptId]: { runId: "r", status: "reserved" },
        });
      }
      const next = engine(peer);
      const terminal = await (await next.resume("r", { governance: { budgetLease: lease() } })).waitForTerminal();
      expect(terminal.status).toBe(point === "sent" ? "limit_exceeded" : "completed");
      const old = before[0] && (await peer.snapshot("r"))?.budgetIntents?.[before[0].attemptId];
      if (point === "held") expect(old?.status).toBe("released");
      if (point === "sent") {
        expect(old?.reconcileDeadlineMs).toBeGreaterThan(Date.now());
        const now = vi.spyOn(Date, "now").mockReturnValue(old!.reconcileDeadlineMs! + 1);
        try {
          const closed = { status: "settled", usageUnknown: true, actualTokens: 5 };
          expect((await peer.snapshot("r"))?.budgetIntents?.[old!.attemptId]).toMatchObject(closed);
          expect((await peer.snapshot(root))?.coordinationState?.attempts).toMatchObject({ [old!.attemptId]: closed });
        } finally { now.mockRestore(); }
      }
      release.open();
      expect(await handle.waitForTerminal()).toEqual(terminal);
    }
    expect(calls).toHaveLength(1);
  } finally {
    release.open();
    await expect.poll(() => original.getActiveDriverCount?.()).toBe(0);
  }
}, 15000);

it.each(["cancel", "deadline", "failure", "contended", "reattached"])("keeps the closed turn and higher charge during external payment (%s)", async mode => {
  const journal = new MemoryJournal(), account = lease(100);
  const entered = gate(), release = gate(), contacted = gate(), finish = gate();
  const ids: string[] = [];
  let paid = 0, revoked = 0;
  const payer: BudgetLease = {
    ...external(account),
    async settle(payment) {
      if (ids.push(payment.attemptId) === 2) { contacted.open(); await finish.wait; return; }
      entered.open();
      if (mode === "failure") throw new Error("payment unavailable");
      await release.wait;
      account.settle(payment);
      paid++;
    },
    releaseUndelivered() { revoked++; },
  };
  const engine = createAgentEngine({ journal, modelPort: { ...model, async *stream() {
    yield { type: "text_delta", text: "answer" };
    yield { type: "turn_end", stopReason: "end_turn", usage: { ...usage, outputTokens: 20 } };
  } } });
  const handle = await engine.open("r", { ...spec, governance: { budgetLease: payer },
    ...(mode === "deadline" && { limits: { deadlineMs: 250 } }) }, "input");
  try {
    await entered.wait;
    const cancel = mode === "cancel" || mode === "contended" || mode === "reattached";
    if (cancel) await engine.submit("r", "stop", { type: "cancel" });
    const terminal = await handle.waitForTerminal();
    expect(terminal.status).toBe(mode === "deadline" ? "limit_exceeded" : cancel ? "cancelled" : "failed");
    expect(terminal.finalOutputText).toBe("answer");
    await vi.waitFor(() => expect(engine.getActiveDriverCount?.()).toBe(0));
    const charge = async () => Object.values((await journal.snapshot("r"))!.budgetIntents!)[0]!;
    const pending = await charge();
    expect(pending).toMatchObject({ status: "reserved", paymentPending: true, reservedTokens: 23, reservedCostMicros: 23 });
    expect(pending.reconcileDeadlineMs).toBeGreaterThan(Date.now());
    let advanced = 0;
    if (mode === "contended") {
      const peer = createAgentEngine({ journal, modelPort: model }), append = journal.append.bind(journal);
      journal.append = async (...args) => {
        if (advanced < 6 && args[3].some(e => e.kind === "budget_intent" && e.status === "settled")) {
          const closed = await peer.submit("r", "note-" + ++advanced, { type: "append_input", parts: [{ type: "text", text: "note" }] });
          expect(closed.status).toBe("run_closed");
        }
        return append(...args);
      };
    }
    const attached = mode === "reattached" && createAgentEngine({ journal, modelPort: model }).resume("r", {
      governance: { budgetLease: payer },
    });
    if (attached) await contacted.wait;
    release.open();
    if (attached) {
      expect(await (await attached).waitForTerminal()).toEqual(terminal);
      expect(ids).toEqual([pending.attemptId, pending.attemptId]);
    }
    if (mode !== "failure") {
      await vi.waitFor(async () => expect(await charge()).toMatchObject({ status: "settled", actualTokens: 23 }));
      if (mode === "contended") {
        expect(advanced).toBe(6);
        expect((await charge()).paymentPending).toBeUndefined();
        journal.pruneClosedRuns(0);
        const next = createAgentEngine({ journal, modelPort: model });
        expect(await (await next.resume("r", { governance: { budgetLease: payer } })).waitForTerminal()).toEqual(terminal);
        expect(Object.values((await journal.snapshot("r"))!.budgetIntents!).filter(hold => hold.paymentPending)).toEqual([]);
      }
      expect(paid).toBe(1);
      expect(account.snapshot().consumedTokens).toBe(23);
    }
    expect(revoked).toBe(0);
    expect((await journal.snapshot("r"))?.terminal).toEqual(terminal);
  } finally { release.open(); finish.open(); }
});

it.each(["unavailable", "lost", "expired", "explicit", "default", "pruned"])("reconciles a sealed external charge once after %s", async mode => {
  const journal = new MemoryJournal(), account = lease(100);
  let requests = 0, attempts = 0;
  const modelPort: ModelPort = { ...model, async *stream() {
    requests++;
    yield { type: "turn_end", stopReason: "end_turn", usage: { ...usage, outputTokens: 20 } };
  } };
  const payer: BudgetLease = { ...external(account), settle(input) {
    if (++attempts === 1) {
      if (mode === "lost") account.settle(input);
      throw new Error("payment not confirmed");
    }
    account.settle(input);
  } };
  const governance = { budgetLease: payer };
  const old = createAgentEngine({ modelPort, journal });
  const h = await old.open("r", { ...spec, governance }, "i");
  const terminal = await h.waitForTerminal();
  const bill = async () => Object.values((await journal.snapshot("r"))!.budgetIntents!)[0]!;
  const original = await bill();
  expect(original.paymentPending).toBe(true);
  if (mode === "pruned" || mode === "default" || mode === "explicit") {
    journal.pruneClosedRuns(0);
    expect((await journal.snapshot("r"))!.items).toHaveLength(0);
    expect((await bill()).paymentBasis?.usage?.outputTokens).toBe(20);
  }
  const time = mode === "expired" ? vi.spyOn(Date, "now").mockReturnValue(original.reconcileDeadlineMs! + 1) : undefined;
  try {
    for (let i = 0; i < 2; i++) {
      const peer = createAgentEngine({ modelPort, journal, ...(mode === "default" && { defaultGovernance: governance }) });
      const claim = mode === "default" ? undefined : { governance, ...(mode === "explicit" && { writerEpoch: 2 + i }) };
      expect(await (await peer.resume("r", claim)).waitForTerminal()).toEqual(terminal);
      expect((await bill()).paymentBasis).toBeUndefined();
      expect((await bill()).paymentPending).toBeUndefined();
    }
    expect([requests, attempts, account.snapshot().consumedTokens, account.snapshot().reservedPendingTokens])
      .toEqual([1, 2, 23, 0]);
  } finally { time?.mockRestore(); }
});

it.each(["private", "same", "different"])("retains payment across retirement and %s authority", async mode => {
  const budgetLease = lease(), journal = new MemoryJournal();
  const provider = { ...model, stream: vi.fn(model.stream) };
  const run = (store?: MemoryJournal) => createAgentEngine({ journal: store, modelPort: provider })
    .run({ ...spec, governance: { budgetLease } });
  expect((await run(mode === "private" ? undefined : journal)).status).toBe("completed");
  expect((await run(mode === "same" ? journal : new MemoryJournal())).status).toBe("limit_exceeded");
  expect(provider.stream).toHaveBeenCalledTimes(1);
  expect(budgetLease.snapshot().consumedTokens).toBe(5);
});

it.each(["private", "shared", "room", "lost"])("shares one hard ceiling across independent journals (%s)", async mode => {
  const journal = new MemoryJournal(), account = lease(mode === "room" ? 10 : 5);
  const entered = gate(), release = gate();
  const joint = journal.commitMultiRun.bind(journal);
  journal.commitMultiRun = async ops => {
    if (!ops.some(op => op.entries.some(entry => entry.kind === "budget_intent" && entry.status === "pending")))
      return joint(ops);
    if (mode === "lost") await joint(ops);
    entered.open();
    await release.wait;
    if (mode === "lost") throw new Error("lost receipt");
    return joint(ops);
  };
  const requests: string[] = [];
  const modelPort: ModelPort = { ...model, async *stream({ attemptId }) {
    requests.push(attemptId);
    yield { type: "turn_end", stopReason: "end_turn", usage };
  } };
  const open = (id: string, store?: MemoryJournal) => createAgentEngine({ modelPort, journal: store })
    .open("same", { ...spec, input: id, governance: { budgetLease: account } }, id);
  const first = await open("one", journal);
  try {
    await entered.wait;
    const second = await open("two", mode === "private" ? undefined : new MemoryJournal());
    expect((await second.waitForTerminal()).status).toBe(mode === "room" ? "completed" : "limit_exceeded");
  } finally { release.open(); }
  expect((await first.waitForTerminal()).status).toBe("completed");
  const count = mode === "room" ? 2 : 1;
  expect(requests).toHaveLength(count);
  expect(new Set(requests).size).toBe(count);
  expect(account.snapshot()).toMatchObject({ consumedTokens: 5 * count, reservedPendingTokens: 0 });
});

it.each(["scan", "capacity"])("retries anonymous retirement on %s after the external hold expires", async mode => {
  const journal = new MemoryJournal({ maxClosedRuns: 1, maxCompactedClosedRuns: 0 }), account = lease(10);
  const engine = createAgentEngine({ journal, modelPort: { ...model, async *stream() {
    yield { type: "turn_end", stopReason: "end_turn" };
  } } });
  const run = () => engine.run({ ...spec, governance: { budgetLease: external(account) } });
  const first = await run();
  const charge = Object.values((await journal.snapshot(first.runId))!.budgetIntents!)[0]!;
  expect(journal.retainedRunCount).toBe(1);
  const now = vi.spyOn(Date, "now").mockReturnValue(charge.reconcileDeadlineMs! + 1);
  try {
    expect(account.snapshot().consumedTokens).toBe(5);
    if (mode === "scan") {
      await engine.scanRunnable();
      expect(journal.retainedRunCount).toBe(0);
    }
    expect((await run()).status).toBe("completed");
    expect(await journal.snapshot(first.runId)).toBeUndefined();
    expect(account.snapshot()).toMatchObject({ consumedTokens: 5, reservedPendingTokens: 5 });
  } finally { now.mockRestore(); }
});

it.each(["pool", ""])("uses committed sibling charges after reopening root '%s'", async leaseId => {
  const journal = new MemoryJournal(), entered = gate(), release = gate();
  const old = new Set<string>(), reads: string[] = [], sent: string[] = [];
  const snapshot = journal.snapshot.bind(journal);
  journal.snapshot = async id => {
    if (typeof id === "string" && old.has(id)) reads.push(id);
    return snapshot(id);
  };
  const modelPort: ModelPort = { ...model,
    async countInputTokensUpperBound({ runId }) {
      if (runId === "") { entered.open(); await release.wait; }
      return 3;
    },
    async *stream({ runId }) { sent.push(runId); yield { type: "turn_end", stopReason: "end_turn", usage }; },
  };
  const owner = createAgentEngine({ journal, modelPort });
  const parent = await owner.open("", { ...spec, governance: { budgetLease: lease(25, leaseId) } }, "p");
  try {
    await entered.wait;
    for (let i = 0; i < 5; i++) {
      const id = "c" + i;
      const child = await owner.spawnSubRun!("", { runId: id, input: id }, id);
      expect((await child.waitForTerminal()).status).toBe("completed");
      expect(reads).toEqual([]);
      old.add(id);
    }
    const next = createAgentEngine({ journal, modelPort });
    const handle = await next.open("again", { ...spec, governance: { budgetLease: lease(100, leaseId) } }, "again");
    expect((await handle.waitForTerminal()).status).toBe("limit_exceeded");
    expect(reads).toEqual([]);
    expect(sent).toHaveLength(5);
  } finally { release.open(); await parent.waitForTerminal(); }
});

it.each(["running", "committed", "notified", "before-id"] as const)("closes an interrupted read using %s evidence", async state => {
  const rootDir = await createTempDir("interrupted-job");
  const journal = new FileTransactionalJournal({ rootDir });
  const failure = gate(), slow = gate(), entered = gate();
  const cancel = vi.fn(async () => ({ writerStopped: true }));
  const reconcile = vi.fn(async () => state === "running"
    ? { state, jobId: "j", controlHandle: { cancel } }
    : { state: "committed" as const, jobId: "j", writerStopped: true, outcome: { kind: "completed" as const, content: "done" } });
  let starts = 0;
  const read = { version: "1", schema: { type: "object" }, conflictDomain: "test", effectClass: "pure_read" } as const;
  const tools: EngineToolSpec[] = [
    { ...read, name: "reader", executionMode: "background_job", resolveResources: () => ["test:a"], reconcile,
      async execute(_, ctx) {
        starts++;
        if (state === "before-id") await slow.wait;
        return { kind: "accepted", jobId: "j", ownerEpoch: ctx.writerEpoch, deadlineMs: Date.now() + 30_000,
          targetResources: ["test:a"], controlHandle: { cancel } };
      } },
    { ...read, name: "slow", resolveResources: () => ["test:b"],
      async execute() { entered.open(); await slow.wait; return "late"; } },
  ];
  const modelPort: ModelPort = { ...model, async *stream() {
    for (const [sourceIndex, name] of ["reader", "slow"].entries()) {
      const id = { sourceIndex, providerCallId: name };
      yield { type: "tool_call_start", ...id, name };
      yield { type: "tool_call_delta", ...id, argsFragment: "{}" };
      yield { type: "tool_call_end", ...id };
    }
    await failure.wait;
    yield { type: "stream_error", error: new Error("lost stream"), status: 400, retryable: false,
      usage: { ...usage, authoritative: false } };
  } };
  const open = () => createAgentEngine({ modelPort, journal: new FileTransactionalJournal({ rootDir }), autoResumeParked: false });
  const owner = open();
  const first = await owner.open("r", { target, input: "go", tools, limits: { deadlineMs: 9000 } }, "i");
  try {
    await entered.wait;
    if (state === "before-id") await vi.waitFor(() => expect(starts).toBe(1));
    else await vi.waitFor(async () => expect((await journal.read("r", 0)).some(({ entry }) =>
      entry.kind === "writer_state_update" && entry.acceptedJob && entry.jobId === "j")).toBe(true));
    failure.open();
    await vi.waitFor(async () => expect((await journal.snapshot("r"))?.inFlightTurn?.stopReason).toBe("interrupted"));
    if (state === "notified") await owner.submit("r", "proof", { type: "external_job_result",
      jobId: "j", outcome: { kind: "completed", content: "done" }, writerStopped: true });
    const peer = state === "notified" ? first : await open().resume("r", { tools });
    slow.open();
    const terminal = await peer.waitForTerminal();
    expect(starts).toBe(1);
    if (state === "notified") expect(reconcile).not.toHaveBeenCalled();
    else expect(reconcile).toHaveBeenCalledWith(state === "before-id" ? terminal.settlements[0]?.callKey : "j");
    expect(cancel).toHaveBeenCalledTimes(state === "running" ? 1 : 0);
    expect(terminal.settlements.map(s => [s.toolName, s.status])).toEqual([
      ["reader", state === "running" ? "uncertain" : "ok"], ["slow", state === "notified" ? "ok" : "cancelled"],
    ]);
    expect(terminal.unconfirmedEffects.map(u => u.callKey)).toEqual(state === "running" ? [terminal.settlements[0]?.callKey] : []);
    expect(terminal.status).toBe(state === "running" ? "uncertain" : "failed");
  } finally {
    slow.open();
    failure.open();
    await first.waitForTerminal().catch(() => undefined);
    await expect.poll(() => owner.getActiveDriverCount?.()).toBe(0);
  }
}, 12_000);

it.each([5, 8])("protects the hard root while its payer is still receiving a charge of %d", async costMicros => {
  const journal = new MemoryJournal(), submitted = gate(), release = gate();
  const account = new InMemoryBudgetLease({ hardBudget: true, maxCostMicros: 10 });
  const payer: BudgetLease = {
    ...external(account),
    async settle(request) {
      if (request.runId === "a") { submitted.open(); await release.wait; }
      account.settle(request);
    },
  };
  const requests: string[] = [];
  const open = (id: string) => createAgentEngine({ journal, modelPort: { ...model, async *stream({ runId }) {
    requests.push(runId);
    if (runId === "a") yield { type: "stream_error", status: 400, retryable: false,
      error: new Error("partial"), usage: { ...usage, authoritative: false, costMicros } };
    else yield { type: "turn_end", stopReason: "end_turn", usage };
  } } }).open(id, { ...spec, governance: { budgetLease: { ...payer } } }, id);
  const a = await open("a");
  try {
    await submitted.wait;
    const second = await (await open("b")).waitForTerminal();
    expect(second.status).toBe(costMicros === 5 ? "completed" : "limit_exceeded");
    expect(requests).toEqual(costMicros === 5 ? ["a", "b"] : ["a"]);
  } finally {
    release.open();
    await a.waitForTerminal();
  }
}, 10_000);

it("stops a background handle returned inside the tool timeout grace period", async () => {
  const journal = new FileTransactionalJournal({ rootDir: await createTempDir("late-job") });
  const cancel = vi.fn(async () => ({ writerStopped: true }));
  let turns = 0;
  const modelPort: ModelPort = { ...model, async *stream() {
    if (!turns++) {
      const id = { sourceIndex: 0, providerCallId: "read" };
      yield { type: "tool_call_start", ...id, name: "read" };
      yield { type: "tool_call_delta", ...id, argsFragment: "{}" };
      yield { type: "tool_call_end", ...id };
      yield { type: "turn_end", stopReason: "tool_use", usage };
      return;
    }
    yield { type: "turn_end", stopReason: "end_turn", usage };
  } };
  const engine = createAgentEngine({ modelPort, journal, autoResumeParked: false });
  const handle = await engine.open("r", { target, input: "go", limits: { deadlineMs: 4000 }, tools: [{
    name: "read", version: "1", schema: { type: "object" }, conflictDomain: "test", effectClass: "pure_read",
    executionMode: "background_job", timeoutMs: 30, resolveResources: () => ["test:a"],
    async execute(_, ctx) {
      await new Promise<void>(resolve => ctx.abortSignal.addEventListener("abort", () => resolve(), { once: true }));
      return { kind: "accepted", jobId: "j", targetResources: ["test:a"], ownerEpoch: ctx.writerEpoch,
        deadlineMs: Date.now() + 30_000, controlHandle: { cancel } };
    },
  }] }, "i");
  const terminal = await handle.waitForTerminal();
  expect(terminal.status).toBe("uncertain");
  expect(turns).toBe(2);
  expect(cancel).toHaveBeenCalledTimes(1);
}, 7500);

it.each(["unknown", "committed", "settled before claim"] as const)("retains the original stop responsibility after a claim reporting %s", async state => {
  const rootDir = await createTempDir("late-control");
  const entered = gate(), release = gate();
  // The result of the read is relevant only if the claim actually wins
  // before the old driver has committed an uncertain settlement.
  const old = new FileTransactionalJournal({ rootDir });
  const claimed = gate(), recorded = gate();
  const settled = state === "settled before claim";
  const append = old.append.bind(old);
  old.append = async (...args) => {
    const closing = args[2] === 1 && args[3].some(e => e.kind === "fact" && e.event.type === "tool_settled");
    if (closing && !settled) await claimed.wait;
    const result = await append(...args);
    if (closing) recorded.open();
    return result;
  };
  const queries: string[] = [];
  let callKey = "";
  const cancel = vi.fn(async () => ({ writerStopped: true }));
  const tools: EngineToolSpec[] = [{
    name: "job", version: "1", schema: { type: "object" }, conflictDomain: "test", effectClass: "external",
    executionMode: "background_job", resolveResources: () => ["test:a"],
    async reconcile(key) {
      queries.push(key);
      release.open();
      await new Promise(resolve => setTimeout(resolve, 100));
      return state !== "unknown"
        ? { state: "committed", writerStopped: true, outcome: { kind: "completed", content: "ok" } } : { state };
    },
    async execute(_, ctx) {
      callKey = ctx.callKey;
      entered.open();
      await release.wait;
      return { kind: "accepted", jobId: "job-id", ownerEpoch: ctx.writerEpoch, targetResources: ["test:a"],
        deadlineMs: Date.now() + 30_000, controlHandle: { cancel } };
    },
  }];
  const open = (journal = new FileTransactionalJournal({ rootDir })) => createAgentEngine({ journal, autoResumeParked: false,
    modelPort: { ...model, async *stream() {
      const id = { sourceIndex: 0, providerCallId: "j" };
      yield { type: "tool_call_start", ...id, name: "job" };
      yield { type: "tool_call_delta", ...id, argsFragment: "{}" };
      yield { type: "tool_call_end", ...id };
      yield { type: "turn_end", stopReason: "tool_use", usage };
    } },
  });
  const owner = open(old);
  const h = await owner.open("r", { target, input: "go", tools, limits: { deadlineMs: 9000 } }, "i");
  const original = h.waitForTerminal().catch(() => undefined);
  try {
    await entered.wait;
    await owner.submit("r", "cancel", { type: "cancel" });
    if (settled) await recorded.wait;
    const next = await open().resume("r", { tools });
    claimed.open();
    const terminal = await next.waitForTerminal();
    expect(queries).toEqual(settled ? [] : [callKey]);
    release.open();
    expect(terminal.settlements.map(x => x.status)).toEqual([state === "committed" ? "ok" : "uncertain"]);
    if (state !== "committed") await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
    const journal = new FileTransactionalJournal({ rootDir });
    await vi.waitFor(async () => expect(await journal.listUnverifiedWritersInDomain("test")).toHaveLength(0));
    await original;
    expect(cancel).toHaveBeenCalledTimes(state !== "committed" ? 1 : 0);
    expect((await journal.snapshot("r"))?.terminal?.unconfirmedEffects).toHaveLength(state !== "committed" ? 1 : 0);
  } finally { claimed.open(); release.open(); await original; }
}, 12_000);
