import { createHash } from "node:crypto";
import { createTempDir } from "@zhixing-ai/test-utils";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  createAgentEngine, DefaultPolicyGate, emptyNormalizedUsage, FileArtifactSpillStore, InMemoryBudgetLease, type BudgetLease,
  FileTransactionalJournal, MemoryJournal, type JournalPort, type ModelPort, type ModelStreamFrame, type EngineToolSpec,
} from "@zhixing-ai/agent-engine/durable";
import type { Message, RunInputPort } from "@zhixing-ai/core/types";
import { bindInput } from "./engine-input.js";
import { digest, settlementBlock } from "./engine-transcript.js";
import { assignmentBudget, conversationPolicy, proposalWindow, scopedMeter } from "./engine-session.js";
import { executeBoundRun, executionAuthority } from "./engine-driver.js";
import { bindDelivery } from "./delivery.js";
import { bindTools } from "./host-tools.js";
import { ConfirmationBroker } from "@zhixing-ai/core/confirmation";
import { BoundaryRegistry, SecurityPipeline } from "@zhixing-ai/core/security";
import { emptyDeviceCapacityBudget } from "@zhixing-ai/core/resources";
import { createToolSecurity, SecurityBlockError } from "@zhixing-ai/orchestrator/security";
import { governToolExecution, meteredProviderCall } from "@zhixing-ai/orchestrator/runtime";
import type { ToolDefinition } from "@zhixing-ai/core/types";

const target = { provider: "test", endpoint:"local", model:"m", authDomain:"t", protocol:"openai-responses" } as const;
const usage = { ...emptyNormalizedUsage(), totalInputTokens: 3, uncachedInputTokens: 3, outputTokens: 2 };
const id = { sourceIndex: 0, providerCallId: "tool-1" };
const base = { name: "one", version: "1", schema: { type: "object" }, effectClass: "external", conflictDomain: "test" } as const;

async function fixture() {
  const home = await createTempDir("bound-run");
  const fresh = () => new FileTransactionalJournal({ rootDir: join(home, "runs") });
  const journal = fresh();
  const binding = { v: 1 as const, runId: "r", inputDigest: "i", authorityId: digest(journal.authorityId),
    deviceDigest: "device", providerIds: [] };
  const requests: string[][] = [];
  const modelPort: ModelPort = {
    canContinue: () => false,
    async *stream(request): AsyncGenerator<ModelStreamFrame> {
      requests.push(JSON.stringify(request.messages).match(/msg-[XY]/g) ?? []);
      if (requests.length === 1) {
        yield { type: "tool_call_start", ...id, name: base.name };
        yield { type: "tool_call_delta", ...id, argsFragment: "{}" };
        yield { type: "tool_call_end", ...id };
        yield { type: "turn_end", stopReason: "tool_use", usage };
      } else {
        yield { type: "text_delta", text: "done" };
        yield { type: "turn_end", stopReason: "end_turn", usage };
      }
    },
  };
  return { home, fresh, journal, binding, requests, modelPort };
}

it.each(["open", "resume", "slow execution", "resumed slow execution", "first pending", "prompt failure", "withdrawn read"] as const)(
  "one approval wakes a permitted call while another decision waits (%s)", async mode => {
  const mixed = mode === "withdrawn read";
  const slowExecution = mode.endsWith("execution");
  const resumed = mode.startsWith("resume");
  const { binding, journal } = await fixture();
  const approved = new Set<string>();
  const prompts: string[] = [], starts: string[] = [], finished: string[] = [];
  const waitingFor = mode === "first pending" ? "first" : "second";
  let release!: () => void;
  const withheld = new Promise<void>(resolve => { release = resolve; });
  let firstEntered!: () => void;
  const firstStarted = new Promise<void>(resolve => { firstEntered = resolve; });
  let firstAsked!: () => void;
  const asking = new Promise<void>(resolve => { firstAsked = resolve; });
  let withdrawn = false;
  const products = ["first", "second"].map(name => ({
    name, description: name, inputSchema: base.schema, effectClass: mixed && name === "first" ? "pure_read" : "external",
    async call() {
      starts.push(name);
      if (slowExecution && name === "first") { firstEntered(); await withheld; }
      return { content: name };
    },
  } as ToolDefinition));
  const security = {
    limits: () => undefined,
    inspect: async (tool: ToolDefinition, _: unknown, context: { abortSignal?: AbortSignal }) => ({
      needsConfirmation: true, scope: tool.name, execute: tool.call,
      confirm: async ({ requestId }: { requestId: string }) => {
        prompts.push(tool.name);
        if (mode === "prompt failure") {
          if (tool.name === "second") { await asking; throw Error("broker failed"); }
          firstAsked();
          await new Promise<void>(resolve => context.abortSignal!.addEventListener("abort", () => {
            withdrawn = true;
            resolve();
          }, { once: true }));
        }
        if (slowExecution && tool.name === "second") await firstStarted;
        if (!slowExecution && tool.name === waitingFor) await withheld;
        approved.add(requestId);
        return { kind: "allow-once" };
      },
    }),
  };
  let steps = 0;
  const modelPort: ModelPort = { canContinue: () => false, async *stream() {
    if (!steps++) {
      const names = products.map(tool => tool.name);
      if (mixed) names.splice(1, 0, "propose_advancement");
      for (const [sourceIndex, name] of names.entries()) {
        if (mixed && sourceIndex === 1) await vi.waitFor(async () =>
          expect((await journal.snapshot("r"))?.facts.some(f => f.type === "approval_requested")).toBe(true));
        const ref = { sourceIndex, providerCallId: name };
        yield { type: "tool_call_start", ...ref, name };
        yield { type: "tool_call_delta", ...ref, argsFragment: "{}" };
        yield { type: "tool_call_end", ...ref };
      }
      yield { type: "turn_end", stopReason: "tool_use", usage };
    } else {
      yield { type: "text_delta", text: "finished" };
      yield { type: "turn_end", stopReason: "end_turn", usage };
    }
  } };
  const drive = async (phase: "open" | "resume", interrupt = false) => {
    const engineRun = {
      mode: phase, binding, authorize: async () => {},
      readApproval: async (id: string) => approved.has(id) ? { approved: true } : undefined,
    };
    const options = {
      engineRun, assignmentId: "test", assignmentIssuedAt: new Date().toISOString(),
      authorizeToolExecution: async () => [], modelCallResourceMeter: {
        reserve: async () => ({ usageId: "test" }), consume: async () => {},
      },
    };
    const delivery = await bindDelivery(journal, engineRun);
    const ports = bindTools({
      security, tools: products, toolContext: { workingDirectory: "." },
      envelope: { control: options, correctness: {} },
    } as never, tools => tools.map(tool => ({
      ...base, name: tool.name, effectClass: tool.effectClass, conflictDomain: tool.name,
      async execute(args, ctx) {
        return (await tool.call({ ...args }, { workingDirectory: ".", toolCallId: ctx.callKey,
          abortSignal: ctx.abortSignal, atStart: ctx.atStart })).content;
      },
    })), "r", delivery, journal);
    const run = executeBoundRun({
      ...ports, journal, root: "r", modelPort, delivery, options,
      ...(interrupt && { approve: async () => { throw Error("interrupted while parked"); } }),
      spec: { target, tools: ports.tools, input: "go", limits: { deadlineMs: 15000 } },
      input: { role: "user", content: [{ type: "text", text: "go" }] },
    });
    for await (const event of run) if (event.type === "tool_end") finished.push(event.name);
  };
  if (mixed) {
    await drive("open");
    expect([prompts, starts, steps]).toEqual([[], [], 2]);
    const state = await journal.snapshot("r");
    expect(state?.terminal?.settlements.map(s => [s.providerCallId, s.status])).toEqual([
      ["first", "denied"], ["propose_advancement", "error"], ["second", "denied"],
    ]);
    return;
  }
  if (mode === "prompt failure") {
    await expect(drive("open")).rejects.toThrow("broker failed");
    expect(withdrawn).toBe(true);
    expect(starts).toEqual([]);
    expect((await journal.snapshot("r"))?.parked).toBe(true);
    return;
  }
  if (resumed) {
    await expect(drive("open", true)).rejects.toThrow("interrupted while parked");
    expect((await journal.snapshot("r"))?.pendingApprovals).toHaveLength(2);
  }
  const complete = drive(resumed ? "resume" : "open");
  try {
    await Promise.race([
      vi.waitFor(() => {
        expect([...prompts].sort()).toEqual(["first", "second"]);
        const ready = slowExecution || waitingFor === "first" ? "second" : "first";
        expect([...starts].sort()).toEqual(slowExecution ? ["first", "second"] : [ready]);
        expect(finished).toEqual([ready]);
      }, { timeout: 6000 }),
      complete.then(() => { throw Error("Finished before releasing the waiting peer"); }),
    ]);
  } finally { release(); await complete; }
  expect([...starts].sort()).toEqual(["first", "second"]);
  expect([...prompts].sort()).toEqual(["first", "second"]);
  expect([...finished].sort()).toEqual(["first", "second"]);
  expect(steps).toBe(2);
  const state = await journal.snapshot("r");
  expect(state?.terminal?.status).toBe("completed");
  expect(state?.terminal?.settlements.map(item => item.toolName)).toEqual(["first", "second"]);
  expect((await journal.read("r")).filter(record => record.entry.kind === "notification_consumed" &&
    record.entry.slot?.kind === "approval")).toHaveLength(2);
}, 20000);

it.each([
  ["nested edit", { path: "edited", options: [null, false, { count: 2 }] }, "ok"],
  ["policy refusal", { path: "forbidden" }, "denied"],
  ["wrong schema", { path: 9 }, "error"],
  ["non-JSON value", { options: [undefined] }, "denied"],
  ["non-finite value", { options: [Infinity] }, "denied"],
  ["missing object", null, "denied"],
  ["array", [], "denied"],
] as const)("rechecks an inline approval without falling back to the original arguments: %s",
  async (_, modifiedInput, expected) => {
    const { modelPort } = await fixture();
    const confirm = vi.fn(async () => ({ kind: "edit-then-allow", modifiedInput }));
    const execute = vi.fn(async (args: unknown) => ({ content: JSON.stringify(args) }));
    const security = {
      limits: () => undefined,
      inspect: async (tool: ToolDefinition, args: Record<string, unknown>) => {
        if (args.path === "forbidden") throw new SecurityBlockError("denied", tool.name, "policy");
        return { needsConfirmation: true, scope: args.path ?? "original", confirm, execute: () => execute(args) };
      },
    };
    const { policy, approve, tools } = bindTools({
      security, tools: [{ name: base.name }], toolContext: { workingDirectory: "." },
      envelope: { control: {}, correctness: {} },
    } as never, ([tool]) => [{
      ...base, schema: { type: "object", properties: { path: { type: "string" } } },
      async execute(args, ctx) {
        return (await tool!.call({ ...args }, { workingDirectory: ".", toolCallId: ctx.callKey,
          abortSignal: ctx.abortSignal, atStart: ctx.atStart })).content;
      },
    }], "r", { control: async () => {} } as never);
    const engine = createAgentEngine({ modelPort });
    const run = await engine.open("r", { target, tools, input: "edit", governance: { policyGate: policy },
      limits: { deadlineMs: 5000 } }, "i");
    for await (const { event } of engine.observe(run)) {
      if (event.type === "approval_requested") await approve(engine, "r", event.ticket, event.record);
      if (event.type === "run_terminal") break;
    }
    expect(confirm).toHaveBeenCalledOnce();
    const terminal = await run.waitForTerminal();
    expect(execute.mock.calls).toEqual(expected === "ok" ? [[modifiedInput]] : []);
    expect(terminal.settlements.map(item => item.status)).toEqual([expected]);
  });

it.each([false, true])("rechecks a queued tool after a previous effect becomes uncertain, already active=%s", async active => {
  let open!: () => void, second!: () => void;
  const admitted = new Promise<void>(resolve => { open = resolve; });
  const ready = new Promise<void>(resolve => { second = resolve; });
  const starts: string[] = [];
  const catalog = ["first", "later"].map(name => ({
    name, description: name, inputSchema: base.schema, effectClass: "stateful_local",
    boundaries: [{ boundaryType: "app-state", access: "write", dynamic: false }],
    async call() {
      starts.push(name);
      if (name === "first") { await ready; throw Error("unknown"); }
      second();
      return { content: "ok" };
    },
  } as ToolDefinition));
  const pipeline = new SecurityPipeline({ toolBoundaryRegistry: BoundaryRegistry.fromTools(catalog) });
  const charged = vi.spyOn(pipeline.getExecutionGuard(), "consume");
  const atomic = emptyDeviceCapacityBudget();
  atomic.occupancy.slots = 1;
  let acquired = 0;
  const security = createToolSecurity({ pipeline,
    securityApproval: { contextId: { kind: "main" } } as never, sessionType: "ci", broker: new ConfirmationBroker(),
    originalExecute: governToolExecution((tool, args, ctx) => tool.call(args, ctx), {
      serviceClass: "workload-interactive", atomic, preferred: atomic, maxWaitMs: 2000,
      arbiter: { async acquire() {
        if (++acquired === 2 && !active) { second(); await admitted; }
        return { kind: "granted", permit: { tryBegin: () => ({ complete() {}, claim() {} }), release() {} } };
      } } as never,
    }),
  });
  const { tools, policy } = bindTools({ security, tools: catalog, toolContext: { workingDirectory: "." },
    envelope: { control: {}, correctness: {} } } as never, list => list.map(t => ({
      ...base, name: t.name, resolveResources: () => ["docs:" + t.name],
      async execute(args, ctx) {
        return (await t.call({ ...args }, { workingDirectory: ".", toolCallId: ctx.callKey,
          abortSignal: ctx.abortSignal, atStart: ctx.atStart })).content;
      },
    })), "r", { control: async () => {} } as never);
  let calls = 0;
  const engine = createAgentEngine({ modelPort: { canContinue: () => false, async *stream() {
    if (calls++) return yield { type: "turn_end", stopReason: "end_turn" };
    for (const [sourceIndex, tool] of tools.entries()) {
      const ref = { sourceIndex, providerCallId: tool.name };
      yield { type: "tool_call_start", ...ref, name: tool.name };
      yield { type: "tool_call_delta", ...ref, argsFragment: "{}" };
      yield { type: "tool_call_end", ...ref };
    }
    yield { type: "turn_end", stopReason: "tool_use" };
  } } });
  const run = await engine.open("r", { target, tools, input: "write", governance: { policyGate: policy },
    limits: { deadlineMs: 5000 } }, "i");
  try {
    for await (const { event } of engine.observe(run)) {
      if (event.type === "tool_settled" && event.settlement.toolName === "first") open();
      if (event.type === "run_terminal") break;
    }
    const end = await run.waitForTerminal();
    expect(end.status).toBe("uncertain");
    expect(acquired).toBe(2);
    expect(starts).toEqual(active ? ["first", "later"] : ["first"]);
    expect(charged).toHaveBeenCalledTimes(starts.length);
    expect(end.settlements[1]?.executionStarted).toBe(active ? true : undefined);
  } finally { open(); second(); }
});

it.each(["ok", "lost", "capacity", "permission", "expired while queued", "read expired while queued",
  "expired during admission", "cancel", "revoke", "read revoke", "unrelated", "retarget", "read retarget"])("spends one rate allowance only on actual business entry: %s", async mode => {
  const { modelPort } = await fixture();
  const store = new MemoryJournal();
  const peer = createAgentEngine({ journal: store, modelPort });
  let valid = mode !== "permission", queued = false, inside = false;
  const cuts: boolean[] = [];
  // The other authority shares commits but no process-local wakeup channel.
  const journal: JournalPort = {
    isDurable: false, openRun: store.openRun.bind(store), append: store.append.bind(store),
    read: store.read.bind(store), snapshot: store.snapshot.bind(store),
    admitStart(request, begin) {
      if (queued && mode === "expired during admission") valid = false;
      store.admitStart(request, deadline => {
        inside = request.kind === "tool";
        try { begin(deadline); } finally { inside = false; }
      });
    },
  };
  const action = vi.fn(async () => {
    cuts.push(inside);
    if (mode === "lost") throw Error("failed after entry");
    return { content: "done" };
  });
  const read = mode.startsWith("read");
  const tool = { name: base.name, description: "record", inputSchema: base.schema,
    effectClass: read ? "pure_read" : "stateful_local",
    boundaries: [{ boundaryType: "app-state", access: read ? "read" : "write", dynamic: false }], call: action } as ToolDefinition;
  const pipeline = new SecurityPipeline({ toolBoundaryRegistry: BoundaryRegistry.fromTools([tool]) });
  const charged = vi.spyOn(pipeline.getExecutionGuard(), "consume");
  const atomic = emptyDeviceCapacityBudget();
  atomic.occupancy.slots = 1;
  const security = createToolSecurity({
    pipeline, securityApproval: { contextId: { kind: "main" } } as never,
    sessionType: "ci", broker: new ConfirmationBroker(),
    originalExecute: governToolExecution((t, args, ctx) => t.call(args, ctx), {
      serviceClass: "workload-interactive", atomic, preferred: atomic, maxWaitMs: 5,
      arbiter: { async acquire() {
        queued = true;
        if (mode.endsWith("while queued")) valid = false;
        if (mode === "cancel") await peer.submit("r", "stop", { type: "cancel" });
        if (mode.endsWith("revoke") || mode === "unrelated") await peer.submit("r", "stop",
          { type: "revoke_permission", toolName: mode === "unrelated" ? "other" : tool.name });
        return mode === "capacity" ? { kind: "backpressured", blockedBy: "slots", retryAfterMs: 1 }
          : { kind: "granted", permit: { tryBegin: () => ({ complete() {}, claim() {} }), release() {} } };
      } } as never,
    }),
  });
  const check = () => { if (!valid) throw Error("revoked"); };
  const engineRun = { authorize: async () => { check(); return check; } };
  const { tools, policy } = bindTools({ security, tools: [tool], toolContext: { workingDirectory: "." },
    envelope: { control: { engineRun }, correctness: {} } } as never, list => list.map(t => ({
      ...base, effectClass: tool.effectClass,
      resolveResources: () => [queued && mode.endsWith("retarget") ? "test:B" : "test:A"],
      async execute(args, ctx) {
        return (await t.call({ ...args }, { workingDirectory: ".", toolCallId: ctx.callKey, abortSignal: ctx.abortSignal, atStart: ctx.atStart })).content;
      },
    })), "r", { control: async () => {} } as never);
  const seen: unknown[] = [];
  const engine = createAgentEngine({ journal, modelPort: {
    ...modelPort, stream(req) { seen.push(req.priorToolActivity); return modelPort.stream(req); },
  } });
  const run = await engine.open("r", { target, tools, input: "record", governance: { policyGate: policy } }, "i");
  const end = await run.waitForTerminal();
  const started = mode === "ok" || mode === "lost" || mode === "unrelated";
  expect(cuts).toEqual(started ? [true] : []);
  expect(queued).toBe(mode !== "permission");
  expect(action).toHaveBeenCalledTimes(started ? 1 : 0);
  expect(charged).toHaveBeenCalledTimes(started ? 1 : 0);
  expect(end.settlements[0]?.executionStarted).toBe(started ? true : undefined);
  expect(end.unconfirmedEffects).toHaveLength(mode === "lost" ? 1 : 0);
  if (mode === "cancel") expect(end.status).toBe("cancelled");
  expect(seen).toEqual(mode === "cancel" ? ["none"] : ["none", started ? "started" : "none"]);
});

it.each([[false, "normal"], [false, "before"], [false, "after"], [true, "after"], [true, "receipt"],
  [true, "child-first"], [true, "parent-first"], [true, "nested-timeout"], [true, "proof-before-child"],
  [false, "owner"], [true, "owner"]] as const)(
  "routes verified stop evidence to the actual foreground dispatch, child=%s, interruption=%s", async (child, cut) => {
  const { fresh, journal, binding } = await fixture();
  const starts: { id: string; key: string }[] = [];
  function gate() {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
  }
  const detachedReady = gate();
  const seen = new Set<string>();
  const modelPort: ModelPort = {
    canContinue: () => false,
    async *stream({ runId }) {
      if (seen.has(runId)) return yield { type: "turn_end", stopReason: "end_turn", usage };
      seen.add(runId);
      if (runId === "sibling") await detachedReady.promise;
      const delegate = child && (runId === binding.runId || (cut === "nested-timeout" && seen.size === 2));
      yield { type: "tool_call_start", ...id, name: runId === "sibling" ? "background" : delegate ? "delegate" : "save" };
      yield { type: "tool_call_delta", ...id, argsFragment: !delegate && cut === "owner" ? '{"op":"launch"}' : "{}" };
      yield { type: "tool_call_end", ...id };
      yield { type: "turn_end", stopReason: "tool_use", usage };
    },
  };
  const tools: EngineToolSpec[] = [
    { ...base, name: "delegate", executionMode: "foreground",
      async execute() { return { kind: "delegate", input: "child", allowedTools: ["delegate", "save"] }; } },
    { ...base, name: "background", conflictDomain: "separate", async execute() { throw Error("independent writer"); } },
    { ...base, name: "save", operations: { argument: "op", ownerSerialized: ["launch"] }, async execute(_, ctx) {
      starts.push({ id: ctx.runId, key: ctx.callKey });
      throw new Error("lost response");
    } },
  ];
  const early = cut === "proof-before-child";
  const delayed = early || cut === "child-first" || cut === "parent-first" || cut === "nested-timeout";
  const parentFirst = delayed && cut !== "child-first";
  const sealing = gate(), proceed = gate();
  const commit = journal.append.bind(journal);
  if (delayed) journal.append = async (...args) => {
    if (args[0] === starts[0]?.id && args[3].some(e => e.kind === "fact" && e.event.type === "run_terminal")) {
      sealing.resolve();
      await proceed.promise;
    }
    return commit(...args);
  };
  const engine = createAgentEngine({ journal, modelPort });
  const h = await engine.open(binding.runId, { target, input: "save", tools, limits: { deadlineMs: 8000 } }, binding.inputDigest);
  if (delayed) {
    await sealing.promise;
    if (cut === "parent-first") {
      const sibling = await engine.spawnSubRun!(h.runId, { runId: "sibling", input: "independent", allowedTools: ["background"] }, "s-in");
      const transfer = await engine.detachSubRun!({
        parentRunId: h.runId, childRunId: sibling.runId, transferId: "move", controllerId: "independent",
      });
      detachedReady.resolve();
      expect(transfer.detached).toBe(true);
      expect((await sibling.waitForTerminal()).status).toBe("uncertain");
      expect(await journal.listUnverifiedWritersInDomain("separate")).toHaveLength(1);
    }
    expect((await engine.submit(h, "owner-stop", { type: "cancel" })).status).toBe("consumed");
    if (!parentFirst) proceed.resolve();
  }
  const end = await h.waitForTerminal();
  expect(end.status).toBe("uncertain");
  expect(starts).toHaveLength(1);
  const owner = starts[0]!;
  expect(owner.id !== binding.runId).toBe(child);
  const proof = "sha256:" + "0".repeat(64);
  if (delayed) expect(end.cancelAccepted).toBe(true);
  if (parentFirst) {
    try {
      expect(end.unconfirmedEffects).toMatchObject([{ toolName: "spawnSubRun" }]);
      const beforeSeal = await journal.snapshot(owner.id, { checkpoint: true });
      expect(beforeSeal?.terminal).toBeFalsy();
      const cold = executionAuthority(fresh());
      await expect(cold.verifyWriterStop!({ ...binding, inputDigest: "other" }, proof)).rejects.toThrow();
      expect(await journal.listUnverifiedWritersInDomain("test")).toHaveLength(1);
      if (early) {
        expect(beforeSeal?.cancelAccepted).toBe(true);
        expect(beforeSeal?.checkpoint?.intentStates[owner.key]?.effectOutcome).toBe("uncertain");
        await cold.verifyWriterStop!(binding, proof);
        expect(await journal.listUnverifiedWritersInDomain("test")).toHaveLength(0);
        expect((await journal.snapshot(owner.id))?.terminal).toBeFalsy();
      }
    } finally { proceed.resolve(); }
    await vi.waitFor(async () => expect((await journal.snapshot(owner.id))?.terminal?.status).toBe("uncertain"), { timeout: 4000 });
    await journal.compactRun(binding.runId);
  } else {
    expect(end.unconfirmedEffects[0]?.callKey).toBe(owner.key);
    expect(end.unconfirmedEffects[0]?.targetResources).toEqual(["domain:test:*"]);
  }
  const childEnd = (await journal.snapshot(owner.id))?.terminal;
  expect(childEnd?.unconfirmedEffects).toMatchObject([{ callKey: owner.key, toolName: "save" }]);
  await journal.compactRun(owner.id);
  const port = fresh(), append = port.append.bind(port);
  let submissions = 0;
  port.append = async (...args) => {
    if (args[3].some(entry => entry.kind === "fact" && entry.event.type === "writer_termination_verified") && ++submissions === 1) {
      if (cut === "before") throw Error("not committed");
      const result = await append(...args);
      if (cut === "after" || cut === "receipt") {
        await journal.compactRun(owner.id);
        if (cut === "receipt") {
          // The keyed read remains available when the range read fails.
          const read = port.read.bind(port);
          port.read = async () => { port.read = read; throw Error("missing range"); };
        }
        throw Error("lost confirmation");
      }
      return result;
    }
    return append(...args);
  };
  const authority = executionAuthority(port);
  if (parentFirst) {
    const other = fresh(), read = other.snapshot.bind(other);
    other.snapshot = async (...args) => {
      const saved = await read(...args);
      return saved?.runId === owner.id ? { ...saved, openInputId: "another-opening" } : saved;
    };
    await expect(executionAuthority(other).verifyWriterStop!(binding, proof)).rejects.toThrow();
    expect(await journal.listUnverifiedWritersInDomain("test")).toHaveLength(early ? 0 : 1);
  }
  await expect(authority.verifyWriterStop!({ ...binding, inputDigest: "other" }, proof)).rejects.toThrow();
  expect(await journal.isWriterVerifiedTerminated(owner.id, owner.key)).toBe(early);
  if (cut === "before") {
    await expect(authority.verifyWriterStop!(binding, proof)).rejects.toThrow("not committed");
    expect(await journal.isWriterVerifiedTerminated(owner.id, owner.key)).toBe(false);
  }
  await authority.verifyWriterStop!(binding, proof);
  expect(await journal.isWriterVerifiedTerminated(owner.id, owner.key)).toBe(true);
  await authority.verifyWriterStop!(binding, proof);
  expect(submissions).toBe(early ? 0 : cut === "before" ? 2 : 1);
  const saved = await journal.snapshot(owner.id, { checkpoint: true });
  const dispatch = saved?.checkpoint?.intentStates[owner.key];
  expect(dispatch?.dispatchPermit).toBeTruthy();
  expect(saved?.facts.filter(f => f.type === "writer_termination_verified"))
    .toMatchObject([{ callKey: owner.key, dispatchPermit: dispatch?.dispatchPermit, runId: owner.id }]);
  if (cut === "parent-first") {
    expect(await journal.listUnverifiedWritersInDomain("separate")).toHaveLength(1);
    expect((await journal.snapshot("sibling"))?.facts.some(f => f.type === "writer_termination_verified")).toBe(false);
  }
  expect(saved?.terminal).toEqual(childEnd);
  expect(starts).toHaveLength(1);
  expect(await journal.listUnverifiedWritersInDomain("test")).toHaveLength(0);
  expect((await journal.snapshot(binding.runId))?.terminal).toEqual(end);
}, 15000);

it.each(["cancel", "denied-in-executor", "denied-in-engine", "late-denial", "late-approval", "tool unavailable"] as const)(
  "reclaims a parked approval through its owner once: %s", async mode => {
    const { fresh, journal, modelPort, binding, requests } = await fixture();
    const execute = vi.fn(async () => "forbidden");
    const tools = [{ ...base, execute }];
    const gate = new DefaultPolicyGate({ allowedTools: ["one"], approvalRequiredTools: ["one"] });
    const governance = { policyGate: conversationPolicy(gate, {}, binding.authorityId, proposalWindow("r", {}, new Map())) };
    const freshEngine = () => createAgentEngine({journal: fresh(), modelPort, autoResumeParked:false});
    const first = freshEngine();
    const opening = await first.open("r",{target,input:"go",tools,governance},"i");
    void opening.waitForTerminal().catch(() => undefined);
    await vi.waitFor(async () => {
      expect((await journal.snapshot("r"))?.parked).toBe(true);
      expect(first.getActiveDriverCount?.()).toBe(0);
    }, { timeout: 5000 });
    const authority = executionAuthority(fresh());
    if (mode === "cancel") {
      expect(await authority.cancelAndCheck!({ ...binding, inputDigest: "other" })).toBe(false);
      expect((await journal.snapshot("r"))?.cancelAccepted).toBe(false);
      expect(await authority.cancelAndCheck!(binding)).toBe(true);
      expect(await executionAuthority(fresh()).cancelAndCheck!(binding)).toBe(true);
      expect((await journal.snapshot("r"))?.terminal?.status).toBe("cancelled");
      expect(requests).toHaveLength(1);
    } else {
      const record = (await journal.snapshot("r"))!.pendingApprovals![0]!;
      const { requestId } = record.ticket;
      const denial = { approved:false, reason:"denied by owner" };
      if (mode === "denied-in-engine") {
        await first.submit("r","decision:" + requestId,{ type:"approval_decision", requestId, ...denial });
        expect(Object.keys((await journal.snapshot("r"))!.bufferedNotifications ?? {})).toHaveLength(1);
      }
      const readApproval = vi.fn(async () => mode === "tool unavailable" ? undefined :
        mode === "late-approval" ? { approved: true } : denial);
      const reason = mode === "late-approval" ? "expired" :
        mode === "tool unavailable" ? "原审批的权限或对象已变更" : denial.reason;
      const { approve } = bindTools({
        tools: [], toolContext:{workingDirectory:"."}, envelope:{ control:{ engineRun:{readApproval} }, correctness:{} },
      } as never, () => [], "r", {} as never, journal);
      const next = freshEngine();
      const submit = vi.spyOn(next, "submit");
      const late = mode === "late-denial" || mode === "late-approval";
      const clock = late ? vi.spyOn(Date, "now").mockReturnValue(record.ticket.deadlineMs + 1) : undefined;
      try {
        await approve(next, "r", record.ticket, record);
      } finally {
        clock?.mockRestore();
      }
      if (mode === "denied-in-engine") {
        expect(readApproval).not.toHaveBeenCalled();
        expect(submit).not.toHaveBeenCalled();
      } else {
        expect(submit).toHaveBeenCalledExactlyOnceWith("r", "decision:" + requestId,
          { type: "approval_decision", requestId, approved:false,
            reason });
      }
      const terminal = await (await next.resume("r", {tools,governance})).waitForTerminal();
      expect(terminal.settlements.map(item => item.status)).toEqual(["denied"]);
      expect(terminal.settlements[0]?.content).toEqual([{type:"text",
        text: reason }]);
    }
    expect(execute).not.toHaveBeenCalled();
  }, 15000);

it.each(["direct", "X", "XY"])("preserves one identity through pending input and takeover: %s", async mode => {
  const { fresh, journal, requests, modelPort } = await fixture();
  const offered: Message[] = [];
  const ack = new Set<string>();
  const add = (id: string) => offered.push({ role:"user", content:[{ type:"text", text:"msg-"+id }],
    inputIdentity:{ id, source:{kind:"conversation",conversationId:"synthetic"} } });
  const input: RunInputPort = {
    async receive({seen}) {
      for (const id of seen ?? []) ack.add(id);
      return offered.filter(message => !ack.has(message.inputIdentity!.id));
    },
    async close() {},
  };
  const tools: EngineToolSpec[] = [{ ...base, effectClass:"pure_read", async execute(){ add("X"); return "done"; } }];
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  let cut = false;
  async function run(open: boolean) {
    const port = bindInput(input,"r",modelPort,undefined,() => engine,() => journal.snapshot("r"),10,
      async () => { if (!cut) { cut = true; await gate; } });
    const engine = createAgentEngine({journal:fresh(), modelPort: port.modelPort});
    const args = {tools, contextTransform: port.contextTransform};
    return open ? engine.open("r",{...args,target,input:"go"},"i") : engine.resume("r",args);
  }
  let handle = await run(true);
  void handle.waitForTerminal().catch(() => undefined);
  try {
    await vi.waitFor(() => expect(cut).toBe(true), {timeout:5000});
    const prefix = await journal.snapshot("r");
    expect(prefix?.facts.some(f => f.type === "input_accepted" && f.commandId === "X")).toBe(true);
    expect(prefix?.items.some(i => i.kind === "user_input" && i.metadata?.messages)).toBe(false);
    if (mode === "XY") add("Y");
    if (mode !== "direct") handle = await run(false);
  } finally { resume(); }
  expect((await handle.waitForTerminal()).status).toBe("completed");
  const ids = mode === "XY" ? ["X","Y"] : ["X"];
  expect(requests).toEqual([[], ids.map(id => "msg-" + id)]);
  expect((await journal.snapshot("r"))!.items.flatMap(i => i.kind === "user_input" && i.metadata?.messages ?
    (i.metadata.messages as Message[]).map(m => m.inputIdentity?.id) : [])).toEqual(ids);
}, 15000);

it("reads only the published original settlement in bounded pages, including after restart", async () => {
  const { fresh, journal, binding, modelPort, home } = await fixture();
  const storage = () => new FileArtifactSpillStore({rootDir:join(home,"output")});
  const spillPort = storage();
  const original = Buffer.from("0123456789".repeat(10000));
  const sha256 = createHash("sha256").update(original).digest("hex");
  const execute = vi.fn(async () => {
    const spillRef = await spillPort.writeSpill({chunks:[original],totalBytes:original.length,sha256});
    return { kind:"completed" as const, content:"output_truncated", spillRef, spillStatus:"spilled" as const,
      totalOutputBytes:original.length, outputTruncated:true, outputSha256:sha256 };
  });
  const engine = createAgentEngine({journal, modelPort, spillPort});
  const result = await (await engine.open("r",{target,input:"go",tools:[{...base, effectClass:"pure_read", execute}]},"i")).waitForTerminal();
  const ref = settlementBlock(result.settlements[0]!).spillRef!;
  expect(ref).toMatchObject({ sha256, totalBytes: original.length });
  const store = storage();
  const fetched = vi.spyOn(store,"readPage");
  const reader = executionAuthority(fresh(), store).readToolOutput!;
  const page = {ref,offset:5,limit:23};
  await expect(reader(binding,{...page,limit:65537})).rejects.toThrow();
  await expect(reader({...binding,inputDigest:"wrong"},page)).rejects.toThrow();
  await expect(reader(binding,{...page,ref:{...ref,callKey:"unrelated"}})).rejects.toThrow();
  expect(fetched).not.toHaveBeenCalled();
  expect(Buffer.from(await reader(binding,page))).toEqual(original.subarray(5,28));
  expect(Buffer.from(await reader(binding,{...page,offset:99990}))).toEqual(original.subarray(99990));
  fetched.mockRejectedValueOnce(Object.assign(Error("expired"),{code:"ENOENT"}));
  await expect(reader(binding,page)).rejects.toThrow("expired");
  expect(execute).toHaveBeenCalledOnce();
  expect((await journal.snapshot("r"))?.terminal?.status).toBe("completed");
});

it("charges a delegated tool's auxiliary requests against the same slice before another child step", async () => {
  let enter!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { enter = resolve; });
  const hold = new Promise<void>(resolve => { release = resolve; });
  let contacts = 0, auxiliary = 0;
  const modelPort: ModelPort = {
    canContinue: () => false, countInputTokensUpperBound: ({ runId }) => runId === "p" ? 3 : 1000,
    async *stream(request) {
      if (request.runId === "p") {
        enter(); await hold;
      } else if (++contacts === 1) {
        yield { type: "tool_call_start", ...id, name: "one" };
        yield { type: "tool_call_delta", ...id, argsFragment: "{}" };
        yield { type: "tool_call_end", ...id };
        yield { type: "turn_end", stopReason: "tool_use", usage: { ...usage, totalInputTokens: 999, uncachedInputTokens: 999, outputTokens: 1 } };
        return;
      }
      yield { type: "turn_end", stopReason: "end_turn", usage };
    },
  };
  let meter: ReturnType<typeof scopedMeter>;
  const engine = createAgentEngine({ modelPort });
  const parent = await engine.open("p", {
    target, input: "p", maxOutputTokens: 2,
    governance: { policyGate: { authorize: context => {
      meter = scopedMeter(context.modelCharges!);
      return { decision: "allow", policyRev: "live" };
    } } },
    tools: [{ ...base, async execute() {
      const light = meteredProviderCall({ meter, defaultMaxOutputTokens: 32, async *call() {
        auxiliary++;
        yield { type: "message_end", stopReason: "end_turn", usage: { inputTokens: 99, outputTokens: 1 } };
      } });
      for await (const frame of light({ model: "light", messages: [{ role: "user", content: [{ type: "text", text: "read" }] }] }))
        expect(frame.type).toBe("message_end");
      return "read";
    } }],
  }, "input");
  try {
    await started;
    const child = await engine.spawnSubRun!("p", { runId: "c", input: "work", budgetSlice: { maxTotalTokens: 2050 } }, "work");
    const result = await child.waitForTerminal();
    expect(result.status).toBe("limit_exceeded");
    expect(result.usage.totalInputTokens + result.usage.outputTokens).toBe(1100);
    expect([contacts, auxiliary]).toEqual([1, 1]);
  } finally { release(); await parent.waitForTerminal(); }
});

it.each(["partial", "error", "billed"])("retains a higher auxiliary reading before another send (%s)", async mode => {
  const journal = new MemoryJournal(), sent: string[] = [];
  const budgetLease = new InMemoryBudgetLease({ maxTotalTokens: 546 });
  const engine = createAgentEngine({ journal, modelPort: {
    canContinue: () => false, countInputTokensUpperBound: () => 3,
    async *stream() { sent.push("main"); yield { type: "turn_end", stopReason: "end_turn", usage }; },
  } });
  const handle = await engine.open("r", { target, input: "task", maxOutputTokens: 10, governance: { budgetLease },
    contextTransform: { id: "window", async beforeModelStep(ctx) {
      const run = meteredProviderCall({ meter: scopedMeter(ctx.modelCharges!), defaultMaxOutputTokens: 10,
        async *call() {
          sent.push("auxiliary");
          if (mode === "error") yield { type: "error", error: Error("interrupted"), attemptUsage: {
            ...usage, totalInputTokens: 545, uncachedInputTokens: 245, cacheReadTokens: 300, outputTokens: 0,
          } };
          else yield { type: "message_end", stopReason: "end_turn", usageAuthoritative: mode === "billed",
            usage: { inputTokens: 545, cacheReadTokens: 300, outputTokens: 0 } };
        } });
      for await (const frame of run({ model: "summary", messages: [] })) expect(frame).toBeDefined();
    } },
  }, "i");
  const result = await handle.waitForTerminal();
  expect(sent).toEqual(["auxiliary"]);
  expect(result.status).toBe("limit_exceeded");
  expect(result.usage).toMatchObject({ totalInputTokens: 545, cacheReadTokens: 300, authoritative: mode === "billed" });
  const [bill] = Object.values((await journal.snapshot("r"))!.budgetIntents!);
  expect(mode === "billed" ? bill!.actualTokens : bill!.reservedTokens).toBe(545);
  expect(!!bill!.conservativeSettled).toBe(mode !== "billed");
});

it.each([false, true])("a delegated model enters and pays the original scope once, denied=%s", async denied => {
  const sent: string[] = [];
  const port: ModelPort = {
    canContinue: () => false, countInputTokensUpperBound: () => 3,
    async *stream({ runId }) { sent.push(runId); yield { type: "turn_end", stopReason: "end_turn", usage }; },
  };
  const budgetLease = new InMemoryBudgetLease({ maxTotalTokens: 7 });
  const engine = createAgentEngine({ modelPort: port });
  let checks = 0;
  const parent = await engine.open("parent", { target, input: "task", maxOutputTokens: 2, governance: { budgetLease },
    contextTransform: { id: "work", async beforeModelStep(ctx) {
      const meter = scopedMeter(ctx.modelCharges!, async () => () => {
        checks++;
        if (denied) throw Error("withdrawn");
      });
      const child = await createAgentEngine({ modelPort: port }).open("child", {
        target, input: "work", maxOutputTokens: 2, governance: { budgetLease: assignmentBudget({ modelCallResourceMeter: meter }) },
      }, "work");
      await child.waitForTerminal();
    } },
  }, "i");
  const result = await parent.waitForTerminal();
  expect(checks).toBe(1);
  expect(sent).toEqual([denied ? "parent" : "child"]);
  expect(result.status).toBe(denied ? "completed" : "limit_exceeded");
  expect(budgetLease.snapshot()).toMatchObject({ consumedTokens: 5, reservedPendingTokens: 0 });
});

it.each([false, true, "resolved", "pending"] as const)("recovers an exposed auxiliary attempt after compaction without inventing a turn, cancel=%s", async cancel => {
  const { journal, fresh } = await fixture();
  let start!: () => void, done!: () => void;
  const entered = new Promise<void>(resolve => { start = resolve; });
  const wait = new Promise<void>(resolve => { done = resolve; });
  let release!: () => void;
  const payment = new Promise<void>(resolve => { release = resolve; });
  const sent: string[] = [], paid: string[] = [];
  const account = new InMemoryBudgetLease({ maxTotalTokens: 800 });
  const lease: BudgetLease = {
    authorityId: "account", snapshot: () => account.snapshot(),
    reserve: r => account.reserve(r), releaseUndelivered: id => account.releaseUndelivered(id),
    settle: r => {
      paid.push(r.attemptId);
      if (cancel === "pending") return payment.then(() => account.settle(r));
      account.settle(r);
      if (cancel === "resolved") return Promise.resolve();
    },
  };
  const governance = { budgetLease: lease };
  const modelPort: ModelPort = {
    canContinue: () => false, countInputTokensUpperBound: () => 3,
    async *stream({ attemptId }) { sent.push(attemptId); yield { type: "turn_end", stopReason: "end_turn", usage }; },
  };
  const h = await createAgentEngine({ journal, modelPort }).open("r", { target, input: "task", maxOutputTokens: 2, governance,
    contextTransform: { id: "window", async beforeModelStep(ctx) {
      const call = await ctx.modelCharges!.reserve({ estimatedInputTokens: 9, effectiveMaxOutputTokens: 2 });
      await call.enter(async () => { start(); await wait; });
      await call.finish(usage);
    } },
  }, "i");
  void h.waitForTerminal().catch(() => undefined);
  try {
    await entered;
    const [attempt] = Object.keys((await journal.snapshot("r"))!.budgetIntents!);
    await journal.compactRun("r");
    const peer = createAgentEngine({ journal: fresh(), modelPort });
    if (cancel) await peer.submit("r", "stop", { type: "cancel" });
    const terminal = await (await peer.resume("r", { governance })).waitForTerminal();
    if (cancel === "pending") {
      expect((await journal.snapshot("r"))!.budgetIntents![attempt!]!.paymentPending).toBe(true);
      release();
      await vi.waitFor(async () => expect((await journal.snapshot("r"))!.budgetIntents![attempt!]?.paymentPending)
        .toBeUndefined(), { timeout: 3000 });
      expect((await journal.snapshot("r"))!.terminal).toEqual(terminal);
    }
    const bill = (await journal.snapshot("r"))!.budgetIntents![attempt!]!;
    expect(bill).toMatchObject({ reservedTokens: 11, conservativeSettled: true });
    expect(bill.reconcileDeadlineMs).toBeGreaterThan(Date.now());
    expect(paid).toEqual([attempt, ...sent]);
    expect(account.snapshot()).toMatchObject({ consumedTokens: cancel ? 0 : 5, reservedPendingTokens: 11 });
    expect(sent).toHaveLength(cancel ? 0 : 1);
    expect(terminal.usage.authoritative).toBe(false);
    expect(terminal.status).toBe(cancel ? "cancelled" : "completed");
  } finally { release(); done(); }
});

it.each(["denied", "lost", "blocked"])("distinguishes a refused reservation from uncertain delivery on reattachment (%s)", async mode => {
  const { journal, fresh, binding, modelPort, requests } = await fixture();
  const withdrawn: string[] = [];
  let available = false;
  const account = { assignmentId: "old", modelCallResourceMeter: {
    async reserve() {
      if (mode === "denied") throw new TypeError("Resource commitments calls exceeds budget");
      throw Error("lost grant");
    },
    async consume(bill: { usageId: string; tokens: number }) {
      if (!available) {
        if (mode === "blocked") return new Promise<void>(() => {});
        throw Error("payer down");
      }
      withdrawn.push(bill.usageId);
    },
  } };
  const h = await createAgentEngine({ journal, modelPort }).open("r", { target, input: "task",
    governance: { budgetLease: assignmentBudget(account) },
  }, "i");
  const result = await h.waitForTerminal();
  expect(requests).toHaveLength(0);
  expect(result.status).toBe(mode === "denied" ? "limit_exceeded" : "failed");
  await journal.compactRun("r");
  const cold = executionAuthority(fresh());
  const ids = await cold.unpaidAttempts!(binding);
  expect(ids).toHaveLength(mode === "denied" ? 0 : 1);
  if (ids.length) await expect(cold.cancelAndCheck!(binding, async () => account)).rejects.toThrow();
  available = true;
  for (let i = 0; i < 2; i++) expect(await cold.cancelAndCheck!(binding, async () => account)).toBe(true);
  expect(withdrawn).toEqual(ids.map(id => "usage:old:model:" + id));
  expect(await cold.unpaidAttempts!(binding)).toEqual([]);
  expect((await journal.snapshot("r"))?.terminal).toEqual(result);
});

it.each(["normal", "before", "after"])("reattaches a sealed unpaid assignment to its original payer before allowing finalization (%s)", async cut => {
  const { journal, fresh, binding } = await fixture();
  const charges: string[] = [], sent: string[] = [];
  let available = false;
  const account = {
    assignmentId: "old", modelCallResourceMeter: {
      async reserve() { return { usageId: "accepted" }; },
      async consume(bill: { usageId: string; tokens: number }) {
        if (!available) throw new Error("payer unavailable");
        charges.push(bill.usageId + ":" + bill.tokens);
      },
    },
  };
  const modelPort: ModelPort = {
    canContinue: () => false, countInputTokensUpperBound: () => 9,
    async *stream({ attemptId }) {
      sent.push(attemptId);
      yield { type: "turn_end", stopReason: "end_turn", usage: { ...usage, authoritative: true } };
    },
  };
  const engine = createAgentEngine({ modelPort, journal });
  const h = await engine.open("r", { target, input: "text", maxOutputTokens: 2,
    governance: { budgetLease: assignmentBudget(account) } }, "i");
  const original = await h.waitForTerminal();
  expect(sent).toHaveLength(1);
  expect((await journal.snapshot("r"))?.budgetIntents?.[sent[0]!]?.paymentPending).toBe(true);
  await journal.compactRun("r");
  const port = fresh(), append = port.append.bind(port);
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  let receipts = 0;
  port.append = async (...args) => {
    if (!args[3].some(e => e.kind === "budget_intent" && e.status === "settled")) return append(...args);
    receipts++;
    if (cut === "before") await promise;
    const reply = await append(...args);
    if (cut === "after") await promise;
    return reply;
  };
  const cold = executionAuthority(port);
  expect(await cold.unpaidAttempts!(binding)).toEqual(sent);
  await expect(cold.cancelAndCheck!(binding, async () => account)).rejects.toThrow();
  available = true;
  try {
    const finalization = cold.cancelAndCheck!(binding, async () => account);
    if (cut === "before") {
      await expect(finalization).rejects.toThrow();
      expect(await cold.unpaidAttempts!(binding)).toEqual(sent);
    } else expect(await finalization).toBe(true);
    expect(receipts).toBe(1);
  } finally { release(); }
  await vi.waitFor(async () => expect(await cold.unpaidAttempts!(binding)).toEqual([]), { timeout: 2000 });
  expect(await cold.cancelAndCheck!(binding, async () => account)).toBe(true);
  expect(await cold.unpaidAttempts!(binding)).toEqual([]);
  expect(charges).toEqual(["usage:old:model:" + sent[0] + ":5"]);
  expect((await journal.snapshot("r"))?.terminal).toEqual(original);
  expect(sent).toHaveLength(1);
}, 12000);
