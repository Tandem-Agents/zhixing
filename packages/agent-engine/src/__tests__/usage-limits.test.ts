import { expect, it, vi } from "vitest";
import { createTempDir } from "@zhixing-ai/test-utils";
import {
  createAgentEngine, DefaultPolicyGate, FileTransactionalJournal, MemoryJournal,
  type BudgetLease, type EngineToolSpec, type ForegroundResult, type ModelPort, type ModelStreamFrame,
} from "../durable.js";

const target = { provider: "test", model: "m", endpoint: "local", protocol: "openai-responses", authDomain: "a" };
const base = { version: "1", schema: { type: "object" }, conflictDomain: "local" } as const;
const limits = { softMaxInputTokensPerAttempt: 8000, softMaxTotalTokens: 50000 };
const usage = (totalInputTokens: number) => ({
  totalInputTokens, uncachedInputTokens: 200, cacheReadTokens: totalInputTokens - 300, cacheWriteTokens: 100,
  outputTokens: 2, authoritative: true,
});
function* call(name: string, sourceIndex = 0, release?: "after_turn"): Generator<ModelStreamFrame> {
  const key = { sourceIndex, providerCallId: "call-" + sourceIndex };
  yield { type: "tool_call_start", ...key, name };
  yield { type: "tool_call_delta", ...key, argsFragment: "{}" };
  yield { type: "tool_call_end", ...key, release };
}
it.each(["memory", "file"] as const)("returns the closing reply even when it has no text (%s)", async mode => {
  const journal = mode === "file" ? new FileTransactionalJournal({ rootDir: await createTempDir("closed-answer") }) : new MemoryJournal();
  let calls = 0;
  const modelPort: ModelPort = { canContinue: () => false, async *stream() {
    if (++calls === 1) {
      yield { type: "text_delta", text: "draft" };
      yield* call("read");
      yield { type: "turn_end", stopReason: "tool_use", usage: usage(400) };
    } else yield { type: "turn_end", stopReason: "end_turn", usage: usage(400) };
  } };
  const engine = createAgentEngine({ journal, modelPort });
  const handle = await engine.open("run", { target, input: "go", tools: [
    { ...base, name: "read", effectClass: "pure_read", execute: async () => "done" },
  ] }, "input");
  const terminal = await handle.waitForTerminal();
  expect(terminal).toMatchObject({ status: "completed", finalOutputText: "" });
  expect(terminal.settlements).toMatchObject([{ status: "ok" }]);
  const resumed = await createAgentEngine({ journal, modelPort }).resume("run");
  expect(await resumed.waitForTerminal()).toEqual(terminal);
  expect(calls).toBe(2);
});

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { release, wait };
}

it.each([
  [8000, 8002, undefined], [8001, 50000, "context_overflow"],
  [8000, 8001, "budget_exceeded"], [8001, 8002, "budget_exceeded"], [8000, 0, "budget_exceeded"],
] as const)("checks reported %i + 2 against %i after the first response", async (tokens, total, expected) => {
  const sent = vi.fn(), repaired = vi.fn();
  const engine = createAgentEngine({ modelPort: {
    canContinue: () => false, countInputTokensUpperBound: () => 100000,
    async *stream() {
      sent();
      yield { type: "text_delta", text: "answer" };
      yield { type: "turn_end", stopReason: "end_turn", usage: usage(tokens) };
    },
  } });
  const result = await engine.run({
    target, input: "test", limits: { ...limits, softMaxTotalTokens: total },
    contextTransform: { id: "repair", afterTextOnlyTurn: async () => { repaired(); return undefined; } },
  });
  expect(sent).toHaveBeenCalledOnce();
  expect(repaired).toHaveBeenCalledTimes(expected ? 0 : 1);
  expect(result.status).toBe(expected ? "limit_exceeded" : "completed");
  expect(result.error?.code).toBe(expected);
  expect(result.usage).toMatchObject(usage(tokens));
  expect(result.finalOutputText).toBe("answer");
});

it.each(["paid", "interrupted", "lost confirmation", "refused", "missing projection"])("keeps the received usage, earlier read and exact pairs when payment is %s", async mode => {
  const journal = new MemoryJournal(), started = gate(), finish = gate();
  const write = vi.fn(async () => "written"), charges: string[] = [];
  const confirmed = mode !== "refused" && mode !== "missing projection";
  const append = journal.append.bind(journal);
  let writes = 0;
  journal.append = async (...args) => {
    if (args[3].some(e => e.kind === "budget_intent" && e.status === "settled") && ++writes === 1) {
      if (mode === "interrupted") throw Error("receipt interrupted before commit");
      const result = await append(...args);
      if (mode === "lost confirmation") throw Error("receipt confirmation lost");
      return result;
    }
    return append(...args);
  };
  const budgetLease: BudgetLease = {
    authorityId: "account", reserve: () => ({ granted: true, reservedTokens: 9000 }),
    async settle({ attemptId }) {
      charges.push(attemptId);
      finish.release();
      if (!confirmed && charges.length === 1) throw Error("not paid");
    },
    releaseUndelivered() {},
    snapshot: () => ({ hardBudget: false, consumedTokens: 0, consumedCostMicros: 0,
      reservedPendingTokens: 0, reservedPendingCostMicros: 0 }),
  };
  const tools: EngineToolSpec[] = [
    { ...base, name: "read", effectClass: "pure_read", resolveResources: () => ["read"],
      async execute() { started.release(); await finish.wait; return "read evidence"; } },
    { ...base, name: "write", effectClass: "external", resolveResources: () => ["write"], execute: write },
  ];
  const modelPort: ModelPort = { canContinue: () => false, async *stream() {
    yield* call("read");
    await started.wait;
    yield* call("write", 1);
    yield { type: "turn_end", stopReason: "tool_use", usage: usage(8001) };
  } };
  const governance = { budgetLease };
  const run = await createAgentEngine({ journal, modelPort }).open("r", { target, input: "test", limits, tools, governance }, "i");
  const result = await run.waitForTerminal();
  expect(result.status).toBe(confirmed ? "limit_exceeded" : "failed");
  expect(result.usage).toMatchObject(usage(8001));
  expect(result.settlements).toMatchObject([
    { status: "ok", executionStarted: true, content: [{ type: "text", text: "read evidence" }] },
    { status: "cancelled", notStartedReason: confirmed ? "context_overflow" : "dispatch_failed" },
  ]);
  expect(write).not.toHaveBeenCalled();
  const head = await journal.snapshot("r");
  expect(head?.items.filter(i => i.kind === "assistant_turn")).toHaveLength(1);
  expect(head?.items.filter(i => i.kind === "tool_settlement")).toHaveLength(2);
  expect(charges).toHaveLength(1);
  if (confirmed) {
    expect(writes).toBe(mode === "interrupted" ? 2 : 1);
    expect((await journal.read("r")).filter(({ entry }) => entry.kind === "budget_intent" && entry.status === "settled")).toHaveLength(1);
  } else {
    if (mode === "missing projection") {
      const read = journal.snapshot.bind(journal);
      journal.snapshot = async (...args) => {
        const view = await read(...args);
        if (!view) return;
        const { budgetIntents: _omitted, ...partial } = view;
        return partial;
      };
    }
    expect(head?.budgetIntents?.[charges[0]!]).toMatchObject({ paymentPending: true, actualTokens: 8003 });
    const fresh = createAgentEngine({ journal, modelPort });
    expect(await (await fresh.resume("r", { governance })).waitForTerminal()).toEqual(result);
    expect(charges).toEqual([charges[0], charges[0]]);
  }
});

it.each([
  ["together", 8001], ["old first", 8000], ["refusal", 8001], ["new first", 8000],
  ["waiting", 8000], ["compacted", 8001], ["third claim", 8000], ["cancel", 8000],
  ["retiring", 8000], ["narrow", 8001],
] as const)("keeps the original payment across takeover (%s, %i)", async (order, amount) => {
  const rootDir = order === "compacted" ? await createTempDir("pay-cut") : undefined;
  const journal = rootDir ? new FileTransactionalJournal({ rootDir }) : new MemoryJournal();
  const started = gate(), contacted = gate(), original = gate(), reply = gate();
  const posting = gate(), resumePost = gate();
  const charged: string[] = [], calls: string[] = [], write = vi.fn(async () => "written");
  const tools: EngineToolSpec[] = [{ ...base, name: "write", effectClass: "external", execute: write }];
  const modelPort: ModelPort = { canContinue: () => false, async *stream(input) {
    calls.push(input.attemptId);
    if (calls.length > 1) return yield { type: "turn_end", stopReason: "end_turn", usage: usage(300) };
    yield* call("write");
    yield { type: "turn_end", stopReason: "tool_use", usage: usage(amount) };
  } };
  const budgetLease: BudgetLease = {
    authorityId: "payer", reserve: () => ({ granted: true, reservedTokens: 9000 }),
    async settle(req) {
      charged.push(req.attemptId);
      if (charged.length === 1) { started.release(); return original.wait; }
      if (req.attemptId !== calls[0]) return;
      contacted.release();
      await reply.wait;
      if (order === "refusal") throw Error("second reply unavailable");
    },
    releaseUndelivered() {},
    snapshot: () => ({ hardBudget: false, consumedTokens: 0, consumedCostMicros: 0,
      reservedPendingTokens: 0, reservedPendingCostMicros: 0 }),
  };
  const governance = { budgetLease };
  const owner = createAgentEngine({ modelPort, journal });
  const first = await owner.open("r", { target, input: "go", tools, limits, governance }, "i");
  try {
    await started.wait;
    const head = await journal.snapshot("r");
    expect(head?.inFlightTurn).toMatchObject({ mutationsUnlocked: false, budgetSettled: false, usage: usage(amount) });
    expect(write).not.toHaveBeenCalled();
    if (journal instanceof FileTransactionalJournal) await journal.compactRun("r");
    const next = rootDir ? new FileTransactionalJournal({ rootDir }) : journal;
    if (order === "narrow") {
      const read = next.snapshot.bind(next);
      next.snapshot = async (...args) => {
        const head = await read(...args);
        return head && { ...head, budgetIntents: undefined };
      };
    }
    if (order === "retiring" || order === "third claim") {
      const append = journal.append.bind(journal);
      journal.append = async (...args) => {
        if (args[2] === (order === "retiring" ? 1 : 2) &&
            args[3].some(e => e.kind === "in_flight_turn" && e.state?.budgetSettled)) {
          posting.release();
          await resumePost.wait;
        }
        return append(...args);
      };
      if (order === "retiring") { original.release(); await posting.wait; }
    }
    const peer = order === "old first" ? owner : createAgentEngine({ modelPort, journal: next });
    let other = await peer.resume("r", { tools, governance, writerEpoch: 2 });
    if (order !== "together") await contacted.wait;
    if (order === "retiring") resumePost.release();
    if (order === "cancel") await peer.submit("r", "stop", { type: "cancel" });
    if (order !== "new first") original.release();
    if (order !== "together" && order !== "new first" && order !== "narrow") {
      await vi.waitFor(async () => expect((await next.snapshot("r"))?.budgetIntents?.[calls[0]!])
        .toMatchObject({ writerEpoch: 1, status: "settled", actualTokens: amount + 2 }), { timeout: 2000 });
    }
    if (order === "third claim") {
      other = await peer.resume("r", { tools, governance, writerEpoch: 3 });
      resumePost.release();
      expect((await next.snapshot("r"))?.writerEpoch).toBe(3);
    }
    if (!["waiting", "third claim", "retiring", "narrow"].includes(order)) reply.release();
    const terminal = await other.waitForTerminal();
    original.release();
    reply.release();
    expect(await first.waitForTerminal()).toEqual(terminal);
    const within = amount === 8000 && order !== "cancel";
    expect(terminal.status).toBe(order === "cancel" ? "cancelled" : within ? "completed" : "limit_exceeded");
    if (amount === 8001) {
      expect(terminal.error?.code).toBe("context_overflow");
      expect(terminal.settlements).toMatchObject([{ status: "cancelled", notStartedReason: "context_overflow" }]);
    }
    expect(terminal.usage.totalInputTokens).toBe(amount + (within ? 300 : 0));
    expect(write).toHaveBeenCalledTimes(within ? 1 : 0);
    expect(calls).toHaveLength(within ? 2 : 1);
    expect([...new Set(charged)]).toEqual(calls);
    expect(charged.filter(id => id === calls[0]).length).toBeLessThanOrEqual(2);
    const final = (await journal.snapshot("r"))!;
    expect(final.budgetIntents?.[calls[0]!]?.paymentPending).toBeUndefined();
    expect(final.items.filter(i => i.kind === "tool_settlement")).toHaveLength(1);
    expect((await journal.read("r")).filter(r => r.entry.kind === "budget_intent" &&
      r.entry.attemptId === calls[0] && r.entry.status === "settled")).toHaveLength(1);
  } finally { original.release(); reply.release(); resumePost.release(); }
}, 6000);

it.each(["terminal", "deferred", "exact", "total", "inherited", "auth", "rate", "idle"] as const)(
  "projects the foreground child's actual evidence (%s)", async mode => {
    let parent = 0, child = 0;
    const projected: ForegroundResult[] = [], read = vi.fn(async () => "ok");
    const tools: EngineToolSpec[] = [
      { ...base, name: "delegate", executionMode: "foreground", effectClass: "pure_read",
        execute: async () => ({ kind: "delegate", input: "review", allowedTools: ["read"], limits: {
          ...limits, softMaxInputTokensPerAttempt: mode === "inherited" ? 9000 : 8000, maxModelRetriesPerStep: 0,
          softMaxTotalTokens: mode === "total" ? 16003 : 50000, modelIdleTimeoutMs: mode === "idle" ? 60 : 5000,
        } }),
        projectForegroundResult(result) { projected.push(result); return result.error?.code ?? result.finalOutputText; },
      },
      { ...base, name: "read", effectClass: "pure_read", execute: read },
    ];
    const engine = createAgentEngine({ modelPort: {
      canContinue: () => false, async *stream(req) {
        if (req.runId === "p") {
          if (++parent === 1) yield* call("delegate");
          yield { type: "turn_end", stopReason: parent === 1 ? "tool_use" : "end_turn", usage: usage(400) };
          return;
        }
        child++;
        if (mode === "auth" || mode === "rate") {
          yield { type: "stream_error", error: Error("denied"), category: mode === "rate" ? "rate_limit" : "auth",
            status: mode === "rate" ? 429 : 401, retryable: mode === "rate" };
          return;
        }
        if (mode === "idle") {
          yield { type: "turn_start" };
          await new Promise<void>(resolve => req.abortSignal.addEventListener("abort", () => resolve(), { once: true }));
          return;
        }
        const first = child === 1 && mode !== "terminal";
        if (first) yield* call("read", 0, "after_turn");
        else yield { type: "text_delta", text: "child answer" };
        yield { type: "turn_end", stopReason: first ? "tool_use" : "end_turn",
          usage: usage(mode === "exact" || mode === "total" ? 8000 : 8001) };
      },
    } });
    const run = await engine.open("p", { target, input: "review", tools, limits: { ...limits, maxConcurrentTools: 1 } }, "i");
    const result = await run.waitForTerminal();
    expect(result.status).toBe("completed");
    expect(parent).toBe(2);
    const ran = mode === "exact" || mode === "total";
    expect(child, JSON.stringify(result.settlements)).toBe(ran ? 2 : 1);
    expect(projected).toHaveLength(1);
    const evidence = projected[0]!;
    expect(evidence.toolUses).toBe(ran ? 1 : 0);
    expect(read).toHaveBeenCalledTimes(evidence.toolUses);
    expect(evidence.status).toBe(mode === "exact" ? "completed" : mode === "auth" || mode === "rate" ? "failed" : "limit_exceeded");
    if (mode === "rate") expect(evidence.error?.details).toEqual({ category: "rate_limit", status: 429 });
    else if (mode === "auth") expect(evidence.error?.details).toEqual({ category: "auth", status: 401 });
    else if (mode === "idle") expect(evidence.error?.details).toMatchObject({
      kind: "model_idle_timeout", timeoutMs: 60, framesReceived: 1, idleMs: expect.any(Number),
    });
    else {
      expect(evidence.error?.code).toBe(mode === "exact" ? undefined : mode === "total" ? "budget_exceeded" : "context_overflow");
      expect(evidence.usage.totalInputTokens).toBe(ran ? 16000 : 8001);
      expect(evidence.finalOutputText).toBe(ran || mode === "terminal" ? "child answer" : "");
    }
    expect(result.settlements[0]).toMatchObject({ isError: mode !== "exact", content: [{
      type: "text", text: evidence.error?.code ?? evidence.finalOutputText,
    }] });
  });

it.each(["accept", "reject", "draft", "failed"] as const)(
  "keeps the child terminal and lets the formatter only reject an unusable result (%s)", async mode => {
    let parentCalls = 0, childCalls = 0;
    const evidence: ForegroundResult[] = [];
    const journal = new MemoryJournal();
    const modelPort: ModelPort = { canContinue: () => false, async *stream({ runId }) {
      const parent = runId === "p";
      if (!parent && mode === "failed") {
        yield { type: "stream_error", error: Error("failure"), retryable: false };
        return;
      }
      const tool = parent ? ++parentCalls === 1 : ++childCalls === 1 && mode === "draft";
      if (tool) {
        if (!parent) yield { type: "text_delta", text: "preamble" };
        yield* call(parent ? "delegate" : "read");
      }
      yield { type: "turn_end", stopReason: tool ? "tool_use" : "end_turn", usage: usage(400) };
    } };
    const tools: EngineToolSpec[] = [
      { ...base, name: "delegate", executionMode: "foreground", effectClass: "pure_read",
        execute: async () => ({ kind: "delegate", input: "go", allowedTools: ["read"] }),
        projectForegroundResult(result) {
          evidence.push(result);
          if (mode === "accept") return "received";
          if (mode === "failed") return "pretend success";
          return result.finalOutputText || { isError: true, text: "empty answer" };
        } },
      { ...base, name: "read", effectClass: "pure_read", execute: async () => "read" },
    ];
    const parent = await createAgentEngine({ journal, modelPort }).open("p", { target, input: "go", tools }, "i");
    const result = await parent.waitForTerminal();
    expect(result.status).toBe("completed");
    expect(evidence).toHaveLength(1);
    const child = evidence[0]!;
    const status = mode === "failed" ? "failed" : "completed";
    expect(child).toMatchObject({ status, finalOutputText: "", toolUses: mode === "draft" ? 1 : 0 });
    const terminal = (await journal.snapshot(child.runId))!.terminal!;
    expect(terminal).toMatchObject({ status, usage: child.usage });
    expect(result.settlements).toMatchObject([{
      status: mode === "accept" ? "ok" : "error", isError: mode !== "accept",
      content: [{ type: "text", text: mode === "accept" ? "received" : mode === "failed" ? "pretend success" : "empty answer" }],
    }]);
  });

it.each(["before write", "paired", "text", "approval", "unanswered", "job", "total", "both"] as const)(
  "applies narrowed limits to the same billed attempt on compacted takeover (%s)", async mode => {
    const rootDir = await createTempDir("usage-cut");
    const journal = new FileTransactionalJournal({ rootDir }), next = new FileTransactionalJournal({ rootDir });
    const atCut = gate(), release = gate(), append = journal.append.bind(journal);
    const text = mode === "text" || mode === "both", total = mode === "total" || mode === "both";
    const afterPair = mode === "paired" || text, parked = mode === "approval" || mode === "unanswered" || mode === "job";
    let blocked = false, calls = 0, starts = 0;
    journal.append = async (id, version, epoch, entries) => {
      const result = await append(id, version, epoch, entries);
      if (!blocked && !parked && entries.some(e => afterPair
        ? e.kind === "canonical" && e.item.kind === "assistant_turn"
        : e.kind === "in_flight_turn" && e.state?.mutationsUnlocked && e.state.budgetSettled)) {
        blocked = true;
        atCut.release();
        await release.wait;
      }
      return result;
    };
    const tools: EngineToolSpec[] = [{
      ...base, name: "work", effectClass: mode === "paired" ? "pure_read" : "external",
      ...(mode === "job" && { executionMode: "background_job" }),
      resolveResources: () => ["res:work"],
      async execute(_, ctx) {
        starts++;
        if (mode === "job") return { kind: "accepted", ownerEpoch: ctx.writerEpoch, jobId: "j",
          targetResources: ["res:work"], deadlineMs: Date.now() + 30000, finalCommitEpochFenced: true };
        return "finished";
      },
    }];
    const governance = { policyGate: new DefaultPolicyGate({
      allowedTools: ["work"], approvalRequiredTools: mode === "approval" || mode === "unanswered" ? ["work"] : [],
    }) };
    const modelPort: ModelPort = { canContinue: () => false, async *stream() {
      const tool = ++calls === 1 && !text;
      if (tool) yield* call("work");
      else yield { type: "text_delta", text: "answer" };
      yield { type: "turn_end", stopReason: tool ? "tool_use" : "end_turn", usage: usage(8001) };
    } };
    const owner = createAgentEngine({ modelPort, journal, autoResumeParked: false });
    const first = await owner.open("r", { target, input: "start", tools, governance,
      limits: { softMaxInputTokensPerAttempt: mode === "both" ? 8000 : 9000, softMaxTotalTokens: 50000 } }, "input");
    try {
      if (parked) {
        for await (const { event } of owner.observe(first, 0)) if (event.type === "run_parked") break;
        await vi.waitFor(() => expect(owner.getActiveDriverCount!()).toBe(0));
        const state = (await journal.getParkedState("r"))!;
        if (mode !== "unanswered") await owner.submit("r", "done", mode === "job" ? {
          type: "external_job_result", jobId: "j", callKey: state.pendingExternalJobs[0]!.callKey,
          outcome: { kind: "completed", content: "known", isError: false }, writerStopped: true,
        } : { type: "approval_decision", requestId: state.pendingApprovals[0]!.ticket.requestId, approved: true });
      } else await Promise.race([atCut.wait, first.waitForTerminal().then(() => { throw Error("missed claim cut"); })]);
      await journal.compactRun("r");
      const fresh = createAgentEngine({ modelPort, journal: next });
      if (mode === "both") expect((await next.snapshot("r"))?.pendingTerminalAfterTurn?.reason).toBe("context_overflow");
      const run = await fresh.resume("r", { governance, tools, limits: total
        ? { softMaxTotalTokens: 8002, softMaxInputTokensPerAttempt: 10000 } : limits });
      release.release();
      const terminal = await run.waitForTerminal();
      expect(terminal.status).toBe("limit_exceeded");
      expect(terminal.error?.code).toBe(total ? "budget_exceeded" : "context_overflow");
      expect(calls).toBe(1);
      expect(starts).toBe(mode === "paired" || mode === "job" ? 1 : 0);
      expect(terminal.usage).toMatchObject(usage(8001));
      expect(terminal.settlements).toHaveLength(text ? 0 : 1);
      if (starts) expect(terminal.settlements[0]?.status).toBe("ok");
      else if (!text) expect(terminal.settlements[0]?.notStartedReason).toBe(terminal.error?.code);
      if (text) expect(terminal.finalOutputText).toBe("answer");
      const head = (await next.snapshot("r"))!;
      expect(head.persistedSpec?.limits?.softMaxInputTokensPerAttempt).toBe(mode === "total" ? 9000 : 8000);
      expect(head.items.filter(i => i.kind === "assistant_turn")).toHaveLength(1);
      expect(await first.waitForTerminal()).toEqual(terminal);
    } finally { release.release(); }
  }, 15000);
