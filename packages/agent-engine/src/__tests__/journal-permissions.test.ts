import { createTempDir } from "@zhixing-ai/test-utils";
import { expect, it, vi } from "vitest";
import {
  createAgentEngine, DefaultPolicyGate, FileTransactionalJournal, InMemoryBudgetLease, MemoryJournal, serializeRunSpecHeader,
  type EngineToolSpec, type JournalPort, type JournalRunSnapshot, type ModelPort,
} from "../durable.js";

const spec = { target: { provider: "test", endpoint: "local", authDomain: "test", model: "m", protocol: "openai-responses" },
  input: "go", limits: { deadlineMs: 30000 } };
const tool = { name: "work", version: "1", schema: { type: "object" }, effectClass: "stateful_local",
  conflictDomain: "test", resolveResources: () => ["test:a"] } as const;
const poll = { timeout: 4500, interval: 20 };

function signal<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { resolve, promise };
}

function model(names = ["work"]): ModelPort {
  let called = false;
  return { canContinue: () => false, async *stream() {
    if (called) { yield { type: "turn_end", stopReason: "end_turn" }; return; }
    called = true;
    for (const [sourceIndex, name] of names.entries()) {
      const id = { sourceIndex, providerCallId: name };
      yield { type: "tool_call_start", ...id, name };
      yield { type: "tool_call_delta", ...id, argsFragment: "{}" };
      yield { type: "tool_call_end", ...id };
    }
    yield { type: "turn_end", stopReason: "tool_use" };
  } };
}

// Forward transactions unchanged. Optional snapshot fields and the runnable index are independent.
function forward(journal: JournalPort, omit: () => readonly (keyof JournalRunSnapshot)[],
  beforeRead?: () => Promise<void>, observed?: (s: JournalRunSnapshot) => void): JournalPort {
  const snapshot: JournalPort["snapshot"] = async (id, options) => {
    if (id === "r") await beforeRead?.();
    const s = await journal.snapshot(id, options);
    if (!s) return;
    const view = { ...s };
    for (const key of omit()) delete view[key];
    observed?.(view);
    return Object.freeze(view);
  };
  return new Proxy(journal, { get(t, k) {
    if (k === "scanRunnable") return;
    if (k === "snapshot") return snapshot;
    const v = Reflect.get(t, k);
    return typeof v === "function" ? v.bind(t) : v;
  } });
}

const scope = ["revokedTools", "allToolsRevoked"] as const;
const noSummary = [...scope, "parked", "pendingApprovals"] as const;

async function openApproval(journal: FileTransactionalJournal, port: JournalPort, autoResumeParked = false) {
  const execute = vi.fn(async () => "done");
  const binding = { tools: [{ ...tool, execute }], governance: {
    policyGate: new DefaultPolicyGate({ allowedTools: ["work"], approvalRequiredTools: ["work"] }),
  } };
  const modelPort = model(), engine = createAgentEngine({ journal: port, modelPort, autoResumeParked });
  const handle = await engine.open("r", { ...spec, ...binding }, "i");
  await vi.waitFor(async () => {
    expect((await journal.snapshot("r"))?.pendingApprovals).toHaveLength(1);
    expect(engine.getActiveDriverCount?.()).toBe(0);
  }, poll);
  return { binding, execute, engine, handle, modelPort };
}

it.each(["named", "all", "approved"])("keeps the same parked decision through optional projections and compaction (%s)", async mode => {
  const rootDir = await createTempDir("permission-view"), journal = new FileTransactionalJournal({ rootDir });
  let omit: readonly (keyof JournalRunSnapshot)[] = scope;
  const { modelPort, engine: owner, handle, binding, execute } = await openApproval(journal, forward(journal, () => omit));
  const peer = createAgentEngine({ journal: new FileTransactionalJournal({ rootDir }), modelPort, autoResumeParked: false });
  const scan = async (ready: boolean) => {
    const now = Date.now(), snap = (await journal.snapshot("r"))!;
    const expected = ready ? ["r"] : [];
    expect(snap.runDeadlineAtMs).toBeGreaterThan(now);
    expect((await journal.scanRunnable(now)).runIds).toEqual(expected);
    for (const fields of [[], ["revokedTools"], ["allToolsRevoked"], scope, [...scope, "checkpoint"],
      [...scope, "bufferedNotifications"], [...scope, "checkpoint", "bufferedNotifications"], ["parked"],
      noSummary, [...noSummary, "checkpoint"], [...noSummary, "checkpoint", "bufferedNotifications"]] as const) {
      omit = fields;
      expect.soft((await owner.scanRunnable(now)).runIds, omit.join(",")).toEqual(expected);
    }
    expect.soft((await owner.scanRunnable(snap.runDeadlineAtMs)).runIds).toEqual(["r"]);
    expect((await journal.snapshot("r"))?.version).toBe(snap.version);
  };
  await peer.submit("r", "other", { type: "revoke_permission", toolName: "other" });
  await scan(false);
  if (mode === "approved") {
    const requestId = (await journal.snapshot("r"))!.pendingApprovals![0]!.ticket.requestId;
    await peer.submit("r", "allow", { type: "approval_decision", requestId, approved: true });
  } else {
    expect((await peer.submit("r", "stop", { type: "revoke_permission",
      ...(mode === "named" && { toolName: "work" }) })).status).toBe("consumed");
  }
  await scan(true);
  await journal.compactRun("r");
  await scan(true);
  const next = createAgentEngine({ journal: forward(new FileTransactionalJournal({ rootDir }),
    () => mode === "approved" ? [...noSummary, "bufferedNotifications"] : noSummary), modelPort, autoResumeParked: false });
  await next.resume("r", binding);
  await vi.waitFor(async () => {
    const snap = (await journal.snapshot("r"))!;
    expect(snap.closed || snap.facts.filter(f => f.type === "run_parked").length > 1).toBe(true);
  }, poll);
  const final = (await journal.snapshot("r"))!;
  expect.soft(final.terminal?.settlements).toMatchObject([mode === "approved" ? { status: "ok" } :
    { status: "denied", notStartedReason: "permission_revoked" }]);
  expect.soft(execute).toHaveBeenCalledTimes(mode === "approved" ? 1 : 0);
  if (!final.closed) {
    await peer.submit("r", "cleanup", { type: "cancel" });
    await peer.resume("r", binding);
  }
  await handle.waitForTerminal();
  expect((await owner.scanRunnable()).runIds).toEqual([]);
}, 15000);

it("uses the current checkpoint after compaction and never reopens a cleared wait from its old fact", async () => {
  const journal = new FileTransactionalJournal({ rootDir: await createTempDir("current-wait") });
  let recordsOnly = false;
  const port = forward(journal, () => recordsOnly ? [...noSummary, "checkpoint", "recoveredWriters"] : noSummary);
  const { engine, handle, binding, execute } = await openApproval(journal, port);
  await journal.compactRun("r");
  const { version, writerEpoch, runDeadlineAtMs } = (await journal.snapshot("r"))!;
  const read = journal.read.bind(journal);
  const retained = vi.spyOn(journal, "read").mockImplementation(async (...args) =>
    (await read(...args)).filter(r => r.entry.kind !== "parked_state"));
  try {
    expect.soft((await engine.scanRunnable(runDeadlineAtMs)).runIds).toEqual(["r"]);
    expect(retained).not.toHaveBeenCalled();
    recordsOnly = true;
    expect((await engine.scanRunnable(runDeadlineAtMs)).runIds).toEqual([]);
    expect.soft(retained).toHaveBeenCalledOnce();
    expect.soft(retained.mock.calls[0]?.[1]).toBeGreaterThan(0);
  } finally { retained.mockRestore(); }
  expect.soft((await engine.scanRunnable(runDeadlineAtMs)).runIds).toEqual(["r"]);
  await journal.append("r", version, writerEpoch, [{ kind: "parked_state", state: null }]);
  expect((await journal.snapshot("r"))?.facts.some(f => f.type === "run_parked")).toBe(true);
  for (recordsOnly of [true, false]) expect((await engine.scanRunnable(runDeadlineAtMs)).runIds).toEqual([]);
  await engine.submit(handle, "stop", { type: "cancel" });
  await engine.resume("r", binding);
  expect((await handle.waitForTerminal()).status).toBe("cancelled");
  expect(execute).not.toHaveBeenCalled();
});

it("wakes an unobserved waiter on local withdrawal without a parked flag or runnable index", async () => {
  const journal = new FileTransactionalJournal({ rootDir: await createTempDir("auto-wait") });
  const port = forward(journal, () => [...noSummary, "checkpoint"]);
  const { engine, handle, binding, execute } = await openApproval(journal, port, true);
  const command = { type: "revoke_permission", toolName: "work" } as const;
  const receipt = await engine.submit(handle, "stop", command);
  expect(receipt.status).toBe("consumed");
  expect(await engine.submit(handle, "stop", command)).toEqual(receipt);
  try {
    await vi.waitFor(async () => expect((await journal.snapshot("r"))?.closed).toBe(true), poll);
    const result = await handle.waitForTerminal();
    expect(result.settlements).toMatchObject([{ status: "denied", notStartedReason: "permission_revoked" }]);
    expect((await journal.snapshot("r"))?.writerEpoch).toBe(2);
    expect(execute).not.toHaveBeenCalled();
  } finally {
    if (!(await journal.snapshot("r"))?.closed) await (await engine.resume("r", binding)).waitForTerminal();
  }
}, 12000);

it("does not claim a wait cleared between the ready observation and the writer transaction", async () => {
  const rootDir = await createTempDir("withdraw-cut"), journal = new FileTransactionalJournal({ rootDir });
  const peer = new FileTransactionalJournal({ rootDir });
  let cleared: number | undefined, rechecked = false;
  const port = forward(journal, () => scope, undefined, s => {
    if (cleared !== undefined && s.checkpoint && s.version >= cleared) rechecked = true;
  });
  const { engine, handle, binding, execute } = await openApproval(journal, port, true);
  const clear = async () => {
    if (cleared !== undefined) return;
    const before = (await peer.snapshot("r"))!;
    expect(before.parked && before.revokedTools?.includes("work")).toBe(true);
    cleared = (await peer.append("r", before.version, before.writerEpoch, [{ kind: "parked_state", state: null }])).version;
  };
  const append = journal.append.bind(journal), claim = journal.claimRun.bind(journal);
  vi.spyOn(journal, "claimRun").mockImplementation(async (...args) => { await clear(); return claim(...args); });
  vi.spyOn(journal, "append").mockImplementation(async (...args) => {
    if (args[3].some(e => e.kind === "writer_claim")) await clear();
    return append(...args);
  });
  await engine.submit(handle, "withdraw", { type: "revoke_permission", toolName: "work" });
  await vi.waitFor(() => expect(rechecked).toBe(true), poll);
  expect(await peer.snapshot("r")).toMatchObject({ version: cleared, writerEpoch: 1, parked: false });
  await engine.submit(handle, "stop", { type: "cancel" });
  await engine.resume("r", binding);
  expect((await handle.waitForTerminal()).status).toBe("cancelled");
  expect(execute).not.toHaveBeenCalled();
});

it.each(["first", "notice", "transfer", "id only"])("stops only the responsible job controller on withdrawal (%s)", async cut => {
  const rootDir = await createTempDir("permission-job"), journal = new FileTransactionalJournal({ rootDir });
  const original = vi.fn(async () => cut === "first" ? undefined : { writerStopped: true });
  const replacement = vi.fn(async () => ({ writerStopped: true })), completed = vi.fn(async () => {});
  const names = cut === "notice" ? ["work", "finished"] : ["work"];
  const claimed = cut === "transfer" || cut === "id only";
  const modelPort = model(names), hold = signal(), keys = new Map<string, string>();
  let delayed = false, sawFence = false;
  const port = forward(journal, () => cut === "notice" ? [...scope, "bufferedNotifications"] :
    cut === "transfer" ? ["recoveredWriters"] : cut === "id only" ? [...scope, "checkpoint", "recoveredWriters"] : scope,
    async () => {
      if (cut === "first" && keys.size && !delayed) { delayed = true; await hold.promise; }
    }, s => { if (s.parked && s.facts.some(f => f.type === "permission_revoked" && f.commandId === "stop")) sawFence = true; });
  const owner = createAgentEngine({ journal: port, modelPort, autoResumeParked: false });
  const peer = createAgentEngine({ journal: new FileTransactionalJournal({ rootDir }), modelPort, autoResumeParked: false });
  const queries: string[] = [];
  const tools: EngineToolSpec[] = names.map(name => ({ ...tool, name, executionMode: "background_job",
    resolveResources: () => ["test:" + name],
    async execute(_, ctx) {
      keys.set(name, ctx.callKey);
      return { kind: "accepted", jobId: name, ownerEpoch: ctx.writerEpoch, targetResources: ["test:" + name],
        deadlineMs: Date.now() + 25000, controlHandle: { cancel: name === "work" ? original : completed } };
    },
    async reconcile(id) {
      queries.push(id);
      return { state: "running", jobId: id, ...(cut !== "id only" && { controlHandle: { cancel: replacement } }) };
    },
  }));
  const handle = await owner.open("r", { ...spec, tools }, "i");
  const outcome = handle.waitForTerminal();
  try {
    await vi.waitFor(async () => {
      expect((await journal.snapshot("r"))?.parked).toBe(true);
      expect(owner.getActiveDriverCount?.()).toBe(0);
    }, poll);
    expect(delayed).toBe(cut === "first");
    expect(keys.size).toBe(names.length);
    const key = keys.get("work")!;
    if (claimed) {
      await peer.resume("r", { tools });
      await vi.waitFor(async () => {
        const s = (await journal.snapshot("r"))!;
        expect(s.facts.filter(f => f.type === "run_parked")).toHaveLength(2);
        expect(s.recoveredWriters?.[key]?.controllerEpoch).toBe(cut === "transfer" ? 2 : 1);
        expect(peer.getActiveDriverCount?.()).toBe(0);
      }, poll);
      await journal.compactRun("r");
    }
    const protectedCalls = async () => (await journal.listUnverifiedWritersInDomain("test")).map(w => w.callKey).sort();
    expect(await protectedCalls()).toEqual([...keys.values()].sort());
    await peer.submit("r", "other", { type: "revoke_permission", toolName: "other" });
    if (cut === "notice") await peer.submit("r", "done", { type: "external_job_result", callKey: keys.get("finished"),
      jobId: "finished", outcome: { kind: "completed", content: "result" }, writerStopped: true });
    await peer.submit("r", "stop", { type: "revoke_permission", ...(cut !== "notice" && { toolName: "work" }) });
    hold.resolve();
    await vi.waitFor(() => expect(sawFence).toBe(true), poll);
    await vi.waitFor(() => expect(cut === "transfer" ? replacement : original).toHaveBeenCalledTimes(1), poll);
    if (cut === "first") {
      expect(await protectedCalls()).toEqual([key]);
      await peer.submit("r", "proof", { type: "writer_termination_proof", callKey: key, jobId: "work", evidence: "drained" });
    }
    await vi.waitFor(async () => expect(await journal.isWriterVerifiedTerminated("r", key, "work")).toBe(true), poll);
    expect(await protectedCalls()).toEqual([]);
    expect(completed).not.toHaveBeenCalled();
    expect(await journal.snapshot("r")).toMatchObject({ writerEpoch: claimed ? 2 : 1, parked: true, closed: false });
    expect(queries).toEqual(claimed ? ["work"] : []);
    expect(cut === "transfer" ? original : replacement).not.toHaveBeenCalled();
  } finally {
    hold.resolve();
    await peer.resume("r", { tools });
    const terminal = await outcome;
    expect(terminal.settlements).toMatchObject(names.map(name =>
      ({ callKey: keys.get(name), status: name === "work" ? "uncertain" : "ok" })));
    expect(queries).toEqual(claimed ? ["work", "work"] : ["work"]);
    if (cut === "transfer") expect(original).not.toHaveBeenCalled();
    expect(completed).not.toHaveBeenCalled();
  }
}, 15000);

it("propagates a remote withdrawal to a live execution without a local commit notification", async () => {
  const rootDir = await createTempDir("permission-active"), journal = new FileTransactionalJournal({ rootDir });
  // The peer has an independent in-process control registry, as it would after a restart.
  vi.resetModules();
  const remote = await import("../durable.js");
  const entered = signal<AbortSignal>(), leave = signal(), other = signal();
  const owner = createAgentEngine({ journal: forward(journal, () => scope, undefined, s => {
    if (s.facts.some(f => f.type === "permission_revoked" && f.toolName === "other")) other.resolve();
  }), modelPort: model() });
  const peer = remote.createAgentEngine({ journal: new remote.FileTransactionalJournal({ rootDir }), modelPort: model() });
  const handle = await owner.open("r", { ...spec, tools: [{ ...tool, async execute(_, ctx) {
    entered.resolve(ctx.abortSignal); await leave.promise; return "done";
  } }] }, "i");
  try {
    const active = await entered.promise;
    await peer.submit("r", "other", { type: "revoke_permission", toolName: "other" });
    await other.promise;
    expect(active.aborted).toBe(false);
    await peer.submit("r", "stop", { type: "revoke_permission", toolName: "work" });
    await vi.waitFor(() => expect(active.aborted).toBe(true), poll);
    expect((await journal.snapshot("r"))?.writerEpoch).toBe(1);
  } finally { leave.resolve(); await handle.waitForTerminal(); }
}, 12000);

it.each(["attached", "promoted"])("checks an earlier grandparent fence before requesting approval (%s)", async mode => {
  const journal = new MemoryJournal(), execute = vi.fn(async () => "done");
  const tools = [{ ...tool, execute }], modelPort = model();
  const engine = createAgentEngine({ journal: forward(journal, () => [...scope, "parentRunId"]), modelPort });
  let lease = new InMemoryBudgetLease({ leaseId: "root" });
  for (const [runId, parentRunId] of [["p"], ["c", "p"], ["r", "c"]] as const) {
    if (parentRunId) lease = lease.deriveChildLease({ childRunId: runId });
    await journal.openRun({ runId, inputId: runId, writerEpoch: 1, payloadDigest: runId,
      persistedSpec: serializeRunSpecHeader({ ...spec, tools, parentRunId }, {
        allowedTools: ["work"], budgetSpec: { hardBudget: false, rootLeaseId: "root",
          scopeKeyVersion: 2, lineageScopes: lease.getLineageScopes() },
      }),
      initialEntries: [
        { kind: "fact", event: { channel: "fact", type: "run_opened", runId, seq: 1, version: 1, inputId: runId, initialHistoryLength: 0 } },
        { kind: "canonical", item: { kind: "user_input", seq: 2, commandId: runId, parts: [{ type: "text", text: "go" }] } },
      ],
    });
    if (runId === "p" && mode === "attached") await engine.submit("p", "early", { type: "revoke_permission", toolName: "work" });
    if (parentRunId) {
      const version = (await journal.snapshot(parentRunId))!.version;
      await journal.append(parentRunId, version, 1, [{ kind: "fact", event: {
        type: "subrun_spawned", channel: "fact", runId: parentRunId, childRunId: runId,
        version: version + 1, seq: version + 1, depth: runId === "c" ? 1 : 2, contextMode: "isolated",
      } }]);
    }
    if (runId === "c" && mode === "promoted") {
      const transfer = { channel: "fact" as const, transferId: "promote", transferredTokens: 100000 };
      await journal.commitMultiRun([
        { runId: "p", expectedVersion: 3, writerEpoch: 1, entries: [{ kind: "fact", event: {
          ...transfer, type: "subrun_detached_from_parent", seq: 4, version: 4, runId: "p", childRunId: "c",
        } }] },
        { runId: "c", expectedVersion: 2, writerEpoch: 1, entries: [{ kind: "fact", event: {
          ...transfer, type: "subrun_promoted_to_background", seq: 3, version: 3, runId, parentRunId,
          controllerId: "background", allowedTools: ["work"],
        } }] },
      ]);
      await engine.submit("p", "late", { type: "revoke_permission", toolName: "work" });
    }
  }
  const authorize = vi.fn(() => ({ decision: "allow", policyRev: "v1" } as const));
  const handle = await engine.resume("r", { tools, governance: { policyGate: { authorize } } });
  const result = await handle.waitForTerminal();
  if (mode === "attached") {
    expect(result.settlements).toMatchObject([{ status: "denied", notStartedReason: "permission_revoked" }]);
    expect(authorize).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  } else {
    expect(result.settlements).toMatchObject([{ status: "ok" }]);
    expect(execute).toHaveBeenCalledOnce();
  }
});
