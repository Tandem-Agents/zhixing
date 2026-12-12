import { afterEach, expect, it, vi } from "vitest";
import { InMemoryBudgetLease, calculateUsageCostMicros, runAgent,
  type BudgetLease, type EngineToolSpec } from "@zhixing-ai/agent-engine";
import { createProviderFromResolved } from "../create-provider.js";
import { createProviderModelPort } from "../model-port.js";
import { DEFAULT_QUIRKS, type Protocol } from "../types.js";

const schema = { type: "object", properties: { n: { type: "number" } },
  minProperties: 1, additionalProperties: false } as const;
const pricing = { inputPerMillionMicros: 0, cacheReadPerMillionMicros: 0, cacheWritePerMillionMicros: 0,
  outputPerMillionMicros: 1e6, reasoningPerMillionMicros: 10e6 };
const end = (output: unknown[] = [], reasoning_tokens?: number) => ({
  type: "response.completed", sequence_number: 9, response: { id: "r", status: "completed", output,
    usage: { input_tokens: 3, output_tokens: 2, output_tokens_details: { reasoning_tokens } } },
});
type Row = Record<string, unknown>;
const clients: ReturnType<typeof createProviderFromResolved>[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const provider of clients.splice(0)) await provider.close?.();
});

function fixture(protocol: Protocol, reply: (index: number) => Row[] | Response) {
  const requests: Row[] = [];
  const calls: unknown[] = [];
  const baseUrl = "https://fixture.invalid";
  vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)));
    const rows = reply(requests.length - 1);
    if (rows instanceof Response) return rows;
    return new Response(rows.map(row => (row.type ? "event: " + row.type + "\r\n" : "") +
      "data: " + JSON.stringify(row) + "\r\n\r\n").join(""), { headers: { "content-type": "text/event-stream" } });
  });
  const provider = createProviderFromResolved({ id: "fixture", connectionId: "fixture", name: "fixture",
    sourceOriginKey: "test", protocol, baseUrl, authMode: "none", apiKey: "", declaredModels: [],
    quirks: { ...DEFAULT_QUIRKS } });
  clients.push(provider);
  const port = createProviderModelPort(provider);
  const tool: EngineToolSpec = { name: "ping", schema, effectClass: "external",
    async execute(args) { calls.push(args.n); return "ack"; } };
  const target = { protocol, model: "m", provider: "fixture", endpoint: baseUrl, authDomain: "test" };
  const run = (budgetLease?: BudgetLease, maxSteps = 2) => runAgent(port, {
    target, input: "go", tools: [tool], pricing, maxOutputTokens: budgetLease ? 2 : 80,
    limits: { maxSteps, maxModelRetriesPerStep: 0 }, governance: { budgetLease },
  });
  return { run, calls, requests, target, port, tool };
}

it.each(["openai-responses", "anthropic-messages", "google-interactions"] as const)(
  "restores source order across a non-tool entry on %s", async protocol => {
    const call = (n: number) => ({ type: "function_call", name: n ? "read" : "ping", id: "id" + n,
      call_id: "c" + n, status: "completed", arguments: JSON.stringify({ n }) });
    const text = { type: "message", id: "m", role: "assistant", content: [{ type: "output_text", text: "text" }] };
    const blocks = (n: number) => {
      const index = n === 1 ? 2 : n === 2 ? 1 : 0;
      if (protocol === "anthropic-messages") return [
        { type: "content_block_start", index, content_block: n === 2 ? { type: "text", text: "text" }
          : { type: "tool_use", id: call(n).id, name: call(n).name, input: { n } } },
        { type: "content_block_stop", index },
      ];
      return [{ event_type: "step.start", index, step: n === 2 ? { type: "model_output", content: "text" }
        : { ...call(n), arguments: { n } } }, { event_type: "step.stop", index }];
    };
    const { port, target, tool, calls } = fixture(protocol, index => {
      if (protocol === "openai-responses") return index ? [end()] : [
        { type: "response.output_item.done", output_index: 2, item: call(1) },
        end([call(0), text, call(1)]),
      ];
      const batch = index ? [] : [1, 2, 0].flatMap(blocks);
      return protocol === "google-interactions"
        ? [...batch, { event_type: "interaction.completed", interaction: { id: "g" + index,
          status: index ? "completed" : "requires_action" } }]
        : [{ type: "message_start", message: { id: "a" + index } }, ...batch,
          { type: "message_delta", delta: { stop_reason: index ? "end_turn" : "tool_use" } },
          { type: "message_stop" }];
    });
    const write = { ...tool, conflictDomain: "test", resolveResources: () => ["test:same"] };
    const result = await runAgent(port, { target, input: "go",
      tools: [write, { ...write, name: "read", effectClass: "pure_read" }],
      limits: { maxSteps: 2, maxModelRetriesPerStep: 0 } });
    expect(calls).toEqual([0, 1]);
    expect(result.settlements.map(s => s.toolName)).toEqual(["ping", "read"]);
  });

it("keeps an unproven Responses predecessor closed then admits a disjoint read before the response ends", async () => {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
  const push = (frame: Row) => controller.enqueue(new TextEncoder().encode(
    "event: " + frame.type + "\ndata: " + JSON.stringify(frame) + "\n\n"));
  const { port, target, tool, calls, requests } = fixture("openai-responses", index =>
    index ? [end()] : new Response(body, { headers: { "content-type": "text/event-stream" } }));
  const first = { type: "function_call", name: "ping", call_id: "w", id: "fw", arguments: '{"n":0}' };
  const second = { type: "function_call", name: "read", call_id: "r", id: "fr", arguments: '{"n":1}' };
  const pending = runAgent(port, { target, input: "go", limits: { maxSteps: 2 }, tools: [
    { ...tool, conflictDomain: "write", resolveResources: () => ["write:A"] },
    { ...tool, name: "read", conflictDomain: "read", effectClass: "pure_read", resolveResources: () => ["read:B"] },
  ] });
  try {
    push({ type: "response.output_item.done", output_index: 1, item: second });
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(calls).toEqual([]);
    push({ type: "response.output_item.added", output_index: 0, item: { ...first, arguments: "" } });
    await vi.waitFor(() => expect(calls).toEqual([1]));
    push({ type: "response.output_item.done", output_index: 0, item: first });
    push(end([first, second]));
  } finally {
    controller.close();
    await pending;
  }
  expect(calls).toEqual([1, 0]);
});

it.each(["name", "id", "initial", "reopen", "broken"])("blocks the whole write batch on %s conflict", async mode => {
  const compatible = mode === "name" || mode === "id";
  const { run, calls } = fixture(compatible ? "openai-compatible" :
    mode === "initial" ? "anthropic-messages" : "google-interactions", () => {
    if (compatible) return [{ choices: [{ index: 0, delta: { tool_calls: [
      { index: 0, id: "c", function: { name: "ping", arguments: '{"n":1}' } },
      { index: 1, id: mode === "id" ? undefined : "d",
        function: { name: mode === "name" ? undefined : "ping", arguments: '{"n":' } },
    ] }, finish_reason: "tool_calls" }] }];
    if (mode === "initial") return [
      { type: "message_start", message: { id: "m" } },
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "c", name: "ping", input: { n: 1 } } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"n":2}' } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "tool_use" } }, { type: "message_stop" },
    ];
    const row = (value: unknown) => "data: " + JSON.stringify(value) + "\n\n";
    const pair = (n: number) => row({ event_type: "step.start", index: 0, step: {
      type: "function_call", id: "c" + n, name: "ping", arguments: { n },
    } }) + row({ event_type: "step.stop", index: 0 });
    return new Response(pair(1) + (mode === "broken" ? 'data: {"event_type":"step.start",\n\n' : pair(2)) +
      row({ event_type: "interaction.completed", interaction: { id: "g", status: "requires_action" } }),
    { headers: { "content-type": "text/event-stream" } });
  });
  const terminal = await run();
  expect(calls).toEqual([]);
  if (mode !== "initial") expect(terminal.settlements).toHaveLength(1);
});

it.each(["empty", "same", "low-first", "high-first"])("never discounts reasoning on a %s usage trailer", async mode => {
  const counter = (reasoning_tokens: number) => ({ prompt_tokens: 3, completion_tokens: 2,
    completion_tokens_details: { reasoning_tokens } });
  const lease = new InMemoryBudgetLease({ hardBudget: true, maxCostMicros: 22 });
  const { run } = fixture("openai-compatible", () => [
    { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: counter(mode === "low-first" ? 0 : 2) },
    { choices: [], usage: mode === "empty" ? {} : counter(mode === "high-first" ? 0 : 2) },
  ]);
  const result = await run(lease);
  expect(result.usage.authoritative).toBe(mode === "empty" || mode === "same");
  const bill = lease.snapshot();
  expect(bill.consumedCostMicros + bill.reservedPendingCostMicros).toBeGreaterThanOrEqual(20);
  expect((await run(lease)).status).toBe("limit_exceeded");
});

it.each(["replay", "distinct", "item only", "terminal only", "same sequence conflict",
  "args conflict", "item conflict", "terminal conflict", "name conflict", "id conflict"])(
  "Responses retains native event identity and verifies closure (%s)", async mode => {
    const item = { type: "function_call", name: "ping", id: "f", call_id: "c", status: "completed",
      arguments: mode === "distinct" ? '{"n":11}' : '{"n":1}' };
    const delta = (sequence_number: number, fragment: string) => ({ type: "response.function_call_arguments.delta",
      output_index: 0, item_id: "f", sequence_number, delta: fragment });
    const wrongArgs = '{"n":2}';
    const events = [
      { type: "response.output_item.added", output_index: 0, sequence_number: 1,
        item: { ...item, status: "in_progress", arguments: "" } },
      delta(2, '{"n":'), delta(3, "1"), delta(mode === "distinct" ? 4 : 3, mode === "same sequence conflict" ? "2" : "1"),
      delta(5, "}"), { type: "response.function_call_arguments.done", item_id: "f", output_index: 0,
        sequence_number: 6, arguments: mode === "args conflict" ? wrongArgs : item.arguments },
      { type: "response.output_item.done", output_index: 0, sequence_number: 7, item: {
        ...item, arguments: mode === "item conflict" ? wrongArgs : item.arguments,
        id: mode === "id conflict" ? "g" : "f", name: mode === "name conflict" ? "other" : "ping" } },
      end([mode === "terminal conflict" ? { ...item, arguments: wrongArgs } : item]),
    ];
    const { run, calls, requests } = fixture("openai-responses", index => index ? [end()] :
      events.slice(mode === "terminal only" ? -1 : mode === "item only" ? -2 : 0));
    const result = await run();
    if (mode.endsWith("conflict")) {
      expect(calls).toEqual([]);
      expect(result.status).not.toBe("completed");
      expect(requests).toHaveLength(1);
    } else {
      expect(calls).toEqual([mode === "distinct" ? 11 : 1]);
      expect(result.status).toBe("completed");
      expect(requests).toHaveLength(2);
    }
  });

it("carries the actual tool name in a Google continuation without the original call", async () => {
  const { run, requests, calls } = fixture("google-interactions", index => [
    ...(!index ? [{ event_type: "step.start", index: 0,
      step: { type: "function_call", id: "gcall", name: "ping", arguments: { n: 1 } } },
    { event_type: "step.stop", index: 0 }] : []),
    { event_type: "interaction.completed", interaction: { id: index ? "g2" : "g1",
      status: index ? "completed" : "requires_action", usage: { total_input_tokens: 3, total_output_tokens: 2 } } },
  ]);
  expect((await run()).status).toBe("completed");
  expect(calls).toEqual([1]);
  expect(requests[1]).toMatchObject({ previous_interaction_id: "g1",
    input: [{ type: "function_result", call_id: "gcall", name: "ping", result: "ack" }] });
});

it.each(["openai-responses", "openai-compatible", "anthropic-messages", "google-interactions"] as const)(
  "preserves root constraints and mutually exclusive usage dimensions (%s)", async protocol => {
    const { run, requests } = fixture(protocol, () => {
      switch (protocol) {
        case "openai-responses": return [end([], 1)];
        case "openai-compatible": return [{ choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 3, completion_tokens: 2, completion_tokens_details: { reasoning_tokens: 1 } } }];
        case "anthropic-messages": return [
          { type: "message_start", message: { id: "m", usage: { input_tokens: 1, output_tokens: 0,
            cache_read_input_tokens: 1, cache_creation_input_tokens: 1 } } },
          { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
          { type: "message_stop" },
        ];
        case "google-interactions": return [{ event_type: "interaction.completed", interaction: {
          status: "completed", usage: { total_input_tokens: 3, total_output_tokens: 1, total_thought_tokens: 1, total_tokens: 5 },
        } }];
      }
    });
    const lease = new InMemoryBudgetLease({ hardBudget: true, maxCostMicros: 22 });
    const result = await run(lease);
    const declaration = protocol === "anthropic-messages" ? { input_schema: schema } :
      protocol === "openai-compatible" ? { function: { parameters: schema } } : { parameters: schema };
    expect(requests[0]).toMatchObject({ tools: [declaration] });
    expect(result.status).toBe("completed");
    expect(result.usage).toMatchObject({ totalInputTokens: 3, outputTokens: 2, authoritative: true });
    const anthropic = protocol === "anthropic-messages";
    expect(result.usage.reasoningTokens).toBe(anthropic ? undefined : 1);
    expect(lease.snapshot()).toMatchObject({ consumedTokens: 5, consumedCostMicros: anthropic ? 20 : 11 });
  });

it.each([2, 0, undefined, -1, 3, 0.5])("gates a second request under 22 micros for reasoning=%s", async count => {
  const lease = new InMemoryBudgetLease({ hardBudget: true, maxCostMicros: 22 });
  const { run, requests } = fixture("openai-responses", () => [end([], count)]);
  const first = await run(lease);
  expect(first.status).toBe("completed");
  expect(first.usage.reasoningTokens).toBe(count === 0 || count === 2 ? count : undefined);
  const second = await run(lease);
  expect(requests).toHaveLength(count === 0 ? 2 : 1);
  expect(second.status === "completed").toBe(count === 0);
  expect(lease.snapshot().consumedCostMicros).toBe(count === 0 ? 4 : 20);
});

it("bills an external account with the same inclusive output amount and honors authoritative zero", async () => {
  const local = new InMemoryBudgetLease({ hardBudget: true, maxCostMicros: 22 });
  const bills: unknown[] = [];
  const account: BudgetLease = {
    authorityId: "test", reserve: input => local.reserve(input), snapshot: () => local.snapshot(),
    settle(input) { bills.push(input.usage?.costMicros); local.settle(input); },
    releaseUndelivered: id => local.releaseUndelivered(id),
  };
  const { run } = fixture("openai-responses", () => [end([], 2)]);
  const result = await run(account);
  expect(result.status).toBe("completed");
  expect(bills).toEqual([20]);
  expect(calculateUsageCostMicros({ ...result.usage, costMicros: 0 }, pricing)).toBe(0);
  expect(calculateUsageCostMicros({ ...result.usage, reasoningTokens: NaN, costMicros: -1 },
    { ...pricing, reasoningPerMillionMicros: 0 })).toBe(2);
});

it.each(["openai-responses", "openai-compatible", "anthropic-messages", "google-interactions"] as const)(
  "cancels an oversized raw SSE event before SDK parsing (%s)", async protocol => {
    let cancelled = false;
    let pulls = 0;
    const chunk = new Uint8Array(1024 * 1024).fill(97);
    const { run } = fixture(protocol, () => new Response(new ReadableStream({
      pull(controller) { if (++pulls < 16) controller.enqueue(chunk); else controller.close(); },
      cancel() { cancelled = true; },
    }), { headers: { "content-type": "text/event-stream" } }));
    expect((await run()).status).not.toBe("completed");
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(16);
  });

it.each(["consistent", "conflict"])("checks the final reasoning item before dispatch (%s)", async mode => {
  const reasoning = { type: "reasoning", id: "reason", summary: [{ type: "summary_text", text: "ab" }],
    encrypted_content: "fixture" };
  const call = { type: "function_call", name: "ping", id: "f", call_id: "c",
    status: "completed", arguments: '{"n":1}' };
  const { run, calls } = fixture("openai-responses", index => index ? [end()] : [
    { type: "response.output_item.added", output_index: 0, sequence_number: 1,
      item: { ...reasoning, summary: [{ type: "summary_text", text: "a" }] } },
    { type: "response.output_item.done", output_index: 1, sequence_number: 2, item: call },
    { type: "response.output_item.done", output_index: 0, sequence_number: 3, item: reasoning },
    end([mode === "consistent" ? reasoning : { ...reasoning, encrypted_content: "different" }, call]),
  ]);
  const result = await run();
  expect(calls).toEqual(mode === "consistent" ? [1] : []);
  expect(result.status === "completed").toBe(mode === "consistent");
});

it("stops an unbounded Google error response at the diagnostic prefix", async () => {
  let cancelled = false;
  let pulls = 0;
  const { run } = fixture("google-interactions", () => new Response(new ReadableStream({
    pull(controller) { if (++pulls < 8) controller.enqueue(new Uint8Array(65536)); else controller.close(); },
    cancel() { cancelled = true; },
  }), { status: 400 }));
  expect((await run()).status).not.toBe("completed");
  expect(cancelled).toBe(true);
  expect(pulls).toBeLessThan(8);
});

it.each(["openai-compatible", "anthropic-messages", "google-interactions"] as const)(
  "refuses inconsistent terminal or full argument evidence on %s", async protocol => {
    const call = { id: "c", name: "ping", arguments: { n: 1 } };
    const { run, calls, requests } = fixture(protocol, () => {
      switch (protocol) {
        case "openai-compatible": return [
          { choices: [{ index: 0, delta: { tool_calls: [{ type: "function", id: "c", index: 0,
            function: { name: "ping", arguments: '{"n":1}' } }] }, finish_reason: "length" }] },
          { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        ];
        case "anthropic-messages": return [
          { type: "message_start", message: { id: "m" } },
          { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "c", name: "ping", input: {} } },
          { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"n":1}' } },
          { type: "content_block_stop", index: 0 },
          { type: "message_delta", delta: { stop_reason: "max_tokens" } },
          { type: "message_delta", delta: { stop_reason: "tool_use" } },
          { type: "message_stop" },
        ];
        case "google-interactions": return [
          { event_type: "step.start", index: 0, step: { type: "function_call", ...call } },
          { event_type: "step.delta", index: 0, delta: { type: "function_call", ...call, arguments: { n: 2 } } },
          { event_type: "step.stop", index: 0 },
          { event_type: "interaction.completed", interaction: { id: "g", status: "requires_action" } },
        ];
      }
    });
    expect((await run()).status).not.toBe("completed");
    expect(calls).toEqual([]);
    expect(requests).toHaveLength(1);
  });

it("answers consecutive Google calls with the ID actually issued by each interaction", async () => {
  const { run, requests, calls } = fixture("google-interactions", index => [
    ...(index < 2 ? [{ event_type: "step.start", index: 0,
      step: { type: "function_call", id: "same", name: "ping", arguments: { n: index + 1 } } },
    { event_type: "step.stop", index: 0 }] : []),
    { event_type: "interaction.completed", interaction: { id: "g" + index,
      status: index < 2 ? "requires_action" : "completed", usage: { total_input_tokens: 3, total_output_tokens: 2 } } },
  ]);
  await run(undefined, 3);
  expect(calls).toEqual([1, 2]);
  expect(requests[2]).toMatchObject({ previous_interaction_id: "g1",
    input: [{ type: "function_result", call_id: "same", name: "ping", result: "ack" }] });
});

it.each(["openai-responses", "openai-compatible", "google-interactions"] as const)(
  "does not spend an ambiguous or contradictory discount on %s", async protocol => {
    const { run, requests } = fixture(protocol, () => {
      const done = end([], 0);
      switch (protocol) {
        case "openai-responses": return [{ ...done,
          response: { ...done.response, usage: { ...done.response.usage, total_tokens: 12 } } }];
        case "openai-compatible": return [
          { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
          { choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 12,
            completion_tokens_details: { reasoning_tokens: 0 } } },
        ];
        case "google-interactions": return [{ event_type: "interaction.completed", interaction: {
          status: "completed", usage: { total_input_tokens: 3, total_output_tokens: 1, total_thought_tokens: 1 },
        } }];
      }
    });
    const lease = new InMemoryBudgetLease({ hardBudget: true, maxCostMicros: 30 });
    await run(lease);
    expect((await run(lease)).status).toBe("limit_exceeded");
    expect(requests).toHaveLength(1);
  });
