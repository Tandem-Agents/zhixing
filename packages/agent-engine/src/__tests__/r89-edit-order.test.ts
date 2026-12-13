import { createTempDir } from "@zhixing-ai/test-utils";
import { expect, it, vi } from "vitest";
import { createAgentEngine, FileTransactionalJournal, MemoryJournal, type EngineToolSpec, type ModelPort, type PolicyGate } from "../durable.js";

it.each(["memory", "file"])("keeps one unspent permit when an edit arrives inside admitStart (%s)", async backend => {
  const storage = backend === "memory" ? new MemoryJournal() :
    new FileTransactionalJournal({ rootDir: await createTempDir("admit-order") });
  let ready!: () => void, release!: () => void;
  const waiting = new Promise<void>(resolve => { ready = resolve; });
  const finish = new Promise<void>(resolve => { release = resolve; });
  let held = false;
  const journal = new Proxy(storage, { get(target, key) {
    // A port can opt out of cross-restart approval while sharing transactional storage.
    if (key === "isDurable") return false;
    if (key === "admitStart") return async (...args: Parameters<typeof storage.admitStart>) => {
      const request = args[0];
      if (!held && request.kind === "tool" && request.toolName === "second") {
        held = true;
        ready();
        await finish;
      }
      return storage.admitStart(request, args[1]);
    };
    const value = Reflect.get(target, key, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  const target = { provider: "mock", endpoint: "local", authDomain: "x", model: "m", protocol: "openai-responses" };
  const entered: string[] = [];
  const tools = ["first", "second"].map((name): EngineToolSpec => ({
    name, version: "1", schema: { type: "object", properties: { key: { type: "string" } } },
    effectClass: "external", conflictDomain: "doc", resolveResources: a => ["doc:" + a.key],
    async execute(a) { entered.push(name + a.key); return "ok"; },
  }));
  const allow = { decision: "allow", policyRev: "1" } as const;
  const policyGate: PolicyGate = { authorityId: "gate",
    authorize: c => c.toolName === "first" && c.args.key === "A" ? {
      decision: "require_approval", policyRev: "1", ticket: {
        requestId: "edit", argsDigest: c.argsDigest, toolName: c.toolName, toolVersion: c.toolVersion,
        effectClass: c.effectClass, targetResources: c.targetResources, deadlineMs: Date.now() + 10000,
        requiresCrossRestartDurability: false,
      },
    } : allow, reauthorizeOnAcquire: () => allow,
  };
  let turns = 0;
  const e = createAgentEngine({ journal, modelPort: { canContinue: () => false, async *stream() {
    if (turns++) { yield { type: "turn_end", stopReason: "end_turn" }; return; }
    for (const [i, tool] of tools.entries()) {
      const id = { providerCallId: tool.name, sourceIndex: i };
      yield { type: "tool_call_start", ...id, name: tool.name };
      yield { type: "tool_call_delta", ...id, argsFragment: JSON.stringify({ key: i ? "B" : "A" }) };
      yield { type: "tool_call_end", ...id };
    }
    yield { type: "turn_end", stopReason: "tool_use" };
  } } });
  const run = await e.open("r", { target, input: "go", tools, governance: { policyGate },
    limits: { deadlineMs: 10000 } }, "i");
  try {
    await Promise.race([waiting, run.waitForTerminal().then(t => { throw new Error("Not admitted: " + t.status); })]);
    await e.submit(run, "go", { type: "approval_decision", requestId: "edit", approved: true, editedArgs: { key: "B" } });
    await vi.waitFor(() => expect(entered).toContain("firstB"), { timeout: 5000 });
  } finally { release(); }
  const end = await run.waitForTerminal();
  expect(entered).toEqual(["firstB", "secondB"]);
  expect(end.settlements.map(s => s.status)).toEqual(["ok", "ok"]);
  const snapshot = await run.getSnapshot();
  expect(snapshot?.facts.filter(f => f.type === "tool_dispatched")).toHaveLength(2);
  expect(await storage.listUnverifiedWritersInDomain("doc")).toHaveLength(0);
}, 15000);

it("checks the edited target against the original source order across a second park and compaction", async () => {
  const rootDir = await createTempDir("approval-order");
  const journal = new FileTransactionalJournal({ rootDir });
  const writes: string[] = [];
  const tools = ["first", "second"].map((name): EngineToolSpec => ({
    name, version: "1", schema: { type: "object", properties: { key: { type: "string" } } },
    effectClass: "external", conflictDomain: "doc", resolveResources: args => ["doc:" + args.key],
    async execute(args) { writes.push(name + ":" + args.key); return "ok"; },
  }));
  const allow = { decision: "allow", policyRev: "1" } as const;
  const policyGate: PolicyGate = { authorityId: "gate",
    authorize: req => req.toolName === "second" && req.args.key === "B" ? allow : {
      decision: "require_approval", policyRev: "1", ticket: {
        requestId: req.toolName, argsDigest: req.argsDigest, toolName: req.toolName, effectClass: req.effectClass,
        toolVersion: req.toolVersion, targetResources: req.targetResources, deadlineMs: Date.now() + 60000,
      },
    }, reauthorizeOnAcquire: () => allow,
  };
  let requests = 0;
  const modelPort: ModelPort = { canContinue: () => false, async *stream() {
    if (requests++) { yield { type: "turn_end", stopReason: "end_turn" }; return; }
    for (const [i, tool] of tools.entries()) {
      const id = { providerCallId: tool.name, sourceIndex: i };
      yield { type: "tool_call_start", name: tool.name, ...id };
      yield { type: "tool_call_delta", argsFragment: JSON.stringify({ key: i ? "A" : "B" }), ...id };
      yield { type: "tool_call_end", ...id };
    }
    yield { type: "turn_end", stopReason: "tool_use" };
  } };
  const target = { provider: "mock", endpoint: "local", authDomain: "user", model: "m", protocol: "openai-responses" };
  const bindings = { tools, governance: { policyGate } };
  const create = () => createAgentEngine({ modelPort, journal: new FileTransactionalJournal({ rootDir }), autoResumeParked: false });
  const wait = async (epoch: number) => vi.waitFor(async () => {
    const s = await journal.snapshot("r");
    expect([s?.writerEpoch, s?.parked]).toEqual([epoch, true]);
  }, { interval: 50, timeout: 6000 });
  const first = create();
  await first.open("r", { target, input: "go", ...bindings }, "open");
  await wait(1);
  const approve = { type: "approval_decision" as const, requestId: "second", approved: true, editedArgs: { key: "B" } };
  await first.submit("r", "edit", approve);
  await first.resume("r", bindings);
  await wait(2);
  expect(writes).toEqual([]);
  expect((await first.submit("r", "edit", approve)).status).toBe("consumed");
  expect((await first.scanRunnable()).runIds).toEqual([]);
  await journal.compactRun("r");
  const second = create();
  await second.submit("r", "go", { type: "approval_decision", requestId: "first", approved: true });
  const terminal = await (await second.resume("r", bindings)).waitForTerminal();
  expect(writes).toEqual(["first:B", "second:B"]);
  expect(terminal.settlements.map(s => s.status)).toEqual(["ok", "ok"]);
  expect((await journal.snapshot("r"))?.facts.filter(f => f.type === "approval_requested")).toHaveLength(2);
}, 20000);
