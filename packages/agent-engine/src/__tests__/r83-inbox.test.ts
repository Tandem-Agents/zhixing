import { createTempDir } from "@zhixing-ai/test-utils";
import { describe, expect, it, vi } from "vitest";
import {
  createAgentEngine, DefaultPolicyGate, FileTransactionalJournal, MemoryJournal,
  type EngineToolSpec, type JournalPort, type ModelPort, type PolicyGate,
} from "../durable.js";

const target = { provider: "test", model: "m", authDomain: "test", endpoint: "local", protocol: "openai-responses" };
const spec = { target, input: "go" };
const note = (text: string) => ({ type: "append_input", parts: [{ type: "text", text }] } as const);
const decision = (approved: boolean) => ({ type: "approval_decision", requestId: "permission", approved } as const);
const work = { name: "work", version: "1", schema: { type: "object" } } as const;

function signal() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}

function model(start: (index: number) => Promise<boolean>, seen: boolean[] = []): ModelPort {
  return {
    canContinue: () => false,
    async *stream(request) {
      const index = seen.push(JSON.stringify(request.messages).includes("FOLLOW_UP"));
      if (await start(index)) {
        const call = { sourceIndex: 0, providerCallId: "p" };
        yield { type: "tool_call_start", name: "work", ...call };
        yield { type: "tool_call_delta", argsFragment: "{}", ...call };
        yield { type: "tool_call_end", ...call };
        yield { type: "turn_end", stopReason: "tool_use" };
      } else {
        yield { type: "text_delta", text: "ok" };
        yield { type: "turn_end", stopReason: "end_turn" };
      }
    },
  };
}

describe("committed control order", () => {
  it.each([false, true])("a peer's first decision wins over the opposite local answer (%s)", async approved => {
    const journal = new MemoryJournal(), execute = vi.fn(async () => "done");
    const modelPort = model(async index => index === 1);
    const policyGate: PolicyGate = {
      authorityId: "local",
      authorize: c => ({ decision: "require_approval", policyRev: "1", ticket: {
        requestId: "permission", toolName: c.toolName, toolVersion: c.toolVersion,
        effectClass: c.effectClass, targetResources: c.targetResources, argsDigest: c.argsDigest,
        requiresCrossRestartDurability: false, deadlineMs: Date.now() + 5000,
      } }),
      reauthorizeOnAcquire: () => ({ decision: "allow", policyRev: "1" }),
    };
    const owner = createAgentEngine({ journal, modelPort });
    const peer = createAgentEngine({ journal, modelPort });
    const tools: EngineToolSpec[] = [{ ...work, effectClass: "external", conflictDomain: "doc", execute }];
    const handle = await owner.open("r", { ...spec, tools, governance: { policyGate } }, "i");
    for await (const { event } of owner.observe(handle)) if (event.type === "run_parked") break;
    const head = (await journal.snapshot("r"))!;
    await journal.append("r", head.version, head.writerEpoch, [{
      kind: "buffered_notification", slot: { kind: "approval", requestId: "permission" }, requestId: "permission",
      commandId: "wrong", payload: { approvalRequestId: "another", approved: !approved },
    }]);
    await peer.submit("r", "first", decision(approved));
    await owner.submit("r", "second", decision(!approved));
    const terminal = await handle.waitForTerminal();
    expect(terminal.settlements.map(s => s.status)).toEqual([approved ? "ok" : "denied"]);
    expect(execute).toHaveBeenCalledTimes(approved ? 1 : 0);
    expect((await peer.submit("r", "first", decision(approved))).status).toBe("consumed");
    expect((await owner.submit("r", "second", decision(!approved))).status).toBe("sealed_unconsumed");
    const consumed = (await journal.read("r")).flatMap(({ entry }) =>
      entry.kind === "notification_consumed" ? [entry] : []);
    expect(consumed).toMatchObject([{ commandId: "first", approval: { approved, callKey: terminal.settlements[0]!.callKey } }]);
  });

  it.each(["memory", "file", "conditional", "narrow"])("narrows capacity at claim and retains every prior receipt (%s)", async backend => {
    const base = backend === "file" ? new FileTransactionalJournal({ rootDir: await createTempDir("r83-capacity") }) : new MemoryJournal();
    const journal: JournalPort = backend === "memory" || backend === "file" ? base : {
      ...(backend === "narrow" && { claimRun: (id: string, epoch?: number, claimId?: string) => base.claimRun(id, epoch, claimId) }),
      isDurable: false, openRun: base.openRun.bind(base), snapshot: base.snapshot.bind(base),
      append: base.append.bind(base), read: base.read.bind(base), admitStart: base.admitStart.bind(base),
      commitMultiRun: base.commitMultiRun.bind(base),
    };
    const started = signal(), hold = signal(), claimed = signal();
    const owner = createAgentEngine({ journal, modelPort: model(async () => {
      started.release(); await hold.ready; return false;
    }) });
    const fresh = createAgentEngine({ journal, modelPort: model(async () => {
      claimed.release(); await hold.ready; return false;
    }) });
    const peer = createAgentEngine({ journal: base, modelPort: model(async () => false) });
    const original = await owner.open("r", { ...spec, limits: { maxInputQueueSize: 2 } }, "i");
    try {
      await started.ready;
      const pre = backend === "conditional" ? [] : ["a", "b"];
      for (const id of pre) await owner.submit("r", id, note(id));
      const handle = await fresh.resume("r", { limits: { maxInputQueueSize: 1 } });
      await claimed.ready;
      expect((await base.snapshot("r"))?.persistedSpec?.limits?.maxInputQueueSize).toBe(1);
      if (!pre.length) {
        const [x, y] = await Promise.all([fresh.submit("r", "a", note("a")), peer.submit("r", "a", note("a"))]);
        expect(x).toEqual(y);
        pre.push("a");
      }
      for (const engine of [fresh, peer]) {
        expect((await engine.submit("r", "a", note("a"))).status).toBe("accepted_in_run");
        await expect(engine.submit("r", "new", note("new"))).rejects.toThrow(/capacity/);
      }
      await fresh.submit("r", "cancel", { type: "cancel" });
      const terminal = await handle.waitForTerminal();
      expect(terminal.status).toBe("cancelled");
      expect(terminal.unconsumedInputs.map(u => u.commandId)).toEqual(pre);
      for (const id of pre) expect((await peer.submit("r", id, note(id))).status).toBe("sealed_unconsumed");
    } finally {
      hold.release();
      await original.waitForTerminal().catch(() => undefined);
    }
  }, 15000);

  it.each(["local", "peer"])("keeps follow-ups out of a tool continuation (%s)", async via => {
    const journal = new MemoryJournal(), entered = signal(), resume = signal(), seen: boolean[] = [];
    const modelPort = model(async index => index === 1, seen);
    const engine = createAgentEngine({ journal, modelPort });
    const sender = via === "local" ? engine : createAgentEngine({ journal, modelPort });
    const handle = await engine.open("r", { ...spec, tools: [{
      ...work, effectClass: "pure_read", async execute() { entered.release(); await resume.ready; return "ok"; },
    }] }, "i");
    await entered.ready;
    try { await sender.submit("r", "note", note("FOLLOW_UP")); } finally { resume.release(); }
    expect((await handle.waitForTerminal()).status).toBe("completed");
    expect(seen).toEqual([false, false, true]);
    expect(await sender.submit("r", "note", note("FOLLOW_UP"))).toMatchObject({ status: "consumed", seenAtStep: 3 });
  });

  it.each(["private", "shared", "peer"])("return releases concurrent next calls before termination (%s)", async mode => {
    const journal = mode === "private" ? undefined : new MemoryJournal(), entered = signal(), finish = signal();
    const modelPort = model(async () => { entered.release(); await finish.ready; return false; });
    const engine = createAgentEngine({ journal, modelPort });
    const reader = mode === "peer" ? createAgentEngine({ journal, modelPort }) : engine;
    const handle = await engine.open("r", { ...spec, limits: { deadlineMs: 5000 } }, "i");
    await entered.ready;
    try {
      const events = reader.observe(handle, 1e6)[Symbol.asyncIterator]();
      const reads = [events.next(), events.next(), events.next()];
      await events.return!();
      expect((await Promise.all(reads)).map(r => r.done)).toEqual([true, true, true]);
    } finally { finish.release(); }
    expect((await handle.waitForTerminal()).status).toBe("completed");
  });
  // Intercept only the poll that follows this hint. Foreground reads still use the real journal.
  function pausePoll(journal: MemoryJournal, fail: boolean) {
    const reading = signal(), release = signal();
    const snapshot = journal.snapshot.bind(journal);
    vi.spyOn(journal, "peekRunVersionHint").mockImplementationOnce(async () => {
      vi.spyOn(journal, "snapshot").mockImplementationOnce(async (...args) => {
        const stale = await snapshot(...args);
        reading.release();
        await release.ready;
        if (fail) throw Object.assign(new Error("background snapshot"), { code: "EIO" });
        return stale;
      });
      return undefined;
    });
    return { reading: reading.ready, release: release.release };
  }

  const turn = () => new Promise<void>(resolve => setImmediate(resolve));

  it.each(["wait", "break", "drain", "cancel"].flatMap(mode =>
    ["success", "failure"].map(read => ({ mode, read }))))(
    "finishes the outstanding journal read before handing back a terminal ($mode, $read)", async ({ mode, read }) => {
      const journal = new MemoryJournal(), entered = signal(), finish = signal();
      const engine = createAgentEngine({ journal, modelPort: model(async () => {
        entered.release(); await finish.ready; return false;
      }) });
      const handle = await engine.open("r", spec, "i");
      await entered.ready;
      const observe = async () => {
        for await (const { event } of engine.observe(handle)) {
          if (event.type === "run_terminal" && mode === "break") return event.terminal;
        }
        return (await handle.getSnapshot())?.terminal;
      };
      const result = mode === "wait" || mode === "cancel" ? handle.waitForTerminal() : observe();
      let returned = false;
      const delivery = result.finally(() => { returned = true; });
      const poll = pausePoll(journal, read === "failure");
      try {
        await poll.reading;
        if (mode === "cancel") await engine.submit(handle, "stop", { type: "cancel" });
        finish.release();
        await vi.waitFor(async () => expect((await handle.getSnapshot())?.terminal?.status)
          .toBe(mode === "cancel" ? "cancelled" : "completed"));
        await turn();
        expect(returned).toBe(false);
      } finally { finish.release(); poll.release(); }
      const terminal = (await handle.getSnapshot())!.terminal;
      expect(await delivery).toEqual(terminal);
      expect(await handle.waitForTerminal()).toEqual(terminal);
    },
  );

  it.each(["success", "before", "after"])("delivers an anonymous write once across a poll error (%s)", async timing => {
    const journal = new MemoryJournal(), entered = signal(), finish = signal();
    const execute = vi.fn(async () => "saved");
    const seen: boolean[] = [];
    const engine = createAgentEngine({ journal, modelPort: model(async index => {
      if (index === 1) return true;
      entered.release(); await finish.ready; return false;
    }, seen) });
    const result = engine.run({
      ...spec, tools: [{ ...work, effectClass: "stateful_local", conflictDomain: "doc", execute }],
      governance: { policyGate: new DefaultPolicyGate({ allowedTools: ["work"] }) },
    });
    await entered.ready;
    const poll = pausePoll(journal, timing !== "success");
    try {
      await poll.reading;
      if (timing === "before") { poll.release(); await turn(); }
      finish.release();
      await turn();
    } finally { finish.release(); poll.release(); }
    const terminal = await result;
    expect(terminal).toMatchObject({ status: "completed", finalOutputText: "ok", settlements: [{ status: "ok" }] });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(seen).toHaveLength(2);
    expect(await journal.snapshot(terminal.runId)).toBeUndefined();
  });

  it("joins the existing poll when reopening, resuming or observing a sealed run", async () => {
    const journal = new MemoryJournal(), entered = signal(), finish = signal(), seen: boolean[] = [];
    const engine = createAgentEngine({ journal, modelPort: model(async () => {
      entered.release(); await finish.ready; return false;
    }, seen) });
    const handle = await engine.open("r", spec, "i");
    await entered.ready;
    const poll = pausePoll(journal, true);
    const replay = async (stop: boolean) => {
      let terminal;
      for await (const { event } of engine.observe(handle)) if (event.type === "run_terminal") {
        terminal = event.terminal;
        if (stop) break;
      }
      return terminal;
    };
    try {
      await poll.reading;
      finish.release();
      await vi.waitFor(async () => expect((await handle.getSnapshot())?.terminal?.status).toBe("completed"));
      const sealed = (await handle.getSnapshot())!.terminal;
      const reopened = await engine.open("r", spec, "i"), resumed = await engine.resume("r");
      let returned = 0;
      const pending = [reopened.waitForTerminal(), resumed.waitForTerminal(), replay(true), replay(false)]
        .map(result => result.finally(() => { returned++; }));
      await turn();
      const early = returned;
      poll.release();
      expect(await Promise.all(pending)).toEqual(pending.map(() => sealed));
      expect(early).toBe(0);
      expect(seen).toHaveLength(1);
    } finally { finish.release(); poll.release(); }
  });

  it("stops polling after delivery while slow readers retain their own cursors", async () => {
    const journal = new MemoryJournal(), entered = signal(), finish = signal();
    const engine = createAgentEngine({ journal, modelPort: model(async () => {
      entered.release(); await finish.ready; return false;
    }) });
    const handle = await engine.open("r", spec, "i");
    await entered.ready;
    const slow = engine.observe(handle)[Symbol.asyncIterator]();
    const late = engine.observe(handle)[Symbol.asyncIterator]();
    await slow.next();
    const poll = pausePoll(journal, true);
    try {
      await poll.reading;
      finish.release();
      await vi.waitFor(async () => expect((await handle.getSnapshot())?.terminal?.status).toBe("completed"));
      const result = handle.waitForTerminal();
      poll.release();
      const terminal = await result;
      await late.next();
      const hints = vi.spyOn(journal, "peekRunVersionHint").mockClear();
      await new Promise(resolve => setTimeout(resolve, 125));
      expect(hints).not.toHaveBeenCalled();
      for (const reader of [slow, late]) {
        const seen = [];
        for await (const { event } of { [Symbol.asyncIterator]: () => reader })
          if (event.type === "run_terminal") seen.push(event.terminal);
        expect(seen).toEqual([terminal]);
      }
    } finally {
      poll.release(); finish.release();
      await Promise.all([slow.return!(), late.return!()]);
    }
  });

  it("preserves a required final snapshot error while draining a failed poll", async () => {
    const journal = new MemoryJournal(), entered = signal(), finish = signal();
    const engine = createAgentEngine({ journal, modelPort: model(async () => {
      entered.release(); await finish.ready; return false;
    }) });
    const handle = await engine.open("r", spec, "i");
    await entered.ready;
    const events = engine.observe(handle)[Symbol.asyncIterator]();
    await events.next();
    const poll = pausePoll(journal, true);
    try {
      await poll.reading;
      finish.release();
      for (;;) {
        const item = await events.next();
        if (item.done) throw new Error("missing terminal");
        if (item.value.event.type === "run_terminal") break;
      }
      const failure = new Error("required final snapshot");
      vi.spyOn(journal, "snapshot").mockRejectedValueOnce(failure);
      const check = expect(events.next()).rejects.toBe(failure);
      await turn();
      poll.release();
      await check;
      expect((await handle.waitForTerminal()).status).toBe("completed");
    } finally { finish.release(); poll.release(); }
  });

  it("ignores a delayed optional hint once the last reader and driver have left", async () => {
    const journal = new MemoryJournal(), entered = signal(), finish = signal(), checking = signal(), release = signal();
    const engine = createAgentEngine({ journal, modelPort: model(async () => {
      entered.release(); await finish.ready; return false;
    }) });
    const handle = await engine.open("r", spec, "i");
    await entered.ready;
    const terminal = handle.waitForTerminal();
    vi.spyOn(journal, "peekRunVersionHint").mockImplementationOnce(async () => {
      checking.release(); await release.ready; return undefined;
    });
    try {
      await checking.ready;
      finish.release();
      expect((await terminal).status).toBe("completed");
      const reads = vi.spyOn(journal, "snapshot");
      release.release();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(reads).not.toHaveBeenCalled();
    } finally { finish.release(); release.release(); }
  });

  it.each(["local", "peer"])("return joins its own in-flight snapshot without waiting for the live driver (%s)", async mode => {
    const journal = new MemoryJournal(), entered = signal(), finish = signal(), reading = signal(), release = signal();
    const modelPort = model(async () => { entered.release(); await finish.ready; return false; });
    const engine = createAgentEngine({ journal, modelPort });
    const reader = mode === "peer" ? createAgentEngine({ journal, modelPort }) : engine;
    const handle = await engine.open("r", spec, "i");
    await entered.ready;
    const events = reader.observe(handle)[Symbol.asyncIterator]();
    const snapshot = journal.snapshot.bind(journal);
    vi.spyOn(journal, "snapshot").mockImplementationOnce(async (...args) => {
      reading.release(); await release.ready; return snapshot(...args);
    });
    const reads = [events.next(), events.next()];
    try {
      await reading.ready;
      let returned = false;
      const closed = events.return!().then(() => { returned = true; });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(returned).toBe(false);
      release.release();
      await closed;
      expect((await Promise.all(reads)).map(r => r.done)).toEqual([true, true]);
      expect((await snapshot("r"))?.terminal).toBeUndefined();
    } finally { release.release(); finish.release(); }
    expect((await handle.waitForTerminal()).status).toBe("completed");
  });
});
