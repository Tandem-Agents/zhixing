import { expect, it } from "vitest";
import { createAgentEngine, MemoryJournal, type JournalPort, type ModelPort } from "../index.js";

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { open, wait };
}

it("does not seal a parent from a repeated or late command while child cancellation is pending", async () => {
  const storage = new MemoryJournal();
  const parentStarted = gate(), writing = gate(), cancelling = gate(), deliver = gate(), stop = gate();
  const journal: JournalPort = {
    isDurable: false, openRun: storage.openRun.bind(storage), append: storage.append.bind(storage),
    read: storage.read.bind(storage), snapshot: storage.snapshot.bind(storage), admitStart: storage.admitStart.bind(storage),
    async commitMultiRun(ops) {
      if (ops.some(op => op.runId === "c" && op.entries.some(e =>
        e.kind === "fact" && e.event.type === "cancel_accepted"))) {
        cancelling.open();
        await deliver.wait;
      }
      await storage.commitMultiRun(ops);
    },
  };
  const modelPort: ModelPort = {
    canContinue: () => false,
    async *stream({ runId }) {
      if (runId === "p") {
        parentStarted.open();
        await stop.wait;
        return;
      }
      const key = { sourceIndex: 0, providerCallId: "k" };
      yield { type: "tool_call_start", ...key, name: "write" };
      yield { type: "tool_call_delta", ...key, argsFragment: "{}" };
      yield { type: "tool_call_end", ...key };
      yield { type: "turn_end", stopReason: "tool_use" };
    },
  };
  const engine = createAgentEngine({ modelPort, journal });
  const parent = await engine.open("p", {
    input: "parent", target: { provider: "mock", model: "m", endpoint: "local", authDomain: "test", protocol: "openai-responses" },
    tools: [{ name: "write", version: "1", schema: { type: "object" }, effectClass: "external", async execute() {
      writing.open();
      await stop.wait;
      return "late";
    } }],
  }, "pi");
  try {
    await parentStarted.wait;
    const child = await engine.spawnSubRun!("p", { runId: "c", input: "child", allowedTools: ["write"] }, "ci");
    await writing.wait;
    const receipt = await engine.submit(parent, "cancel", { type: "cancel" });
    await cancelling.wait;
    expect(await engine.submit(parent, "cancel", { type: "cancel" })).toEqual(receipt);
    expect((await engine.submit(parent, "new", { type: "cancel" })).status).toBe("run_closed");
    expect((await parent.getSnapshot())?.closed).toBe(false);
    deliver.open();
    const terminal = await parent.waitForTerminal();
    const result = await child.waitForTerminal();
    expect(terminal).toMatchObject({ status: "uncertain", cancelAccepted: true });
    expect(result.unconfirmedEffects).toHaveLength(1);
    expect(terminal.unconfirmedEffects).toEqual(result.unconfirmedEffects);
    expect((await parent.getSnapshot())?.terminal).toEqual(terminal);
  } finally {
    deliver.open();
    stop.open();
  }
});
