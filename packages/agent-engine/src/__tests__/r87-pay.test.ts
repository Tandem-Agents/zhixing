import { createTempDir } from "@zhixing-ai/test-utils";
import { beforeEach, expect, it, vi } from "vitest";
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

let authorityId: string;
beforeEach(() => { authorityId = crypto.randomUUID(); });
function external(account: InMemoryBudgetLease): BudgetLease {
  return { authorityId, reserve: request => account.reserve(request), settle: input => account.settle(input),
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

it.each([2, 3])("rechecks a shared hold when the other journal reports %i for a quote of two", async outside => {
  const account = lease(10), journal = new MemoryJournal(), ready = gate(), release = gate();
  const sent: string[] = [];
  const open = (id: string, store: MemoryJournal, budgetLease: BudgetLease, tokens: number) =>
    createAgentEngine({ journal: store, modelPort: {
      ...model, countInputTokensUpperBound: () => tokens - 2,
      async beforeStream() { if (id === "queued") { ready.open(); await release.wait; } },
      async *stream() {
        sent.push(id);
        const actual = id === "other" ? outside : tokens;
        yield { type: "turn_end", stopReason: "end_turn",
          usage: { ...usage, totalInputTokens: actual - 2, uncachedInputTokens: actual - 2 } };
      },
    } }).open(id, { ...spec, governance: { budgetLease } }, id);
  const queued = await open("queued", journal, account, 5);
  try {
    await ready.wait;
    expect((await (await open("shared", journal, lease(10), 3)).waitForTerminal()).status).toBe("completed");
    expect((await (await open("other", new MemoryJournal(), account, 2)).waitForTerminal()).status)
      .toBe(outside === 2 ? "completed" : "limit_exceeded");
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

it.each(["memory", "file"])("a replayed progress report leaves the original bill intact in %s", async backend => {
  const journal = backend === "file" ? new FileTransactionalJournal({ rootDir: await createTempDir("budget-replay") })
    : new MemoryJournal();
  for (const variant of ["before", "after", "conflict"]) {
    const budgetLease = new InMemoryBudgetLease({ leaseId: variant, hardBudget: true, maxTotalTokens: 9, maxCostMicros: 9 });
    const progress = { type: "usage", frameSeq: 1, usage: { ...usage, outputTokens: 0 } } as const;
    const sent: number[] = [];
    const engine = createAgentEngine({ journal, modelPort: {
      ...model,
      async *stream(request) {
        sent.push(request.maxOutputTokens);
        yield progress;
        yield { type: "text_delta", text: "done", frameSeq: 2 };
        if (variant === "before") yield progress;
        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn", usage: { ...usage, outputTokens: 1 } };
        if (variant === "after") yield structuredClone(progress);
        if (variant === "conflict") yield { ...progress, usage: { ...usage, outputTokens: 16 } };
      },
    } });
    const run = async (id: string, maxOutputTokens: number) =>
      (await engine.open(variant + id, { ...spec, maxOutputTokens, governance: { budgetLease } }, id)).waitForTerminal();
    const first = await run("first", 6);
    const trusted = variant !== "conflict";
    expect(first.usage.authoritative).toBe(trusted);
    expect(budgetLease.snapshot()).toMatchObject({
      consumedTokens: trusted ? 4 : 0, consumedCostMicros: trusted ? 4 : 0,
      reservedPendingTokens: trusted ? 0 : 19, reservedPendingCostMicros: trusted ? 0 : 19,
    });
    if (trusted) expect(first.finalOutputText).toBe("done");
    expect((await run("second", 2)).status).toBe(trusted ? "completed" : "limit_exceeded");
    expect(sent).toEqual(trusted ? [6, 2] : [6]);
  }
});

it.each(["before", "after", "amendment"])("bounds a silent %s receipt without a run deadline", async cut => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const account = lease(20), ready = gate(), release = gate();
  const held = () => { ready.open(); return release.wait; };
  const payer: BudgetLease = {
    ...external(account), authorityId: crypto.randomUUID(),
    reserve(request) {
      const receipt = account.reserve(request);
      return { ...receipt,
        async enter(begin) {
          if (cut === "before") await held();
          const answer = await begin();
          if (cut === "after") await held();
          return answer;
        },
        observer: { observe: () => cut === "amendment" ? held() : undefined },
      };
    },
  };
  const engine = createAgentEngine({ modelPort: model });
  try {
    const result = engine.run({ ...spec, limits: { modelIdleTimeoutMs: 0 }, governance: { budgetLease: payer } });
    await Promise.race([ready.wait, result.then(() => { throw Error("missed receipt"); })]);
    await vi.advanceTimersByTimeAsync(60_100);
    expect((await result).status).toBe("limit_exceeded");
    expect(account.snapshot()).toMatchObject({ consumedTokens: cut === "before" ? 0 : 5, reservedPendingTokens: 0 });
    expect(vi.getTimerCount()).toBe(0);
  } finally { release.open(); vi.useRealTimers(); }
});

it.each(["before", "during"].flatMap(cut => [true, false].flatMap(shared =>
  [0, 2].map(spent => ({ cut, shared, spent })))))(
  "includes $spent tokens paid $cut this charge (shared=$shared)", async ({ cut, shared, spent }) => {
    const account = lease(10, crypto.randomUUID()), reading = gate(), release = gate(), sent: string[] = [];
    const before = { runId: "earlier", attemptId: "earlier", estimatedInputTokens: 0, effectiveMaxOutputTokens: spent,
      pricingKnown: false };
    const spend = () => {
      account.reserve(before);
      account.settle({ ...before, terminalUsageMissing: false, usage: {
        ...usage, totalInputTokens: 0, uncachedInputTokens: 0, outputTokens: spent,
      } });
    };
    if (cut === "before") spend();
    const engine = createAgentEngine({ journal: shared ? new MemoryJournal() : undefined, modelPort: { ...model,
      countInputTokensUpperBound: ({ runId }) => runId === "a" ? 3 : 0,
      async *stream({ runId }) {
        sent.push(runId);
        yield { type: "turn_end", stopReason: "end_turn", usage: runId === "a"
          ? { ...usage, totalInputTokens: 6, cacheReadTokens: 3 }
          : { ...usage, totalInputTokens: 0, uncachedInputTokens: 0 } };
        if (runId === "a") { reading.open(); await release.wait; }
      },
    } });
    const start = async (id: string) => (await engine.open(id, { ...spec, governance: { budgetLease: {
      ...external(account), authorityId: account.leaseId, reserve(request) {
        const { granted, reservedTokens } = account.reserve(request);
        return { granted, reservedTokens };
      },
    } } }, id)).waitForTerminal();
    const first = start("a");
    try {
      await Promise.race([reading.wait, first.then(() => { throw Error("missed reading"); })]);
      if (cut === "during") spend();
      expect((await start("b")).status).toBe(spent ? "limit_exceeded" : "completed");
      expect(sent).toEqual(spent ? ["a"] : ["a", "b"]);
    } finally { release.open(); await first; }
    expect(account.snapshot()).toMatchObject({ consumedTokens: 10, reservedPendingTokens: 0 });
  });

it.each(["before", "after", "initial", "trailer", "partial"].flatMap(cut =>
  ["continue", "cancel", "deadline"].map(stop => ({ cut, stop }))))(
  "does not hold the driver for an external receipt at $cut ($stop)", async ({ cut, stop }) => {
    const journal = new MemoryJournal(), account = lease(10);
    const reached = gate(), release = gate(), left = gate();
    const sent: string[] = [], charged: string[] = [], withdrawn: string[] = [];
    const hold = async () => {
      reached.open();
      await release.wait;
      left.open();
    };
    const payer: BudgetLease = {
      ...external(account),
      reserve(request) {
        const reservation = account.reserve(request);
        return { ...reservation, revoke: undefined, async enter(begin) {
          if (cut === "before") await hold();
          const result = await begin();
          if (cut === "after") await hold();
          return result;
        }, observer: { async observe(bill) {
          reservation.observer!.observe(bill);
          if (cut !== "before" && cut !== "after") await hold();
        } } };
      },
      releaseUndelivered(id) { withdrawn.push(id); account.releaseUndelivered(id); },
      settle(input) { charged.push(input.attemptId); account.settle(input); },
    };
    const bill = { ...usage, totalInputTokens: 6, cacheReadTokens: 3 };
    const engine = createAgentEngine({ journal, modelPort: { ...model, async *stream(request) {
      sent.push(request.attemptId);
      if (cut === "trailer") yield { type: "text_delta", text: "a" };
      if (cut === "partial") yield { type: "usage", usage: bill };
      yield { type: "turn_end", stopReason: "end_turn", usage: bill };
    } } });
    const run = await engine.open("r", { ...spec, governance: { budgetLease: payer },
      ...(stop === "deadline" && { limits: { deadlineMs: 220 } }) }, "i");
    const terminal = run.waitForTerminal();
    try {
      await Promise.race([reached.wait, terminal.then(() => { throw Error("missed receipt"); })]);
      if (stop === "continue") release.open();
      if (stop === "cancel") await engine.submit("r", "stop", { type: "cancel" });
      const result = await terminal;
      expect(result.status).toBe(stop === "deadline" ? "limit_exceeded" : stop === "cancel" ? "cancelled" : "completed");
      const [intent] = Object.values((await journal.snapshot("r"))!.budgetIntents!);
      const neverSent = cut === "before" && stop !== "continue";
      const partial = cut === "partial" && stop !== "continue";
      expect(result.usage.totalInputTokens + result.usage.outputTokens).toBe(neverSent ? 0 : 8);
      expect(intent!.status).toBe(neverSent ? "released" : partial ? "reserved" : "settled");
      release.open();
      await left.wait;
      await new Promise(resolve => setImmediate(resolve));
      expect(sent).toEqual(neverSent ? [] : [intent!.attemptId]);
      expect(charged).toEqual(sent);
      expect(withdrawn).toEqual(neverSent ? [intent!.attemptId] : []);
      expect(account.snapshot()).toMatchObject({
        consumedTokens: neverSent || partial ? 0 : 8, reservedPendingTokens: partial ? 8 : 0,
      });
      expect((await run.getSnapshot())!.terminal).toEqual(result);
    } finally { release.open(); }
  });

it.each(["one engine", "two engines", "separate accounts", "two journals", "private first", "private peer", "narrow"].flatMap(owner =>
  [5, 8].flatMap(tokens => [true, false].map(queued => ({ owner, tokens, queued })))))(
  "binds bare budget clients by account ($owner, reported=$tokens, queued=$queued)", async ({ owner, tokens, queued }) => {
    const first = lease(owner === "narrow" ? 15 : 10, crypto.randomUUID());
    const peer = owner === "separate accounts" ? lease(10, crypto.randomUUID()) : first;
    const client = (account: InMemoryBudgetLease, id: string): BudgetLease => ({
      ...external(account), authorityId: account.leaseId,
      ...(owner === "narrow" && id === "b" && {
        snapshot: () => ({ ...account.snapshot(), maxTotalTokens: 10 }),
      }),
      reserve(request) {
        const { granted, reservedTokens } = account.reserve(request);
        return { granted, reservedTokens };
      },
    });
    const reading = gate(), release = gate(), ready = gate(), begin = gate(), sent: string[] = [];
    const engine = (side: string) => createAgentEngine({
      journal: owner === "two journals" || (owner.startsWith("private ") && owner !== "private " + side)
        ? new MemoryJournal() : undefined,
      modelPort: {
        ...model,
        async beforeStream({ runId }) { if (queued && runId === "b") { ready.open(); await begin.wait; } },
        async *stream({ runId }) {
          sent.push(runId);
          if (runId === "a" && queued) await ready.wait;
          yield { type: "turn_end", stopReason: "end_turn", usage: runId === "b" ? usage :
            { ...usage, totalInputTokens: tokens - 2, cacheReadTokens: tokens - 5 } };
          if (runId === "a") { reading.open(); await release.wait; }
        },
      },
    });
    const core = engine("first");
    const other = owner === "one engine" || owner === "separate accounts" ? core : engine("peer");
    const open = async (id: string) => (await (id === "b" ? other : core)
      .open(id, { ...spec, governance: { budgetLease: client(id === "a" ? first : peer, id) } }, id)).waitForTerminal();
    const a = open("a");
    try {
      const b = queued ? open("b") : undefined;
      await Promise.race([reading.wait, a.then(() => { throw Error("missed reading"); })]);
      const allow = tokens === 5 || first !== peer;
      expect(first.snapshot().reservedPendingTokens).toBe(queued && first === peer ? 10 : 5);
      begin.open();
      expect((await (b ?? open("b"))).status).toBe(allow ? "completed" : "limit_exceeded");
      expect(sent).toEqual(allow ? ["a", "b"] : ["a"]);
    } finally { release.open(); ready.open(); begin.open(); await a; }
    expect((await a).status).toBe("completed");
    expect(first.snapshot()).toMatchObject({ consumedTokens: tokens === 5 && first === peer ? 10 : tokens,
      reservedPendingTokens: 0 });
  });

it.each(["private", "external alias", "memory", "file"].flatMap(backend =>
  [
    { reported: 5, next: 5, allowed: true },
    { reported: 8, next: 5, allowed: false },
    { reported: 8, next: 2, allowed: true },
    { reported: 3, next: 6, allowed: false },
    { reported: 8, next: 5, allowed: false, queued: true },
    { reported: 5, next: 5, allowed: true, queued: true },
    { reported: 8, next: 5, allowed: false, cost: true },
    { reported: 5, next: 5, allowed: true, cost: true },
  ].map(row => ({ backend, queued: false, cost: false, ...row }))))(
  "retains a live $backend reading of $reported before spending $next (queued=$queued, cost=$cost)",
  async ({ backend, reported, next, allowed, queued, cost }) => {
    const rootDir = backend === "file" && await createTempDir("live-charge");
    const memory = backend === "memory" ? new MemoryJournal() : undefined;
    const store = () => rootDir ? new FileTransactionalJournal({ rootDir }) : memory;
    const account = () => new InMemoryBudgetLease({
      leaseId: "pool", ...(cost ? { maxCostMicros: 10 } : { maxTotalTokens: 10 }),
    });
    const shared = account(), received = gate(), release = gate(), ready = gate(), start = gate();
    const sent: string[] = [];
    const first = cost ? { ...usage, costMicros: reported }
      : { ...usage, totalInputTokens: reported - 2, uncachedInputTokens: Math.min(3, reported - 2),
          cacheReadTokens: Math.max(0, reported - 5) };
    const open = (id: string) => {
      const journal = store();
      const budgetLease = backend === "external alias" ? external(shared)
        : journal && id === "peer" ? account() : shared;
      return createAgentEngine({ journal, modelPort: {
        ...model,
        countInputTokensUpperBound: () => id === "peer" ? next - 2 : 3,
        async beforeStream() { if (queued && id === "peer") { ready.open(); await start.wait; } },
        async *stream() {
          sent.push(id);
          if (id === "peer") {
            yield { type: "turn_end", stopReason: "end_turn", usage: {
              ...usage, totalInputTokens: next - 2, uncachedInputTokens: next - 2,
            } };
            return;
          }
          if (queued) await ready.wait;
          const end = { type: "turn_end", stopReason: "end_turn", usage: first } as const;
          if (queued || cost) yield end;
          else yield { type: "usage", usage: first };
          received.open();
          await release.wait;
          if (!queued && !cost) yield end;
        },
      } }).open(id, { ...spec, governance: { budgetLease } }, id);
    };
    const handle = await open("first");
    const terminal = handle.waitForTerminal();
    try {
      const peer = queued ? open("peer") : undefined;
      await Promise.race([received.wait, terminal.then(() => { throw Error("missed the in-flight charge"); })]);
      if (!queued) {
        const snapshot = shared.snapshot();
        expect(snapshot.consumedTokens).toBe(0);
        expect(cost ? snapshot.reservedPendingCostMicros : snapshot.reservedPendingTokens).toBe(Math.max(5, reported));
        if (rootDir || memory) {
          const [hold] = Object.values((await handle.getSnapshot())!.budgetIntents!);
          expect(hold!.status).toBe("reserved");
          expect(hold!.reconcileDeadlineMs).toBeUndefined();
          expect(hold!.paymentPending).toBeUndefined();
        }
      }
      start.open();
      const result = await (await (peer ?? open("peer"))).waitForTerminal();
      expect(result.status).toBe(allowed ? "completed" : "limit_exceeded");
      expect(sent).toEqual(allowed ? ["first", "peer"] : ["first"]);
    } finally { start.open(); release.open(); await terminal; }
    expect((await terminal).status).toBe("completed");
    const consumed = shared.snapshot();
    expect(cost ? consumed.consumedCostMicros : consumed.consumedTokens)
      .toBe(reported + (allowed && !rootDir && !memory ? next : 0));
  }, 12_000);

it("keeps an increased hold through compaction and takeover without a fabricated closed turn", async () => {
  const rootDir = await createTempDir("open-charge");
  const journal = new FileTransactionalJournal({ rootDir });
  const received = gate(), leave = gate(), sent: string[] = [];
  const budgetLease = lease(10);
  const owner = createAgentEngine({ journal, modelPort: { ...model, async *stream({ attemptId }) {
    sent.push(attemptId);
    yield { type: "usage", usage: { ...usage, totalInputTokens: 6, cacheWriteTokens: 3 } };
    received.open(); await leave.wait;
  } } });
  const handle = await owner.open("first", { ...spec, governance: { budgetLease } }, "i");
  const old = handle.waitForTerminal().catch(() => undefined);
  try {
    await Promise.race([received.wait, old.then(() => { throw Error("missed charge"); })]);
    await journal.compactRun("first");
    const cold = new FileTransactionalJournal({ rootDir });
    const prior = (await cold.snapshot("first"))!;
    expect(prior.budgetIntents?.[sent[0]!]).toMatchObject({ status: "reserved", reservedTokens: 8 });
    expect(prior.inFlightTurn).toBeFalsy();
    const peer = createAgentEngine({ journal: cold, modelPort: { ...model, async *stream({ attemptId }) {
      sent.push(attemptId); yield { type: "turn_end", stopReason: "end_turn", usage };
    } } });
    const result = await (await peer.resume("first")).waitForTerminal();
    expect(result.status).toBe("limit_exceeded");
    expect(result.usage).toMatchObject({ totalInputTokens: 6, cacheWriteTokens: 3, outputTokens: 2, authoritative: false });
    expect(sent).toHaveLength(1);
    const resumed = (await cold.snapshot("first"))!;
    expect(resumed.budgetIntents?.[sent[0]!]).toMatchObject({ reservedTokens: 8, conservativeSettled: true });
    expect(resumed.items.some(item => item.kind === "assistant_turn")).toBe(false);
  } finally { leave.open(); await old; }
}, 12_000);

it.each(["memory", "file"])("preserves an interrupted reading across two consecutive claims in %s", async backend => {
  const rootDir = backend === "file" && await createTempDir("charge-claims");
  const memory = new MemoryJournal();
  const store = () => rootDir ? new FileTransactionalJournal({ rootDir }) : memory;
  const ready = gate(), release = gate(), second = gate(), leave = gate();
  const sent: string[] = [];
  const open = (writer: number) => createAgentEngine({ journal: store(), modelPort: {
    ...model,
    async countInputTokensUpperBound() {
      if (writer === 1) { second.open(); await leave.wait; }
      return 3;
    },
    async *stream({ attemptId }) {
      sent.push(attemptId);
      if (!writer) {
        yield { type: "usage", usage: { ...usage, totalInputTokens: 6, cacheWriteTokens: 3 } };
        ready.open();
        await release.wait;
      } else yield { type: "turn_end", stopReason: "end_turn", usage };
    },
  } });
  const first = await open(0).open("r", { ...spec, governance: { budgetLease: lease(15) } }, "i");
  const done = first.waitForTerminal().catch(() => undefined);
  try {
    await Promise.race([ready.wait, done.then(() => { throw Error("missed first contact"); })]);
    const next = await open(1).resume("r");
    await Promise.race([second.wait, next.waitForTerminal().then(() => { throw Error("missed retry"); })]);
    if (rootDir) await new FileTransactionalJournal({ rootDir }).compactRun("r");
    const interrupted = (await store().snapshot("r"))!;
    expect(interrupted.budgetIntents?.[sent[0]!]?.paymentBasis).toBeUndefined();
    expect(interrupted.facts.filter(f => f.type === "budget_updated" && f.attemptId === sent[0]))
      .toEqual([expect.objectContaining({ usageDelta: expect.objectContaining({ cacheWriteTokens: 3 }) })]);
    const result = await (await open(2).resume("r")).waitForTerminal();
    expect(result.status).toBe("completed");
    expect(sent).toHaveLength(2);
    expect(result.usage).toMatchObject({ totalInputTokens: 9, cacheWriteTokens: 3, outputTokens: 4, authoritative: false });
    expect((await store().snapshot("r"))?.terminal).toEqual(result);
  } finally { release.open(); leave.open(); await done; }
}, 12_000);

it.each([2, 8])("prices a clarified partial bill against the original %i cost grant", async grant => {
  const rootDir = await createTempDir("repriced-bill");
  const rates = { ...pricing, inputPerMillionMicros: 0, cacheReadPerMillionMicros: 0, cacheWritePerMillionMicros: 0 };
  const account = () => new InMemoryBudgetLease({ leaseId: "pool", maxCostMicros: 10 });
  const lease = account(), sent: string[] = [];
  const engine = (journal: FileTransactionalJournal) => createAgentEngine({ journal, modelPort: {
    ...model,
    async *stream({ runId }) {
      sent.push(runId);
      if (runId === "first") yield { type: "usage", usage: {
        ...usage, totalInputTokens: 0, uncachedInputTokens: 0, outputTokens: 0, unattributedTokens: 10, authoritative: false,
      } };
      yield { type: "turn_end", stopReason: "end_turn", usage };
    },
  } });
  const journal = new FileTransactionalJournal({ rootDir });
  const first = await engine(journal).open("first", {
    ...spec, pricing: rates, maxOutputTokens: grant, governance: { budgetLease: lease },
  }, "i");
  const result = await first.waitForTerminal();
  expect(result.usage).toMatchObject({ totalInputTokens: 3, outputTokens: 2, unattributedTokens: 5, authoritative: false });
  const cost = Math.max(grant, 7), tokens = Math.max(grant + 3, 10);
  expect(lease.snapshot()).toMatchObject({ reservedPendingTokens: tokens, reservedPendingCostMicros: cost });
  await journal.compactRun("first");
  const reopened = new FileTransactionalJournal({ rootDir });
  const [hold] = Object.values((await reopened.snapshot("first"))!.budgetIntents!);
  expect(hold).toMatchObject({ reservedTokens: tokens, reservedCostMicros: cost, conservativeSettled: true });
  expect((await reopened.snapshot(root))!.coordinationState!.attempts).toMatchObject({
    [hold!.attemptId]: { reservedTokens: tokens, reservedCostMicros: cost, conservativeRetained: true },
  });
  const peer = await engine(reopened).open("peer", {
    ...spec, pricing: rates, maxOutputTokens: 3, governance: { budgetLease: account() },
  }, "p");
  expect((await peer.waitForTerminal()).status).toBe(grant === 2 ? "completed" : "limit_exceeded");
  expect(sent).toEqual(grant === 2 ? ["first", "peer"] : ["first"]);
}, 12_000);

it.each([3, 6])("holds an unconfirmed first reply of %i input tokens without adopting it", async reported => {
  const journal = new MemoryJournal(), budgetLease = lease(10), sent: string[] = [];
  const admit = journal.admitStart.bind(journal);
  journal.admitStart = (request, begin) => {
    if (request.runId !== "first") return admit(request, begin);
    begin();
    throw Error("missing admission");
  };
  const owner = createAgentEngine({ journal, modelPort: { ...model, async *stream({ runId }) {
    sent.push(runId);
    yield { type: "turn_end", stopReason: "end_turn", usage: {
      ...usage, totalInputTokens: reported, uncachedInputTokens: reported,
    } };
  } } });
  const run = async (id: string) => (await owner.open(id, { ...spec, governance: { budgetLease } }, id)).waitForTerminal();
  expect(await run("first")).toMatchObject({
    status: "failed", error: { code: "journal_error" }, usage: { totalInputTokens: 0, authoritative: false },
  });
  const state = (await journal.snapshot("first"))!;
  expect(state.modelAdmission).toBeUndefined();
  expect(state.items.some(i => i.kind === "assistant_turn")).toBe(false);
  expect(Object.values(state.budgetIntents!)).toMatchObject([{
    status: "reserved", conservativeSettled: true, reservedTokens: reported + 2,
  }]);
  expect(budgetLease.snapshot()).toMatchObject({ consumedTokens: 0, reservedPendingTokens: reported + 2 });
  expect((await run("peer")).status).toBe(reported === 3 ? "completed" : "limit_exceeded");
  expect(sent).toEqual(reported === 3 ? ["first", "peer"] : ["first"]);
});
