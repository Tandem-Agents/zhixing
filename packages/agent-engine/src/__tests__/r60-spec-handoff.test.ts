import { createTempDir } from "@zhixing-ai/test-utils";
import { describe, expect, it, vi } from "vitest";
import {
  createAgentEngine, DefaultPolicyGate, FileTransactionalJournal, InMemoryBudgetLease,
  IntersectedSubRunPolicyGate, MemoryJournal, serializeRunSpecHeader, type BudgetLease, type EngineRunSpec, type EngineToolSpec,
  type JournalPort, type ModelPort, type ModelStreamFrame, type PolicyGate,
} from "../durable.js";
import { createCodeModeOrchestrationStrategy, createOnDemandToolSearchStrategy } from "../strategies.js";

const target = {
  provider: "fixture", endpoint: "local", authDomain: "test", protocol: "openai-responses", model: "m",
  maxOutputTokens: 90, toolCallIdPattern: /^tool-[a-z]+$/i,
};
const spec = { target, systemPrompt: "fixed prompt", input: "original input", maxOutputTokens: 37, temperature: 0,
  stopSequences: ["stop"] } satisfies EngineRunSpec;
const usage = {
  totalInputTokens: 4, uncachedInputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0,
  outputTokens: 6, authoritative: true,
};
type Request = Parameters<ModelPort["stream"]>[0];

function signal() {
  let send!: () => void;
  const received = new Promise<void>(r => { send = r; });
  return { send, received };
}

function model(emit: (req: Request, index: number) => AsyncIterable<ModelStreamFrame>) {
  const calls: Request[] = [];
  const modelPort: ModelPort = {
    canContinue: () => false,
    countInputTokensUpperBound: () => 4,
    stream(req) {
      const index = calls.push(req) - 1;
      return emit(req, index);
    },
  };
  return { calls, modelPort };
}

async function* done(text = "done"): AsyncIterable<ModelStreamFrame> {
  yield { type: "turn_start", frameSeq: 1 };
  yield { type: "text_delta", frameSeq: 2, text };
  yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn", usage };
}

async function* invoke(): AsyncIterable<ModelStreamFrame> {
  const call = { sourceIndex: 0, providerCallId: "tool-read" };
  yield { type: "turn_start", frameSeq: 1 };
  yield { type: "tool_call_start", frameSeq: 2, ...call, name: "read" };
  yield { type: "tool_call_delta", frameSeq: 3, ...call, argsFragment: "{}" };
  yield { type: "tool_call_end", frameSeq: 4, ...call };
  yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use", usage };
}

const backends = ["memory", "wrapped", "file"] as const;
async function withOwner(
  backend: typeof backends[number], run: EngineRunSpec,
  check: (peer: JournalPort, request: Request) => Promise<void>,
  options: { deadline?: boolean; afterTool?: boolean } = {},
) {
  const rootDir = backend === "file" ? await createTempDir("agent-spec") : undefined;
  const memory = new MemoryJournal();
  function connect(): JournalPort {
    if (rootDir) return new FileTransactionalJournal({ rootDir });
    return backend === "memory" ? memory : {
      isDurable: false, openRun: memory.openRun.bind(memory), snapshot: memory.snapshot.bind(memory),
      append: memory.append.bind(memory), read: memory.read.bind(memory), admitStart: memory.admitStart.bind(memory),
    };
  }
  const hold = signal(), started = signal();
  const owner = model(async function* (_, index) {
    if (options.afterTool && index === 0) return yield* invoke();
    started.send();
    await hold.received;
    yield* done("former");
  });
  const engine = createAgentEngine({
    journal: connect(), modelPort: owner.modelPort,
    defaultLimits: {
      maxSteps: 2, maxConcurrentTools: 1, maxInputQueueSize: 2,
      maxProgressBufferSize: 2, maxProgressEventBytes: 320, maxProgressBufferBytes: 480,
      ...(options.deadline ? { deadlineMs: 60_000 } : {}),
    },
  });
  try {
    await engine.open("run", run, "input");
    await started.received;
    await check(connect(), owner.calls.at(-1)!);
  } finally {
    hold.send();
    await vi.waitFor(() => expect(engine.getActiveDriverCount?.()).toBe(0), { timeout: 5000 });
  }
}

function reader(execute: EngineToolSpec["execute"]): EngineToolSpec {
  return { name: "read", effectClass: "pure_read", version: "1", schema: { type: "object" }, execute };
}

describe.each(backends)("accepted run specification on %s", backend => {
  it.each([false, true])("preserves the actual request and progress cap, deadline=%s", async deadline => {
    await withOwner(backend, spec, async (journal, first) => {
      const before = await journal.snapshot("run");
      expect(before?.persistedSpec?.limits).toMatchObject({
        maxSteps: 2, maxConcurrentTools: 1, maxInputQueueSize: 2,
        maxProgressBufferSize: 2, maxProgressEventBytes: 320, maxProgressBufferBytes: 480,
      });
      expect(before?.runDeadlineAtMs !== undefined).toBe(deadline);
      const ready = signal();
      const next = model(async function* () {
        await ready.received;
        yield* done("x".repeat(1000));
      });
      const engine = createAgentEngine({ journal, modelPort: next.modelPort,
        defaultLimits: { maxProgressEventBytes: 4096, maxInputQueueSize: 80 } });
      const h = await engine.resume("run", { limits: { maxProgressEventBytes: 1024, maxSteps: 100 } });
      const progress: string[] = [];
      const observed = (async () => {
        for await (const { event } of engine.observe(h)) {
          if (event.channel === "progress" && event.type === "text_delta") progress.push(event.text);
        }
      })();
      ready.send();
      const term = await h.waitForTerminal();
      await observed;
      expect(term.status).toBe("completed");
      expect(term.finalOutputText).toHaveLength(1000);
      expect(progress.map(text => text.length)).toEqual([320]);
      expect(next.calls).toHaveLength(1);
      for (const request of [first, next.calls[0]!]) {
        expect(request).toMatchObject({ target, systemPrompt: spec.systemPrompt, maxOutputTokens: 37,
          temperature: 0, stopSequences: ["stop"] });
        expect(JSON.stringify(request.messages)).toContain("original input");
      }
      expect((await journal.snapshot("run"))?.runDeadlineAtMs).toBe(before?.runDeadlineAtMs);
    }, { deadline });
  }, 20_000);

  it("keeps settled spend and outstanding reservations when given a fresh soft lease", async () => {
    const execute = vi.fn(async () => "ok");
    const tools = [reader(execute)];
    const budgetLease = new InMemoryBudgetLease({ maxTotalTokens: 85, hardBudget: true });
    await withOwner(backend, { ...spec, tools, governance: { budgetLease } }, async journal => {
      // The first attempt spent 10. The second and the requested next attempt each reserve 41.
      expect(budgetLease.snapshot()).toMatchObject({ consumedTokens: 10, reservedPendingTokens: 41 });
      const next = model(() => done());
      const engine = createAgentEngine({ journal, modelPort: next.modelPort });
      const h = await engine.resume("run", {
        tools, governance: { budgetLease: new InMemoryBudgetLease({ hardBudget: false }) },
      });
      expect(await h.waitForTerminal()).toMatchObject({ status: "limit_exceeded", error: { code: "budget_exceeded" } });
      expect(next.calls).toHaveLength(0);
      expect(execute).toHaveBeenCalledTimes(1);
    }, { afterTool: true });
  }, 20_000);

  it("retains an empty allowlist even when the new host grants the same tool", async () => {
    const execute = vi.fn(async () => "unauthorized");
    const tools = [reader(execute)];
    await withOwner(backend, { ...spec, tools, governance: { policyGate: new DefaultPolicyGate() } }, async journal => {
      const next = model((_, index) => index === 0 ? invoke() : done());
      const engine = createAgentEngine({ journal, modelPort: next.modelPort });
      const h = await engine.resume("run", { tools, governance: { policyGate: new DefaultPolicyGate({ allowedTools: ["read"] }) } });
      expect((await h.waitForTerminal()).settlements[0]?.status).toBe("denied");
      expect(execute).not.toHaveBeenCalled();
    });
  }, 20_000);
});

describe("binding implementations to an accepted specification", () => {
  it("rejects an opening with no target before taking the writer or issuing a model request", async () => {
    const journal = new MemoryJournal();
    await journal.openRun({ runId: "run", inputId: "input", writerEpoch: 1, payloadDigest: "legacy",
      initialEntries: [
        { kind: "fact", event: { channel: "fact", type: "run_opened", seq: 1, version: 1, runId: "run", inputId: "input" } },
        { kind: "canonical", item: { kind: "user_input", seq: 2, commandId: "input", parts: [{ type: "text", text: "go" }] } },
      ],
    });
    const next = model(() => done());
    const engine = createAgentEngine({ journal, modelPort: next.modelPort });
    await expect(engine.resume("run")).rejects.toThrow(/specification/);
    expect(next.calls).toHaveLength(0);
    expect((await journal.snapshot("run"))?.writerEpoch).toBe(1);
  });

  it.each(["missing", "wrong", "matching"])("checks %s external policy and budget bindings", async mode => {
    const gate = (authorityId: string): PolicyGate => ({
      authorityId, authorize: () => ({ decision: "allow", policyRev: "p1" }),
    });
    const execute = vi.fn(async () => "ok");
    const tools = [reader(execute)];
    const rebindId = mode === "matching" ? "accepted" : "other";
    class Restricted extends DefaultPolicyGate {
      override get authorityId() { return "accepted"; }
      denyStart() { return "closed"; }
    }
    const restricted = new Restricted({ allowedTools: ["read"], approvalRequiredTools: ["save"], terminateAfterTools: ["stop"] });
    for (const policyGate of [gate("accepted"), restricted]) await withOwner("memory", { ...spec, tools, governance: { policyGate } }, async journal => {
      if (policyGate === restricted) expect((await journal.snapshot("run"))?.persistedSpec).toMatchObject({
        policyAuthorityRequired: true, policyAuthorityId: "accepted", allowedTools: ["read"],
        approvalRequiredTools: ["save"], terminateAfterTools: ["stop"],
      });
      const next = model((_, index) => index === 0 ? invoke() : done());
      const engine = createAgentEngine({ journal, modelPort: next.modelPort });
      const supplied = mode === "matching" && policyGate === restricted ? policyGate : gate(rebindId);
      const handle = await engine.resume("run", { tools,
        ...(mode !== "missing" ? { governance: { policyGate: supplied } } : {}) });
      await handle.waitForTerminal();
      expect(execute).toHaveBeenCalledTimes(mode === "matching" && policyGate !== restricted ? 1 : 0);
      execute.mockClear();
    });
    const external = (authorityId: string): BudgetLease => ({
      authorityId,
      reserve: () => ({ granted: true, reservedTokens: 41 }),
      releaseUndelivered() {}, settle() {},
      snapshot: () => ({
        hardBudget: true, maxTotalTokens: 300, consumedTokens: 0, consumedCostMicros: 0,
        reservedPendingTokens: 41, reservedPendingCostMicros: 0,
      }),
    });
    await withOwner("memory", { ...spec, governance: { budgetLease: external("accepted") } }, async journal => {
      const next = model(() => done());
      const engine = createAgentEngine({ journal, modelPort: next.modelPort });
      const handle = await engine.resume("run", mode !== "missing"
        ? { governance: { budgetLease: external(rebindId) } } : undefined);
      const term = await handle.waitForTerminal();
      expect(term.status).toBe(mode === "matching" ? "completed" : "limit_exceeded");
      expect(next.calls).toHaveLength(mode === "matching" ? 1 : 0);
    });
  });

  it.each(["open", "one", "all", "ceiling", "foreground", "detached", "unbounded", "callback", "rebound"])(
    "keeps the accepted intersection on a cold claim (%s)", async mode => {
      const parentPolicyGate = mode === "unbounded" ? { authorityId: "live", authorize: () => ({ decision: "allow", policyRev: "1" } as const) }
        : new DefaultPolicyGate({ allowedTools: ["read", "other"] });
      const gate = new IntersectedSubRunPolicyGate({ parentPolicyGate,
        isParentRunToolRevoked: ["foreground", "detached", "callback", "rebound"].includes(mode) ? () => mode !== "rebound" : undefined });
      if (mode === "detached") gate.markDetached();
      if (mode === "one" || mode === "unbounded") gate.revokeTool("read");
      if (mode === "all") gate.revokeTool();
      if (mode === "ceiling") {
        gate.applyBackgroundCeiling(["other"]);
        gate.applyBackgroundCeiling(["read", "other"]);
      }
      const execute = vi.fn(async () => "ok");
      const policyGate = new IntersectedSubRunPolicyGate({ parentPolicyGate: gate });
      const tools = [reader(execute)];
      await withOwner("memory", { ...spec, tools, governance: { policyGate } }, async journal => {
        const peer = createAgentEngine({ journal, modelPort: model((_, index) => index ? done() : invoke()).modelPort });
        const supplied = mode === "unbounded" ? parentPolicyGate : ["callback", "rebound"].includes(mode) ? policyGate : undefined;
        const h = await peer.resume("run", { tools, ...(supplied && { governance: { policyGate: supplied } }) });
        const allowed = ["open", "detached", "rebound"].includes(mode);
        expect((await h.waitForTerminal()).settlements[0]?.status).toBe(allowed ? "ok" : "denied");
        expect(execute).toHaveBeenCalledTimes(Number(allowed));
      });
    },
  );

  it("requires the original approval rules on a cold claim even with a new host allowlist", async () => {
    const execute = vi.fn(async () => "should not run");
    const tools = [reader(execute)];
    const gate = new DefaultPolicyGate({ allowedTools: ["read"], approvalRequiredTools: ["read"] });
    await withOwner("memory", { ...spec, tools, governance: { policyGate: gate } }, async journal => {
      const next = model((_, index) => index === 0 ? invoke() : done());
      const peer = createAgentEngine({ journal, modelPort: next.modelPort });
      const handle = await peer.resume("run", { tools, governance: {
        policyGate: new DefaultPolicyGate({ allowedTools: ["read"] }),
      } });
      expect((await handle.waitForTerminal()).settlements[0]?.status).toBe("denied");
      expect(execute).not.toHaveBeenCalled();
    });
  });

  it("restores actual built-ins and rejects standalone nested execution", async () => {
    const execute = vi.fn(async () => "effect");
    const tools = [reader(execute)];
    const policyGate = new DefaultPolicyGate({ allowedTools: ["read", "run_tool_batch"] });
    const batch = createCodeModeOrchestrationStrategy({ policyGate, maxNestedCallsPerBatch: 3 });
    const search = createOnDemandToolSearchStrategy({ directExposureThreshold: 0, maxSearchResults: 2 });
    for (const toolVisibilityStrategy of [batch, search]) {
      await withOwner("memory", { ...spec, tools, toolVisibilityStrategy }, async journal => {
        const next = model(() => done());
        const engine = createAgentEngine({ journal, modelPort: next.modelPort });
        expect((await (await engine.resume("run", { tools })).waitForTerminal()).status).toBe("completed");
        const tool = next.calls[0]?.tools[0];
        if (toolVisibilityStrategy === batch) {
          expect(tool?.name).toBe("run_tool_batch");
          expect(tool?.schema.properties?.calls?.maxItems).toBe(3);
        } else {
          expect(tool?.name).toBe("tool_search");
          expect(tool?.schema.properties?.limit?.maximum).toBe(2);
        }
      });
    }
    const ordinary = { ...batch, planVisibleTools: () => ({ catalogRev: "plain", visibleTools: [] }) };
    expect(serializeRunSpecHeader({ ...spec, toolVisibilityStrategy: ordinary }).toolVisibility).toEqual({ id: batch.id });
    const plan = batch.planVisibleTools({ step: 1, catalogRev: "v1", target, catalog: tools, discoveredToolNames: new Set() });
    await plan.metaTools![0]!.execute({ calls: [{ name: "read", args: {} }] }, {
      runId: "r", writerEpoch: 1, callKey: "k", effectIdempotencyKey: "effect",
      dispatchPermit: "dummy", abortSignal: new AbortController().signal,
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("does not implicitly convert a child slice into a soft budget", async () => {
    const parent = new InMemoryBudgetLease({ hardBudget: false });
    const child = parent.deriveChildLease({ childRunId: "child", maxTotalTokens: 40 });
    expect(child.reserve({
      runId: "child", attemptId: "one", estimatedInputTokens: 4, effectiveMaxOutputTokens: 37, pricingKnown: false,
    })).toMatchObject({ granted: false, reason: "budget_exceeded" });
    expect(parent.snapshot().reservedPendingTokens).toBe(0);
  });

  it("retains the original parent, root and child slice across an independent claim", async () => {
    const journal = new MemoryJournal();
    const hold = signal(), childStarted = signal(), parentStarted = signal();
    const old = model(async function* (req) {
      (req.runId === "child" ? childStarted : parentStarted).send();
      await hold.received;
      yield* done();
    });
    const root = new InMemoryBudgetLease({ leaseId: "root", hardBudget: true, maxTotalTokens: 200 });
    const owner = createAgentEngine({ journal, modelPort: old.modelPort, defaultLimits: { maxSteps: 2 } });
    const parent = await owner.open("p", { ...spec, governance: { budgetLease: root } }, "parent");
    try {
      await parentStarted.received;
      await owner.spawnSubRun!("p", {
        runId: "child", input: "child", limits: { maxSteps: 50 }, budgetSlice: { maxTotalTokens: 50 },
      }, "child");
      await childStarted.received;
      expect((await journal.snapshot("child"))?.persistedSpec).toMatchObject({
        parentRunId: "p", subRunDepth: 1, maxOutputTokens: 37, limits: { maxSteps: 2 },
        budgetSpec: { rootLeaseId: "root", maxTotalTokens: 50 },
      });
      const next = model(() => done());
      const peer = createAgentEngine({ journal, modelPort: next.modelPort, defaultGovernance: { budgetLease: root } });
      const h = await peer.resume("child");
      expect((await h.waitForTerminal()).status).toBe("limit_exceeded");
      expect(next.calls).toHaveLength(0);
    } finally {
      hold.send();
      await parent.waitForTerminal();
    }
  });
});

