import { createTempDir } from "@zhixing-ai/test-utils";
import { expect, it, vi } from "vitest";
import {
  createAgentEngine, FileTransactionalJournal, IdempotencyConflictError, MemoryJournal,
  type EngineToolSpec, type JournalPort, type ModelPort, type PolicyGate,
} from "../durable.js";
import { scheduleDeadline } from "../run-limits.js";

const spec = { target: { provider: "test", endpoint: "local", model: "m", authDomain: "test",
  protocol: "openai-responses" }, input: "go" };
const days30 = 30 * 86_400_000;
const note = { type: "append_input", parts: [{ type: "text", text: "note" }] } as const;
const approve = { type: "approval_decision", requestId: "ticket", approved: true } as const;
const poll = { timeout: 4000, interval: 10 };

function signal() {
  let release!: () => void;
  return { promise: new Promise<void>(resolve => { release = resolve; }), release };
}

function fixture(journal: JournalPort) {
  const epochs: number[] = [];
  const parentReady = signal(), releaseParent = signal();
  let turns = 0;
  const modelPort: ModelPort = {
    canContinue: () => false,
    async *stream({ runId }) {
      if (runId === "parent") {
        parentReady.release();
        await releaseParent.promise;
      } else if (!turns++) {
        const id = { sourceIndex: 0, providerCallId: "save-1" };
        yield { type: "tool_call_start", ...id, name: "save" };
        yield { type: "tool_call_delta", ...id, argsFragment: "{}" };
        yield { type: "tool_call_end", ...id };
        yield { type: "turn_end", stopReason: "tool_use" };
        return;
      }
      yield { type: "text_delta", text: "done" };
      yield { type: "turn_end", stopReason: "end_turn" };
    },
  };
  const policyGate: PolicyGate = {
    authorityId: "rules",
    authorize: c => ({ decision: "require_approval", policyRev: "1", ticket: {
      requestId: "ticket", argsDigest: c.argsDigest, effectClass: c.effectClass,
      toolName: c.toolName, toolVersion: c.toolVersion, targetResources: c.targetResources,
      deadlineMs: Date.now() + days30, requiresCrossRestartDurability: false,
    } }),
    reauthorizeOnAcquire: () => ({ decision: "allow", policyRev: "1" }),
  };
  const tools: EngineToolSpec[] = [{
    name: "save", version: "1", schema: { type: "object" }, effectClass: "external",
    async execute(_, ctx) { epochs.push(ctx.writerEpoch); return "saved"; },
  }];
  const bindings = { tools, governance: { policyGate } };
  const options = { modelPort, journal, autoResumeParked: false };
  const owner = createAgentEngine(options), peer = createAgentEngine(options);
  const waiting = () => vi.waitFor(async () => {
    expect((await journal.snapshot("r"))?.facts.some(f => f.type === "run_parked")).toBe(true);
  }, poll);
  return { owner, peer, bindings, epochs, parentReady, releaseParent, waiting };
}

it("holds input admission open through child teardown and seals each committed command exactly once", async () => {
  const memory = new MemoryJournal();
  const draining = signal(), release = signal();
  const journal: JournalPort = {
    isDurable: false, openRun: memory.openRun.bind(memory), append: memory.append.bind(memory),
    read: memory.read.bind(memory), snapshot: memory.snapshot.bind(memory), admitStart: memory.admitStart.bind(memory),
    async commitMultiRun(ops) {
      if (ops.some(op => op.runId === "r" && op.entries.some(e => e.kind === "fact" && e.event.type === "cancel_accepted"))) {
        draining.release();
        await release.promise;
      }
      return memory.commitMultiRun(ops);
    },
  };
  const { owner, peer, bindings, parentReady, releaseParent, waiting } = fixture(journal);
  const parent = await owner.open("parent", { ...spec, ...bindings, limits: { maxInputQueueSize: 2 } }, "p");
  try {
    await parentReady.promise;
    await owner.spawnSubRun!("parent", { runId: "r", input: "child" }, "r");
    await waiting();
    await owner.submit(parent, "stop", { type: "cancel" });
    await draining.promise;
    const first = await owner.submit(parent, "a", note);
    expect(first.status).toBe("accepted_in_run");
    expect(await peer.submit("parent", "a", note)).toEqual(first);
    await expect(peer.submit("parent", "a", { ...note, type: "steer" })).rejects.toBeInstanceOf(IdempotencyConflictError);
    expect((await owner.submit("parent", "second-stop", { type: "cancel" })).status).toBe("run_closed");
    await expect(peer.submit("parent", "second-stop", note)).rejects.toBeInstanceOf(IdempotencyConflictError);
    expect((await peer.submit("parent", "second-stop", { type: "cancel" })).status).toBe("run_closed");
    expect((await peer.submit("parent", "b", { ...note, type: "steer" })).status).toBe("accepted_in_run");
    await expect(owner.submit(parent, "overflow", note)).rejects.toThrow(/capacity/);
    for (const side of [owner, peer]) {
      expect((await side.submit("parent", "again", { type: "cancel" })).status).toBe("run_closed");
    }
    expect((await parent.getSnapshot())?.closed).toBe(false);
    release.release();
    const terminal = await parent.waitForTerminal();
    expect(terminal.status).toBe("cancelled");
    expect(terminal.unconsumedInputs.map(i => i.commandId)).toEqual(["a", "b"]);
    expect((await owner.submit(parent, "a", note)).status).toBe("sealed_unconsumed");
    expect((await peer.submit("parent", "after", note)).status).toBe("run_closed");
  } finally { release.release(); releaseParent.release(); }
});

it.each(["memory", "file"])("rejects lossy approval edits before consuming a command id (%s)", async mode => {
  const journal = mode === "file"
    ? new FileTransactionalJournal({ rootDir: await createTempDir("approval-edit") }) : new MemoryJournal();
  const { owner, peer, bindings, epochs, waiting } = fixture(journal);
  const save = vi.spyOn(bindings.tools[0]!, "execute");
  const run = await owner.open("r", { ...spec, ...bindings }, "i");
  try {
    await waiting();
    const before = (await journal.snapshot("r"))!.version;
    for (const invalid of [null, [], { nested: [undefined] }, { amount: Infinity }, { when: new Date(0) }]) {
      const editedArgs = invalid as Record<string, unknown>;
      await expect(peer.submit("r", "edit", { ...approve, editedArgs })).rejects.toThrow(/JSON object/);
    }
    expect((await journal.snapshot("r"))!.version).toBe(before);
    expect(epochs).toEqual([]);
    const editedArgs = { path: "edited", flags: [false, null, { n: 3 }] };
    await peer.submit("r", "edit", { ...approve, editedArgs });
    const result = await (await peer.resume("r", bindings)).waitForTerminal();
    expect(await run.waitForTerminal()).toEqual(result);
    expect(result.settlements.map(entry => entry.status)).toEqual(["ok"]);
    expect(save).toHaveBeenCalledOnce();
    expect(save.mock.calls[0]![0]).toEqual(editedArgs);
  } finally { await owner.submit("r", "cleanup", { type: "cancel" }); }
}, 15000);

it.each(["local", "memory", "file"])("admits from the live epoch, retires old waits and consumes one approval (%s)", async mode => {
  const journal = mode === "file"
    ? new FileTransactionalJournal({ rootDir: await createTempDir("control-handoff") }) : new MemoryJournal();
  const { owner, peer, bindings, epochs, waiting } = fixture(journal);
  const original = await owner.open("r", { ...spec, ...bindings, limits: { deadlineMs: days30 } }, "i");
  const first = original.waitForTerminal();
  void first.catch(() => undefined);
  await waiting();
  const current = mode === "local" ? owner : peer;
  try {
    await current.resume("r", mode === "local" ? { writerEpoch: 2 } : bindings);
    if (mode !== "local") {
      await vi.waitFor(() => {
        expect(owner.getActiveDriverCount!()).toBe(0);
        expect(peer.getActiveDriverCount!()).toBe(0);
      }, poll);
      expect((await current.scanRunnable()).runIds).toEqual([]);
      expect((await current.scanRunnable(Date.now() + days30)).runIds).toEqual(["r"]);
    }
    await current.submit("r", "yes", approve);
    if (mode !== "local") {
      expect((await current.scanRunnable()).runIds).toEqual(["r"]);
      const result = await (await current.resume("r", bindings)).waitForTerminal();
      expect(await first).toEqual(result);
    }
    expect((await first).status).toBe("completed");
    expect(epochs).toEqual([mode === "local" ? 2 : 3]);
    expect((await current.submit("r", "yes", approve)).status).toBe("consumed");
    expect(await journal.listUnverifiedWritersInDomain("*")).toEqual([]);
    expect((await current.scanRunnable()).runIds).toEqual([]);
  } finally { await current.submit("r", "cleanup", { type: "cancel" }); }
}, 15_000);

it.each(["owner", "peer", "owner-implicit", "peer-implicit"])("does not retain old authority after a narrower claim (%s)", async side => {
  const journal = new MemoryJournal();
  const { owner, peer, bindings, epochs, waiting } = fixture(journal);
  const original = await owner.open("r", { ...spec, ...bindings }, "i");
  const first = original.waitForTerminal();
  await waiting();
  const current = side.startsWith("owner") ? owner : peer;
  const binding = { tools: [], governance: { policyGate: {
    authorityId: "rules", authorize: () => ({ decision: "deny" as const, policyRev: "2", reason: "closed" }),
  } } };
  const next = await current.resume("r", { ...(!side.endsWith("implicit") && { writerEpoch: 2 }), ...binding });
  await vi.waitFor(async () => {
    const state = await next.getSnapshot();
    expect(Boolean(state?.closed || state?.parked)).toBe(true);
  }, poll);
  if (!(await next.getSnapshot())?.closed) {
    await current.submit("r", "yes", approve);
    await current.resume("r", binding);
  }
  expect(await first).toEqual(await next.waitForTerminal());
  expect(epochs).toEqual([]);
});

it.each([false, true])("persists tightened absolute deadlines even with a narrow journal (wrapper=%s)", async wrap => {
  const storage = new MemoryJournal();
  const journal: JournalPort = wrap ? {
    isDurable: false, openRun: storage.openRun.bind(storage), append: storage.append.bind(storage),
    snapshot: storage.snapshot.bind(storage), read: storage.read.bind(storage), admitStart: storage.admitStart.bind(storage),
    claimRun: (id, epoch, claim) => storage.claimRun(id, epoch, claim),
  } : storage;
  const { owner, peer, bindings, epochs, waiting } = fixture(journal);
  await owner.open("r", { ...spec, ...bindings, limits: { deadlineMs: 60000 } }, "i");
  await waiting();
  const cutoff = Date.now();
  const rebound = await peer.resume("r", { ...bindings, limits: { deadlineMs: 8000 } });
  await vi.waitFor(async () => { expect((await journal.snapshot("r"))?.parked).toBe(true); }, poll);
  const deadline = (await journal.snapshot("r"))!.runDeadlineAtMs!;
  expect(deadline - cutoff).toBeGreaterThanOrEqual(8000);
  expect(deadline - cutoff).toBeLessThan(9000);
  expect((await peer.scanRunnable(deadline - 1)).runIds).toEqual([]);
  expect((await peer.scanRunnable(deadline)).runIds).toEqual(["r"]);
  await peer.submit("r", "cancel", { type: "cancel" });
  const end = await peer.resume("r", bindings);
  expect(await rebound.waitForTerminal()).toEqual(await end.waitForTerminal());
  expect(epochs).toEqual([]);
});

it("a remote parent revocation releases an unanswered local approval without claiming the child's command id", async () => {
  const journal = new MemoryJournal();
  const { owner, peer, bindings, parentReady, releaseParent, epochs, waiting } = fixture(journal);
  const parent = await owner.open("parent", { ...spec, ...bindings }, "p");
  try {
    await parentReady.promise;
    const child = await owner.spawnSubRun!("parent", { runId: "r", input: "child" }, "child");
    await waiting();
    const revoke = { type: "revoke_permission", toolName: "save" } as const;
    const receipt = await peer.submit("parent", "stop", revoke);
    expect(await owner.submit(parent, "stop", revoke)).toEqual(receipt);
    const terminal = await child.waitForTerminal();
    expect(terminal.settlements).toMatchObject([{ status: "denied", notStartedReason: "permission_revoked" }]);
    expect(epochs).toEqual([]);
    expect((await child.getSnapshot())?.facts.filter(f => f.type === "permission_revoked")).toHaveLength(1);
    expect((await journal.read("r")).some(r => r.entry.kind === "command_receipt" && r.entry.commandId === "stop")).toBe(false);
  } finally { releaseParent.release(); await parent.waitForTerminal(); }
});

it("rejects self-declared parent membership before either public opening path publishes anything", async () => {
  const journal = new MemoryJournal();
  const { owner } = fixture(journal);
  const forged = { ...spec, parentRunId: "parent", subRunDepth: 1 };
  await expect(owner.open("child", forged, "child")).rejects.toThrow(/spawnSubRun/);
  await expect(owner.run(forged)).rejects.toThrow(/spawnSubRun/);
  expect(journal.retainedRunCount).toBe(0);
});

it("rechecks a 30-day absolute deadline and cancels the current segment", () => {
  vi.useFakeTimers();
  try {
    const fire = vi.fn();
    const at = Date.now() + days30;
    scheduleDeadline(at, fire);
    const cancel = scheduleDeadline(at, fire);
    vi.advanceTimersByTime(days30 - 1);
    expect(fire).not.toHaveBeenCalled();
    cancel();
    vi.advanceTimersByTime(1);
    expect(fire).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});
