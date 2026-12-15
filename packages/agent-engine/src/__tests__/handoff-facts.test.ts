import { createTempDir } from "@zhixing-ai/test-utils";
import { expect, it, vi } from "vitest";
import {
  createAgentEngine, DefaultPolicyGate, FileTransactionalJournal, InMemoryBudgetLease, MemoryJournal,
  rootBudgetCoordStreamId, SharedBudgetLineageCoordinator,
  type EngineToolSpec, type ModelPort, type ModelStreamFrame, type ToolSettlementItem,
} from "../durable.js";

const target = { provider: "test", endpoint: "local", model: "m", authDomain: "t", protocol: "openai-responses" };
const usage = { totalInputTokens: 3, uncachedInputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0,
  outputTokens: 2, authoritative: true };
const close = { type: "turn_end", stopReason: "tool_use", usage } as const;
const end = { ...close, stopReason: "end_turn" } as const;
const base = { version: "1", schema: { type: "object" }, effectClass: "pure_read", conflictDomain: "test" } as const;
const spec = { input: "go", target, maxOutputTokens: 2 };
const append = { type: "append_input", parts: [{ type: "text", text: "FOLLOW_UP" }] } as const;

function gate() {
  let enter!: () => void, release!: () => void;
  const reached = new Promise<void>(resolve => { enter = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { reached, release, pause() { enter(); return wait; } };
}

function* call(name: string, args = {}): Generator<ModelStreamFrame> {
  const id = { sourceIndex: 0, providerCallId: "call" };
  yield { type: "tool_call_start", ...id, name };
  yield { type: "tool_call_delta", ...id, argsFragment: JSON.stringify(args) };
  yield { type: "tool_call_end", ...id, release: "after_turn" };
}

for (const type of ["append_input", "steer"] as const) {
  it.each(["direct", "same", "peer", "compact"])("delivers pre-send " + type + " at its real boundary (%s)", async route => {
    const rootDir = route === "compact" ? await createTempDir("pre-send") : undefined;
    const journal = rootDir ? new FileTransactionalJournal({ rootDir }) : new MemoryJournal();
    const cut = gate(), views: [string, boolean][] = [];
    let first = true;
    const contextTransform = { id: "cut", async beforeModelStep() {
      if (first) { first = false; await cut.pause(); }
    } };
    const modelPort: ModelPort = {
      canContinue: () => false, countInputTokensUpperBound: () => 3,
      async *stream(request) {
        views.push([request.attemptId.split(":step-").at(-1)!, JSON.stringify(request.messages).includes("FOLLOW_UP")]);
        yield end;
      },
    };
    const owner = createAgentEngine({ modelPort, journal });
    let run = await owner.open("r", { ...spec, contextTransform }, "initial");
    try {
      await cut.reached;
      expect((await owner.submit(run, "X", { ...append, type })).status).toBe("accepted_in_run");
      const before = (await run.getSnapshot())!;
      expect(before.facts.map(f => f.type)).toEqual(["run_opened", "input_accepted"]);
      expect(before.items.map(item => item.kind)).toEqual(["user_input"]);
      expect(Object.keys(before.budgetIntents ?? {})).toHaveLength(0);
      expect(views).toHaveLength(0);
      if (journal instanceof FileTransactionalJournal) await journal.compactRun("r");
      if (route !== "direct") {
        const peer = route === "same" ? owner : createAgentEngine({ modelPort,
          journal: rootDir ? new FileTransactionalJournal({ rootDir }) : journal });
        run = await peer.resume("r", { contextTransform });
      }
    } finally { cut.release(); }
    const terminal = await run.waitForTerminal(), ordinary = type === "append_input";
    expect(terminal.status).toBe("completed");
    expect(views).toEqual(ordinary ? [["1:try-0",false],["2:try-0",true]] : [["1:try-0",true]]);
    expect(terminal.usage.totalInputTokens).toBe(ordinary ? 6 : 3);
    expect((await run.getSnapshot())?.items.filter(i => i.kind === "user_input" && i.commandId === "X"))
      .toMatchObject([{ seenAtStep: ordinary ? 2 : 1 }]);
  }, 10000);
}

it.each(["before admission", "contact", "compact", "over cap"])(
  "keeps the original 199 hold separate from proof of a pending request (%s)", async mode => {
    const rootDir = mode === "compact" ? await createTempDir("lost-contact") : undefined;
    const journal = rootDir ? new FileTransactionalJournal({ rootDir }) : new MemoryJournal();
    const entered = gate(), oldCalls: string[] = [], seen: boolean[] = [];
    const budgetLease = new InMemoryBudgetLease({ maxTotalTokens: 300, hardBudget: true });
    const original = journal.admitStart.bind(journal);
    vi.spyOn(journal, "admitStart").mockImplementation(async (request, begin) => {
      if (request.kind === "model" && request.writerEpoch === 1 && mode === "before admission") await entered.pause();
      return original(request, begin);
    });
    const owner = createAgentEngine({ journal, modelPort: {
      canContinue: () => false, countInputTokensUpperBound: () => 149,
      async *stream(req) {
        oldCalls.push(req.attemptId);
        yield { type: "turn_start" };
        await entered.pause();
        yield end;
      },
    } });
    const originalRun = await owner.open("r", { ...spec, maxOutputTokens: 50, governance: { budgetLease } }, "i");
    void originalRun.waitForTerminal().catch(() => undefined);
    try {
      await entered.reached;
      expect((await owner.submit("r", "X", append)).status).toBe("accepted_in_run");
      expect(oldCalls).toHaveLength(mode === "before admission" ? 0 : 1);
      expect(budgetLease.snapshot().reservedPendingTokens).toBe(199);
      if (journal instanceof FileTransactionalJournal) await journal.compactRun("r");
      const over = mode === "over cap";
      const peer = createAgentEngine({
        journal: rootDir ? new FileTransactionalJournal({ rootDir }) : journal,
        modelPort: { canContinue: () => false, countInputTokensUpperBound: () => over ? 100 : 50,
          async *stream(req) {
            expect(req.maxOutputTokens).toBe(50);
            seen.push(JSON.stringify(req.messages).includes("FOLLOW_UP"));
            yield { ...end, usage: { ...usage, totalInputTokens: 30, uncachedInputTokens: 30, outputTokens: 10 } };
          },
        },
      });
      const recovered = await peer.resume("r", {
        governance: { budgetLease: new InMemoryBudgetLease({ maxTotalTokens: 350, hardBudget: true }) },
      });
      const terminal = await recovered.waitForTerminal();
      const delivered = !over && mode !== "before admission";
      expect(seen).toEqual(over ? [] : [delivered]);
      expect(terminal.status).toBe(delivered ? "completed" : "limit_exceeded");
      expect(terminal.unconsumedInputs.map(i => i.commandId)).toEqual(delivered ? [] : ["X"]);
      expect((await peer.submit("r", "X", append)).status).toBe(delivered ? "consumed" : "sealed_unconsumed");
    } finally { entered.release(); }
  }, 15000);

for (const file of [false, true]) {
  it.each(["ok", "empty", "denied", "rejected", "changed", "failed check"])(
    "locates and verifies a read on either side of a claim (file=" + file + ", %s)", async mode => {
      const outcomes: unknown[] = [];
      for (const replace of [false, true]) {
        const store = file ? new FileTransactionalJournal({ rootDir: await createTempDir("resolve") }) : new MemoryJournal();
        const atCut = gate(), starts: number[] = [], requests: string[] = [];
        let held = false, authorized = false;
        const write = store.append.bind(store);
        vi.spyOn(store, "append").mockImplementation(async (...args) => {
          const result = await write(args[0], args[1], args[2], args[3]);
          if (!held && args[3].some(entry => entry.kind === "in_flight_turn" && entry.state?.budgetSettled)) {
            held = true;
            await atCut.pause();
          }
          return result;
        });
        const tools: EngineToolSpec[] = [{ ...base, name: "read",
          async resolveResources() {
            if (mode === "empty") return [];
            if (mode === "rejected" || mode === "denied" || (authorized && mode === "failed check")) throw Error("locator offline");
            return [authorized && mode === "changed" ? "test:b" : "test:a"];
          },
          async execute(_, ctx) { starts.push(ctx.writerEpoch); return "ok"; },
        }];
        const policyGate = new DefaultPolicyGate({ allowedTools: mode === "denied" ? [] : ["read"] });
        const original = policyGate.authorize.bind(policyGate);
        vi.spyOn(policyGate, "authorize").mockImplementation(input => { authorized = true; return original(input); });
        const governance = { policyGate };
        const modelPort: ModelPort = { canContinue: () => false,
          async *stream({ priorToolActivity }) {
            if (requests.push(priorToolActivity!) === 1) { yield* call("read"); yield close; }
            else yield end;
          },
        };
        const fresh = () => createAgentEngine({ journal: store, modelPort });
        let run = await fresh().open("r", { ...spec, tools, governance }, "i");
        try {
          await atCut.reached;
          expect((await run.getSnapshot())?.inFlightTurn).toMatchObject({
            stopReason: "tool_use", budgetSettled: true, assistantBlocks: [{ release: "after_turn" }],
          });
          expect(starts).toHaveLength(0);
          if (replace) run = await fresh().resume("r", { tools, governance });
          if (!file || !replace) atCut.release();
          const result = await run.waitForTerminal();
          const ok = mode === "ok" || mode === "empty";
          expect(starts).toEqual(ok ? [replace ? 2 : 1] : []);
          expect(result.status).toBe("completed");
          expect(requests).toEqual(["none", ok ? "started" : "none"]);
          expect(result.settlements).toHaveLength(1);
          expect(result.settlements[0]?.notStartedReason).toBe(ok ? undefined :
            mode === "denied" ? "policy_denied" : mode === "changed" ? "resource_identity_changed" : "dispatch_failed");
          outcomes.push(result.settlements.map(({ status, content, notStartedReason }) => [status, content, notStartedReason]));
        } finally { atCut.release(); }
      }
      expect(outcomes[0]).toEqual(outcomes[1]);
    }, 15000);
}

it.each(["allow", "deny"])("keeps nested initial location conservative until authorization (%s)", async decision => {
  const starts = vi.fn(async () => "unexpected");
  let leaf: ToolSettlementItem | undefined, calls = 0;
  const tools: EngineToolSpec[] = [{
    ...base, name: "delegate", conflictDomain: "wrapper", async execute(_, ctx) {
      leaf = await ctx.invokeNestedTool!("leaf", {});
      return "reported";
    },
  }, {
    ...base, name: "leaf", async resolveResources() { throw Error("unavailable target"); }, execute: starts,
  }];
  const engine = createAgentEngine({ modelPort: {
    canContinue: () => false, async *stream() {
      if (!calls++) { yield* call("delegate"); yield close; } else yield end;
    },
  } });
  const policyGate = new DefaultPolicyGate({ allowedTools: decision === "allow" ? ["delegate", "leaf"] : ["delegate"] });
  const result = await engine.run({ ...spec, tools, governance: { policyGate } });
  expect(result.status).toBe("completed");
  expect(calls).toBe(2);
  expect(starts).not.toHaveBeenCalled();
  expect(leaf).toMatchObject(decision === "allow" ? { status: "error", notStartedReason: "dispatch_failed" }
    : { status: "denied", notStartedReason: "policy_denied" });
});

it.each(["empty", "failed", "changed", "failed edit"])("rechecks the approved target before any write (%s)", async mode => {
  const rootDir = await createTempDir("bound-target"), journal = new FileTransactionalJournal({ rootDir });
  let afterApproval = false, calls = 0, inspectedEdit = false;
  const execute = vi.fn(async () => "forbidden");
  const tools: EngineToolSpec[] = [{ ...base, name: "save", effectClass: "external",
    schema: { type: "object", properties: { key: { type: "string" } } },
    resolveResources(args) {
      if (args.key === "edited") {
        inspectedEdit = true;
        throw Error("edited target unavailable");
      }
      if (!afterApproval || mode === "failed edit") return ["test:a"];
      if (mode === "failed") throw Error("no identity");
      return mode === "empty" ? [] : ["test:b"];
    }, execute,
  }];
  const governance = { policyGate: new DefaultPolicyGate({ allowedTools: ["save"], approvalRequiredTools: ["save"] }) };
  const modelPort: ModelPort = { canContinue: () => false, async *stream() {
    if (!calls++) { yield* call("save"); yield close; } else yield end;
  } };
  const owner = createAgentEngine({ journal, modelPort, autoResumeParked: false });
  const handle = await owner.open("r", { ...spec, tools, governance }, "input");
  await vi.waitFor(async () => expect((await handle.getSnapshot())?.parked).toBe(true), { timeout: 7500 });
  const requestId = (await handle.getSnapshot())!.pendingApprovals![0]!.ticket.requestId;
  afterApproval = true;
  const peer = createAgentEngine({ journal: new FileTransactionalJournal({ rootDir }), modelPort, autoResumeParked: false });
  await peer.submit("r", "vote", { type: "approval_decision", requestId, approved: true,
    ...(mode === "failed edit" && { editedArgs: { key: "edited" } }),
  });
  const result = await (await peer.resume("r", { tools, governance })).waitForTerminal();
  expect(inspectedEdit).toBe(mode === "failed edit");
  expect(execute).not.toHaveBeenCalled();
  expect(result.settlements).toHaveLength(1);
  expect(result.settlements[0]?.status).not.toBe("ok");
  expect((await journal.snapshot("r"))!.facts.some(f => f.type === "tool_dispatched")).toBe(false);
}, 15000);

it.each([60, 4])("takes a single payer cut when cg (%i) commits during pc hydration", async limit => {
  const rootDir = await createTempDir("successive-transfers");
  const store = () => new FileTransactionalJournal({ rootDir });
  const journal = store(), gates = { p: gate(), c: gate(), g: gate(), remote: gate() };
  const contacts: string[] = [];
  const engine = (remote = false) => createAgentEngine({ journal: store(), modelPort: {
    canContinue: () => false, async countInputTokensUpperBound({ runId }) {
      await gates[remote ? "remote" : runId as keyof typeof gates].pause();
      return 3;
    }, async *stream({ attemptId, runId }) {
      if (runId === "g") contacts.push(attemptId);
      yield end;
    },
  } });
  const owner = engine(), peer = engine(true), mover = engine();
  const pc = { transferId: "pc", parentRunId: "p", childRunId: "c", controllerId: "job", backgroundLimits: { maxTotalTokens: 100 } };
  const cg = { transferId: "cg", parentRunId: "c", childRunId: "g", controllerId: "job", backgroundLimits: { maxTotalTokens: limit } };
  const coordinator = SharedBudgetLineageCoordinator.prototype;
  const actual = coordinator.hydrateRunBudgetLease;
  let transferring = false, moved = false;
  let originalPayer: import("../durable.js").BudgetLease | undefined;
  const load = vi.spyOn(coordinator, "hydrateRunBudgetLease").mockImplementation(async function(
    this: SharedBudgetLineageCoordinator, input, checked,
  ) {
    if (transferring && !moved && input.runId === "g" && input.excludePendingAttemptId) {
      moved = true;
      expect((await mover.detachSubRun!(cg)).detached).toBe(true);
    }
    const result = await actual.call(this, input, checked);
    if (!transferring && input.runId === "g" && input.snap.writerEpoch === 2) originalPayer = result.budgetLease;
    return result;
  });
  const applied = vi.spyOn(coordinator, "applyTransfer");
  try {
    const parent = await owner.open("p", { ...spec, governance: {
      budgetLease: new InMemoryBudgetLease({ leaseId: "pool", maxTotalTokens: 500 }),
    } }, "p");
    await gates.p.reached;
    const spawn = (parentId: string, runId: string) => owner.spawnSubRun!(parentId,
      { runId, input: runId, budgetSlice: { maxTotalTokens: 100 } }, runId);
    const child = await spawn("p", "c");
    await gates.c.reached;
    const old = await spawn("c", "g");
    void old.waitForTerminal().catch(() => undefined);
    await gates.g.reached;
    const active = await peer.resume("g");
    await gates.remote.reached;
    const receipt = await mover.detachSubRun!(pc);
    expect(receipt).toMatchObject({ transferId: "pc", detached: true, transferredTokens: 100 });
    transferring = true;
    gates.remote.release();
    const result = await active.waitForTerminal();
    expect(moved).toBe(true);
    expect(originalPayer).toBeDefined();
    const bindings = applied.mock.calls.filter(([state]) => "runId" in state && state.runId === "g" &&
      "commitChannel" in state && (state.commitChannel as { writerEpoch: number }).writerEpoch === 2);
    expect(bindings.length).toBeGreaterThan(0);
    for (const [state] of bindings) {
      expect(state.appliedDetachedTransferId).toBe("cg");
      expect(state.budgetLease.snapshot().maxTotalTokens).toBe(limit);
      expect(state.preDetachBudgetLeaseByTransferId?.get("cg")).toBe(originalPayer);
      expect(originalPayer!.snapshot().maxTotalTokens).toBe(100);
    }
    const enough = limit >= 5;
    expect(result.status).toBe(enough ? "completed" : "limit_exceeded");
    expect(contacts).toHaveLength(enough ? 1 : 0);
    const bills = (await journal.snapshot({ coordinationId: rootBudgetCoordStreamId("pool") }))!.coordinationState!.attempts;
    const charges = Object.values(bills as Record<string, { attemptId: string; runId: string; status: string; actualTokens: number; scopeIds: string[] }>)
      .filter(x => x.runId === "g" && x.status === "settled");
    if (enough) expect(charges).toMatchObject([{ attemptId: contacts[0], actualTokens: 5,
      scopeIds: ["pool", JSON.stringify(["pool", null, "detached:g"])] }]);
    else expect(charges).toEqual([]);
    const live = bindings[0]![0];
    const current = live.budgetLease;
    expect(await owner.detachSubRun!(pc)).toEqual(receipt);
    expect(live.budgetLease).toBe(current);
    expect(live.appliedDetachedTransferId).toBe("cg");
    gates.g.release();
    gates.c.release();
    await child.waitForTerminal();
    gates.p.release();
    await parent.waitForTerminal();
    expect(contacts).toHaveLength(enough ? 1 : 0);
  } finally {
    load.mockRestore();
    applied.mockRestore();
    for (const marker of Object.values(gates)) marker.release();
  }
}, 25000);
