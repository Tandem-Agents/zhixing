import { createTempDir } from "@zhixing-ai/test-utils";
import { expect, it } from "vitest";
import {
  createAgentEngine, DurableRecoveryOrchestrator, FileTransactionalJournal, MemoryJournal,
  ResourceLockCoordinator, resumeDurableCheckpoint, WriterLivenessTracker,
  type EngineToolSpec, type JournalRecord, type ModelPort, type PolicyGate,
} from "../durable.js";
import { createCodeModeOrchestrationStrategy } from "../strategies.js";

const target = { provider: "fixture", endpoint: "local", authDomain: "test", protocol: "openai-responses", model: "m" };
const allow = { decision: "allow", policyRev: "1" } as const;
const base = { schema: { type: "object" }, version: "1", effectClass: "external", conflictDomain: "report",
  resolveResources: () => ["report:A"] } as const;
const approve = { type: "approval_decision", requestId: "ticket", approved: true } as const;
const gate: PolicyGate = {
  authorityId: "rules",
  authorize: ctx => ctx.toolName !== "save" ? allow : {
    decision: "require_approval", policyRev: "1", ticket: {
      requestId: "ticket", toolName: ctx.toolName, toolVersion: ctx.toolVersion, effectClass: ctx.effectClass,
      argsDigest: ctx.argsDigest, targetResources: ctx.targetResources,
      requiresCrossRestartDurability: false, deadlineMs: Date.now() + 60_000,
    },
  },
  reauthorizeOnAcquire: () => allow,
};

function model(name: string, args = {}) {
  const views: string[][] = [];
  const modelPort: ModelPort = {
    canContinue: () => false,
    async *stream(req) {
      views.push(req.messages.flatMap(m => m.blocks.map(b => b.type)));
      if (views.length === 1) {
        const id = { sourceIndex: 0, providerCallId: "p" };
        yield { type: "tool_call_start", ...id, name };
        yield { type: "tool_call_delta", ...id, argsFragment: JSON.stringify(args) };
        yield { type: "tool_call_end", ...id };
        yield { type: "turn_end", stopReason: "tool_use" };
      } else {
        yield { type: "text_delta", text: "done" };
        yield { type: "turn_end", stopReason: "end_turn" };
      }
    },
  };
  return { modelPort, views };
}

it.each(["snapshot", "lookup", "unstarted"])("checks the last termination binding before replay (%s)", async evidence => {
  const journal = new MemoryJournal(), lockCoordinator = new ResourceLockCoordinator(), writers = new WriterLivenessTracker();
  const opening = await journal.openRun({ runId: "r", inputId: "i", writerEpoch: 1, payloadDigest: "p" });
  const starts: string[] = [];
  const tools = ["work", "stop"].map<EngineToolSpec>(name => ({
    ...base, name, resolveResources: () => ["report:" + name], supportsIdempotentReplay: true,
    async reconcile() { return { state: name === "stop" && evidence === "lookup" ? "committed" : "not_started", writerStopped: true }; },
    async execute() { starts.push(name); return "done"; },
  }));
  const entries = tools.map<JournalRecord["entry"]>(({ name }, sourceIndex) => ({
    kind: "dispatch_intent", callKey: name, providerCallId: name, sourceIndex, toolName: name, toolVersion: "1",
    args: {}, argsDigest: "d", effectClass: "external", effectIdempotencyKey: name, dispatchPermit: name,
    targetResources: ["report:" + name], conflictDomain: "report", effectOutcome: "pending",
    writerLiveness: "alive", terminateAfterCall: name === "stop",
  }));
  if (evidence === "snapshot") entries.push({
    kind: "writer_state_update", callKey: "stop", effectOutcome: "failed", writerLiveness: "terminated_verified",
    settledSnapshot: { kind: "tool_settlement", seq: 1, callKey: "stop", toolName: "stop", providerCallId: "stop",
      status: "error", content: [], isError: true, executionStarted: true, triggeredTerminateAfterCall: true, terminateCallFailed: true },
  });
  await journal.append("r", opening.version, 1, entries);
  const orchestrator = new DurableRecoveryOrchestrator(journal, lockCoordinator, writers);
  const reconstructed = (await orchestrator.reconstructRunState("r"))!;
  let seq = 1;
  const result = await resumeDurableCheckpoint({
    runId: "r", writerEpoch: 1, reconstructed, lockCoordinator, orchestrator, writerLivenessGuard: writers.forRun("r"),
    catalogByName: new Map(tools.map(t => [t.name, t])), policyGate: { authorize: () => allow },
    abortSignal: new AbortController().signal, isCancelAccepted: () => false, isDeadlineExceeded: () => false,
    isToolRevoked: () => false, nextSeq: () => ++seq, commitDispatchIntent: async () => { throw new Error("unexpected new intent"); },
  });
  expect(starts).toEqual(evidence === "unstarted" ? ["work", "stop"] : []);
  expect(result).toMatchObject({ kind: "turn", outcome: {
    terminateAfterCallTriggered: true, terminateCallFailed: evidence === "snapshot",
    settlements: [{ toolName: "work", status: evidence === "unstarted" ? "ok" : "cancelled" }, { toolName: "stop" }],
  } });
});

async function waitForPark(engine: ReturnType<typeof createAgentEngine>, id: string, cursor = 0) {
  for await (const row of engine.observe("r", cursor)) {
    if (row.event.type !== "run_parked") continue;
    expect(row.event.requestIdOrJobId).toBe(id);
    return row.cursor;
  }
  throw Error("Run ended before parking for " + id);
}

it.each(["hot", "resumed"])("permits only a disjoint observation after an unknown write (%s)", async stage => {
  const journal = new FileTransactionalJournal({ rootDir: await createTempDir("r83-effects") });
  const ran: string[] = [];
  const tools = ["save", "same", "other", "readSame", "readOther"].map<EngineToolSpec>(name => ({
    ...base, name, effectClass: name.startsWith("read") ? "pure_read" : "external",
    resolveResources: () => [name.toLowerCase().endsWith("other") ? "report:B" : "report:A"],
    async execute() {
      ran.push(name);
      if (name === "save") throw Object.assign(new Error("unknown"), { writerStopped: true, noExternalJob: true });
      return "ok";
    },
  }));
  const { modelPort } = model("run_tool_batch", { calls: tools.map(t => ({ name: t.name, args: {} })) });
  const policyGate: PolicyGate = stage === "resumed" ? gate : { authorize: () => allow };
  const spec = { tools, governance: { policyGate }, toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate }) };
  const engine = createAgentEngine({ journal, modelPort, autoResumeParked: false });
  let run = await engine.open("r", { target, input: "go", ...spec }, "i");
  if (stage === "resumed") {
    await waitForPark(engine, approve.requestId);
    await engine.submit("r", "yes", approve);
    run = await engine.resume("r", spec);
  }
  const terminal = await run.waitForTerminal();
  expect(terminal.status).toBe("uncertain");
  expect(terminal.unconfirmedEffects.map(u => u.toolName)).toEqual(["save"]);
  expect(ran).toEqual(["save", "readOther"]);
  const leaves = (await run.getSnapshot())!.facts.flatMap(f => f.type === "tool_settled" && f.settlement.nested ? [f.settlement] : []);
  expect(leaves.map(s => s.notStartedReason ?? s.status)).toEqual([
    "uncertain", "predecessor_uncertain", "predecessor_uncertain", "predecessor_uncertain", "ok",
  ]);
}, 10_000);

it("keeps the pending ticket and pairs it exactly once on shared-memory takeover", async () => {
  const journal = new MemoryJournal(), { modelPort, views } = model("save");
  const create = () => createAgentEngine({ journal, modelPort, autoResumeParked: false });
  let executions = 0;
  const tools: EngineToolSpec[] = [{ ...base, name: "save", async execute() { executions++; return "ok"; } }];
  const spec = { tools, governance: { policyGate: gate } };
  await create().open("r", { target, input: "go", ...spec }, "i");
  await expect.poll(async () => (await journal.snapshot("r"))?.facts.some(f => f.type === "run_parked")).toBe(true);
  const peer = create();
  await peer.resume("r", spec);
  await expect.poll(async () => (await journal.snapshot("r"))?.parked).toBe(true);
  expect([executions, views.length]).toEqual([0, 1]);
  await peer.submit("r", "yes", approve);
  const terminal = await (await peer.resume("r", spec)).waitForTerminal();
  expect(terminal.settlements).toMatchObject([{ toolName: "save", status: "ok" }]);
  expect(executions).toBe(1);
  expect(views[1]?.filter(b => b === "tool_call" || b === "tool_result")).toEqual(["tool_call", "tool_result"]);
});

it.each(["declared", "unexpected"])("never reports a parked nested job as cancelled (%s)", async mode => {
  const journal = new FileTransactionalJournal({ rootDir: await createTempDir("r83-child") });
  const { modelPort } = model("parent");
  let starts = 0, reply = "";
  const tools: EngineToolSpec[] = [
    { ...base, name: "parent", async execute(_, ctx) {
      reply = (await ctx.invokeNestedTool!("job", {})).status;
      return "done";
    } },
    { ...base, name: "job", executionMode: mode === "declared" ? "background_job" : "inline",
      resolveResources: () => ["report:B"], async execute(_, ctx) {
        starts++;
        return { kind: "accepted", jobId: "j", targetResources: ["report:B"], ownerEpoch: ctx.writerEpoch,
          deadlineMs: Date.now() + 60_000, controlHandle: { async cancel() { return { writerStopped: true }; } } };
      } },
  ];
  const engine = createAgentEngine({ journal, modelPort, autoResumeParked: false });
  const result = await (await engine.open("r", { target, input: "go", tools }, "i")).waitForTerminal();
  expect([starts, reply, result.status]).toEqual(mode === "declared" ? [0, "denied", "completed"] : [1, "uncertain", "uncertain"]);
  expect(await journal.listUnverifiedWritersInDomain("*")).toHaveLength(0);
}, 10_000);

it("does not renew a job lease when a queued note wakes it", async () => {
  const journal = new FileTransactionalJournal({ rootDir: await createTempDir("r83-job") });
  const { modelPort } = model("job");
  let starts = 0, checks = 0;
  const tools: EngineToolSpec[] = [{ ...base, name: "job", executionMode: "background_job",
    async execute(_, ctx) {
      starts++;
      return { kind: "accepted", jobId: "j", ownerEpoch: ctx.writerEpoch, deadlineMs: Date.now() + 25_000,
        targetResources: ["report:A"] };
    },
    async reconcile() { checks++; return { state: "running", writerStopped: false, jobId: "j" }; },
  }];
  const engine = createAgentEngine({ journal, modelPort, autoResumeParked: false });
  await engine.open("r", { target, input: "go", tools }, "i");
  const cursor = await waitForPark(engine, "j");
  const original = (await journal.getParkedState("r"))!.pendingExternalJobs[0]!;
  await engine.submit("r", "note", { type: "append_input", parts: [{ type: "text", text: "note" }] });
  await engine.resume("r", { tools });
  await waitForPark(engine, "j", cursor);
  expect(checks).toBeGreaterThan(0);
  expect((await journal.getParkedState("r"))!.pendingExternalJobs).toEqual([original]);
  await engine.submit("r", "result", { type: "external_job_result", jobId: "j", callKey: original.callKey,
    outcome: { kind: "completed", content: "done" }, writerStopped: true });
  expect((await (await engine.resume("r", { tools })).waitForTerminal()).status).toBe("completed");
  expect(starts).toBe(1);
}, 10_000);
