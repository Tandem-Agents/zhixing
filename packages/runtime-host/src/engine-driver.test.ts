import { createHash } from "node:crypto";
import { createTempDir } from "@zhixing-ai/test-utils";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  createAgentEngine, DefaultPolicyGate, emptyNormalizedUsage, FileArtifactSpillStore,
  FileTransactionalJournal, MemoryJournal, type JournalPort, type ModelPort, type ModelStreamFrame, type EngineToolSpec,
} from "@zhixing-ai/agent-engine/durable";
import type { Message, RunInputPort } from "@zhixing-ai/core/types";
import { bindInput } from "./engine-input.js";
import { digest, settlementBlock } from "./engine-transcript.js";
import { executionAuthority } from "./engine-driver.js";
import { bindTools } from "./host-tools.js";
import { ConfirmationBroker } from "@zhixing-ai/core/confirmation";
import { BoundaryRegistry, SecurityPipeline } from "@zhixing-ai/core/security";
import { emptyDeviceCapacityBudget } from "@zhixing-ai/core/resources";
import { createToolSecurity } from "@zhixing-ai/orchestrator/security";
import { governToolExecution } from "@zhixing-ai/orchestrator/runtime";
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

it.each([false, true])("routes verified stop evidence to the actual foreground dispatch, child=%s", async child => {
  const { fresh, journal, binding } = await fixture();
  const starts: { id: string; key: string }[] = [];
  const seen = new Set<string>();
  const modelPort: ModelPort = {
    canContinue: () => false,
    async *stream({ runId }) {
      if (seen.has(runId)) return yield { type: "turn_end", stopReason: "end_turn", usage };
      seen.add(runId);
      yield { type: "tool_call_start", ...id, name: child && runId === binding.runId ? "delegate" : "save" };
      yield { type: "tool_call_delta", ...id, argsFragment: "{}" };
      yield { type: "tool_call_end", ...id };
      yield { type: "turn_end", stopReason: "tool_use", usage };
    },
  };
  const tools: EngineToolSpec[] = [
    { ...base, name: "delegate", executionMode: "foreground",
      async execute() { return { kind: "delegate", input: "child", allowedTools: ["save"] }; } },
    { ...base, name: "save", async execute(_, ctx) {
      starts.push({ id: ctx.runId, key: ctx.callKey });
      throw new Error("lost response");
    } },
  ];
  const engine = createAgentEngine({ journal, modelPort });
  const h = await engine.open(binding.runId, { target, input: "save", tools, limits: { deadlineMs: 8000 } }, binding.inputDigest);
  const end = await h.waitForTerminal();
  expect(end.status).toBe("uncertain");
  expect(starts).toHaveLength(1);
  const owner = starts[0]!;
  expect(owner.id !== binding.runId).toBe(child);
  expect(end.unconfirmedEffects[0]?.callKey).toBe(owner.key);
  const authority = executionAuthority(fresh());
  const proof = "sha256:" + "0".repeat(64);
  await expect(authority.verifyWriterStop!({ ...binding, inputDigest: "other" }, proof)).rejects.toThrow();
  expect(await journal.isWriterVerifiedTerminated(owner.id, owner.key)).toBe(false);
  await authority.verifyWriterStop!(binding, proof);
  await authority.verifyWriterStop!(binding, proof);
  expect(await journal.isWriterVerifiedTerminated(owner.id, owner.key)).toBe(true);
  expect(await journal.listUnverifiedWritersInDomain("test")).toHaveLength(0);
  expect((await journal.snapshot(binding.runId))?.terminal).toEqual(end);
}, 15000);

it.each(["cancel", "denied-in-executor", "denied-in-engine", "late-denial", "late-approval"] as const)(
  "reclaims a parked approval through its owner once: %s", async mode => {
    const { fresh, journal, modelPort, binding, requests } = await fixture();
    const execute = vi.fn(async () => "forbidden");
    const tools = [{ ...base, execute }];
    const governance = { policyGate: new DefaultPolicyGate({allowedTools: ["one"], approvalRequiredTools: ["one"]}) };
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
      const readApproval = vi.fn(async () => mode === "late-approval" ? {approved:true} : denial);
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
            reason:mode === "late-approval" ? "expired" : denial.reason });
      }
      const terminal = await (await next.resume("r", {tools,governance})).waitForTerminal();
      expect(terminal.settlements.map(item => item.status)).toEqual(["denied"]);
      expect(terminal.settlements[0]?.content).toEqual([{type:"text",
        text:mode === "late-approval" ? "expired" : denial.reason}]);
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
