import { afterEach, expect, it, vi } from "vitest";
import { createAgentEngine, InMemoryBudgetLease, calculateUsageCostMicros, runAgent,
  type BudgetLease, type EngineToolSpec } from "@zhixing-ai/agent-engine";
import { createContextTransformPipeline } from "@zhixing-ai/agent-engine/strategies";
import { ModelResponse } from "@zhixing-ai/core/types";
import { boundedModelFetch } from "../adapters/delivery-transport.js";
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
  return { run, calls, requests, target, port, tool, provider };
}

it.each(["openai-responses", "anthropic-messages", "google-interactions"] as const)(
  "restores source order across a non-tool entry on %s", async protocol => {
    const call = (n: number) => ({ type: "function_call", name: n ? "read" : "ping", id: "id" + n,
      call_id: "c" + n, status: "completed", arguments: JSON.stringify({ n }) });
    const text = { type: "message", id: "m", role: "assistant", content: [{ type: "output_text", text: "text" }] };
    const blocks = (n: number): Row[] => {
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
  // Missing detail uses the higher rate. A contradictory detail instead
  // remains pending. Three reported reasoning tokens alone exceed 22.
  const valid = count === undefined || count === 0 || count === 2;
  expect(first.status).toBe(count === 3 ? "limit_exceeded" : "completed");
  expect(first.usage.authoritative).toBe(valid);
  expect(first.usage.reasoningTokens).toBe(count === 0 || count === 2 ? count : undefined);
  const second = await run(lease);
  expect(requests).toHaveLength(count === 0 ? 2 : 1);
  expect(second.status === "completed").toBe(count === 0);
  expect(lease.snapshot()).toMatchObject({
    consumedCostMicros: !valid ? 0 : count === 0 ? 4 : 20,
    reservedPendingCostMicros: valid ? 0 : count === 3 ? 30 : 20,
  });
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

it.each([
  ["openai-responses", "\n\n"],
  ["openai-compatible", "\r\n\r\n"],
  ["anthropic-messages", "\r\r"],
  ["google-interactions", "\n\r\n"],
] as const)("frames raw SSE once across transport splits and preserves EOF bytes (%s)", async (protocol, sep) => {
  const first = "data: 知行" + sep;
  const second = "data: two\r\n\r\n";
  const tail = "data: unfinished";
  const bytes = new TextEncoder().encode(first + second + tail);
  const split = new TextEncoder().encode(first).length - 1;
  vi.stubGlobal("fetch", async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.subarray(0, 7)); // mid-codepoint
      controller.enqueue(bytes.subarray(7, split));
      controller.enqueue(bytes.subarray(split)); // separator, complete event and partial tail
      controller.close();
    },
  })));
  const response = await boundedModelFetch(undefined, protocol)("https://fixture.invalid");
  const events: string[] = [];
  for await (const event of response.body!) events.push(new TextDecoder().decode(event));
  expect(events).toEqual([first, second, tail]);
});

it("delivers the 8 MiB boundary intact and rejects byte 8 MiB + 1 before handing out another prefix", async () => {
  const limit = 8 * 1024 * 1024;
  const data = new Uint8Array(limit).fill(97);
  const cancel = vi.fn();
  vi.stubGlobal("fetch", async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(data.subarray(2));
      controller.enqueue(Uint8Array.of(10, 10));
      controller.enqueue(data);
      controller.enqueue(Uint8Array.of(10));
    },
    cancel,
  })));
  const response = await boundedModelFetch(undefined, "anthropic-messages")("https://fixture.invalid");
  const reader = response.body!.getReader();
  const { value } = await reader.read();
  expect(value?.byteLength).toBe(limit);
  expect(value?.slice(-3)).toEqual(Uint8Array.of(97, 10, 10));
  await expect(reader.read()).rejects.toThrow("model_response_limit: SSE event too large");
  await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
});

it("interrupts an unfinished event without delivering partial data or waiting for EOF", async () => {
  const abort = new AbortController();
  const cancel = vi.fn();
  vi.stubGlobal("fetch", async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode("data: incomplete")); },
    cancel,
  })));
  const response = await boundedModelFetch(undefined, "google-interactions")("https://fixture.invalid", { signal: abort.signal });
  const reading = response.body!.getReader().read();
  await new Promise(resolve => setImmediate(resolve));
  abort.abort();
  await expect(reading).rejects.toMatchObject({ name: "AbortError" });
  await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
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

it.each(["openai-compatible", "openai-responses", "google-interactions"] as const)(
  "separates valid answers from disputed cache and reasoning bills on %s", async protocol => {
    for (const [cache, reasoning, valid] of [[1, 1, true], [undefined, undefined, true],
      [-1, 1, false], [1.5, 1, false], [4, 1, false], [1, -1, false], [1, 4, false], [1, "1", false]] as const) {
      const { port, requests, target } = fixture(protocol, () => {
        switch (protocol) {
          case "openai-compatible": return [
            { choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4,
                prompt_tokens_details: { cached_tokens: cache }, completion_tokens_details: { reasoning_tokens: reasoning } } },
          ];
          case "google-interactions": return [{ event_type: "interaction.completed", interaction: {
            status: "completed", usage: { total_input_tokens: 3, total_output_tokens: 1, total_tokens: 4,
              total_cached_tokens: cache, total_thought_tokens: reasoning },
          } }];
          case "openai-responses": return [{ type: "response.completed", response: {
            id: "r", status: "completed", output: [], usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4,
              input_tokens_details: { cached_tokens: cache }, output_tokens_details: { reasoning_tokens: reasoning } },
          } }];
        }
      });
      const budgetLease = new InMemoryBudgetLease({ hardBudget: true, maxCostMicros: 5 });
      const run = () => runAgent(port, { target, input: "go", pricing: { ...pricing, reasoningPerMillionMicros: 1e6 },
        maxOutputTokens: 4, governance: { budgetLease }, limits: { maxSteps: 2, maxModelRetriesPerStep: 0 } });
      const first = await run();
      expect(first.status).toBe("completed");
      expect.soft(first.usage.authoritative, JSON.stringify([cache, reasoning])).toBe(valid);
      expect.soft(budgetLease.snapshot()).toMatchObject({
        consumedCostMicros: valid ? 1 : 0, reservedPendingCostMicros: valid ? 0 : 4,
      });
      expect.soft((await run()).status).toBe(valid ? "completed" : "limit_exceeded");
      expect.soft(requests).toHaveLength(valid ? 2 : 1);
    }
  });

it.each(["same", "omission", "tool synopsis", "prefix", "text", "part", "suffix", "index", "delta after done",
  "shift boundary", "phase", "repeated", "supplement", "reversed"] as const)(
  "uses each Responses text part exactly once before permitting a write (%s)", async mode => {
    const message = { id: "m", type: "message", role: "assistant", status: "completed",
      content: ["use", " tool"].map(text => ({ type: "output_text", text })) };
    const call = { id: "f", type: "function_call", name: "ping", call_id: "tool", status: "completed", arguments: '{"n":1}' };
    const row = { output_index: 0, item_id: "m" };
    const one = { ...row, content_index: 0 };
    const two = { ...row, content_index: 1 };
    const done = { ...one, type: "response.output_text.done", text: mode === "text" ? "skip" : "use" };
    const part = { ...one, type: "response.content_part.done",
      part: { type: "output_text", text: mode === "part" ? "stop" : "use" } };
    const first = [
      { ...one, type: "response.output_text.delta", delta: mode === "prefix" ? "u" : "use" },
      done, part,
      ...(mode === "repeated" ? [{ ...done }, { ...part }] : []),
      ...(mode === "delta after done" ? [{ ...one, type: "response.output_text.delta", delta: " " }] : []),
    ];
    const second = [
      { ...two, type: "response.output_text.delta", delta: mode === "delta after done" ? "tool" : " tool" },
      { ...two, type: "response.output_text.done", text: mode === "suffix" ? " tool!" : " tool",
        content_index: mode === "index" ? -1 : 1 },
    ];
    const final = mode === "shift boundary" ? { ...message,
      content: ["use ", "tool"].map(text => ({ type: "output_text", text })) } : message;
    const { port, target, tool, requests, calls } = fixture("openai-responses", index => index ? [end()] : [
      { type: "response.output_item.added", output_index: 0,
        item: { ...message, content: [], status: "in_progress", ...(mode === "phase" && { phase: "commentary" }) } },
      ...(mode === "reversed" ? [...second, ...first] : [...first, ...second]),
      { type: "response.output_item.done", output_index: 0, item: mode === "supplement" ? { ...message, content: [] } : final },
      { type: "response.output_item.done", output_index: 1, item: call },
      end(mode === "omission" ? [] : mode === "tool synopsis" ? [{ type: "function_call" }] :
        [mode === "phase" ? { ...final, phase: "final_answer" } : final, call]),
    ]);
    const handle = await createAgentEngine({ modelPort: port }).open("parts", {
      target, tools: [tool], input: "go", limits: { maxSteps: 2, maxModelRetriesPerStep: 0 },
    }, "start");
    const result = await handle.waitForTerminal();
    const valid = ["same", "omission", "tool synopsis", "prefix", "repeated", "supplement", "reversed"].includes(mode);
    expect(calls).toEqual(valid ? [1] : []);
    expect(requests).toHaveLength(valid ? 2 : 1);
    expect(result.status === "completed").toBe(valid);
    if (valid) {
      const turn = (await handle.getSnapshot())!.items.find(item => item.kind === "assistant_turn");
      expect(turn?.blocks).toMatchObject([{ type: "text", text: "use tool" }, { type: "tool_call", name: "ping" }]);
    }
  });

it.each(["stop", "function_call", "tool_calls", "length", "content_filter"])(
  "only repairs a complete text answer from Compatible (%s)", async reason => {
    const text = '```tool_call\n{"name":"ping","arguments":{"n":2}}\n```';
    const { port, target, tool, calls, requests } = fixture("openai-compatible", index => [
      { id: "r" + index, choices: [{ index: 0, delta: { content: index ? "ok" : text }, finish_reason: index ? "stop" : reason }],
        usage: { prompt_tokens: 4, completion_tokens: 2 } },
    ]);
    const result = await runAgent(port, { target, input: "go", tools: [tool], limits: { maxSteps: 3 },
      contextTransform: createContextTransformPipeline({ weakModelTextToolRepair: { enabled: true } }) });
    expect(calls).toEqual(reason === "stop" ? [2] : []);
    expect(requests).toHaveLength(reason === "stop" ? 2 : 1);
    expect(result.status).toBe(reason === "stop" ? "completed" : "failed");
  });

it.each(["openai-compatible", "openai-responses", "google-interactions", "direct", "negative quote"] as const)(
  "does not discard higher or invalid reported amounts on %s", async protocol => {
    const { port, target, requests } = fixture(protocol === "direct" || protocol === "negative quote" ? "openai-responses" : protocol,
      () => {
        if (protocol === "google-interactions") return [{ event_type: "interaction.completed",
          interaction: { status: "completed", usage: { total_input_tokens: 3, total_output_tokens: 1, total_tokens: 4, total_thought_tokens: 12 } } }];
        if (protocol === "openai-compatible") return [{ choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4, completion_tokens_details: { reasoning_tokens: 12 } } }];
        return [{ type: "response.completed", response: { id: "n", status: "completed", output: [],
          usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4, output_tokens_details: { reasoning_tokens: 12 } } } }];
      });
    const negative = protocol === "negative quote";
    const budgetLease = new InMemoryBudgetLease({ hardBudget: true, maxCostMicros: negative ? 5 : 8 });
    const model = protocol === "direct" || negative ? { canContinue: () => false, async *stream() {
      requests.push({});
      yield { type: "turn_end" as const, stopReason: "end_turn" as const, usage: { totalInputTokens: 3, uncachedInputTokens: 3,
        cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1, authoritative: true,
        ...(negative ? { costMicros: -1 } : { reasoningTokens: 12 }) } };
    } } : port;
    const run = () => runAgent(model, { target, input: "go", pricing: { ...pricing, reasoningPerMillionMicros: 1e6 },
      maxOutputTokens: 4, governance: { budgetLease }, limits: { maxSteps: 2, maxModelRetriesPerStep: 0 } });
    const first = await run();
    expect.soft(first.usage.authoritative).toBe(false);
    expect.soft(budgetLease.snapshot()).toMatchObject({ consumedCostMicros: 0, reservedPendingCostMicros: negative ? 4 : 12 });
    expect.soft((await run()).status).toBe("limit_exceeded");
    expect(requests).toHaveLength(1);
  });

it.each(["summary", "content", "summary first", "content first", "summary changed", "content changed"])(
  "keeps independent reasoning and summary parts before tool release (%s)", async mode => {
    const pos = { output_index: 0, item_id: "reason" };
    const content = { type: "reasoning_text", text: "private" };
    const summary = { type: "summary_text", text: "summary" };
    const full = [
      { type: "response.reasoning_text.delta", ...pos, content_index: 0, delta: content.text },
      { type: "response.reasoning_text.done", ...pos, content_index: 0, text: content.text },
    ];
    const short = [
      { type: "response.reasoning_summary_text.delta", ...pos, summary_index: 0, delta: summary.text },
      { type: "response.reasoning_summary_part.done", ...pos, summary_index: 0, part: summary },
    ];
    const item = { type: "reasoning", id: pos.item_id, status: "completed", encrypted_content: "preserved",
      summary: mode === "content" ? [] : [{ ...summary, text: summary.text + (mode === "summary changed" ? "!" : "") }],
      content: mode === "summary" ? [] : [{ ...content, text: content.text + (mode === "content changed" ? "!" : "") }] };
    const call = { id: "f", type: "function_call", name: "ping", call_id: "tool", status: "completed", arguments: '{"n":1}' };
    const { port, target, tool, calls } = fixture("openai-responses", index => index ? [end()] : [
      ...(mode === "content" ? full : mode === "summary" ? short : mode === "summary first" ? [...short, ...full] : [...full, ...short]),
      { type: "response.output_item.done", output_index: 0, item }, end([item, call]),
    ]);
    const handle = await createAgentEngine({ modelPort: port }).open("reason", { target, tools: [tool], input: "x" }, "in");
    const result = await handle.waitForTerminal();
    const ok = !mode.endsWith("changed");
    expect(calls).toEqual(ok ? [1] : []);
    if (ok) {
      expect(result.status).toBe("completed");
      const turn = (await handle.getSnapshot())!.items.find(entry => entry.kind === "assistant_turn");
      const block = turn?.blocks[0];
      expect(block?.type).toBe("reasoning");
      if (block?.type !== "reasoning") throw Error("Missing reasoning");
      expect(block.encryptedContent).toBe("preserved");
      expect(JSON.parse(block.opaqueStep!)).toMatchObject({ summary: item.summary,
        ...(item.content.length && { content: item.content }) });
    }
  });

it.each(["openai-compatible", "openai-responses", "google-interactions"] as const)(
  "retains the reported total before tools or another model request on %s", async protocol => {
    for (const [input, output, total, extra] of [[undefined, undefined, 9000, 9000], [undefined, 2, 9000, 8998],
      [3, 2, 9000, 8995], [8998, 2, 5, 0], [3, 2, 5, 0]] as const) {
      const call = { type: "function_call", id: "f", name: "ping", call_id: "c", arguments: '{"n":1}' };
      const { port, target, tool, requests, calls } = fixture(protocol, index => {
        switch (protocol) {
          case "openai-compatible": return [{ choices: [{ index: 0, delta: index ? {} :
            { tool_calls: [{ id: "c", index: 0, function: call }] }, finish_reason: index ? "stop" : "tool_calls" }],
            usage: { prompt_tokens: input, completion_tokens: output, total_tokens: total } }];
          case "openai-responses": return [{ ...end(), response: { ...end().response,
            output: index ? [] : [call], usage: { input_tokens: input, output_tokens: output, total_tokens: total } } }];
          case "google-interactions": return [
            ...(index ? [] : [{ event_type: "step.start", index: 0, step: { ...call, arguments: { n: 1 } } },
              { event_type: "step.stop", index: 0 }]),
            { event_type: "interaction.completed", interaction: { status: index ? "completed" : "requires_action",
              usage: { total_input_tokens: input, total_output_tokens: output, total_tokens: total } } },
          ];
        }
      });
      const budgetLease = new InMemoryBudgetLease({ hardBudget: true, maxTotalTokens: 5000 });
      const result = await runAgent(port, { target, input: "go", tools: [tool], maxOutputTokens: 8,
        limits: { maxModelRetriesPerStep: 0 }, governance: { budgetLease } });
      const valid = input === 3 && total === 5;
      expect(requests).toHaveLength(valid ? 2 : 1);
      expect(calls).toEqual(valid ? [1] : []);
      expect(result.status).toBe(valid ? "completed" : "limit_exceeded");
      expect(result.settlements.map(s => s.status)).toEqual([valid ? "ok" : "cancelled"]);
      expect(result.usage.authoritative).toBe(valid);
      expect(result.usage.unattributedTokens ?? 0).toBe(extra);
      expect(budgetLease.snapshot()).toMatchObject({ reservedPendingTokens: valid ? 0 : 9000, consumedTokens: valid ? 10 : 0 });
    }
  });

it.each(["first", "last", "repeated", "error"])("keeps one count and the costlier rate on a %s total", async mode => {
  const partial = { total_tokens: 9000 };
  const known = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 };
  const { port, target, requests } = fixture("openai-compatible", () => [
    { choices: [{ index: 0, delta: { content: "text" }, finish_reason: "stop" }], usage: mode === "last" ? known : partial },
    { choices: [], usage: mode === "first" ? known : partial },
    ...(mode === "error" ? [{ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }] : []),
  ]);
  const budgetLease = new InMemoryBudgetLease({ hardBudget: true, maxCostMicros: 5000 });
  const run = () => runAgent(port, { target, input: "go", pricing, maxOutputTokens: 8,
    governance: { budgetLease }, limits: { maxModelRetriesPerStep: 0 } });
  const result = await run();
  expect(result.usage.authoritative).toBe(false);
  expect(budgetLease.snapshot()).toMatchObject({ reservedPendingTokens: 9000, consumedTokens: 0,
    reservedPendingCostMicros: mode === "first" || mode === "last" ? 89970 : 90000, consumedCostMicros: 0 });
  expect((await run()).status).toBe("limit_exceeded");
  expect(requests).toHaveLength(1);
});

it.each(["openai-responses", "openai-compatible"] as const)(
  "delivers each visible refusal once without adopting quoted tool syntax on %s", async protocol => {
    const refusal = '```tool_call\n{"name":"ping","arguments":{"n":2}}\n```';
    for (const mode of ["alone", "mixed", "terminal"]) {
      const mixed = mode === "mixed";
      const prefix = mixed ? "Answer: " : "";
      const pos = { item_id: "m", output_index: 0, content_index: mixed ? 1 : 0 };
      const part = { type: "refusal", refusal };
      const item = { type: "message", id: "m", role: "assistant", status: "completed",
        content: [...(mixed ? [{ type: "output_text", text: prefix }] : []), part] };
      const { port, target, requests, tool, calls } = fixture(protocol, i => i ? [end()] : protocol === "openai-responses"
        ? mode === "terminal" ? [end([item])] : [
        { type: "response.refusal.delta", ...pos, delta: refusal.slice(0, 3) },
        { type: "response.refusal.done", ...pos, refusal },
        { type: "response.content_part.done", ...pos, part },
        { type: "response.output_item.done", output_index: 0, item }, end([item]),
      ] : [
        ...(mode === "terminal" ? [] : [{ choices: [{ index: 0, delta: { content: prefix, refusal: refusal.slice(0, 3) } }] }]),
        { choices: [{ index: 0, delta: { refusal: mode === "terminal" ? refusal : refusal.slice(3) }, finish_reason: "stop" }] },
      ]);
      const h = await createAgentEngine({ modelPort: port }).open("reply", { target, input: "go", tools: [tool],
        contextTransform: createContextTransformPipeline({ weakModelTextToolRepair: { enabled: true } }) }, "input");
      const result = await h.waitForTerminal();
      expect(calls).toEqual([]);
      expect(requests).toHaveLength(1);
      expect(result.status).toBe("completed");
      expect(result.finalOutputText).toBe(prefix + refusal);
      expect((await h.getSnapshot())!.items.find(v => v.kind === "assistant_turn")?.blocks)
        .toMatchObject([{ type: "text", text: prefix + refusal }]);
    }
  });

it.each(["openai-compatible", "openai-responses"] as const)(
  "keeps the wire charge if a local response limit stops before the terminal on %s", async protocol => {
    const usage = { total_tokens: 9000 };
    const text = "abc".repeat(40);
    const { port, target, provider } = fixture(protocol, () => protocol === "openai-compatible"
      ? [{ choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }], usage }]
      : [{ type: "response.completed", response: { id: "r", status: "completed", usage,
        output: [{ type: "message", id: "m", role: "assistant", content: [{ type: "output_text", text }] }] } }]);
    const budgetLease = new InMemoryBudgetLease({ hardBudget: true, maxTotalTokens: 5000 });
    const result = await runAgent(port, { target, input: "go", maxOutputTokens: 8,
      governance: { budgetLease }, limits: { maxModelStreamBytes: 20, maxModelRetriesPerStep: 0 } });
    expect(result.status).toBe("limit_exceeded");
    expect(budgetLease.snapshot()).toMatchObject({ consumedTokens: 0, reservedPendingTokens: 9000 });
    const observed = new ModelResponse(200);
    for await (const frame of provider.chat({ model: "m", messages: [], includeStreamMetadata: true })) {
      observed.accept(frame);
      if (frame.type === "text_delta") break;
    }
    expect(observed.text).toBe(text);
    expect(observed.end).toBeUndefined();
    expect(observed.reading).toMatchObject({ authoritative: false, unattributedTokens: 9000 });
  });

it.each(["openai-compatible", "openai-responses", "google-interactions", "anthropic-messages"] as const)(
  "one cumulative bill admits a final increase but never a reduction on %s", async protocol => {
    for (const high of [false, true]) {
      const before = high ? 9000 : 1;
      const { port, target } = fixture(protocol, () => {
        switch (protocol) {
          case "openai-compatible": return [
            { choices: [{ index: 0, delta: { content: "ok" } }], usage: { prompt_tokens: before, completion_tokens: 0 } },
            { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2 } },
          ];
          case "openai-responses": return [
            { type: "response.in_progress", response: { id: "r", usage: { input_tokens: before, output_tokens: 0 } } },
            end(),
          ];
          case "google-interactions": return [
            { event_type: "interaction.created", interaction: { id: "r", usage: { total_input_tokens: before, total_output_tokens: 0 } } },
            { event_type: "interaction.completed", interaction: { id: "r", status: "completed",
              usage: { total_input_tokens: 3, total_output_tokens: 2 } } },
          ];
          case "anthropic-messages": return [
            { type: "message_start", message: { id: "r", usage: { input_tokens: before, output_tokens: 0 } } },
            { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: 3, output_tokens: 2 } },
            { type: "message_stop" },
          ];
        }
      });
      const budgetLease = new InMemoryBudgetLease({ hardBudget: true, maxTotalTokens: 5000 });
      const peers: string[] = [];
      let sent = 0;
      const result = await runAgent({ ...port, async *stream(request) {
        for await (const frame of port.stream(request)) {
          yield frame;
          if (frame.type !== "usage" || frame.usage.totalInputTokens !== before || peers.length) continue;
          // The first bill has reached the engine. Keep the trailer at the port.
          const peer = await runAgent({ canContinue: () => false, countInputTokensUpperBound: () => 3,
            async *stream() {
              sent++;
              yield { type: "turn_end", stopReason: "end_turn", usage: {
                totalInputTokens: 3, uncachedInputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0,
                outputTokens: 2, authoritative: true,
              } };
            },
          }, { target, input: "peer", maxOutputTokens: 2, governance: { budgetLease } });
          peers.push(peer.status);
        }
      } }, { target, input: "go", maxOutputTokens: 8,
        governance: { budgetLease }, limits: { maxModelRetriesPerStep: 0 } });
      expect(peers).toEqual([high ? "limit_exceeded" : "completed"]);
      expect(sent).toBe(high ? 0 : 1);
      expect(result.status).toBe(high ? "limit_exceeded" : "completed");
      expect(result.usage.authoritative).toBe(!high);
      expect(budgetLease.snapshot()).toMatchObject({ consumedTokens: high ? 0 : 10, reservedPendingTokens: high ? 9002 : 0 });
    }
  });

it.each(["terminal", "echo", "open", "absent", "changed request", "changed body", "changed signature", "changed close", "incomplete close"])(
  "checks Google terminal steps before publishing or acting (%s)", async mode => {
    const thought = { type: "thought", signature: "private", summary: [{ type: "text", text: "summary" }] };
    const text = { type: "model_output", content: [{ type: "text", text: "visible" }] };
    const call = { type: "function_call", id: "c", name: "ping", arguments: { n: 1 } };
    const wrong = { ...call, arguments: { n: 2 } };
    const steps = [mode === "changed signature" ? { ...thought, signature: "other" } : thought,
      mode === "changed body" ? { ...text, content: "changed" } : text, mode === "changed request" ? wrong : call];
    const { port, target, tool, calls } = fixture("google-interactions", index => {
      const stream = [thought, text, call].flatMap((step, index) => [
        { event_type: "step.start", index, step },
        { event_type: "step.stop", index, ...(index === 2 && mode === "changed close" && { step: wrong }),
          ...(index === 2 && mode === "incomplete close" && { step: { ...call, status: "in_progress" } }) },
      ]);
      if (mode === "open") stream.pop();
      return [...(index || mode === "terminal" ? [] : stream), {
        event_type: "interaction.completed", interaction: { status: index ? "completed" : "requires_action",
          steps: index ? [text] : mode === "absent" ? undefined : steps },
      }];
    });
    const handle = await createAgentEngine({ modelPort: port }).open("g", { target, input: "go",
      tools: [tool], limits: { maxSteps: 2, maxModelRetriesPerStep: 0 } }, "input");
    const result = await handle.waitForTerminal();
    const ok = mode === "terminal" || mode === "echo" || mode === "absent";
    expect(calls).toEqual(ok ? [1] : []);
    expect(result.status === "completed").toBe(ok);
    if (ok) {
      expect(result.finalOutputText).toBe("visible");
      const turn = (await handle.getSnapshot())!.items.find(i => i.kind === "assistant_turn");
      expect(turn?.blocks).toMatchObject([
        { type: "reasoning", signature: "private" }, { type: "text", text: "visible" }, { type: "tool_call", name: "ping" },
      ]);
    }
  });

it.each(["openai-responses", "openai-compatible", "google-interactions", "anthropic-messages"] as const)(
  "preserves cumulative components through the real %s bill", async protocol => {
    for (const mode of ["aligned", "lower", "omitted", "restored"]) {
      const valid = mode === "aligned" || mode === "restored";
      const { port, provider, target, requests } = fixture(protocol, () => {
        const interim = mode === "aligned" ? 1 : mode === "lower" ? 0 : undefined;
        const counts = [0, 1, interim, valid ? 1 : 0];
        const frames = counts.map((count, seq) => {
          const end = seq === 3;
          switch (protocol) {
            case "openai-responses": return {
              type: end ? "response.completed" : "response.in_progress", sequence_number: seq, response: {
                id: "r", status: end ? "completed" : "in_progress", output: [],
                usage: { input_tokens: 3, output_tokens: 1, output_tokens_details: { reasoning_tokens: count } },
              },
            };
            case "openai-compatible": return {
              choices: [{ index: 0, delta: {}, finish_reason: end ? "stop" : null }],
              usage: { prompt_tokens: 3, completion_tokens: 1, completion_tokens_details: { reasoning_tokens: count } },
            };
            case "google-interactions": return {
              event_type: end ? "interaction.completed" : "interaction.in_progress",
              interaction: { id: "r", status: end ? "completed" : "in_progress", usage: {
                total_input_tokens: 3, total_output_tokens: 1, total_thought_tokens: count, total_tokens: 4,
              } },
            };
            case "anthropic-messages": return seq === 0 ?
              { type: "message_start", message: { id: "r", usage: { input_tokens: 2, output_tokens: 0 } } } :
              { type: "message_delta", delta: { stop_reason: end ? "end_turn" : null },
                usage: { output_tokens: 1, cache_creation_input_tokens: count } };
          }
        });
        return protocol === "anthropic-messages" ? [...frames, { type: "message_stop" }] : frames;
      });
      const result = await runAgent(port, { target, input: "go", maxOutputTokens: 2 });
      expect(result.status).toBe("completed");
      expect(result.usage.authoritative, mode).toBe(valid);
      const response = new ModelResponse();
      for await (const frame of response.read(abortSignal => provider.chat({
        model: "m", messages: [], includeStreamMetadata: true, abortSignal,
      }))) expect(frame.type).not.toBe("error");
      expect(response.reading).toEqual(result.usage);
      expect(requests).toHaveLength(2);
    }
  });
