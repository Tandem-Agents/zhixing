import { expect, it, vi } from "vitest";
import { createTempDir } from "@zhixing-ai/test-utils";
import {
  createAgentEngine, DefaultPolicyGate, FileTransactionalJournal, ResourceLockCoordinator,
  type EngineToolSpec, type ModelPort, type ModelStreamFrame,
} from "../durable.js";

const target = { provider: "local", model: "m", protocol: "test", endpoint: "local", authDomain: "test" };
const schema = { type: "object", properties: { op: { type: "string" } }, required: ["op"] } as const;
const base = { name: "manage", conflictDomain: "records", schema, effectClass: "external",
  operations: { argument: "op", pureReads: ["inspect"], ownerSerialized: ["launch"] } } as const;
function* call(op: string, name = "manage", sourceIndex = 0): Generator<ModelStreamFrame> {
  const id = { sourceIndex, providerCallId: "call-" + sourceIndex };
  yield { type: "tool_call_start", ...id, name };
  yield { type: "tool_call_delta", ...id, argsFragment: JSON.stringify({ op }) };
  yield { type: "tool_call_end", ...id };
}

it.each(["same", "changed", "edited"])("binds the reviewed operation across approval, compaction and a new driver (%s)", async mode => {
  const rootDir = await createTempDir("operation-approval");
  const execute = vi.fn(async () => "done");
  const tools: EngineToolSpec[] = [{ ...base, execute }];
  const modelPort = oneTurn(["manage", "inspect"]);
  const governance = { policyGate: new DefaultPolicyGate({ allowedTools: ["manage"], approvalRequiredTools: ["manage"] }) };
  const journal = new FileTransactionalJournal({ rootDir });
  const owner = createAgentEngine({ modelPort, journal, autoResumeParked: false });
  const handle = await owner.open("r", { target, input: "go", governance, tools }, "entry");
  for await (const { event } of owner.observe(handle)) {
    if (event.type === "run_parked" || event.type === "run_terminal") break;
  }
  const parked = await journal.getParkedState("r");
  const { ticket } = parked!.pendingApprovals[0]!;
  expect(ticket.effectClass).toBe("pure_read");
  expect(execute).not.toHaveBeenCalled();
  await journal.compactRun("r");
  const peer = createAgentEngine({ modelPort, journal: new FileTransactionalJournal({ rootDir }), autoResumeParked: false });
  await peer.submit("r", "approve", { type: "approval_decision", requestId: ticket.requestId,
    approved: true, ...(mode === "edited" && { editedArgs: { op: "delete" } }) });
  const replacement = mode === "changed"
    ? [{ ...base, operations: { argument: "op", pureReads: ["delete"] }, execute }] : tools;
  const terminal = await (await peer.resume("r", { tools: replacement, governance })).waitForTerminal();
  expect(execute).toHaveBeenCalledTimes(mode === "same" ? 1 : 0);
  expect(terminal.settlements[0]?.status).toBe(mode === "same" ? "ok" : "denied");
  expect(terminal.unconfirmedEffects).toEqual([]);
}, 15000);

it("uses the same validated operation for a nested read, a refused write, and an undeclared fallback", async () => {
  const starts: string[] = [], results: string[] = [];
  const tools: EngineToolSpec[] = [
    { ...base, execute: async args => { starts.push(String(args.op)); return "read"; } },
    { name: "parent", schema, effectClass: "pure_read", conflictDomain: "parent", async execute(_, ctx) {
      for (const op of ["inspect", "delete", "launch", "other"]) {
        const settled = await ctx.invokeNestedTool!("manage", { op });
        results.push(settled.status);
      }
      return "done";
    } },
  ];
  let step = 0;
  const modelPort: ModelPort = { canContinue: () => false, async *stream() {
    if (!step++) { yield* call("inspect", "parent"); yield { type: "turn_end", stopReason: "tool_use" }; }
    else yield { type: "turn_end", stopReason: "end_turn" };
  } };
  const handle = await createAgentEngine({ modelPort }).open("r", { target, tools, input: "go" }, "entry");
  expect((await handle.waitForTerminal()).status).toBe("completed");
  expect(results).toEqual(["ok", "denied", "denied", "denied"]);
  expect(starts).toEqual(["inspect"]);
});

function oneTurn(...calls: [string, string][]): ModelPort {
  let step = 0;
  return { canContinue: () => false, async *stream() {
    if (step++) return yield { type: "turn_end", stopReason: "end_turn" };
    for (const [index, [name, op]] of calls.entries()) yield* call(op, name, index);
    yield { type: "turn_end", stopReason: "tool_use" };
  } };
}

it.each(["memory", "file", "global", "owner-parent"])("shares one slot with a nested operation and preserves the actual writer's domain (%s)", async mode => {
  const rootDir = await createTempDir("nested-owner");
  const starts: string[] = [], results: string[] = [];
  const ownerParent = mode === "owner-parent" || mode === "global";
  const tools: EngineToolSpec[] = [
    { ...base, ...(mode === "global" && { conflictDomain: "*" }), async execute(args) {
      starts.push(String(args.op));
      throw Error("lost response");
    } },
    { ...base, name: "other", conflictDomain: "other", async execute(args) {
      starts.push(String(args.op)); return "snapshot";
    } },
    { ...base, name: "parent", conflictDomain: "parent", async execute(_, ctx) {
      for (const [name, op] of [["manage", "launch"], ["manage", "inspect"], ["other", "inspect"], ["other", "save"]] as const) {
        const result = await ctx.invokeNestedTool!(name, { op });
        results.push(result.notStartedReason ?? result.status);
      }
      return "done";
    } },
  ];
  const modelPort = oneTurn(["parent", ownerParent ? "launch" : "save"]);
  const journal = mode === "file" || mode === "owner-parent" ? new FileTransactionalJournal({ rootDir }) : undefined;
  const handle = await createAgentEngine({ modelPort, journal }).open("r",
    { target, tools, input: "go", limits: { maxConcurrentTools: 1, deadlineMs: 8000 } }, "i");
  const terminal = await handle.waitForTerminal();
  const blocked = "predecessor_uncertain";
  expect(results).toEqual(["uncertain", blocked, mode === "global" ? blocked : "ok", blocked]);
  expect(starts).toEqual(mode === "global" ? ["launch"] : ["launch", "inspect"]);
  expect(terminal.status).toBe("uncertain");
  expect(terminal.unconfirmedEffects).toMatchObject([{ toolName: "manage",
    targetResources: [mode === "global" ? "domain:*:*" : "domain:records:*"] }]);
}, 12000);

it.each(["approve", "revoke", "cancel"])("keeps an independent approval after a lost owner receipt across compaction (%s)", async mode => {
  const rootDir = await createTempDir("park-owner");
  const launch = vi.fn(async () => { throw Error("lost response"); });
  const inspect = vi.fn(async () => "snapshot");
  const tools: EngineToolSpec[] = [{ ...base, execute: launch },
    { ...base, name: "other", conflictDomain: "other", execute: inspect }];
  const modelPort = oneTurn(["manage", "launch"], ["other", "inspect"]);
  const journal = new FileTransactionalJournal({ rootDir });
  const governance = { policyGate: new DefaultPolicyGate({ allowedTools: ["manage", "other"], approvalRequiredTools: ["other"] }) };
  const engine = createAgentEngine({ modelPort, journal, autoResumeParked: false });
  const handle = await engine.open("r", { target, tools, governance, input: "go" }, "i");
  for await (const { event } of engine.observe(handle)) {
    if (event.type === "run_parked" || event.type === "run_terminal") break;
  }
  const parked = await journal.getParkedState("r");
  expect(parked?.pendingApprovals.map(r => r.toolName)).toEqual(["other"]);
  expect(launch).toHaveBeenCalledTimes(1);
  expect(inspect).not.toHaveBeenCalled();
  await journal.compactRun("r");
  const peer = createAgentEngine({ modelPort, journal: new FileTransactionalJournal({ rootDir }), autoResumeParked: false });
  await peer.submit("r", "control", mode === "cancel" ? { type: "cancel" } :
    mode === "revoke" ? { type: "revoke_permission", toolName: "other" } :
    { type: "approval_decision", requestId: parked!.pendingApprovals[0]!.ticket.requestId, approved: true });
  const end = await (await peer.resume("r", { tools, governance })).waitForTerminal();
  expect(launch).toHaveBeenCalledTimes(1);
  expect(inspect).toHaveBeenCalledTimes(mode === "approve" ? 1 : 0);
  expect(end.status).toBe("uncertain");
  expect(end.cancelAccepted).toBe(mode === "cancel");
  expect(end.unconfirmedEffects).toMatchObject([{ toolName: "manage", targetResources: ["domain:records:*"] }]);
  expect(end.settlements.map(row => row.toolName)).toEqual(["manage", "other"]);
}, 15000);

it.each(["unknown", "replay", "cancel", "new resolver"])("reconciles the original owner's intent without taking its local domain lock (%s)", async mode => {
  const rootDir = await createTempDir("owner-claim");
  const journal = new FileTransactionalJournal({ rootDir });
  const lockCoordinator = new ResourceLockCoordinator();
  const hold = await lockCoordinator.acquire(["records:busy"], "write");
  const modelPort = oneTurn(["manage", "launch"]);
  const starts: string[] = [], queries: string[] = [];
  let release!: () => void;
  const pending = new Promise<void>(done => { release = done; });
  const original: EngineToolSpec = {
    ...base, supportsIdempotentReplay: mode !== "unknown",
    async execute(_, ctx) { starts.push(ctx.effectIdempotencyKey); await pending; throw Error("missing response"); },
  };
  const before = createAgentEngine({ modelPort, journal, lockCoordinator });
  const active = await before.open("r", { target, tools: [original], input: "go", limits: { deadlineMs: 9000 } }, "i");
  const stopped = active.waitForTerminal().catch(() => undefined);
  try {
    await vi.waitFor(() => expect(starts).toHaveLength(1), { timeout: 4000 });
    await journal.compactRun("r");
    const fresh = new FileTransactionalJournal({ rootDir });
    const peer = createAgentEngine({ modelPort, journal: fresh, lockCoordinator });
    const replacement: EngineToolSpec = {
      ...original, ...(mode === "new resolver" && { resolveResources: () => [] }),
      async reconcile(key) {
        queries.push(key);
        if (mode === "cancel") await peer.submit("r", "cancel", { type: "cancel" });
        return { state: "unknown" };
      },
      async execute(_, ctx) { starts.push(ctx.effectIdempotencyKey); return "confirmed"; },
    };
    const end = await (await peer.resume("r", { tools: [replacement] })).waitForTerminal();
    const key = end.settlements[0]!.callKey;
    expect(queries).toEqual(mode === "new resolver" ? [] : [key]);
    expect(starts).toHaveLength(mode === "replay" ? 2 : 1);
    expect(new Set(starts).size).toBe(1);
    expect(end.cancelAccepted).toBe(mode === "cancel");
    expect(end.status).toBe(mode === "replay" ? "completed" : "uncertain");
    const issued = (await fresh.snapshot("r", { checkpoint: true }))!.checkpoint!.intentStates[key]!;
    expect(issued).toMatchObject({ targetResources: ["domain:records:*"], effectIdempotencyKey: starts[0] });
    expect(issued.recoveryAttemptCount).toBe(mode === "replay" ? 1 : 0);
    if (mode !== "replay") expect(end.unconfirmedEffects).toMatchObject([{ callKey: key, targetResources: ["domain:records:*"] }]);
  } finally { hold.release(); release(); await stopped; }
}, 15000);

it("retains concrete locks and the default wildcard even for a declared owner-serialized operation", async () => {
  const lockCoordinator = new ResourceLockCoordinator();
  const lock = await lockCoordinator.acquire(["records:a"], "write");
  const invoked: string[] = [];
  const tools: EngineToolSpec[] = [
    { ...base, resolveResources: () => ["records:a"], execute: async () => { invoked.push("concrete"); return ""; } },
    { ...base, name: "empty", resolveResources: () => [], execute: async () => { invoked.push("empty"); return ""; } },
    { ...base, name: "unknown", conflictDomain: undefined, execute: async () => { invoked.push("unknown"); return ""; } },
  ];
  const modelPort = oneTurn(["manage", "launch"], ["empty", "launch"], ["unknown", "launch"]);
  const attempted = vi.spyOn(lockCoordinator, "acquire");
  const handle = await createAgentEngine({ modelPort, lockCoordinator }).open("r", { target, tools, input: "go" }, "entry");
  try {
    await vi.waitFor(() => expect(attempted).toHaveBeenCalled());
    expect(invoked).toEqual([]);
  } finally { lock.release(); }
  expect((await handle.waitForTerminal()).status).toBe("completed");
  expect(invoked).toEqual(["concrete", "empty", "unknown"]);
  expect(attempted.mock.calls.map(args => args[0])).toEqual([["records:a"], ["domain:records:*"], ["domain:*:*"]]);
});
