import { createTempDir } from "@zhixing-ai/test-utils";
import { expect, it, vi } from "vitest";
import {
  createAgentEngine, DefaultPolicyGate, FileTransactionalJournal, InMemoryBudgetLease, MemoryJournal, RunTreeCoordinator,
  ExecutionStartRefusedError, StaleWriterEpochError, VersionConflictError,
  type BudgetLease, type EngineToolSpec, type JournalPort, type ModelPort, type ModelStreamRequest,
} from "../durable.js";

const target = { provider: "test", endpoint: "local", model: "m", authDomain: "t", protocol: "openai-responses" };
const usage = { totalInputTokens: 30, uncachedInputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0,
  outputTokens: 10, authoritative: true };
const end = { type: "turn_end", stopReason: "end_turn", usage } as const;
const command = (name: string, type: "append_input" | "steer" = "append_input") => ({
  type, parts: [{ type: "text", text: "follow-" + name }],
} as const);
const notes = (r: ModelStreamRequest) => JSON.stringify(r.messages).match(/follow-[A-Z]/g) ?? [];
const lease = (maxTotalTokens: number) => new InMemoryBudgetLease({ maxTotalTokens, hardBudget: true });
const spec = { input: "start", target, maxOutputTokens: 50 };

function gate() {
  let enter!: () => void, release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const reached = new Promise<void>(resolve => { enter = resolve; });
  return { reached, release, async pause() { enter(); await wait; } };
}

function narrow(store: JournalPort): JournalPort {
  return {
    isDurable: store.isDurable, authorityId: store.authorityId,
    openRun: store.openRun.bind(store), append: store.append.bind(store),
    read: store.read.bind(store), snapshot: store.snapshot.bind(store),
    admitStart: store.admitStart!.bind(store),
    listUnverifiedWritersInDomain: store.listUnverifiedWritersInDomain?.bind(store),
  };
}

for (const route of ["local", "peer", "compact", "narrow"] as const) {
  it.each(["before", "entered", "positive", "cancel"] as const)(
    "orders append by admission independently of submitter and claimant (" + route + ", %s)", async cut => {
      const rootDir = route === "compact" ? await createTempDir("admitted-request") : undefined;
      const store = rootDir ? new FileTransactionalJournal({ rootDir }) : new MemoryJournal();
      const journal = (): JournalPort => route === "narrow" ? narrow(store) :
        rootDir ? new FileTransactionalJournal({ rootDir }) : store;
      const initial = journal(), enter = gate(), calls: string[] = [], seen: string[][] = [];
      const budgetLease = lease(300);
      const start = initial.admitStart!.bind(initial);
      if (cut === "before") initial.admitStart = async (request, begin) => {
        if (request.kind === "model" && request.writerEpoch === 1) await enter.pause();
        return start(request, begin);
      };
      const modelPort: ModelPort = {
        canContinue: () => false, countInputTokensUpperBound: ({ attemptId }) =>
          attemptId.endsWith("step-1:try-0") ? 149 : 50,
        async *stream(req) {
          calls.push(req.attemptId);
          if (req.attemptId.endsWith("step-1:try-0")) {
            yield { type: "turn_start", ...(cut === "positive" && { responseId: "reply" }) };
            if (cut === "positive") yield { type: "text_delta", text: "partial" };
            await enter.pause();
          } else seen.push(notes(req));
          yield end;
        },
      };
      const owner = createAgentEngine({ journal: initial, modelPort });
      const other = createAgentEngine({ journal: journal(), modelPort });
      const sender = route === "local" ? owner : other;
      const handle = await owner.open("r", { ...spec, governance: { budgetLease } }, "i");
      void handle.waitForTerminal().catch(() => undefined);
      try {
        await enter.reached;
        const ack = await sender.submit("r", "X", command("X"));
        expect(ack.status).toBe("accepted_in_run");
        const at = (await store.snapshot("r"))!;
        const holds = Object.values(at.budgetIntents ?? {});
        expect(holds).toMatchObject([{ reservedTokens: 199, contact: { step: 1 } }]);
        expect(at.modelAdmission?.attemptId).toBe(cut === "before" ? undefined : holds[0]!.attemptId);
        if (at.modelAdmission) expect(at.modelAdmission.throughVersion).toBeLessThan(
          at.facts.find(f => f.type === "input_accepted")!.version);
        if (store instanceof FileTransactionalJournal) await store.compactRun("r");
        if (cut === "cancel") await sender.submit("r", "stop", { type: "cancel" });
        const recipient = route === "peer" ? owner : createAgentEngine({ journal: journal(), modelPort });
        const resumed = await recipient.resume("r", { governance: { budgetLease: lease(350) } });
        const result = await resumed.waitForTerminal();
        const delivered = cut === "entered" || cut === "positive";
        expect(seen).toEqual(cut === "cancel" ? [] : [delivered ? ["follow-X"] : []]);
        expect(result.status).toBe(delivered ? "completed" : cut === "before" ? "limit_exceeded" : "cancelled");
        expect(result.unconsumedInputs.map(i => i.commandId)).toEqual(delivered ? [] : ["X"]);
        expect((await other.submit("r", "X", command("X"))).status).toBe(delivered ? "consumed" : "sealed_unconsumed");
        expect(new Set(calls).size).toBe(calls.length);
        expect(result.usage.totalInputTokens).toBe(cut === "cancel" ? 0 : 30);
      } finally { enter.release(); }
    }, 14000);
}

it.each(["mixed", "repeated", "reserved retry", "steer"] as const)(
  "retains append order and unresolved selected inputs across takeover (%s)", async mode => {
    const journal = new MemoryJournal();
    const before = gate(), first = gate(), second = gate(), views: string[][] = [];
    const ids: string[] = [];
    const start = journal.admitStart.bind(journal);
    journal.admitStart = async (request, begin) => {
      if (request.kind === "model" && mode === "reserved retry" && request.writerEpoch === 2) await second.pause();
      return start(request, begin);
    };
    const modelPort: ModelPort = { canContinue: () => false, countInputTokensUpperBound: () => 3,
      async *stream(req) {
        const turn = ids.push(req.attemptId);
        views.push(notes(req));
        if (turn === 1) await first.pause();
        if (turn === 2 && mode === "repeated") await second.pause();
        yield end;
      },
    };
    const fresh = () => createAgentEngine({ journal, modelPort });
    const a = fresh(), b = fresh(), c = fresh();
    const contextTransform = { id: "controlled", async beforeModelStep() { if (mode === "mixed") await before.pause(); } };
    const initial = await a.open("r", { ...spec, contextTransform }, "i");
    void initial.waitForTerminal().catch(() => undefined);
    try {
      if (mode === "mixed") {
        await before.reached;
        await b.submit("r", "A", command("A"));
        before.release();
      }
      await first.reached;
      await b.submit("r", "B", command("B"));
      if (mode === "steer") await b.submit("r", "S", command("S", "steer"));
      let latest = await b.resume("r", { contextTransform });
      if (mode === "repeated" || mode === "reserved retry") {
        void latest.waitForTerminal().catch(() => undefined);
        await second.reached;
        latest = await c.resume("r", { contextTransform });
      }
      const result = await latest.waitForTerminal();
      expect(result.status).toBe("completed");
      const expected = mode === "mixed" ? [[], [], ["follow-A"], ["follow-A", "follow-B"]]
        : mode === "repeated" ? [[], ["follow-B"], ["follow-B"]] : mode === "steer"
          ? [[], ["follow-S"], ["follow-S", "follow-B"]] : [[], ["follow-B"]];
      expect(views).toEqual(expected);
      const snapshot = (await latest.getSnapshot())!;
      expect(snapshot.items.filter(i => i.kind === "user_input" && i.commandId === "B")).toHaveLength(1);
      expect(result.unconsumedInputs).toEqual([]);
    } finally { before.release(); first.release(); second.release(); }
  });

it.each([true, false])("does not advance an earlier append by receiving a later one while parked (before=%s)", async before => {
  const rootDir = await createTempDir("parked-inbox"), journal = new FileTransactionalJournal({ rootDir });
  const wait = gate(), views: string[][] = [], execute = vi.fn(async () => "ok");
  const tools: EngineToolSpec[] = [{ name: "view", effectClass: "pure_read", schema: { type: "object" }, execute }];
  const governance = { policyGate: new DefaultPolicyGate({ allowedTools: ["view"], approvalRequiredTools: ["view"] }) };
  const modelPort: ModelPort = { canContinue: () => false, async *stream(r) {
    if (views.push(notes(r)) === 1) {
      await wait.pause();
      const key = { sourceIndex: 0, providerCallId: "read" };
      yield { ...key, type: "tool_call_start", name: "view" };
      yield { ...key, type: "tool_call_delta", argsFragment: "{}" };
      yield { ...key, type: "tool_call_end" };
      yield { type: "turn_end", stopReason: "tool_use", usage };
    } else yield end;
  } };
  const owner = createAgentEngine({ journal, modelPort, autoResumeParked: false });
  const old = await owner.open("r", { ...spec, tools, governance }, "i");
  const peer = createAgentEngine({ journal: new FileTransactionalJournal({ rootDir }), modelPort, autoResumeParked: false });
  await wait.reached;
  if (before) await peer.submit("r", "A", command("A"));
  wait.release();
  await vi.waitFor(async () => expect((await old.getSnapshot())?.parked).toBe(true), { timeout: 5500 });
  const receipt = (await old.getSnapshot())!.pendingApprovals![0]!;
  await peer.submit("r", "B", command("B"));
  await peer.submit("r", "grant", { type: "approval_decision", requestId: receipt.ticket.requestId, approved: true });
  await journal.compactRun("r");
  const result = await (await peer.resume("r", { tools, governance })).waitForTerminal();
  expect(result.status).toBe("completed");
  expect(views).toEqual(before ? [[], [], ["follow-A"], ["follow-A", "follow-B"]] : [[], ["follow-B"]]);
  expect(execute).toHaveBeenCalledOnce();
}, 18000);

it.each(["block", "push", "other lease"])("an observer returning %s cannot select the child or grandchild account", mode => {
  const tree = new RunTreeCoordinator(new MemoryJournal());
  const before = lease(400), after = lease(150), observed: string[] = [];
  const child = before.deriveChildLease({ childRunId: "Q", maxTotalTokens: 70 });
  const grandchild = child.deriveChildLease!({ childRunId: "G", maxTotalTokens: 40 });
  for (const [parent, id, account, depth] of [["P", "Q", child, 1], ["Q", "G", grandchild, 2]] as const) {
    tree.registerForegroundChild({ parentRunId: parent, childRunId: id, depth, childLease: account,
      observation: { result: new Promise<undefined>(() => {}), release() {} }, detached: false },
      { runId: parent, knownForegroundChildIds: new Set([id]), unconfirmedEffects: [] });
  }
  const note: (id: string) => void = id => {
    const n = observed.push(id);
    if (mode === "push") return n;
    if (mode === "other lease") return before;
  };
  const wrap = vi.fn((v: BudgetLease, id: string) => {
    if (id === "G") expect(tree.getSubRunLink("Q")?.childLease.snapshot().maxTotalTokens).toBe(70);
    return v;
  });
  tree.rehomeForegroundDescendantsBudget({ parentRunId: "P", parentDetachedLease: after, transferId: "P2",
    wrapLease: wrap, onDescendantRehomed: note });
  expect(observed).toEqual(["Q", "G"]);
  expect(wrap).toHaveBeenCalledTimes(2);
  expect(tree.getSubRunLink("Q")!.childLease.snapshot().maxTotalTokens).toBe(70);
  expect(tree.getSubRunLink("G")!.childLease.snapshot().maxTotalTokens).toBe(40);
});

it.each(["void", "promise"])("closes a %s acknowledgement that returned without entering", async mode => {
  const journal = narrow(new MemoryJournal());
  const stream = vi.fn(async function* () { yield end; });
  journal.admitStart = (_request, begin) => {
    if (mode === "void") { queueMicrotask(begin); return; }
    queueMicrotask(() => queueMicrotask(begin));
    return Promise.resolve();
  };
  const result = await createAgentEngine({ journal, modelPort: { canContinue: () => false, stream } }).run(spec);
  expect(result.error?.code).toBe("journal_error");
  expect(stream).not.toHaveBeenCalled();
});

for (const mode of ["throw", "reject"] as const) {
  it.each(["journal", "refusal", "stale", "conflict"] as const)(
    "keeps the original pull, tool and reply after a lost " + mode + " confirmation (%s)", async fault => {
      const store = new MemoryJournal(), journal = narrow(store);
      const calls: string[] = [], starts: string[] = [], recorded: string[] = [];
      const execute = vi.fn(async () => "result");
      const tools: EngineToolSpec[] = [{ name: "read", schema: { type: "object" }, effectClass: "pure_read", execute }];
      journal.admitStart = (request, begin) => {
        const id = request.kind === "model" ? request.attemptId! : request.callKey!;
        store.admitStart(request, begin);
        starts.push(id);
        begin(); // The port must not be able to spend this permit twice.
        const error = fault === "stale" ? new StaleWriterEpochError("r", 1, 2) :
          fault === "refusal" ? ExecutionStartRefusedError.unavailable() :
          fault === "conflict" ? new VersionConflictError("r", 1, 2) : Error("lost admission");
        if (mode === "throw") throw error;
        return Promise.reject(error);
      };
      journal.snapshot = async (...args) => {
        const state = await store.snapshot(...args);
        if (state?.modelAdmission) recorded.push(state.modelAdmission.attemptId);
        return state;
      };
      const modelPort: ModelPort = { canContinue: () => false, countInputTokensUpperBound: () => 30,
        async *stream(request) {
          if (calls.push(request.attemptId) === 1) {
            const key = { sourceIndex: 0, providerCallId: "read" };
            yield { type: "tool_call_start", ...key, name: "read" };
            yield { type: "tool_call_delta", ...key, argsFragment: "{}" };
            yield { type: "tool_call_end", ...key, release: "after_turn" };
            yield { ...end, stopReason: "tool_use" };
          } else yield end;
        },
      };
      const engine = createAgentEngine({ journal, modelPort });
      const result = await (await engine.open("r", { ...spec, tools }, "i")).waitForTerminal();
      expect(result.status).toBe("completed");
      expect(result.usage.totalInputTokens).toBe(60);
      expect(result.settlements).toMatchObject([{ status: "ok", providerCallId: "read" }]);
      expect(starts).toEqual([calls[0], result.settlements[0]!.callKey, calls[1]]);
      expect([...new Set(recorded)]).toEqual(calls);
      expect(Object.values((await store.snapshot("r"))!.budgetIntents!).map(i => i.status)).toEqual(["settled", "settled"]);
      const peer = createAgentEngine({ journal: store, modelPort });
      expect(await (await peer.resume("r", { tools })).waitForTerminal()).toEqual(result);
      expect(execute).toHaveBeenCalledOnce();
      expect(calls).toHaveLength(2);
    });

  it.each(["before", "unwritten", "other attempt", "other run", "other epoch", "closed", "unreadable"])(
    "cannot use a reservation or another admission after " + mode + " (%s)", async cut => {
      const store = new MemoryJournal(), journal = narrow(store);
      let entered = 0, checking = false;
      journal.admitStart = (request, begin) => {
        if (cut === "before") queueMicrotask(() => queueMicrotask(() => begin()));
        else if (cut === "unwritten") begin();
        else store.admitStart(request, begin);
        checking = true;
        const error = Error("no confirmation");
        if (mode === "throw") throw error;
        return Promise.reject(error);
      };
      journal.snapshot = async (...args) => {
        const value = await store.snapshot(...args);
        if (!checking || !value) return value;
        checking = false;
        if (cut === "unreadable") throw Error("readback unavailable");
        if (cut === "other run") return { ...value, runId: "other" };
        if (cut === "other epoch") return { ...value, writerEpoch: 2 };
        if (cut === "closed") return { ...value, closed: true };
        if (cut === "other attempt") return { ...value, modelAdmission: { ...value.modelAdmission!, attemptId: "other" } };
        return value;
      };
      const engine = createAgentEngine({ journal, modelPort: { canContinue: () => false, countInputTokensUpperBound: () => 30,
        async *stream() { entered++; yield end; } } });
      const result = await (await engine.open("r", spec, "i")).waitForTerminal();
      expect(entered).toBe(cut === "before" ? 0 : 1);
      expect(result).toMatchObject({ status: "failed", error: { code: "journal_error" }, usage: { totalInputTokens: 0 } });
      const after = (await store.snapshot("r"))!;
      expect(after.items.map(item => item.kind)).toEqual(["user_input"]);
      expect(Object.values(after.budgetIntents!)).toMatchObject([{ status: cut === "before" ? "released" : "reserved" }]);
    });
}

it.each(["same", "peer"])("only the live driver can consume a pull across %s takeover during confirmation", async route => {
  const store = new MemoryJournal(), journal = narrow(store), wait = gate(), calls: string[] = [];
  journal.admitStart = async (request, begin) => {
    store.admitStart(request, begin);
    await wait.pause();
    throw Error("confirmation lost after claim");
  };
  const modelPort: ModelPort = { canContinue: () => false, countInputTokensUpperBound: () => 30,
    async *stream(request) {
      yield { type: "text_delta", text: calls.push(request.attemptId) === 1 ? "original" : "new" };
      yield end;
    },
  };
  const owner = createAgentEngine({ journal, modelPort });
  const handle = await owner.open("r", spec, "i");
  void handle.waitForTerminal().catch(() => undefined);
  try {
    await wait.reached;
    const next = route === "same" ? owner : createAgentEngine({ journal: store, modelPort });
    const current = await next.resume("r", { writerEpoch: 2 });
    wait.release();
    const result = await current.waitForTerminal();
    expect(result.status).toBe("completed");
    expect(result.finalOutputText).toBe(route === "same" ? "original" : "new");
    expect(result.usage.totalInputTokens).toBe(30);
    expect(calls).toHaveLength(route === "same" ? 1 : 2);
    expect(new Set(calls).size).toBe(calls.length);
  } finally { wait.release(); }
});

it.each(["commit", "lost acknowledgment", "unwritten"])(
  "starts and pulls before recording a model admission, holding the command cut (%s)", async mode => {
    const rootDir = await createTempDir("ordered-contact"), journal = new FileTransactionalJournal({ rootDir });
    const atMarker = gate(), result = gate(), trace: string[] = [];
    type Commit = (input: {
      runUpdates: readonly { doc: { modelAdmission?: { attemptId: string } } }[];
    }, ...rest: unknown[]) => Promise<void>;
    const storage = journal as unknown as { commitMarkerLocked: Commit };
    const write = storage.commitMarkerLocked.bind(storage);
    let original = "", observed = false;
    vi.spyOn(storage, "commitMarkerLocked").mockImplementation(async (input, ...rest) => {
      if (observed || !input.runUpdates.some(update => update.doc.modelAdmission))
        return write(input, ...rest);
      observed = true;
      trace.push("record");
      await atMarker.pause();
      if (mode === "unwritten") throw Error("admission unavailable");
      await write(input, ...rest);
      if (mode === "lost acknowledgment") throw Error("admission ACK lost");
    });
    const port: ModelPort = { canContinue: () => false, stream(request) {
      original ||= request.attemptId;
      trace.push("stream");
      return (async function* () {
        trace.push("pull");
        await result.pause();
        yield end;
      })();
    } };
    const owner = createAgentEngine({ journal, modelPort: port });
    const peer = createAgentEngine({ journal: new FileTransactionalJournal({ rootDir }), modelPort: port });
    const handle = await owner.open("r", spec, "input");
    try {
      await atMarker.reached;
      expect(trace).toEqual(["stream","pull","record"]);
      const pending = peer.submit("r", "X", command("X")).then(response => {
        trace.push("accepted");
        return response;
      });
      atMarker.release();
      const ack = await pending;
      const snapshot = (await journal.snapshot("r"))!;
      if (mode === "unwritten") {
        expect(snapshot.modelAdmission).toBeUndefined();
        expect(ack.status === "accepted_in_run" || ack.status === "run_closed").toBe(true);
      } else {
        expect(ack.status).toBe("accepted_in_run");
        expect(snapshot.modelAdmission?.attemptId).toBe(original);
        expect(snapshot.modelAdmission!.throughVersion).toBeLessThan(snapshot.facts.find(f => f.type === "input_accepted")!.version);
      }
      result.release();
      const terminal = await handle.waitForTerminal();
      expect(terminal.status).toBe(mode === "unwritten" ? "failed" : "completed");
      expect(trace.filter(t => t === "pull")).toHaveLength(mode === "unwritten" ? 1 : 2);
    } finally { atMarker.release(); result.release(); }
  }, 15000);

it.each(["image", "over", "within"] as const)("checks a native direction before delivery (%s)", async mode => {
  const budget = lease(mode === "within" ? 2000 : 80);
  const offered = vi.fn(async () => { release(); return true; });
  let started!: () => void, release!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const finish = new Promise<void>(resolve => { release = resolve; });
  const sent: string[] = [];
  const engine = createAgentEngine({ modelPort: {
    canContinue: () => false, steerInFlight: offered,
    ...(mode !== "within" && { countInputTokensUpperBound: (r: Pick<ModelStreamRequest, "messages">) =>
      JSON.stringify(r.messages).includes("follow-") ? 300 : 30 }),
    async *stream(request) {
      sent.push(request.attemptId);
      started();
      await Promise.race([finish, new Promise<void>(resolve => request.abortSignal.addEventListener("abort", () => resolve()))]);
      if (!request.abortSignal.aborted) yield end;
    },
  } });
  const h = await engine.open("native", { ...spec, target: { ...target, supportedModalities: [] },
    governance: { budgetLease: budget }, limits: { deadlineMs: 1500 } }, "i");
  try {
    await ready;
    const steer = mode === "image" ? {
      type: "steer", parts: [{ type: "media", modality: "image",
        media: { mediaId: "pic", mediaType: "image/png", byteLength: 1, inlineDataBase64: "Bw==",
          sha256: "ca358758f6d27e6cf45272937977a748fd88391db679ceda7dc7bf1f005ee879" } }],
    } as const : command("A", "steer");
    expect((await engine.submit(h, "move", steer)).status).toBe("accepted_in_run");
    const result = await h.waitForTerminal();
    expect(sent).toHaveLength(1);
    expect(offered).toHaveBeenCalledTimes(mode === "within" ? 1 : 0);
    if (mode === "within") expect(result.status).toBe("completed");
    else {
      expect(result.error?.code).toBe(mode === "image" ? "capability_mismatch" : "budget_exceeded");
      expect(result.unconsumedInputs.map(i => i.commandId)).toEqual(["move"]);
    }
  } finally { release(); }
});

it.each([false, true])("quotes a native direction against the shared hold before sending, fits=%s", async fits => {
  const journal = new MemoryJournal();
  const limit = lease(1100), ready = gate();
  const offered: string[] = [];
  let first = 0;
  const engine = createAgentEngine({ journal, modelPort: {
    canContinue: () => false,
    async steerInFlight(id) {
      offered.push(id);
      const hold = (await journal.snapshot("native"))!.budgetIntents![id]!;
      expect(hold.reservedTokens).toBeGreaterThan(first);
      expect(hold.reservedTokens).toBe(limit.snapshot().reservedPendingTokens);
      ready.release();
      return true;
    },
    async *stream(request) {
      first = limit.snapshot().reservedPendingTokens;
      await Promise.race([ready.pause(), new Promise<void>(resolve => request.abortSignal.addEventListener("abort", () => resolve()))]);
      if (!request.abortSignal.aborted) yield end;
    },
  } });
  const h = await engine.open("native", { ...spec, governance: { budgetLease: limit }, limits: { deadlineMs: 2000 } }, "i");
  try {
    await ready.reached;
    const id = Object.keys((await journal.snapshot("native"))!.budgetIntents!)[0]!;
    await engine.submit(h, "move", command(fits ? "A" : "B".repeat(1200), "steer"));
    const result = await h.waitForTerminal();
    expect(offered).toEqual(fits ? [id] : []);
    expect(result.status).toBe(fits ? "completed" : "limit_exceeded");
    expect(limit.snapshot().reservedPendingTokens).toBe(fits ? 0 : first);
  } finally { ready.release(); }
});

it.each(["parent refusal", "profile", "child refusal", "allowed"] as const)(
  "keeps both approval ceilings on a foreground write (%s)", async mode => {
    const hold = gate(), starts: string[] = [];
    const profile = (allow: boolean) => ({ mode: "narrow_allow_within_profile", allowedTools: allow ? ["save"] : [] } as const);
    const engine = createAgentEngine({ modelPort: {
      canContinue: () => false, countInputTokensUpperBound: () => 30,
      async *stream(request) {
        if (request.runId === "p") await hold.pause();
        else if (!request.messages.some(m => m.role === "assistant")) {
          const key = { providerCallId: "c1", sourceIndex: 0 };
          yield { type: "tool_call_start", ...key, name: "save" };
          yield { type: "tool_call_delta", ...key, argsFragment: "{}" };
          yield { type: "tool_call_end", ...key };
          yield { ...end, stopReason: "tool_use" };
          return;
        }
        yield end;
      },
    } });
    const p = await engine.open("p", {
      ...spec, tools: [{ name: "save", effectClass: "stateful_local", schema: { type: "object" },
        execute: async (_, ctx) => { starts.push(ctx.runId); return "saved"; } }],
      governance: { policyGate: new DefaultPolicyGate({ allowedTools: ["save"], approvalRequiredTools: ["save"] }) },
      unattendedPolicy: mode === "parent refusal" ? { mode: "auto_deny" } : profile(mode !== "profile"),
    }, "input");
    try {
      await hold.reached;
      const c = await engine.spawnSubRun!("p", { runId: "c", input: "edit", unattendedPolicy: profile(mode !== "child refusal") }, "child");
      const result = await c.waitForTerminal();
      expect(starts).toEqual(mode === "allowed" ? ["c"] : []);
      expect(result.settlements.map(s => s.status)).toEqual([mode === "allowed" ? "ok" : "denied"]);
    } finally { hold.release(); await p.waitForTerminal(); }
  });

it.each([3, 8])("transfers the remaining slice at the joint bill of %s before the run receipt", async actual => {
  const rootDir = await createTempDir("joint-model-charge");
  const journal = new FileTransactionalJournal({ rootDir }), hold = gate(), wait = gate(), joint = journal.commitMultiRun.bind(journal);
  let observed = false;
  journal.commitMultiRun = async operations => {
    const value = await joint(operations);
    if (!observed && operations.some(op => op.runId === "c" && op.entries.some(entry =>
      entry.kind === "in_flight_turn" && entry.state?.budgetSettled === false))) {
      observed = true;
      await wait.pause();
    }
    return value;
  };
  const modelPort: ModelPort = {
    canContinue: () => false,
    async countInputTokensUpperBound(req) { if (req.runId === "p") await hold.pause(); return 3; },
    async *stream() { yield { ...end, usage: { ...usage, totalInputTokens: actual - 1, uncachedInputTokens: actual - 1, outputTokens: 1 } }; },
  };
  const owner = createAgentEngine({ journal, modelPort });
  const p = await owner.open("p", { ...spec, maxOutputTokens: 2, governance: { budgetLease: lease(100) } }, "p");
  const child = await owner.spawnSubRun!("p", { runId: "c", input: "do", budgetSlice: { maxTotalTokens: 10 } }, "c");
  try {
    await Promise.race([wait.reached, child.waitForTerminal().then(() => { throw Error("Missed joint commit"); })]);
    const peer = createAgentEngine({ journal: new FileTransactionalJournal({ rootDir }), modelPort });
    const request = { parentRunId: "p", childRunId: "c", transferId: "move", controllerId: "job" };
    const receipt = await peer.detachSubRun!(request);
    expect(receipt).toMatchObject({ detached: true, transferredTokens: 10 - actual });
    wait.release();
    expect(await owner.detachSubRun!(request)).toEqual(receipt);
  } finally {
    wait.release(); hold.release();
    await Promise.all([child.waitForTerminal(), p.waitForTerminal()]);
  }
});

it.each(["tokens", "cost"] as const)("reduces prepared output against the shared %s before a fresh driver sends", async field => {
  const journal = new MemoryJournal(), limits: number[] = [];
  const pricing = { inputPerMillionMicros: 1e6, cacheReadPerMillionMicros: 1e6,
    cacheWritePerMillionMicros: 1e6, outputPerMillionMicros: 1e6 };
  const run = async (id: string, minOutputTokens: number) => {
    const engine = createAgentEngine({ journal, modelPort: {
      canContinue: () => false,
      countInputTokensUpperBound: () => ({ tokenUpperBound: 15, minOutputTokens, canContinue: false }),
      async *stream(req) {
        limits.push(req.maxOutputTokens);
        yield { ...end, usage: { ...usage, uncachedInputTokens: 15, totalInputTokens: 15, outputTokens: req.maxOutputTokens } };
      },
    } });
    const budgetLease = new InMemoryBudgetLease({ leaseId: "pool",
      ...(field === "tokens" ? { maxTotalTokens: 100 } : { maxCostMicros: 100 }) });
    return (await engine.open(id, { ...spec, pricing, maxOutputTokens: id === "first" ? 40 : 100,
      governance: { budgetLease } }, id)).waitForTerminal();
  };
  expect((await run("first", 1)).status).toBe("completed");
  expect((await run("too high", 31)).status).toBe("limit_exceeded");
  expect((await run("fits", 30)).status).toBe("completed");
  expect(limits).toEqual([40, 30]);
});
