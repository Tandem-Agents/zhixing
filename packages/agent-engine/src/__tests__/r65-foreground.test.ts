import { createTempDir } from "@zhixing-ai/test-utils";
import { describe, expect, it, vi } from "vitest";
import {
  createAgentEngine, DefaultPolicyGate, FileTransactionalJournal, MemoryJournal,
  type EngineToolSpec, type JournalPort, type ModelPort, type ModelStreamFrame,
} from "../durable.js";
import { createCodeModeOrchestrationStrategy } from "../strategies.js";

const target = { provider: "fixture", endpoint: "local", authDomain: "test", protocol: "openai-responses", model: "m" };
const base = { version: "1", schema: { type: "object" }, effectClass: "pure_read" } as const;
const wait = { timeout: 10_000, interval: 40 };

function script(root: string[], child: (names: string[]) => string, batch = false): ModelPort {
  const seen = new Set<string>();
  return {
    canContinue: () => false,
    async *stream(req): AsyncIterable<ModelStreamFrame> {
      if (seen.has(req.runId)) {
        yield { type: "text_delta", text: "done" };
        yield { type: "turn_end", stopReason: "end_turn" };
        return;
      }
      seen.add(req.runId);
      const names = req.runId === "p" ? batch ? ["run_tool_batch"] : root : [child(req.tools.map(t => t.name))];
      for (const [sourceIndex, name] of names.entries()) {
        const identity = { providerCallId: "call-" + sourceIndex, sourceIndex };
        const args = name === "run_tool_batch" ? { calls: root.map(item => ({ name: item, args: {} })) } : {};
        yield { type: "tool_call_start", ...identity, name };
        yield { type: "tool_call_delta", ...identity, argsFragment: JSON.stringify(args) };
        yield { type: "tool_call_end", ...identity };
      }
      yield { type: "turn_end", stopReason: "tool_use" };
    },
  };
}

function pair(events: string[], suffix = "", effectClass: "pure_read" | "external" = "pure_read"): EngineToolSpec[] {
  const name = "leaf" + suffix;
  const common = { ...base, conflictDomain: name };
  return [
    { ...common, name: "delegate" + suffix, effectClass, executionMode: "foreground", execute: async () => {
      events.push("parent" + suffix);
      return { kind: "delegate", input: "read", allowedTools: [name] };
    } },
    { ...common, name, execute: async () => { events.push(name); return "read"; } },
  ];
}

describe("foreground calls hand execution back to their root", () => {
  it.each(["parent", "peer", "failed"])("defers child entry until the parent's revocation resolves (%s)", async site => {
    const journal = new MemoryJournal(), events: string[] = [];
    const commit = journal.commitMultiRun.bind(journal), admit = journal.admitStart.bind(journal);
    const modelPort = script(["delegate"], () => "leaf");
    const engine = createAgentEngine({ journal, modelPort });
    const sender = site === "peer" ? createAgentEngine({ journal, modelPort }) : engine;
    let release!: () => void, offer!: () => void, child = "";
    const held = new Promise<void>(resolve => { release = resolve; });
    const queued = new Promise<void>(resolve => { offer = resolve; });
    journal.admitStart = async (request, begin) => {
      if (request.kind !== "tool" || request.toolName !== "leaf") return admit(request, begin);
      child = request.runId;
      events.push("queued");
      await queued;
      return admit(request, (...args) => { events.push("checked"); begin(...args); });
    };
    journal.commitMultiRun = async (...args) => {
      if (args[0].some(op => op.entries.some(e => e.kind === "fact" && e.event.type === "permission_revoked"))) {
        offer();
        await held;
        if (site === "failed") throw Error("rejected");
      }
      return commit(...args);
    };
    const run = await engine.open("p", { target, input: "run", tools: pair(events) }, "i");
    await vi.waitFor(() => expect(events).toContain("queued"), wait);
    const control = sender.submit("p", "revoke", { type: "revoke_permission", toolName: "leaf" })
      .then(r => r.status, error => error.message);
    try {
      await vi.waitFor(() => expect(events).toContain("checked"), wait);
      expect(events).not.toContain("leaf");
    } finally { release(); }
    expect(await control).toBe(site === "failed" ? "rejected" : "consumed");
    await run.waitForTerminal();
    expect(events.filter(e => e === "leaf")).toHaveLength(site === "failed" ? 1 : 0);
    expect((await journal.snapshot(child))?.terminal?.settlements).toMatchObject([
      site === "failed" ? { status: "ok" } : { status: "denied", notStartedReason: "permission_revoked" },
    ]);
  });

  it("uses only the trusted task profile and keeps the task in user input under a single slot", async () => {
    const prompts: (string | undefined)[] = [];
    const requests: string[][] = [];
    const delegated = JSON.stringify({ kind: "sub_agent_task", description: "minutes", prompt: "summarize" });
    const tool: EngineToolSpec = {
      ...base, name: "task", executionMode: "foreground", foregroundSystemPrompt: "child profile",
      execute: async () => ({ kind: "delegate", input: delegated, allowedTools: ["read"] }),
    };
    const modelPort: ModelPort = {
      canContinue: () => false, async *stream(request) {
        const child = request.runId !== "parent";
        prompts.push(request.systemPrompt);
        requests.push(request.tools.map(t => t.name));
        if (prompts.length === 1) {
          const id = { sourceIndex: 0, providerCallId: "one" };
          yield { type: "tool_call_start", ...id, name: "task" };
          yield { type: "tool_call_delta", ...id, argsFragment: "{}" };
          yield { type: "tool_call_end", ...id };
          yield { type: "turn_end", stopReason: "tool_use" };
        } else {
          if (child) expect(request.messages).toEqual([{ role: "user", blocks: [{ type: "text", text: delegated }] }]);
          yield { type: "text_delta", text: child ? "child result" : "done" };
          yield { type: "turn_end", stopReason: "end_turn" };
        }
      },
    };
    const engine = createAgentEngine({ modelPort });
    const handle = await engine.open("parent", {
      input: "parent instructions", systemPrompt: "parent profile", target, limits: { maxConcurrentTools: 1 },
      tools: [tool, { ...base, name: "read", execute: async () => "unused" }],
    }, "start");
    let parentKey: string | undefined;
    for await (const { event } of engine.observe(handle, 0)) {
      if (event.type === "tool_dispatched" && event.foreground) {
        expect(event.providerCallId).toBe("one");
        parentKey = event.callKey;
      }
      if (event.type === "subrun_spawned") {
        expect(parentKey).toBeDefined();
        expect(event.parentCallKey).toBe(parentKey);
        break;
      }
      expect(event.type).not.toBe("tool_settled");
    }
    const result = await handle.waitForTerminal();
    expect(result.settlements[0]).toMatchObject({ callKey: parentKey, providerCallId: "one" });
    expect(prompts).toEqual(["parent profile", "child profile", "parent profile"]);
    expect(requests[1]).toEqual(["read"]);
    expect(result.status).toBe("completed");
    expect(result.settlements[0]?.status).toBe("ok");
  });
  it.each([
    ["private",1,1], ["private",4,undefined], ["private",1,2], ["private",4,5],
    ["memory",1,1], ["wrapped",1,1], ["file",1,1],
  ] as const)("finishes without spare capacity or external cancellation (%s, %s, %s)", async (mode, count, limit) => {
    const events: string[] = [];
    const tools = Array.from({ length: count }, (_, i) => pair(events, String(i))).flat();
    const memory = new MemoryJournal();
    const journal = mode === "private" ? undefined : mode === "memory" ? memory
      : mode === "file" ? new FileTransactionalJournal({ rootDir: await createTempDir("delegate") })
      : new Proxy(memory, { get(t, k) { const v = Reflect.get(t, k); return typeof v === "function" ? v.bind(t) : v; } });
    const root = tools.filter(t => t.executionMode === "foreground").map(t => t.name);
    const engine = createAgentEngine({ journal, modelPort: script(root, names => names[0]!) });
    const run = await engine.open("p", { target, input: "start", tools, limits: { maxConcurrentTools: limit } }, "i");
    const terminal = await run.waitForTerminal();
    expect(terminal.status).toBe("completed");
    expect(terminal.settlements.map(s => [s.toolName, s.status])).toEqual(root.map(name => [name, "ok"]));
    expect(events.sort()).toEqual(tools.map(t => t.name.replace("delegate","parent")).sort());
  }, 20_000);

  it("hands one slot down two levels and pairs one result per parent", async () => {
    const events: string[] = [];
    const journal = new MemoryJournal();
    const tools: EngineToolSpec[] = [
      { ...base, name: "start", conflictDomain: "leaf", executionMode: "foreground", async execute() {
        events.push("start");
        return { kind: "delegate", input: "second", allowedTools: ["delegate", "leaf"] };
      } },
      ...pair(events),
    ];
    const engine = createAgentEngine({ journal, modelPort: script(["start"], names => names.includes("delegate") ? "delegate" : "leaf") });
    const result = await (await engine.open("p", { target, input: "run", tools, limits: { maxConcurrentTools: 1 } }, "i")).waitForTerminal();
    expect(result.settlements.map(s => s.status)).toEqual(["ok"]);
    expect(events).toEqual(["start", "parent", "leaf"]);
  });

  it("keeps source-order barriers but frees the actual lock for the delegated writer", async () => {
    const events: string[] = [];
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const tools: EngineToolSpec[] = [
      { ...base, name: "send", conflictDomain: "a", effectClass: "external", executionMode: "foreground",
        execute: async () => ({ kind: "delegate", input: "write", allowedTools: ["write"] }) },
      { ...base, name: "write", conflictDomain: "a", effectClass: "external", async execute() {
        events.push("writing");
        await hold;
        events.push("written");
        return "done";
      } },
      ...["a","b"].map(conflictDomain => ({ ...base, conflictDomain, name: "read" + conflictDomain, async execute() {
        events.push("read" + conflictDomain);
        return "ok";
      } })),
    ];
    const engine = createAgentEngine({ modelPort: script(["send","reada","readb"], () => "write") });
    const run = await engine.open("p", { target, input: "send", tools, limits: { maxConcurrentTools: 2 } }, "i");
    try {
      await vi.waitFor(() => expect(events).toEqual(expect.arrayContaining(["writing", "readb"])), wait);
      expect(events).not.toContain("reada");
    } finally { release(); }
    const result = await run.waitForTerminal();
    expect(result.settlements.map(s => s.status)).toEqual(["ok", "ok", "ok"]);
    expect(events.indexOf("written")).toBeLessThan(events.indexOf("reada"));
  }, 15_000);

  it.each(["scope", "readOnly", "nested", "selfGrant"])("refuses invalid %s authority before leaf execution", async mode => {
    const events: string[] = [];
    const [delegate, leaf] = pair(events);
    const journal = new MemoryJournal();
    const tools: EngineToolSpec[] = [
      { ...delegate!, ...(mode === "selfGrant" ? { execute: async () => ({
        kind: "delegate" as const, input: "go", allowForkPrefix: true, tools: [leaf!],
      }) } : {}) },
      { ...leaf!, conflictDomain: mode === "scope" ? "other" : "leaf",
        effectClass: mode === "readOnly" ? "external" : "pure_read" },
      { ...base, name: "nested", conflictDomain: "outer", async execute(_, ctx) {
        const result = await ctx.invokeNestedTool!("delegate", {});
        events.push("nested:" + result.status);
        return result.status;
      } },
    ];
    const engine = createAgentEngine({ journal, modelPort: script([mode === "nested" ? "nested" : "delegate"], () => "leaf") });
    const run = await engine.open("p", { target, input: "go", tools, limits: { maxConcurrentTools: 1 } }, "i");
    const result = await run.waitForTerminal();
    const spawned = (await journal.snapshot("p"))!.facts.filter(f => f.type === "subrun_spawned");
    expect(events).not.toContain("leaf");
    if (mode === "nested" || mode === "selfGrant") {
      expect(spawned).toHaveLength(0);
      if (mode === "nested") expect(events).toEqual([expect.stringMatching(/^nested:(denied|error)$/)]);
      else expect(result.settlements[0]?.status).not.toBe("ok");
    } else {
      expect(spawned).toHaveLength(1);
      const terminal = (await journal.snapshot(spawned[0]!.childRunId))!.terminal!;
      expect(terminal.settlements[0]?.status).not.toBe("ok");
    }
  }, 12_000);

  it.each(["auto", "cold", "batch"])("wakes only for a committed child result (%s)", async mode => {
    const rootDir = await createTempDir("delegate-park");
    const journal = new FileTransactionalJournal({ rootDir });
    const events: string[] = [];
    const tools = pair(events, "", "external");
    const gate = new DefaultPolicyGate({
      allowedTools: ["leaf", "delegate", "run_tool_batch"], approvalRequiredTools: ["leaf"],
    });
    const modelPort = script(["delegate"], () => "leaf", mode === "batch");
    const create = (port: JournalPort) => createAgentEngine({
      journal: port, modelPort, defaultTools: tools, defaultGovernance: { policyGate: gate }, autoResumeParked: mode === "auto",
    });
    const engine = create(journal);
    const handle = await engine.open("p", { target, input: "start", tools, limits: { maxConcurrentTools: 1 },
      ...(mode === "batch" ? { toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: gate }) } : {}),
    }, "i");
    await vi.waitFor(async () => {
      expect((await journal.snapshot("p"))?.parked).toBe(true);
      expect(engine.getActiveDriverCount!()).toBe(0);
    }, wait);
    const parent = (await journal.snapshot("p"))!;
    const binding = parent.facts.find(f => f.type === "subrun_spawned")!;
    const child = binding.childRunId;
    const ticket = (await journal.getParkedState(child))!.pendingApprovals[0]!.ticket;
    expect((await journal.scanRunnable()).runIds).toEqual([]);
    const parked = (await journal.getParkedState("p"))!.pendingExternalJobs[0]!;
    expect(parked.foregroundChildId).toBe(child);
    expect(parked.callKey).toBe(binding.parentCallKey);
    await engine.submit("p", "invalid", {
      type: "external_job_result", callKey: parked.callKey, jobId: parked.jobId,
      writerStopped: true, outcome: { kind: "completed", content: "forged" },
    }).catch(() => undefined);
    await journal.compactRun("p");
    expect((await journal.scanRunnable()).runIds).toEqual([]);
    expect((await journal.snapshot("p"))!.writerEpoch).toBe(parent.writerEpoch);
    const peer = mode === "auto" ? engine : create(new FileTransactionalJournal({ rootDir }));
    await peer.submit(child, "ok", { type: "approval_decision", requestId: ticket.requestId, approved: true });
    if (mode !== "auto") {
      expect((await peer.scanRunnable()).runIds).toEqual([child]);
      expect((await (await peer.resume(child)).waitForTerminal()).status).toBe("completed");
      expect((await peer.scanRunnable()).runIds).toEqual(["p"]);
    }
    const result = await (mode === "auto" ? handle : await peer.resume("p")).waitForTerminal();
    expect(result.status).toBe("completed");
    expect(result.settlements[0]?.status).toBe("ok");
    expect(JSON.stringify(result.settlements)).not.toContain("forged");
    expect(events).toEqual(["parent", "leaf"]);
    expect((await journal.scanRunnable()).runIds).toEqual([]);
  }, 25_000);
});
