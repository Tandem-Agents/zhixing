import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createTempDir } from "@zhixing-ai/test-utils";
import { expect, it, vi } from "vitest";
import {
  createAgentEngine, DefaultPolicyGate, FileTransactionalJournal, MemoryJournal, ResourceLockCoordinator,
  type EngineToolSpec, type JournalRecord, type ModelPort, type ModelStreamFrame, type PolicyGate, type ToolExecutionRuntimeContext,
} from "../durable.js";
import { createCodeModeOrchestrationStrategy } from "../strategies.js";

const target = { provider: "test", endpoint: "local", authDomain: "test", protocol: "openai-responses", model: "m" };
const base = { name: "save", schema: { type: "object" }, version: "1", effectClass: "external",
  conflictDomain: "docs", resolveResources: () => ["docs:A"] } as const;
function latch() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { open, wait };
}

function firstTurn(names = [base.name] as string[], nested = false) {
  const requests: string[] = [];
  const modelPort: ModelPort = {
    canContinue: () => false,
    async *stream(request): AsyncIterable<ModelStreamFrame> {
      requests.push(request.attemptId);
      if (requests.length > 1) return yield { type: "turn_end", stopReason: "end_turn" };
      for (const [sourceIndex, name] of (nested ? ["run_tool_batch"] : names).entries()) {
        const id = { sourceIndex, providerCallId: String(sourceIndex) };
        const args = nested ? { calls: names.map(name => ({ name, args: {} })) } : {};
        yield { type: "tool_call_start", ...id, name };
        yield { type: "tool_call_delta", ...id, argsFragment: JSON.stringify(args) };
        yield { type: "tool_call_end", ...id };
      }
      yield { type: "turn_end", stopReason: nested || names.length ? "tool_use" : "end_turn" };
    },
  };
  return { modelPort, requests };
}

/** Freeze the last synchronous check while a real control append is unresolved. */
function pendingControl(journal: MemoryJournal, site: "tool" | "adapter" | "auxiliary", fail: boolean) {
  const admit = journal.admitStart.bind(journal), append = journal.append.bind(journal);
  const ready = latch(), offer = latch(), checked = latch(), pending = latch(), commit = latch();
  const permits: (string | undefined)[] = [];
  journal.admitStart = async (request, begin) => {
    if (request.kind === "tool" ? site === "auxiliary" : !request.attemptId?.startsWith("aux:"))
      return admit(request, begin);
    permits.push(request.kind === "tool" ? request.dispatchPermit : request.attemptId);
    if (permits.length !== (site === "adapter" ? 2 : 1)) return admit(request, begin);
    ready.open();
    await offer.wait;
    return admit(request, (...args) => {
      checked.open();
      begin(...args);
    });
  };
  journal.append = async (...args) => {
    if (args[3].some(e => e.kind === "fact" && (e.event.type === "cancel_accepted" || e.event.type === "permission_revoked"))) {
      pending.open();
      await commit.wait;
      if (fail) throw Error("rejected");
    }
    return append(...args);
  };
  return { ready, offer, checked, pending, commit, permits };
}

it.each((["tool", "adapter", "auxiliary"] as const).flatMap(site =>
  ["failed", "unrelated", "revoked", "cancelled"].map(action => ({ site, action }))))(
  "waits for the control outcome at $site entry ($action)", async ({ site, action }) => {
    const journal = new MemoryJournal(), cut = pendingControl(journal, site, action === "failed");
    const { modelPort } = firstTurn(site === "auxiliary" ? [] : [base.name]);
    const calls: string[] = [], starts: string[] = [];
    const tool: EngineToolSpec = { ...base, async execute(_, ctx) {
      calls.push(ctx.dispatchPermit);
      const begin = async () => { starts.push(ctx.dispatchPermit); return "ok"; };
      return site === "adapter" ? ctx.atStart!(begin) : begin();
    } };
    const engine = createAgentEngine({ journal, modelPort });
    const handle = await engine.open("r", { target, input: "save", tools: [tool],
      contextTransform: { id: "meter", async beforeModelStep({ modelCharges }) {
        if (site !== "auxiliary") return;
        const hold = await modelCharges!.reserve({ estimatedInputTokens: 1, effectiveMaxOutputTokens: 1 });
        try {
          await hold.enter(async () => { starts.push(hold.attemptId); });
        } finally { await hold.finish(); }
      } },
    }, "i");
    const terminal = handle.waitForTerminal();
    await Promise.race([cut.ready.wait, terminal.then(() => { throw Error("missed entry"); })]);
    const control = engine.submit("r", "control", action === "failed" || action === "cancelled"
      ? { type: "cancel" } : { type: "revoke_permission", toolName: action === "revoked" ? base.name : "other" })
      .then(r => r.status, e => e.message);
    try {
      await cut.pending.wait;
      cut.offer.open();
      await cut.checked.wait;
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(starts).toEqual([]);
    } finally { cut.commit.open(); }
    expect(await control).toBe(action === "failed" ? "rejected" : "consumed");
    const result = await terminal;
    const cancelled = action === "cancelled", denied = action === "revoked" && site !== "auxiliary";
    expect(result.status).toBe(cancelled ? "cancelled" : "completed");
    expect(result.cancelAccepted).toBe(cancelled);
    expect(result.unconfirmedEffects).toEqual([]);
    const permit = cut.permits[0];
    expect(permit).toBeTruthy();
    expect(new Set(cut.permits).size).toBe(1);
    expect(starts).toEqual(cancelled || denied ? [] : [permit]);
    const snapshot = await journal.snapshot("r");
    if (site === "auxiliary") {
      expect(snapshot?.facts.filter(f => f.type === "budget_updated" && f.attemptId === permit)).toHaveLength(cancelled ? 0 : 1);
      return;
    }
    expect(calls).toEqual(site === "adapter" ? [permit] : starts);
    expect(snapshot?.facts.filter(f => f.type === "tool_dispatched")).toMatchObject([{ dispatchPermit: permit }]);
    expect(result.settlements).toMatchObject([denied ? { status: "denied", notStartedReason: "permission_revoked" }
      : cancelled ? { status: "cancelled", notStartedReason: "cancelled_before_dispatch" } : { status: "ok" }]);
  });

it("keeps a nested adapter open until it returns and rejects late entry", async () => {
  const { modelPort } = firstTurn([base.name], true);
  const policyGate = new DefaultPolicyGate({ allowedTools: [base.name, "run_tool_batch"] });
  let after!: () => Promise<string>;
  const write = vi.fn(async () => "saved");
  const tool: EngineToolSpec = { ...base, async execute(_, ctx) {
    after = () => ctx.atStart!(write);
    await Promise.resolve();
    return after();
  } };
  const engine = createAgentEngine({ modelPort });
  const run = await engine.open("r", { target, input: "save", tools: [tool],
    governance: { policyGate }, toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate }),
  }, "i");
  const result = await run.waitForTerminal();
  expect(result.status).toBe("completed");
  expect(write).toHaveBeenCalledOnce();
  await expect(after()).rejects.toMatchObject({ reason: "dispatch_superseded" });
  expect(write).toHaveBeenCalledOnce();
});

it.each(["unavailable", "moved", "no authority", "entered", "ok"])(
  "counts actual business entry after adapter preparation: %s", async cut => {
    const journal = new MemoryJournal(), { modelPort } = firstTurn();
    const admit = journal.admitStart.bind(journal);
    let prepared = false, started = 0;
    journal.admitStart = (request, begin) => {
      if (prepared && request.kind === "tool" && cut === "no authority") throw Error("unavailable");
      return admit(request, begin);
    };
    const tool: EngineToolSpec = {
      ...base,
      resolveResources() {
        if (prepared && cut === "unavailable") throw Error("unavailable");
        return [prepared && cut === "moved" ? "docs:B" : "docs:A"];
      },
      async execute(_, ctx) {
        await Promise.resolve();
        prepared = true;
        return ctx.atStart!(async () => {
          started++;
          if (cut === "entered") throw Error("unavailable");
          return "done";
        });
      },
    };
    const engine = createAgentEngine({ journal, modelPort });
    const result = await (await engine.open("r", { target, input: "save", tools: [tool] }, "i")).waitForTerminal();
    const entered = cut === "entered" || cut === "ok";
    expect(prepared).toBe(true);
    expect(started).toBe(entered ? 1 : 0);
    expect(result.settlements[0]?.executionStarted).toBe(entered ? true : undefined);
    expect(result.settlements[0]?.notStartedReason).toBe(entered ? undefined :
      cut === "moved" ? "resource_identity_changed" : "dispatch_failed");
    expect(result.unconfirmedEffects).toHaveLength(cut === "entered" ? 1 : 0);
    expect(await journal.listUnverifiedWritersInDomain("docs")).toHaveLength(cut === "entered" ? 1 : 0);
  },
);

it.each(["withdrawn", "cancelled", "entered"] as const)(
  "pairs an adapter waiting for actual entry from the original control: %s", async cut => {
    const journal = new MemoryJournal(), { modelPort } = firstTurn();
    const queued = latch(), proceed = latch(), starts: string[] = [];
    const hold = async () => { queued.open(); await proceed.wait; };
    const tool: EngineToolSpec = { ...base, async execute(_, ctx) {
      if (cut !== "entered") await hold();
      return ctx.atStart!(async () => {
        starts.push(ctx.callKey);
        if (cut === "entered") await hold();
        return "completed before stop";
      });
    } };
    const engine = createAgentEngine({ journal, modelPort });
    const handle = await engine.open("r", { target, input: "save", tools: [tool] }, "i");
    const pending = handle.waitForTerminal();
    try {
      await Promise.race([queued.wait, pending.then(() => { throw Error("missed adapter entry"); })]);
      expect((await journal.snapshot("r"))?.facts.some(f => f.type === "tool_dispatched")).toBe(true);
      const command = cut === "cancelled" ? { type: "cancel" } as const :
        { type: "revoke_permission", toolName: base.name } as const;
      expect((await engine.submit("r", "stop", command)).status).toBe("consumed");
    } finally { proceed.open(); }
    const result = await pending;
    expect(starts).toEqual(cut === "entered" ? [result.settlements[0]!.callKey] : []);
    expect(result.settlements).toMatchObject([cut === "entered" ? { status: "ok", executionStarted: true }
      : cut === "withdrawn" ? { status: "denied", notStartedReason: "permission_revoked" }
        : { status: "cancelled", notStartedReason: "cancelled_before_dispatch" }]);
    expect(result.unconfirmedEffects).toEqual([]);
  });

it.each(["version", "capability", "durability", "mode", "same"])("holds the step declaration across a catalog change: %s", async change => {
  const { modelPort } = firstTurn();
  const starts = vi.fn(async () => "ok");
  const initial: EngineToolSpec = { ...base, execute: starts };
  const next: EngineToolSpec = { ...initial,
    ...(change === "version" && { version: "2" }), ...(change === "mode" && { executionMode: "background_job" }),
    ...(change === "capability" && { supportsIdempotentReplay: true }),
    ...(change === "durability" && { durabilityRequirement: "durable_journal_required" }),
  };
  const engine = createAgentEngine({ modelPort });
  const policyGate = { async authorize() {
    await engine.updateToolCatalog!("r", [next], "two");
    return { decision: "allow" as const, policyRev: "one" };
  } };
  const result = await (await engine.open("r", { target, input: "save", tools: [initial], governance: { policyGate } }, "i")).waitForTerminal();
  expect(starts).toHaveBeenCalledTimes(change === "same" ? 1 : 0);
  expect(result.settlements[0]?.notStartedReason).toBe(change === "same" ? undefined : "tool_changed");
});

it.each(["inFlightTurn", "pendingTerminalAfterTurn"] as const)("uses retained facts for a missing %s projection", async missing => {
  const journal = new MemoryJournal(), entered = latch(), release = latch();
  const append = journal.append.bind(journal);
  journal.append = async (...args) => {
    const result = await append(...args);
    if (args[2] === 1 && args[3].some(row => missing === "inFlightTurn"
      ? row.kind === "in_flight_turn" && row.state?.budgetSettled : row.kind === "pending_terminal_after_turn" && row.state)) {
      entered.open();
      await release.wait;
    }
    return result;
  };
  const responses: string[] = [];
  const modelPort: ModelPort = { canContinue: () => false, async *stream(req) {
    responses.push(req.attemptId);
    yield { type: "text_delta", text: responses.length === 1 ? "original" : "extra" };
    yield { type: "turn_end", stopReason: "end_turn" };
  } };
  const first = await createAgentEngine({ modelPort, journal }).open("r", { target, input: "x" }, "i");
  const terminal = first.waitForTerminal();
  try {
    await entered.wait;
    const read = journal.snapshot.bind(journal);
    expect((await read("r", { checkpoint: true }))?.[missing]).toBeTruthy();
    journal.snapshot = async (...args) => {
      const view = await read(...args);
      if (!view) return;
      const { [missing]: _omitted, ...rest } = view;
      return rest;
    };
    const receiver = await createAgentEngine({ modelPort, journal }).resume("r");
    expect((await receiver.waitForTerminal()).finalOutputText).toBe("original");
    expect(responses).toHaveLength(1);
  } finally { release.open(); await terminal; }
});

it.each([false, true])("requires idempotence at the original dispatch before replay, original=%s", async idempotent => {
  const entered = latch(), release = latch();
  const journal = new MemoryJournal();
  const { modelPort } = firstTurn();
  const starts: string[] = [];
  const old: EngineToolSpec = {
    ...base, supportsIdempotentReplay: idempotent,
    async execute(_, ctx) {
      starts.push(ctx.effectIdempotencyKey);
      entered.open();
      await release.wait;
      throw Object.assign(Error("lost reply"), { writerStopped: true });
    },
  };
  const queried: string[] = [];
  const replacement: EngineToolSpec = {
    ...base, supportsIdempotentReplay: true, async reconcile(key) { queried.push(key); return { state: "unknown" }; },
    async execute(_, ctx) { starts.push(ctx.effectIdempotencyKey); return "new"; },
  };
  const owner = createAgentEngine({ modelPort, journal });
  const first = await owner.open("r", { target, tools: [old], input: "write", catalogRev: "one" }, "i");
  const stopped = first.waitForTerminal().catch(() => undefined);
  try {
    await entered.wait;
    await owner.updateToolCatalog!("r", [replacement], "two");
    const peer = createAgentEngine({ journal, modelPort });
    const resumed = await peer.resume("r", { tools: [replacement] });
    // A displaced in-process writer still holds its physical lease until it leaves.
    release.open();
    const result = await resumed.waitForTerminal();
    expect(queried).toEqual([result.settlements[0]!.callKey]);
    expect(starts).toHaveLength(idempotent ? 2 : 1);
    expect(new Set(starts).size).toBe(1);
    expect(result.status).toBe(idempotent ? "completed" : "uncertain");
    expect(result.unconfirmedEffects).toHaveLength(idempotent ? 0 : 1);
    if (idempotent) expect(await journal.listUnverifiedWritersInDomain("docs")).toHaveLength(0);
  } finally { release.open(); await stopped; }
});

it.each(["unchanged", "replacement", "other target", "extra target", "missing resolver"])("queries only the original job binding after pruning: %s", async mode => {
  const rootDir = await createTempDir("job-owner");
  const journal = new FileTransactionalJournal({ rootDir });
  const { modelPort } = firstTurn();
  const owner = createAgentEngine({ journal, modelPort, autoResumeParked: false });
  const original: EngineToolSpec = { ...base, executionMode: "background_job",
    async execute(_, ctx) { return { kind: "accepted", jobId: "1", ownerEpoch: ctx.writerEpoch,
      targetResources: ["docs:A"], deadlineMs: Date.now() + 30000 }; },
  };
  const queries: string[] = [];
  const next: EngineToolSpec = { ...original,
    ...(mode === "replacement" && { version: "2", conflictDomain: "other" }),
    resolveResources: mode === "missing resolver" ? undefined
      : () => mode === "other target" ? ["docs:B"] : mode === "extra target" ? ["docs:A", "docs:B"] : ["docs:A"],
    async reconcile(key) {
      queries.push(key);
      return { state: "committed", writerStopped: true, jobId: key, outcome: { kind: "completed", content: "ok" } };
    },
  };
  await owner.open("r", { target, input: "edit", tools: [original] }, "i");
  await vi.waitFor(() => expect(owner.getActiveDriverCount!()).toBe(0), { timeout: 5000 });
  expect((await journal.getParkedState("r"))?.pendingExternalJobs[0]?.jobId).toBe("1");
  await owner.updateToolCatalog!("r", [next], "two");
  await journal.compactRun("r");
  const peer = createAgentEngine({ journal: new FileTransactionalJournal({ rootDir }), modelPort, autoResumeParked: false });
  const end = await (await peer.resume("r", { tools: [next] })).waitForTerminal();
  expect(queries).toEqual(mode === "unchanged" ? ["1"] : []);
  expect(end.status).toBe(mode === "unchanged" ? "completed" : "uncertain");
  expect(await journal.listUnverifiedWritersInDomain("docs")).toHaveLength(mode === "unchanged" ? 0 : 1);
});

it.each([false, true])("releases a live job's target only on effective exclusion, epoch fence=%s", async fenced => {
  const journal = new FileTransactionalJournal({ rootDir: await createTempDir("job-fence") });
  const lockCoordinator = new ResourceLockCoordinator();
  const { modelPort } = firstTurn();
  const engine = createAgentEngine({ journal, lockCoordinator, modelPort, autoResumeParked: false });
  const tool: EngineToolSpec = { ...base, executionMode: "background_job",
    async execute(_, ctx) { return { kind: "accepted", jobId: "1", ownerEpoch: ctx.writerEpoch,
      targetResources: ["docs:A"], finalCommitEpochFenced: fenced, deadlineMs: Date.now() + 30000 }; },
  };
  await engine.open("r", { target, input: "job", tools: [tool] }, "i");
  await vi.waitFor(() => expect(engine.getActiveDriverCount!()).toBe(0), { timeout: 5000 });
  const { callKey } = (await journal.getParkedState("r"))!.pendingExternalJobs[0]!;
  const before = (await journal.snapshot("r", { checkpoint: true }))!;
  const permit = before.checkpoint!.intentStates[callKey]!.dispatchPermit;
  const verify = () => journal.createFenceVerifier().verify({ runId: "r", callKey, dispatchPermit: permit, writerEpoch: 1 });
  await verify();
  expect(lockCoordinator.activeHoldCount).toBe(1);
  expect(await journal.isWriterVerifiedTerminated("r", callKey)).toBe(false);
  expect(await journal.listUnverifiedWritersInDomain("docs")).toHaveLength(1);
  await journal.claimRun("r", 2);
  await expect(verify()).rejects.toThrow();
  await journal.compactRun("r");
  expect(await journal.isWriterVerifiedTerminated("r", callKey)).toBe(fenced);
  expect(await journal.listUnverifiedWritersInDomain("docs")).toHaveLength(fenced ? 0 : 1);
  await engine.submit("r", "receipt", { type: "external_job_result", callKey, jobId: "1",
    outcome: { kind: "completed", content: "done" }, writerStopped: true });
  await (await engine.resume("r", { tools: [tool] })).waitForTerminal();
  await vi.waitFor(() => expect(lockCoordinator.activeHoldCount).toBe(0));
});

it.each([false, true])("applies a terminating job receipt before the next admission, nested=%s", async nested => {
  const journal = new FileTransactionalJournal({ rootDir: await createTempDir("job-confirmed") });
  const { modelPort, requests } = firstTurn(["save", "later"], nested);
  const policyGate = new DefaultPolicyGate({ allowedTools: ["save", "later", "run_tool_batch"], terminateAfterTools: ["save"] });
  const engine = createAgentEngine({ journal, modelPort });
  let starts = 0;
  const tools: EngineToolSpec[] = [{ ...base, executionMode: "background_job", async execute(_, ctx) {
    starts++;
    const deadlineMs = Date.now() + 5000;
    await engine.submit("r", "result", { type: "external_job_result", callKey: ctx.callKey, jobId: "early",
      outcome: { kind: "completed", content: "failed", isError: true }, writerStopped: true });
    return { kind: "accepted", jobId: "early", ownerEpoch: ctx.writerEpoch, deadlineMs, targetResources: ["docs:A"] };
  } }, { ...base, name: "later", resolveResources: () => ["docs:B"], async execute() { starts++; return "bad"; } }];
  const handle = await engine.open("r", { target, input: "save", tools, governance: { policyGate },
    ...(nested && { toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate }) }),
    limits: { maxConcurrentTools: 1, deadlineMs: 10000 } }, "i");
  const end = await handle.waitForTerminal();
  expect(starts).toBe(1);
  expect(requests).toHaveLength(1);
  expect(end.status).toBe("failed");
  expect(end.settlements[0]).toMatchObject({ triggeredTerminateAfterCall: true, terminateCallFailed: true });
  expect((await journal.read("r")).filter(row => row.entry.kind === "notification_consumed" &&
    row.entry.commandId === "result")).toHaveLength(1);
});

it.each(["locate", "lock", "execute", "default"])("bounds active tool work at %s", async mode => {
  const lockCoordinator = new ResourceLockCoordinator();
  const { modelPort } = firstTurn();
  const ready = latch(), release = latch();
  const holder = mode === "lock" ? await lockCoordinator.acquire(["docs:A"], "write") : undefined;
  const effect = vi.fn(async () => { ready.open(); await release.wait; return "read"; });
  const tool: EngineToolSpec = { ...base, effectClass: "pure_read", execute: effect,
    ...(mode === "default" ? {} : { timeoutMs: 50 }),
    async resolveResources() { if (mode === "locate" || mode === "lock") ready.open();
      if (mode === "locate") await release.wait; return ["docs:A"]; },
  };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    const engine = createAgentEngine({ lockCoordinator, modelPort });
    const h = await engine.open("r", { target, input: "go", tools: [tool] }, "i");
    await ready.wait;
    await vi.advanceTimersByTimeAsync(150);
    if (mode === "lock" || mode === "default") {
      expect(engine.getActiveDriverCount!()).toBe(1);
      await vi.advanceTimersByTimeAsync(60000);
    }
    const end = await h.waitForTerminal();
    expect(effect).toHaveBeenCalledTimes(mode === "execute" || mode === "default" ? 1 : 0);
    expect(end.settlements[0]?.status).toBe(mode === "execute" || mode === "default" ? "error" : "cancelled");
    if (holder) expect(end.settlements[0]?.notStartedReason).toBe("tool_timeout");
    expect(lockCoordinator.activeHoldCount).toBe(holder ? 1 : 0);
  } finally { holder?.release(); release.open(); vi.useRealTimers(); }
});

it.each(["missing", "thrown", "edited", "recheck", "unchanged"])("retains the required version through approval: %s", async cut => {
  const starts = vi.fn(async () => "done");
  const { modelPort } = firstTurn();
  let inspections = 0;
  const tool: EngineToolSpec = { ...base, supportsCasPrecondition: true, execute: starts,
    resolveResources: args => [args.other ? "docs:B" : "docs:A"],
    inspectResourceVersion(args) {
      inspections++;
      if (cut === "missing") return;
      if (cut === "thrown" || args.other || (cut === "recheck" && inspections > 1)) throw Error("unavailable");
      return "v1";
    },
  };
  const engine = createAgentEngine({ modelPort });
  const policyGate: PolicyGate = { authorize: c => ({
    decision: "require_approval", policyRev: "1", ticket: { ...c, requestId: "ticket",
      deadlineMs: Date.now() + 30000, requiresCrossRestartDurability: false },
  }) };
  const run = await engine.open("r", { target, input: "x", tools: [tool], governance: { policyGate } }, "i");
  for await (const { event } of engine.observe(run)) {
    if (event.type === "approval_requested") {
      expect(event.ticket).not.toHaveProperty("modelCharges");
      expect(event.ticket.expectedResourceVersion).toBe("v1");
      await engine.submit(run, "yes", {
        type: "approval_decision", requestId: event.ticket.requestId, approved: true,
        ...(cut === "edited" && { editedArgs: { other: true } }),
      });
    }
    if (event.type === "run_terminal") break;
  }
  const result = await run.waitForTerminal();
  expect(inspections).toBeGreaterThan(0);
  expect(starts).toHaveBeenCalledTimes(cut === "unchanged" ? 1 : 0);
  expect(result.settlements[0]?.notStartedReason).toBe(cut === "unchanged" ? undefined : "resource_version_changed");
});

it.each(["append", "multi", "within", "digest", "bad payload", "unhashable"])("publishes no prefix of a rejected memory transaction (%s)", async mode => {
  const journal = new MemoryJournal();
  const intent = { kind: "dispatch_intent", callKey: "stable", toolName: "save", argsDigest: "a", sourceIndex: 0,
    targetResources: ["docs:A"], conflictDomain: "docs", writerLiveness: "alive", effectOutcome: "pending",
    effectIdempotencyKey: "once" } as const;
  const note = { kind: "canonical", item: { kind: "context_delta", key: "d", value: "1", digest: "d", seq: 1 } } as const;
  const before = () => Promise.all(["a", "b"].map(id => journal.snapshot(id, { checkpoint: true })));
  for (const runId of ["a", "b"]) await journal.openRun({ runId, writerEpoch: 1, inputId: "i", payloadDigest: "p" });
  await journal.append("b", 0, 1, [intent]);
  const snap = await before();
  const entries: JournalRecord["entry"][] = mode === "bad payload" ? [{ ...note, item: { ...note.item, value: (() => 1) as never } }]
    : mode === "digest" ? [{ ...intent, argsDigest: "other" }]
    : mode === "unhashable" ? [{ kind: "coordination_state", doc: { invalid: 1n }, confirmOutcome: true }]
    : mode === "within" ? [{ ...intent, callKey: "new" }, { ...intent, callKey: "new", sourceIndex: 1 }] : [{ ...intent, sourceIndex: 1 }];
  await expect(mode === "append" ? journal.append("b", 1, 1, [note, ...entries]) : journal.commitMultiRun([
    { runId: "a", expectedVersion: 0, writerEpoch: 1, entries: [note] },
    { runId: "b", expectedVersion: 1, writerEpoch: 1, entries },
  ])).rejects.toThrow();
  expect(await before()).toEqual(snap);
});

it.each(["unchanged", "shifted", "expanded", "new handle", "early receipt", "query fence"])(
  "binds the interrupting lookup to the original job before parking: %s", async mode => {
    const journal = new FileTransactionalJournal({ rootDir: await createTempDir("active-job") });
    const { modelPort } = firstTurn(["save", "hold"]);
    const engine = createAgentEngine({ modelPort, journal, autoResumeParked: false });
    const hold = latch(), release = latch();
    const lookups: string[] = [];
    const stop = vi.fn(async () => undefined);
    const reattached = vi.fn(async () => ({ writerStopped: true }));
    let live = ["docs:A"], starts = 0;
    const tools: EngineToolSpec[] = [
      { ...base, executionMode: "background_job", resolveResources: () => live,
        async execute(_, ctx) {
          starts++;
          return { kind: "accepted", ownerEpoch: ctx.writerEpoch, targetResources: ["docs:A"],
            jobId: "1", deadlineMs: Date.now() + 30000,
            ...(mode !== "new handle" && { controlHandle: { cancel: stop } }) };
        },
        async reconcile(jobId) {
          lookups.push(live.join(",") + ":" + jobId);
          if (mode === "new handle") return { state: "running", jobId, controlHandle: { cancel: reattached } };
          if (mode === "query fence") return { state: "running", jobId, finalCommitEpochFenced: true };
          return { state: "committed", jobId, writerStopped: true, outcome: { kind: "completed", content: "confirmed" } };
        } },
      { ...base, name: "hold", effectClass: "pure_read", resolveResources: () => ["docs:C"],
        async execute() { hold.open(); await release.wait; return "ok"; } },
    ];
    const h = await engine.open("r", { target, tools, input: "save", limits: { deadlineMs: 12000 } }, "i");
    try {
      await hold.wait;
      const head = await vi.waitFor(async () => {
        const state = await journal.snapshot("r", { checkpoint: true });
        const intent = Object.values(state!.checkpoint!.intentStates).find(s => s.jobId === "1");
        expect(intent?.acceptedJob?.targetResources).toEqual(["docs:A"]);
        expect(state!.parked).toBe(false);
        return intent!;
      }, { timeout: 5000 });
      if (mode === "early receipt") await engine.submit(h, "done", { type: "external_job_result",
        callKey: head.callKey, jobId: "1", outcome: { kind: "completed", content: "original" }, writerStopped: true });
      if (mode === "shifted" || mode === "early receipt") live = ["docs:B"];
      if (mode === "expanded") live = ["docs:A", "docs:B"];
      await engine.submit(h, "stop", { type: "cancel" });
      release.open();
      const end = await h.waitForTerminal();
      const inspect = ["unchanged", "new handle", "query fence"].includes(mode);
      const known = mode === "unchanged" || mode === "early receipt";
      const excluded = known || mode === "new handle";
      expect(lookups).toEqual(inspect ? ["docs:A:1"] : []);
      expect(starts).toBe(1);
      expect(stop).toHaveBeenCalledTimes(excluded ? 0 : 1);
      expect(reattached).toHaveBeenCalledTimes(mode === "new handle" ? 1 : 0);
      expect(end.status).toBe(known ? "cancelled" : "uncertain");
      expect(end.unconfirmedEffects).toHaveLength(known ? 0 : 1);
      expect(end.settlements[0]).toMatchObject({ callKey: head.callKey, executionStarted: true, status: known ? "ok" : "uncertain" });
      expect(await journal.listUnverifiedWritersInDomain("docs")).toHaveLength(excluded ? 0 : 1);
      if (mode === "query fence")
        expect((await journal.snapshot("r", { checkpoint: true }))!.checkpoint!.intentStates[head.callKey]?.finalCommitEpochFenced).toBe(true);
    } finally { release.open(); }
  }, 15000,
);

it.each(["ack", "cancel", "throw", "lost", "late throw", "late cancel"] as const)(
  "uses final-write protection only after the original permit expires: %s", async mode => {
    const rootDir = await createTempDir("writer-evidence"), journal = new FileTransactionalJournal({ rootDir });
    const { modelPort } = firstTurn(["save", "hold"]);
    const owner = createAgentEngine({ journal, modelPort, autoResumeParked: false });
    const hold = latch(), release = latch(), late = latch(), entered = latch();
    const thrown = mode.includes("throw") || mode === "lost";
    const protectedWrite = mode !== "ack" && mode !== "lost";
    const stop = vi.fn(async () => {
      if (mode === "late cancel") await late.wait;
      return mode === "ack" ? undefined : { finalCommitEpochFenced: true };
    });
    const tools: EngineToolSpec[] = [
      { ...base, executionMode: "background_job", timeoutMs: mode === "late throw" ? 120 : undefined,
        async execute(_, ctx) {
          entered.open();
          if (mode === "late throw") await late.wait;
          if (thrown) throw Object.assign(Error("unconfirmed"), { finalCommitEpochFenced: protectedWrite });
          return { kind: "accepted", ownerEpoch: ctx.writerEpoch, targetResources: ["docs:A"],
            jobId: "one", deadlineMs: Date.now() + 30000, controlHandle: { cancel: stop } };
        } },
      { ...base, name: "hold", effectClass: "pure_read", resolveResources: () => ["docs:C"],
        async execute() { hold.open(); await release.wait; return "ok"; } },
    ];
    const h = await owner.open("r", { target, tools, input: "save", limits: { deadlineMs: 15000 } }, "i");
    const original = h.waitForTerminal().catch(() => undefined);
    try {
      await Promise.race([Promise.all([hold.wait, entered.wait]), original.then(() => {
        throw Error("The driver did not reach both business entries.");
      })]);
      const intent = await vi.waitFor(async () => {
        const state = await journal.snapshot("r", { checkpoint: true });
        const sent = Object.values(state!.checkpoint!.intentStates).find(s => s.toolName === "save");
        expect(thrown ? sent?.effectOutcome : sent?.jobId).toBe(thrown ? "uncertain" : "one");
        return sent!;
      }, { timeout: 5000 });
      const { callKey, dispatchPermit, writerEpoch } = intent;
      const check = () => journal.createFenceVerifier().verify({ runId: "r", callKey, writerEpoch, dispatchPermit });
      await check();
      expect(await journal.isWriterVerifiedTerminated("r", callKey)).toBe(false);
      expect(await journal.listUnverifiedWritersInDomain("docs")).toHaveLength(1);
      await owner.submit(h, "cancel", { type: "cancel" });
      const peer = createAgentEngine({ journal: new FileTransactionalJournal({ rootDir }), modelPort, autoResumeParked: false });
      const resumed = await peer.resume("r", { tools });
      release.open();
      const terminal = await resumed.waitForTerminal();
      await original;
      await expect(check()).rejects.toThrow();
      expect(terminal.status).toBe("uncertain");
      expect(terminal.unconfirmedEffects.map(s => s.callKey)).toEqual([callKey]);
      if (mode.startsWith("late")) expect(await journal.isWriterVerifiedTerminated("r", callKey)).toBe(false);
      late.open();
      if (!thrown) await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce(), { timeout: 5000 });
      const cold = new FileTransactionalJournal({ rootDir });
      await vi.waitFor(async () => expect(await cold.isWriterVerifiedTerminated("r", callKey)).toBe(protectedWrite), { timeout: 5000 });
      await cold.compactRun("r");
      expect(await cold.listUnverifiedWritersInDomain("docs")).toHaveLength(protectedWrite ? 0 : 1);
      expect((await cold.snapshot("r"))?.terminal).toEqual(terminal);
    } finally { late.open(); release.open(); await original; }
  }, 20000,
);

it.each(["accept", "query", "throw", "none", "late fence", "late stop", "late handle", "late wrong id",
  "found job", "other proof", "early stop", "during stop", "after stop", "inline", "stopped throw"] as const)(
  "retains evidence if a peer claims before its original publication: %s", async source => {
    const rootDir = await createTempDir("proof-publication");
    const journal = new FileTransactionalJournal({ rootDir });
    const peerStore = new FileTransactionalJournal({ rootDir });
    const { modelPort } = firstTurn();
    const owner = createAgentEngine({ journal, modelPort, autoResumeParked: false });
    const peer = createAgentEngine({ journal: peerStore, modelPort, autoResumeParked: false });
    const held = latch(), release = latch();
    const original = journal.append.bind(journal);
    let key: string | undefined, starts = 0, issued = "";
    const late = source.startsWith("late");
    const stopped = latch();
    const accepted = source.endsWith(" stop") && !late;
    let submitted: string | undefined;
    const discovered = source === "found job" || source === "other proof";
    const excluded = source !== "none" && source !== "late wrong id" && source !== "other proof";
    const cancel = vi.fn(async () => ({ writerStopped: true }));
    journal.append = async (...args) => {
      const update = args[3].find(e => e.kind === "writer_state_update" &&
        (source === "none" || accepted || source === "inline" || source === "stopped throw" || discovered || e.finalCommitEpochFenced));
      if (args[2] === 1 && !key && update?.kind === "writer_state_update") {
        key = update.callKey;
        submitted = update.writerLiveness;
        held.open();
        await release.wait;
      }
      return original(...args);
    };
    const tools: EngineToolSpec[] = [{ ...base, executionMode: "background_job",
      async execute(_, ctx) {
        starts++;
        issued = ctx.callKey;
        if (source === "inline") return "done";
        if (source === "stopped throw") throw Object.assign(Error("lost"), { writerStopped: true });
        if (source === "early stop") stopped.open();
        if (source === "throw") throw Object.assign(Error("lost"), { finalCommitEpochFenced: true });
        return { kind: "accepted", ownerEpoch: ctx.writerEpoch, targetResources: ["docs:A"], jobId: "one",
          ...(accepted && { controlHandle: { onSettled: stopped.wait } }),
          deadlineMs: Date.now() + (source === "query" || late ? -1 : 30000), finalCommitEpochFenced: source === "accept" };
      },
      async reconcile(jobId) {
        if (discovered && jobId === issued) return { state: "committed", jobId: "one", writerStopped: false,
          outcome: { kind: "completed", content: "recorded" } };
        if (late && !key) {
          key = issued;
          held.open();
          await release.wait;
          return { state: "running", jobId: source === "late wrong id" ? "other" : jobId,
            writerStopped: source === "late stop", finalCommitEpochFenced: source === "late fence" || source === "late wrong id",
            ...(source === "late handle" || source === "late wrong id" ? { controlHandle: { cancel } } : {}) };
        }
        return source === "query" && !key
          ? { state: "running", jobId, finalCommitEpochFenced: true }
          : { state: "unknown" };
      },
    }];
    const first = await owner.open("r", { target, input: "save", tools, limits: { deadlineMs: 12000 } }, "i");
    const old = first.waitForTerminal().catch(() => undefined);
    try {
      await Promise.race([held.wait, old.then(() => { throw Error("The owner missed the publication cut."); })]);
      expect(key).toBeTruthy();
      if (accepted) expect(submitted).toBe(source === "early stop" ? "terminated_verified" : "alive");
      if (source === "during stop") stopped.open();
      await peer.submit("r", "cancel", { type: "cancel" });
      const terminal = await (await peer.resume("r", { tools })).waitForTerminal();
      expect(terminal.status).toBe(discovered ? "cancelled" : "uncertain");
      expect(terminal.unconfirmedEffects.map(item => item.callKey)).toEqual(discovered ? [] : [key]);
      if (source !== "during stop") expect(await peerStore.isWriterVerifiedTerminated("r", key!)).toBe(false);
      if (discovered) {
        await peerStore.compactRun("r");
        expect((await peerStore.snapshot("r", { checkpoint: true }))!.checkpoint!.intentStates[key!]!.jobId).toBe("one");
        await peer.submit("r", "stopped", { type: "writer_termination_proof", callKey: key!,
          jobId: source === "found job" ? "one" : "different", evidence: "drained" });
      }
      release.open();
      await old;
      if (source === "after stop") stopped.open();
      await vi.waitFor(async () => expect(await peerStore.isWriterVerifiedTerminated("r", key!)).toBe(excluded),
        { timeout: 4000 });
      if (accepted) {
        expect((await peerStore.snapshot("r", { checkpoint: true }))!.checkpoint!.intentStates[key!]!.jobId).toBe("one");
        await peerStore.compactRun("r");
        const writer = (await peerStore.snapshot("r", { checkpoint: true }))!.checkpoint!.intentStates[key!]!;
        expect(writer).toMatchObject({ jobId: "one", writerLiveness: "terminated_verified" });
        expect(terminal.settlements[0]?.status).toBe("uncertain");
      }
      expect(await peerStore.listUnverifiedWritersInDomain("docs")).toHaveLength(excluded ? 0 : 1);
      expect(cancel).toHaveBeenCalledTimes(source === "late handle" ? 1 : 0);
      expect((await peerStore.snapshot("r"))?.terminal).toEqual(terminal);
      expect(starts).toBe(1);
    } finally { release.open(); stopped.open(); await old; }
  }, 20000,
);

it.each([false, true])("returns the actual nested job result across cancellation, address changed=%s", async moved => {
  const journal = new FileTransactionalJournal({ rootDir: await createTempDir("nested-interruption") });
  const { modelPort } = firstTurn(["save"], true);
  const policyGate = new DefaultPolicyGate({ allowedTools: ["save", "run_tool_batch"] });
  const entered = latch(), release = latch();
  const cancel = vi.fn(async () => undefined);
  let address = "docs:A";
  const queries: string[] = [];
  const tools: EngineToolSpec[] = [{ ...base, executionMode: "background_job", resolveResources: () => [address],
    async execute(_, ctx) {
      entered.open();
      await release.wait;
      return { kind: "accepted", ownerEpoch: ctx.writerEpoch, targetResources: ["docs:A"], jobId: "j",
        deadlineMs: Date.now() + 30000, controlHandle: { cancel } };
    },
    async reconcile(id) {
      queries.push(address + ":" + id);
      return { state: "committed", jobId: id, writerStopped: true, outcome: { kind: "completed", content: "recorded" } };
    },
  }];
  const engine = createAgentEngine({ modelPort, journal, autoResumeParked: false });
  const run = await engine.open("r", { target, tools, input: "save", governance: { policyGate },
    toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate }), limits: { deadlineMs: 10000 } }, "i");
  try {
    await entered.wait;
    if (moved) address = "docs:B";
    await engine.submit(run, "cancel", { type: "cancel" });
    release.open();
    const terminal = await run.waitForTerminal();
    expect(queries).toEqual(moved ? [] : ["docs:A:j"]);
    expect(cancel).toHaveBeenCalledTimes(moved ? 1 : 0);
    expect(terminal.status).toBe(moved ? "uncertain" : "cancelled");
    expect(terminal.settlements).toHaveLength(1);
    const summary = terminal.settlements[0]!.content[0]!;
    expect(summary.type).toBe("text");
    if (summary.type === "text") expect(JSON.parse(summary.text).results).toMatchObject([
      { name: "save", status: moved ? "uncertain" : "ok", ...(!moved && { output: "recorded" }) },
    ]);
  } finally { release.open(); }
}, 15000);

it.each(["ok", "wrong", "nested"] as const)(
  "uses a completion accepted before interrupted settlement commits (%s)", async mode => {
    const rootDir = await createTempDir("job-version");
    const journal = new FileTransactionalJournal({ rootDir });
    const { modelPort, requests } = firstTurn(["save"], mode === "nested");
    const policyGate = new DefaultPolicyGate({ allowedTools: ["save", "run_tool_batch"] });
    const bound = { governance: { policyGate }, toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate }) };
    const owner = createAgentEngine({ modelPort, journal, autoResumeParked: false });
    const peer = createAgentEngine({ modelPort, journal: new FileTransactionalJournal({ rootDir }), autoResumeParked: false });
    let callKey = "", starts = 0;
    const cancel = vi.fn(async () => ({ writerStopped: true }));
    const tools: EngineToolSpec[] = [{
      ...base, executionMode: "background_job",
      async execute(_, ctx) {
        callKey = ctx.callKey;
        starts++;
        return { kind: "accepted", ownerEpoch: ctx.writerEpoch, targetResources: ["docs:A"],
          jobId: "j", deadlineMs: Date.now() + 30000, controlHandle: { cancel } };
      },
      async reconcile(jobId) { return { state: "running", jobId }; },
    }];
    const handle = await owner.open("r", { target, tools, input: "save", ...bound }, "input");
    await vi.waitFor(async () => expect((await handle.getSnapshot())?.parked).toBe(true), { timeout: 5000 });
    await journal.compactRun("r");
    await owner.submit(handle, "stop", { type: "cancel" });
    let cut = 0;
    const receipt = {
      type: "external_job_result" as const, callKey, jobId: mode === "wrong" ? "other" : "j", writerStopped: true,
      outcome: { kind: "completed" as const, content: "confirmed-A",
        writeReceipt: { committed: true, target: "docs:A", effectIdempotencyKey: "r:" + callKey } },
    };
    const append = journal.append.bind(journal);
    journal.append = async (...args) => {
      if (!cut && args[3].some(e => e.kind === "writer_state_update" && e.settledSnapshot?.callKey === callKey)) {
        cut = args[1];
        expect(cancel).toHaveBeenCalledOnce();
        expect((await peer.submit("r", "done", receipt)).status).toBe("accepted_in_run");
        const state = await journal.snapshot("r", { checkpoint: true });
        expect(state!.version).toBeGreaterThan(cut);
        expect(state!.checkpoint!.intentStates[callKey]!.settledSnapshot).toBeUndefined();
      }
      return append(...args);
    };
    const result = await (await owner.resume("r", { tools, ...bound })).waitForTerminal();
    expect(cut).toBeGreaterThan(0);
    expect(requests).toHaveLength(1);
    expect(starts).toBe(1);
    expect(cancel).toHaveBeenCalledOnce();
    const matched = mode !== "wrong";
    expect(result.status).toBe(matched ? "cancelled" : "uncertain");
    expect(result.unconfirmedEffects).toHaveLength(matched ? 0 : 1);
    expect(JSON.stringify(result.settlements).includes("confirmed-A")).toBe(matched);
    await journal.compactRun("r");
    expect((await peer.submit("r", "done", receipt)).status).toBe(matched ? "consumed" : "sealed_unconsumed");
    expect((await journal.snapshot("r"))?.terminal).toEqual(result);
  }, 15000,
);

it.each([
  ["memory", "owner", "drained"], ["memory", "peer", "drained"], ["file", "peer", "drained"],
  ["nested", "peer", "drained"], ["file", "peer", "outstanding"], ["file", "peer", "other"],
  ["memory", "peer", "wrong effect"], ["file", "peer", "stronger"],
  ["file", "peer", "effect only"], ["nested", "peer", "number only"],
] as const)("matches the original completion when acceptance follows the seal (%s, %s, %s)", async (store, origin, evidence) => {
  const rootDir = store === "memory" ? undefined : await createTempDir("late-job");
  const journal = rootDir ? new FileTransactionalJournal({ rootDir }) : new MemoryJournal();
  const reader = () => rootDir ? new FileTransactionalJournal({ rootDir }) : journal;
  const locks = new ResourceLockCoordinator();
  const { modelPort, requests } = firstTurn(["save"], store === "nested");
  const owner = createAgentEngine({ journal, modelPort, lockCoordinator: locks });
  const peer = createAgentEngine({ journal: reader(), modelPort });
  const policyGate = new DefaultPolicyGate({ allowedTools: ["save", "run_tool_batch"] });
  const entered = latch(), finish = latch();
  const cancel = vi.fn(async () => undefined);
  let starts = 0, callKey = "", dispatchPermit = "", effectIdempotencyKey = "";
  const tool: EngineToolSpec = {
    ...base, ...(rootDir && { executionMode: "background_job" }),
    async execute(_, ctx) {
      starts++;
      ({ callKey, dispatchPermit, effectIdempotencyKey } = ctx);
      entered.open();
      await finish.wait;
      return { kind: "accepted", ownerEpoch: ctx.writerEpoch, targetResources: ["docs:A"], jobId: "j",
        deadlineMs: Date.now() + 30000, controlHandle: { cancel } };
    },
  };
  const run = await owner.open("r", { target, tools: [tool], input: "save",
    ...(store === "nested" && { governance: { policyGate }, toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate }) }),
  }, "input");
  try {
    await entered.wait;
    const anonymous = evidence === "effect only" || evidence === "number only";
    const drained = evidence === "drained" || evidence === "stronger" || anonymous;
    const matched = drained || evidence === "outstanding";
    const done = { type: "external_job_result" as const, ...(!anonymous && { callKey }), jobId: evidence === "other" ? "other" : "j",
      writerStopped: evidence !== "outstanding" && evidence !== "stronger",
      outcome: { kind: "completed" as const, content: "saved", writeReceipt: { committed: true,
        target: "docs:A", ...(evidence !== "number only" && {
          effectIdempotencyKey: evidence === "wrong effect" ? "other" : effectIdempotencyKey }) } } };
    expect((await (origin === "peer" ? peer : owner).submit("r", "done", done)).status).toBe("accepted_in_run");
    if (evidence === "stronger") await owner.submit("r", "drained", { ...done,
      writerStopped: true, outcome: { ...done.outcome, content: "duplicate" } });
    await owner.submit("r", "cancel", { type: "cancel" });
    const terminal = await run.waitForTerminal();
    expect(terminal).toMatchObject({ status: "uncertain", cancelAccepted: true });
    expect(terminal.unconfirmedEffects).toContainEqual(expect.objectContaining({ callKey, effectIdempotencyKey }));
    if (journal instanceof FileTransactionalJournal) await journal.compactRun("r");
    const cold = reader();
    expect(await cold.isWriterVerifiedTerminated("r", callKey)).toBe(false);
    expect(locks.activeHoldCount).toBe(1);
    const append = journal.append.bind(journal);
    const bindings: (readonly JournalRecord["entry"][])[] = [];
    journal.append = async (...args) => {
      const ack = await append(...args);
      if (args[3].some(e => e.kind === "writer_state_update" && e.jobId === "j")) {
        bindings.push(args[3]);
        if (store === "nested") throw Error("lost acknowledgement of late binding");
      }
      return ack;
    };
    finish.open();
    await vi.waitFor(async () => {
      const snapshot = await cold.snapshot("r", { checkpoint: true });
      expect(snapshot!.checkpoint!.intentStates[callKey]).toMatchObject({ jobId: "j", dispatchPermit, effectOutcome: "uncertain" });
      if (matched) expect(snapshot!.facts).toContainEqual(expect.objectContaining({
        type: "late_effect_reconciled", callKey, dispatchPermit, jobId: "j", outcomeSummary: "saved",
      }));
      else expect(cancel).toHaveBeenCalledOnce();
      expect(locks.activeHoldCount).toBe(drained ? 0 : 1);
    }, { timeout: 4000 });
    if (journal instanceof FileTransactionalJournal) await journal.compactRun("r");
    const after = (await reader().snapshot("r"))!;
    expect(after.terminal).toEqual(terminal);
    expect(bindings).toHaveLength(1);
    expect(bindings[0]!.some(e => e.kind === "fact" && e.event.type === "late_effect_reconciled")).toBe(matched);
    expect(after.facts.filter(f => f.type === "late_effect_reconciled")).toHaveLength(matched ? 1 : 0);
    if (drained) expect(Object.keys(after.bufferedNotifications ?? {})).toHaveLength(0);
    expect((await peer.submit("r", "done", done)).status).toBe("sealed_unconsumed");
    expect(await cold.isWriterVerifiedTerminated("r", callKey)).toBe(drained);
    expect(await cold.listUnverifiedWritersInDomain("docs")).toHaveLength(drained ? 0 : 1);
    expect(cancel).toHaveBeenCalledTimes(matched ? 0 : 1);
    if (!drained) await peer.submit("r", "proof", {
      type: "writer_termination_proof", callKey, dispatchPermit, jobId: "j", evidence: "writes drained",
    });
    await vi.waitFor(() => expect(locks.activeHoldCount).toBe(0));
    expect(starts).toBe(1);
    expect(requests).toHaveLength(1);
  } finally { finish.open(); }
}, 15000);

it.each(["lost", "other effect", "stopped", "no job", "inline", "disjoint", "same", "two effects", "one effect", "wrong then valid"] as const)(
  "admits only the original completion while a second acceptance is outstanding (%s)", async mode => {
    const rootDir = await createTempDir("job-owners");
    const reader = () => new FileTransactionalJournal({ rootDir });
    const journal = reader(), locks = new ResourceLockCoordinator();
    const { modelPort, requests } = firstTurn(["saveA", "saveB"]);
    const both = latch(), answer = latch();
    const starts = new Map<string, ToolExecutionRuntimeContext>();
    const cancels: string[] = [];
    const tools: EngineToolSpec[] = ["A", "B"].map(tag => ({
      ...base, name: "save" + tag, executionMode: "background_job", resolveResources: () => ["docs:" + tag],
      async execute(_, ctx) {
        if (starts.has(tag)) throw new Error("Repeated dispatch");
        starts.set(tag, ctx);
        if (starts.size === 2) both.open();
        await both.wait;
        if (tag === "B") {
          await answer.wait;
          if (mode === "inline") return "inline";
          if (mode === "no job") throw Object.assign(Error("unconfirmed local write"), { noExternalJob: true });
          if (mode === "stopped") throw Object.assign(Error("drained"), { writerStopped: true, effectFailedCleanly: true });
          if (mode !== "same" && mode !== "disjoint" && mode !== "two effects") throw Error("lost acceptance");
        }
        return { kind: "accepted", jobId: tag === "B" && mode === "disjoint" ? "2" : "1",
          ownerEpoch: ctx.writerEpoch, deadlineMs: Date.now() + 30000, targetResources: ["docs:" + tag],
          controlHandle: { async cancel() { cancels.push(tag); } } };
      },
      async reconcile() { return { state: "unknown" }; },
    }));
    const owner = createAgentEngine({ journal, modelPort, autoResumeParked: false, lockCoordinator: locks });
    const peer = createAgentEngine({ journal: reader(), modelPort, autoResumeParked: false });
    const handle = await owner.open("jobs", { target, input: "save", tools, limits: { maxConcurrentTools: 2 } }, "i");
    try {
      await both.wait;
      const a = starts.get("A")!, b = starts.get("B")!;
      await vi.waitFor(async () => {
        const intents = (await journal.snapshot("jobs", { checkpoint: true }))!.checkpoint!.intentStates;
        expect(intents[a.callKey]!.jobId).toBe("1");
        expect(intents[b.callKey]!.jobId).toBeUndefined();
      }, { timeout: 4000 });
      const deliver = (tag: string, key?: string) => peer.submit("jobs", "done-" + tag, {
        type: "external_job_result", jobId: "1", writerStopped: true, outcome: {
          kind: "completed", content: "result-" + tag, writeReceipt: { committed: true,
            target: "docs:" + tag, ...(key && { effectIdempotencyKey: key }) },
        },
      });
      if (mode === "wrong then valid") {
        await deliver("wrong", "different operation");
        expect(await journal.isWriterVerifiedTerminated("jobs", a.callKey)).toBe(false);
      }
      if (mode === "other effect" || mode === "two effects") await deliver("B", b.effectIdempotencyKey);
      const byEffect = mode === "two effects" || mode === "one effect" || mode === "wrong then valid";
      if (mode !== "other effect") await deliver("A", byEffect ? a.effectIdempotencyKey : undefined);
      expect(await journal.isWriterVerifiedTerminated("jobs", a.callKey)).toBe(byEffect);
      expect(await journal.isWriterVerifiedTerminated("jobs", b.callKey)).toBe(false);
      answer.open();
      await vi.waitFor(async () => expect((await handle.getSnapshot())?.parked).toBe(true), { timeout: 5000 });
      const received = byEffect || mode === "no job" || mode === "inline" || mode === "disjoint";
      await journal.compactRun("jobs");
      const cold = reader();
      expect((await cold.scanRunnable(Date.now())).runIds.includes("jobs")).toBe(received);
      expect(await cold.isWriterVerifiedTerminated("jobs", a.callKey)).toBe(received);
      const completedB = mode === "two effects";
      expect(await cold.isWriterVerifiedTerminated("jobs", b.callKey)).toBe(completedB || mode === "inline" || mode === "stopped");
      await peer.submit("jobs", "cancel", { type: "cancel" });
      const result = await (await createAgentEngine({ modelPort, journal: cold }).resume("jobs", { tools })).waitForTerminal();
      expect(result.settlements.map(s => [s.callKey, s.status, s.writeReceipt?.target])).toEqual([
        [a.callKey, received ? "ok" : "uncertain", received ? "docs:A" : undefined],
        [b.callKey, completedB || mode === "inline" ? "ok" : mode === "stopped" ? "error" : "uncertain", completedB ? "docs:B" : undefined],
      ]);
      const unresolved = result.settlements.filter(s => s.status === "uncertain").map(s => s.callKey);
      expect(result.unconfirmedEffects.map(u => u.callKey).sort()).toEqual(unresolved.sort());
      expect(result.status).toBe(unresolved.length ? "uncertain" : "cancelled");
      expect(requests).toHaveLength(1);
      const allowedStops = [...(received ? [] : ["A"]), ...(mode === "same" || mode === "disjoint" ? ["B"] : [])];
      await vi.waitFor(() => expect(cancels.sort()).toEqual(allowedStops), { timeout: 4400 });
      await cold.compactRun("jobs");
      const retained = (await reader().listUnverifiedWritersInDomain("docs")).map(w => w.callKey).sort();
      expect(retained).toEqual(unresolved);
      for (const ctx of starts.values()) if (retained.includes(ctx.callKey)) {
        await peer.submit("jobs", "drain-" + ctx.callKey, { type: "writer_termination_proof",
          callKey: ctx.callKey, dispatchPermit: ctx.dispatchPermit, evidence: "drained after observation" });
      }
      await vi.waitFor(() => expect(locks.activeHoldCount).toBe(0), { timeout: 3000 });
      expect((await reader().snapshot("jobs"))?.terminal).toEqual(result);
    } finally { answer.open(); }
  }, 16000,
);

it.each(["inline", "different", "same", "unknown", "after seal", "proof"] as const)(
  "carries the original ownership cut through sealing and a late peer reply (%s)", async mode => {
    const rootDir = await createTempDir("job-late-owner");
    const journal = new FileTransactionalJournal({ rootDir }), locks = new ResourceLockCoordinator();
    const { modelPort, requests } = firstTurn(["saveA", "saveB"]);
    const owner = createAgentEngine({ modelPort, journal, lockCoordinator: locks });
    const peer = createAgentEngine({ modelPort, journal: new FileTransactionalJournal({ rootDir }) });
    const entered = latch(), accept = latch();
    const starts = new Map<string, ToolExecutionRuntimeContext>();
    const tools: EngineToolSpec[] = ["A", "B"].map(tag => ({
      ...base, name: "save" + tag, resolveResources: () => ["docs:" + tag],
      async execute(_, ctx) {
        starts.set(tag, ctx);
        if (starts.size === 2) entered.open();
        await entered.wait;
        if (tag === "B") {
          await accept.wait;
          if (mode === "inline" || mode === "proof") return "no job";
          if (mode === "unknown" || mode === "after seal") throw Error("unconfirmed");
        }
        return { kind: "accepted", jobId: tag === "B" && mode === "different" ? "2" : "1",
          ownerEpoch: ctx.writerEpoch, deadlineMs: Date.now() + 30000, targetResources: ["docs:" + tag] };
      },
    }));
    const handle = await owner.open("late", { input: "save", target, tools }, "i");
    try {
      await entered.wait;
      const a = starts.get("A")!, b = starts.get("B")!;
      await vi.waitFor(async () => expect((await journal.snapshot("late"))!.recoveredWriters?.[a.callKey]?.jobId).toBe("1"), { timeout: 3000 });
      const completion = { type: "external_job_result" as const, jobId: "1", writerStopped: true, outcome: {
        kind: "completed" as const, content: "late evidence", writeReceipt: { committed: true, target: "docs:A",
          ...(mode === "after seal" && { effectIdempotencyKey: a.effectIdempotencyKey }) },
      } };
      if (mode === "proof") await peer.submit("late", "drained", {
        type: "writer_termination_proof", callKey: "", jobId: "1", evidence: "one job drained",
      });
      else if (mode !== "after seal") await peer.submit("late", "done", completion);
      await owner.submit(handle, "cancel", { type: "cancel" });
      const terminal = await handle.waitForTerminal();
      expect(terminal.status).toBe("uncertain");
      expect(terminal.unconfirmedEffects.map(u => u.callKey).sort()).toEqual([a.callKey, b.callKey].sort());
      expect(locks.activeHoldCount).toBe(2);
      await journal.compactRun("late");
      if (mode === "after seal") {
        await peer.submit("late", "bad", { ...completion, callKey: b.callKey });
        expect(await journal.isWriterVerifiedTerminated("late", a.callKey)).toBe(false);
        for (const id of ["done", "again"]) expect((await peer.submit("late", id, {
          ...completion, outcome: { ...completion.outcome, content: id === "done" ? "late evidence" : "duplicate" },
        })).status).toBe("run_closed");
      }
      accept.open();
      const drainedA = mode !== "same" && mode !== "unknown";
      const drainedB = mode === "inline" || mode === "proof";
      await vi.waitFor(async () => {
        const view = await journal.snapshot("late", { checkpoint: true });
        if (mode === "same" || mode === "different")
          expect(view!.checkpoint!.intentStates[b.callKey]!.jobId).toBe(mode === "same" ? "1" : "2");
        expect(await journal.isWriterVerifiedTerminated("late", a.callKey)).toBe(drainedA);
        expect(await journal.isWriterVerifiedTerminated("late", b.callKey)).toBe(drainedB);
        expect(locks.activeHoldCount).toBe(Number(!drainedA) + Number(!drainedB));
      }, { timeout: 3000 });
      await journal.compactRun("late");
      const final = (await new FileTransactionalJournal({ rootDir }).snapshot("late"))!;
      expect(final.terminal).toEqual(terminal);
      const reports = final.facts.filter(f => f.type === "late_effect_reconciled");
      // A's stop proof alone cannot supply its result. B can still return its own final text.
      expect(reports.filter(f => f.callKey === a.callKey)).toMatchObject(drainedA && mode !== "proof"
        ? [{ dispatchPermit: a.dispatchPermit, jobId: "1", outcomeSummary: "late evidence", writerStopped: true }] : []);
      expect(reports.filter(f => f.callKey === b.callKey)).toMatchObject(drainedB
        ? [{ dispatchPermit: b.dispatchPermit, outcomeSummary: "no job", writerStopped: true }] : []);
      expect(reports.filter(f => f.callKey !== a.callKey).every(f => f.callKey === b.callKey && !f.jobId && !f.writeReceipt)).toBe(true);
      expect(requests).toHaveLength(1);
      for (const ctx of starts.values()) await peer.submit("late", "release-" + ctx.callKey, {
        type: "writer_termination_proof", callKey: ctx.callKey, dispatchPermit: ctx.dispatchPermit, evidence: "drained",
      });
      await vi.waitFor(() => expect(locks.activeHoldCount).toBe(0), { timeout: 3000 });
    } finally { accept.open(); }
  }, 12000,
);

it.each(["completion", "binding"] as const)("joins the %s arriving first during a blocked seal", async first => {
  const journal = new MemoryJournal(), locks = new ResourceLockCoordinator();
  const { modelPort, requests } = firstTurn();
  const owner = createAgentEngine({ journal, modelPort, lockCoordinator: locks });
  const peer = createAgentEngine({ journal, modelPort });
  const entered = latch(), accept = latch(), sealing = latch(), commit = latch();
  const cancel = vi.fn(async () => undefined);
  let callKey = "", effectIdempotencyKey = "", starts = 0;
  const append = journal.append.bind(journal);
  journal.append = async (...args) => {
    if (args[3].some(e => e.kind === "fact" && e.event.type === "run_terminal")) {
      sealing.open();
      await commit.wait;
    }
    return append(...args);
  };
  const tool: EngineToolSpec = { ...base, async execute(_, ctx) {
    starts++;
    ({ callKey, effectIdempotencyKey } = ctx);
    entered.open();
    await accept.wait;
    return { kind: "accepted", ownerEpoch: ctx.writerEpoch, targetResources: ["docs:A"], jobId: "j",
      deadlineMs: Date.now() + 30000, controlHandle: { cancel } };
  } };
  const handle = await owner.open("r", { target, input: "save", tools: [tool] }, "input");
  const report = () => peer.submit("r", "done", { type: "external_job_result", callKey, jobId: "j",
    writerStopped: true, outcome: { kind: "completed", content: "saved",
      writeReceipt: { target: "docs:A", committed: true, effectIdempotencyKey } } });
  try {
    await entered.wait;
    await owner.submit("r", "stop", { type: "cancel" });
    await sealing.wait;
    expect(locks.activeHoldCount).toBe(1);
    if (first === "completion") await report();
    accept.open();
    if (first === "binding") {
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
      await report();
    }
    await vi.waitFor(() => expect(locks.activeHoldCount).toBe(0), { timeout: 2500 });
    expect((await journal.snapshot("r"))!.closed).toBe(false);
    commit.open();
    const terminal = await handle.waitForTerminal();
    const after = (await journal.snapshot("r"))!;
    expect(terminal.status).toBe("uncertain");
    expect(after.terminal).toEqual(terminal);
    expect(after.facts.filter(f => f.type === "late_effect_reconciled")).toMatchObject([
      { callKey, jobId: "j", outcomeSummary: "saved", writerStopped: true },
    ]);
    expect((await report()).status).toBe("consumed");
    expect(cancel).toHaveBeenCalledTimes(first === "binding" ? 1 : 0);
    expect(starts).toBe(1);
    expect(requests).toHaveLength(1);
  } finally { accept.open(); commit.open(); }
});

it.each(["verified", "unrelated", "stop only", "implicit", "failed", "text", "interrupted storage", "interrupted read"] as const)(
  "keeps the initial terminal and reconciles a late execution by original effect identity (%s)", async mode => {
    const journal = new FileTransactionalJournal({ rootDir: await createTempDir("late-receipt") });
    const { modelPort, requests } = firstTurn();
    const entered = latch(), finish = latch();
    const engine = createAgentEngine({ journal, modelPort, autoResumeParked: false });
    let key = "", permit = "", effect = "", starts = 0;
    const confirmed = mode !== "unrelated" && mode !== "stop only";
    const tool: EngineToolSpec = { ...base, async execute(_, ctx) {
      starts++;
      key = ctx.callKey;
      permit = ctx.dispatchPermit;
      effect = ctx.effectIdempotencyKey;
      entered.open();
      await finish.wait;
      if (mode === "stop only") throw Object.assign(Error("unknown"), { writerStopped: true });
      if (mode === "text") return "verified-A";
      if (mode === "failed") return { kind: "completed", content: [], isError: true,
        writeReceipt: { committed: false, target: "A" } };
      return { kind: "completed", content: "verified-A", writeReceipt: { committed: true, target: "docs:A",
        ...(mode !== "implicit" && { effectIdempotencyKey: mode === "unrelated" ? "other" : effect }) } };
    } };
    const handle = await engine.open("r", { target, input: "save", tools: [tool] }, "input");
    try {
      await entered.wait;
      await engine.submit(handle, "cancel", { type: "cancel" });
      const terminal = await handle.waitForTerminal();
      expect(terminal.status).toBe("uncertain");
      expect(await journal.listUnverifiedWritersInDomain("docs")).toHaveLength(1);
      await journal.compactRun("r");
      let attempts = 0;
      if (mode === "interrupted read") {
        const snapshot = journal.snapshot.bind(journal);
        journal.snapshot = async (...args) => {
          if (args[1]?.checkpoint && !attempts) {
            attempts++;
            throw Error("first decision snapshot unavailable");
          }
          return snapshot(...args);
        };
      }
      const append = journal.append.bind(journal);
      if (mode === "interrupted storage") journal.append = async (...args) => {
        if (!args[3].some(e => e.kind === "fact" && e.event.type === "late_effect_reconciled")) return append(...args);
        if (++attempts === 1) throw Error("before append");
        await append(...args);
        throw Error("lost confirmation");
      };
      finish.open();
      await vi.waitFor(async () => {
        expect(await journal.isWriterVerifiedTerminated("r", key)).toBe(true);
        if (confirmed)
          expect((await journal.snapshot("r"))!.facts.some(f => f.type === "late_effect_reconciled")).toBe(true);
      }, { timeout: 4000 });
      await journal.compactRun("r");
      const state = await journal.snapshot("r");
      const proofs = state!.facts.filter(f => f.type === "late_effect_reconciled");
      expect(proofs).toHaveLength(confirmed ? 1 : 0);
      if (mode === "interrupted storage") expect(attempts).toBe(2);
      if (mode === "interrupted read") expect(attempts).toBe(1);
      if (confirmed) expect(proofs[0]).toMatchObject({ callKey: key, dispatchPermit: permit, effectIdempotencyKey: effect,
        outcomeSummary: mode === "failed" ? "Job failed" : "verified-A", writerStopped: true,
        ...(mode === "failed" && { isError: true, writeReceipt: { committed: false, target: "A" } }) });
      if (mode === "implicit") expect(proofs[0]!.writeReceipt).toEqual({ committed: true, target: "docs:A" });
      expect(state!.terminal).toEqual(terminal);
      expect(requests).toHaveLength(1);
      expect(starts).toBe(1);
    } finally { finish.open(); }
  }, 12000,
);

it.each(["file", "private", "contended", "staggered", "proofs"] as const)(
  "delivers each late operation through its own dispatch and releases its target (%s)", async mode => {
    const root = await createTempDir("late-operations");
    const file = (i: number) => join(root, i + ".txt");
    const open = () => new FileTransactionalJournal({ rootDir: join(root, "ledger") });
    const journal = mode === "file" ? open() : mode === "private" ? undefined : new MemoryJournal();
    const locks = new ResourceLockCoordinator(), ready = latch();
    const gates = Array.from({ length: 9 }, latch);
    const started = new Map<number, Pick<ToolExecutionRuntimeContext, "callKey" | "effectIdempotencyKey" | "dispatchPermit">>();
    const tools = gates.map((gate, i): EngineToolSpec => ({
      ...base, name: "save" + i, resolveResources: () => ["docs:" + i],
      async execute(_, { callKey, effectIdempotencyKey, dispatchPermit }) {
        started.set(i, { callKey, effectIdempotencyKey, dispatchPermit });
        if (started.size === gates.length) ready.open();
        await gate.wait;
        appendFileSync(file(i), "first\n");
        if (mode === "proofs") throw Object.assign(Error("no result"), { writerStopped: true, noExternalJob: true });
        return { kind: "completed", content: "return " + i, writeReceipt: {
          committed: true, target: "docs:" + i, ...(i % 2 === 0 && { effectIdempotencyKey }),
        } };
      },
    }));
    const { modelPort, requests } = firstTurn(tools.map(t => t.name));
    const engine = createAgentEngine({ journal, modelPort, lockCoordinator: locks });
    const handle = await engine.open("original", { target, input: "save", tools,
      limits: { maxConcurrentTools: tools.length, deadlineMs: 12000 } }, "i");
    const end = handle.waitForTerminal();
    try {
      await Promise.race([ready.wait, end.then(() => { throw Error("not all operations started"); })]);
      await engine.submit(handle, "stop", { type: "cancel" });
      const terminal = await end;
      expect(terminal.status).toBe("uncertain");
      expect(terminal.unconfirmedEffects).toHaveLength(tools.length);
      expect(locks.activeHoldCount).toBe(tools.length);
      if (mode === "file") await open().compactRun("original");
      let attempts = 0;
      if (mode === "contended" && journal) {
        const append = journal.append.bind(journal);
        journal.append = async (...args) => {
          if (args[3].some(e => e.kind === "fact" && e.event.type === "late_effect_reconciled")) {
            attempts++;
            // As on disk, concurrent proposals can all finish reading before the first write lands.
            await new Promise<void>(resolve => setImmediate(resolve));
          }
          return append(...args);
        };
      }
      for (const gate of gates) {
        gate.open();
        if (mode === "staggered") await new Promise<void>(resolve => setImmediate(resolve));
      }
      const reader = mode === "file" ? open() : journal;
      const results = async () => (await handle.getSnapshot())!.facts.filter(f => f.type === "late_effect_reconciled");
      await vi.waitFor(async () => {
        expect(locks.activeHoldCount).toBe(0);
        if (reader) expect(await reader.listUnverifiedWritersInDomain("docs")).toEqual([]);
        expect(await results()).toHaveLength(mode === "proofs" ? 0 : tools.length);
      }, { timeout: 4000 });
      if (mode === "file") await open().compactRun("original");
      const state = (await (mode === "file" ? open().snapshot("original") : handle.getSnapshot()))!;
      expect(state.terminal).toEqual(terminal);
      const receipts = state.facts.filter(f => f.type === "late_effect_reconciled");
      expect(receipts).toHaveLength(mode === "proofs" ? 0 : tools.length);
      if (mode === "contended") {
        // No outside writes. Each losing operation needs at most one fresh proposal.
        expect(attempts).toBeGreaterThan(tools.length);
        expect(attempts).toBeLessThanOrEqual(2 * tools.length - 1);
      }
      for (const [i, identity] of started) {
        expect(readFileSync(file(i), "utf8")).toBe("first\n");
        if (mode !== "proofs") expect(receipts.filter(f => f.callKey === identity.callKey)).toMatchObject([{
          ...identity, outcomeSummary: "return " + i, writerStopped: true,
          writeReceipt: { committed: true, target: "docs:" + i },
        }]);
      }
      expect(requests).toHaveLength(1);
      if (mode !== "file") return;
      const fresh = createAgentEngine({ journal: open(), modelPort: firstTurn(tools.map(t => t.name)).modelPort });
      const successor = await fresh.open("new", { input: "save again", target, limits: { deadlineMs: 5000 },
        tools: tools.map((tool, i) => ({ ...tool, async execute() { appendFileSync(file(i), "new\n"); return "done"; } })),
      }, "i");
      expect((await successor.waitForTerminal()).status).toBe("completed");
      for (const i of started.keys()) expect(readFileSync(file(i), "utf8")).toBe("first\nnew\n");
      expect((await open().snapshot("original"))!.terminal).toEqual(terminal);
    } finally { for (const gate of gates) gate.open(); }
  }, 20000,
);

it.each(["active", "changing head", "slow conflict", "outage", "readback", "reattach", "report first", "execution first"] as const)(
  "records one result when the original delivery meets another commit (%s)", async mode => {
    const journal = new MemoryJournal(), { modelPort, requests } = firstTurn();
    const owner = createAgentEngine({ journal, modelPort }), peer = createAgentEngine({ journal, modelPort });
    const entered = latch(), finish = latch();
    const reading = latch(), reply = latch();
    let callKey = "", dispatchPermit = "", starts = 0, conflicts = 0, attempts = 0, readFault = false;
    const h = await owner.open("r", { target, input: "save", tools: [{ ...base, async execute(_, ctx) {
      ({ callKey, dispatchPermit } = ctx);
      starts++;
      entered.open();
      await finish.wait;
      return { kind: "completed", content: "ok", writeReceipt: { target: "docs:A", committed: true } };
    } }] }, "i");
    try {
      await entered.wait;
      if (mode !== "active") await owner.submit(h, "stop", { type: "cancel" });
      const end = h.waitForTerminal();
      if (mode !== "active") expect((await end).status).toBe("uncertain");
      const report = () => peer.submit("r", "reported", {
        type: "late_reconciliation_receipt", callKey, dispatchPermit, outcomeSummary: "reported independently",
        writerStopped: mode === "execution first",
      });
      if (mode === "report first") await report();
      if (mode === "reattach") {
        const snapshot = journal.snapshot.bind(journal);
        journal.snapshot = async (...args) => {
          if (args[1]?.checkpoint && !readFault) {
            readFault = true;
            reading.open();
            await reply.wait;
          }
          return snapshot(...args);
        };
      }
      const append = journal.append.bind(journal);
      journal.append = async (...args) => {
        if (!args[3].some(e => e.kind === "fact" &&
            e.event.type === (mode === "active" ? "tool_settled" : "late_effect_reconciled"))) return append(...args);
        attempts++;
        if (mode === "active" && attempts === 1) throw Error("first delivery interrupted");
        if ((mode === "slow conflict" || mode === "outage") && attempts === 1) {
          reading.open();
          await reply.wait;
          if (mode === "outage") throw Error("storage unavailable");
        }
        if (mode === "changing head" && conflicts < 11) {
          await peer.submit("r", "new" + ++conflicts, { type: "append_input", parts: [{ type: "text", text: "next" }] });
        }
        if (mode === "readback" && attempts === 1) {
          const read = journal.read.bind(journal);
          journal.read = async (...args) => {
            if (!readFault) { readFault = true; throw Error("readback interrupted"); }
            return read(...args);
          };
          throw Error("append interrupted");
        }
        const committed = await append(...args);
        if (mode === "readback") throw Error("confirmation lost");
        return committed;
      };
      finish.open();
      const t = await end;
      if (mode === "slow conflict" || mode === "outage") {
        await reading.wait;
        if (mode === "slow conflict") expect((await peer.submit("r", "later", {
          type: "append_input", parts: [{ type: "text", text: "next" }],
        })).status).toBe("run_closed");
        await new Promise(resolve => setTimeout(resolve, 3200));
        reply.open();
      }
      if (mode === "reattach") {
        await reading.wait;
        expect(await (await peer.resume("r")).waitForTerminal()).toEqual(t);
        expect(await journal.isWriterVerifiedTerminated("r", callKey)).toBe(true);
        reply.open();
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(attempts).toBe(1);
      }
      await vi.waitFor(async () => expect(await journal.isWriterVerifiedTerminated("r", callKey)).toBe(true));
      if (mode === "execution first") await report();
      const s = (await h.getSnapshot())!;
      expect(s.terminal).toEqual(t);
      expect(s.facts.filter(f => f.type === "tool_settled")).toHaveLength(1);
      const late = s.facts.filter(f => f.type === "late_effect_reconciled");
      expect(late).toHaveLength(mode === "active" ? 0 : 1);
      if (mode !== "active") expect(late[0]).toMatchObject({ callKey, dispatchPermit,
        outcomeSummary: mode === "report first" ? "reported independently" : "ok" });
      else expect(t.settlements[0]?.writeReceipt?.committed).toBe(true);
      if (mode === "changing head") expect(conflicts).toBe(11);
      if (mode === "slow conflict" || mode === "outage") expect(attempts).toBe(2);
      if (mode === "readback") {
        expect(readFault).toBe(true);
        expect(attempts).toBe(2);
      }
      expect(starts).toBe(1);
      expect(requests).toHaveLength(mode === "active" ? 2 : 1);
    } finally { finish.open(); reply.open(); }
  }, 6500,
);

it.each(["job", "permit"])("recognizes a single job reported by its %s first", async first => {
  const journal = new FileTransactionalJournal({ rootDir: await createTempDir("job-reports") });
  const { modelPort, requests } = firstTurn();
  const engine = createAgentEngine({ journal, modelPort, autoResumeParked: false });
  let callKey = "", dispatchPermit = "";
  const h = await engine.open("r", { target, input: "save", tools: [{ ...base, executionMode: "background_job", async execute(_, ctx) {
    ({ callKey, dispatchPermit } = ctx);
    return { kind: "accepted", ownerEpoch: ctx.writerEpoch, jobId: "j", targetResources: ["docs:A"], deadlineMs: Date.now() + 30000 };
  } }] }, "i");
  for await (const { event } of engine.observe(h)) {
    if (event.type === "run_parked" || event.type === "run_terminal") break;
  }
  expect((await h.getSnapshot())?.parked).toBe(true);
  const peer = createAgentEngine({ journal, modelPort });
  await peer.submit("r", "stop", { type: "cancel" });
  const terminal = await (await peer.resume("r", { reconnect: { inputId: "i", cancelOnly: true } })).waitForTerminal();
  expect(terminal.status).toBe("uncertain");
  await journal.compactRun("r");
  if (first === "job") {
    const read = journal.snapshot.bind(journal);
    journal.snapshot = async (...args) => {
      const head = await read(...args);
      return head && { ...head, recoveredWriters: undefined };
    };
  }
  const report = (id: string, stopped: boolean) => peer.submit("r", id, {
    type: "late_reconciliation_receipt", callKey, outcomeSummary: id, writerStopped: stopped,
    ...(id === "job" ? { jobId: "j" } : { dispatchPermit }),
  });
  expect((await report(first, false)).status).toBe("consumed");
  expect(await journal.isWriterVerifiedTerminated("r", callKey)).toBe(false);
  expect((await report(first === "job" ? "permit" : "job", true)).status).toBe("consumed");
  expect(await journal.isWriterVerifiedTerminated("r", callKey)).toBe(true);
  const append = journal.append.bind(journal);
  let advanced = 0;
  journal.append = async (...args) => {
    if (advanced < 7 && args[3].some(e => e.kind === "command_receipt" && e.commandId === "done")) {
      await engine.submit("r", "next" + ++advanced, { type: "append_input", parts: [{ type: "text", text: "later" }] });
    }
    return append(...args);
  };
  const finished = { type: "external_job_result" as const, callKey, jobId: "j", writerStopped: true,
    outcome: { kind: "completed" as const, content: "done" } };
  const original = await peer.submit("r", "done", finished);
  expect(advanced).toBe(7);
  expect(original.status).toBe("run_closed");
  expect(await peer.submit("r", "done", finished)).toEqual(original);
  const state = (await h.getSnapshot())!;
  expect(state.terminal).toEqual(terminal);
  expect(state.facts.filter(f => f.type === "late_effect_reconciled")).toMatchObject([{ callKey, outcomeSummary: first }]);
  expect(requests).toHaveLength(1);
});

it.each([false, true])("a committed result awaiting its reply cannot block a second dispatch or an unrelated run (conflict %s)", async conflict => {
  const journal = new MemoryJournal(), ack = latch(), committed = latch(), ready = latch();
  const gates = [latch(), latch()];
  const names = ["a", "b"], { modelPort, requests } = firstTurn(names);
  const owner = createAgentEngine({ journal, modelPort });
  const writes: string[] = [];
  let started = 0, withheld = 0;
  const h = await owner.open("pending", { target, input: "both", tools: names.map((name, i) => ({
    ...base, name, resolveResources: () => ["docs:" + name], async execute() {
      if (++started === 2) ready.open();
      await gates[i]!.wait;
      writes.push(name);
      return name;
    },
  })) }, "i");
  try {
    await ready.wait;
    await owner.submit(h, "stop", { type: "cancel" });
    const terminal = await h.waitForTerminal();
    expect(terminal.unconfirmedEffects).toHaveLength(2);
    const append = journal.append.bind(journal);
    const advanced = new Set<string>();
    journal.append = async (...args) => {
      const [fact] = args[3].flatMap(e => e.kind === "fact" && e.event.type === "late_effect_reconciled" ? [e.event] : []);
      const id = fact?.callKey;
      if (conflict && id && !advanced.has(id)) {
        advanced.add(id);
        await owner.submit("pending", "advance-" + id, { type: "append_input", parts: [{ type: "text", text: "later" }] });
      }
      const reply = await append(...args);
      if (fact?.outcomeSummary === "a") {
        withheld++;
        committed.open();
        await ack.wait;
      }
      return reply;
    };
    gates[0]!.open();
    await committed.wait;
    gates[1]!.open();
    const peer = createAgentEngine({ journal, modelPort: firstTurn().modelPort });
    const independent = await peer.open("independent", { input: "another", target, tools: [{
      ...base, async execute() { writes.push("independent"); return "ok"; },
    }] }, "i");
    expect((await independent.waitForTerminal()).status).toBe("completed");
    await vi.waitFor(async () => expect((await h.getSnapshot())!.facts.filter(f => f.type === "late_effect_reconciled"))
      .toMatchObject([{ outcomeSummary: "a" }, { outcomeSummary: "b" }]));
    expect([started, withheld, requests.length]).toEqual([2, 1, 1]);
    expect(advanced.size).toBe(conflict ? 2 : 0);
    expect(writes.sort()).toEqual(["a", "b", "independent"]);
    expect((await h.getSnapshot())!.terminal).toEqual(terminal);
  } finally {
    gates.forEach(gate => gate.open());
    ack.open();
  }
});

it.each(["original", "normal", "wrong", "post-commit error", "no change"] as const)(
  "checks the actual execution's result before consuming it (%s)", async mode => {
    const { modelPort, requests } = firstTurn();
    const journal = mode === "original" ? undefined : new MemoryJournal();
    const owner = createAgentEngine({ modelPort, journal });
    const entered = latch(), finish = latch();
    const tool: EngineToolSpec = { ...base, async execute() {
      entered.open();
      await finish.wait;
      return { kind: "completed", content: "recorded", isError: mode === "post-commit error",
        writeReceipt: { committed: mode !== "no change", target: "A",
        ...(mode === "wrong" && { effectIdempotencyKey: "another" }) } };
    } };
    const h = await owner.open("r", { target, input: "save", tools: [tool] }, "i");
    const end = h.waitForTerminal();
    try {
      await entered.wait;
      if (mode === "original") await owner.submit(h, "c", { type: "cancel" });
      else finish.open();
      const terminal = await end;
      const uncertain = mode === "original" || mode === "wrong";
      expect(terminal.status).toBe(uncertain ? "uncertain" : "completed");
      expect(terminal.settlements.map(s => s.status)).toEqual([uncertain ? "uncertain" : mode === "post-commit error" ? "error" : "ok"]);
      if (journal) {
        const issued = (await journal.snapshot("r", { checkpoint: true }))!.checkpoint!.intentStates[terminal.settlements[0]!.callKey]!;
        expect(issued.effectOutcome).toBe(uncertain ? "uncertain" : mode === "no change" ? "failed" : "committed");
      }
      if (mode === "wrong") expect(terminal.settlements[0]!.writeReceipt).toBeUndefined();
      finish.open();
      if (mode === "original") await vi.waitFor(async () => {
        const state = await h.getSnapshot();
        expect(state!.terminal).toEqual(terminal);
        expect(state!.facts.filter(f => f.type === "late_effect_reconciled")).toMatchObject([
          { callKey: terminal.unconfirmedEffects[0]!.callKey, outcomeSummary: "recorded" },
        ]);
      });
      // Only cancellation closes this tool turn. Otherwise the model receives its result, including uncertainty.
      expect(requests).toHaveLength(mode === "original" ? 1 : 2);
      expect(new Set(requests).size).toBe(requests.length);
    } finally { finish.open(); }
  },
);

it.each(["implicit", "wrong", "stop"] as const)(
  "checks the issued identity when recovering through the original receipt authority (%s)", async mode => {
    const journal = new MemoryJournal();
    const { modelPort, requests } = firstTurn();
    const entered = latch(), finish = latch();
    const sent: string[][] = [], read: string[][] = [];
    const owner = createAgentEngine({ modelPort, journal });
    const h = await owner.open("r", { target, input: "save", tools: [{ ...base, async execute(_, ctx) {
      sent.push([ctx.callKey, ctx.dispatchPermit, ctx.effectIdempotencyKey]);
      entered.open();
      await finish.wait;
      throw Object.assign(Error("lost response"), { writerStopped: true });
    } }] }, "i");
    const prior = h.waitForTerminal().catch(() => undefined);
    const peer = createAgentEngine({ modelPort, journal, autoResumeParked: false, async readEffectReceipt(issued) {
      read.push([issued.callKey, issued.dispatchPermit!, issued.effectIdempotencyKey]);
      if (mode === "stop") return { state: "unknown", writerStopped: true };
      return { state: "committed", writerStopped: true,
        outcome: { kind: "completed", content: "confirmed", writeReceipt: { target: "A", committed: true,
          ...(mode === "wrong" && { effectIdempotencyKey: "other" }) } } };
    } });
    try {
      await entered.wait;
      await peer.submit("r", "c", { type: "cancel" });
      const terminal = await (await peer.resume("r", { reconnect: { inputId: "i", cancelOnly: true } })).waitForTerminal();
      expect(sent).toHaveLength(1);
      expect(read).toEqual(sent);
      expect(terminal.status).toBe(mode === "implicit" ? "cancelled" : "uncertain");
      expect(terminal.settlements[0]?.writeReceipt?.committed).toBe(mode === "implicit" ? true : undefined);
      expect(await journal.listUnverifiedWritersInDomain("docs")).toHaveLength(mode === "wrong" ? 1 : 0);
      expect(requests).toHaveLength(1);
    } finally { finish.open(); await prior; }
  },
);

it("records a late committed lookup without a second output or a stop, then releases only on proof", async () => {
  const rootDir = await createTempDir("committed-lookup");
  const journal = new FileTransactionalJournal({ rootDir });
  const { modelPort, requests } = firstTurn();
  const owner = createAgentEngine({ modelPort, journal, autoResumeParked: false });
  const peer = createAgentEngine({ modelPort, journal: new FileTransactionalJournal({ rootDir }), autoResumeParked: false });
  const lookup = latch(), finish = latch();
  let permit = "", starts = 0;
  const ids: string[] = [];
  const tool: EngineToolSpec = { ...base, executionMode: "background_job",
    async execute(_, ctx) {
      starts++;
      permit = ctx.dispatchPermit;
      return { kind: "accepted", ownerEpoch: ctx.writerEpoch, jobId: "j", targetResources: ["docs:A"], deadlineMs: Date.now() + 60000 };
    },
    async reconcile(id) {
      ids.push(id);
      lookup.open();
      await finish.wait;
      return { state: "committed" };
    },
  };
  const h = await owner.open("r", { target, input: "save", tools: [tool] }, "i");
  try {
    for await (const { event } of owner.observe(h)) {
      if (event.type === "run_parked" || event.type === "run_terminal") break;
    }
    expect((await h.getSnapshot())?.parked).toBe(true);
    await journal.compactRun("r");
    await peer.submit("r", "c", { type: "cancel" });
    const resumed = await peer.resume("r", { tools: [tool] });
    await lookup.wait;
    const terminal = await resumed.waitForTerminal();
    expect(terminal.status).toBe("uncertain");
    const key = terminal.unconfirmedEffects[0]!.callKey;
    finish.open();
    const receipts = async () => (await journal.snapshot("r"))!.facts.filter(f => f.type === "late_effect_reconciled");
    await vi.waitFor(async () => expect(await receipts()).toMatchObject([
      { callKey: key, jobId: "j", dispatchPermit: permit, outcomeSummary: 'Reconciled committed effect for "save".' },
    ]), { timeout: 4000 });
    expect(await journal.listUnverifiedWritersInDomain("docs")).toHaveLength(1);
    await peer.submit("r", "settled", { type: "external_job_result", callKey: key, jobId: "j",
      writerStopped: true, outcome: { kind: "completed", content: "done" } });
    await journal.compactRun("r");
    expect(await receipts()).toHaveLength(1);
    expect(await journal.listUnverifiedWritersInDomain("docs")).toHaveLength(0);
    expect((await h.getSnapshot())!.terminal).toEqual(terminal);
    expect(ids).toEqual(["j"]);
    expect(starts).toBe(1);
    expect(requests).toHaveLength(1);
  } finally { finish.open(); }
}, 15000);
