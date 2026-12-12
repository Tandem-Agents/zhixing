import { describe, expect, it } from "vitest";
import {
  createAgentEngine, MemoryJournal, type EngineToolSpec, type ModelPort, type ModelStreamFrame,
} from "../index.js";

const target = { provider: "fixture", endpoint: "local", authDomain: "test", protocol: "openai-responses", model: "m" };
const base = { schema: { type: "object" }, version: "1", effectClass: "pure_read" } as const;

function model(runs: Set<string>): ModelPort {
  return {
    canContinue: () => false,
    async *stream(req): AsyncIterable<ModelStreamFrame> {
      const name = req.tools[0]?.name;
      const first = !runs.has(req.runId);
      runs.add(req.runId);
      if (first && name) {
        const call = { sourceIndex: 0, providerCallId: "k" };
        yield { type: "tool_call_start", ...call, name };
        yield { type: "tool_call_delta", ...call, argsFragment: "{}" };
        yield { type: "tool_call_end", ...call };
        yield { type: "turn_end", stopReason: "tool_use" };
      } else {
        yield { type: "text_delta", text: "done" };
        yield { type: "turn_end", stopReason: "end_turn" };
      }
    },
  };
}

function delegate(name: string, allowedTools: string[]): EngineToolSpec {
  return { ...base, name, executionMode: "foreground",
    execute: async () => ({ kind: "delegate", input: "child", allowedTools }) };
}

const spec = { target, input: "start", tools: [delegate("first", ["second"]), delegate("second", [])] };

describe("anonymous foreground run identities", () => {
  it.each(["private", "shared", "wrapped"])("returns the entire tree before the next run (%s)", async mode => {
    const memory = new MemoryJournal({ maxClosedRuns: 1, maxCompactedClosedRuns: 0 });
    const journal = mode === "private" ? undefined : mode === "shared" ? memory :
      new Proxy(memory, { get(t, key) { const v = Reflect.get(t, key); return typeof v === "function" ? v.bind(t) : v; } });
    const runs = new Set<string>();
    const engine = createAgentEngine({ journal, modelPort: model(runs), maxRetainedClosedRuns: 1 });
    const named = await (await engine.open("named", { target, input: "keep" }, "key")).waitForTerminal();
    for (let i = 1; i <= 8; i++) {
      const result = await engine.run(spec);
      expect(result.settlements.map(s => s.status)).toEqual(["ok"]);
      expect(runs.size).toBe(1 + i * 3);
      if (journal) expect(memory.retainedRunCount).toBe(1);
    }
    expect(await (await engine.resume("named")).waitForTerminal()).toEqual(named);
  });

  it("retains delegated identities under a named root through compaction and replay", async () => {
    const journal = new MemoryJournal({ maxClosedRuns: 1 });
    const runs = new Set<string>();
    const engine = createAgentEngine({ journal, modelPort: model(runs) });
    const first = await (await engine.open("named", spec, "key")).waitForTerminal();
    const replay = await (await engine.open("named", spec, "key")).waitForTerminal();
    expect(replay).toEqual(first);
    expect(runs.size).toBe(3);
    for (const id of runs) expect((await journal.snapshot(id))?.closed).toBe(true);
  });

  it("keeps a caller-chosen child ID even under an anonymous parent", async () => {
    const journal = new MemoryJournal();
    const engine = createAgentEngine({ journal, modelPort: model(new Set()) });
    const tools: EngineToolSpec[] = [{ ...base, name: "spawn", async execute(_, ctx) {
      const child = await engine.spawnSubRun!(ctx.runId, { runId: "subrun-user", input: "child", allowedTools: [] }, "key");
      return (await child.waitForTerminal()).finalOutputText;
    } }];
    const result = await engine.run({ target, input: "start", tools });
    expect(result.settlements[0]?.status).toBe("ok");
    expect((await engine.resume("subrun-user")).inputId).toBe("key");
    expect(journal.retainedRunCount).toBe(1);
  });

  it.each([false, true])("keeps unresolved effects and protects live writers (stopped=%s)", async writerStopped => {
    const journal = new MemoryJournal();
    const engine = createAgentEngine({ journal, modelPort: model(new Set()) });
    let child = "";
    const tools: EngineToolSpec[] = [
      { ...delegate("first", ["write"]), effectClass: "external" },
      { ...base, name: "write", effectClass: "external", async execute(_, ctx) {
        child = ctx.runId;
        throw Object.assign(new Error("outcome unknown"), { writerStopped });
      } },
    ];
    const terminal = await engine.run({ target, input: "start", tools });
    expect(terminal.status).toBe("uncertain");
    const effect = (await journal.snapshot(child))!.terminal!.unconfirmedEffects[0]!;
    expect(effect.toolName).toBe("write");
    expect(await journal.listUnverifiedWritersInDomain("*")).toHaveLength(writerStopped ? 0 : 1);
    if (!writerStopped) {
      await engine.submit(child, "stop", { type: "writer_termination_proof", callKey: effect.callKey, evidence: "verified stop" });
      expect(await journal.listUnverifiedWritersInDomain("*")).toHaveLength(0);
    }
  });
});
