import { createTempDir } from "@zhixing-ai/test-utils";
import { describe, expect, it, vi } from "vitest";
import {
  createAgentEngine, FileTransactionalJournal, MemoryJournal, ResourceLockCoordinator,
  type EngineToolSpec, type JournalPort, type ModelPort,
} from "../durable.js";
import { acquireExecution, ExecutionSlotLimiter } from "../resource-lock.js";

const target = { provider: "test", endpoint: "local", model: "test", protocol: "openai-responses", authDomain: "test" };
const gate = () => {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
};
function driver(journal: JournalPort, lockCoordinator?: ResourceLockCoordinator) {
  const seen = new Set<string>();
  const modelPort: ModelPort = {
    canContinue: () => false,
    async *stream({ runId }) {
      if (seen.has(runId)) {
        yield { type: "text_delta", text: "done" };
        yield { type: "turn_end", stopReason: "end_turn" };
        return;
      }
      seen.add(runId);
      const call = { sourceIndex: 0, providerCallId: "call" };
      yield { type: "tool_call_start", ...call, name: "work" };
      yield { type: "tool_call_delta", ...call, argsFragment: "{}" };
      yield { type: "tool_call_end", ...call };
      yield { type: "turn_end", stopReason: "tool_use" };
    },
  };
  return createAgentEngine({ journal, modelPort, lockCoordinator, autoResumeParked: false });
}

const tool = { name: "work", schema: { type: "object" }, version: "1", effectClass: "external",
  conflictDomain: "report", resolveResources: () => ["report:A"] } as const;
const allow = { decision: "allow", policyRev: "1" } as const;

describe("authority-scoped execution segments", () => {
  it("binds an explicit host lock before the default driver's first use and rejects competing local bindings", async () => {
    const journal = new MemoryJournal(), locks = new ResourceLockCoordinator();
    const engine = driver(journal);
    driver(journal, locks);
    expect(() => driver(journal, new ResourceLockCoordinator())).toThrow(/another resource lock coordinator/);
    const entered = gate(), done = gate();
    const active = await engine.open("test", { target, input: "go", tools: [
      { ...tool, async execute() { entered.release(); await done.wait; return "ok"; } },
    ] }, "test");
    await entered.wait;
    try { expect(locks.activeHoldCount).toBe(1); }
    finally { done.release(); }
    await active.waitForTerminal();
    expect(locks.activeHoldCount).toBe(0);
  });

  it("propagates a late local stop to a different file driver without changing the uncertain terminal", async () => {
    const rootDir = await createTempDir("r67-late");
    const old = new FileTransactionalJournal({ rootDir }), peer = new FileTransactionalJournal({ rootDir });
    const finish = gate();
    const first = await driver(old).open("old", {
      input: "go", target, tools: [{ ...tool, timeoutMs: 20, async execute() { await finish.wait; return "ok"; } }],
    }, "old");
    const terminal = await first.waitForTerminal();
    expect(terminal.status).toBe("uncertain");
    const attempted = gate();
    let started = false;
    const second = await driver(peer, new ResourceLockCoordinator()).open("peer", {
      input: "go", target, limits: { deadlineMs: 5000 },
      tools: [{ ...tool, async execute() { started = true; return "ok"; } }],
      governance: { policyGate: { authorize() { attempted.release(); return allow; } } },
    }, "peer");
    try {
      await attempted.wait;
      expect(await peer.listUnverifiedWritersInDomain("report")).toHaveLength(1);
      expect(started).toBe(false);
    } finally { finish.release(); }
    expect((await second.waitForTerminal()).settlements[0]?.status).toBe("ok");
    expect(started).toBe(true);
    expect(await peer.listUnverifiedWritersInDomain("report")).toHaveLength(0);
    expect((await peer.snapshot("old"))?.terminal).toEqual(terminal);
  }, 12000);

  it.each(["memory", "anonymous", "file"])("serializes from reauthorization, leaving other keys available (%s)", async backend => {
    const rootDir = backend === "file" ? await createTempDir("r67-keys") : undefined;
    const memory = new MemoryJournal();
    const shared = backend === "anonymous" ? new Proxy(memory, {
      get: (base, key) => key === "authorityId" ? undefined : Reflect.get(base, key),
    }) : memory;
    const peer = () => driver(rootDir ? new FileTransactionalJournal({ rootDir }) : shared);
    const entered = gate(), resume = gate(), attempted = gate();
    const trace: string[] = [];
    async function open(id: string, resource: string, effectClass: EngineToolSpec["effectClass"]) {
      return peer().open(id, {
        target, input: "go", limits: { deadlineMs: 6000 },
        tools: [{ ...tool, effectClass, resolveResources: () => [resource],
          async execute() { trace.push("work " + id); return "ok"; } }],
        governance: { policyGate: {
          authorize: () => { if (id === "reader") attempted.release(); return allow; },
          async reauthorizeOnAcquire() {
            trace.push("gate " + id);
            if (id === "writer") { entered.release(); await resume.wait; }
            return allow;
          },
        } },
      }, id);
    }
    const first = await open("writer", "report:A", "external");
    await entered.wait;
    const second = await open("reader", "report:A", "pure_read");
    try {
      await attempted.wait;
      const unrelated = await open("other", "report:B", "external");
      expect((await unrelated.waitForTerminal()).status).toBe("completed");
      expect(trace).toEqual(["gate writer", "gate other", "work other"]);
    } finally { resume.release(); }
    await Promise.all([first.waitForTerminal(), second.waitForTerminal()]);
    expect(trace.slice(-3)).toEqual(["work writer", "gate reader", "work reader"]);
  }, 12000);

  it("checks the live segment and the unresolved writer independently across a claim", async () => {
    const rootDir = await createTempDir("r67-generation");
    const a = new FileTransactionalJournal({ rootDir }), b = new FileTransactionalJournal({ rootDir });
    for (const runId of ["old", "new"]) await a.openRun({ runId, writerEpoch: 1, inputId: runId, payloadDigest: runId });
    const old = { kind: "tool", toolName: "work", runId: "old", callKey: "k", writerEpoch: 1,
      resources: { mode: "write", keys: ["report:A"], conflictDomain: "report" } } as const;
    const other = { ...old, runId: "new" };
    const held = await a.tryAcquireExecutionSlot(old);
    expect(held).toBeDefined();
    expect(await b.tryAcquireExecutionSlot(other)).toBeUndefined();
    await a.append("old", 0, 1, [{
      kind: "dispatch_intent", callKey: "k", toolName: "work", effectClass: "external",
      effectIdempotencyKey: "effect", argsDigest: "{}", conflictDomain: "report", targetResources: ["report:A"],
      writerLiveness: "alive", effectOutcome: "pending", dispatchPermit: "old-permit",
    }]);
    await b.claimRun("old", 2);
    const replay = { ...old, writerEpoch: 2, resources: { ...old.resources,
      replay: { writerEpoch: 1, effectIdempotencyKey: "effect" } } };
    expect(await b.tryAcquireExecutionSlot(replay)).toBeUndefined();
    await held!();
    expect(await b.tryAcquireExecutionSlot(other)).toBeUndefined();
    expect(await b.tryAcquireExecutionSlot({ ...replay, runId: "new", writerEpoch: 1 })).toBeUndefined();
    const own = await b.tryAcquireExecutionSlot(replay);
    expect(own).toBeDefined();
    await own!();
    await a.append("old", (await a.snapshot("old"))!.version, 2, [
      { kind: "writer_state_update", callKey: "k", writerLiveness: "terminated_verified" },
    ]);
    const fresh = await b.tryAcquireExecutionSlot(other);
    expect(fresh).toBeDefined();
    await fresh!();
  });

  it("borrows one parent slot but still protects the leaf's actual keys", async () => {
    const rootDir = await createTempDir("r67-nested");
    const journal = new FileTransactionalJournal({ rootDir });
    const peer = new FileTransactionalJournal({ rootDir });
    for (const runId of ["p", "r"]) await journal.openRun({ runId, writerEpoch: 1, inputId: runId, payloadDigest: runId,
      persistedSpec: { target, limits: { maxConcurrentTools: 1 } } });
    const options = { runId: "p", toolName: "work", writerEpoch: 1, conflictDomain: "report",
      tryAcquireExecutionSlot: journal.tryAcquireExecutionSlot.bind(journal) };
    const locks = new ResourceLockCoordinator(), signal = new AbortController().signal;
    const parent = await acquireExecution(locks, ["report:A"], "read", signal, { ...options, callKey: "parent" });
    const child = await acquireExecution(locks, ["report:B"], "read", signal, {
      ...options, callKey: "child", parentLease: parent.lease,
    });
    const take = (mode: "read" | "write") => peer.tryAcquireExecutionSlot({
      kind: "tool", runId: "r", callKey: "other", toolName: "work", writerEpoch: 1,
      resources: { mode, keys: ["report:B"], conflictDomain: "report" },
    });
    expect(await take("write")).toBeUndefined();
    const concurrentRead = await take("read");
    expect(concurrentRead).toBeDefined();
    await concurrentRead!();
    child.lease.release();
    await child.releaseSlot();
    const writer = await take("write");
    expect(writer).toBeDefined();
    await writer!();
    parent.lease.release();
    await parent.releaseSlot();
  });

  it("returns local resources on cancellation and retires a late authority grant", async () => {
    const probe = gate(), complete = gate(), abort = new AbortController();
    const locks = new ResourceLockCoordinator(), slots = new ExecutionSlotLimiter(1);
    const release = vi.fn(async () => {});
    const result = acquireExecution(locks, ["report:A"], "write", abort.signal, {
      slots, runId: "a", callKey: "w", writerEpoch: 1, toolName: "work", conflictDomain: "report",
      async tryAcquireExecutionSlot() { probe.release(); await complete.wait; return release; },
    });
    await probe.wait;
    abort.abort();
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
    expect([slots.activeSlots, locks.activeHoldCount]).toEqual([0, 0]);
    complete.release();
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
  });
});
