import { createTempDir } from "@zhixing-ai/test-utils";
import { describe, expect, it, vi } from "vitest";
import {
  createAgentEngine, DefaultPolicyGate, FileTransactionalJournal, MemoryJournal, ResourceLockCoordinator,
  type EngineToolSpec, type JournalPort, type ModelPort, type RunHandle,
} from "../durable.js";

const target = { provider: "fixture", endpoint: "local", authDomain: "test", protocol: "openai-responses", model: "test" };
const wait = { timeout: 5000, interval: 10 };

function latch() {
  let release!: () => void;
  const promise = new Promise<void>(r => { release = r; });
  return { release, promise };
}

async function fixture(journal?: JournalPort, maxConcurrentTools?: number, nested = false) {
  const hold = latch(), finishParent = latch();
  const seen = new Set<string>(), started: string[] = [];
  const lockCoordinator = new ResourceLockCoordinator();
  const acquire = vi.spyOn(lockCoordinator, "acquire");
  let active = 0, peak = 0;
  const tools: EngineToolSpec[] = [{
    name: "read", version: "1", effectClass: "pure_read", schema: { type: "object" },
    async execute(_, ctx) {
      started.push(ctx.runId);
      peak = Math.max(++active, peak);
      await hold.promise;
      active--;
      return "read";
    },
  }];
  if (nested) tools.push({
    name: "outer", version: "1", effectClass: "pure_read", schema: { type: "object" },
    async execute(_, ctx) {
      const results = await Promise.all([ctx.invokeNestedTool!("read", {}), ctx.invokeNestedTool!("read", {})]);
      return results.map(x => x.status).join(",");
    },
  });
  const modelPort: ModelPort = {
    canContinue: () => false,
    async *stream({ runId }) {
      if (seen.has(runId)) {
        if (runId === "p") await finishParent.promise;
        yield { type: "text_delta", text: "done" };
        yield { type: "turn_end", stopReason: "end_turn" };
        return;
      }
      seen.add(runId);
      const call = { sourceIndex: 0, providerCallId: "read-" + runId };
      yield { type: "tool_call_start", ...call, name: nested && runId === "p" ? "outer" : "read" };
      yield { type: "tool_call_delta", ...call, argsFragment: "{}" };
      yield { type: "tool_call_end", ...call };
      yield { type: "turn_end", stopReason: "tool_use" };
    },
  };
  const engine = createAgentEngine({ journal, modelPort, lockCoordinator, autoResumeParked: false });
  const parent = await engine.open("p", {
    target, tools, input: "parent", ...(maxConcurrentTools !== undefined ? { limits: { maxConcurrentTools } } : {}),
  }, "parent");
  const ready = (attempts: number, running: number) => vi.waitFor(() => {
    expect(acquire.mock.calls.filter(c => c[3]?.execution).length).toBeGreaterThanOrEqual(attempts);
    expect(active).toBe(running);
  }, wait);
  async function finish(children: RunHandle[]) {
    hold.release();
    for (const child of children) expect((await child.waitForTerminal()).status).toBe("completed");
    finishParent.release();
    expect((await parent.waitForTerminal()).status).toBe("completed");
    return peak;
  }
  return {
    engine, modelPort, tools, started, finish, ready,
    cleanup() { hold.release(); finishParent.release(); acquire.mockRestore(); },
  };
}

describe("execution slots for a foreground run tree", () => {
  it.each(["private", "memory", "file", "default", "nested"])("shares the root ceiling on %s", async mode => {
    const journal = mode === "file" ? new FileTransactionalJournal({ rootDir: await createTempDir("root-slots") })
      : mode === "private" ? undefined : new MemoryJournal();
    const limit = mode === "default" ? 4 : 1;
    const f = await fixture(journal, mode === "default" ? undefined : limit, mode === "nested");
    try {
      await f.ready(1, 1);
      const children: RunHandle[] = [];
      for (let i = 0; i < limit; i++) {
        children.push(await f.engine.spawnSubRun!("p", { runId: "c" + i, input: "child" }, "child" + i));
      }
      await f.ready((mode === "nested" ? 3 : 1) + limit, limit);
      expect(await f.finish(children)).toBe(limit);
      expect(f.started).toHaveLength((mode === "nested" ? 2 : 1) + limit);
    } finally { f.cleanup(); }
  }, 15000);

  it("enforces a tighter subtree quota while siblings and independent roots proceed", async () => {
    const f = await fixture(new MemoryJournal(), 3);
    try {
      await f.ready(1, 1);
      const c = await f.engine.spawnSubRun!("p", { runId: "c", input: "c", limits: { maxConcurrentTools: 1 } }, "c");
      await f.ready(2, 2);
      const g = await f.engine.spawnSubRun!("c", { runId: "g", input: "g", limits: { maxConcurrentTools: 9 } }, "g");
      await f.ready(3, 2);
      const sibling = await f.engine.spawnSubRun!("p", { runId: "s", input: "s" }, "s");
      const root = await f.engine.open("other", { target, input: "other", tools: f.tools }, "other");
      await f.ready(5, 4);
      expect(f.started).not.toContain("g");
      await f.engine.submit("g", "cancel", { type: "cancel" });
      expect((await g.waitForTerminal()).status).toBe("cancelled");
      expect(await f.finish([c, sibling, root])).toBe(4);
      expect(f.started).not.toContain("g");
    } finally { f.cleanup(); }
  }, 15000);

  it("rejoins the live root on a cold approval claim and wakes the waiting subtree on detach", async () => {
    const rootDir = await createTempDir("root-slots");
    const journal = new FileTransactionalJournal({ rootDir });
    const f = await fixture(journal, 1);
    try {
      await f.ready(1, 1);
      const policyGate = new DefaultPolicyGate({ allowedTools: ["read"], approvalRequiredTools: ["read"] });
      await f.engine.spawnSubRun!("p", { runId: "c", input: "child", policyGate }, "child");
      await vi.waitFor(async () => {
        expect((await journal.snapshot("c"))?.parked).toBe(true);
        expect(f.engine.getActiveDriverCount?.()).toBe(1);
      }, wait);
      const approval = (await journal.snapshot("c"))!.facts.find(fact => fact.type === "approval_requested");
      const locks = new ResourceLockCoordinator();
      const acquire = vi.spyOn(locks, "acquire");
      const peer = createAgentEngine({
        journal: new FileTransactionalJournal({ rootDir }), modelPort: f.modelPort,
        lockCoordinator: locks, autoResumeParked: false,
      });
      await peer.submit("c", "approve", { type: "approval_decision", requestId: approval!.ticket.requestId, approved: true });
      const resumed = await peer.resume("c", { tools: f.tools, governance: { policyGate } });
      await vi.waitFor(() => expect(acquire.mock.calls.find(c => c[3]?.execution)?.[3]?.execution?.slots.activeSlots).toBe(0), wait);
      acquire.mockRestore();
      expect(f.started).toEqual(["p"]);
      expect((await f.engine.detachSubRun!({
        parentRunId: "p", childRunId: "c", transferId: "transfer", controllerId: "background",
      })).detached).toBe(true);
      await vi.waitFor(() => expect(f.started).toEqual(["p", "c"]), wait);
      expect(await f.finish([resumed])).toBe(2);
    } finally { f.cleanup(); }
  }, 20000);
});
