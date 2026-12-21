import { createTempDir } from "@zhixing-ai/test-utils";
import { describe, expect, it, vi } from "vitest";
import {
  createAgentEngine, DefaultPolicyGate, FileTransactionalJournal, MemoryJournal,
  type EngineToolSpec, type ModelPort, type ModelStreamFrame,
} from "../durable.js";
import { createCodeModeOrchestrationStrategy, createOnDemandToolSearchStrategy } from "../strategies.js";

const target = { provider: "fixture", endpoint: "local", protocol: "openai-responses", authDomain: "fixture", model: "fixture" };

function* call(name: string, id: string, args = "{}"): Iterable<ModelStreamFrame> {
  const identity = { sourceIndex: 0, providerCallId: id };
  yield { type: "tool_call_start", ...identity, name };
  yield { type: "tool_call_delta", ...identity, argsFragment: args };
  yield { type: "tool_call_end", ...identity };
  yield { type: "turn_end", stopReason: "tool_use" };
}

function* done(): Iterable<ModelStreamFrame> {
  yield { type: "text_delta", text: "done" };
  yield { type: "turn_end", stopReason: "end_turn" };
}

function reader(name: string, effects: string[], version = "1"): EngineToolSpec {
  return {
    name, version, description: name + version, schema: { type: "object" }, effectClass: "pure_read",
    async execute() { effects.push(name + version); return "ok"; },
  };
}

describe("live catalog and checkpoint bindings", () => {
  it.each(["hot", "same", "cold"])("preserves caller ownership when a helper name enters and leaves the catalog (%s)", async mode => {
    const effects: string[] = [];
    const original = [reader("wait", effects), reader("hidden", effects)];
    const expanded: EngineToolSpec[] = [...original, {
      ...reader("tool_search", effects), description: "business",
      async execute() { effects.push("business"); return '{"discoveredTools":["hidden"]}'; },
    }];
    const rootDir = await createTempDir("agent-helper-ownership");
    const journal = new FileTransactionalJournal({ rootDir });
    const policyGate = new DefaultPolicyGate({
      allowedTools: expanded.map(tool => tool.name), approvalRequiredTools: mode === "hot" ? [] : ["wait"],
    });
    const declarations: string[][] = [];
    const modelPort: ModelPort = {
      canContinue: () => false,
      async *stream(request) {
        const step = declarations.push(request.tools.map(tool => tool.name));
        if (step === 1) {
          await engine.updateToolCatalog!("r", expanded, "expanded");
          yield* call("wait", "w");
        } else if (step === 2) yield* call("tool_search", "business");
        else if (step === 3) {
          await engine.updateToolCatalog!("r", original, "reduced");
          yield* call("hidden", "read");
        } else yield* done();
      },
    };
    let engine = createAgentEngine({ modelPort, journal, autoResumeParked: false });
    let handle = await engine.open("r", {
      target, input: "go", tools: original, catalogRev: "original", governance: { policyGate },
      toolVisibilityStrategy: createOnDemandToolSearchStrategy({ directExposureThreshold: 1, alwaysDirectTools: ["wait"] }),
    }, "input");
    if (mode !== "hot") {
      await vi.waitFor(() => expect(engine.getActiveDriverCount!()).toBe(0), { timeout: 5000 });
      const requestId = (await journal.getParkedState("r"))!.pendingApprovals[0]!.ticket.requestId;
      await journal.compactRun("r");
      await engine.submit("r", "approval", { type: "approval_decision", requestId, approved: true });
      if (mode === "cold") engine = createAgentEngine({
        journal: new FileTransactionalJournal({ rootDir }), modelPort, defaultGovernance: { policyGate },
      });
      handle = await engine.resume("r", { tools: expanded });
    }
    const result = await handle.waitForTerminal();
    expect(result.status).toBe("completed");
    expect(declarations).toEqual([
      ["tool_search", "wait"], ["hidden", "tool_search", "wait"],
      ["hidden", "tool_search", "wait"], ["tool_search", "wait"],
    ]);
    expect(effects).toEqual(["wait1", "business", "hidden1"]);
  }, 15_000);

  it.each([
    ["lookup", 8, "search"], ["lookup", 800, "search"], ["tool_search", 8, "search"],
    ["tool_search", 800, "search"], ["tool_search", 800, "native"], ["tool_search", 800, "off"],
    ["run_tool_batch", 8, "batch"], ["run_tool_batch", 800, "batch"],
  ] as const)("exposes and executes only the registered %s at size %i (%s)", async (name, size, mode) => {
    const effects: string[] = [], images: string[][] = [];
    const replies: unknown[] = [];
    const tools = [reader(name, effects), ...Array.from({ length: size - 1 }, (_, i) => reader("t" + i, effects))];
    const modelPort: ModelPort = {
      canContinue: () => false,
      async *stream(req) {
        images.push(req.tools.filter(t => t.name === name && !t.deferLoading).map(t => t.description!));
        if (images.length === 1) return yield* call(name, "id");
        for (const msg of req.messages) for (const block of msg.blocks) {
          if (block.type === "tool_result") replies.push(block.content);
        }
        yield* done();
      },
    };
    const strategy = mode === "batch"
      ? createCodeModeOrchestrationStrategy({ policyGate: new DefaultPolicyGate({ allowedTools: [name] }) })
      : mode === "off" ? undefined : createOnDemandToolSearchStrategy({ alwaysDirectTools: [name] });
    const result = await createAgentEngine({ modelPort }).run({
      target: { ...target, supportsNativeDeferLoading: mode === "native", supportsInlineToolBlocks: true },
      input: "go", tools, toolVisibilityStrategy: strategy,
    });
    expect(result.status).toBe("completed");
    expect(images).toEqual([[name + "1"], [name + "1"]]);
    expect(effects).toEqual([name + "1"]);
    expect(replies).toEqual([[{ type: "text", text: "ok" }]]);
  });

  it("keeps always-direct exposure across the threshold, native deferral and a helper name collision", () => {
    for (const supportsNativeDeferLoading of [false, true]) for (const name of ["lookup", "tool_search"]) {
      const strategy = createOnDemandToolSearchStrategy({ alwaysDirectTools: [name], directExposureThreshold: 1 });
      const tools = [{ ...reader(name, []), deferLoading: true }, reader("other", [])];
      for (const size of [1, 2]) {
        const plan = strategy.planVisibleTools({
          step: size, catalogRev: String(size), target: { ...target, supportsNativeDeferLoading },
          catalog: tools.slice(0, size), discoveredToolNames: new Set(),
        });
        expect(plan.visibleTools.filter(t => t.name === name && !t.deferLoading)).toHaveLength(1);
        expect(!!plan.visibleTools.find(t => t.name === "other")?.deferLoading).toBe(supportsNativeDeferLoading && size > 1);
      }
    }
  });

  it.each(["shadow", "duplicate", "orphan", "schema", "inline"])("rejects an ambiguous %s before estimating or sending", async kind => {
    const count = vi.fn(() => 1), send = vi.fn();
    const tool = reader("lookup", []);
    const ordinary = { name: tool.name, schema: tool.schema };
    const other = { ...ordinary, schema: { type: "object" as const, required: ["id"] } };
    const result = await createAgentEngine({ modelPort: {
      canContinue: () => false, countInputTokensUpperBound: count,
      async *stream() { send(); yield* done(); },
    } }).run({ target, input: "go", tools: [tool], toolVisibilityStrategy: {
      id: "custom", planVisibleTools: ({ catalogRev }) => ({
        catalogRev,
        visibleTools: kind === "duplicate" ? [ordinary, ordinary] : kind === "orphan"
          ? [{ ...ordinary, name: "orphan" }] : [kind === "schema" ? other : ordinary],
        metaTools: kind === "shadow" ? [reader("lookup", [])] : [],
        inlineToolDeltas: kind === "inline" ? [{ action: "add", tool: other }] : [],
      }),
    } });
    expect(result.status).toBe("failed");
    expect(result.error?.message).toMatch(/tool (name|declaration)/);
    expect(count).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it.each(["hot", "auto", "manual", "explicit", "cold", "cold-explicit"])(
    "preserves replacements, additions and removals on %s", async mode => {
      const rootDir = await createTempDir("agent-catalog");
      const journal = new FileTransactionalJournal({ rootDir });
      const effects: string[] = [];
      const wait = reader("wait", effects), old = reader("old", effects), before = reader("edit", effects);
      const after = reader("edit", effects, "2"), added = reader("added", effects);
      const calls: string[][] = [];
      const policyGate = new DefaultPolicyGate({
        allowedTools: ["wait", "edit", "old", "added"], approvalRequiredTools: mode === "hot" ? [] : ["wait"],
      });
      let catalogWrite: Promise<void> | void = undefined;
      const modelPort: ModelPort = {
        canContinue: () => false,
        async *stream(req) {
          calls.push(req.tools.map(t => t.description!));
          if (calls.length === 1) {
            // Do not await admission inside the stream. Join the writer only at teardown.
            catalogWrite = engine.updateToolCatalog!("r", [wait, after, added], "two");
            yield* call("wait", "w");
          } else if (calls.length === 2) yield* call("edit", "e");
          else if (calls.length === 3) yield* call("added", "a");
          else if (calls.length === 4 && req.tools.some(t => t.name === "old")) yield* call("old", "o");
          else yield* done();
        },
      };
      const engine = createAgentEngine({ journal, modelPort, autoResumeParked: mode === "auto" });
      let receiver = engine;
      let handle = await engine.open("r", {
        target, input: "go", tools: [wait, before, old], catalogRev: "one", governance: { policyGate },
      }, "input");
      if (mode !== "hot") {
        await vi.waitFor(() => expect(engine.getActiveDriverCount!()).toBe(0), { timeout: 5000 });
        const parked = await journal.getParkedState("r");
        expect(parked?.stepToolSnapshots?.edit?.version).toBe("1");
        expect(parked?.stepToolSnapshots?.old?.version).toBe("1");
        await journal.compactRun("r");
        const header = (await journal.snapshot("r"))?.persistedSpec;
        expect(header?.catalogRev).toBe("two");
        expect(Object.keys(header!.toolIdentities!).sort()).toEqual(["added", "edit", "wait"]);
        const { requestId } = parked!.pendingApprovals[0]!.ticket;
        await engine.submit("r", "approve", { type: "approval_decision", requestId, approved: true });
        const bindings = [old, after, wait, added];
        receiver = mode.startsWith("cold") ? createAgentEngine({
          journal: new FileTransactionalJournal({ rootDir }), modelPort, defaultTools: bindings, defaultGovernance: { policyGate },
        }) : engine;
        if (mode !== "auto") handle = await receiver.resume("r", mode.endsWith("explicit") ? { tools: bindings } : {});
      }
      expect((await handle.waitForTerminal()).status).toBe("completed");
      expect(calls).toEqual([["edit1", "old1", "wait1"], ...Array(3).fill(["added1", "edit2", "wait1"])]);
      expect(effects).toEqual(["wait1", "edit2", "added1"]);
      await catalogWrite;
      await expect.poll(() => receiver.getActiveDriverCount?.()).toBe(0);
    }, 20_000,
  );

  it("keeps unversioned host additions inside the accepted policy ceiling", async () => {
    const journal = new MemoryJournal();
    const effects: string[] = [];
    const tools = [reader("original", effects), reader("delegated", effects), reader("other", effects)];
    const gate = new DefaultPolicyGate({ allowedTools: ["original", "delegated"] });
    let release!: () => void;
    let ready!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { ready = resolve; });
    const initial = createAgentEngine({ journal, modelPort: {
      canContinue: () => false, async *stream() { ready(); await hold; yield* done(); },
    } });
    const run = await initial.open("r", {
      target, input: "go", tools: tools.slice(0, 1), governance: { policyGate: gate },
    }, "input");
    const closed = run.waitForTerminal().catch(() => undefined);
    try {
      await entered;
      const requests: string[][] = [];
      const receiver = createAgentEngine({ journal, defaultTools: tools, modelPort: {
        canContinue: () => false,
        async *stream(req) {
          requests.push(req.tools.map(t => t.name));
          if (requests.length === 1) return yield* call("delegated", "d");
          yield* done();
        },
      } });
      const result = await (await receiver.resume("r")).waitForTerminal();
      expect(result.status).toBe("completed");
      expect(requests).toEqual([["delegated", "original"], ["delegated", "original"]]);
      expect(effects).toEqual(["delegated1"]);
    } finally {
      release();
      await closed;
    }
  });

  it.each(["changed", "stale", "removed"])("does not transfer an outstanding approval to a %s tool", async mode => {
    const journal = new FileTransactionalJournal({ rootDir: await createTempDir("agent-catalog-approval") });
    const effects: string[] = [];
    const original = reader("wait", effects), replacement = reader("wait", effects, "2");
    const policyGate = new DefaultPolicyGate({ allowedTools: ["wait"], approvalRequiredTools: ["wait"] });
    const calls: string[][] = [];
    const modelPort: ModelPort = {
      canContinue: () => false,
      async *stream(req) {
        calls.push(req.tools.map(t => t.description!));
        if (calls.length === 1) yield* call("wait", "w");
        else yield* done();
      },
    };
    const engine = createAgentEngine({ journal, modelPort, autoResumeParked: false });
    await engine.open("r", { target, input: "go", tools: [original], governance: { policyGate } }, "i");
    await vi.waitFor(() => expect(engine.getActiveDriverCount!()).toBe(0), { timeout: 5000 });
    const requestId = (await journal.getParkedState("r"))!.pendingApprovals[0]!.ticket.requestId;
    await engine.updateToolCatalog!("r", mode === "removed" ? [] : [replacement], "new");
    await engine.submit("r", "approve", { type: "approval_decision", requestId, approved: true });
    const resumed = await engine.resume("r", mode === "changed" ? {} : { tools: [original] });
    const terminal = await resumed.waitForTerminal();
    expect(terminal.settlements[0]?.notStartedReason).toBe(mode === "removed" ? "tool_removed" : "tool_changed");
    expect(calls).toEqual([["wait1"], mode === "changed" ? ["wait2"] : []]);
    expect(effects).toEqual([]);
  }, 15_000);

  it("retains a removed job's lookup without advertising or launching the tool again", async () => {
    const journal = new FileTransactionalJournal({ rootDir: await createTempDir("agent-catalog-job") });
    const calls: string[][] = [];
    const effects: string[] = [];
    const job: EngineToolSpec = {
      ...reader("job", effects), executionMode: "background_job", effectClass: "external",
      async execute(_, ctx) {
        effects.push("start");
        return { kind: "accepted", jobId: "job-1", ownerEpoch: ctx.writerEpoch, targetResources: ["domain:*:*"],
          deadlineMs: Date.now() + 60_000, finalCommitEpochFenced: true };
      },
      async reconcile(id) {
        effects.push(id);
        return { state: "committed", writerStopped: true, outcome: { kind: "completed", content: "finished" } };
      },
    };
    const engine = createAgentEngine({ journal, autoResumeParked: false, modelPort: {
      canContinue: () => false,
      async *stream(req) {
        calls.push(req.tools.map(t => t.name));
        if (calls.length === 1) yield* call("job", "j");
        else yield* done();
      },
    } });
    await engine.open("r", { target, input: "go", tools: [job] }, "input");
    await vi.waitFor(() => expect(engine.getActiveDriverCount!()).toBe(0), { timeout: 5000 });
    await engine.updateToolCatalog!("r", [], "two");
    const result = await (await engine.resume("r")).waitForTerminal();
    expect(result.settlements[0]).toMatchObject({ status: "ok", content: [{ type: "text", text: "finished" }] });
    expect(calls).toEqual([["job"], []]);
    expect(effects).toEqual(["start", "job-1"]);
  }, 15_000);

  it.each(["private", "shared", "file"] as const)(
    "separates a frozen helper from a later registration and live revocation (%s)", async mode => {
      for (const policy of ["implicit", "allow", "restrict", "revoke"] as const) {
        const effects: string[] = [], images: string[][] = [];
        const journal = mode === "file"
          ? new FileTransactionalJournal({ rootDir: await createTempDir("agent-helper-grant") })
          : mode === "shared" ? new MemoryJournal() : undefined;
        const tools = [reader("alpha", effects), reader("beta", effects)];
        const added = reader("tool_search", effects);
        const explicit = policy === "allow" || policy === "restrict";
        const allowed = policy === "allow" || policy === "implicit";
        const modelPort: ModelPort = {
          canContinue: () => false,
          async *stream(request) {
            const step = images.push(request.tools.map(tool => tool.name));
            if (step === 1) {
              await engine.updateToolCatalog!("r", [...tools, added], "expanded");
              if (policy === "revoke") await engine.submit("r", "revoke", { type: "revoke_permission", toolName: added.name });
              return yield* call(added.name, "search", JSON.stringify({ query: "alpha" }));
            }
            if (step === 2) {
              const found = request.messages.some(message => message.blocks.some(block =>
                block.type === "tool_result" && block.content.some(part => part.type === "text" && part.text.includes("alpha"))));
              expect(found).toBe(allowed);
              if (found) return yield* call("alpha", "read");
            }
            if (step === (allowed ? 3 : 2)) return yield* call(added.name, "ordinary");
            yield* done();
          },
        };
        const engine = createAgentEngine({ modelPort, journal });
        const handle = await engine.open("r", {
          target, input: "go", tools, toolVisibilityStrategy: createOnDemandToolSearchStrategy({ directExposureThreshold: 1 }),
          ...(explicit && { governance: { policyGate: new DefaultPolicyGate({
            allowedTools: (allowed ? [...tools, added] : tools).map(tool => tool.name),
          }) } }),
        }, "input");
        const result = await handle.waitForTerminal();
        expect(result.status).toBe("completed");
        expect(images[0]).toEqual(["tool_search"]);
        expect(images[1]).toEqual(["alpha", "beta", "tool_search"]);
        expect(result.settlements.map(item => item.status)).toEqual([
          ...(allowed ? ["ok", "ok"] : ["denied"]), policy === "allow" ? "ok" : "denied",
        ]);
        expect(effects).toEqual(policy === "allow" ? ["alpha1", "tool_search1"] : allowed ? ["alpha1"] : []);
      }
    }, 15_000,
  );

  it.each([false, true])("scopes implicit grants to the current strategy helper, revoked=%s", async revoked => {
    const effects: string[] = [];
    let step = 0;
    const modelPort: ModelPort = {
      canContinue: () => false,
      async *stream() {
        if (++step === 1) {
          if (revoked) await engine.submit("r", "revoke", { type: "revoke_permission", toolName: "tool_search" });
          await engine.updateToolCatalog!("r", [reader("tool_search", effects)], "small");
          yield* call("tool_search", "search", JSON.stringify({ query: "alpha" }));
        } else if (step === 2) yield* call("tool_search", "ordinary");
        else yield* done();
      },
    };
    const engine = createAgentEngine({ modelPort });
    const handle = await engine.open("r", {
      target, input: "go", tools: [reader("alpha", effects), reader("beta", effects)],
      toolVisibilityStrategy: createOnDemandToolSearchStrategy({ directExposureThreshold: 1 }),
    }, "input");
    expect((await handle.waitForTerminal()).settlements.map(t => t.status)).toEqual([revoked ? "denied" : "ok", "denied"]);
    expect(effects).toEqual([]);
  });

  it("inherits only the current parent catalog and keeps the parent's grant ceiling", async () => {
    const effects: string[] = [];
    const journal = new MemoryJournal();
    const childCalls: string[][] = [];
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const modelPort: ModelPort = {
      canContinue: () => false,
      async *stream(req) {
        if (req.runId === "p") await hold;
        else {
          childCalls.push(req.tools.map(t => t.name));
          if (childCalls.length === 1) return yield* call("added", "a");
        }
        yield* done();
      },
    };
    const engine = createAgentEngine({ journal, modelPort });
    const parent = await engine.open("p", { target, input: "go", tools: [reader("old", effects)] }, "input");
    try {
      await engine.updateToolCatalog!("p", [reader("added", effects)], "two");
      const child = await engine.spawnSubRun!("p", { runId: "c", input: "child" }, "input");
      expect((await child.waitForTerminal()).settlements[0]?.status).toBe("denied");
      expect(childCalls).toEqual([["added"], ["added"]]);
      expect(effects).toEqual([]);
    } finally {
      release();
      await parent.waitForTerminal();
    }
  });
});
