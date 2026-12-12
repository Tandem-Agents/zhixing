import { createTempDir } from "@zhixing-ai/test-utils";
import { describe, expect, it } from "vitest";
import {
  createAgentEngine, FileTransactionalJournal, MemoryJournal,
  type EngineToolSpec, type JournalPort, type ModelPort,
} from "../durable.js";

const target = { provider: "fixture", endpoint: "local", authDomain: "test", model: "m", protocol: "openai-responses" };
const limits = { maxConcurrentTools: 0 };
const make = async (file: boolean): Promise<JournalPort> => file
  ? new FileTransactionalJournal({ rootDir: await createTempDir("invalid-cap") })
  : new MemoryJournal();

describe.each([false, true])("capacity admission before persistent effects (file=%s)", file => {
  it("rejects invalid creation, child creation and takeover without publishing or fencing", async () => {
    const journal = await make(file);
    let enter!: () => void, release!: () => void, calls = 0;
    const entered = new Promise<void>(r => { enter = r; });
    const hold = new Promise<void>(r => { release = r; });
    const modelPort: ModelPort = {
      canContinue: () => false,
      async *stream() {
        calls++;
        enter();
        await hold;
        yield { type: "text_delta", text: "live" };
        yield { type: "turn_end", stopReason: "end_turn" };
      },
    };
    const owner = createAgentEngine({ journal, modelPort });
    const peer = createAgentEngine({ journal, modelPort });
    const spec = { target, input: "hello" };
    for (const maxConcurrentTools of [0, -1, 0.5, NaN, Infinity]) {
      await expect(owner.open("bad", { ...spec, limits: { maxConcurrentTools } }, "i")).rejects.toThrow(/maxConcurrentTools/);
      expect(await journal.snapshot("bad")).toBeUndefined();
    }
    const run = await owner.open("p", spec, "i");
    await entered;
    try {
      const before = await journal.snapshot("p");
      await expect(peer.resume("p", { limits })).rejects.toThrow(/maxConcurrentTools/);
      await expect(peer.resume("p", { writerEpoch: NaN })).rejects.toThrow(/writer epoch/);
      const tool: EngineToolSpec = { name: "leaf", schema: { type: "object" }, execute: async () => "read" };
      await expect(peer.resume("p", { tools: [tool, tool] })).rejects.toThrow(/Duplicate/);
      await expect(owner.spawnSubRun!("p", { ...spec, runId: "c", limits }, "child")).rejects.toThrow(/maxConcurrentTools/);
      expect(await journal.snapshot("c")).toBeUndefined();
      expect((await journal.snapshot("p"))?.writerEpoch).toBe(before!.writerEpoch);
      expect((await journal.snapshot("p"))?.facts.some(f => f.type === "subrun_spawned")).toBe(false);
    } finally { release(); }
    expect((await run.waitForTerminal()).finalOutputText).toBe("live");
    expect(calls).toBe(1);
  }, 15_000);

  it("pairs an invalid delegated limit once without leaving an unclaimable child", async () => {
    const journal = await make(file);
    let turns = 0;
    const modelPort: ModelPort = {
      canContinue: () => false,
      async *stream() {
        if (++turns === 1) {
          const call = { sourceIndex: 0, providerCallId: "d" };
          yield { type: "tool_call_start", name: "delegate", ...call };
          yield { type: "tool_call_delta", argsFragment: "{}", ...call };
          yield { type: "tool_call_end", ...call };
          yield { type: "turn_end", stopReason: "tool_use" };
        } else {
          yield { type: "text_delta", text: "end" };
          yield { type: "turn_end", stopReason: "end_turn" };
        }
      },
    };
    const owner = createAgentEngine({ journal, modelPort });
    const run = await owner.open("p", { input: "go", target, tools: [{
      name: "delegate", executionMode: "foreground", schema: { type: "object" },
      execute: async () => ({ kind: "delegate", input: "never", limits }),
    }] }, "i");
    const end = await run.waitForTerminal();
    expect(end.settlements.map(x => x.status)).toEqual(["error"]);
    expect(end.status).toBe("completed");
    expect((await journal.snapshot("p"))?.facts.some(f => f.type === "subrun_spawned")).toBe(false);
    expect((await owner.scanRunnable()).runIds).toEqual([]);
    expect(turns).toBe(2);
  }, 15_000);
});
