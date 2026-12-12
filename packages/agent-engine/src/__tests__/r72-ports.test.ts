import { describe, expect, it, vi } from "vitest";
import {
  createAgentEngine, MemoryJournal, ResourceLockCoordinator,
  type EngineToolSpec, type JournalPort, type ModelPort,
} from "../index.js";

const target = { provider: "fixture", endpoint: "local", protocol: "openai-responses", model: "m", authDomain: "test" };
const spec = { target, input: "go" };
const work = { version: "1", name: "work", schema: { type: "object" }, conflictDomain: "report" } as const;

function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

function forward(memory: MemoryJournal): JournalPort {
  return {
    isDurable: false,
    openRun: async input => structuredClone(await memory.openRun(structuredClone(input))),
    snapshot: async key => structuredClone(await memory.snapshot(structuredClone(key))),
    read: memory.read.bind(memory),
    append: memory.append.bind(memory),
    admitStart: memory.admitStart.bind(memory),
    commitMultiRun: memory.commitMultiRun.bind(memory),
  };
}

function model(choose?: (runId: string, first: boolean) => Promise<boolean>): ModelPort {
  const seen = new Set<string>();
  return {
    canContinue: () => false,
    async *stream({ runId }) {
      const first = !seen.has(runId);
      seen.add(runId);
      if (choose ? await choose(runId, first) : first) {
        const call = { sourceIndex: 0, providerCallId: "call" };
        yield { type: "tool_call_start", ...call, name: "work" };
        yield { type: "tool_call_delta", ...call, argsFragment: "{}" };
        yield { type: "tool_call_end", ...call };
        yield { type: "turn_end", stopReason: "tool_use" };
      } else {
        yield { type: "text_delta", text: "ok" };
        yield { type: "turn_end", stopReason: "end_turn" };
      }
    },
  };
}

describe("journal authority through unnamed ports", () => {
  it("serializes one target while another key and another journal stay available", async () => {
    const memory = new MemoryJournal(), entered = gate(), release = gate(), waiting = gate();
    const events: string[] = [];
    const start = (id: string, key: string, backing = memory) => {
      const engine = createAgentEngine({ journal: forward(backing), modelPort: model() });
      return engine.open(id, {
        ...spec, governance: { policyGate: { authorize() {
          if (id === "second") waiting.release();
          return { decision: "allow", policyRev: "1" };
        } } },
        tools: [{ ...work, effectClass: "external", resolveResources: () => [key], async execute() {
          events.push(id);
          if (id === "first") {
            entered.release();
            await release.promise;
            events.push("released");
          }
          return "ok";
        } }],
      }, id);
    };
    const first = await start("first", "report:A");
    try {
      await entered.promise;
      const second = await start("second", "report:A");
      await waiting.promise;
      for (const other of [await start("other", "report:B"), await start("independent", "report:A", new MemoryJournal())]) {
        expect((await other.waitForTerminal()).status).toBe("completed");
      }
      expect(events).toEqual(["first", "other", "independent"]);
      release.release();
      expect((await second.waitForTerminal()).status).toBe("completed");
      expect(events.slice(-2)).toEqual(["released", "second"]);
    } finally { release.release(); }
    expect((await first.waitForTerminal()).status).toBe("completed");
  });

  it.each(["resume", "submit"])("rejoins the live parent slot after a lost claim reply with %s first", async entry => {
    const memory = new MemoryJournal(), locks = new ResourceLockCoordinator();
    const held = gate(), release = gate(), old = gate(), retire = gate(), finish = gate();
    const events: string[] = [];
    const tools: EngineToolSpec[] = [{
      ...work, effectClass: "pure_read", resolveResources: () => ["report:A"],
      async execute(_, { runId }) {
        events.push(runId);
        if (runId === "parent") {
          held.release();
          await release.promise;
          events.push("released");
        }
        return "ok";
      },
    }];
    const owner = createAgentEngine({
      journal: forward(memory), lockCoordinator: locks,
      modelPort: model(async (runId, first) => {
        if (runId === "child") { old.release(); await retire.promise; return false; }
        if (!first) await finish.promise;
        return first;
      }),
    });
    const peer = createAgentEngine({
      modelPort: model(),
      journal: { ...forward(memory), async claimRun(...args) {
        await memory.claimRun(...args);
        throw new Error("lost claim acknowledgement");
      } },
    });
    const acquire = vi.spyOn(locks, "acquire");
    const parent = await owner.open("parent", { ...spec, tools, limits: { maxConcurrentTools: 1 } }, "i");
    try {
      await held.promise;
      const former = await owner.spawnSubRun!("parent", { runId: "child", input: "go", allowedTools: ["work"] }, "c");
      void former.waitForTerminal().catch(() => undefined);
      await old.promise;
      if (entry === "submit") {
        const receipt = await peer.submit("child", "extra", { type: "append_input", parts: [{ type: "text", text: "extra" }] });
        expect(receipt.status).toBe("accepted_in_run");
      }
      const child = await peer.resume("child", { tools });
      await vi.waitFor(() => expect(acquire.mock.calls.filter(c => c[3]?.execution)).toHaveLength(2));
      expect(events).toEqual(["parent"]);
      expect((await memory.snapshot("child"))?.writerEpoch).toBe(2);
      release.release();
      expect((await child.waitForTerminal()).status).toBe("completed");
      expect(events).toEqual(["parent", "released", "child"]);
    } finally {
      release.release();
      retire.release();
      finish.release();
      acquire.mockRestore();
    }
    expect((await parent.waitForTerminal()).status).toBe("completed");
  });

  it("rejects competing locks before control, takeover or consuming an anonymous slot", async () => {
    const memory = new MemoryJournal({ maxClosedRuns: 1, maxCompactedClosedRuns: 0 });
    const locks = new ResourceLockCoordinator(), hold = gate(), entered = gate();
    const owner = createAgentEngine({ journal: forward(memory), lockCoordinator: locks,
      modelPort: model(async () => { entered.release(); await hold.promise; return false; }) });
    const conflict = createAgentEngine({ journal: forward(memory), lockCoordinator: new ResourceLockCoordinator(),
      modelPort: model(async () => { throw new Error("unexpected dispatch"); }) });
    const active = await owner.open("live", spec, "i");
    try {
      await entered.promise;
      const before = await memory.snapshot("live");
      await expect(conflict.submit("live", "cancel", { type: "cancel" })).rejects.toThrow(/resource lock coordinator/);
      await expect(conflict.resume("live")).rejects.toThrow(/resource lock coordinator/);
      expect(await memory.snapshot("live")).toEqual(before);
      await expect(conflict.run(spec)).rejects.toThrow(/resource lock coordinator/);
      expect(memory.retainedRunCount).toBe(1);
      const valid = createAgentEngine({ journal: forward(memory), modelPort: model(async () => false) });
      expect((await valid.run(spec)).status).toBe("completed");
      expect(memory.retainedRunCount).toBe(1);
    } finally { hold.release(); }
    expect((await active.waitForTerminal()).status).toBe("completed");
  });

  it("confirms the original opening after a lost reply and attaches without another start", async () => {
    const memory = new MemoryJournal();
    const send = vi.fn(async () => false);
    const engine = createAgentEngine({ modelPort: model(send), journal: {
      ...forward(memory), async openRun(input) {
        const result = await memory.openRun(input);
        if (typeof input.runId === "string" && result.created) throw new Error("lost opening acknowledgement");
        return result;
      },
    } });
    const first = await engine.open("id", spec, "i");
    expect((await first.waitForTerminal()).status).toBe("completed");
    const peer = createAgentEngine({ journal: forward(memory), modelPort: model(send) });
    const attached = await peer.open("id", spec, "i");
    expect(attached.created).toBe(false);
    expect(await attached.waitForTerminal()).toEqual(await first.waitForTerminal());
    expect(send).toHaveBeenCalledOnce();
  });
});
