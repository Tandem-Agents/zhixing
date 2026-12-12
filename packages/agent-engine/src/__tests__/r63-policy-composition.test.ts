import { createTempDir } from "@zhixing-ai/test-utils";
import { describe, expect, it, vi } from "vitest";
import {
  createAgentEngine, DefaultPolicyGate, IntersectedSubRunPolicyGate, wrapPolicyGateWithUnattendedPolicy,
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

async function fixture(nested = false, read = false) {
  const journal = new FileTransactionalJournal({ rootDir: await createTempDir("r63-policy") });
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
        const args = nested ? { calls: ["draft", "later"].map(value => ({ name: "save", args: { value } })) } : { value: "draft" };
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

  it("retains a shorter recheck deadline if the writer stops just after dispatch intent", async () => {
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
      if (!initial) deadlineMs = Date.now() + 800;
      initial = false;
      return request(c, { deadlineMs });
    } };
    await first.open("r", { target, input: "task", tools: f.tools, governance: { policyGate: gate } }, "i");
    await f.parked();
    await first.submit("r", "approve", approval);
    const active = await first.resume("r");
    try {
      await committed.received;
      await new Promise(resolve => setTimeout(resolve, Math.max(0, deadlineMs - Date.now() + 10)));
      const handle = await f.engine().resume("r", {
        tools: f.tools, governance: { policyGate: { authorityId: "rule", authorize: () => allow } },
      });
      release.send();
      const terminal = await handle.waitForTerminal();
      expect(terminal.settlements).toMatchObject([{ status: "cancelled", notStartedReason: "approval_expired" }]);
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
    const repeated = { authorize: request };
    const explicit: PolicyGate = { authorize: request, reauthorizeOnAcquire: c => request(c) };
    for (const gate of [intersection(explicit, repeated), intersection(repeated, explicit)]) {
      const wrapped = wrapPolicyGateWithUnattendedPolicy(intersection(gate), unattended);
      expect(await check(wrapped, { ...approvedTicket, subject: unattended.assignee }))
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
