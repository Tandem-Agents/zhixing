import { describe, expect, it, vi } from "vitest";
import { createEventBus } from "@zhixing-ai/core/events";
import { MockLLMProvider } from "@zhixing-ai/core/test-support/mock-provider";
import {
  userMessage,
  type AgentEventMap,
  type LLMRole,
  type Message,
  type RunResult,
  type ToolDefinition,
  type ToolExecutionContext,
} from "@zhixing-ai/core/types";
import { exerciseSession } from "./engine-probe.js";

function tool(
  name: string,
  call: ToolDefinition["call"],
  extra: Partial<ToolDefinition> = {},
): ToolDefinition {
  return {
    name,
    description: name,
    call,
    inputSchema: { type: "object" },
    effectClass: "pure_read",
    isReadOnly: true,
    ...extra,
  };
}

const calls = (...names: string[]) => names.map((name, i) => ({ id: "call-" + i, name, input: {} }));
const basic = { messages: [userMessage("work")], model: "mock-model" };
const mutating = { isReadOnly: false, effectClass: "stateful_local" as const, conflictDomain: "one" };
describe("session output at the product boundary", () => {
  it("passes live call identities and role handles to independent reads and preserves source order", async () => {
    const provider = new MockLLMProvider([
      { toolCalls: calls("read", "read", "read") },
      { text: "finished" },
    ]);
    const role: LLMRole = {
      model: basic.model,
      provider,
      chat: (r) => provider.chat({ ...r, model: basic.model }),
    };
    const roles = { main: role, light: role, power: role };
    const contexts: ToolExecutionContext[] = [];
    const allStarted = Promise.withResolvers<void>();
    let completed!: RunResult;
    const read = tool(
      "read",
      async (_args, ctx) => {
        contexts.push(ctx);
        if (contexts.length === 3) allStarted.resolve();
        await allStarted.promise;
        return {
          content: "published",
          presentation: {
            kind: "file-diff",
            path: "one.ts",
            operation: "modified",
            changeStats: { kind: "exact", addedLines: 1, removedLines: 1 },
            hunks: [],
          },
        };
      },
      { isParallelSafe: true },
    );
    const { yields, result } = await exerciseSession({
      ...basic,
      provider,
      tools: [read],
      llmRoles: roles,
      workingDirectory: process.cwd(),
      report: (out) => {
        completed = out;
      },
    });
    expect(result.reason).toBe("completed");
    expect(new Set(contexts.map((ctx) => ctx.toolCallId)).size).toBe(3);
    for (const ctx of contexts) {
      expect(ctx.llm).toBe(roles);
      expect(ctx.workingDirectory).toBe(process.cwd());
      expect(ctx.abortSignal).toBeInstanceOf(AbortSignal);
      expect(ctx.toolCallId).toBeTruthy();
    }
    expect(yields.filter((e) => e.type === "tool_end").map((e) => e.result.presentation?.kind)).toEqual([
      "file-diff",
      "file-diff",
      "file-diff",
    ]);
    expect(completed.newMessages.map((m) => m.role)).toEqual(["assistant", "user", "assistant"]);
    expect(completed.newMessages[1]?.content).toEqual(
      calls("read", "read", "read").map((call) => ({
        type: "tool_result",
        toolUseId: call.id,
        content: "published",
      })),
    );
    expect(JSON.stringify(provider.calls)).not.toContain("file-diff");
    expect(JSON.stringify(completed.runRecord)).not.toContain("file-diff");
  });

  it("observes a mutation only around its actual entry and rejects the rest of the batch over quota", async () => {
    const order: string[] = [];
    const provider = new MockLLMProvider([{ toolCalls: calls("write", "write") }, { text: "finished" }]);
    const write = tool(
      "write",
      async (_args, ctx) => {
        expect(ctx.llm).toBeUndefined();
        order.push("write");
        return { content: "written" };
      },
      { ...mutating, maxCallsPerTurn: 1 },
    );
    const { result, yields } = await exerciseSession({
      ...basic,
      provider,
      tools: [write],
      toolSideEffectObserver: {
        async start() {
          order.push("before");
          return "receipt";
        },
        async finish(token, outcome) {
          order.push(String(token) + ":" + outcome.status);
        },
      },
    });
    expect(order).toEqual(["before", "write", "receipt:ok"]);
    expect(yields.filter((e) => e.type === "tool_end").map((e) => !!e.result.isError)).toEqual([
      false,
      true,
    ]);
    expect(result.reason).toBe("completed");
  });

  it.each([
    false,
    true,
  ])("keeps a selected exclusive call distinct from the unstarted peer, failed=%s", async (failed) => {
    const provider = new MockLLMProvider([{ toolCalls: calls("read", "control", "write") }]);
    const peer = vi.fn(async () => ({ content: "bad" }));
    const control = tool("control", async () => ({ content: "decided", isError: failed }), {
      ...mutating,
      exclusiveInitialControl: { validateInput: () => undefined },
    });
    let record!: RunResult;
    const { yields, result } = await exerciseSession({
      ...basic,
      provider,
      tools: [tool("read", peer), control, tool("write", peer, mutating)],
      enabledExclusiveControls: new Set(["control"]),
      report: (r) => {
        record = r;
      },
    });
    expect(result.reason).toBe(failed ? "error" : "completed");
    expect(peer).not.toHaveBeenCalled();
    expect(provider.callCount).toBe(1);
    const disposition = { kind: "not-started", reason: "exclusive-control", selectedTool: "control" };
    const ends = yields.filter((e) => e.type === "tool_end");
    expect(ends).toHaveLength(3);
    for (const i of [0, 2]) {
      expect(ends[i]?.result.presentation).toEqual({ ...disposition, toolCallId: "call-" + i });
      expect(record.newMessages[1]!.content[i]).toMatchObject({
        type: "tool_result",
        toolUseId: "call-" + i,
        isError: true,
        disposition,
      });
    }
    expect(JSON.stringify(record.newMessages)).not.toContain("presentation");
  });

  it.each([
    "throw",
    "event",
    "cancel",
    "success",
  ] as const)("reports one request end with known usage only when provided (%s)", async (mode) => {
    const bus = createEventBus<AgentEventMap>();
    const ends: AgentEventMap["llm:request_end"][] = [];
    bus.on("llm:request_end", (entry) => {
      ends.push(entry);
    });
    const ac = new AbortController();
    const peer = vi.fn(async () => ({ content: "bad" }));
    const provider = new MockLLMProvider([{ text: "scripted" }]);
    let record!: RunResult;
    await exerciseSession({
      ...basic,
      eventBus: bus,
      provider,
      abortSignal: ac.signal,
      report: (r) => {
        record = r;
      },
      tools: [tool("write", peer, mutating)],
      deps: {
        callLLM: async function* () {
          yield { type: "message_start" };
          yield { type: "text_delta", text: "partial" };
          if (mode === "success") {
            yield {
              type: "message_end",
              stopReason: "end_turn",
              usage: { inputTokens: 7, outputTokens: 4 },
            };
            return;
          }
          yield { type: "tool_call_start", id: "partial", name: "write" };
          yield { type: "tool_call_delta", id: "partial", argsFragment: "{" };
          if (mode === "cancel") ac.abort();
          else if (mode === "throw") throw Error("transport failure");
          else yield { type: "error", error: Error("provider failure") };
        },
      },
    });
    expect(peer).not.toHaveBeenCalled();
    expect(ends).toHaveLength(1);
    expect(ends[0]!.usageReported).toBe(mode === "success");
    if (mode === "success") expect(record.runRecord.messages.at(-1)?.role).toBe("assistant");
    expect(record.agentResult.reason).toBe(
      mode === "success" ? "completed" : mode === "cancel" ? "aborted" : "error",
    );
    expect(record.newMessages.some((m: Message) => m.content.some((b) => b.type === "tool_use"))).toBe(
      false,
    );
  });
});

it("delivers all letters at a natural close in one request and acknowledges each source once", async () => {
  const letters = ["a", "b"].map((id) => ({
    ...userMessage(id),
    inputIdentity: { id, source: { kind: "conversation" as const, conversationId: id } },
  }));
  const provider = new MockLLMProvider([{ text: "one" }, { text: "two" }]);
  const receipts: string[][] = [];
  const close = vi.fn(async () => {});
  let record!: RunResult;
  await exerciseSession({
    ...basic,
    provider,
    report: (r) => {
      record = r;
    },
    inputPort: {
      async receive({ seen }) {
        receipts.push([...(seen ?? [])]);
        return letters.filter((l) => !seen?.includes(l.inputIdentity.id));
      },
      close,
    },
  });
  expect(receipts).toEqual([[], ["a", "b"]]);
  expect(close).toHaveBeenCalledOnce();
  expect(provider.calls).toHaveLength(2);
  expect(provider.calls[1]?.messages.at(-1)?.content.map((b) => (b.type === "text" ? b.text : ""))).toEqual(
    ["a", "b"].map((id) => '<input-source kind="conversation" id="' + id + '" />\n' + id),
  );
  expect(record.newMessages.slice(1, 3)).toEqual(letters);
  expect(record.engineTerminal?.unconsumedInputIds).toEqual([]);
});
