import { createTempDir } from "@zhixing-ai/test-utils";
import { describe, expect, it, vi } from "vitest";
import {
  createAgentEngine, FileTransactionalJournal, MemoryJournal,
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
});
