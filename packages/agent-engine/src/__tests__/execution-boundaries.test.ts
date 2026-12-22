import { createTempDir } from "@zhixing-ai/test-utils";
import { createCodeModeOrchestrationStrategy } from "../strategies.js";
import { expect, it, vi } from "vitest";
import {
  createAgentEngine, DefaultPolicyGate, FileTransactionalJournal, InMemoryBudgetLease, MemoryJournal, rootBudgetCoordStreamId,
  type BudgetLease, type EngineToolSpec, type ModelPort, type ModelStreamFrame,
} from "../durable.js";

const target = { provider: "fixture", endpoint: "local", model: "m", authDomain: "test", protocol: "openai-responses" };
const spec = { target, input: "go", maxOutputTokens: 2 };
const base = { version: "1", schema: { type: "object" }, effectClass: "external", conflictDomain: "test" } as const;
const usage = { totalInputTokens: 3, uncachedInputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0,
  outputTokens: 2, authoritative: true };
const end = { type: "turn_end", stopReason: "end_turn", usage } as const;
const close = { ...end, stopReason: "tool_use" } as const;
const append = { type: "append_input", parts: [{ type: "text", text: "later-note" }] } as const;
const done: ModelPort = { canContinue: () => false, async *stream() { yield end; } };

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

function* call(name: string, sourceIndex = 0, hold = false): Generator<ModelStreamFrame> {
  const key = { sourceIndex, providerCallId: "id-" + sourceIndex };
  yield { type: "tool_call_start", name, ...key };
  yield { type: "tool_call_delta", argsFragment: "{}", ...key };
  yield { type: "tool_call_end", ...key, ...(hold && { release: "after_turn" as const }) };
}

it.each(["cancel", "revoke_permission"] as const)("runs %s immediately after the active admission", async type => {
  const journal = new MemoryJournal(), inFlight = gate(), first = gate(), blocked = gate(), finish = gate();
  const write = journal.append.bind(journal);
  vi.spyOn(journal, "append").mockImplementation(async (...args) => {
    if (args[3].some(e => e.kind === "fact" && e.event.type === "input_accepted" && e.event.commandId === "a")) {
      first.release();
      await blocked.wait;
    }
    return write(...args);
  });
  const engine = createAgentEngine({ journal, modelPort: { ...done,
    async *stream() { inFlight.release(); await finish.wait; yield end; },
  } });
  const handle = await engine.open("r", spec, "input");
  try {
    await inFlight.wait;
    const a = engine.submit("r", "a", append);
    await first.wait;
    const more = ["b", "c"].map(id => engine.submit("r", id, append));
    const control = engine.submit("r", "stop", type === "cancel" ? { type } : { type, toolName: "read" });
    blocked.release();
    await Promise.all([a, ...more, control]);
    const order = (await handle.getSnapshot())!.facts.flatMap(f =>
      ["input_accepted", "cancel_accepted", "permission_revoked"].includes(f.type) && "commandId" in f ? [f.commandId] : []);
    expect(order).toEqual(["a", "stop", "b", "c"]);
  } finally { blocked.release(); finish.release(); }
  expect((await handle.waitForTerminal()).status).toBe(type === "cancel" ? "cancelled" : "completed");
});

it.each(["memory", "file"])("retains a closed reply and digest across a peer and pruning (%s)", async mode => {
  const rootDir = mode === "file" ? await createTempDir("closed-receipt") : undefined;
  const memory = new MemoryJournal();
  const open = () => rootDir ? new FileTransactionalJournal({ rootDir }) : memory;
  const create = () => createAgentEngine({ journal: open(), modelPort: done });
  const owner = create(), peer = create();
  const terminal = await (await owner.open("r", spec, "i")).waitForTerminal();
  const result = { runId: "r", commandId: "late", status: "run_closed", terminalSeq: terminal.terminalSeq };
  expect(await peer.submit("r", "late", append)).toEqual(result);
  const stored = (await open().read("r", 0)).find(r => r.entry.kind === "command_receipt" && r.entry.commandId === "late");
  expect(stored?.entry).toMatchObject({ receipt: result });
  if (rootDir) await new FileTransactionalJournal({ rootDir }).compactRun("r");
  else memory.pruneClosedRuns(0);
  for (const reader of [owner, peer, create()]) {
    await expect(reader.submit("r", "late", { ...append, type: "steer" })).rejects.toMatchObject({ code: "idempotency_conflict" });
    expect(await reader.submit("r", "late", append)).toEqual(result);
  }
});

it.each(["admission", "interruption", "claim", "append"] as const)(
  "keeps the accepted direction and the same bill across the read %s boundary", async boundary => {
    const rootDir = await createTempDir("direction-admission"), journal = new FileTransactionalJournal({ rootDir });
    const ready = gate(), release = gate(), finished = gate(), stream = gate();
    const atResult = gate(), publish = gate();
    const store = journal.append.bind(journal);
    if (boundary === "claim") vi.spyOn(journal, "append").mockImplementation(async (...args) => {
      if (args[3].some(e => e.kind === "writer_state_update" && e.settledSnapshot)) {
        atResult.release();
        await publish.wait;
      }
      return store(...args);
    });
    const admit = journal.admitStart.bind(journal);
    vi.spyOn(journal, "admitStart").mockImplementation(async (request, begin) => {
      if (request.kind !== "tool") return admit(request, begin);
      ready.release();
      await release.wait;
      try { await admit(request, begin); } finally { finished.release(); }
    });
    const execute = vi.fn(async () => "ok");
    const tools = [{ ...base, name: "doit", effectClass: "pure_read" as const, resolveResources: () => ["test:item"], execute }];
    const requests: string[] = [];
    const modelPort: ModelPort = { ...done, async *stream(input) {
      requests.push(input.attemptId);
      if (requests.length === 1) {
        input.abortSignal.addEventListener("abort", stream.release, { once: true });
        yield { type: "text_delta", text: "OLD" };
        const key = { providerCallId: "run1", sourceIndex: 0 };
        yield { type: "tool_call_start", ...key, name: "doit" };
        yield { type: "tool_call_delta", ...key, argsFragment: "{}" };
        yield { type: "tool_call_end", ...key };
        await stream.wait;
        yield close;
      } else yield end;
    } };
    const peer = createAgentEngine({ modelPort, journal: new FileTransactionalJournal({ rootDir }) });
    const budgetLease = new InMemoryBudgetLease({ leaseId: "shared", maxTotalTokens: boundary === "claim" ? 1212 : 1200 });
    const handle = await createAgentEngine({ journal, modelPort }).open("r", {
      target: { ...target, provider: "test", authDomain: "t", contextWindow: 4096 }, input: "old task",
      tools, maxOutputTokens: 8, governance: { budgetLease }, limits: { deadlineMs: 12000, maxModelRetriesPerStep: 0 },
    }, "i");
    const terminal = handle.waitForTerminal();
    try {
      await Promise.race([ready.wait, terminal.then(() => { throw Error("missed the original permit"); })]);
      const prior = (await journal.snapshot("r"))!.facts.find(f => f.type === "tool_dispatched");
      expect(prior).toMatchObject({ attemptId: requests[0], toolName: "doit" });
      const command = { type: boundary === "append" ? "append_input" as const : "steer" as const,
        parts: [{ type: "text" as const, text: "NEW-ROUTE" }] };
      expect((await peer.submit("r", "X", command)).status).toBe("accepted_in_run");
      const accepted = (await journal.snapshot("r"))!.facts.find(f => f.type === "input_accepted");
      expect(accepted!.version).toBeGreaterThan(prior!.version);
      let wait = terminal;
      if (boundary === "claim") {
        await Promise.race([atResult.wait, terminal.then(() => { throw Error("missed the result commit"); })]);
        const cut = await journal.snapshot("r");
        expect(cut?.inFlightTurn).toMatchObject({ attemptId: requests[0], stopReason: "interrupted" });
        expect(cut!.facts.some(f => f.type === "tool_settled")).toBe(false);
        await journal.compactRun("r");
        const next = await peer.resume("r", { tools, governance: { budgetLease } });
        expect((await journal.snapshot("r"))!.writerEpoch).toBeGreaterThan(cut!.writerEpoch);
        wait = next.waitForTerminal();
        publish.release();
      }
      if (boundary === "admission" || boundary === "append") release.release();
      if (boundary === "append") stream.release();
      const result = await wait;
      if (boundary === "append") {
        expect(execute).toHaveBeenCalledOnce();
        expect(result.settlements).toMatchObject([{ status: "ok", executionStarted: true }]);
        return;
      }
      // 286 tokens remain reserved for the interrupted attempt. The full
      // second request (including the authoritative refusal) needs 926.
      expect(execute).not.toHaveBeenCalled();
      expect(result.settlements).toMatchObject([{ status: "cancelled", notStartedReason: "steer_pending",
        content: [{ type: "text", text: "The request predates an accepted steer." }] }]);
      const claimed = boundary === "claim";
      expect(result.status).toBe(claimed ? "completed" : "limit_exceeded");
      expect(result.unconsumedInputs.map(input => input.commandId)).toEqual(claimed ? [] : ["X"]);
      expect(requests).toHaveLength(claimed ? 2 : 1);
      if (claimed) {
        expect(result.settlements[0]?.executionStarted).toBeNull();
        expect(requests[1]).toContain(":step-2:try-0");
      }
      expect(budgetLease.snapshot().reservedPendingTokens).toBe(286);
      await journal.compactRun("r");
      expect(await peer.submit("r", "X", command)).toMatchObject(claimed
        ? { status: "consumed", seenAtStep: 2 } : { status: "sealed_unconsumed" });
    } finally { publish.release(); stream.release(); release.release(); await finished.wait; }
  }, 20000);

it.each(["direct", "same", "peer", "compact"])("keeps append outside an interrupted attempt's retry (%s)", async mode => {
  const rootDir = mode === "compact" ? await createTempDir("retry-append") : undefined;
  const journal = rootDir ? new FileTransactionalJournal({ rootDir }) : new MemoryJournal();
  const start = gate(), allow = gate(), paying = gate(), paid = gate(), charges = new Set<string>();
  const inputs: [string, boolean][] = [];
  const account = new InMemoryBudgetLease();
  const budgetLease: BudgetLease = {
    authorityId: "payer", snapshot: () => account.snapshot(), releaseUndelivered() {},
    reserve: () => ({ granted: true, reservedTokens: 5 }),
    async settle({ attemptId }) {
      if (charges.has(attemptId)) return;
      charges.add(attemptId);
      if (charges.size === 1) { paying.release(); await paid.wait; }
    },
  };
  const governance = { budgetLease };
  const port: ModelPort = { ...done, countInputTokensUpperBound: () => 3, async *stream(req) {
    inputs.push([req.attemptId.split(":step-").at(-1)!, JSON.stringify(req.messages).includes("later-note")]);
    if (inputs.length === 1) {
      start.release();
      await allow.wait;
      yield { type: "stream_error", error: Error("limited"), retryable: true, status: 429,
        retryAfterMs: 15, usage: { ...usage, authoritative: false } };
    } else yield end;
  } };
  const owner = createAgentEngine({ journal, modelPort: port });
  let handle = await owner.open("r", { ...spec, governance, limits: { maxModelRetriesPerStep: 1 } }, "input");
  try {
    await start.wait;
    expect((await owner.submit("r", "X", append)).status).toBe("accepted_in_run");
    allow.release();
    await paying.wait;
    expect((await handle.getSnapshot())?.facts.find(f => f.type === "budget_updated" && f.retry)).toMatchObject({
      retry: { step: 1, used: 1 },
    });
    if (journal instanceof FileTransactionalJournal) await journal.compactRun("r");
    if (mode !== "direct") {
      const reader = mode === "same" ? owner : createAgentEngine({
        journal: rootDir ? new FileTransactionalJournal({ rootDir }) : journal, modelPort: port,
      });
      handle = await reader.resume("r", { governance });
    }
  } finally { allow.release(); paid.release(); }
  expect((await handle.waitForTerminal()).status).toBe("completed");
  expect(inputs).toEqual([["1:try-0", false], ["1:try-1", false], ["2:try-0", true]]);
  expect(charges.size).toBe(3);
  expect((await handle.getSnapshot())?.items.filter(i => i.kind === "user_input" && i.commandId === "X"))
    .toMatchObject([{ seenAtStep: 2 }]);
});

it.each(["tool_use", "content_filter", "incomplete", "max_tokens", "interrupted"] as const)(
  "admits the deferred call from the actual %s frame on both sides of a claim", async stopReason => {
    for (const replace of [false, true]) {
      const journal = new MemoryJournal(), atCut = gate(), proceed = gate(), calls: string[] = [];
      const execute = vi.fn(async () => "ok");
      const interrupted = stopReason === "interrupted", name = interrupted ? "write" : "read";
      const tools: EngineToolSpec[] = [{ ...base, name, effectClass: interrupted ? "external" : "pure_read", execute }];
      const write = journal.append.bind(journal);
      let reached = false;
      vi.spyOn(journal, "append").mockImplementation(async (...args) => {
        const receipt = await write(...args);
        if (replace && !reached && args[3].some(e => e.kind === "in_flight_turn" &&
            (interrupted ? e.state?.stopReason === "interrupted" : e.state?.budgetSettled))) {
          reached = true;
          atCut.release();
          await proceed.wait;
        }
        return receipt;
      });
      const port: ModelPort = { ...done, async *stream({ priorToolActivity }) {
        if (calls.push(priorToolActivity!) === 1) {
          yield* call(name, 0, true);
          if (stopReason === "interrupted") {
            yield { type: "stream_error", error: Error("lost stream"), status: 400, retryable: false,
              usage: { ...usage, authoritative: false } };
          } else yield { ...close, stopReason };
        } else yield end;
      } };
      const fresh = () => createAgentEngine({ journal, modelPort: port });
      let handle = await fresh().open("r", { ...spec, tools }, "i");
      if (replace) {
        try {
          await atCut.wait;
          expect((await journal.snapshot("r"))?.inFlightTurn).toMatchObject({ stopReason, assistantBlocks: [{ release: "after_turn" }] });
          handle = await fresh().resume("r", { tools });
        } finally { proceed.release(); }
      }
      const terminal = await handle.waitForTerminal();
      const normal = stopReason === "tool_use";
      expect(terminal.status).toBe(interrupted ? "failed" : "completed");
      if (interrupted) expect(terminal.error?.code).toBe("model_error");
      expect(terminal.settlements).toMatchObject([normal ? { status: "ok" } :
        { status: "cancelled", notStartedReason: "truncated_before_turn_end" }]);
      expect(execute).toHaveBeenCalledTimes(normal ? 1 : 0);
      expect(calls).toEqual(interrupted ? ["none"] : ["none", normal ? "started" : "none"]);
    }
  });

it.each([
  ["max_tokens", "offline"], ["content_filter", "offline"], ["incomplete", "offline"],
  ["tool_use", "offline"], ["tool_use", "transient"], ["tool_use", "moved"],
  ["max_tokens", "slow"], ["tool_use", "slow"], ["tool_use", "over limit"], ["tool_use", "overflow"],
] as const)("uses the admitted target after %s (preview=%s)", async (stopReason, mode) => {
  const deliveries: unknown[] = [];
  for (const takeover of [false, true]) {
    const journal = new MemoryJournal(), probed = gate(), atCut = gate(), proceed = gate(), late = gate();
    const requests: string[] = [], results: string[][] = [], started: number[] = [], targets: string[][] = [];
    let released = false, lookups = 0;
    const write = journal.append.bind(journal);
    vi.spyOn(journal, "append").mockImplementation(async (...args) => {
      const receipt = await write(...args);
      if (!released && args[3].some(e => e.kind === "in_flight_turn" && e.state?.budgetSettled)) {
        released = true;
        atCut.release();
        await proceed.wait;
      }
      return receipt;
    });
    const tools: EngineToolSpec[] = [{ ...base, name: "save", timeoutMs: mode === "slow" ? 20 : undefined,
      async resolveResources() {
        ++lookups;
        if (!released) {
          probed.release();
          if (mode === "slow") await late.wait;
          if (mode === "moved") return ["test:old"];
          throw Error("preview unavailable");
        }
        if (mode === "offline") throw Error("cannot locate target");
        return ["test:current"];
      },
      async execute(_, ctx) { started.push(ctx.writerEpoch); return "ok"; },
    }];
    const policyGate = new DefaultPolicyGate({
      allowedTools: ["save"], approvalRequiredTools: mode === "offline" ? ["save"] : [],
    });
    const authorize = policyGate.authorize.bind(policyGate);
    vi.spyOn(policyGate, "authorize").mockImplementation(input => {
      targets.push([...input.targetResources]);
      return authorize(input);
    });
    const governance = { policyGate };
    const modelPort: ModelPort = { ...done, async *stream(request) {
      requests.push(request.attemptId);
      results.push(request.messages.flatMap(m => m.blocks.flatMap(b => b.type === "tool_result" ? [b.toolName] : [])));
      if (requests.length === 1) {
        yield* call("save", 0, mode !== "moved" && mode !== "transient");
        await probed.wait;
        if (mode === "slow") await new Promise(resolve => setTimeout(resolve, 60));
        yield { ...close, stopReason };
      } else yield end;
    } };
    const fresh = () => createAgentEngine({ modelPort, journal });
    const limit = mode === "over limit" ? "budget_exceeded" : mode === "overflow" ? "context_overflow" : undefined;
    let run = await fresh().open("r", { ...spec, tools, governance,
      ...(limit && { limits: mode === "overflow" ? { softMaxInputTokensPerAttempt: 2 } : { softMaxTotalTokens: 4 } }) }, "input");
    try {
      await atCut.wait;
      const cut = (await journal.snapshot("r"))!;
      expect(cut.inFlightTurn).toMatchObject({ stopReason, attemptId: requests[0], budgetSettled: true });
      expect([lookups, started, targets, cut.facts.filter(f => f.type === "tool_settled")]).toEqual([1, [], [], []]);
      if (takeover) run = await fresh().resume("r", { tools, governance });
      proceed.release();
      const result = await run.waitForTerminal();
      const allowed = stopReason === "tool_use" && !limit, failed = allowed && mode === "offline";
      const executed = allowed && !failed;
      expect(result.status).toBe(limit ? "limit_exceeded" : failed ? "failed" : "completed");
      if (failed) expect(result.error?.message).toBe("cannot locate target");
      expect(started).toEqual(executed ? [takeover ? 2 : 1] : []);
      if (executed) {
        expect(targets.length).toBeGreaterThan(1);
        for (const bound of targets) expect(bound).toEqual(["test:current"]);
      } else expect(targets).toEqual(failed ? [["domain:test:*"]] : []);
      expect(result.settlements).toMatchObject([executed ? { status: "ok", executionStarted: true } :
        failed ? { status: "error", notStartedReason: "dispatch_failed" } :
        { status: "cancelled", notStartedReason: limit ?? "truncated_before_turn_end" }]);
      deliveries.push(result.settlements[0]!.content);
      const snapshot = (await journal.snapshot("r"))!;
      expect(snapshot.facts.filter(f => f.type === "approval_requested")).toHaveLength(0);
      expect(snapshot.facts.filter(f => f.type === "tool_dispatched")).toHaveLength(executed ? 1 : 0);
      expect(snapshot.facts.filter(f => f.type === "tool_settled")).toMatchObject([
        { settlement: { callKey: result.settlements[0]!.callKey, status: result.settlements[0]!.status } },
      ]);
      expect(results).toEqual(failed || limit ? [[]] : [[], ["save"]]);
      expect(requests.map(id => id.split(":step-").at(-1))).toEqual(failed || limit ? ["1:try-0"] : ["1:try-0", "2:try-0"]);
      expect(result.usage.totalInputTokens).toBe(failed || limit ? 3 : 6);
      expect(snapshot.items.flatMap(item => item.kind === "assistant_turn" ? [item.attemptId] : [])).toEqual(requests);
      expect(snapshot.facts.flatMap(f => f.type === "budget_updated" && f.usageDelta ? [f.attemptId] : [])).toEqual(requests);
      if (!allowed) expect(lookups).toBe(1);
    } finally { proceed.release(); late.release(); }
  }
  expect(deliveries[0]).toEqual(deliveries[1]);
});

it("preserves a failed admission across a claim at its first published settlement", async () => {
  const journal = new MemoryJournal(), receipt = gate(), release = gate();
  const execute = vi.fn(async () => "must not start");
  const tools: EngineToolSpec[] = [
    { ...base, name: "save", resolveResources() { throw Error("unavailable"); }, execute },
    { ...base, name: "later", resolveResources: () => ["test:b"], execute },
  ];
  let requests = 0;
  const modelPort: ModelPort = { ...done, async *stream() {
    if (!requests++) { yield* call("save"); yield* call("later", 1); yield close; } else yield end;
  } };
  const append = journal.append.bind(journal);
  vi.spyOn(journal, "append").mockImplementation(async (...args) => {
    const result = await append(...args);
    if (args[3].some(e => e.kind === "fact" && e.event.type === "tool_settled")) {
      receipt.release();
      await release.wait;
    }
    return result;
  });
  const fresh = () => createAgentEngine({ journal, modelPort });
  await fresh().open("r", { ...spec, tools }, "input");
  try {
    await receipt.wait;
    expect((await journal.snapshot("r"))!.facts.filter(f => f.type === "tool_settled")).toMatchObject([
      { settlement: { status: "error", notStartedReason: "dispatch_failed" } },
    ]);
    const next = await fresh().resume("r", { tools });
    release.release();
    expect(await next.waitForTerminal()).toMatchObject({
      status: "failed", error: { message: "unavailable" }, usage: { totalInputTokens: 3 },
      settlements: [{ status: "error", notStartedReason: "dispatch_failed" },
        { status: "cancelled", notStartedReason: "cancelled_before_dispatch" }],
    });
    expect(requests).toBe(1);
    expect(execute).not.toHaveBeenCalled();
  } finally { release.release(); }
});

it.each(["success", "failure"])("uses the preview only as a source barrier through approval and compaction (%s)", async mode => {
  const rootDir = await createTempDir("target-preview"), journal = new FileTransactionalJournal({ rootDir });
  const outside = gate(), scoped = gate(), tail = gate(), started: string[] = [];
  let closed = false, approved = false, requests = 0;
  const tools: EngineToolSpec[] = ["save", "same", "other", "outside", "later"].map(name => ({
    ...base, name, effectClass: name === "save" || name === "later" ? "stateful_local" : "pure_read",
    conflictDomain: name === "outside" ? "logs" : "test",
    resolveResources() {
      if (name === "save" && mode === "failure" && !closed) throw Error("preview unavailable");
      if (name === "later" && !approved) throw Error("unavailable before approval");
      return [name === "other" ? "test:b" : name === "outside" ? "logs:a" : "test:a"];
    },
    async execute() {
      started.push(name);
      if (name === "outside") outside.release();
      if (name === "other") scoped.release();
      return name;
    },
  }));
  const governance = { policyGate: new DefaultPolicyGate({
    allowedTools: tools.map(t => t.name), approvalRequiredTools: ["save"],
  }) };
  const modelPort: ModelPort = { ...done, async *stream() {
    if (requests++) { yield end; return; }
    for (const [i, tool] of tools.entries()) yield* call(tool.name, i);
    await tail.wait;
    closed = true;
    yield close;
  } };
  const owner = createAgentEngine({ journal, modelPort, autoResumeParked: false });
  const run = await owner.open("r", { ...spec, tools, governance }, "input");
  try {
    await outside.wait;
    if (mode === "success") await scoped.wait;
    expect([...started].sort()).toEqual(mode === "success" ? ["other", "outside"] : ["outside"]);
  } finally { tail.release(); }
  for await (const { event } of owner.observe(run)) {
    if (event.type === "run_parked" || event.type === "run_terminal") break;
  }
  const parked = (await journal.getParkedState("r"))!;
  expect(parked.pendingApprovals).toMatchObject([{ toolName: "save", targetResources: ["test:a"] }]);
  expect(parked.deferredCalls).toMatchObject([
    { toolName: "same", targetResources: ["test:a"] }, { toolName: "later", targetResources: [] },
  ]);
  expect([...started].sort()).toEqual(["other", "outside"]);
  await journal.compactRun("r");
  const peer = createAgentEngine({ journal: new FileTransactionalJournal({ rootDir }), modelPort, autoResumeParked: false });
  const requestId = parked.pendingApprovals[0]!.ticket.requestId;
  approved = true;
  await peer.submit("r", "ok", { type: "approval_decision", requestId, approved: true });
  const result = await (await peer.resume("r", { tools, governance })).waitForTerminal();
  expect(result.status).toBe("completed");
  expect(started.slice(2)).toEqual(["save", "same", "later"]);
  expect(result.settlements.map(s => [s.toolName, s.status])).toEqual(tools.map(t => [t.name, "ok"]));
  expect(requests).toBe(2);
}, 15000);

it.each(["direct", "turn", "park", "leaf", "wrapper", "edit", "edit claim"])(
  "pairs the failed nested start and cancels its suffix across %s", async route => {
    const edited = route.startsWith("edit"), approval = edited || route === "park";
    const rootDir = approval || route === "leaf" ? await createTempDir("nested-location") : undefined;
    const journal = rootDir ? new FileTransactionalJournal({ rootDir }) : new MemoryJournal();
    const reached = gate(), release = gate(), names = ["first", "missing", "suffix"], starts: string[] = [];
    const tools: EngineToolSpec[] = names.map(name => ({ ...base, name,
      resolveResources(args) {
        if (name === "missing" && (!edited || args.changed)) throw Error("location failed");
        return ["test:" + name];
      },
      async execute() { starts.push(name); return name; },
    }));
    let requests = 0, held = false;
    const append = journal.append.bind(journal);
    vi.spyOn(journal, "append").mockImplementation(async (...args) => {
      const receipt = await append(args[0], args[1], args[2], args[3]);
      if (!held && args[3].some(e => route === "turn" ? e.kind === "in_flight_turn" && e.state?.budgetSettled :
        e.kind === "fact" && e.event.type === "tool_settled" &&
        e.event.settlement.toolName === (route === "leaf" || route === "edit claim" ? "missing" : "run_tool_batch"))) {
        held = true;
        reached.release();
        await release.wait;
      }
      return receipt;
    });
    const modelPort: ModelPort = { ...done, async *stream() {
      if (requests++) return yield end;
      const key = { sourceIndex: 0, providerCallId: "batch" };
      yield { type: "tool_call_start", name: "run_tool_batch", ...key };
      yield { type: "tool_call_delta", ...key, argsFragment: JSON.stringify({ calls: names.map(name => ({ name, args: {} })) }) };
      yield { type: "tool_call_end", ...key };
      yield close;
    } };
    const policyGate = new DefaultPolicyGate({
      allowedTools: [...names, "run_tool_batch"], approvalRequiredTools: approval ? [edited ? "missing" : "first"] : [],
    });
    const bindings = () => ({ tools, governance: { policyGate }, toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate }) });
    const fresh = () => createAgentEngine({ modelPort, journal: rootDir ? new FileTransactionalJournal({ rootDir }) : journal,
      autoResumeParked: false });
    const owner = createAgentEngine({ modelPort, journal, autoResumeParked: false });
    let handle = await owner.open("r", { ...spec, ...bindings() }, "i");
    try {
      if (approval && journal instanceof FileTransactionalJournal) {
        for await (const { event } of owner.observe(handle)) {
          if (event.type === "run_parked" || event.type === "run_terminal") break;
        }
        const requestId = (await journal.getParkedState("r"))!.pendingApprovals[0]!.ticket.requestId;
        await journal.compactRun("r");
        const peer = route === "edit claim" ? owner : fresh();
        await peer.submit("r", "vote", { type: "approval_decision", requestId, approved: true,
          ...(edited && { editedArgs: { changed: true } }) });
        handle = await peer.resume("r", bindings());
      }
      if (route !== "direct" && (!approval || route === "edit claim")) {
        await Promise.race([reached.wait, handle.waitForTerminal().then(() => { throw Error("missing cut"); })]);
        if (journal instanceof FileTransactionalJournal) await journal.compactRun("r");
        handle = await fresh().resume("r", bindings());
      }
    } finally { release.release(); }
    const result = await handle.waitForTerminal();
    expect(starts).toEqual(["first"]);
    expect(requests).toBe(1);
    expect(result).toMatchObject({ status: "failed", error: { message: "location failed" }, usage: { totalInputTokens: 3 },
      settlements: [{ toolName: "run_tool_batch", status: "error", executionStarted: true }] });
    const fact = (await journal.snapshot("r"))!.facts.flatMap(f => f.type === "tool_settled" ? [f.settlement] : []);
    expect(fact.map(s => [s.toolName, s.status])).toEqual([
      ["first", "ok"], ["missing", "error"], ["suffix", "cancelled"], ["run_tool_batch", "error"],
    ]);
    const block = result.settlements[0]!.content[0]!;
    expect(JSON.parse(block.type === "text" ? block.text : "")).toMatchObject({ results: [
      { name: "first", status: "ok", output: "first" },
      { name: "missing", status: "error", notStartedReason: "dispatch_failed", output: "location failed" },
      { name: "suffix", status: "cancelled", notStartedReason: "cancelled_before_dispatch" },
    ] });
  }, 15000);

it.each(["memory", "file"] as const)("keeps progress at its committed cursor for a lagging %s reader", async backing => {
  const journal = backing === "file" ? new FileTransactionalJournal({ rootDir: await createTempDir("slow-events") }) : undefined;
  const start = gate();
  const requests: string[] = [];
  let late!: () => void;
  const engine = createAgentEngine({ journal, modelPort: { ...done, async *stream({ attemptId }) {
    await start.wait;
    requests.push(attemptId);
    if (requests.length === 1) {
      yield* call("read");
      yield { type: "reasoning_delta", text: "first" };
      yield { type: "reasoning_end", block: { type: "reasoning", origin: target } };
      yield close;
    } else {
      late();
      yield { type: "reasoning_delta", text: "next" };
      yield { type: "reasoning_end", block: { type: "reasoning", origin: target } };
      yield { type: "text_delta", text: "a" };
      yield { type: "text_delta", text: "a" };
      yield end;
    }
  } } });
  const handle = await engine.open("r", { ...spec, exposeRawReasoningProgress: true, tools: [{
    ...base, name: "read", effectClass: "pure_read", async execute(_, ctx) {
      ctx.emitProgress!("inside");
      late = () => ctx.emitProgress!("after");
      return "ok";
    },
  }] }, "i");
  const iterator = engine.observe(handle)[Symbol.asyncIterator]();
  const opening = await iterator.next();
  expect(opening.value).toMatchObject({ cursor: 1, event: { type: "run_opened" } });
  start.release();
  expect((await handle.waitForTerminal()).status).toBe("completed");
  const frames: string[] = [], tools: string[] = [], facts = [opening.value.event];
  for await (const { event, cursor } of { [Symbol.asyncIterator]: () => iterator }) {
    if (event.channel === "fact") {
      facts.push(event);
      if (event.type === "turn_committed") frames.push(event.attemptId);
      else if (event.type === "tool_dispatched" || event.type === "tool_settled") tools.push(event.type);
      else if (event.type === "run_terminal") frames.push(event.type);
    } else {
      expect(event.progressGap).toBeFalsy();
      if (event.type === "tool_progress") tools.push(event.delta);
      else if (event.type !== "model_idle_warning") frames.push(event.text);
    }
    expect(cursor).toBe(facts.length);
  }
  expect(requests).toHaveLength(2);
  expect(frames.join("")).toBe("first" + requests[0] + "nextaa" + requests[1] + "run_terminal");
  expect(tools).toEqual(["tool_dispatched", "inside", "tool_settled"]);
  expect(facts).toEqual((await handle.getSnapshot())!.facts);
  const replay = [];
  for await (const entry of engine.observe(handle, 1)) replay.push(entry);
  expect(replay).toEqual(facts.slice(1).map((event, i) => ({ cursor: i + 2, event })));
});

it.each(["a", "b"])("publishes a ready result while %s is blocked and pairs in source order", async slow => {
  const held = gate(), journal = new MemoryJournal(), quick = slow === "a" ? "b" : "a";
  const tools = ["a", "b"].map(name => ({
    ...base, name, effectClass: "pure_read" as const, resolveResources: () => ["test:" + name],
    async execute() { if (name === slow) await held.wait; return name; },
  }));
  const model: string[][] = [];
  const engine = createAgentEngine({ journal, modelPort: { ...done, async *stream({ messages }) {
    model.push(messages.flatMap(m => m.blocks.flatMap(b => b.type === "tool_result" ? [b.toolName] : [])));
    if (model.length === 1) { yield* call("a"); yield* call("b", 1); yield close; } else yield end;
  } } });
  const handle = await engine.open("r", { ...spec, tools }, "i");
  try {
    await vi.waitFor(async () => {
      const facts = (await journal.snapshot("r"))!.facts;
      expect(facts.filter(f => f.type === "tool_settled")).toMatchObject([{ settlement: { toolName: quick }, atMs: expect.any(Number) }]);
      expect(facts.some(f => f.type === "turn_committed")).toBe(false);
    });
  } finally { held.release(); }
  const terminal = await handle.waitForTerminal();
  expect(model).toEqual([[], ["a", "b"]]);
  expect(terminal.settlements.map(r => r.toolName)).toEqual(["a", "b"]);
  const seen: string[] = [];
  for await (const { event } of engine.observe(handle, 0)) {
    if (event.type === "tool_dispatched") expect(event).toMatchObject({ args: {}, atMs: expect.any(Number),
      providerCallId: "id-" + (event.toolName === "a" ? 0 : 1) });
    if (event.type === "tool_settled") seen.push(event.settlement.toolName);
    if (event.type === "turn_committed") seen.push("paired-" + event.step);
  }
  expect(seen).toEqual([quick, slow, "paired-1", "paired-2"]);
});

it.each(["normal", "absent", "lost", "query", "unknown", "cancel"])(
  "settles the accepted job from the original evidence when publishing its wait (%s)", async mode => {
    const rootDir = await createTempDir("wait-commit"), journal = new FileTransactionalJournal({ rootDir });
    const write = journal.append.bind(journal);
    let failed = false, requests = 0, reached = false;
    vi.spyOn(journal, "append").mockImplementation(async (...args) => {
      if (!reached && args[3].some(e => e.kind === "parked_state" && e.state)) {
        reached = true;
        if (mode !== "normal") {
          failed = true;
          if (mode === "lost") await write(...args);
          throw Object.assign(Error("wait unavailable"), { code: "EIO" });
        }
      }
      return write(...args);
    });
    const engine = createAgentEngine({ journal, autoResumeParked: false, modelPort: { ...done,
      async *stream() {
        if (requests++ === 0) { yield* call("job"); yield close; }
        else yield end;
      },
    } });
    const stop = vi.fn(async () => ({ writerStopped: true }));
    const reconcile = vi.fn(async (_key: string) => mode === "query" ? {
      state: "committed" as const, writerStopped: true, outcome: { kind: "completed" as const, content: "confirmed" },
    } : { state: "unknown" as const });
    const starts: string[] = [];
    const tools: EngineToolSpec[] = [{
      ...base, name: "job", executionMode: "background_job", resolveResources: () => ["test:a"], reconcile,
      async execute(_, ctx) {
        starts.push(ctx.callKey);
        if (!["unknown", "query"].includes(mode)) {
          await engine.submit("r", "done", { type: "external_job_result", callKey: ctx.callKey, jobId: "j",
            outcome: { kind: "completed", content: "confirmed" }, writerStopped: true });
        }
        if (mode === "cancel") await engine.submit("r", "stop", { type: "cancel" });
        return { kind: "accepted", jobId: "j", ownerEpoch: ctx.writerEpoch, targetResources: ["test:a"],
          deadlineMs: Date.now() + 30000, ...(mode !== "unknown" && { controlHandle: { cancel: stop } }) };
      },
    }];
    let handle = await engine.open("r", { ...spec, tools }, "i");
    for await (const { event } of engine.observe(handle)) {
      if (event.type === "run_terminal") break;
      if (event.type === "run_parked" && (await handle.getSnapshot())?.parked) {
        handle = await engine.resume("r", { tools });
        break;
      }
    }
    const result = await handle.waitForTerminal();
    expect(reached).toBe(mode !== "cancel");
    expect(failed).toBe(!["normal", "cancel"].includes(mode));
    expect(starts).toHaveLength(1);
    expect(result.status).toBe(mode === "unknown" ? "uncertain" : mode === "cancel" ? "cancelled" : "completed");
    expect(requests).toBe(mode === "unknown" || mode === "cancel" ? 1 : 2);
    expect(stop).not.toHaveBeenCalled();
    expect(result.settlements).toMatchObject([{ callKey: starts[0], ...(mode === "unknown"
      ? { status: "uncertain" } : { status: "ok", content: [{ text: "confirmed" }] }) }]);
    expect(result.unconfirmedEffects).toHaveLength(mode === "unknown" ? 1 : 0);
    const rows = (await journal.read("r")).map(r => r.entry);
    expect(rows.filter(e => e.kind === "notification_consumed")).toHaveLength(["query", "unknown"].includes(mode) ? 0 : 1);
    expect(rows.filter(e => e.kind === "fact" && e.event.type === "tool_settled")).toHaveLength(1);
    if (mode === "query") expect(reconcile.mock.calls).toEqual([["j"]]);
    expect(await journal.listUnverifiedWritersInDomain("test")).toHaveLength(mode === "unknown" ? 1 : 0);
  }, 15000);

it.each([false, true])("reconnects only the verified parent and its original foreground child (cancel=%s)", async cancel => {
  const rootDir = await createTempDir("reconnect"), journal = new FileTransactionalJournal({ rootDir });
  const calls = new Map<string, number>();
  const modelPort: ModelPort = { ...done, async *stream({ runId }) {
    const step = (calls.get(runId) ?? 0) + 1;
    calls.set(runId, step);
    if (step === 1) { yield* call(runId === "p" ? "delegate" : "write"); yield close; }
    else { yield { type: "text_delta", text: "ok" }; yield end; }
  } };
  const delegate = vi.fn(async () => ({ kind: "delegate" as const, allowedTools: ["write"], input: "edit" }));
  const write = vi.fn(async () => "done");
  const tools: EngineToolSpec[] = [
    { ...base, name: "delegate", executionMode: "foreground", execute: delegate },
    { ...base, name: "write", execute: write },
  ];
  const governance = { policyGate: new DefaultPolicyGate({
    allowedTools: ["write", "delegate"], approvalRequiredTools: ["write"],
  }) };
  const fresh = () => createAgentEngine({ modelPort, journal: new FileTransactionalJournal({ rootDir }), autoResumeParked: false });
  const first = fresh();
  await first.open("p", { ...spec, tools, governance, limits: { deadlineMs: 25000 } }, "origin");
  await vi.waitFor(async () => expect((await journal.snapshot("p"))?.parked).toBe(true), { timeout: 10000 });
  const parent = (await journal.snapshot("p"))!, childId = parent.facts.find(f => f.type === "subrun_spawned")!.childRunId;
  const child = (await journal.snapshot(childId))!;
  expect(child.parked).toBe(true);
  const owner = fresh();
  await expect(owner.resume("p", { reconnect: { inputId: "wrong" } })).rejects.toThrow();
  await expect(owner.resume("p", { reconnect: { inputId: "origin", cancelOnly: true } })).rejects.toThrow();
  expect((await journal.snapshot("p"))?.writerEpoch).toBe(parent.writerEpoch);
  if (cancel) await owner.submit("p", "stop", { type: "cancel" });
  else await owner.submit(childId, "approve", { type: "approval_decision",
    requestId: child.pendingApprovals![0]!.ticket.requestId, approved: true });
  const handle = await owner.resume("p", { ...(!cancel && { tools, governance }), reconnect: { inputId: "origin", cancelOnly: cancel } });
  const result = await handle.waitForTerminal();
  expect(result.status).toBe(cancel ? "cancelled" : "completed");
  expect((await journal.snapshot(childId))?.terminal?.status).toBe(result.status);
  expect(result.unconfirmedEffects).toEqual([]);
  expect(delegate).toHaveBeenCalledOnce();
  expect(write).toHaveBeenCalledTimes(cancel ? 0 : 1);
  expect([...calls.entries()]).toEqual([["p", cancel ? 1 : 2], [childId, cancel ? 1 : 2]]);
}, 30000);

it.each(["private", "memory", "file"])("delegates three scopes concurrently while the same real target stays exclusive (%s)", async mode => {
  const journal = mode === "file" ? new FileTransactionalJournal({ rootDir: await createTempDir("children") })
    : mode === "memory" ? new MemoryJournal() : undefined;
  const children = new Set<string>(), release = gate(), entered = gate(), holdWrite = gate();
  const modelPort: ModelPort = { ...done, async *stream({ runId, messages }) {
    if (messages.some(m => m.blocks.some(b => b.type === "tool_result"))) { yield end; return; }
    if (runId === "p") for (let n = 0; n < 3; n++) yield* call("delegate", n);
    else {
      children.add(runId);
      await release.wait;
      yield* call("write");
    }
    yield close;
  } };
  let active = 0, max = 0;
  const writes = vi.fn(async () => {
    max = Math.max(max, ++active);
    entered.release();
    await holdWrite.wait;
    active--;
    return "ok";
  });
  const tools: EngineToolSpec[] = [
    { ...base, name: "delegate", executionMode: "foreground",
      execute: async () => ({ kind: "delegate", input: "work", allowedTools: ["write"] }) },
    { ...base, name: "write", resolveResources: () => ["test:a"], execute: writes },
  ];
  const owner = createAgentEngine({ modelPort, journal });
  const handle = await owner.open("p", { ...spec, tools, limits: { maxConcurrentTools: 4, maxActiveSubRuns: 4 } }, "input");
  try {
    await vi.waitFor(() => expect(children.size).toBe(3), { timeout: 6000 });
    release.release();
    await entered.wait;
  } finally { holdWrite.release(); release.release(); }
  expect((await handle.waitForTerminal()).status).toBe("completed");
  expect(writes).toHaveBeenCalledTimes(3);
  expect(max).toBe(1);
}, 20000);

it.each(["memory", "file"])("makes the first shared charge recoverable on both wide and narrow journal ports (%s)", async mode => {
  for (const joint of [true, false]) {
    const store = mode === "memory" ? new MemoryJournal() :
      new FileTransactionalJournal({ rootDir: await createTempDir("charge-order") });
    const coord = { coordinationId: rootBudgetCoordStreamId("pool") };
    const order: unknown[] = [];
    const observe = async (method: string) => {
      if (order.length) return;
      const snapshot = await store.snapshot(coord);
      const current = Object.values(snapshot?.coordinationState?.attempts ?? {})[0];
      if (current?.status === "settled") {
        const run = await store.snapshot("r");
        order.push({ method, amount: current.actualTokens, turn: run?.inFlightTurn });
      }
    };
    const journal = new Proxy(store, { get(object, key) {
      const value = Reflect.get(object, key);
      if (!joint && key === "commitMultiRun") return undefined;
      if (key === "append" || key === "commitMultiRun") return async (...args: unknown[]) => {
        const result = await value.apply(object, args);
        if (key === "commitMultiRun" || typeof args[0] !== "string") await observe(key);
        return result;
      };
      return typeof value === "function" ? value.bind(object) : value;
    } });
    const sent: string[] = [];
    const owner = createAgentEngine({ journal, modelPort: { ...done, countInputTokensUpperBound: () => 3,
      async *stream({ attemptId }) { sent.push(attemptId); yield { ...end, usage: { ...usage, outputTokens: 0 } }; },
    } });
    const budgetLease = new InMemoryBudgetLease({ leaseId: "pool", maxTotalTokens: 10 });
    const result = await (await owner.open("r", { ...spec, governance: { budgetLease } }, "i")).waitForTerminal();
    expect(sent).toHaveLength(1);
    expect(result.status).toBe("completed");
    expect(order).toMatchObject([{ method: joint ? "commitMultiRun" : "append", amount: 3,
      turn: { attemptId: sent[0], stopReason: "end_turn", step: 1, usage: { totalInputTokens: 3 } } }]);
  }
});

it.each(["settled", "in-flight", "closed"])("preserves prior read activity across a claim (%s)", async mode => {
  const journal = new MemoryJournal(), entered = gate(), release = gate(), tail = gate(), activity: string[] = [];
  const execute = vi.fn(async () => { entered.release(); if (mode !== "settled") await release.wait; return "read"; });
  const tools: EngineToolSpec[] = [{ ...base, effectClass: "pure_read", name: "read", execute }];
  const modelPort: ModelPort = { ...done, async *stream({ priorToolActivity }) {
    if (activity.push(priorToolActivity!) === 1) {
      yield* call("read");
      await tail.wait;
      yield close;
    } else yield end;
  } };
  const original = createAgentEngine({ journal, modelPort });
  const handle = await original.open("r", { ...spec, tools }, "i");
  try {
    await entered.wait;
    if (mode === "settled") await vi.waitFor(async () =>
      expect((await handle.getSnapshot())?.facts.some(f => f.type === "tool_settled")).toBe(true));
    if (mode === "closed") {
      tail.release();
      await vi.waitFor(async () => expect((await handle.getSnapshot())?.inFlightTurn?.stopReason).toBe("tool_use"));
      await original.submit(handle, "stop-read", { type: "revoke_permission", toolName: "read" });
    } else expect((await handle.getSnapshot())?.inFlightTurn).toBeUndefined();
    const claimed = await createAgentEngine({ journal, modelPort }).resume("r", { tools });
    const terminal = await claimed.waitForTerminal();
    expect(terminal.status).toBe("completed");
    expect(terminal.settlements).toHaveLength(1);
    expect(activity).toEqual(["none", mode === "settled" ? "started" : "unknown"]);
    expect(execute).toHaveBeenCalledTimes(1);
  } finally { release.release(); tail.release(); }
});

it("adopts a job receipt submitted during cold reconciliation before stopping the writer", async () => {
  const rootDir = await createTempDir("job-late-proof"), journal = new FileTransactionalJournal({ rootDir });
  const inspect = gate(), finish = gate();
  let calls = 0, key = "";
  const modelPort: ModelPort = { ...done, async *stream() {
    if (!calls++) { yield* call("job"); yield close; } else yield end;
  } };
  const stop = vi.fn(async () => ({ writerStopped: true }));
  const tools: EngineToolSpec[] = [{
    ...base, executionMode: "background_job", name: "job", resolveResources: () => ["test:a"],
    async execute(_, ctx) {
      key = ctx.callKey;
      return { kind: "accepted", ownerEpoch: ctx.writerEpoch, jobId: "j", targetResources: ["test:a"],
        deadlineMs: Date.now() + 30000, controlHandle: { cancel: stop } };
    },
    async reconcile(id) {
      expect(id).toBe("j");
      inspect.release();
      await finish.wait;
      return { state: "running", jobId: "j", controlHandle: { cancel: stop } };
    },
  }];
  const owner = createAgentEngine({ modelPort, journal, autoResumeParked: false });
  await owner.open("r", { ...spec, tools }, "i");
  await vi.waitFor(async () => expect((await journal.snapshot("r"))?.parked).toBe(true), { timeout: 5000 });
  const peer = createAgentEngine({ modelPort, journal: new FileTransactionalJournal({ rootDir }), autoResumeParked: false });
  const handle = await peer.resume("r", { tools });
  try {
    await inspect.wait;
    await owner.submit("r", "done", { type: "external_job_result", callKey: key, jobId: "j",
      outcome: { kind: "completed", content: "done" }, writerStopped: true });
    await owner.submit("r", "cancel", { type: "cancel" });
  } finally { finish.release(); }
  const result = await handle.waitForTerminal();
  expect(result.status).toBe("cancelled");
  expect(result.settlements).toMatchObject([{ status: "ok", callKey: key }]);
  expect(stop).not.toHaveBeenCalled();
  expect(calls).toBe(1);
  const log = await journal.read("r");
  expect(log.filter(row => row.entry.kind === "notification_consumed")).toHaveLength(1);
}, 20000);

it.each([5, 8])("meters %i before a blocked payer and slow read can let another 5 through", async amount => {
  const journal = new MemoryJournal(), reading = gate(), contacted = gate(), release = gate();
  const charges: string[] = [], requests: string[] = [];
  const budgetLease: BudgetLease = {
    authorityId: crypto.randomUUID(),
    snapshot: () => ({ maxTotalTokens: 10, hardBudget: true, consumedTokens: 0, consumedCostMicros: 0,
      reservedPendingTokens: 0, reservedPendingCostMicros: 0 }),
    reserve: () => ({ granted: true, reservedTokens: 5 }),
    async settle(request) {
      charges.push(request.attemptId);
      if (request.runId === "first") { contacted.release(); await release.wait; }
    },
    releaseUndelivered() {},
  };
  const engine = createAgentEngine({ journal, modelPort: { ...done, countInputTokensUpperBound: () => 3,
    async *stream({ runId }) {
      requests.push(runId);
      if (runId === "first" && requests.length === 1) {
        yield* call("read");
        await reading.wait;
        yield { ...close, usage: { ...usage, totalInputTokens: amount - 2, uncachedInputTokens: amount - 2 } };
      } else yield end;
    },
  } });
  const tools: EngineToolSpec[] = [{ ...base, name: "read", effectClass: "pure_read",
    async execute() { reading.release(); await release.wait; return "done"; },
  }];
  const open = (id: string) => engine.open(id, { ...spec, tools, governance: { budgetLease } }, "i");
  const first = await open("first");
  try {
    await contacted.wait;
    const cut = await first.getSnapshot();
    expect(cut?.inFlightTurn).toMatchObject({ step: 1, stopReason: "tool_use" });
    expect(cut!.facts.some(f => f.type === "tool_settled")).toBe(false);
    const second = await (await open("second")).waitForTerminal();
    expect(requests).toEqual(amount === 8 ? ["first"] : ["first", "second"]);
    expect(second.status).toBe(amount === 8 ? "limit_exceeded" : "completed");
  } finally {
    await engine.submit("first", "stop", { type: "cancel" });
    release.release();
    await first.waitForTerminal();
  }
  expect(charges).toHaveLength(amount === 8 ? 1 : 2);
});

it.each(["confirmed", "prefix", "refused", "closed", "trailer", "expired", "cancel"])(
  "orders native delivery, replay and receipts within one attempt (%s)", async cut => {
    const journal = new MemoryJournal(), ready = gate(), frame = gate(), finish = gate(), ack = gate();
    const offered: string[] = [], attempts: string[] = [], seen: string[][] = [];
    const command = (id: string) => ({ type: "steer", parts: [{ type: "text", text: "direction-" + id }] } as const);
    const labels = (value: unknown) => JSON.stringify(value).match(/direction-[PAB]/g)?.map(s => s.slice(-1)) ?? [];
    const prefix = cut === "prefix", trailer = gate();
    const modelPort: ModelPort = { ...done,
      async steerInFlight(id, parts) {
        attempts.push(id);
        if (offered.push(...labels(parts)) === 1) await ack.wait;
        return cut !== "refused";
      },
      async *stream(req) {
        if (seen.push(labels(req.messages)) > 1) { yield end; return; }
        if (prefix) { ready.release(); await frame.wait; }
        yield { type: "turn_start", responseId: "first" };
        ready.release();
        await finish.wait;
        yield* call("observe", 0, true);
        yield close;
        if (cut === "trailer") { trailer.release(); await ack.wait; }
      },
    };
    const owner = createAgentEngine({ journal, modelPort }), peer = createAgentEngine({ journal, modelPort });
    const execute = vi.fn(async () => "ok");
    const handle = await owner.open("r", {
      ...spec, tools: [{ ...base, name: "observe", effectClass: "pure_read", execute }],
      limits: { steerHandoffGraceMs: cut === "expired" ? 20 : 1500 },
      contextTransform: { id: "ordered-input", async beforeModelStep({ step }) {
        if (prefix && step === 1) await owner.submit("r", "P", command("P"));
      } },
    }, "i");
    const terminal = handle.waitForTerminal();
    try {
      await ready.wait;
      const a = await peer.submit("r", "A", command("A"));
      if (cut === "trailer") { finish.release(); await trailer.wait; }
      const b = await peer.submit("r", "B", command("B"));
      expect(a.acceptedSeq).toBeLessThan(b.acceptedSeq!);
      expect(offered).toEqual(prefix ? [] : ["A"]);
      expect((await owner.submit("r", "B", command("B"))).status).toBe("accepted_in_run");
      frame.release();
      if (cut === "cancel") await peer.submit("r", "stop", { type: "cancel" });
      const closed = cut === "closed" || cut === "trailer";
      if (closed || cut === "expired") {
        finish.release();
        if (closed) await vi.waitFor(async () =>
          expect((await journal.snapshot("r"))?.inFlightTurn?.budgetSettled).toBe(true));
      }
      if (cut !== "expired" && cut !== "cancel") ack.release();
      const both = cut === "confirmed" || prefix;
      if (both) await vi.waitFor(async () =>
        expect((await journal.snapshot("r"))?.facts.some(f => f.type === "steer_absorbed" && f.commandId === "B")).toBe(true));
      if (cut !== "refused") finish.release();
      const result = await terminal;
      ack.release();
      expect(offered).toEqual(both ? ["A", "B"] : ["A"]);
      expect(new Set(attempts).size).toBe(1);
      expect(execute).toHaveBeenCalledTimes(both ? 1 : 0);
      if (cut === "cancel") {
        expect(result.unconsumedInputs.map(i => i.commandId)).toEqual(["A", "B"]);
        return;
      }
      const order = prefix ? ["P", "A", "B"] : ["A", "B"];
      expect(result.status).toBe("completed");
      expect(seen).toEqual([prefix ? ["P"] : [], order]);
      const snap = (await journal.snapshot("r"))!;
      expect(snap.facts.flatMap(f => f.type === "steer_absorbed" ? [f.commandId] : [])).toEqual(order);
      for (const id of ["A", "B"]) {
        const native = both || (closed && id === "A");
        expect(await peer.submit("r", id, command(id))).toMatchObject({
          status: "consumed", deliveryMode: native ? "native_in_flight" : "step_replay", seenAtStep: native ? 1 : 2,
        });
      }
    } finally { ack.release(); frame.release(); finish.release(); await terminal; }
  },
);

it.each(["writing", "stored", "cancel pending", "lost reply"] as const)(
  "keeps a confirmed steer while a different admission holds the control lock (%s)", async cut => {
    const rootDir = cut === "lost reply" ? await createTempDir("steer-receipt") : undefined;
    const journal = rootDir ? new FileTransactionalJournal({ rootDir }) : new MemoryJournal();
    const ready = gate(), offered = gate(), reply = gate(), held = gate(), release = gate(), finish = gate();
    const offers: string[] = [], attempts: string[] = [];
    const steer = (text: string) => ({ type: "steer", parts: [{ type: "text", text }] } as const);
    const write = journal.append.bind(journal);
    let deliveryWrites = 0;
    vi.spyOn(journal, "append").mockImplementation(async (...args) => {
      const b = args[3].some(e => e.kind === "fact" && e.event.type === "input_accepted" && e.event.commandId === "B");
      if (b && cut === "writing") { held.release(); await release.wait; }
      const result = await write(args[0], args[1], args[2], args[3]);
      if (b && cut !== "writing") { held.release(); await release.wait; }
      if (args[3].some(e => e.kind === "fact" && e.event.type === "steer_absorbed")) {
        deliveryWrites++;
        if (journal instanceof FileTransactionalJournal) {
          await journal.compactRun("r");
          throw Error("delivery committed, reply lost");
        }
      }
      return result;
    });
    const owner = createAgentEngine({ journal, modelPort: { ...done,
      async *stream(req) {
        attempts.push(req.attemptId);
        yield { type: "turn_start", responseId: "open" };
        ready.release(); await finish.wait; yield end;
      },
      async steerInFlight(id, parts) {
        offers.push(id + ":" + (parts[0]?.type === "text" ? parts[0].text : "?"));
        offered.release(); await reply.wait;
        return true;
      },
    } });
    const handle = await owner.open("r", spec, "i");
    const terminal = handle.waitForTerminal();
    try {
      await ready.wait;
      const a = await owner.submit("r", "A", steer("A"));
      await offered.wait;
      const suffix = await owner.submit("r", "S", steer("S"));
      const extra = owner.submit("r", "B", append);
      await held.wait;
      expect((await journal.snapshot("r"))!.facts.some(f => f.type === "input_accepted" && f.commandId === "B"))
        .toBe(cut !== "writing");
      const cancel = () => owner.submit("r", "stop", { type: "cancel" });
      const pending = cut === "cancel pending" ? cancel() : undefined;
      reply.release();
      await new Promise<void>(resolve => setImmediate(resolve));
      const stop = pending ?? cancel();
      release.release();
      const [b, cancelled, result] = await Promise.all([extra, stop, terminal]);
      expect(cancelled.status).toBe("consumed");
      expect(result.status).toBe("cancelled");
      expect(result.unconsumedInputs.map(i => [i.commandId, i.seq])).toEqual([["S", suffix.acceptedSeq], ["B", b.acceptedSeq]]);
      expect(attempts).toHaveLength(1);
      expect(offers).toEqual([attempts[0] + ":A"]);
      expect(deliveryWrites).toBe(1);
      if (journal instanceof FileTransactionalJournal) await journal.compactRun("r");
      const reader = rootDir ? new FileTransactionalJournal({ rootDir }) : journal;
      const snap = (await reader.snapshot("r"))!;
      expect(snap.items.filter(i => i.kind === "user_input" && i.commandId !== "i")).toMatchObject([
        { commandId: "A", acceptedSeq: a.acceptedSeq, absorbedInAttemptId: attempts[0] },
      ]);
      expect(snap.facts.flatMap(f => f.type === "steer_absorbed" ? [f.commandId] : [])).toEqual(["A"]);
      const peer = createAgentEngine({ journal: reader, modelPort: done });
      expect(await peer.submit("r", "A", steer("A"))).toMatchObject({
        status: "consumed", deliveryMode: "native_in_flight", seenAtStep: 1, acceptedSeq: a.acceptedSeq,
      });
      expect(await peer.submit("r", "S", steer("S"))).toMatchObject({
        status: "sealed_unconsumed", acceptedSeq: suffix.acceptedSeq, terminalSeq: result.terminalSeq,
      });
    } finally { reply.release(); release.release(); finish.release(); await terminal; }
  },
);

it.each(["first", "next", "held", "text", "open", "blank", "late", "tail"] as const)(
  "accounts for the original model reply before closing dispatch (%s)", async cut => {
    const journal = new MemoryJournal(), entered = gate(), release = gate(), late = gate();
    const command = { ...append, type: "steer" } as const;
    const start = journal.admitStart.bind(journal), attempts: string[] = [];
    const complete = cut === "text" || cut === "held";
    journal.admitStart = async (request, begin) => {
      start(request, begin);
      entered.release();
      if (complete || cut === "open" || cut === "blank" || cut === "tail") await release.wait;
    };
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    try {
      const owner = createAgentEngine({ journal, modelPort: { ...done,
        stream(req) {
          attempts.push(req.attemptId);
          expect(JSON.stringify(req.messages)).toContain("later-note");
          let pulls = 0;
          return { [Symbol.asyncIterator]: () => ({
            async next(): Promise<IteratorResult<ModelStreamFrame>> {
              if (++pulls === 1 && cut === "next") return { done: false, value: { type: "turn_start" } };
              if (pulls === 1 && cut === "text") return { done: false, value: { type: "text_delta", text: "answer" } };
              if (pulls > (cut === "next" || cut === "text" ? 2 : 1)) {
                if (!complete) await late.wait;
                return { done: true, value: undefined };
              }
              if (cut === "late") await late.wait;
              if (cut === "open" || cut === "blank") return { done: false, value: {
                type: "turn_start", ...(cut === "open" && { responseId: "proven" }),
              } };
              if (cut === "first" || cut === "next") queueMicrotask(() => vi.advanceTimersByTime(100));
              return { done: false, value: end };
            },
            async return() { late.release(); return { done: true, value: undefined }; },
          }) };
        },
      } });
      const handle = await owner.open("r", { ...spec, limits: { modelIdleTimeoutMs: 80, maxModelRetriesPerStep: 0 },
        contextTransform: { id: "stage", async beforeModelStep() { await owner.submit("r", "A", command); } },
      }, "i");
      const terminal = handle.waitForTerminal();
      await entered.wait;
      await vi.advanceTimersByTimeAsync(250);
      const snap = (await journal.snapshot("r"))!;
      expect(snap.modelAdmission?.attemptId).toBe(attempts[0]);
      expect(attempts).toHaveLength(1);
      expect(snap.terminal?.status).toBe(complete ? "completed" : "limit_exceeded");
      const result = await terminal;
      if (complete) {
        expect(result.finalOutputText).toBe(cut === "text" ? "answer" : "");
        expect(snap.items.filter(i => i.kind === "assistant_turn")).toMatchObject([{ attemptId: attempts[0], usage }]);
      }
      const seen = cut !== "blank" && cut !== "late";
      expect(result.unconsumedInputs.map(i => i.commandId)).toEqual(seen ? [] : ["A"]);
      expect(snap.items.flatMap(i => i.kind === "user_input" && i.commandId === "A" ? [i.seenAtStep] : []))
        .toEqual(seen ? [1] : []);
      expect(snap.facts.flatMap(f => f.type === "steer_absorbed" ? [f.commandId] : [])).toEqual(seen ? ["A"] : []);
      const peer = createAgentEngine({ journal, modelPort: done });
      expect((await peer.submit("r", "A", command)).status).toBe(seen ? "consumed" : "sealed_unconsumed");
      const charged = seen && cut !== "open";
      expect(result.usage).toMatchObject({ authoritative: charged, totalInputTokens: charged ? 3 : 0 });
      expect(Object.values(snap.budgetIntents!)).toMatchObject([{
        attemptId: attempts[0], ...(charged ? { status: "settled", actualTokens: 5 } : { status: "reserved" }),
      }]);
      expect(await (await peer.resume("r")).waitForTerminal()).toEqual(result);
    } finally { release.release(); late.release(); vi.useRealTimers(); }
  },
);

it.each(["open", "end", "error", "done", "reject"] as const)(
  "offers only into a live stream while its admission reply is delayed (%s)", async cut => {
    const journal = new MemoryJournal(), start = journal.admitStart.bind(journal), release = gate(), ready = gate();
    journal.admitStart = async (request, begin) => { start(request, begin); ready.release(); await release.wait; };
    const steerInFlight = vi.fn(async () => true);
    const requests: string[] = [];
    const owner = createAgentEngine({ journal, modelPort: { ...done, steerInFlight,
      async *stream(req) {
        if (requests.push(req.attemptId) === 1) {
          if (cut === "reject") throw Error("transport failed");
          if (cut === "done") return;
          if (cut === "error") { yield { type: "stream_error", error: Error("failed") }; return; }
          if (cut === "open") yield { type: "turn_start", responseId: "live" };
          else yield end;
          await release.wait;
          if (cut === "end") return;
        }
        yield end;
      },
    } });
    const handle = await owner.open("r", spec, "i");
    try {
      await ready.wait;
      await new Promise<void>(resolve => setImmediate(resolve));
      await owner.submit(handle, "A", { ...append, type: "steer" });
      await new Promise<void>(resolve => setImmediate(resolve));
    } finally { release.release(); }
    const result = await handle.waitForTerminal();
    expect(steerInFlight).toHaveBeenCalledTimes(cut === "open" ? 1 : 0);
    expect(requests).toHaveLength(cut === "end" ? 2 : 1);
    expect(result.usage.totalInputTokens).toBe(cut === "open" ? 3 : cut === "end" ? 6 : 0);
  },
);

it.each(["offer", "proposal", "turn", "finish", "deadline"] as const)(
  "detaches an unfinished control read without admitting late work (%s)", async cut => {
    const store = new MemoryJournal(), checking = gate(), release = gate(), ready = gate(), finish = gate();
    let armed = false, reading = false;
    const journal = new Proxy(store, { get(target, key) {
      if (key === "peekRunVersionHint") return async (id: string) => {
        if (armed) { armed = false; reading = true; checking.release(); await release.wait; }
        return store.peekRunVersionHint(id);
      };
      // An optional version hint may be bypassed. Hold the authoritative
      // read as well until the deadline has actually closed the attempt.
      if (cut === "deadline" && key === "snapshot") return async (...args: Parameters<typeof store.snapshot>) => {
        if (reading) await release.wait;
        return store.snapshot(...args);
      };
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    const execute = vi.fn(async () => "unexpected"), steerInFlight = vi.fn(async () => true);
    const attempts: string[] = [];
    const owner = createAgentEngine({ journal, modelPort: { ...done, steerInFlight,
      async *stream(req) {
        if (attempts.push(req.attemptId) === 1) {
          yield { type: "turn_start", responseId: "live" };
          if (cut === "proposal") {
            for (const frame of call("write", 0, true)) { armed = frame.type === "tool_call_end"; yield frame; }
          } else if (cut === "turn") armed = true;
          else { ready.release(); await finish.wait; }
        }
        yield end;
      },
    } });
    const handle = await owner.open("r", { ...spec, tools: [{ ...base, name: "write", execute }],
      limits: { deadlineMs: cut === "deadline" ? 100 : 3000, steerHandoffGraceMs: 1500 },
    }, "i");
    const terminal = handle.waitForTerminal();
    const native = cut !== "proposal" && cut !== "turn";
    try {
      if (native) {
        await ready.wait;
        armed = true;
        await owner.submit("r", "A", { ...append, type: "steer" });
      }
      await checking.wait;
      if (cut === "finish") finish.release();
      else if (cut !== "deadline") await owner.submit("r", "stop", { type: "cancel" });
      await vi.waitFor(async () => expect((await store.snapshot("r"))?.terminal?.status).toBe(
        cut === "finish" ? "completed" : cut === "deadline" ? "limit_exceeded" : "cancelled"), { timeout: 700 });
    } finally { release.release(); finish.release(); }
    const result = await terminal;
    expect(steerInFlight).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(attempts).toHaveLength(cut === "finish" ? 2 : 1);
    expect(result.usage.totalInputTokens).toBe(cut === "turn" ? 3 : cut === "finish" ? 6 : 0);
    expect(result.unconsumedInputs.map(i => i.commandId)).toEqual(native && cut !== "finish" ? ["A"] : []);
  },
);

it.each(["live", "missing", "claimed"] as const)("requires the current attempt at the physical offer (%s)", async cut => {
  const store = new MemoryJournal(), ready = gate(), checked = gate(), finish = gate();
  let armed = false, unreadable = false;
  const journal = new Proxy(store, { get(target, key) {
    if (key === "peekRunVersionHint") return async (id: string) => {
      const hint = await store.peekRunVersionHint(id);
      if (!armed) return hint;
      armed = false;
      if (cut === "claimed") await store.claimRun(id, 2);
      unreadable = cut === "missing";
      checked.release();
      return unreadable ? undefined : hint;
    };
    if (key === "snapshot") return (...args: Parameters<typeof store.snapshot>) => {
      if (unreadable) { unreadable = false; return Promise.resolve(undefined); }
      return store.snapshot(...args);
    };
    const value = Reflect.get(target, key);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  const offers: string[] = [], attempts: string[] = [];
  const modelPort: ModelPort = { ...done, async steerInFlight(id) { offers.push(id); return true; },
    async *stream(req) {
      if (attempts.push(req.attemptId) === 1) { ready.release(); await finish.wait; }
      yield end;
    },
  };
  const owner = createAgentEngine({ journal, modelPort });
  const handle = await owner.open("r", spec, "i");
  const command = { ...append, type: "steer" } as const;
  const original = handle.waitForTerminal();
  void original.catch(() => undefined);
  await ready.wait;
  armed = true;
  await owner.submit(handle, "A", command);
  await checked.wait;
  await new Promise<void>(resolve => setImmediate(resolve));
  const peer = createAgentEngine({ journal: store, modelPort });
  const reader = cut === "claimed" ? await peer.resume("r") : handle;
  finish.release();
  const terminal = await reader.waitForTerminal();
  expect(terminal.status).toBe("completed");
  expect(offers).toEqual(cut === "live" ? [attempts[0]] : []);
  expect(await peer.submit("r", "A", command)).toMatchObject({
    status: "consumed", deliveryMode: cut === "live" ? "native_in_flight" : "step_replay",
  });
});

it.each(["pending", "backfill", "undelivered"])("drains confirmed input before deciding a failed attempt (%s)", async cut => {
  const journal = new MemoryJournal(), write = journal.append.bind(journal);
  const ready = gate(), confirmed = gate(), finish = gate(), receipt = gate();
  const requests: string[] = [];
  let deliveryWrites = 0;
  vi.spyOn(journal, "append").mockImplementation(async (...args) => {
    const first = args[3].some(e => e.kind === "fact" && e.event.type === "steer_absorbed") && ++deliveryWrites === 1;
    if (first && cut === "backfill") { confirmed.release(); throw Error("not yet persisted"); }
    const result = await write(...args);
    if (first) { confirmed.release(); await receipt.wait; }
    return result;
  });
  const owner = createAgentEngine({ journal, modelPort: { ...done, steerInFlight: async () => true,
    async *stream(req) {
      if (requests.push(req.attemptId) !== 1) { yield end; return; }
      ready.release();
      await finish.wait;
      yield { type: "stream_error", error: Error("closed"), undelivered: cut === "undelivered" };
    },
  } });
  const handle = await owner.open("r", spec, "i");
  const command = { ...append, type: "steer" } as const;
  try {
    await ready.wait;
    await owner.submit(handle, "A", command);
    await confirmed.wait;
    finish.release();
    await new Promise<void>(resolve => setImmediate(resolve));
  } finally { receipt.release(); finish.release(); }
  const result = await handle.waitForTerminal();
  const snapshot = (await journal.snapshot("r"))!;
  expect(requests).toHaveLength(1);
  expect(result.status).toBe("failed");
  expect(result.usage.authoritative).toBe(false);
  expect(Object.values(snapshot.budgetIntents!)).toMatchObject([{ attemptId: requests[0], status: "reserved" }]);
  expect(snapshot.facts.filter(f => f.type === "steer_absorbed")).toHaveLength(1);
  expect(snapshot.facts.some(f => f.type === "budget_updated" && f.retry?.preemptedBy !== undefined)).toBe(false);
  expect(await owner.submit(handle, "A", command)).toMatchObject({ status: "consumed", deliveryMode: "native_in_flight" });
});

it("releases a speculative admission read when the original receipt arrives", async () => {
  const journal = new MemoryJournal(), admit = journal.admitStart.bind(journal), read = journal.snapshot.bind(journal);
  const reply = gate(), checking = gate(), release = gate();
  let armed = false;
  journal.admitStart = async (request, begin) => { admit(request, begin); armed = true; await reply.wait; };
  journal.snapshot = async (...args) => {
    if (armed) { armed = false; checking.release(); await release.wait; }
    return read(...args);
  };
  const handle = await createAgentEngine({ journal, modelPort: done }).open("r", spec, "i");
  try {
    await checking.wait;
    reply.release();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect((await read("r"))?.terminal).toMatchObject({ status: "completed", usage });
  } finally { release.release(); reply.release(); await handle.waitForTerminal(); }
});

it.each([true, false])("bounds a sent offer independently of a pending payment (timely=%s)", async timely => {
  const journal = new MemoryJournal(), account = new InMemoryBudgetLease();
  const ready = gate(), finish = gate(), offered = gate(), ack = gate(), paying = gate(), paid = gate();
  const charges: string[] = [], requests: string[] = [];
  const budgetLease: BudgetLease = {
    authorityId: "payer", snapshot: () => account.snapshot(), releaseUndelivered() {},
    reserve: () => ({ granted: true, reservedTokens: 5 }),
    async settle({ attemptId }) { charges.push(attemptId); paying.release(); await paid.wait; },
  };
  const command = { ...append, type: "steer" } as const;
  const owner = createAgentEngine({ journal, modelPort: { ...done,
    async steerInFlight() { offered.release(); await ack.wait; return true; },
    async *stream(req) {
      if (requests.push(req.attemptId) === 1) { ready.release(); await finish.wait; }
      yield end;
    },
  } });
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  try {
    const handle = await owner.open("r", { ...spec, governance: { budgetLease }, limits: { steerHandoffGraceMs: 60 } }, "i");
    const terminal = handle.waitForTerminal();
    await ready.wait;
    await owner.submit("r", "A", command);
    await offered.wait;
    finish.release();
    await paying.wait;
    expect((await journal.snapshot("r"))?.inFlightTurn).toMatchObject({ attemptId: requests[0], usage, budgetSettled: false });
    await vi.advanceTimersByTimeAsync(timely ? 20 : 120);
    ack.release();
    await vi.advanceTimersByTimeAsync(0);
    paid.release();
    const result = await terminal;
    expect(result.status).toBe("completed");
    expect(requests).toHaveLength(timely ? 1 : 2);
    expect(charges).toEqual(requests);
    expect(await owner.submit("r", "A", command)).toMatchObject({
      status: "consumed", seenAtStep: timely ? 1 : 2, deliveryMode: timely ? "native_in_flight" : "step_replay",
    });
  } finally { ack.release(); finish.release(); paid.release(); vi.useRealTimers(); }
});

it.each(["native", "prefix", "signal"] as const)("orders same-turn %s evidence against stream disposal", async mode => {
  for (const delivered of [true, false]) {
    const journal = new MemoryJournal(), started = gate(), offered = gate();
    const command = { ...append, type: "steer" } as const;
    const order: string[] = [];
    let confirm!: () => void;
    const write = journal.append.bind(journal);
    vi.spyOn(journal, "append").mockImplementation((...args) => {
      if (delivered && args[3].some(e => e.kind === "fact" && e.event.type === "cancel_accepted")) confirm();
      return write(...args);
    });
    const owner = createAgentEngine({ journal, modelPort: { ...done,
      steerInFlight() {
        offered.release();
        return new Promise(resolve => { confirm = () => { order.push("ack"); resolve(true); }; });
      },
      stream(req) {
        const frame = new Promise<IteratorResult<ModelStreamFrame>>(resolve => {
          if (mode !== "native") confirm = () => {
            order.push("ack"); resolve({ done: false, value: { type: "turn_start", responseId: "remote" } });
          };
        });
        expect(JSON.stringify(req.messages).includes("later-note")).toBe(mode !== "native");
        const close = () => { order.push("close"); if (!delivered) confirm(); };
        if (mode === "signal") req.abortSignal.addEventListener("abort", close, { once: true });
        return { [Symbol.asyncIterator]: () => ({
          next() { started.release(); return frame; },
          async return() {
            if (mode !== "signal") close();
            return { done: true, value: undefined };
          },
        }) };
      },
    } });
    const handle = await owner.open("r", { ...spec, contextTransform: {
      id: "prefix", async beforeModelStep() { if (mode !== "native") await owner.submit("r", "A", command); },
    } }, "i");
    await started.wait;
    if (mode === "native") { await owner.submit("r", "A", command); await offered.wait; }
    await owner.submit("r", "stop", { type: "cancel" });
    const terminal = await handle.waitForTerminal();
    expect(order).toEqual(delivered ? ["ack", "close"] : ["close", "ack"]);
    expect(terminal.status).toBe("cancelled");
    expect(terminal.unconsumedInputs.map(i => i.commandId)).toEqual(delivered ? [] : ["A"]);
    expect((await owner.submit("r", "A", command)).status).toBe(delivered ? "consumed" : "sealed_unconsumed");
  }
});

it.each(["pull", "cancel", "partial", "early", "tail", "accepted", "rejected", "cold", "paid", "ordinary"] as const)(
  "orders the old stream against an admitted peer command at %s", async cut => {
    const journal = new MemoryJournal(), reached = gate(), release = gate(), ack = gate();
    const requests: string[] = [], shown: string[] = [], effects: string[] = [];
    const native = cut === "accepted" || cut === "rejected";
    const tools: EngineToolSpec[] = ["read", "write"].map(name => ({
      ...base, name, effectClass: name === "read" ? "pure_read" : "stateful_local",
      resolveResources: () => ["test:" + name],
      async execute() { effects.push(name); return "ok"; },
    }));
    const modelPort: ModelPort = { ...done, countInputTokensUpperBound: () => 3,
      ...(native && { steerInFlight: async () => { await ack.wait; return cut === "accepted"; } }),
      async *stream(req) {
        if (requests.push(req.attemptId) > 1) { yield end; return; }
        if (cut === "early") {
          yield* call("read");
          await vi.waitFor(() => expect(effects).toEqual(["read"]));
        }
        if (cut !== "tail" && cut !== "paid" && cut !== "partial") { reached.release(); await release.wait; }
        if (req.abortSignal.aborted) return;
        yield { type: "text_delta", text: "old" };
        for (const frame of call("write", cut === "early" ? 1 : 0, true)) {
          yield frame;
          if (cut === "partial" && frame.type === "tool_call_start") { reached.release(); await release.wait; }
        }
        yield close;
        if (cut === "tail") { reached.release(); await release.wait; }
      },
    };
    const commit = journal.append.bind(journal);
    if (cut === "paid") vi.spyOn(journal, "append").mockImplementation(async (...args) => {
      const result = await commit(...args);
      if (args[3].some(e => e.kind === "in_flight_turn" && e.state?.budgetSettled)) {
        reached.release(); await release.wait;
      }
      return result;
    });
    const owner = createAgentEngine({ journal, modelPort }), peer = createAgentEngine({ journal, modelPort });
    const handle = await owner.open("r", { ...spec, tools, limits: { maxModelRetriesPerStep: 0 } }, "i");
    const observed = (async () => {
      for await (const { event } of owner.observe(handle)) if (event.type === "text_delta") shown.push(event.text);
    })();
    void observed.catch(() => undefined);
    const terminal = handle.waitForTerminal();
    void terminal.catch(() => undefined);
    const command = cut === "cancel" ? { type: "cancel" } as const :
      cut === "ordinary" ? append : { ...append, type: "steer" } as const;
    try {
      await Promise.race([reached.wait, terminal.then(() => { throw Error("control cut missed"); })]);
      expect((await journal.snapshot("r"))?.modelAdmission?.attemptId).toBe(requests[0]);
      await peer.submit("r", "change", command);
      const claimant = cut === "cold" ? await peer.resume("r", { tools }) : handle;
      release.release();
      if (native) await vi.waitFor(async () =>
        expect((await journal.snapshot("r"))?.inFlightTurn?.budgetSettled).toBe(true));
      ack.release();
      const result = await claimant.waitForTerminal();
      await observed;
      const continues = cut === "accepted" || cut === "ordinary" || cut === "paid";
      expect(effects).toEqual(continues ? ["write"] : cut === "early" ? ["read"] : []);
      expect(result.status).toBe(cut === "cancel" ? "cancelled" : "completed");
      // The old evidence belongs to the write's own turn. A later empty
      // closing reply cannot promote it to the answer for the new input.
      const replies = (await claimant.getSnapshot())!.items.filter(item => item.kind === "assistant_turn");
      expect(replies.flatMap(turn => turn.blocks.flatMap(block => block.type === "text"
        ? [[turn.attemptId, block.text]] : []))).toEqual(continues ? [[requests[0], "old"]] : []);
      if (cut !== "cancel") expect(replies.at(-1)).toMatchObject({
        attemptId: requests.at(-1), stopReason: "end_turn", blocks: [],
      });
      expect(result.finalOutputText).toBe("");
      if (cut === "pull" || cut === "cancel" || cut === "rejected") expect(shown).toEqual([]);
      if (cut === "early") expect(result.settlements).toMatchObject([{ status: "ok", executionStarted: true }]);
      if (cut === "cancel") { expect(requests).toHaveLength(1); expect(result.settlements).toHaveLength(0); }
      else {
        expect(requests[1]).toContain(":step-2:try-0");
        expect(await peer.submit("r", "change", command)).toMatchObject({
          status: "consumed", seenAtStep: cut === "accepted" ? 1 : cut === "ordinary" ? 3 : 2,
        });
      }
      expect(result.usage.totalInputTokens).toBe((requests.length -
        (continues || cut === "tail" || cut === "rejected" ? 0 : 1)) * 3);
    } finally { release.release(); ack.release(); }
  },
);

it("withdraws authorization of a queued early read when a peer steers", async () => {
  const journal = new MemoryJournal(), pending = gate(), release = gate(), execute = vi.fn(async () => "forbidden");
  const policyGate: import("../durable.js").PolicyGate = new DefaultPolicyGate({ allowedTools: ["read"] });
  const authorize = policyGate.authorize.bind(policyGate);
  vi.spyOn(policyGate, "authorize").mockImplementation(async req => {
    pending.release(); await release.wait; return authorize(req);
  });
  let attempts = 0;
  const modelPort: ModelPort = { ...done, async *stream() {
    if (!attempts++) { yield* call("read"); await release.wait; }
    yield end;
  } };
  const owner = createAgentEngine({ journal, modelPort }), peer = createAgentEngine({ journal, modelPort });
  const run = await owner.open("r", { ...spec, governance: { policyGate }, limits: { deadlineMs: 2000 },
    tools: [{ ...base, effectClass: "pure_read", name: "read", resolveResources: () => ["test:r"], execute }],
  }, "i");
  try {
    await pending.wait;
    await peer.submit(run, "change", { ...append, type: "steer" });
    const result = await run.waitForTerminal();
    expect(result.status).toBe("completed");
    expect(result.settlements).toMatchObject([{ status: "cancelled" }]);
    expect(attempts).toBe(2);
    expect(execute).not.toHaveBeenCalled();
  } finally { release.release(); }
});

it.each(["work", "other"])("forwards a committed revocation only to an active %s tool", async name => {
  const journal = new MemoryJournal(), entered = gate(), leave = gate();
  let calls = 0, signal: AbortSignal | undefined;
  const modelPort: ModelPort = { ...done, async *stream() {
    if (!calls++) { yield* call("work"); yield close; } else yield end;
  } };
  const owner = createAgentEngine({ journal, modelPort }), peer = createAgentEngine({ journal, modelPort });
  const handle = await owner.open("r", { ...spec, tools: [{
    ...base, name: "work", resolveResources: () => ["test:a"],
    async execute(_, ctx) { signal = ctx.abortSignal; entered.release(); await leave.wait; return "ok"; },
  }] }, "i");
  try {
    await entered.wait;
    await peer.submit("r", "revoke", { type: "revoke_permission", toolName: name });
    expect(signal?.aborted).toBe(name === "work");
  } finally { leave.release(); await handle.waitForTerminal(); }
});

it.each(["save", "all", "later", "other-before", "other-after"])(
  "scans a permission fence against the outstanding work across parking and compaction (%s)", async target => {
    const rootDir = await createTempDir("permission-cut"), journal = new FileTransactionalJournal({ rootDir });
    const reader = new FileTransactionalJournal({ rootDir }), execute = vi.fn(async () => "unexpected");
    const names = target === "later" ? ["save", "later"] : ["save"];
    let turns = 0;
    const modelPort: ModelPort = { ...done, async *stream() {
      if (turns++) { yield end; return; }
      for (const [index, name] of names.entries()) yield* call(name, index);
      yield close;
    } };
    const bindings = {
      tools: names.map(name => ({ ...base, name, resolveResources: () => ["test:a"], execute })),
      governance: { policyGate: new DefaultPolicyGate({ allowedTools: names, approvalRequiredTools: ["save"] }) },
    };
    const owner = createAgentEngine({ modelPort, journal, autoResumeParked: false });
    const peer = createAgentEngine({ modelPort, journal: reader, autoResumeParked: false });
    const unrelated = target.startsWith("other");
    const revoke = () => peer.submit("r", "revoke", {
      type: "revoke_permission", ...(target !== "all" && { toolName: unrelated ? "other" : target }),
    });
    const write = journal.append.bind(journal);
    let first = true;
    vi.spyOn(journal, "append").mockImplementation(async (...args) => {
      if (first && args[3].some(e => e.kind === "parked_state" && e.state)) {
        first = false;
        if (target !== "other-after") await revoke();
      }
      return write(...args);
    });
    await owner.open("r", { ...spec, ...bindings, limits: { deadlineMs: 15000 } }, "i");
    await vi.waitFor(async () => expect((await reader.snapshot("r"))?.parked).toBe(true), { timeout: 5000 });
    if (target === "other-after") await revoke();
    const expected = unrelated ? [] : ["r"];
    expect((await reader.scanRunnable()).runIds).toEqual(expected);
    await reader.compactRun("r");
    expect((await reader.scanRunnable()).runIds).toEqual(expected);
    if (target === "later") {
      await peer.resume("r", bindings);
      await vi.waitFor(async () => {
        const s = (await reader.snapshot("r"))!;
        expect(s.facts.filter(f => f.type === "run_parked")).toHaveLength(2);
        expect(s.pendingApprovals?.map(p => p.toolName)).toEqual(["save"]);
      }, { timeout: 5000 });
      expect((await reader.scanRunnable()).runIds).toEqual([]);
    }
    if (unrelated || target === "later") await peer.submit("r", "second", { type: "revoke_permission", toolName: "save" });
    const result = await (await peer.resume("r", bindings)).waitForTerminal();
    expect(result.settlements).toMatchObject(names.map(toolName => ({ toolName, status: "denied", notStartedReason: "permission_revoked" })));
    expect(execute).not.toHaveBeenCalled();
  }, 12000,
);

it("stops a revoked parked job after checking its original receipt", async () => {
  const rootDir = await createTempDir("revoked-job"), journal = new FileTransactionalJournal({ rootDir });
  const stop = vi.fn(async () => ({ writerStopped: true }));
  const calls: string[] = [];
  const modelPort: ModelPort = { ...done, async *stream(req) {
    if (calls.push(req.attemptId) === 1) { yield* call("job"); yield close; } else yield end;
  } };
  const tools: EngineToolSpec[] = [{
    ...base, executionMode: "background_job", name: "job", resolveResources: () => ["test:a"],
    async execute(_, ctx) {
      return { kind: "accepted", ownerEpoch: ctx.writerEpoch, jobId: "j", targetResources: ["test:a"],
        deadlineMs: Date.now() + 30000, controlHandle: { cancel: stop } };
    },
    async reconcile(id) {
      expect(id).toBe("j");
      return { state: "running", jobId: "j", controlHandle: { cancel: stop } };
    },
  }];
  const owner = createAgentEngine({ modelPort, journal, autoResumeParked: false });
  await owner.open("r", { ...spec, tools }, "i");
  await vi.waitFor(async () => expect((await journal.snapshot("r"))?.parked).toBe(true), { timeout: 5000 });
  const peer = createAgentEngine({ modelPort, journal: new FileTransactionalJournal({ rootDir }), autoResumeParked: false });
  await peer.submit("r", "revoke", { type: "revoke_permission", toolName: "job" });
  const result = (await peer.resume("r", { tools })).waitForTerminal();
  await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(1), { timeout: 3000 });
  expect((await result).status).toBe("uncertain");
}, 12000);

const steer = { ...append, type: "steer" } as const;
const turnOfLoop = () => new Promise<void>(resolve => setImmediate(resolve));

it.each(["contact", "start", "failed", "collision", "unrelated"])(
  "keeps the original model permit behind an outstanding control (%s)", async cut => {
    const journal = new MemoryJournal(), write = journal.append.bind(journal), start = journal.admitStart.bind(journal);
    const ready = gate(), enter = gate(), waiting = gate(), allow = gate(), contacts: string[] = [];
    const atContact = cut === "contact";
    journal.append = async (...args) => {
      const has = (type: string) => args[3].some(e => e.kind === "fact" && e.event.type === type);
      if (atContact && has("cancel_accepted")) { waiting.release(); await allow.wait; }
      if (cut === "failed" && has("cancel_accepted")) throw Error("rejected");
      const result = await write(...args);
      if (atContact && args[3].some(e => e.kind === "budget_intent" && e.contact)) {
        ready.release(); await enter.wait;
      }
      if (has("input_accepted")) { waiting.release(); await allow.wait; }
      return result;
    };
    journal.admitStart = async (request, begin) => {
      if (!atContact) { ready.release(); await enter.wait; }
      start(request, begin);
    };
    const owner = createAgentEngine({ journal, modelPort: { ...done,
      async *stream(req) { contacts.push(req.attemptId); yield end; },
    } });
    const h = await owner.open("r", spec, "i");
    await ready.wait;
    const other = atContact ? undefined : owner.submit(h, "B", append);
    if (other) await waiting.wait;
    const control = owner.submit(h, cut === "collision" ? "B" : "stop",
      cut === "unrelated" ? { type: "revoke_permission", toolName: "other" } : { type: "cancel" })
      .then(r => r.status, e => e.code ?? e.message);
    enter.release();
    try {
      await waiting.wait;
      await turnOfLoop();
      expect(contacts).toEqual([]);
      expect((await journal.snapshot("r"))?.modelAdmission).toBeUndefined();
    } finally { allow.release(); await other; }
    const cancelled = atContact || cut === "start";
    expect(await control).toBe(cut === "collision" ? "idempotency_conflict" : cut === "failed" ? "rejected" : "consumed");
    const result = await h.waitForTerminal();
    expect(result.status).toBe(cancelled ? "cancelled" : "completed");
    expect(result.unconsumedInputs.map(i => i.commandId)).toEqual(cut === "start" ? ["B"] : []);
    expect(contacts).toHaveLength(cancelled ? 0 : 2);
    const holds = Object.values((await journal.snapshot("r"))!.budgetIntents!);
    expect(holds.map(h => h.status)).toEqual(cancelled ? ["released"] : ["settled", "settled"]);
    if (!cancelled) expect(holds.map(h => h.attemptId)).toEqual(contacts);
  },
);

it.each([false, true])("confirms the original model reservation before entry (%s)", async persisted => {
  const journal = new MemoryJournal(), write = journal.append.bind(journal);
  const contacts: string[] = [];
  let injected = false;
  journal.append = async (...args) => {
    if (injected || !args[3].some(e => e.kind === "budget_intent" && e.contact)) return write(...args);
    injected = true;
    if (persisted) await write(...args);
    throw Error("reservation marker was not acknowledged");
  };
  const owner = createAgentEngine({ journal, modelPort: { ...done,
    async *stream(req) { contacts.push(req.attemptId); yield end; },
  } });
  const result = await (await owner.open("r", spec, "i")).waitForTerminal();
  expect(injected).toBe(true);
  expect(result.status).toBe(persisted ? "completed" : "failed");
  const snapshot = (await journal.snapshot("r"))!;
  const holds = Object.values(snapshot.budgetIntents!);
  expect(holds.map(h => h.status)).toEqual([persisted ? "settled" : "released"]);
  expect(contacts).toEqual(persisted ? [holds[0]!.attemptId] : []);
  expect(snapshot.modelAdmission?.attemptId).toBe(contacts[0]);
});

it.each(["receipt", "read", "neither", "cancel"])("accepts either proof of the original model admission (%s)", async proof => {
  const journal = new MemoryJournal(), start = journal.admitStart.bind(journal), read = journal.snapshot.bind(journal);
  const observed = gate(), release = gate(), blocked = gate(), contacts: string[] = [];
  let armed = false;
  journal.admitStart = async (request, begin) => {
    start(request, begin); armed = true;
    await release.wait;
    if (proof !== "receipt" && proof !== "cancel") throw Error("no receipt");
  };
  journal.snapshot = async (...args) => {
    if (armed) {
      armed = false; observed.release();
      if (proof === "cancel") await blocked.wait;
      if (proof !== "read") throw Error("read failed");
    }
    return read(...args);
  };
  const owner = createAgentEngine({ journal, modelPort: { ...done,
    async *stream(req) { contacts.push(req.attemptId); yield end; },
  } });
  const h = await owner.open("r", { ...spec, contextTransform: {
    id: "stage", async beforeModelStep() { await owner.submit("r", "A", steer); },
  } }, "i");
  try {
    await observed.wait;
    const cancel = proof === "cancel" ? owner.submit(h, "stop", { type: "cancel" }) : undefined;
    await turnOfLoop();
    if (cancel) expect((await read("r"))?.cancelAccepted).toBe(true);
    release.release();
    await cancel;
  } finally { release.release(); blocked.release(); }
  const result = await h.waitForTerminal(), accepted = proof !== "neither";
  expect(contacts).toHaveLength(1);
  expect((await read("r"))?.modelAdmission?.attemptId).toBe(contacts[0]);
  expect(result.status).toBe(proof === "cancel" ? "cancelled" : accepted ? "completed" : "failed");
  expect(result.error?.code).toBe(accepted ? undefined : "journal_error");
  expect(result.usage.totalInputTokens).toBe(accepted ? 3 : 0);
  expect((await owner.submit(h, "A", steer)).status).toBe(accepted ? "consumed" : "sealed_unconsumed");
});

it.each(["cancel", "deadline", "missing"])("bounds an unfinished admission proof at %s", async cut => {
  const journal = new MemoryJournal(), start = journal.admitStart.bind(journal), read = journal.snapshot.bind(journal);
  const checking = gate(), release = gate(), attempts: string[] = [];
  let armed = false;
  journal.admitStart = async (request, begin) => {
    if (cut === "missing") begin();
    else start(request, begin);
    armed = true;
    if (cut === "cancel") await release.wait;
    else throw Error("receipt lost");
  };
  journal.snapshot = async (...args) => {
    if (armed) {
      armed = false;
      checking.release();
      if (cut === "cancel") throw Error("transient read failure");
      await release.wait;
    }
    return read(...args);
  };
  const owner = createAgentEngine({ journal, modelPort: { ...done,
    async *stream(req) { attempts.push(req.attemptId); yield end; },
  } });
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  try {
    const deadlineMs = 1000;
    const handle = await owner.open("r", { ...spec, limits: cut === "cancel" ? {} : { deadlineMs },
      contextTransform: { id: "stage", async beforeModelStep() { await owner.submit("r", "A", steer); } },
    }, "i");
    const terminal = handle.waitForTerminal();
    await checking.wait;
    expect(attempts).toHaveLength(1);
    const proven = cut !== "missing";
    expect((await read("r"))?.modelAdmission?.attemptId).toBe(proven ? attempts[0] : undefined);
    if (cut === "cancel") expect((await owner.submit(handle, "stop", { type: "cancel" })).status).toBe("consumed");
    await vi.advanceTimersByTimeAsync(2 * deadlineMs);
    const saved = (await read("r"))!;
    expect(saved.terminal).toBeDefined();
    const result = await terminal;
    expect(result.usage.totalInputTokens).toBe(proven ? 3 : 0);
    expect(result.unconsumedInputs.map(q => q.commandId)).toEqual(proven ? [] : ["A"]);
    expect((await owner.submit("r", "A", steer)).status).toBe(proven ? "consumed" : "sealed_unconsumed");
    expect(Object.values(saved.budgetIntents!)).toMatchObject([{
      attemptId: attempts[0], status: proven ? "settled" : "reserved",
    }]);
    if (proven) expect(result.status).toBe(cut === "cancel" ? "cancelled" : "limit_exceeded");
    release.release();
    await turnOfLoop();
    expect((await read("r"))?.version).toBe(saved.version);
    expect(attempts).toHaveLength(1);
  } finally { release.release(); vi.useRealTimers(); }
});

it.each(["none", "confirmed", "expired", "drain"])("retires a blocked trailer before replay (offer=%s)", async offer => {
  const journal = new MemoryJournal(), ready = gate(), finish = gate(), trailer = gate(), release = gate();
  const offered = gate(), ack = gate(), events: string[] = [];
  const confirm = vi.fn(async () => { offered.release(); await ack.wait; return true; });
  const owner = createAgentEngine({ journal, modelPort: { ...done,
    ...(offer !== "none" && { steerInFlight: confirm }),
    async *stream(req) {
      if (events.length) { events.push("replay"); yield end; return; }
      events.push("start");
      req.abortSignal.addEventListener("abort", () => {
        events.push("abort"); ack.release(); release.release();
      }, { once: true });
      try {
        yield { type: "turn_start", responseId: "open" };
        ready.release();
        await finish.wait;
        yield end;
        trailer.release();
        await release.wait;
        if (offer === "drain") yield { ...end, usage: { ...usage, totalInputTokens: 8, uncachedInputTokens: 8 } };
      } finally { events.push("exit"); }
    },
  } });
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  try {
    const steerHandoffGraceMs = 500;
    const handle = await owner.open("r", { ...spec, limits: { steerHandoffGraceMs } }, "i");
    const terminal = handle.waitForTerminal();
    await ready.wait;
    if (offer !== "none") { await owner.submit("r", "A", steer); await offered.wait; }
    finish.release();
    await trailer.wait;
    if (offer === "drain") {
      // Expiring an offer alone must not discard a disputed charge in the trailer.
      await vi.advanceTimersByTimeAsync(steerHandoffGraceMs);
      expect(events).toEqual(["start"]);
      ack.release();
      release.release();
      expect(await terminal).toMatchObject({ status: "completed", usage: { totalInputTokens: 11, authoritative: false } });
      expect((await owner.submit("r", "A", steer)).deliveryMode).toBe("step_replay");
      expect(events).toEqual(["start", "exit", "replay"]);
      return;
    }
    const next = { type: "steer", parts: [{ type: "text", text: "follow" }] } as const;
    await owner.submit("r", "B", next);
    if (offer !== "none") {
      await vi.advanceTimersByTimeAsync(steerHandoffGraceMs / 2);
      expect((await journal.snapshot("r"))?.inFlightTurn?.budgetSettled).toBe(true);
      expect(events).toEqual(["start"]);
      if (offer === "confirmed") ack.release();
    }
    await vi.advanceTimersByTimeAsync(steerHandoffGraceMs);
    expect(events).toEqual(["start", "abort", "exit", "replay"]);
    expect(await terminal).toMatchObject({ status: "completed", unconsumedInputs: [], usage: { totalInputTokens: 6 } });
    expect(confirm).toHaveBeenCalledTimes(Number(offer !== "none"));
    if (offer !== "none") expect(await owner.submit("r", "A", steer)).toMatchObject({
      status: "consumed", deliveryMode: offer === "confirmed" ? "native_in_flight" : "step_replay",
    });
    expect(await owner.submit("r", "B", next)).toMatchObject({ status: "consumed", seenAtStep: 2 });
  } finally { finish.release(); ack.release(); release.release(); vi.useRealTimers(); }
});

it.each(["before", "return", "abort", "overflow"])("keeps model disposal out of the native proof window (%s)", async cut => {
  const journal = new MemoryJournal(), ready = gate(), offered = gate(), tail = gate(), wait = gate();
  const requests: string[] = [];
  let confirmed = 0, resolve!: (ok: boolean) => void;
  const ack = new Promise<boolean>(r => { resolve = r; });
  const prove = () => { confirmed++; resolve(true); };
  const modelPort: ModelPort = { ...done,
    steerInFlight() { offered.release(); return ack; },
    stream(req) {
      if (requests.push(req.attemptId) > 1) return done.stream(req);
      if (cut === "abort" || cut === "overflow") req.abortSignal.addEventListener("abort", prove, { once: true });
      let pulls = 0;
      return { [Symbol.asyncIterator]: () => ({
        async next(): Promise<IteratorResult<ModelStreamFrame>> {
          if (++pulls === 1) {
            ready.release(); await offered.wait;
            if (cut === "before") prove();
            return { done: false, value: end };
          }
          tail.release();
          if (cut === "overflow") return { done: false, value: { type: "text_delta", text: "extra" } };
          await wait.wait; return { done: true, value: undefined };
        },
        async return() {
          if (cut === "return") prove();
          wait.release(); return { done: true, value: undefined };
        },
      }) };
    },
  };
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  try {
    const owner = createAgentEngine({ journal, modelPort });
    const h = await owner.open("r", { ...spec, limits: {
      modelIdleTimeoutMs: 50, steerHandoffGraceMs: 5000, maxSteps: 1, maxModelRetriesPerStep: 0, maxModelStreamFrames: 1,
    } }, "i");
    await ready.wait;
    await owner.submit(h, "A", steer);
    await tail.wait;
    await vi.advanceTimersByTimeAsync(100);
    const snapshot = (await journal.snapshot("r"))!;
    expect(confirmed).toBe(1);
    expect(snapshot.terminal?.usage.totalInputTokens).toBe(3 * requests.length);
    const seen = snapshot.facts.flatMap(f => f.type === "steer_absorbed" ? [f.deliveryMode] : []);
    expect(seen).toEqual(cut === "before" ? ["native_in_flight"] : requests.length === 2 ? ["step_replay"] : []);
    expect(snapshot.terminal?.unconsumedInputs.map(i => i.commandId)).toEqual(seen.length ? [] : ["A"]);
  } finally { resolve(false); wait.release(); vi.useRealTimers(); }
});

it.each(["staged", "end", "grace", "lost", "refused"])("bases the paid response on committed model delivery (%s)", async cut => {
  const journal = new MemoryJournal(), write = journal.append.bind(journal);
  const ready = gate(), offered = gate(), ack = gate(), paid = gate();
  const calls: string[] = [], execute = vi.fn(async () => "ok");
  const staged = cut === "staged" || cut === "end";
  let writes = 0;
  journal.append = async (...args) => {
    const first = args[3].some(e => e.kind === "fact" && e.event.type === "steer_absorbed") && ++writes === 1;
    if (first && (staged || cut === "grace")) throw Error("pre-append");
    const result = await write(...args);
    if (first && cut === "lost") throw Error("no reply");
    if (args[3].some(e => e.kind === "in_flight_turn" && e.state?.budgetSettled)) paid.release();
    return result;
  };
  const owner = createAgentEngine({ journal, modelPort: { ...done,
    async steerInFlight() { offered.release(); await ack.wait; return cut !== "refused"; },
    async *stream(req) {
      if (calls.push(req.attemptId) > 1) { yield end; return; }
      ready.release();
      if (cut === "end") { yield end; return; }
      if (!staged) await offered.wait;
      yield* call("read", 0, true); yield close;
    },
  } });
  const handle = await owner.open("r", { ...spec, tools: [{ ...base, name: "read", effectClass: "pure_read", execute }],
    contextTransform: { id: "stage", async beforeModelStep({ step }) {
      if (step === 1 && staged) await owner.submit("r", "A", steer);
    } },
  }, "i");
  if (!staged) {
    await ready.wait; await owner.submit(handle, "A", steer); await paid.wait;
    expect(execute).not.toHaveBeenCalled();
    ack.release();
  }
  const t = await handle.waitForTerminal();
  expect(t.status).toBe(cut === "staged" ? "failed" : "completed");
  expect(t.error?.code).toBe(cut === "staged" ? "journal_error" : undefined);
  expect(t.usage.totalInputTokens).toBe(cut === "staged" ? 0 : cut === "end" ? 3 : 6);
  expect(calls).toHaveLength(staged ? 1 : 2);
  expect(execute).toHaveBeenCalledTimes(staged || cut === "refused" ? 0 : 1);
  const snapshot = (await journal.snapshot("r"))!;
  expect(snapshot.facts.filter(f => f.type === "steer_absorbed")).toHaveLength(1);
  expect(snapshot.items.filter(i => i.kind === "user_input" && i.commandId === "A")).toHaveLength(1);
  expect(await owner.submit(handle, "A", steer)).toMatchObject({ status: "consumed", seenAtStep: cut === "refused" ? 2 : 1,
    deliveryMode: staged || cut === "refused" ? "step_replay" : "native_in_flight" });
});

it.each([true, false])("releases a waiting early read only after proven model delivery (%s)", async accepted => {
  const journal = new MemoryJournal(), ready = gate(), offered = gate(), ack = gate(), proposed = gate(), endStream = gate();
  const execute = vi.fn(async () => "ok");
  let requests = 0;
  const owner = createAgentEngine({ journal, modelPort: { ...done,
    async steerInFlight() { offered.release(); await ack.wait; return accepted; },
    async *stream() {
      if (++requests > 1) { yield end; return; }
      ready.release(); await offered.wait; yield* call("read"); proposed.release();
      await endStream.wait; yield close;
    },
  } });
  const h = await owner.open("r", { ...spec, tools: [{ ...base, name: "read", effectClass: "pure_read", execute }] }, "i");
  await ready.wait;
  await owner.submit(h, "A", steer);
  await proposed.wait;
  expect(execute).not.toHaveBeenCalled();
  ack.release();
  try {
    await turnOfLoop();
    expect((await journal.snapshot("r"))!.facts.some(f => f.type === "steer_absorbed" && f.deliveryMode === "native_in_flight")).toBe(accepted);
    expect(execute).toHaveBeenCalledTimes(Number(accepted));
  } finally { endStream.release(); }
  expect((await h.waitForTerminal()).status).toBe("completed");
  expect(execute).toHaveBeenCalledTimes(Number(accepted));
});
