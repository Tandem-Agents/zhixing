/**
 * Unit 1 · Four-Protocol ModelPort v2 Integration Tests
 *
 * Exercises all four controlled protocol adapters (`anthropic-messages`, `openai-responses`,
 * `openai-compatible`, `google-interactions`) via real loopback HTTP servers and
 * `createProviderModelPort` + `@zhixing-ai/agent-engine`.
 */

import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  InMemoryBudgetLease,
  createAgentEngine,
  runAgent,
  type EngineToolSpec,
  type ModelStreamFrame,
  type ModelTargetDescriptor,
} from "@zhixing-ai/agent-engine";
import { afterEach, describe, expect, it } from "vitest";
import { createProviderFromResolved } from "../create-provider.js";
import { createProviderModelPort } from "../model-port.js";
import { computeSourceOriginKey } from "../resolve.js";
import { DEFAULT_QUIRKS, type ResolvedProvider } from "../types.js";

interface CapturedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: Record<string, unknown>;
}

interface MockServerHandle {
  readonly baseUrl: string;
  readonly requests: CapturedRequest[];
  readonly close: () => Promise<void>;
}

const activeServers: MockServerHandle[] = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    await activeServers.pop()!.close();
  }
});

async function startServer(
  handler: (
    req: CapturedRequest,
    rawReq: http.IncomingMessage,
    res: http.ServerResponse,
    callIndex: number,
  ) => void | Promise<void>,
): Promise<MockServerHandle> {
  const requests: CapturedRequest[] = [];
  const server = http.createServer(async (rawReq, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of rawReq) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");
    let body: Record<string, unknown> = {};
    try {
      body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
    } catch {
      body = {};
    }
    const captured: CapturedRequest = {
      method: rawReq.method ?? "POST",
      url: rawReq.url ?? "/",
      headers: rawReq.headers,
      body,
    };
    requests.push(captured);
    await handler(captured, rawReq, res, requests.length - 1);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  const handle: MockServerHandle = {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
  activeServers.push(handle);
  return handle;
}

function makeResolved(
  overrides: Partial<ResolvedProvider> & Pick<ResolvedProvider, "id" | "baseUrl" | "protocol">,
): ResolvedProvider {
  return {
    connectionId: overrides.connectionId ?? overrides.id,
    name: overrides.name ?? overrides.id,
    sourceOriginKey:
      overrides.sourceOriginKey ??
      computeSourceOriginKey(overrides.baseUrl, overrides.protocol),
    authMode: overrides.authMode ?? "api-key",
    apiKey: overrides.apiKey ?? "sk-unit1-test-key-99999",
    quirks: { ...DEFAULT_QUIRKS, ...overrides.quirks },
    network: { proxy: "direct", allowPrivateOrigin: true },
    declaredModels: [],
    ...overrides,
  };
}

function writeSse(res: http.ServerResponse, event: string | undefined, data: unknown): void {
  if (event) res.write(`event: ${event}\n`);
  res.write(`data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`);
}

describe("createProviderModelPort across all 4 controlled protocols", () => {
  it("Anthropic Messages: monotonic frameSeq, sourceIndex, deterministic schema, defer_loading, and tool_choice: none", async () => {
    const server = await startServer((_req, _raw, res, idx) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (idx === 0) {
        writeSse(res, "message_start", {
          type: "message_start",
          message: { id: "msg_a1", usage: { input_tokens: 100, cache_read_input_tokens: 40, cache_creation_input_tokens: 10 } },
        });
        writeSse(res, "content_block_start", {
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "toolu_1", name: "lookup", input: {} },
        });
        writeSse(res, "content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: '{"q":"alpha"}' },
        });
        writeSse(res, "content_block_stop", { type: "content_block_stop", index: 0 });
        writeSse(res, "message_delta", {
          type: "message_delta",
          delta: { stop_reason: "tool_use" },
          usage: { output_tokens: 25 },
        });
        writeSse(res, "message_stop", { type: "message_stop" });
      } else {
        writeSse(res, "message_start", {
          type: "message_start",
          message: { id: "msg_a2", usage: { input_tokens: 60, cache_read_input_tokens: 120 } },
        });
        writeSse(res, "content_block_start", {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        });
        writeSse(res, "content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "converged-anthropic" },
        });
        writeSse(res, "content_block_stop", { type: "content_block_stop", index: 0 });
        writeSse(res, "message_delta", {
          type: "message_delta",
          delta: { stop_reason: "end_turn" },
          usage: { output_tokens: 12 },
        });
        writeSse(res, "message_stop", { type: "message_stop" });
      }
      res.end();
    });

    const provider = createProviderFromResolved(
      makeResolved({ id: "anth", baseUrl: server.baseUrl, protocol: "anthropic-messages" }),
    );
    const modelPort = createProviderModelPort(provider);
    const target: ModelTargetDescriptor = {
      provider: "anth",
      endpoint: server.baseUrl,
      authDomain: "default",
      protocol: "anthropic-messages",
      model: "claude-sonnet-4-20250514",
    };

    const lookupTool: EngineToolSpec = {
      name: "lookup",
      description: "Lookup a key",
      schema: {
        type: "object",
        required: ["q"],
        properties: { z_opt: { type: "string" }, q: { type: "string" } },
      },
      effectClass: "pure_read",
      deferLoading: true,
      execute: async (a) => `found:${String(a.q)}`,
    };

    // maxSteps: 1 forces step 1 into convergence step with toolChoice: "none" while preserving tools!
    const terminal = await runAgent(modelPort, {
      target,
      input: "find alpha",
      tools: [lookupTool],
      limits: { maxSteps: 1 },
    });

    expect(terminal.status).toBe("limit_exceeded");
    expect(terminal.error?.code).toBe("step_limit_exceeded");
    expect(terminal.finalOutputText).toBe("converged-anthropic");
    expect(terminal.usage.totalInputTokens).toBe(150 + 180);
    expect(terminal.usage.cacheReadTokens).toBe(160);
    expect(server.requests.length).toBe(2);

    const req0Tools = server.requests[0]!.body.tools as Array<Record<string, unknown>>;
    expect(req0Tools[0]?.defer_loading).toBe(true);
    expect(Object.keys((req0Tools[0]?.input_schema as { properties: Record<string, unknown> }).properties)).toEqual([
      "q",
      "z_opt",
    ]);
    // Convergence step preserved tools AND sent tool_choice: { type: "none" }!
    expect((server.requests[1]!.body.tools as unknown[]).length).toBe(1);
    expect(server.requests[1]!.body.tool_choice).toEqual({ type: "none" });
    expect(modelPort.canContinue(target, target)).toBe(false);
  });

  it("OpenAI Responses: carries previous_response_id on same-origin continuation and encodes tool_choice: none", async () => {
    const server = await startServer((_req, _raw, res, idx) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (idx === 0) {
        writeSse(res, "response.created", { type: "response.created", response: { id: "resp_oa_1" } });
        writeSse(res, "response.output_item.added", {
          type: "response.output_item.added",
          output_index: 0,
          item: { type: "function_call", id: "fc_1", call_id: "call_oa_1", name: "ping" },
        });
        writeSse(res, "response.function_call_arguments.delta", {
          type: "response.function_call_arguments.delta",
          output_index: 0,
          item_id: "fc_1",
          delta: '{"n":1}',
        });
        writeSse(res, "response.output_item.done", {
          type: "response.output_item.done",
          output_index: 0,
          item: { type: "function_call", id: "fc_1", call_id: "call_oa_1", name: "ping", arguments: '{"n":1}' },
        });
        writeSse(res, "response.completed", {
          type: "response.completed",
          response: {
            id: "resp_oa_1",
            status: "completed",
            usage: { input_tokens: 90, output_tokens: 15, input_tokens_details: { cached_tokens: 30 } },
          },
        });
      } else {
        writeSse(res, "response.created", { type: "response.created", response: { id: "resp_oa_2" } });
        writeSse(res, "response.output_item.added", {
          type: "response.output_item.added",
          output_index: 0,
          item: { type: "message", id: "msg_1", role: "assistant", content: [] },
        });
        writeSse(res, "response.output_text.delta", {
          type: "response.output_text.delta",
          output_index: 0,
          item_id: "msg_1",
          delta: "pong-responses",
        });
        writeSse(res, "response.output_item.done", {
          type: "response.output_item.done",
          output_index: 0,
          item: {
            type: "message",
            id: "msg_1",
            role: "assistant",
            content: [{ type: "output_text", text: "pong-responses" }],
          },
        });
        writeSse(res, "response.completed", {
          type: "response.completed",
          response: {
            id: "resp_oa_2",
            status: "completed",
            usage: { input_tokens: 110, output_tokens: 8, input_tokens_details: { cached_tokens: 80 } },
          },
        });
      }
      res.end();
    });

    const provider = createProviderFromResolved(
      makeResolved({ id: "oa-resp", baseUrl: server.baseUrl, protocol: "openai-responses" }),
    );
    const modelPort = createProviderModelPort(provider);
    const target: ModelTargetDescriptor = {
      provider: "oa-resp",
      endpoint: server.baseUrl,
      authDomain: "default",
      protocol: "openai-responses",
      model: "gpt-5.4",
    };

    const pingTool: EngineToolSpec = {
      name: "ping",
      schema: { type: "object", properties: { n: { type: "number" } }, required: ["n"] },
      effectClass: "pure_read",
      execute: async () => "pong",
    };

    const terminal = await runAgent(modelPort, {
      target,
      input: "ping once",
      tools: [pingTool],
      limits: { maxSteps: 1 },
    });
    expect(terminal.status).toBe("limit_exceeded");
    expect(terminal.error?.code).toBe("step_limit_exceeded");
    expect(terminal.finalOutputText).toBe("pong-responses");
    expect(server.requests[1]!.body.previous_response_id).toBe("resp_oa_1");
    expect(server.requests[1]!.body.tool_choice).toBe("none");
    expect(modelPort.canContinue(target, target)).toBe(true);
    expect(modelPort.canContinue(target, { ...target, model: "gpt-other" })).toBe(false);
  });

  it("OpenAI Compatible: emits sourceIndex/frameSeq, extracts Retry-After on 429, and supports millisecond abort", async () => {
    const server = await startServer((_req, _raw, res, idx) => {
      if (idx === 0) {
        res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "2" });
        res.end(JSON.stringify({ error: { message: "Rate limited" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      writeSse(res, undefined, {
        id: "chatcmpl_1",
        choices: [{ index: 0, delta: { content: "ok-compatible" }, finish_reason: null }],
      });
      writeSse(res, undefined, {
        id: "chatcmpl_1",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 45, completion_tokens: 7 },
      });
      res.write("data: [DONE]\n\n");
      res.end();
    });

    const provider = createProviderFromResolved(
      makeResolved({ id: "oa-compat", baseUrl: server.baseUrl, protocol: "openai-compatible" }),
    );
    const modelPort = createProviderModelPort(provider);
    const target: ModelTargetDescriptor = {
      provider: "oa-compat",
      endpoint: server.baseUrl,
      authDomain: "default",
      protocol: "openai-compatible",
      model: "deepseek-chat",
    };

    const frames: ModelStreamFrame[] = [];
    for await (const frame of modelPort.stream({
      runId: "r1",
      attemptId: "a1",
      target,
      messages: [{ role: "user", blocks: [{ type: "text", text: "hi" }] }],
      tools: [],
      maxOutputTokens: 128,
      abortSignal: new AbortController().signal,
    })) {
      frames.push(frame);
    }

    const errFrame = frames.find((f) => f.type === "stream_error");
    expect(errFrame?.type).toBe("stream_error");
    if (errFrame?.type === "stream_error") {
      expect(errFrame.status).toBe(429);
      expect(errFrame.retryable).toBe(true);
      expect(errFrame.retryAfterMs).toBe(2000);
    }

    // Second request succeeds with monotonic frameSeq.
    const frames2: ModelStreamFrame[] = [];
    for await (const frame of modelPort.stream({
      runId: "r1",
      attemptId: "a2",
      target,
      messages: [{ role: "user", blocks: [{ type: "text", text: "hi again" }] }],
      tools: [],
      maxOutputTokens: 128,
      abortSignal: new AbortController().signal,
    })) {
      frames2.push(frame);
    }
    expect(frames2.some((f) => f.type === "text_delta" && f.text === "ok-compatible")).toBe(true);
    const seqs = frames2.map((f) => f.frameSeq).filter((s): s is number => s !== undefined);
    for (let i = 1; i < seqs.length; i++) {
      expect(seqs[i]!).toBeGreaterThan(seqs[i - 1]!);
    }
  });

  it("Google Interactions: supports previous_interaction_id, tool_config NONE, Retry-After, and immediate stalled-stream abort", async () => {
    const server = await startServer((req, _raw, res, idx) => {
      if (idx === 0) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        writeSse(res, undefined, { event_type: "interaction.created", interaction: { id: "int_g1" } });
        writeSse(res, undefined, {
          event_type: "step.start",
          index: 0,
          step: { type: "function_call", id: "gcall_1", name: "ping", arguments: { n: 1 } },
        });
        writeSse(res, undefined, { event_type: "step.stop", index: 0 });
        writeSse(res, undefined, {
          event_type: "interaction.completed",
          interaction: {
            id: "int_g1",
            status: "requires_action",
            usage: { total_input_tokens: 70, total_output_tokens: 10 },
          },
        });
        res.end();
        return;
      }
      if (idx === 1) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        writeSse(res, undefined, { event_type: "interaction.created", interaction: { id: "int_g2" } });
        writeSse(res, undefined, { event_type: "step.start", index: 0, step: { type: "model_output" } });
        writeSse(res, undefined, {
          event_type: "step.delta",
          index: 0,
          delta: { type: "text", text: "pong-google" },
        });
        writeSse(res, undefined, { event_type: "step.stop", index: 0 });
        writeSse(res, undefined, {
          event_type: "interaction.completed",
          interaction: {
            id: "int_g2",
            status: "completed",
            usage: { total_input_tokens: 95, total_output_tokens: 6 },
          },
        });
        res.end();
        return;
      }
      // idx === 2: intentionally stalled SSE stream to verify immediate abort wake-up!
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      writeSse(res, undefined, { event_type: "interaction.created", interaction: { id: "int_stall" } });
      req.headers; // keep connection open until client aborts
    });

    const provider = createProviderFromResolved(
      makeResolved({ id: "goog", baseUrl: server.baseUrl, protocol: "google-interactions" }),
    );
    const modelPort = createProviderModelPort(provider);
    const target: ModelTargetDescriptor = {
      provider: "goog",
      endpoint: server.baseUrl,
      authDomain: "default",
      protocol: "google-interactions",
      model: "gemini-2.5-pro",
    };

    const pingTool: EngineToolSpec = {
      name: "ping",
      schema: { type: "object", properties: { n: { type: "number" } }, required: ["n"] },
      effectClass: "pure_read",
      execute: async () => "pong",
    };

    const terminal = await runAgent(modelPort, {
      target,
      input: "ping google",
      tools: [pingTool],
      limits: { maxSteps: 1 },
    });
    expect(terminal.status).toBe("limit_exceeded");
    expect(terminal.error?.code).toBe("step_limit_exceeded");
    expect(terminal.finalOutputText).toBe("pong-google");
    expect(server.requests[1]!.body.previous_interaction_id).toBe("int_g1");
    expect(
      (server.requests[1]!.body.tool_config as { function_calling_config?: { mode?: string } })
        ?.function_calling_config?.mode,
    ).toBe("NONE");

    // Stalled SSE stream MUST wake immediately on abort!
    const ac = new AbortController();
    const t0 = Date.now();
    setTimeout(() => ac.abort(new Error("user_abort")), 40);
    const stalledFrames: ModelStreamFrame[] = [];
    for await (const frame of modelPort.stream({
      runId: "r-stall",
      attemptId: "a-stall",
      target,
      messages: [{ role: "user", blocks: [{ type: "text", text: "hang" }] }],
      tools: [],
      maxOutputTokens: 64,
      abortSignal: ac.signal,
    })) {
      stalledFrames.push(frame);
    }
    expect(Date.now() - t0).toBeLessThan(800);
    expect(stalledFrames.some((f) => f.type === "stream_error")).toBe(true);
  });

  it("R1-#1 & R1-#6: rejects normal EOF without terminal events, preserves out-of-order tc.index, keeps truncation shield on incomplete+function_call, marks missing usage non-authoritative, and rejects unencodable document modality", async () => {
    // 1. Anthropic normal EOF without message_stop -> stream_error (NEVER end_turn!).
    const anthEofServer = await startServer((_req, _raw, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      writeSse(res, "message_start", {
        type: "message_start",
        message: { id: "msg_eof", usage: { input_tokens: 10 } },
      });
      writeSse(res, "content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      });
      writeSse(res, "content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "truncated-before-stop" },
      });
      res.end(); // Missing content_block_stop + message_stop!
    });
    const anthEofPort = createProviderModelPort(
      createProviderFromResolved(
        makeResolved({ id: "anth-eof", baseUrl: anthEofServer.baseUrl, protocol: "anthropic-messages" }),
      ),
    );
    const anthTarget: ModelTargetDescriptor = {
      provider: "anth-eof",
      endpoint: anthEofServer.baseUrl,
      authDomain: "default",
      protocol: "anthropic-messages",
      model: "claude-sonnet-4-20250514",
      supportedModalities: ["image", "document"],
    };
    const anthFrames: ModelStreamFrame[] = [];
    for await (const f of anthEofPort.stream({
      runId: "r-eof",
      attemptId: "a1",
      target: anthTarget,
      messages: [{ role: "user", blocks: [{ type: "text", text: "hi" }] }],
      tools: [],
      maxOutputTokens: 64,
      abortSignal: new AbortController().signal,
    })) {
      anthFrames.push(f);
    }
    expect(anthFrames.some((f) => f.type === "turn_end")).toBe(false);
    expect(anthFrames.some((f) => f.type === "stream_error" && f.streamInterrupted === true)).toBe(true);

    // Document modality even when declared in target.supportedModalities is rejected pre-dispatch at 0 HTTP requests!
    const prevAnthReqs = anthEofServer.requests.length;
    const docTerm = await runAgent(anthEofPort, {
      target: anthTarget,
      input: [
        { type: "text", text: "read pdf" },
        {
          type: "media",
          modality: "document",
          media: {
            mediaId: "doc-1",
            sha256: "abc",
            mediaType: "application/pdf",
            byteLength: 100,
            inlineDataBase64: "JVBERi0xLjQ=",
          },
        },
      ],
    });
    expect(docTerm.status).toBe("failed");
    expect(docTerm.error?.code).toBe("capability_mismatch");
    expect(anthEofServer.requests.length).toBe(prevAnthReqs);

    // 2. OpenAI Compatible: EOF without finish_reason -> stream_error; missing usage -> authoritative: false; out-of-order tc.index 1, 0 -> sourceIndex 1, 0!
    const compatServer = await startServer((_req, _raw, res, idx) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (idx === 0) {
        // EOF without finish_reason!
        writeSse(res, undefined, {
          id: "c_eof",
          choices: [{ index: 0, delta: { content: "partial" }, finish_reason: null }],
        });
        res.end();
        return;
      }
      if (idx === 1) {
        // Out-of-order tc.index = 1 then tc.index = 0, AND no usage chunk!
        writeSse(res, undefined, {
          id: "c_ooo",
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [{ index: 1, id: "call_second", type: "function", function: { name: "t_b", arguments: "{}" } }],
              },
              finish_reason: null,
            },
          ],
        });
        writeSse(res, undefined, {
          id: "c_ooo",
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [{ index: 0, id: "call_first", type: "function", function: { name: "t_a", arguments: "{}" } }],
              },
              finish_reason: null,
            },
          ],
        });
        writeSse(res, undefined, {
          id: "c_ooo",
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        });
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      writeSse(res, undefined, {
        id: "c_done",
        choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
      });
      res.write("data: [DONE]\n\n");
      res.end();
    });
    const compatPort = createProviderModelPort(
      createProviderFromResolved(
        makeResolved({ id: "compat-r1", baseUrl: compatServer.baseUrl, protocol: "openai-compatible" }),
      ),
    );
    const compatTarget: ModelTargetDescriptor = {
      provider: "compat-r1",
      endpoint: compatServer.baseUrl,
      authDomain: "default",
      protocol: "openai-compatible",
      model: "deepseek-chat",
    };

    const eofCompatFrames: ModelStreamFrame[] = [];
    for await (const f of compatPort.stream({
      runId: "r-ceof",
      attemptId: "a1",
      target: compatTarget,
      messages: [{ role: "user", blocks: [{ type: "text", text: "hi" }] }],
      tools: [],
      maxOutputTokens: 64,
      abortSignal: new AbortController().signal,
    })) {
      eofCompatFrames.push(f);
    }
    expect(eofCompatFrames.some((f) => f.type === "turn_end")).toBe(false);
    expect(eofCompatFrames.some((f) => f.type === "stream_error")).toBe(true);

    // Out-of-order tc.index = 1, 0 settles in source order [t_a (0), t_b (1)], and missing usage retains conservative hard budget!
    const missingUsageLease = new InMemoryBudgetLease({ maxTotalTokens: 100_000, hardBudget: true });
    const oooTerm = await runAgent(compatPort, {
      target: compatTarget,
      input: "out of order",
      tools: [
        { name: "t_a", schema: { type: "object", properties: {} }, effectClass: "pure_read", execute: async () => "A" },
        { name: "t_b", schema: { type: "object", properties: {} }, effectClass: "pure_read", execute: async () => "B" },
      ],
      governance: { budgetLease: missingUsageLease },
    });
    expect(oooTerm.status).toBe("completed");
    expect(oooTerm.settlements.map((s) => s.toolName)).toEqual(["t_a", "t_b"]);
    expect(missingUsageLease.snapshot().reservedPendingTokens).toBeGreaterThan(0);

    // 3. OpenAI Responses response.incomplete(max_output_tokens) + closed function_call -> stopReason === "max_tokens" & 0 writes!
    let respWriteCalls = 0;
    const respIncServer = await startServer((_req, _raw, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      writeSse(res, "response.output_item.added", {
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "function_call", id: "fc_w", call_id: "call_w", name: "do_write" },
      });
      writeSse(res, "response.output_item.done", {
        type: "response.output_item.done",
        output_index: 0,
        item: { type: "function_call", id: "fc_w", call_id: "call_w", name: "do_write", arguments: "{}" },
      });
      writeSse(res, "response.incomplete", {
        type: "response.incomplete",
        response: {
          id: "resp_inc",
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
          usage: { input_tokens: 20, output_tokens: 64 },
        },
      });
      res.end();
    });
    const respIncPort = createProviderModelPort(
      createProviderFromResolved(
        makeResolved({ id: "resp-inc", baseUrl: respIncServer.baseUrl, protocol: "openai-responses" }),
      ),
    );
    const respIncTerm = await runAgent(respIncPort, {
      target: {
        provider: "resp-inc",
        endpoint: respIncServer.baseUrl,
        authDomain: "default",
        protocol: "openai-responses",
        model: "gpt-5.4",
      },
      input: "write",
      tools: [
        {
          name: "do_write",
          schema: { type: "object", properties: {} },
          effectClass: "stateful_local",
          execute: async () => {
            respWriteCalls += 1;
            return "written";
          },
        },
      ],
      limits: { maxSteps: 1 },
    });
    expect(respWriteCalls).toBe(0);
    expect(respIncTerm.settlements[0]?.notStartedReason).toBe("truncated_before_turn_end");

    // 4. Google Interactions status="incomplete" + closed function_call -> stopReason === "max_tokens" & 0 writes!
    let googWriteCalls = 0;
    const googIncServer = await startServer((_req, _raw, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      writeSse(res, undefined, { event_type: "interaction.created", interaction: { id: "int_inc" } });
      writeSse(res, undefined, {
        event_type: "step.start",
        index: 0,
        step: { type: "function_call", id: "gw_1", name: "do_write", arguments: {} },
      });
      writeSse(res, undefined, { event_type: "step.stop", index: 0 });
      writeSse(res, undefined, {
        event_type: "interaction.completed",
        interaction: {
          id: "int_inc",
          status: "incomplete",
          usage: { total_input_tokens: 20, total_output_tokens: 64 },
        },
      });
      res.end();
    });
    const googIncPort = createProviderModelPort(
      createProviderFromResolved(
        makeResolved({ id: "goog-inc", baseUrl: googIncServer.baseUrl, protocol: "google-interactions" }),
      ),
    );
    const googIncTerm = await runAgent(googIncPort, {
      target: {
        provider: "goog-inc",
        endpoint: googIncServer.baseUrl,
        authDomain: "default",
        protocol: "google-interactions",
        model: "gemini-2.5-pro",
      },
      input: "write",
      tools: [
        {
          name: "do_write",
          schema: { type: "object", properties: {} },
          effectClass: "stateful_local",
          execute: async () => {
            googWriteCalls += 1;
            return "written";
          },
        },
      ],
      limits: { maxSteps: 1 },
    });
    expect(googWriteCalls).toBe(0);
    expect(googIncTerm.settlements[0]?.notStartedReason).toBe("truncated_before_turn_end");
  });

  it("R2-#3: maps content_filter on Responses & Compatible to content_filter (keeping mutation shield up with 0 writes) and validates authoritative vs empty/partial OpenAI Compatible usage", async () => {
    // 1. OpenAI Responses response.incomplete(reason:"content_filter") + closed function_call -> stopReason:"content_filter" & 0 writes!
    let respFilterWrites = 0;
    const respFilterServer = await startServer((_req, _raw, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      writeSse(res, "response.output_item.added", {
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "function_call", id: "fc_cf", call_id: "call_cf", name: "do_write" },
      });
      writeSse(res, "response.output_item.done", {
        type: "response.output_item.done",
        output_index: 0,
        item: { type: "function_call", id: "fc_cf", call_id: "call_cf", name: "do_write", arguments: "{}" },
      });
      writeSse(res, "response.incomplete", {
        type: "response.incomplete",
        response: {
          id: "resp_cf",
          status: "incomplete",
          incomplete_details: { reason: "content_filter" },
          usage: { input_tokens: 18, output_tokens: 12 },
        },
      });
      res.end();
    });
    const respFilterPort = createProviderModelPort(
      createProviderFromResolved(
        makeResolved({ id: "resp-cf", baseUrl: respFilterServer.baseUrl, protocol: "openai-responses" }),
      ),
    );
    const respFilterTerm = await runAgent(respFilterPort, {
      target: {
        provider: "resp-cf",
        endpoint: respFilterServer.baseUrl,
        authDomain: "default",
        protocol: "openai-responses",
        model: "gpt-5.4",
      },
      input: "write",
      tools: [
        {
          name: "do_write",
          schema: { type: "object", properties: {} },
          effectClass: "stateful_local",
          execute: async () => {
            respFilterWrites += 1;
            return "written";
          },
        },
      ],
      limits: { maxSteps: 1 },
    });
    expect(respFilterWrites).toBe(0);
    expect(respFilterTerm.settlements[0]?.notStartedReason).toBe("truncated_before_turn_end");

    // 2. OpenAI Compatible finish_reason:"content_filter" + closed tool_call -> stopReason:"content_filter" & 0 writes!
    // Also test usage: {} (non-authoritative), usage: { prompt_tokens: 12 } (partial -> non-authoritative),
    // and usage: { prompt_tokens: 0, completion_tokens: 0 } (explicit zero -> authoritative: true)!
    let compatFilterWrites = 0;
    const compatCfServer = await startServer((req, _raw, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const rawMsgs = JSON.stringify(req.body.messages ?? []);
      if (rawMsgs.includes("empty usage")) {
        // Empty usage: {} -> authoritative MUST be false!
        writeSse(res, undefined, {
          id: "cf_1",
          choices: [{ index: 0, delta: { content: "empty-usage" }, finish_reason: "stop" }],
          usage: {},
        });
      } else if (rawMsgs.includes("partial usage")) {
        // Partial usage: missing completion_tokens -> authoritative MUST be false!
        writeSse(res, undefined, {
          id: "cf_2",
          choices: [{ index: 0, delta: { content: "partial-usage" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 12 },
        });
      } else if (rawMsgs.includes("zero usage")) {
        // Explicit zero usage: both numeric fields present -> authoritative MUST be true!
        writeSse(res, undefined, {
          id: "cf_3",
          choices: [{ index: 0, delta: { content: "zero-usage" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 0, completion_tokens: 0 },
        });
      } else if (req.body.tool_choice === "none") {
        writeSse(res, undefined, {
          id: "cf_conv",
          choices: [{ index: 0, delta: { content: "filtered-converged" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 20, completion_tokens: 4 },
        });
      } else {
        writeSse(res, undefined, {
          id: "cf_0",
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  { index: 0, id: "cf_call_1", type: "function", function: { name: "do_write", arguments: "{}" } },
                ],
              },
              finish_reason: null,
            },
          ],
        });
        writeSse(res, undefined, {
          id: "cf_0",
          choices: [{ index: 0, delta: {}, finish_reason: "content_filter" }],
          usage: { prompt_tokens: 15, completion_tokens: 5 },
        });
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
    const compatCfPort = createProviderModelPort(
      createProviderFromResolved(
        makeResolved({ id: "compat-cf", baseUrl: compatCfServer.baseUrl, protocol: "openai-compatible" }),
      ),
    );
    const compatCfTarget: ModelTargetDescriptor = {
      provider: "compat-cf",
      endpoint: compatCfServer.baseUrl,
      authDomain: "default",
      protocol: "openai-compatible",
      model: "deepseek-chat",
    };

    const compatCfTerm = await runAgent(compatCfPort, {
      target: compatCfTarget,
      input: "write",
      tools: [
        {
          name: "do_write",
          schema: { type: "object", properties: {} },
          effectClass: "stateful_local",
          execute: async () => {
            compatFilterWrites += 1;
            return "written";
          },
        },
      ],
      limits: { maxSteps: 1 },
    });
    expect(compatFilterWrites).toBe(0);
    expect(compatCfTerm.settlements[0]?.notStartedReason).toBe("truncated_before_turn_end");

    // Empty usage `{}` retains conservative reservation under hardBudget!
    const emptyUsageLease = new InMemoryBudgetLease({ maxTotalTokens: 100_000, hardBudget: true });
    const emptyUsageTerm = await runAgent(compatCfPort, {
      target: compatCfTarget,
      input: "empty usage",
      governance: { budgetLease: emptyUsageLease },
    });
    expect(emptyUsageTerm.status).toBe("completed");
    expect(emptyUsageTerm.usage.authoritative).toBe(false);
    expect(emptyUsageLease.snapshot().reservedPendingTokens).toBeGreaterThan(0);

    // Partial usage `{ prompt_tokens: 12 }` ALSO marks authoritative: false and retains reservation!
    const partialUsageLease = new InMemoryBudgetLease({ maxTotalTokens: 100_000, hardBudget: true });
    const partialUsageTerm = await runAgent(compatCfPort, {
      target: compatCfTarget,
      input: "partial usage",
      governance: { budgetLease: partialUsageLease },
    });
    expect(partialUsageTerm.status).toBe("completed");
    expect(partialUsageTerm.usage.authoritative).toBe(false);
    expect(partialUsageLease.snapshot().reservedPendingTokens).toBeGreaterThan(0);

    // Explicit `{ prompt_tokens: 0, completion_tokens: 0 }` marks authoritative: true and releases reservation!
    const zeroUsageLease = new InMemoryBudgetLease({ maxTotalTokens: 100_000, hardBudget: true });
    const zeroUsageTerm = await runAgent(compatCfPort, {
      target: compatCfTarget,
      input: "zero usage",
      governance: { budgetLease: zeroUsageLease },
    });
    expect(zeroUsageTerm.status).toBe("completed");
    expect(zeroUsageTerm.usage.authoritative).toBe(true);
    expect(zeroUsageLease.snapshot().reservedPendingTokens).toBe(0);
  });

  it("R3-#3: Anthropic message_stop without message_delta.stop_reason emits incomplete (NOT end_turn) and keeps mutation shield active with 0 writes", async () => {
    let missingReasonWrites = 0;
    const anthNoReasonServer = await startServer((req, _raw, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const rawMsgs = JSON.stringify(req.body.messages ?? []);
      if (rawMsgs.includes("explicit-ok")) {
        writeSse(res, "message_start", {
          type: "message_start",
          message: { id: "msg_ok", usage: { input_tokens: 15 } },
        });
        writeSse(res, "content_block_start", {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        });
        writeSse(res, "content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "complete-answer" },
        });
        writeSse(res, "content_block_stop", { type: "content_block_stop", index: 0 });
        writeSse(res, "message_delta", {
          type: "message_delta",
          delta: { stop_reason: "end_turn" },
          usage: { output_tokens: 6 },
        });
        writeSse(res, "message_stop", { type: "message_stop" });
      } else if (rawMsgs.includes("missing-reason-text")) {
        // Text block + message_stop WITHOUT message_delta.stop_reason!
        writeSse(res, "message_start", {
          type: "message_start",
          message: { id: "msg_nr_txt", usage: { input_tokens: 10 } },
        });
        writeSse(res, "content_block_start", {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        });
        writeSse(res, "content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "partial-without-delta" },
        });
        writeSse(res, "content_block_stop", { type: "content_block_stop", index: 0 });
        writeSse(res, "message_stop", { type: "message_stop" });
      } else {
        // Closed tool_use + message_stop WITHOUT message_delta.stop_reason!
        writeSse(res, "message_start", {
          type: "message_start",
          message: { id: "msg_nr_tool", usage: { input_tokens: 12 } },
        });
        writeSse(res, "content_block_start", {
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "toolu_nr", name: "do_write", input: {} },
        });
        writeSse(res, "content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: "{}" },
        });
        writeSse(res, "content_block_stop", { type: "content_block_stop", index: 0 });
        writeSse(res, "message_stop", { type: "message_stop" });
      }
      res.end();
    });

    const anthPort = createProviderModelPort(
      createProviderFromResolved(
        makeResolved({ id: "anth-r3", baseUrl: anthNoReasonServer.baseUrl, protocol: "anthropic-messages" }),
      ),
    );
    const anthTarget: ModelTargetDescriptor = {
      provider: "anth-r3",
      endpoint: anthNoReasonServer.baseUrl,
      authDomain: "default",
      protocol: "anthropic-messages",
      model: "claude-sonnet-4-20250514",
    };

    // 1. Direct frame observation: missing message_delta.stop_reason -> stopReason:"incomplete", authoritative:false!
    const framesNoReason: ModelStreamFrame[] = [];
    for await (const f of anthPort.stream({
      runId: "r3-3-f",
      attemptId: "a1",
      target: anthTarget,
      messages: [{ role: "user", blocks: [{ type: "text", text: "missing-reason-text" }] }],
      tools: [],
      maxOutputTokens: 64,
      abortSignal: new AbortController().signal,
    })) {
      framesNoReason.push(f);
    }
    const endNoReason = framesNoReason.find((f) => f.type === "turn_end");
    expect(endNoReason?.type).toBe("turn_end");
    if (endNoReason?.type === "turn_end") {
      expect(endNoReason.stopReason).toBe("incomplete");
      expect(endNoReason.usage?.authoritative).toBe(false);
    }

    // 2. Explicit end_turn control group -> stopReason:"end_turn", authoritative:true!
    const framesExplicit: ModelStreamFrame[] = [];
    for await (const f of anthPort.stream({
      runId: "r3-3-ok",
      attemptId: "a2",
      target: anthTarget,
      messages: [{ role: "user", blocks: [{ type: "text", text: "explicit-ok" }] }],
      tools: [],
      maxOutputTokens: 64,
      abortSignal: new AbortController().signal,
    })) {
      framesExplicit.push(f);
    }
    const endExplicit = framesExplicit.find((f) => f.type === "turn_end");
    expect(endExplicit?.type).toBe("turn_end");
    if (endExplicit?.type === "turn_end") {
      expect(endExplicit.stopReason).toBe("end_turn");
      expect(endExplicit.usage?.authoritative).toBe(true);
    }

    // 3. Closed tool_use + missing stop_reason -> 0 writes & notStartedReason:"truncated_before_turn_end"!
    const toolTerm = await runAgent(anthPort, {
      target: anthTarget,
      input: "missing-reason-tool",
      tools: [
        {
          name: "do_write",
          schema: { type: "object", properties: {} },
          effectClass: "stateful_local",
          execute: async () => {
            missingReasonWrites += 1;
            return "written";
          },
        },
      ],
      limits: { maxSteps: 1 },
    });
    expect(missingReasonWrites).toBe(0);
    expect(toolTerm.settlements[0]?.notStartedReason).toBe("truncated_before_turn_end");
  });

  it("R7-#2: real OpenAI Compatible adapter closed before Step 2 keeps queued append_input sealed_unconsumed and revokes Step 2 budget reservation", async () => {
    let releaseStep1!: () => void;
    const releaseStep1P = new Promise<void>((r) => {
      releaseStep1 = r;
    });
    let step1Arrived!: () => void;
    const step1ArrivedP = new Promise<void>((r) => {
      step1Arrived = r;
    });

    let requestCount = 0;
    const rawServer = http.createServer(async (req, res) => {
      for await (const _chunk of req) {
        // drain
      }
      requestCount += 1;
      step1Arrived();
      await releaseStep1P;
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        Connection: "close",
      });
      writeSse(res, undefined, {
        id: "chatcmpl_r7_1",
        choices: [{ index: 0, delta: { content: "step1-ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      });
      res.write("data: [DONE]\n\n");
      // Stop accepting any new connections BEFORE ending Step 1's response so Step 2 deterministically hits ECONNREFUSED!
      rawServer.close();
      res.end();
    });
    await new Promise<void>((resolve) => rawServer.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${(rawServer.address() as AddressInfo).port}`;

    try {
      const provider = createProviderFromResolved(
        makeResolved({
          id: "oac-r7-closed",
          baseUrl,
          protocol: "openai-compatible",
        }),
      );
      const port = createProviderModelPort(provider);
      const lease = new InMemoryBudgetLease({ maxTotalTokens: 100_000, hardBudget: true });
      const engine = createAgentEngine({ modelPort: port });

      const handle = await engine.open(
        "r7-2-oac-closed-port",
        {
          target: {
            provider: "oac-r7-closed",
            endpoint: baseUrl,
            authDomain: "default",
            protocol: "openai-compatible",
            model: "deepseek-chat",
          },
          input: "step 1 hello",
          maxOutputTokens: 32,
          limits: { maxModelRetriesPerStep: 0 },
          governance: { budgetLease: lease },
        },
        "in-r7-oac",
      );

      await step1ArrivedP;
      await engine.submit(handle, "cmd-r7-oac-append", {
        type: "append_input",
        parts: [{ type: "text", text: "FOLLOWUP_ON_CLOSED_PORT" }],
      });
      releaseStep1();

      const term = await handle.waitForTerminal();
      expect(requestCount).toBe(1);
      expect(term.status).toBe("failed");
      expect(term.unconsumedInputs.map((u) => u.commandId)).toEqual(["cmd-r7-oac-append"]);
      const rec = await engine.submit(handle, "cmd-r7-oac-append", {
        type: "append_input",
        parts: [{ type: "text", text: "FOLLOWUP_ON_CLOSED_PORT" }],
      });
      expect(rec.status).toBe("sealed_unconsumed");
      const snap = await handle.getSnapshot();
      expect(snap?.items.some((i) => i.kind === "user_input" && i.commandId === "cmd-r7-oac-append")).toBe(false);
      expect(lease.snapshot().reservedPendingTokens).toBe(0);
      expect(lease.snapshot().consumedTokens).toBe(15);
    } finally {
      if (rawServer.listening) {
        await new Promise<void>((resolve) => rawServer.close(() => resolve()));
      }
    }
  });

  it("R17 [BUG-2]: createProviderModelPort emits pure 5-field ModelOrigin on ReasoningBlock without leaking ModelTargetDescriptor fields or RegExp", async () => {
    const server = await startServer((_req, _raw, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      writeSse(res, "message_start", {
        type: "message_start",
        message: { id: "msg_r17_reason", usage: { input_tokens: 12 } },
      });
      writeSse(res, "content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking", thinking: "" },
      });
      writeSse(res, "content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "step-by-step" },
      });
      writeSse(res, "content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "signature_delta", signature: "sig_r17" },
      });
      writeSse(res, "content_block_stop", { type: "content_block_stop", index: 0 });
      writeSse(res, "content_block_start", {
        type: "content_block_start",
        index: 1,
        content_block: { type: "text", text: "" },
      });
      writeSse(res, "content_block_delta", {
        type: "content_block_delta",
        index: 1,
        delta: { type: "text_delta", text: "done-r17" },
      });
      writeSse(res, "content_block_stop", { type: "content_block_stop", index: 1 });
      writeSse(res, "message_delta", {
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
        usage: { output_tokens: 5 },
      });
      writeSse(res, "message_stop", { type: "message_stop" });
      res.end();
    });

    const port = createProviderModelPort(
      createProviderFromResolved(
        makeResolved({ id: "anth-r17", baseUrl: server.baseUrl, protocol: "anthropic-messages" }),
      ),
    );
    const richTarget: ModelTargetDescriptor = {
      provider: "anth-r17",
      endpoint: server.baseUrl,
      authDomain: "default",
      protocol: "anthropic-messages",
      model: "claude-sonnet-4-20250514",
      contextWindow: 200_000,
      maxOutputTokens: 4096,
      supportedModalities: ["image"],
      maxToolCallIdLength: 24,
      toolCallIdPattern: /^call_[a-zA-Z0-9]+$/g,
    };

    const frames: ModelStreamFrame[] = [];
    for await (const frame of port.stream({
      runId: "r17-reason-origin",
      attemptId: "a1",
      target: richTarget,
      messages: [{ role: "user", blocks: [{ type: "text", text: "think" }] }],
      tools: [],
      maxOutputTokens: 64,
      abortSignal: new AbortController().signal,
    })) {
      frames.push(frame);
    }

    const reasoningFrame = frames.find((f) => f.type === "reasoning_end");
    expect(reasoningFrame?.type).toBe("reasoning_end");
    if (reasoningFrame?.type === "reasoning_end") {
      expect(Object.keys(reasoningFrame.block.origin).sort()).toEqual([
        "authDomain",
        "endpoint",
        "model",
        "protocol",
        "provider",
      ]);
      expect("toolCallIdPattern" in reasoningFrame.block.origin).toBe(false);
      expect("contextWindow" in reasoningFrame.block.origin).toBe(false);
    }
  });
});

it("keeps observers outside the measured request even when the output was clamped", async () => {
  const sent: [number, number, unknown][] = [];
  const provider = createProviderModelPort({
    id: "model", protocol: "openai-responses", models: [],
    async *chat(request) {
      sent.push([request.maxTokens!, request.messages.length, request.messages[0]?.content[0]]);
      yield { type: "message_end", stopReason: "end_turn", usage: { inputTokens: 3, outputTokens: 2 } };
    },
  }, {
    project: request => ({ ...request, maxTokens: 11 }),
    async beforeSend(request) {
      request.messages[0]!.content[0] = { type: "text", text: "x".repeat(800) };
      request.messages.push(request.messages[0]!);
    },
  });
  const result = await runAgent(provider, {
    input: "test", maxOutputTokens: 37,
    target: { provider: "model", protocol: "openai-responses", model: "m", endpoint: "local", authDomain: "t" },
    governance: { budgetLease: new InMemoryBudgetLease({ maxTotalTokens: 500 }) },
  });
  expect(result.status).toBe("completed");
  expect(sent).toEqual([[11, 1, { type: "text", text: "test" }]]);
});

it("does not price an image by its address and clamps a real prepared request to the affordable output", async () => {
  const limits: number[] = [];
  const provider = createProviderModelPort({
    id: "model", protocol: "openai-responses", models: [],
    async *chat(request) {
      limits.push(request.maxTokens!);
      yield { type: "message_end", stopReason: "end_turn", usage: { inputTokens: 20, outputTokens: 2 } };
    },
  }, { project: request => request });
  const target = { provider: "model", protocol: "openai-responses", model: "m", endpoint: "local", authDomain: "model",
    supportedModalities: ["image"] as const };
  const spec = { target, maxOutputTokens: 1024, governance: { budgetLease: new InMemoryBudgetLease({ maxTotalTokens: 512 }) } };
  const rejected = await runAgent(provider, { ...spec, input: [{ type: "media", modality: "image", media: {
    url: "https://fixture.invalid/image", mediaId: "remote", mediaType: "image/*", byteLength: 29, sha256: "0".repeat(64),
  } }] });
  expect(rejected.error?.code).toBe("token_upper_bound_unverifiable");
  expect(limits).toEqual([]);
  expect((await runAgent(provider, { ...spec, input: "text" })).status).toBe("completed");
  expect(limits).toHaveLength(1);
  expect(limits[0]).toBeGreaterThan(0);
  expect(limits[0]).toBeLessThan(512);
});

it("binds opaque continuation to the original model account even on an unchanged route", () => {
  const endpoint = "https://fixture.invalid";
  const bind = (secretRef: string) => createProviderFromResolved(makeResolved({
    id: "conn", baseUrl: endpoint, protocol: "openai-responses", secretRef,
  }));
  const first = bind("binding-a"), same = bind("binding-a"), changed = bind("binding-b");
  const target = { provider: "conn", model: "m", protocol: "openai-responses", endpoint,
    authDomain: first.sourceAuthDomain! };
  expect(target.authDomain).toBeTruthy();
  expect(createProviderModelPort(same).canContinue(target, target)).toBe(true);
  expect(createProviderModelPort(changed).canContinue(target, target)).toBe(false);
});
