import { createTempDir } from "@zhixing-ai/test-utils";
import { describe, expect, it, vi } from "vitest";
import {
  createAgentEngine, DefaultPolicyGate, IntersectedSubRunPolicyGate, MemoryJournal, wrapPolicyGateWithUnattendedPolicy,
  type ApprovalTicketSpec, type EngineToolSpec, type JournalPort, type ModelPort,
  type PolicyAuthorizationContext, type PolicyGate,
} from "../index.js";
import { FileTransactionalJournal } from "../durable-journal.js";
import { createCodeModeOrchestrationStrategy } from "../strategies.js";
import { evaluatePostAcquirePolicy } from "../tool-invocation-pipeline.js";

const target = { provider: "fixture", endpoint: "local", authDomain: "test", protocol: "openai-responses", model: "m" };
const allow = { decision: "allow", policyRev: "1" } as const;
const unattended = { mode: "park_for_assignee", assignee: "alice", maxApprovalWaitMs: 60_000 } as const;
const approval = { type: "approval_decision", requestId: "ticket", approved: true } as const;

function request(ctx: PolicyAuthorizationContext, patch: Partial<ApprovalTicketSpec> = {}) {
  return { decision: "require_approval", policyRev: "1", ticket: {
    requestId: "ticket", subject: "reviewer", toolName: ctx.toolName, toolVersion: ctx.toolVersion,
    effectClass: ctx.effectClass, targetResources: ctx.targetResources, argsDigest: ctx.argsDigest,
    deadlineMs: Date.now() + 60_000, ...patch,
  } } as const;
}

function intersection(parentPolicyGate: PolicyGate, childPolicyGate?: PolicyGate) {
  return new IntersectedSubRunPolicyGate({ parentPolicyGate, childPolicyGate, childAllowedTools: ["save", "run_tool_batch"] });
}

function signal() {
  let send!: () => void;
  const received = new Promise<void>(resolve => { send = resolve; });
  return { send, received };
}

async function fixture(nested = false, read = false, memory?: { expectedResourceVersion?: string }) {
  const journal = memory ? new MemoryJournal() : new FileTransactionalJournal({ rootDir: await createTempDir("r63-policy") });
  const entered = signal(), finish = signal();
  const calls: string[] = [];
  const modelPort: ModelPort = {
    canContinue: () => false,
    async *stream(req) {
      if (req.runId === "parent") {
        entered.send();
        await finish.received;
      } else if (calls.push(req.runId) === 1) {
        const id = { providerCallId: "p", sourceIndex: 0 };
        const args = nested ? { calls: ["draft", "later"].map(value => ({ name: "save", args: { value } })) }
          : { value: "draft", ...memory };
        yield { type: "tool_call_start", ...id, name: nested ? "run_tool_batch" : "save" };
        yield { type: "tool_call_delta", ...id, argsFragment: JSON.stringify(args) };
        yield { type: "tool_call_end", ...id };
        yield { type: "turn_end", stopReason: "tool_use" };
        return;
      }
      yield { type: "text_delta", text: "done" };
      yield { type: "turn_end", stopReason: "end_turn" };
    },
  };
  const effects: unknown[] = [];
  const tools: EngineToolSpec[] = [{
    name: "save", version: "1", effectClass: read ? "pure_read" : "stateful_local",
    schema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
    resolveResources: args => ["file:" + String(args["value"])],
    async execute(args) { effects.push(args["value"]); return "ok"; },
  }];
  const engine = (port: JournalPort = journal) => createAgentEngine({ journal: port, modelPort, autoResumeParked: false });
  const parked = () => expect.poll(async () => (await journal.snapshot("r"))?.parked, { timeout: 4_000 }).toBe(true);
  return { journal, calls, effects, entered, finish, tools, engine, parked };
}

describe("policy composition at acquisition and handoff", () => {
  const narrow = { mode: "narrow_allow_within_profile", allowedTools: ["save"] } as const;
  it.each([
    ["match"], ["initial only"], ["acquire only"], ["inspect"], ["nested"], ["root"],
    ["stale", "resource_version_changed"], ["late stale", "resource_version_changed"],
    ["narrow parent", "resource_version_changed"], ["argument", "resource_version_changed"],
    ["unsupported", "cas_precondition_unsupported"], ["platform", "cas_precondition_unsupported"],
    ["expired", "approval_expired"], ["late expiry", "approval_expired"],
    ["inspection failed", "resource_version_changed"], ["wrong target", "reauthorization_requires_approval"],
    ["changed condition", "reauthorization_requires_approval"],
  ] as const)("keeps the full profile approval through dispatch (%s)", async (mode, reason?: string) => {
    const nested = mode === "nested";
    const f = await fixture(nested, false, mode === "argument" ? { expectedResourceVersion: "v2" } : {});
    const current = ["stale", "late stale", "argument", "narrow parent"].includes(mode) ? "v2" : "v1";
    const starts: (string | undefined)[] = [];
    const tool: EngineToolSpec = { ...f.tools[0]!, supportsCasPrecondition: mode !== "unsupported",
      canEnforceCasPrecondition: () => mode !== "platform",
      inspectResourceVersion: () => mode === "inspection failed" ? undefined : current,
      async execute(args, ctx) {
        starts.push(ctx.expectedResourceVersion);
        if (ctx.expectedResourceVersion !== current) throw Error("target changed");
        f.effects.push(args.value);
        return "ok";
      },
    };
    const checks = new Map<string, number>(), approvedIds: (string | undefined)[] = [];
    const firstExpiry = Date.now() + 30_000;
    const ask = (ctx: PolicyAuthorizationContext, later: boolean) => request(ctx, {
      requestId: "auto-" + ctx.callKey, requiresCrossRestartDurability: false,
      deadlineMs: mode === "expired" || (later && mode === "late expiry") ? Date.now() - 1 :
        later ? firstExpiry + 10_000 : firstExpiry,
      ...(!["inspect", "inspection failed"].includes(mode) && {
        expectedResourceVersion: later && mode === "changed condition" ? "v2" : "v1" }),
      ...(mode === "wrong target" && { targetResources: ["file:other"] }),
    });
    const late = mode === "acquire only" || mode === "late stale";
    const policyGate: PolicyGate = {
      authorize(ctx) {
        const count = checks.get(ctx.callKey) ?? 0;
        checks.set(ctx.callKey, count + 1);
        return ctx.toolName !== "save" || late || (count && mode === "initial only") ? allow : ask(ctx, !!count);
      },
      reauthorizeOnAcquire(ctx) {
        approvedIds.push(ctx.approvedRequestId);
        return late ? ask(ctx, true) : allow;
      },
    };
    const engine = f.engine(), root = nested || mode === "root";
    const parent = root ? undefined : await engine.open("parent", { target, input: "hold", tools: [tool],
      ...(mode === "narrow parent" && { unattendedPolicy: narrow }) }, "p");
    try {
      if (parent) await f.entered.received;
      const handle = root ? await engine.open("r", { target, input: "task", tools: [tool],
        unattendedPolicy: narrow, governance: { policyGate },
        ...(nested && { toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate }) }) }, "i")
        : await engine.spawnSubRun!("parent", { runId: "r", input: "task", policyGate, unattendedPolicy: narrow }, "i");
      const terminal = await handle.waitForTerminal();
      expect(terminal.status).toBe("completed");
      const entries = (await f.journal.read("r")).map(r => r.entry);
      const intents = entries.filter(e => e.kind === "dispatch_intent" && e.toolName === "save");
      expect(entries.some(e => e.kind === "fact" && e.event.type === "approval_requested")).toBe(false);
      expect(approvedIds.every(id => id === undefined)).toBe(true);
      const expected = reason ? [] : nested ? ["draft", "later"] : ["draft"];
      expect(starts).toEqual(expected.map(() => "v1"));
      expect(f.effects).toEqual(expected);
      expect(intents).toHaveLength(expected.length);
      for (const entry of intents) expect(entry).toMatchObject({ expectedResourceVersion: "v1",
        approval: { automatic: true, subject: "reviewer", deadlineMs: late ? firstExpiry + 10_000 : firstExpiry } });
      if (reason) expect(terminal.settlements[0]?.notStartedReason).toBe(reason);
    } finally {
      f.finish.send();
      await parent?.waitForTerminal();
    }
  });

  it.each(["child only", "both", "acquire", "explicit", "child interactive", "child assigned", "same", "different",
    "parent named", "automatic parent"] as const)(
    "narrows only the child's own approval (%s)", async mode => {
      const f = await fixture(false, true);
      const engine = f.engine();
      const gate = (ask: boolean) => new DefaultPolicyGate({ allowedTools: ["save"], approvalRequiredTools: ask ? ["save"] : [] });
      const wrap = wrapPolicyGateWithUnattendedPolicy;
      const conflict = mode === "different" || mode === "parent named";
      const automatic = mode === "child only" || mode === "automatic parent";
      const parentGate: PolicyGate = mode === "acquire"
        ? { authorize: () => allow, reauthorizeOnAcquire: (ctx: PolicyAuthorizationContext) => gate(true).reauthorizeOnAcquire(ctx) }
        : mode === "parent named" ? { authorize: c => request(c, { subject: "alice", requestId: "appr-" + c.callKey }) }
        : mode === "same" || mode === "different" ? wrap(gate(true), unattended)
        : mode === "automatic parent" ? wrap(gate(true), narrow) : gate(mode === "both");
      const policyGate = mode === "child interactive" ? wrap(gate(true), { ...narrow, approval: "interactive" })
        : mode === "child assigned" ? wrap(gate(true), unattended) : gate(true);
      const parent = await engine.open("parent", { target, input: "hold", tools: f.tools, governance: { policyGate: parentGate } }, "p");
      try {
        await f.entered.received;
        let handle = await engine.spawnSubRun!("parent", { runId: "r", input: "task", policyGate,
          unattendedPolicy: conflict ? { ...unattended, assignee: "bob" } : mode === "same" ? unattended
            : mode === "explicit" ? { ...narrow, approval: "interactive" } : narrow }, "i");
        for await (const { event } of engine.observe(handle))
          if (event.type === "run_parked" || event.type === "run_terminal") break;
        const state = (await f.journal.snapshot("r"))!;
        const requests = state.facts.filter(x => x.type === "approval_requested");
        expect(requests).toHaveLength(automatic || conflict ? 0 : 1);
        if (conflict) {
          expect((await handle.waitForTerminal()).settlements[0]?.status).toBe("denied");
          expect(f.effects).toEqual([]);
          return;
        }
        if (!automatic) {
          if (mode === "same" || mode === "child assigned") expect(requests[0]?.ticket.subject).toBe("alice");
          expect(state.parked).toBe(true);
          expect(f.effects).toEqual([]);
          await engine.submit("r", "approve", { ...approval, requestId: requests[0]!.ticket.requestId });
          handle = await engine.resume("r");
        }
        expect(await handle.waitForTerminal()).toMatchObject({ status: "completed", settlements: [{ status: "ok" }] });
        expect(f.effects).toEqual(["draft"]);
      } finally {
        f.finish.send();
        expect((await parent.waitForTerminal()).status).toBe("completed");
      }
    }, 12_000,
  );

  it.each(["parent", "child"])("retains the %s termination binding across a sibling approval", async side => {
    const f = await fixture();
    const engine = f.engine();
    const stop: PolicyGate = { authorize: () => ({ ...allow, terminateAfterCall: true }), reauthorizeOnAcquire: () => allow };
    const ask: PolicyGate = { authorize: request };
    const parent = await engine.open("parent", {
      target, input: "hold", tools: f.tools, governance: { policyGate: side === "parent" ? stop : ask },
    }, "p");
    try {
      await f.entered.received;
      await engine.spawnSubRun!("parent", { runId: "r", input: "task", policyGate: side === "child" ? stop : ask }, "i");
      await f.parked();
      expect(f.effects).toEqual([]);
      await engine.submit("r", "approve", approval);
      const terminal = await (await engine.resume("r")).waitForTerminal();
      expect(terminal).toMatchObject({ status: "completed", settlements: [{ status: "ok" }] });
      expect(f.effects).toEqual(["draft"]);
      expect(f.calls).toEqual(["r"]);
    } finally {
      f.finish.send();
      await parent.waitForTerminal();
    }
  }, 12_000);

  it.each(["warm", "cold"])("uses the assignee's approval once on a %s resume", async mode => {
    const f = await fixture(false, true);
    const first = f.engine();
    const authorize = vi.fn((ctx: PolicyAuthorizationContext) => request(ctx));
    const spec = { tools: f.tools, governance: { policyGate: { authorityId: "rules", authorize } } };
    await first.open("r", { target, input: "task", ...spec, unattendedPolicy: unattended }, "i");
    await f.parked();
    const next = mode === "warm" ? first : f.engine();
    await next.submit("r", "approve", approval);
    const terminal = await (await next.resume("r", spec)).waitForTerminal();
    expect(terminal.settlements).toMatchObject([{ status: "ok" }]);
    expect(f.effects).toEqual(["draft"]);
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(authorize.mock.calls[1]?.[0]).not.toHaveProperty("approvedRequestId");
  }, 10_000);

  it.each([true, false])("keeps the run and strategy positions across a nested approval (initially shared %s)", async shared => {
    const f = await fixture(true, true);
    const issue = vi.fn(request);
    const gate = (): PolicyGate => ({
      authorityId: "office", authorize: ctx => ctx.args["value"] === "draft" ? issue(ctx) : allow,
    });
    const bindings = (reuse: boolean) => {
      const policyGate = gate();
      return { tools: f.tools, governance: { policyGate },
        toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: reuse ? policyGate : gate() }) };
    };
    const first = f.engine(), peer = f.engine();
    await first.open("r", { target, input: "batch", ...bindings(shared) }, "i");
    await f.parked();
    expect(issue).toHaveBeenCalledTimes(shared ? 1 : 2);
    expect(!!(await f.journal.snapshot("r"))?.persistedSpec?.strategySharesPolicy).toBe(shared);
    expect(f.effects).toEqual([]);
    const next = bindings(!shared);
    expect((await first.open("r", { target, input: "batch", ...next }, "i")).created).toBe(false);
    await peer.submit("r", "approve", approval);
    const terminal = await (await peer.resume("r", next)).waitForTerminal();
    expect(issue).toHaveBeenCalledTimes(3);
    expect(terminal.settlements.map(s => s.status)).toEqual(["ok"]);
    expect(f.effects).toEqual(["draft", "later"]);
    expect((await f.journal.snapshot("r"))?.persistedSpec?.strategySharesPolicy).not.toBe(true);
    expect((await f.journal.snapshot("r"))?.persistedSpec?.policyAuthorityId).toBe(JSON.stringify(["office", "office"]));
  }, 10_000);

  it("revalidates an edited nested call and stops the remaining batch and model turn", async () => {
    const f = await fixture(true);
    const engine = f.engine();
    const policyGate = intersection({
      authorize: ctx => ctx.args["value"] === "edited" ? { ...allow, terminateAfterCall: true } : allow,
      reauthorizeOnAcquire: () => allow,
    }, {
      authorize: ctx => ctx.toolName === "save" ? request(ctx, { requestId: ctx.args["value"] === "edited" ? "fresh" : "ticket" }) : allow,
    });
    const spec = { tools: f.tools, governance: { policyGate }, toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate }) };
    await engine.open("r", { target, input: "task", ...spec }, "i");
    await f.parked();
    await engine.submit("r", "approve", { ...approval, editedArgs: { value: "edited" } });
    const terminal = await (await f.engine().resume("r", spec)).waitForTerminal();
    expect(terminal.status).toBe("completed");
    expect(f.effects).toEqual(["edited"]);
    expect(f.calls).toEqual(["r"]);
  }, 10_000);

  it.each(["manual", "automatic", "renew"])("rechecks the %s approval after a writer change at dispatch intent", async mode => {
    const f = await fixture(false, true);
    const committed = signal(), release = signal();
    const append: JournalPort["append"] = async (...args) => {
      const result = await f.journal.append(...args);
      if (args[3].some(entry => entry.kind === "dispatch_intent" && entry.toolName === "save")) {
        committed.send();
        await release.received;
      }
      return result;
    };
    const first = f.engine(new Proxy(f.journal, {
      get(instance, key) {
        if (key === "append") return append;
        const value = Reflect.get(instance, key);
        return typeof value === "function" ? value.bind(instance) : value;
      },
    }));
    let deadlineMs = Date.now() + 60_000;
    let initial = true;
    const gate: PolicyGate = { authorityId: "rule", authorize(c) {
      if (!initial && mode !== "renew") deadlineMs = Date.now() + 800;
      initial = false;
      return request(c, { deadlineMs });
    } };
    let active = await first.open("r", { target, input: "task", tools: f.tools,
      governance: { policyGate: mode === "manual" ? gate : wrapPolicyGateWithUnattendedPolicy(gate, narrow) } }, "i");
    if (mode === "manual") {
      await f.parked();
      await first.submit("r", "approve", approval);
      active = await first.resume("r");
    }
    try {
      await committed.received;
      if (mode !== "renew") await new Promise(resolve => setTimeout(resolve, Math.max(0, deadlineMs - Date.now() + 10)));
      const handle = await f.engine().resume("r", {
        tools: f.tools, governance: { policyGate: { authorityId: "rule", authorize: mode === "renew" ? request : () => allow } },
      });
      release.send();
      const terminal = await handle.waitForTerminal();
      expect(terminal.settlements).toMatchObject([mode === "renew"
        ? { status: "denied", notStartedReason: "reauthorization_requires_approval" }
        : { status: "cancelled", notStartedReason: "approval_expired" }]);
      expect(f.effects).toEqual([]);
    } finally {
      release.send();
      await active.waitForTerminal().catch(() => undefined);
    }
  }, 12_000);

  const ctx: PolicyAuthorizationContext = {
    callKey: "k", runId: "r", toolName: "save", toolVersion: "1", conflictDomain: "*", targetResources: ["file:a"],
    writerEpoch: 1, argsDigest: "d", args: {}, effectClass: "stateful_local",
  };
  const approvedTicket = request(ctx, { deadlineMs: 200 }).ticket;
  const check = (policyGate: PolicyGate, ticket: ApprovalTicketSpec | undefined) => evaluatePostAcquirePolicy({
    ...ctx, approvedTicket: ticket, isDurableJournal: true, getNowMs: () => 100, priorTerminateAfterCall: false, policyGate,
  });

  it("applies the outer profile even when the supplied gate already settled the request", async () => {
    const inner = wrapPolicyGateWithUnattendedPolicy({ authorize: request }, narrow);
    for (const policy of [{ mode: "auto_deny" }, { ...narrow, allowedTools: [] }] as const) {
      const blocked = wrapPolicyGateWithUnattendedPolicy(inner, policy);
      expect((await blocked.authorize(ctx)).decision).toBe("deny");
      expect(await check(blocked, undefined)).toMatchObject({ ok: false, notStartedReason: "policy_denied_on_acquire" });
    }
    const assigned = wrapPolicyGateWithUnattendedPolicy(inner, unattended);
    expect(await assigned.authorize(ctx)).toMatchObject({ decision: "require_approval", ticket: { subject: "alice" } });
    expect(await check(assigned, undefined)).toMatchObject({ ok: false, firstApproval: { ticket: { subject: "alice" } } });
    expect((await check(assigned, { ...approvedTicket, subject: "alice" })).ok).toBe(true);
  });

  it("protects a declared human through both orders and both policy checks", async () => {
    const wrap = wrapPolicyGateWithUnattendedPolicy;
    for (const inner of [unattended, { ...narrow, approval: "interactive" }] as const) {
      const human = wrap({ authorize: request }, inner);
      for (const gate of [human, intersection(human), intersection({ authorize: () => allow }, human)]) {
        const guarded = wrap(gate, narrow);
        const subject = inner.mode === "park_for_assignee" ? "alice" : "reviewer";
        expect(await guarded.authorize(ctx)).toMatchObject({ decision: "require_approval", ticket: { subject } });
        expect(await check(guarded, undefined)).toMatchObject({ ok: false, firstApproval: { ticket: { subject } } });
        const conflict = wrap(guarded, { ...unattended, assignee: "bob" });
        expect((await conflict.authorize(ctx)).decision).toBe("deny");
        expect((await check(conflict, { ...approvedTicket, subject: "bob" })).ok).toBe(false);
      }
    }
  });

  it("does not let a new parent's acquire callback substitute for a missing approval", async () => {
    for (const policyGate of [
      new DefaultPolicyGate({ allowedTools: ["save"], approvalRequiredTools: ["save"] }),
      { authorize: request, reauthorizeOnAcquire: () => allow },
    ]) {
      expect(await evaluatePostAcquirePolicy({ ...ctx, policyGate, priorTerminateAfterCall: false,
        isDurableJournal: true })).toMatchObject({
        ok: false, notStartedReason: "reauthorization_requires_approval",
      });
    }
  });

  it.each(["same", "deny", "reassign"])("validates an old ticket against the current port (%s)", async mode => {
    const gate: PolicyGate = {
      authorize: c => mode === "deny" ? { decision: "deny", reason: "closed", policyRev: "2" }
        : request(c, { subject: mode === "same" ? "reviewer" : "other" }),
      reauthorizeOnAcquire: () => allow,
    };
    expect((await check(gate, approvedTicket)).ok).toBe(mode === "same");
  });

  it("keeps explicit reapproval, revoked permissions and distinct tickets closed through multiple wrappers", async () => {
    const invalid = intersection({ authorize: () => allow }, { authorize: vi.fn<PolicyGate["authorize"]>() });
    await expect(invalid.authorize(ctx)).rejects.toThrow();
    const repeated = { authorize: request };
    const explicit: PolicyGate = { authorize: request, reauthorizeOnAcquire: c => request(c) };
    for (const gate of [intersection(explicit, repeated), intersection(repeated, explicit)]) {
      const wrapped = wrapPolicyGateWithUnattendedPolicy(intersection(gate), unattended);
      expect(await check(wrapped, { ...approvedTicket, subject: unattended.assignee }))
        .toMatchObject({ ok: false, notStartedReason: "reauthorization_requires_approval" });
      expect(await check(wrapPolicyGateWithUnattendedPolicy(gate, narrow), approvedTicket))
        .toMatchObject({ ok: false, notStartedReason: "reauthorization_requires_approval" });
    }
    for (const patch of [{ requestId: "other" }, { subject: "other" }, { targetResources: ["file:b"] }]) {
      const distinct = intersection(repeated, { authorize: c => request(c, patch) });
      expect((await distinct.authorize(ctx)).decision).toBe("deny");
    }
    const gate = intersection(repeated);
    expect((await check(gate, { ...approvedTicket, argsDigest: "different" })).ok).toBe(false);
    gate.revokeTool("save");
    expect(await check(gate, approvedTicket)).toMatchObject({ ok: false, notStartedReason: "policy_denied_on_acquire" });
  });

  it("narrows deadlines and retains termination when the first request appears at acquisition", async () => {
    const shorter: PolicyGate = { authorize: c => request(c, { deadlineMs: 120 }) };
    const gate = intersection(shorter, { authorize: request });
    expect(await check(gate, approvedTicket)).toMatchObject({ ok: true, effectiveApprovalTicket: { deadlineMs: 120 } });
    const late = intersection({ authorize: () => allow, reauthorizeOnAcquire: c => request(c) },
      { authorize: () => ({ ...allow, terminateAfterCall: true }) });
    expect(await check(late, undefined)).toMatchObject({ firstApproval: { ticket: { requestId: "ticket" }, terminateAfterCall: true } });
    const narrow = wrapPolicyGateWithUnattendedPolicy(late, { mode: "narrow_allow_within_profile", allowedTools: ["save"] });
    expect(await check(narrow, undefined)).toMatchObject({ ok: true, terminateAfterCall: true });
    expect((await check(wrapPolicyGateWithUnattendedPolicy(late, { mode: "auto_deny" }), undefined)).ok).toBe(false);
  });
});
