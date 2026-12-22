import { describe, expect, it, vi } from "vitest";
import { createProviderFromResolved, DEFAULT_QUIRKS } from "@zhixing-ai/providers";
import { MockLLMProvider } from "@zhixing-ai/core/test-support/mock-provider";
import { extractText, userMessage, type AgentYield, type Message, type RunResult } from "@zhixing-ai/core/types";
import { projectProcessYield } from "@zhixing-ai/rpc/session-wire";
import { projectSessionTurn } from "@zhixing-ai/rpc/session-turn-stream";
import { TextSessionOutput } from "../../text-session-io.js";
import { TerminalOutputProjection } from "../../terminal/output.js";
import { ConversationController } from "../conversation-controller.js";
import { exerciseSession, gate } from "./engine-probe.js";

const conversationId = "conv";
const runId = "r";
const origin = { channel: "rpc", worksceneContinuation: { kind: "result", conversationId: "ws:reports:primary", runId: "child" } };
const final = { v: 1, conversationId, runId, commitRevision: 1, digest: "sha256:" + "a".repeat(64) };

async function display(events: AgentYield[], messages: readonly Message[], mode: "assignment" | "process" | "local" | "delta" | "complete" | "early", result?: RunResult, tail: AgentYield[] = []) {
  const notify: Record<string, (event: unknown) => void> = {};
  const done = gate(), entering = gate<string>(), admit = gate();
  let committed = false;
  const conversation = {
    ...Object.fromEntries(["AssignmentStream", "Delta", "Complete", "Status", "Final", "Activity", "PostTurnControlIntent", "Process"]
      .map(name => ["on" + name, (handler: (event: unknown) => void) => { notify[name] = handler; return () => {}; }])),
    send: async (_text: string, _id: string, turnId: string) => {
      entering.resolve(turnId);
      if (mode === "early") await admit.promise;
      return { conversationId, sessionId: conversationId, turnId, runId };
    },
    statusHistory: async () => ({ notices: [], next: [] }),
    history: async () => ({ runs: committed ? [{ shardId: "s", record: { type: "run", runId, runIndex: 1,
      ...(mode === "assignment" && { worksceneContinuation: origin.worksceneContinuation }), messages } }] : [], hasMore: false }),
  };
  const written: string[] = [], terminal: string[] = [], gaps: unknown[] = [], text: string[] = [];
  const sink = new TextSessionOutput({ write: part => written.push(part) });
  const output = new TerminalOutputProjection(async part => { if (part.role === "assistant") terminal.push(part.text); },
    async () => {}, async err => { gaps.push(err); },
    { last: 0, work: action => action(), amend: async () => {}, seal: async () => {} });
  const controller = new ConversationController({ conversation: conversation as never, workscene: {} as never,
    onYield: (event, source) => {
      if (event.type === "text_delta") text.push(event.text);
      sink.yield(event);
      output.accept(event, source);
    },
    onObservedTurnComplete: () => done.resolve(),
  }, { conversationId, name: "test", mode: { kind: "main" } });
  try {
    const pending = mode === "early" ? controller.beginTurn("test") : undefined;
    let turn = mode === "local" || mode === "delta" || mode === "complete" ? await controller.beginTurn("test") : undefined;
    const turnId = pending ? await entering.promise : turn?.turnId;
    let seq = 0;
    for (const delta of events) {
      seq++;
      if (mode === "assignment") notify.AssignmentStream!({ v: 1, ref: { execution: "conversation", conversationId, runId },
        assignmentId: "a", streamEpoch: 1, seq, meta: { turnOrigin: origin }, payload: { kind: "agent-yield", yield: delta } });
      else if (mode === "delta") notify.Delta!({ conversationId, sessionId: conversationId, turnId: turn!.turnId, delta });
      else notify.Process!(projectProcessYield({ conversationId, runId, streamEpoch: 1, assignmentId: "a", sourceSeq: seq }, delta));
    }
    if (mode === "complete" || mode === "early") {
      const manager = {
        prepareRuntimeProjectionForTurn: async () => {},
        getSession: () => ({ turnCount: 0, window: { getRunInputMessages: () => [] } }),
        durableTurnExecutor: () => ({ async *run() { return result!; } }),
        publishPendingFinals: async () => {},
      };
      const received = await projectSessionTurn({ manager: manager as never, managed: { conversationId } as never,
        text: "test", turnId: turnId!, notify: (method, value) => {
          if (method === "session.complete") notify.Complete!(value);
        } });
      expect(received.kind).toBe("settled");
      expect(text.join("")).toBe(messages.filter(message => message.role === "assistant").map(extractText).join(""));
      // The assignment's original output can reach a slow observer after Complete.
      for (const delta of tail) notify.Process!(projectProcessYield({
        conversationId, runId, streamEpoch: 1, assignmentId: "a", sourceSeq: ++seq,
        turnOrigin: { channel: "rpc", triggeredBy: "user", messageIdentity: { id: turnId!, source: { kind: "user" } } },
      }, delta));
      if (pending) { admit.resolve(); turn = await pending; }
    }
    committed = true;
    notify.Final!(final);
    if (turn) await expect(turn.outcome).resolves.toMatchObject({ result: { reason: "completed" } });
    else await done.promise;
    notify.Final!(final);
    output.end(conversationId, turn?.turnId, runId);
    await output.drain();
    expect(gaps).toEqual([]);
    return { text: text.join(""), terminal: terminal.join(""), display: written.join("") };
  } finally {
    admit.resolve();
    controller.dispose();
    await output.close();
  }
}

describe("assistant responses from model to display", () => {
  it("retains the delivered reply when Complete precedes both the assignment stream and the send receipt", async () => {
    const provider = new MockLLMProvider([{ text: "answer" }]);
    let saved!: RunResult;
    const { yields } = await exerciseSession({ provider, messages: [userMessage("test")], model: "mock-model", report: r => { saved = r; } });
    expect(yields.some(e => e.type === "text_delta")).toBe(true);
    expect(await display([], saved.runRecord.messages, "early", saved, yields)).toEqual({ text: "answer", terminal: "answer", display: "answer" });
  });
  it.each(["process", "local"] as const)("recovers an offset gap from the original snapshot (%s)", async mode => {
    const message: Message = { role: "assistant", content: [{ type: "text", text: "甲乙丙" }] };
    const events: AgentYield[] = [
      { type: "text_delta", text: "甲", reply: 1, offset: 0 },
      { type: "text_delta", text: "丙", reply: 1, offset: 2 },
      { type: "assistant_message", message, reply: 1 },
    ];
    for (const live of [events, events.slice(1), events.slice(0, 2)]) {
      const shown = await display(live, [userMessage("q"), message, userMessage("again"), message], mode);
      expect(shown).toEqual({ text: "甲乙丙", terminal: "甲乙丙", display: "甲乙丙" });
    }
  });
  it.each([
    { shape: "one block", frames: [[0,"甲"],[0,"甲"]], expectText: "甲甲" },
    { shape: "two blocks", frames: [[0,"甲"],[1,"乙"]], expectText: "甲乙" },
    { shape: "equal blocks", frames: [[0,"甲"],[1,"甲"]], expectText: "甲甲" },
    { shape: "reverse", frames: [[1,"乙"],[0,"甲"]], expectText: "甲乙" },
    { shape: "interleaved", frames: [[0,"甲"],[1,"乙"],[0,"丙"]], expectText: "甲丙乙" },
  ] as const)("keeps Responses block order across live and recovered delivery ($shape)", async ({ frames, expectText }) => {
    const blocks: string[] = [];
    for (const [index, text] of frames) blocks[index] = (blocks[index] ?? "") + text;
    const items = blocks.map((text, i) => ({ id: "item" + i, type: "message", role: "assistant", status: "completed",
      content: [{ type: "output_text", text, annotations: [] }] }));
    const rows = [
      ...items.map((item, output_index) => ({ type: "response.output_item.added", item: { ...item, status: "in_progress", content: [] }, output_index })),
      ...frames.map(([output_index, delta]) => ({ type: "response.output_text.delta", item_id: "item" + output_index, output_index, content_index: 0, delta })),
      ...items.map((item, output_index) => ({ type: "response.output_item.done", item, output_index })),
      { type: "response.completed", response: { id: "reply", status: "completed", output: items, usage: { input_tokens: 2, output_tokens: 1 } } },
    ];
    const fetch = vi.fn(async () => new Response(rows.map((e, i) => "event: " + e.type + "\r\ndata: " +
      JSON.stringify({ ...e, sequence_number: i + 1 }) + "\r\n\r\n").join(""), { headers: { "content-type": "text/event-stream" } }));
    vi.stubGlobal("fetch", fetch);
    const provider = createProviderFromResolved({ id: "unit", connectionId: "unit", name: "test", protocol: "openai-responses",
      baseUrl: "https://fixture.invalid", authMode: "none", apiKey: "", declaredModels: [], quirks: { ...DEFAULT_QUIRKS } });
    try {
      let saved!: RunResult;
      const { result, yields } = await exerciseSession({ provider, messages: [userMessage("test")], model: "unit", report: r => { saved = r; } });
      expect(fetch).toHaveBeenCalledOnce();
      expect(result.reason).toBe("completed");
      expect(extractText(saved.newMessages.at(-1)!)).toBe(expectText);
      expect(yields.flatMap(e => e.type === "text_delta" ? e.text : []).join("")).toBe(expectText);
      for (const events of [yields, yields.slice(0, 1), []]) {
        const shown = await display(events, saved.runRecord.messages, "assignment");
        expect(shown).toEqual({ text: expectText, terminal: expectText, display: expectText });
      }
    } finally { await provider.close?.(); vi.unstubAllGlobals(); }
  });

  it.each(["assignment", "process", "local", "delta", "complete"] as const)("matches a prefix only within its own reply (%s)", async mode => {
    for (const answer of ["检查中", "检查中，这是结果"]) {
      const provider = new MockLLMProvider([{ text: "检查中", toolCalls: [{ id: "call", name: "read", input: {} }] }, { text: answer }]);
      const read = vi.fn(async () => ({ content: "ok" }));
      let saved!: RunResult;
      const { yields, result } = await exerciseSession({ provider, messages: [userMessage("test")], model: "mock-model",
        tools: [{ name: "read", description: "read", inputSchema: { type: "object" }, isReadOnly: true, effectClass: "pure_read",
          needsPermission: false, isParallelSafe: true, call: read }],
        report: r => { saved = r; } });
      expect([provider.callCount, read.mock.calls.length, result.reason]).toEqual([2, 1, "completed"]);
      expect(saved.newMessages.filter(m => m.role === "assistant").map(extractText)).toEqual(["检查中", answer]);
      const boundary = yields.findIndex(e => e.type === "turn_complete");
      expect(boundary).toBeGreaterThan(0);
      const snapshot = yields.findIndex(e => e.type === "assistant_message");
      expect(snapshot).toBeGreaterThan(0);
      expect(yields.filter(e => e.type === "assistant_message").map(e => e.reply)).toEqual([0, 1]);
      for (const live of [yields.slice(0, snapshot), yields.slice(0, boundary + 1), yields.slice(0, boundary + 2), yields]) {
        const shown = await display(live, saved.runRecord.messages, mode, saved, yields.slice(live.length));
        expect(shown.text).toBe("检查中" + answer);
        expect(shown.terminal).toBe("检查中" + answer);
        if (live.some(event => event.type === "tool_end")) expect(shown.display.split("[工具完成] read\n").at(-1)).toBe(answer);
      }
    }
  });
});
