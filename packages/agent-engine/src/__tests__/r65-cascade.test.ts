import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { createTempDir } from "@zhixing-ai/test-utils";
import { expect, it, vi } from "vitest";
import {
  createAgentEngine, DefaultPolicyGate, FileTransactionalJournal, IntersectedSubRunPolicyGate,
  RunTreeCoordinator, StaleWriterEpochError, wrapPolicyGateWithUnattendedPolicy as wrap,
  type EngineToolSpec, type ModelPort, type ModelStreamFrame, type PolicyGate,
} from "../durable.js";

const target = { provider: "fixture", endpoint: "local", authDomain: "test", protocol: "openai-responses", model: "m" };
const transfer = { parentRunId: "p", childRunId: "c", transferId: "transfer", controllerId: "background" };

function latch() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

function* calls(names: string[]): Iterable<ModelStreamFrame> {
  for (const [sourceIndex, name] of names.entries()) {
    const id = { sourceIndex, providerCallId: "call-" + name };
    yield { type: "tool_call_start", ...id, name };
    yield { type: "tool_call_delta", ...id, argsFragment: "{}" };
    yield { type: "tool_call_end", ...id };
  }
  yield { type: "turn_end", stopReason: "tool_use" };
}

it.each(["cancel-first", "cancel-at-commit", "detach-first", "parent-detached"])(
  "keeps the committed ancestor's cancellation boundary through a descendant transfer (%s)", async order => {
    const rootDir = await createTempDir("cascade-transfer");
    const journal = new FileTransactionalJournal({ rootDir });
    const reader = new FileTransactionalJournal({ rootDir });
    const entered = new Map(["r", "p", "c"].map(id => [id, latch()]));
    const cascade = latch(), proceed = latch(), finish = latch(), transferPending = latch(), commit = latch();
    const write = vi.fn(async () => "written");
    let requests = 0;
    const modelPort: ModelPort = {
      canContinue: () => false,
      async *stream({ runId }) {
        entered.get(runId)!.release();
        if (runId === "c" && ++requests === 1) {
          await finish.promise;
          return yield* calls(["write"]);
        }
        await finish.promise;
        yield { type: "text_delta", text: "done" };
        yield { type: "turn_end", stopReason: "end_turn" };
      },
    };
    const engine = createAgentEngine({ journal, modelPort });
    const peer = createAgentEngine({ journal: reader, modelPort });
    const root = await engine.open("r", { target, input: "root", tools: [
      { name: "write", version: "1", effectClass: "external", schema: { type: "object" }, execute: write },
    ] }, "r-in");
    await entered.get("r")!.promise;
    const parent = await engine.spawnSubRun!("r", { runId: "p", input: "parent" }, "p-in");
    await entered.get("p")!.promise;
    const child = await engine.spawnSubRun!("p", { runId: "c", input: "child" }, "c-in");
    await entered.get("c")!.promise;
    const apply = journal.commitMultiRun.bind(journal);
    vi.spyOn(journal, "commitMultiRun").mockImplementation(async ops => {
      if (ops.some(op => op.runId === "p" && op.entries.some(e => e.kind === "fact" && e.event.type === "cancel_accepted"))) {
        cascade.release();
        await proceed.promise;
      }
      return apply(ops);
    });
    const move = reader.commitMultiRun.bind(reader);
    vi.spyOn(reader, "commitMultiRun").mockImplementation(async ops => {
      if (order === "cancel-at-commit" && ops.some(op => op.runId === "c")) {
        transferPending.release();
        await commit.promise;
      }
      return move(ops);
    });
    if (order === "cancel-first") {
      // The optional convenience field may be absent on a forwarding journal.
      const read = reader.snapshot.bind(reader);
      vi.spyOn(reader, "snapshot").mockImplementation(async (...args) => {
        const snap = await read(...args);
        return snap && { ...snap, parentRunId: undefined };
      });
    }
    const survives = order === "detach-first" || order === "parent-detached";
    try {
      const prior = order === "detach-first" ? await peer.detachSubRun!(transfer) : undefined;
      if (order === "parent-detached") expect((await peer.detachSubRun!({
        ...transfer, parentRunId: "r", childRunId: "p", transferId: "earlier",
      })).detached).toBe(true);
      const pending = order === "cancel-at-commit" ? peer.detachSubRun!(transfer) : undefined;
      if (pending) await transferPending.promise;
      expect((await engine.submit(root, "stop", { type: "cancel" })).status).toBe("consumed");
      if (!survives) await cascade.promise;
      expect((await journal.snapshot("r"))?.cancelAccepted).toBe(true);
      expect((await journal.snapshot("p"))?.cancelAccepted).toBe(false);
      if (order === "cancel-first") {
        await expect(engine.spawnSubRun!("p", { runId: "late", input: "late" }, "late-in")).rejects.toThrow(/foreground child/);
        expect(await journal.snapshot("late")).toBeUndefined();
      }
      commit.release();
      const result = await (pending ?? peer.detachSubRun!(transfer));
      if (prior) expect(result).toEqual(prior);
      expect(result).toMatchObject(survives ? { detached: true } : { detached: false, reason: "parent_cancelled" });
    } finally {
      proceed.release();
      commit.release();
      finish.release();
      await Promise.all([root, parent, child].map(handle => handle.waitForTerminal()));
    }
    expect((await journal.snapshot("c"))?.facts.filter(f => f.type === "subrun_promoted_to_background"))
      .toHaveLength(survives ? 1 : 0);
    expect(write).toHaveBeenCalledTimes(survives ? 1 : 0);
    expect(requests).toBe(survives ? 2 : 1);
  }, 20000,
);

it.each([
  ["before", "cold"], ["before", "hot"], ["during", "cold"], ["after", "cold"],
  ["detached", "cold"], ["parent-detached", "cold"], ["before", "attached"], ["all", "cold"],
] as const)("retains the committed permission intersection across promotion (%s, %s)", async (cut, driver) => {
  const rootDir = await createTempDir("child-authority");
  const journal = new FileTransactionalJournal({ rootDir });
  const reader = new FileTransactionalJournal({ rootDir });
  const finish = latch(), entered = latch(), parentReady = latch();
  const ran: string[] = [];
  const tools: EngineToolSpec[] = ["pause", "write"].map(name => ({
    name, version: "1", effectClass: name === "pause" ? "pure_read" : "external", schema: { type: "object" },
    async execute() { ran.push(name); return "ok"; },
  }));
  const policyGate = new DefaultPolicyGate({ allowedTools: ["pause", "write"], approvalRequiredTools: ["pause"] });
  let step = 0;
  const modelPort: ModelPort = {
    canContinue: () => false,
    async *stream({ runId }) {
      if (runId !== "c") {
        (runId === "r" ? entered : parentReady).release();
        await finish.promise;
      } else {
        step++;
        if (step === 1 && cut !== "all") return yield* calls(["pause"]);
        if (step === (cut === "all" ? 1 : 2)) return yield* calls(["write"]);
      }
      yield { type: "text_delta", text: "done" };
      yield { type: "turn_end", stopReason: "end_turn" };
    },
  };
  const engine = createAgentEngine({ journal, modelPort, autoResumeParked: false });
  const peer = createAgentEngine({ journal: reader, modelPort, autoResumeParked: false });
  const root = await engine.open("r", { target, input: "root", governance: { policyGate }, tools }, "r-in");
  await entered.promise;
  const revoke = async () => {
    expect((await peer.submit("r", "withdraw", {
      type: "revoke_permission", ...(cut === "all" ? {} : { toolName: "write" }),
    })).status).toBe("consumed");
  };
  try {
    if (cut === "before" || cut === "all") await revoke();
    const parent = await engine.spawnSubRun!("r", { runId: "p", input: "parent" }, "p-in");
    await parentReady.promise;
    if (cut === "parent-detached") {
      expect((await peer.detachSubRun!({
        ...transfer, parentRunId: "r", childRunId: "p", transferId: "first",
      })).detached).toBe(true);
      await revoke();
    }
    const apply = journal.commitMultiRun.bind(journal);
    let raced = false;
    if (cut === "during") vi.spyOn(journal, "commitMultiRun").mockImplementation(async ops => {
      if (!raced && ops.some(op => op.runId === "c" && op.create)) {
        raced = true;
        await revoke();
      }
      return apply(ops);
    });
    const child = await engine.spawnSubRun!("p", { runId: "c", input: "child" }, "c-in");
    if (cut === "during") expect(raced).toBe(true);
    if (cut === "all") {
      const terminal = await child.waitForTerminal();
      expect((await reader.snapshot("c"))?.allToolsRevoked).toBe(true);
      expect(terminal.settlements).toMatchObject([{ status: "denied", notStartedReason: "permission_revoked" }]);
      expect(ran).toEqual([]);
    } else {
      const requestId = await vi.waitFor(async () => {
        const state = await reader.snapshot("c");
        expect(state?.parked).toBe(true);
        expect(engine.getActiveDriverCount!()).toBe(2);
        const parked = state?.facts.find(f => f.type === "run_parked");
        if (!parked) throw Error("Missing approval");
        return parked.requestIdOrJobId;
      }, { timeout: 5000 });
      if (cut === "after") await revoke();
      if (driver !== "attached") expect((await peer.detachSubRun!(transfer)).detached).toBe(true);
      if (cut === "detached") await revoke();
      const wake = driver === "hot" ? engine : peer;
      await wake.submit("c", "approve", { type: "approval_decision", requestId, approved: true });
      const result = await (await wake.resume("c", { tools })).waitForTerminal();
      const allowed = cut === "detached" || cut === "parent-detached";
      expect(result.status).toBe("completed");
      expect(step).toBe(3);
      expect(ran).toEqual(allowed ? ["pause", "write"] : ["pause"]);
      expect(result.settlements).toMatchObject([{ status: "ok" }, allowed ? { status: "ok" }
        : { status: "denied", notStartedReason: "permission_revoked" }]);
      expect((await reader.snapshot("c"))?.revokedTools).toEqual(allowed ? [] : ["write"]);
    }
    finish.release();
    await parent.waitForTerminal();
  } finally {
    finish.release();
    await root.waitForTerminal();
  }
}, 20000);

it.each(["retained", "same", "fresh", "interactive", "assigned", "declined", "late profile"] as const)(
  "keeps the issuing port's own approval decision across handoff (%s)", async mode => {
    const rootDir = await createTempDir("approval-response");
    const journal = new FileTransactionalJournal({ rootDir });
    const names = ["pause", "lookup"], effects: string[] = [];
    const tools: EngineToolSpec[] = names.map(name => ({
      name, version: "1", effectClass: "pure_read", schema: { type: "object" },
      async execute() { effects.push(name); return "seen"; },
    }));
    let step = 0, cursor = 0;
    const modelPort: ModelPort = { canContinue: () => false, async *stream() {
      if (step < names.length) return yield* calls([names[step++]!]);
      yield { type: "turn_end", stopReason: "end_turn" };
    } };
    const profile = { mode: "narrow_allow_within_profile", allowedTools: names } as const;
    function office(): PolicyGate {
      const ask = new DefaultPolicyGate({ allowedTools: names, approvalRequiredTools: names });
      const immediate = wrap(ask, { ...profile, allowedTools: ["lookup"] });
      return { authorityId: "office", authorize: ctx =>
        (ctx.toolName === "lookup" && mode !== "late profile" ? immediate : ask).authorize(ctx) };
    }
    const first = createAgentEngine({ journal, modelPort, autoResumeParked: false });
    const next = mode === "retained" ? first : createAgentEngine({
      journal: new FileTransactionalJournal({ rootDir }), modelPort, autoResumeParked: false,
    });
    const gate = office();
    const unattendedPolicy = mode === "interactive" || mode === "declined" ? { ...profile, approval: "interactive" as const }
      : mode === "assigned" ? { mode: "park_for_assignee" as const, assignee: "owner", maxApprovalWaitMs: 60_000 } : undefined;
    async function observe(engine: typeof first) {
      for await (const state of engine.observe("r", cursor)) {
        cursor = state.cursor;
        if (state.event.type === "run_parked" || state.event.type === "run_terminal") break;
      }
      return (await journal.snapshot("r"))!;
    }
    await first.open("r", { target, input: "read", tools, governance: { policyGate: gate }, unattendedPolicy }, "i");
    const pause = (await observe(first)).pendingApprovals![0]!.ticket;
    expect(pause.toolName).toBe("pause");
    expect(effects).toEqual([]);
    await next.submit("r", "approve", { type: "approval_decision", requestId: pause.requestId, approved: true });
    const policyGate = mode === "same" ? gate : mode === "late profile" ? wrap(office(), profile) : office();
    await next.resume("r", next === first ? undefined : { tools, governance: { policyGate } });
    const state = await observe(next);
    const manual = !!unattendedPolicy || mode === "late profile";
    const allowed = mode !== "declined" && mode !== "late profile";
    expect(state.parked).toBe(manual);
    expect(state.facts.filter(f => f.type === "approval_requested").map(f => f.ticket.toolName))
      .toEqual(manual ? names : ["pause"]);
    if (manual) {
      const lookup = state.pendingApprovals![0]!.ticket;
      if (mode === "assigned") expect(lookup.subject).toBe("owner");
      await next.submit("r", "answer", { type: "approval_decision", requestId: lookup.requestId, approved: allowed });
      await next.resume("r");
    }
    const end = manual ? await observe(next) : state;
    expect(end.terminal?.status).toBe("completed");
    expect(end.terminal?.settlements.map(s => s.status)).toEqual(["ok", allowed ? "ok" : "denied"]);
    const starts = (await journal.read("r")).map(r => r.entry).filter(e => e.kind === "dispatch_intent");
    expect(starts.map(e => [e.toolName, !!e.approval?.automatic])).toEqual(allowed
      ? [["pause", false], ["lookup", !manual]] : [["pause", false]]);
    expect(effects).toEqual(allowed ? names : ["pause"]);
  }, 15_000,
);

class Issuer extends DefaultPolicyGate {
  override get authorityId() { return "sales"; }
  override authorize(ctx: Parameters<PolicyGate["authorize"]>[0]) {
    const answer = super.authorize(ctx);
    return answer.decision !== "require_approval" ? answer :
      { ...answer, ticket: { ...answer.ticket, requestId: "sales:" + ctx.callKey } };
  }
}

it.each(["retained", "rebound", "changed", "removed"] as const)(
  "keeps mandatory tools and the issuer's own ticket together (%s)", async mode => {
    const rootDir = await createTempDir("approval-issuer");
    const journal = new FileTransactionalJournal({ rootDir });
    const names = ["pause", "save"], effects: string[] = [];
    let step = 0;
    const modelPort: ModelPort = { canContinue: () => false, async *stream() {
      if (step < names.length) return yield* calls([names[step++]!]);
      yield { type: "turn_end", stopReason: "end_turn" };
    } };
    const tools: EngineToolSpec[] = names.map(name => ({
      name, version: "1", effectClass: name === "save" ? "stateful_local" : "pure_read",
      schema: { type: "object" }, resolveResources: () => ["file:x"],
      async execute() { effects.push(name); return "ok"; },
    }));
    class Relaxed extends Issuer {
      override authorize(ctx: Parameters<PolicyGate["authorize"]>[0]) {
        return ctx.toolName === "save" ? { decision: "allow" as const, policyRev: "2" } : super.authorize(ctx);
      }
    }
    const policy = { allowedTools: names, approvalRequiredTools: names };
    const first = createAgentEngine({ modelPort, journal, autoResumeParked: false });
    const next = mode === "retained" ? first : createAgentEngine({
      modelPort, journal: new FileTransactionalJournal({ rootDir }), autoResumeParked: false,
    });
    const assigned = { mode: "park_for_assignee", assignee: "owner", maxApprovalWaitMs: 60_000 } as const;
    let cursor = 0;
    async function request(engine: typeof first, name: string) {
      for await (const state of engine.observe("r", cursor)) {
        cursor = state.cursor;
        if (state.event.type === "run_parked" || state.event.type === "run_terminal") break;
      }
      const snap = (await journal.snapshot("r"))!;
      const event = snap.facts.findLast(f => f.type === "approval_requested");
      expect(snap.parked).toBe(true);
      expect(event?.ticket).toMatchObject({ toolName: name, subject: "owner" });
      return event!.ticket.requestId;
    }
    await first.open("r", { target, input: "work", tools, governance: { policyGate: wrap(new Issuer(policy), assigned) },
      unattendedPolicy: { mode: "narrow_allow_within_profile", allowedTools: names } }, "i");
    const pause = await request(first, "pause");
    expect(pause).toMatch(/^sales:/);
    await next.submit("r", "approve", { type: "approval_decision", requestId: pause, approved: true });
    const policyGate = mode === "changed" ? new Relaxed(policy)
      : new Issuer(mode === "removed" ? { allowedTools: names, approvalRequiredTools: ["pause"] } : policy);
    await next.resume("r", next === first ? undefined : { tools, governance: { policyGate } });
    const save = await request(next, "save");
    expect(effects).toEqual(["pause"]);
    await next.submit("r", "deny", { type: "approval_decision", requestId: save, approved: false });
    const terminal = await (await next.resume("r")).waitForTerminal();
    expect(terminal.settlements.map(s => s.status)).toEqual(["ok", "denied"]);
    expect(effects).toEqual(["pause"]);
  }, 15_000,
);

it.each(["shared", "separate", "nested", "missing", "revoked"] as const)(
  "preserves both office delegations when resuming the approved child (%s)", async mode => {
    const rootDir = await createTempDir("delegations");
    const journal = new FileTransactionalJournal({ rootDir });
    const ready = latch(), finish = latch(), execute = vi.fn(async () => "read");
    const tools: EngineToolSpec[] = [{ name: "lookup", version: "1", effectClass: "pure_read", schema: { type: "object" }, execute }];
    let sent = false;
    const modelPort: ModelPort = { canContinue: () => false, async *stream({ runId }) {
      if (runId === "p") { ready.release(); await finish.promise; }
      else if (!sent) { sent = true; return yield* calls(["lookup"]); }
      yield { type: "turn_end", stopReason: "end_turn" };
    } };
    const office = (revoked = false): PolicyGate => {
      const rules = new DefaultPolicyGate({ allowedTools: ["lookup"], approvalRequiredTools: ["lookup"] });
      if (revoked) rules.revokeTool("lookup");
      return { authorityId: "office", authorize: ctx => rules.authorize(ctx), reauthorizeOnAcquire: ctx => rules.reauthorizeOnAcquire(ctx) };
    };
    const pair = (parentPolicyGate: PolicyGate, childPolicyGate = parentPolicyGate) =>
      new IntersectedSubRunPolicyGate({ parentPolicyGate, childPolicyGate });
    const role = () => mode === "nested" ? pair(office()) : office();
    const original = role();
    const first = createAgentEngine({ journal, modelPort, autoResumeParked: false });
    const peer = createAgentEngine({ journal: new FileTransactionalJournal({ rootDir }), modelPort, autoResumeParked: false });
    const parent = await first.open("p", { target, input: "hold", tools, governance: { policyGate: original } }, "p-in");
    try {
      await ready.promise;
      const child = await first.spawnSubRun!("p", { runId: "c", input: "read", policyGate: original }, "c-in");
      for await (const { event } of first.observe(child))
        if (event.type === "run_parked" || event.type === "run_terminal") break;
      const waiting = (await journal.snapshot("c"))!;
      expect(waiting.parked).toBe(true);
      expect(execute).not.toHaveBeenCalled();
      const requestId = waiting.facts.find(f => f.type === "approval_requested")!.ticket.requestId;
      expect((await peer.detachSubRun!(transfer)).detached).toBe(true);
      const recorded = (await journal.snapshot("c"))!.persistedSpec!.policyAuthorityId;
      expect(recorded).toBe(JSON.stringify([original.authorityId, original.authorityId]));
      const next = role();
      const policyGate = mode === "missing" ? next : pair(next, mode === "separate" || mode === "revoked" ? office(mode === "revoked") : next);
      if (mode !== "missing") expect(policyGate.authorityId).toBe(recorded);
      await peer.submit("c", "answer", { type: "approval_decision", requestId, approved: true });
      const terminal = await (await peer.resume("c", { tools, governance: { policyGate } })).waitForTerminal();
      const entries = (await journal.read("c")).map(r => r.entry);
      const granted = mode !== "missing" && mode !== "revoked";
      expect(entries.filter(e => e.kind === "buffered_notification" && e.commandId === "answer"))
        .toMatchObject([{ requestId, payload: { approved: true } }]);
      expect(entries.filter(e => e.kind === "notification_consumed" && e.commandId === "answer"))
        .toMatchObject([{ requestId, slot: { kind: "approval", requestId } }]);
      expect((await journal.getCommandReceipt("c", "answer"))?.receipt.status).toBe("consumed");
      expect(entries.filter(e => e.kind === "dispatch_intent")).toHaveLength(granted ? 1 : 0);
      expect(execute).toHaveBeenCalledTimes(granted ? 1 : 0);
      expect(terminal.settlements.map(s => s.status)).toEqual([granted ? "ok" : "denied"]);
      expect((await journal.snapshot("c"))!.persistedSpec!.policyAuthorityId).toBe(recorded);
    } finally {
      finish.release();
      await parent.waitForTerminal();
    }
  }, 15_000,
);

it.each(["attached", "promoted", "live", "rebound", "two transfers", "opaque", "veto", "wrapped",
  "late static", "late dynamic", "named static", "named dynamic", "named issuer", "same authority", "shared automatic", "late veto", "late override"] as const)(
  "keeps interactive ancestors' tickets separate from the child's (%s)", async mode => {
  const rootDir = await createTempDir("inherited-tickets");
  const journal = new FileTransactionalJournal({ rootDir });
  const ran: string[] = [], names = ["pause", "read", "write"];
  const tools: EngineToolSpec[] = names.map(name => ({
    name, version: "1", effectClass: "pure_read", schema: { type: "object" },
    async execute() { ran.push(name); return "ok"; },
  }));
  const finish = latch(), ready = { r: latch(), p: latch() };
  let step = 0;
  const modelPort: ModelPort = { canContinue: () => false,
    async *stream({ runId }) {
      if (runId === "r" || runId === "p") {
        ready[runId].release();
        await finish.promise;
      } else if (step < names.length) return yield* calls([names[step++]!]);
      yield { type: "turn_end", stopReason: "end_turn" };
    },
  };
  const engine = createAgentEngine({ journal, modelPort, autoResumeParked: false });
  const peer = createAgentEngine({ journal: new FileTransactionalJournal({ rootDir }), modelPort, autoResumeParked: false });
  const three = mode === "attached" || mode === "promoted" || mode === "two transfers";
  const dynamic = !["attached", "promoted", "wrapped", "late static", "named static", "late veto", "late override"].includes(mode);
  const assigned = { mode: "park_for_assignee", assignee: "owner", maxApprovalWaitMs: 60_000 } as const;
  const profile = { mode: "narrow_allow_within_profile", allowedTools: names } as const;
  const gate = (authorityId: string, approvalRequiredTools: string[]): PolicyGate => {
    const policy = new DefaultPolicyGate({ allowedTools: names, approvalRequiredTools });
    return dynamic ? { authorityId, authorize: ctx => policy.authorize(ctx),
      reauthorizeOnAcquire: ctx => policy.reauthorizeOnAcquire(ctx) } : policy;
  };
  const joint = (parentPolicyGate: PolicyGate, childPolicyGate: PolicyGate) =>
    new IntersectedSubRunPolicyGate({ parentPolicyGate, childPolicyGate });
  const local = () => new DefaultPolicyGate({ allowedTools: names, approvalRequiredTools: ["read"] });
  const parentGate = () => {
    if (mode === "veto") return joint(gate("a", ["pause"]), gate("b", ["write"]));
    if (mode === "named issuer") return wrap(new Issuer({ allowedTools: names, approvalRequiredTools: ["pause", "write"] }), assigned);
    const parent = gate("parent", ["pause", "write"]);
    if (mode === "wrapped") return joint(parent, wrap(local(), profile));
    if (mode === "same authority") return joint(parent, wrap(gate("automatic", ["read"]), profile));
    if (mode === "shared automatic") {
      const read = wrap(gate("automatic", ["read"]), profile);
      return joint(parent, joint(read, read));
    }
    return mode.startsWith("named") ? wrap(parent, assigned) : parent;
  };
  const childGate = () => mode === "veto"
    ? new IntersectedSubRunPolicyGate({ parentPolicyGate: local(), isParentRunToolRevoked: () => false })
    : gate("child", dynamic ? ["read"] : names);
  const root = await engine.open(three ? "r" : "p", {
    target, input: "root", tools, governance: { policyGate: parentGate() },
  }, "r-in");
  let cursor = 0;
  const ticket = async (owner: typeof engine, name: string) => {
    for await (const next of owner.observe("c", cursor)) {
      cursor = next.cursor;
      if (next.event.type === "run_parked" || next.event.type === "run_terminal") break;
    }
    const state = (await journal.snapshot("c"))!;
    const fact = state.facts.findLast(f => f.type === "approval_requested");
    if (name === "write") expect(ran).toEqual(["pause", "read"]);
    expect(state.parked).toBe(true);
    expect(fact?.ticket.toolName).toBe(name);
    if (mode.startsWith("named")) expect(fact?.ticket.subject).toBe("owner");
    return fact!.ticket.requestId;
  };
  try {
    if (three) {
      await ready.r.promise;
      await engine.spawnSubRun!("r", { runId: "p", input: "parent", unattendedPolicy: profile,
        ...(dynamic && { policyGate: gate("middle", ["read"]) }) }, "p-in");
    }
    await ready.p.promise;
    await engine.spawnSubRun!("p", { runId: "c", input: "child", policyGate: childGate(),
      ...(!three && { unattendedPolicy: profile }) }, "c-in");
    const requestId = await ticket(engine, "pause");
    expect(ran).toEqual([]);
    const owner = mode === "live" ? engine : peer;
    if (mode === "two transfers") expect((await engine.detachSubRun!({
      ...transfer, parentRunId: "r", childRunId: "p", transferId: "earlier",
    })).detached).toBe(true);
    if (mode !== "attached") expect((await owner.detachSubRun!(transfer)).detached).toBe(true);
    const parent = three ? joint(parentGate(), gate("middle", ["read"])) : parentGate();
    // An attached veto contributes a dynamic identity even though it cannot issue a ticket.
    const combined = mode === "veto" ? new IntersectedSubRunPolicyGate({
      parentPolicyGate: parent, childPolicyGate: local(), isParentRunToolRevoked: () => false,
    }) : joint(parent, childGate());
    class Veto extends DefaultPolicyGate {
      denyStart() { return undefined; }
    }
    class Changed extends DefaultPolicyGate {
      override authorize(ctx: Parameters<PolicyGate["authorize"]>[0]) {
        return ctx.toolName === "write" ? { decision: "allow" as const, policyRev: "2" } : super.authorize(ctx);
      }
    }
    const policyGate = mode === "opaque" ? gate(combined.authorityId!, names)
      : mode === "late veto" || mode === "late override"
        ? wrap(new (mode === "late veto" ? Veto : Changed)({ allowedTools: names, approvalRequiredTools: names }), profile)
      : mode.startsWith("late") ? wrap(combined, profile)
      : mode === "named issuer" ? wrap(joint(new Issuer({ allowedTools: names, approvalRequiredTools: ["pause"] }), childGate()), profile)
      : mode.startsWith("named") ? wrap(joint(gate("parent", ["pause", "write"]), childGate()), profile) : combined;
    await owner.submit("c", "approve", { type: "approval_decision", requestId, approved: true });
    const rebind = dynamic || mode.startsWith("late") || mode.startsWith("named");
    await owner.resume("c", { tools, ...(rebind && owner === peer && { governance: { policyGate } }) });
    if (mode === "opaque") {
      const second = await ticket(owner, "read");
      expect(ran).toEqual(["pause"]);
      await owner.submit("c", "verify", { type: "approval_decision", requestId: second, approved: true });
      await owner.resume("c");
    }
    const last = await ticket(owner, "write");
    await owner.submit("c", "reject", { type: "approval_decision", requestId: last, approved: false });
    const term = await (await owner.resume("c", { tools })).waitForTerminal();
    expect(term.settlements.map(s => s.status)).toEqual(["ok", "ok", "denied"]);
    expect(ran).toEqual(["pause", "read"]);
  } finally {
    finish.release();
    await root.waitForTerminal();
  }
}, 20_000);

async function fixture(park: boolean) {
  const rootDir = await createTempDir("cascade");
  const journal = new FileTransactionalJournal({ rootDir });
  const parentReady = latch(), childReady = latch(), finishParent = latch(), finishChild = latch();
  const ran: string[] = [];
  const allowedTools = ["pause", "read", "revoked"];
  const policyGate = new DefaultPolicyGate({ allowedTools, approvalRequiredTools: ["pause"] });
  const tools: EngineToolSpec[] = allowedTools.map(name => ({
    name, version: "1", effectClass: "pure_read", schema: { type: "object" },
    async execute() { ran.push(name); return "ok"; },
  }));
  let firstChild = true;
  const modelPort: ModelPort = {
    canContinue: () => false,
    async *stream({ runId, abortSignal }) {
      if (runId === "p") {
        parentReady.release();
        await finishParent.promise;
        if (park) return yield* calls(["pause"]);
      } else if (firstChild) {
        firstChild = false;
        childReady.release();
        abortSignal.addEventListener("abort", finishChild.release, { once: true });
        await finishChild.promise;
        if (!abortSignal.aborted) return yield* calls(["read", "revoked"]);
      }
      yield { type: "text_delta", text: "done" };
      yield { type: "turn_end", stopReason: "end_turn" };
    },
  };
  const engine = createAgentEngine({ journal, modelPort, autoResumeParked: false });
  const parent = await engine.open("p", { target, tools, governance: { policyGate }, input: "start" }, "p-in");
  await parentReady.promise;
  const child = await engine.spawnSubRun!("p", { runId: "c", input: "child" }, "c-in");
  await childReady.promise;
  return {
    rootDir, journal, modelPort, engine, parent, child, ran, policyGate, finishParent, finishChild,
    cleanup() { finishParent.release(); finishChild.release(); },
  };
}

it("a parked parent with a stale local link cannot cancel a child already detached by another process", async () => {
  const f = await fixture(true);
  const poll = vi.spyOn(f.journal, "peekRunVersionHint").mockResolvedValue(0);
  try {
    f.finishParent.release();
    await vi.waitFor(async () => {
      expect((await f.journal.snapshot("p"))?.parked).toBe(true);
      expect(f.engine.getActiveDriverCount!()).toBe(1);
    }, { timeout: 5000 });
    const dist = pathToFileURL(resolve(import.meta.dirname, "../../dist/durable.js")).href;
    const script = `
      import { createAgentEngine, FileTransactionalJournal } from ${JSON.stringify(dist)};
      const journal = new FileTransactionalJournal({ rootDir: process.argv[1] });
      const peer = createAgentEngine({ journal, modelPort: { canContinue: () => false, async *stream() {} } });
      const receipt = await peer.detachSubRun(${JSON.stringify(transfer)});
      if (!receipt.detached) throw Error(JSON.stringify(receipt));
    `;
    await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, f.rootDir],
      { windowsHide: true, timeout: 8000 });
    await f.engine.submit("p", "stop", { type: "cancel" });
    const parent = await f.engine.resume("p");
    expect((await parent.waitForTerminal()).status).toBe("cancelled");
    expect((await f.journal.snapshot("c"))?.cancelAccepted).toBe(false);
    f.policyGate.revokeTool("revoked");
    poll.mockRestore();
    f.finishChild.release();
    const result = await f.child.waitForTerminal();
    expect(result.status).toBe("completed");
    expect(result.settlements.map(s => s.status)).toEqual(["ok", "denied"]);
    expect(f.ran).toEqual(["read"]);
  } finally { poll.mockRestore(); f.cleanup(); }
}, 20000);

it.each(["detach", "lost-ack"])("arbitrates foreground teardown at the joint commit (%s)", async mode => {
  const f = await fixture(false);
  const peer = createAgentEngine({ journal: new FileTransactionalJournal({ rootDir: f.rootDir }), modelPort: f.modelPort });
  const commit = f.journal.commitMultiRun.bind(f.journal);
  let attempts = 0;
  const spy = vi.spyOn(f.journal, "commitMultiRun").mockImplementation(async ops => {
    const cascade = ops.find(op => op.runId === "c" && op.entries.some(e => e.kind === "fact" && e.event.type === "cancel_accepted"));
    if (!cascade) return commit(ops);
    attempts++;
    if (mode === "detach" && attempts === 1) await peer.detachSubRun!(transfer);
    await commit(ops);
    if (mode === "lost-ack") throw new Error("lost cancellation acknowledgement");
  });
  try {
    const tree = new RunTreeCoordinator(f.journal);
    await expect(tree.cancelForegroundChild("p", "c", "expired writer", 0)).rejects.toBeInstanceOf(StaleWriterEpochError);
    f.finishParent.release();
    const parent = await f.parent.waitForTerminal();
    expect(parent.status).toBe("completed");
    expect(attempts).toBe(1);
    const child = (await f.journal.snapshot("c"))!;
    const accepted = child.facts.filter(fact => fact.type === "cancel_accepted");
    if (mode === "detach") {
      expect(accepted).toHaveLength(0);
      expect(child.detachedTransferIds).toContain(transfer.transferId);
      f.finishChild.release();
      expect((await f.child.waitForTerminal()).status).toBe("completed");
    } else {
      expect(accepted).toHaveLength(1);
      expect((await f.journal.getCommandReceipt("c", accepted[0]!.commandId))?.receipt)
        .toMatchObject({ status: "consumed", acceptedSeq: accepted[0]!.seq });
      expect((await f.child.waitForTerminal()).status).toBe("cancelled");
      expect((await peer.detachSubRun!(transfer)).detached).toBe(false);
    }
  } finally { spy.mockRestore(); f.cleanup(); }
}, 15000);

it("resolves a lost creation acknowledgement and pairs a hot transfer before the child finishes", async () => {
  const rootDir = await createTempDir("delegate-transfer");
  const journal = new FileTransactionalJournal({ rootDir });
  const started = latch(), finishChild = latch();
  const sent = new Set<string>();
  const modelPort: ModelPort = {
    canContinue: () => false,
    async *stream({ runId }) {
      if (runId !== "p") {
        started.release();
        await finishChild.promise;
      } else if (!sent.has(runId)) {
        sent.add(runId);
        return yield* calls(["delegate"]);
      }
      yield { type: "text_delta", text: "done" };
      yield { type: "turn_end", stopReason: "end_turn" };
    },
  };
  const delegate = vi.fn(async () => ({ kind: "delegate" as const, input: "work", allowedTools: [] }));
  const tools: EngineToolSpec[] = [{
    name: "delegate", version: "1", executionMode: "foreground", effectClass: "pure_read",
    schema: { type: "object" }, execute: delegate,
  }];
  const commit = journal.commitMultiRun.bind(journal);
  let creations = 0;
  const spy = vi.spyOn(journal, "commitMultiRun").mockImplementation(async ops => {
    await commit(ops);
    if (ops.some(op => op.create && op.entries.some(e => e.kind === "fact" && e.event.type === "run_opened"))) {
      creations++;
      throw new Error("lost create acknowledgement");
    }
  });
  const engine = createAgentEngine({ journal, modelPort });
  const parent = await engine.open("p", { target, input: "delegate", tools }, "p-in");
  try {
    await started.promise;
    const spawns = (await journal.snapshot("p"))!.facts.filter(f => f.type === "subrun_spawned");
    expect(spawns).toHaveLength(1);
    const { parentCallKey, childRunId, childInputId } = spawns[0]!;
    expect(parentCallKey).toBeTruthy();
    expect((await journal.snapshot(childRunId))?.openInputId).toBe(childInputId);
    const peer = createAgentEngine({ journal: new FileTransactionalJournal({ rootDir }), modelPort });
    expect((await peer.detachSubRun!({ ...transfer, childRunId })).detached).toBe(true);
    const terminal = await parent.waitForTerminal();
    expect(terminal.status).toBe("completed");
    expect(terminal.settlements).toHaveLength(1);
    expect(terminal.settlements[0]).toMatchObject({ callKey: parentCallKey, status: "ok" });
    expect(JSON.stringify(terminal.settlements[0]!.content)).toContain("detached");
    expect(delegate).toHaveBeenCalledOnce();
    expect(creations).toBe(1);
    expect(await journal.snapshot(childRunId)).toMatchObject({ closed: false, cancelAccepted: false });
    finishChild.release();
    await vi.waitFor(async () => {
      expect((await journal.snapshot(childRunId))?.terminal?.status).toBe("completed");
    }, { timeout: 5000 });
  } finally { spy.mockRestore(); finishChild.release(); }
}, 20000);
