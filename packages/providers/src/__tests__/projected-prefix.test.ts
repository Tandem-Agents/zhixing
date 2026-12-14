import { expect, it } from "vitest";
import { createTempDir } from "@zhixing-ai/test-utils";
import {
  computeCompactionBasePrefixDigest, computeModelOriginKey, createAgentEngine, FileTransactionalJournal,
  MemoryJournal, type BudgetLease, type ContextTransformPort, type EngineToolSpec,
} from "@zhixing-ai/agent-engine/durable";
import type { ChatRequest, LLMProvider, Message } from "@zhixing-ai/core";
import { markRequestUndelivered } from "@zhixing-ai/core/resilience";
import { createProviderModelPort } from "../model-port.js";
import { computeSourceOriginKey } from "../resolve.js";

const target = { provider: "fixture", model: "m", authDomain: "owner",
  endpoint: "https://fixture.invalid", protocol: "openai-responses" } as const;
const usage = { inputTokens: 10, outputTokens: 3 };
const read: EngineToolSpec = {
  name: "read", version: "1", schema: { type: "object" }, effectClass: "pure_read", execute: async () => "done",
};

function connection(chat: LLMProvider["chat"]): LLMProvider {
  return { id: target.provider, protocol: target.protocol, models: [],
    sourceOriginKey: computeSourceOriginKey(target.endpoint, target.protocol), chat };
}

function text(value: string): Message {
  return { role: "user", content: [{ type: "text", text: value }] };
}

it.each(["stable", "system", "history", "clock", "tools", "answer", "reset", "retry", "http"] as const)(
  "reuses only the verified effective prefix and sends the measured view (%s)", async mode => {
    const calls: ChatRequest[] = [], views: ChatRequest[] = [], bounds: number[] = [];
    const released: string[] = [], paid: string[] = [];
    const provider = connection(async function* (request) {
      const n = calls.push(request);
      if (n === 1) {
        yield { type: "thinking_block_start" };
        yield { type: "thinking_block_end", signature: "opaque" };
        yield { type: "tool_call_start", id: "call", name: "read" };
        yield { type: "tool_call_delta", id: "call", argsFragment: "{}" };
        yield { type: "tool_call_end", id: "call" };
        yield { type: "message_end", stopReason: "tool_use", responseId: "response", usage };
      } else if (n === 2 && (mode === "retry" || mode === "http")) {
        // Even a transport hint cannot establish non-delivery once HTTP responded.
        const error = Object.assign(new Error("gateway busy"), mode === "http" ? { status: 503 } : { code: "ECONNREFUSED" });
        markRequestUndelivered(error);
        yield { type: "error", error };
      } else {
        yield { type: "text_delta", text: "ok" };
        yield { type: "message_end", stopReason: "end_turn", usage };
      }
    });

    const modelPort = createProviderModelPort(provider, { project(input) {
      const messages = [text("header"), ...input.messages];
      const at = messages.findLastIndex(m => m.role === "assistant");
      const change = at >= 0 ? mode : undefined;
      if (change === "history") messages[0] = text("new header");
      if (change === "answer") messages[at]!.content.push({ type: "text", text: "edited" });
      if (at >= 0) messages.splice(at, 0, text(change === "clock" ? "changed clock" : "clock 0"));
      messages.push(text(at >= 0 ? "clock 1" : "clock 0"));
      const projected: ChatRequest = {
        ...input, messages, systemPrompt: change === "system" ? "other" : "host",
        ...(change === "tools" && { tools: input.tools!.map(t => ({ ...t, description: "changed" })) }),
        ...(change === "reset" && { invalidatedPrefixBeforeIndex: messages.length }),
      };
      views.push(projected);
      return projected;
    } });
    const budgetLease: BudgetLease = {
      authorityId: "payer",
      reserve(req) {
        bounds.push(req.estimatedInputTokens);
        // The host still owns its aliases after measuring. Delayed mutation
        // must not change either the prefix evidence or the dispatched bytes.
        const last = views.at(-1)!;
        last.systemPrompt = "changed during hold";
        last.messages[0]!.content.push({ type: "text", text: "late" });
        return { granted: true, reservedTokens: req.estimatedInputTokens + req.effectiveMaxOutputTokens };
      },
      releaseUndelivered(id) { released.push(id); }, settle(bill) { paid.push(bill.attemptId); },
      snapshot: () => ({ maxTotalTokens: 100000, hardBudget: true, consumedTokens: 0, consumedCostMicros: 0,
        reservedPendingTokens: 0, reservedPendingCostMicros: 0 }),
    };
    const engine = createAgentEngine({ modelPort });
    const handle = await engine.open("r", { target, input: "x".repeat(2000), tools: [read],
      limits: { retryBaseDelayMs: 1 }, maxOutputTokens: 30, governance: { budgetLease } }, "i");
    expect((await handle.waitForTerminal()).status).toBe("completed");
    const resume = mode === "stable" || mode === "retry" || mode === "http";
    const expected = [undefined, resume ? "response" : undefined];
    if (mode === "retry" || mode === "http") expected.push(mode === "http" ? "response" : undefined);
    expect(calls.map(c => c.previousResponseId)).toEqual(expected);
    expect(released).toHaveLength(mode === "retry" ? 1 : 0);
    expect(paid).toHaveLength(expected.length - released.length);
    expect(views).toHaveLength(calls.length);
    expect(bounds).toHaveLength(calls.length);
    for (const [i, call] of calls.entries()) {
      expect(bounds[i]).toBeGreaterThan(2000);
      expect(call.systemPrompt).toBe(i && mode === "system" ? "other" : "host");
      expect(JSON.stringify(call.messages)).not.toContain("late");
    }
    const second = calls[1]!;
    if (resume) {
      expect(second.messages).toHaveLength(2);
      expect(second.messages[0]?.content[0]).toMatchObject({ type: "tool_result", toolUseId: "call" });
      expect(second.messages[1]).toEqual(text("clock 1"));
    }
    if (!resume || mode === "retry") expect(JSON.stringify(calls.at(-1)?.messages)).toContain("opaque");
  });

it.each(["same", "task changed", "new projection", "removed projection", "different account", "different tools"] as const)(
  "checks the stored prefix against the current connection after reopening (%s)", async mode => {
    const calls: ChatRequest[] = [];
    const provider = connection(async function* (request) {
      calls.push(request);
      yield { type: "thinking_block_start" };
      yield { type: "thinking_block_end", signature: "private-wire-state" };
      yield { type: "text_delta", text: "result" };
      yield { type: "message_end", stopReason: "end_turn", responseId: "resp", usage };
    });
    const project = (input: ChatRequest) => ({ ...input,
      messages: [text(calls.length && mode === "task changed" ? "new task" : "task"), ...input.messages] });
    const initial = createAgentEngine({ journal: new MemoryJournal(),
      modelPort: createProviderModelPort(provider, mode === "new projection" ? {} : { project }) });
    const first = await initial.open("first", { target, input: "start", tools: [read] }, "first");
    expect((await first.waitForTerminal()).status).toBe("completed");
    const history = (await first.getSnapshot())!.items;
    const old = JSON.stringify(history);
    expect(old).toContain("private-wire-state");
    const fresh = createAgentEngine({ modelPort: createProviderModelPort(provider, mode === "removed projection" ? {} : { project }) });
    const next = await fresh.open("next", {
      target: mode === "different account" ? { ...target, authDomain: "new" } : target,
      input: "next", initialHistoryItems: history,
      tools: mode === "different tools" ? [{ ...read, description: "new" }] : [read],
    }, "next");
    expect((await next.waitForTerminal()).status).toBe("completed");
    expect(calls).toHaveLength(2);
    expect(calls[1]?.previousResponseId).toBe(mode === "same" ? "resp" : undefined);
    expect(JSON.stringify(calls[1]?.messages).includes("private-wire-state")).toBe(!["same", "different account"].includes(mode));
    expect(JSON.stringify(history)).toBe(old);
  });

it.each(["identical", "changed", "summary", "capped summary"] as const)("checks the effective send view on durable takeover (%s)", async mode => {
  const rootDir = await createTempDir("projected-input"), journal = new FileTransactionalJournal({ rootDir });
  const requests: ChatRequest[] = [];
  const provider = connection(async function* (request) {
    if (requests.push(request) === 1) {
      yield { type: "tool_call_start", id: "one", name: "read" };
      yield { type: "tool_call_delta", id: "one", argsFragment: "{}" };
      yield { type: "tool_call_end", id: "one" };
      yield { type: "message_end", stopReason: "tool_use", responseId: "first", usage };
    } else {
      yield { type: "text_delta", text: "done" };
      yield { type: "message_end", stopReason: "end_turn", usage };
    }
  });
  const capped = mode === "capped summary";
  const summarize = mode === "summary" || capped;
  const port = (header: string) => createProviderModelPort(provider, { project(input, summary) {
    const body = summary === undefined ? input.messages : [text(summary), ...input.messages.slice(1)];
    return { ...input, ...(capped && { maxTokens: 37 }), messages: [text(header), ...body] };
  } });
  let replaced = false;
  const contextTransform: ContextTransformPort = { id: "cold", async beforeModelStep(ctx) {
    if (ctx.step !== 2) return;
    if (!replaced) {
      replaced = true;
      await journal.compactRun("r");
      const fresh = createAgentEngine({ journal: new FileTransactionalJournal({ rootDir }),
        modelPort: port(mode === "changed" ? "changed task" : "task") });
      await fresh.resume("r", { tools: [read], contextTransform });
      return;
    }
    if (!summarize) return;
    const cutBeforeSeq = ctx.items.findLast(item => item.kind === "user_input")!.seq;
    return { compactionCandidate: {
      cutBeforeSeq, branchId: ctx.branchId, policyRev: ctx.policyRev, modelOriginKey: computeModelOriginKey(ctx.target),
      basePrefixDigest: computeCompactionBasePrefixDigest(ctx.items, cutBeforeSeq), summaryText: "summary",
    } };
  } };
  const owner = createAgentEngine({ journal, modelPort: port("task") });
  const run = await owner.open("r", { target: capped ? { ...target, contextWindow: 4096 } : target,
    input: "start", tools: [read], contextTransform,
    initialHistoryItems: summarize ? [
      { kind: "user_input", seq: 1, commandId: "old", parts: [{ type: "text", text: "old request" }] },
      { kind: "assistant_turn", seq: 2, attemptId: "old", origin: target, stopReason: "end_turn",
        blocks: [{ type: "text", text: "old answer" }] },
    ] : [],
  }, "i");
  const terminal = await run.waitForTerminal();
  expect(terminal.status).toBe("completed");
  expect(terminal.settlements).toHaveLength(1);
  expect(replaced).toBe(true);
  expect((await journal.snapshot("r"))?.facts.some(f => f.type === "compaction_adopted")).toBe(summarize);
  if (capped) expect(requests.map(r => r.maxTokens)).toEqual([37, 37]);
  expect(requests).toHaveLength(2);
  const second = requests[1]!;
  expect(second.previousResponseId).toBe(mode === "identical" ? "first" : undefined);
  if (mode === "identical") expect(second.messages).toHaveLength(1);
  else expect(second.messages.slice(0, 2)).toEqual(mode === "changed"
    ? [text("changed task"), text("start")] : [text("task"), text("summary")]);
}, 15000);

it.each([429, 401])("preserves HTTP %i classification in the last retry decision and terminal", async status => {
  const provider = connection(async function* () {
    yield { type: "error", error: Object.assign(new Error("failure"), { status }) };
  });
  const h = await createAgentEngine({ modelPort: createProviderModelPort(provider) }).open("r", {
    target, input: "go", limits: { maxModelRetriesPerStep: 0 },
  }, "i");
  const terminal = await h.waitForTerminal();
  const event = (await h.getSnapshot())!.facts.find(f => f.type === "budget_updated" && f.retry);
  const details = { status, category: status === 429 ? "rate_limit" : "auth" };
  expect(terminal.error?.details).toEqual(details);
  if (event?.type !== "budget_updated") throw Error("missing attempt outcome");
  expect(event.retry?.failure?.error.details).toEqual(details);
  expect(event.retry?.earliestMs).toBeUndefined();
  if (status === 429) expect(event.retry?.backoff).toMatchObject({ stopped: "exhausted", maxRetries: 0 });
  else expect(event.retry?.backoff).toBeUndefined();
});

it.each([37, 41, 0, 3.5])("uses exactly one output ceiling for the measured view, reservation and wire (%s)", async cap => {
  const sends: Array<number | undefined> = [], holds: number[] = [];
  const provider = connection(async function* (request) {
    sends.push(request.maxTokens);
    yield { type: "message_end", stopReason: "end_turn", usage };
  });
  const modelPort = createProviderModelPort(provider, { project: input => ({ ...input, maxTokens: cap }) });
  const lease: BudgetLease = {
    reserve(req) {
      holds.push(req.effectiveMaxOutputTokens);
      return { granted: true, reservedTokens: req.estimatedInputTokens + req.effectiveMaxOutputTokens };
    },
    settle() {}, releaseUndelivered() {},
    snapshot: () => ({ hardBudget: false, consumedTokens: 0, consumedCostMicros: 0, reservedPendingTokens: 0, reservedPendingCostMicros: 0 }),
  };
  const terminal = await createAgentEngine({ modelPort }).run({
    target, input: "hello", maxOutputTokens: 40, governance: { budgetLease: lease },
  });
  expect(holds).toEqual(cap === 37 ? [37] : []);
  expect(sends).toEqual(holds);
  expect(terminal.status).toBe(cap === 37 ? "completed" : "failed");
});
