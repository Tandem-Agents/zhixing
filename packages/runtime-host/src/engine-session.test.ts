import { expect, it } from "vitest";
import {
  DefaultPolicyGate, MemoryJournal, createAgentEngine,
  type ModelPort,
  type PolicyAuthorizationContext,
} from "@zhixing-ai/agent-engine";
import type { RunTurnOptions } from "@zhixing-ai/owner-kernel/types";
import { bindLeaseMeter, modelAttemptUsageId, type ResourceLease } from "@zhixing-ai/core/contracts";
import { assignmentBudget, conversationModelPort, conversationPolicy, projectTerminal, proposalWindow } from "./engine-session.js";

const proposal = "propose_advancement";
const controls = new Map([[proposal, () => undefined]]);
const calls = [
  { callKey: "r", name: "read" },
  { callKey: "p", name: proposal },
  { callKey: "w", name: "write" },
];
const info = {
  provider: "script",
  endpoint: "fixture",
  authDomain: "test",
  model: "test",
  protocol: "openai-responses",
};

it.each([
  ["none", true, true],
  ["none", false, false],
  ["started", true, false],
  ["unknown", true, false],
] as const)("uses %s with trusted enablement %s for both stream and execution", async (priorToolActivity, enabled, canPropose) => {
  const options: RunTurnOptions = {
    turnContext: {
      turnId: "turn",
      turnOrigin: { channel: "rpc", triggeredBy: "owner", enabledControls: enabled ? [proposal] : [] },
    },
    authorizeToolExecution: () => [],
  };
  const source = (async function* () {
    yield { type: "tool_call_end" as const, sourceIndex: 0, frameSeq: 8, providerCallId: "r" };
    yield { type: "text_delta" as const, text: "progress", frameSeq: 9 };
  })();
  const model: ModelPort = { canContinue: () => false, stream: () => source };
  const window = proposalWindow("run", options, controls);
  const port = conversationModelPort(model, options, window);
  const delivered = [];
  const stream = port.stream({
    runId: "run",
    attemptId: "attempt",
    target: info,
    priorToolActivity,
    messages: [],
    tools: [],
    maxOutputTokens: 1,
    abortSignal: new AbortController().signal,
  });
  if (!canPropose) expect(stream).toBe(source);
  for await (const frame of stream) delivered.push(frame);
  expect(delivered).toEqual([
    {
      type: "tool_call_end",
      sourceIndex: 0,
      frameSeq: 8,
      providerCallId: "r",
      ...(canPropose ? { release: "after_turn" } : {}),
    },
    { type: "text_delta", text: "progress", frameSeq: 9 },
  ]);
  const gate = conversationPolicy(
    new DefaultPolicyGate({ allowedTools: calls.map((c) => c.name) }),
    options,
    "subject",
    window,
  );
  for (const { callKey, name } of calls) {
    const context: PolicyAuthorizationContext = {
      attempt: { attemptId: "attempt", priorToolActivity, closedCalls: calls },
      runId: "run",
      writerEpoch: 3,
      callKey,
      toolName: name,
      args: {},
      argsDigest: "arguments",
      conflictDomain: "test",
      targetResources: [],
      effectClass: name === "read" ? "pure_read" : "stateful_local",
    };
    const expected =
      canPropose && name === proposal
        ? { decision: "allow", terminateAfterCall: true }
        : { decision: "deny" };
    expect(await gate.authorize(context)).toMatchObject(expected);
    expect(await gate.reauthorizeOnAcquire!(context)).toMatchObject(expected);
    expect(await gate.authorize({ ...context, runId: "child" })).toMatchObject({ decision: "deny" });
  }
});

it.each([
  ["write first, eligible", true, "write", [proposal]],
  ["write first, ineligible", false, "write", []],
  ["read already entered", false, "started", ["read"]],
  ["read awaiting permission", false, "authorize", []],
  ["read awaiting inline approval", false, "approval", []],
  ["read inspecting an approval target", false, "inspect", []],
  ["read rechecking under lock", false, "acquire", []],
  ["read queued at execution", false, "queue", []],
  ["slow read without a proposal", false, "normal", ["read", "write"]],
] as const)("preserves actual entry across a closed proposal (%s)", async (_, enabled, phase, expected) => {
  const options: RunTurnOptions = {
    turnContext: {
      turnId: "turn",
      turnOrigin: { channel: "rpc", triggeredBy: "owner", enabledControls: enabled ? [proposal] : [] },
    },
    authorizeToolExecution: () => [],
  };
  const names = phase === "write" ? ["write", proposal, "read"] : phase === "normal" ? ["read", "write"] : ["read", proposal, "write"];
  const started: string[] = [];
  const reached = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const pause = () => { reached.resolve(); return release.promise; };
  const window = proposalWindow("run", options, controls);
  const policyGate = conversationPolicy({
    async authorize({ toolName, argsDigest, targetResources, effectClass }) {
      if (toolName === "read" && (phase === "approval" || phase === "inspect")) return { decision: "require_approval", policyRev: "test",
        ticket: { requestId: "r", toolName, argsDigest, targetResources, effectClass,
          requiresCrossRestartDurability: false, deadlineMs: Date.now() + 30_000 } };
      if (toolName === "read" && phase === "authorize") await pause();
      return { decision: "allow", policyRev: "test" };
    },
    async reauthorizeOnAcquire({ toolName }) {
      if (toolName === "read" && (phase === "acquire" || phase === "normal")) await pause();
      return { decision: "allow", policyRev: "test" };
    },
  }, options, "subject", window);
  let turns = 0, lookups = 0;
  const modelPort = conversationModelPort({
    canContinue: () => false,
    async *stream() {
      if (turns++) return yield { type: "turn_end", stopReason: "end_turn" };
      for (const [sourceIndex, name] of names.entries()) {
        const id = { sourceIndex, providerCallId: name };
        yield { type: "tool_call_start", name, ...id };
        yield { type: "tool_call_delta", argsFragment: "{}", ...id };
        yield { type: "tool_call_end", ...id };
        if (sourceIndex === 0 && name === "read") await reached.promise;
      }
      release.resolve();
      yield { type: "turn_end", stopReason: "tool_use" };
    },
  }, options, window);
  const engine = createAgentEngine({ modelPort, journal: new MemoryJournal() });
  const handle = await engine.open("run", {
    target: info, input: "work", governance: { policyGate },
    tools: names.map(name => ({
      name, version: "1", schema: { type: "object" }, conflictDomain: "test",
      effectClass: name === "read" ? "pure_read" : "external",
      ...(phase === "inspect" && { async inspectResourceVersion() { await pause(); return "v1"; } }),
      resolveResources() {
        if (name === "write" && phase === "write") { lookups++; throw Error("offline"); }
        return ["test:" + name];
      },
      async execute(_args, ctx) {
        if (phase === "queue" && name === "read") await pause();
        return ctx.atStart!(async () => { started.push(name); reached.resolve(); return "ok"; });
      },
    })),
  }, "input");
  if (phase === "approval") for await (const { event } of engine.observe(handle)) {
    if (event.type === "run_parked") { reached.resolve(); break; }
  }
  const result = await handle.waitForTerminal();
  if (phase === "approval") expect(result.settlements[0]?.notStartedReason).toBe("policy_denied");
  if (phase === "inspect") expect((await handle.getSnapshot())?.facts.filter(f => f.type === "approval_requested")).toEqual([]);
  if (phase === "write") expect(lookups).toBeGreaterThan(0);
  expect(started).toEqual(expected);
  expect(result.settlements.filter(s => s.executionStarted).map(s => s.toolName)).toEqual(expected);
  expect(result.settlements.map(s => s.toolName)).toEqual(names);
  expect(result.status).toBe("completed");
  expect(turns).toBe(enabled ? 1 : 2);
});

it.each([false, true])("checks the live model authority at the first call (replace=%s)", async replace => {
  const journal = new MemoryJournal(), admit = journal.admitStart!.bind(journal);
  let generation = 1, calls = 0, checked = 0;
  journal.admitStart = (request, begin) => {
    if (replace) generation++;
    return admit(request, begin);
  };
  const options = {
    engineRun: { async authorize() {
      const prior = generation;
      return () => { checked++; if (generation !== prior) throw new Error("changed"); };
    } },
  } as RunTurnOptions;
  const modelPort = conversationModelPort({
    canContinue: () => false,
    async *stream() { calls++; yield { type: "turn_end", stopReason: "end_turn" }; },
  }, options, proposalWindow("r", options, new Map()));
  const engine = createAgentEngine({ journal, modelPort });
  const result = await (await engine.open("r", { target: info, input: "work" }, "i")).waitForTerminal();
  expect(checked).toBe(1);
  expect([calls, result.status]).toEqual(replace ? [0, "failed"] : [1, "completed"]);
});

it.each(["openai-responses", "openai-compatible"])(
  "delivers a refusal and its incomplete usage to the host without publishing private reasoning (%s)", async protocol => {
    const target = { ...info, protocol };
    const modelPort: ModelPort = { canContinue: () => false, async *stream() {
      yield { type: "reasoning_start" };
      yield { type: "reasoning_end", block: { type: "reasoning", origin: target, summaryText: "private" } };
      yield { type: "text_delta", text: "No", refusal: true };
      yield { type: "text_delta", text: " thanks." };
      yield { type: "turn_end", stopReason: "end_turn", usage: { totalInputTokens: 0, uncachedInputTokens: 0,
        cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 2, unattributedTokens: 6, authoritative: false } };
    } };
    const handle = await createAgentEngine({ modelPort }).open("reply", { target, input: "go" }, "input");
    const terminal = await handle.waitForTerminal();
    expect(terminal.finalOutputText).toBe("No thanks.");
    const result = projectTerminal((await handle.getSnapshot())!, { role: "user", content: [{ type: "text", text: "go" }] }, {});
    expect(result.agentResult).toMatchObject({ reason: "completed", usage: { inputTokens: 0, outputTokens: 2, unattributedTokens: 6 } });
    expect(result.newMessages?.find(m => m.role === "assistant")?.content.filter(b => b.type === "text"))
      .toMatchObject([{ type: "text", text: "No thanks." }]);
  });

it("does not convert a live governor reservation into a permanent account debit", async () => {
  const id = crypto.randomUUID();
  const lease = { budget: { maxTokens: 10, maxCalls: 3 }, digest: id } as ResourceLease;
  const bind = () => bindLeaseMeter({ ...lease }, id + ":model", async () => {}).meter;
  const prior = bind();
  const hold = await prior.reserve({ attemptId: "earlier", tokenUpperBound: 5 });
  const sent: string[] = [];
  const budget = () => assignmentBudget({ assignmentId: id, modelCallResourceMeter: bind() });
  const engine = createAgentEngine({ modelPort: {
    canContinue: () => false, countInputTokensUpperBound: () => 3,
    async *stream({ runId }) {
      sent.push(runId);
      yield { type: "turn_end", stopReason: "end_turn", usage: {
        totalInputTokens: 3, uncachedInputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0,
        outputTokens: 2, authoritative: true,
      } };
    },
  } });
  const run = async (name: string) => (await engine.open(name, { target: info, input: "work", maxOutputTokens: 2,
    governance: { budgetLease: budget() } }, name)).waitForTerminal();
  expect((await run("first")).status).toBe("completed");
  await prior.consume({ usageId: hold.usageId, tokens: 0 });
  expect((await run("second")).status).toBe("completed");
  expect(sent).toEqual(["first", "second"]);
  expect(prior.budgetSnapshot!().committedTokens).toBe(10);
});

it.each(["assigned", undefined])("settles the original %s attempt only on consistent terminal usage", async assignmentId => {
  for (const dispute of [false, true]) {
    const holds: number[] = [], payments: { tokens: number; usageId: string }[] = [];
    let id = "";
    const budgetLease = assignmentBudget({ assignmentId, modelCallResourceMeter: {
      async reserve(request) {
        holds.push(request.tokenUpperBound);
        id = assignmentId ? modelAttemptUsageId(assignmentId, request.attemptId!) : "local";
        return { usageId: id };
      },
      async consume({ usageId, tokens }) { payments.push({ usageId, tokens }); },
    } });
    const usage = { totalInputTokens: 3, uncachedInputTokens: 3, cacheReadTokens: 0,
      cacheWriteTokens: 0, outputTokens: 1, reasoningTokens: 1, authoritative: true };
    const first = { type: "usage", frameSeq: 1, usage: { ...usage, outputTokens: 0, reasoningTokens: 0 } } as const;
    const engine = createAgentEngine({ modelPort: {
      canContinue: () => false, countInputTokensUpperBound: () => 3,
      async *stream() {
        yield first;
        yield { type: "usage", frameSeq: 2, usage };
        if (dispute) yield { ...first, frameSeq: 3 };
        yield { type: "turn_end", frameSeq: 4, stopReason: "end_turn", usage: { ...usage, reasoningTokens: dispute ? 0 : 1 } };
        yield first;
      },
    } });
    const result = await engine.run({ target: info, input: "go", maxOutputTokens: 6, governance: { budgetLease } });
    expect(result.status).toBe("completed");
    expect(result.usage.authoritative).toBe(!dispute);
    expect(holds).toEqual([9]);
    expect(payments).toEqual(dispute ? [] : [{ usageId: id, tokens: 4 }]);
  }
});
