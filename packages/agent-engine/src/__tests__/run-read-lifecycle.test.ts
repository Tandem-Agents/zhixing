import { readdir, stat, utimes } from "node:fs/promises";
import { join } from "node:path";
import { createTempDir } from "@zhixing-ai/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { acquireCrossProcessFileLock, createAgentEngine, FileTransactionalJournal, MemoryJournal, type ModelPort, type RunTerminal } from "../durable.js";

const spec = {
  target: { provider: "local", model: "m", authDomain: "local", endpoint: "local", protocol: "openai-responses" },
  input: "go",
};

function gate() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}

// Hold the actual file operation, not the port response or the writer's transaction.
const hooks = vi.hoisted(() => ({ delay: undefined as ((path: string, kind: "hint" | "snapshot" | "slot") => Promise<void>) | undefined }));
vi.mock("node:fs/promises", async original => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    async stat(...args: Parameters<typeof fs.stat>) {
      await hooks.delay?.(String(args[0]), "hint");
      return fs.stat(...args);
    },
    async unlink(...args: Parameters<typeof fs.unlink>) {
      await hooks.delay?.(String(args[0]), "slot");
      return fs.unlink(...args);
    },
    async readdir(...args: Parameters<typeof fs.readdir>) {
      await hooks.delay?.(String(args[0]), "snapshot");
      return fs.readdir(...args);
    },
  };
});
afterEach(() => { hooks.delay = undefined; });

function pause(kind: "hint" | "snapshot" | "slot", fail = false) {
  const entered = gate(), finish = gate();
  let released = false;
  function arm() {
    const part = { hint: "/runs/", snapshot: "/final/", slot: "/executions/" }[kind];
    hooks.delay = async (file, op) => {
      if (op !== kind || !file.replaceAll("\\", "/").includes(part)) return;
      hooks.delay = undefined;
      entered.release();
      await finish.ready;
      if (fail) throw Object.assign(new Error("late control read"), { code: "EIO" });
    };
  }
  const early: string[] = [];
  function check(label: string, work: Promise<RunTerminal | undefined>) {
    return work.finally(() => { if (!released) early.push(label); });
  }
  return { arm, early, check, entered: entered.ready, release() { released = true; finish.release(); } };
}

it.each(["hint", "wrapped", "cancel", "late failure", "admission"])(
  "seals before an outstanding file read, hands back the run after it (%s)", async cut => {
    const rootDir = await createTempDir("handoff");
    const journal = new FileTransactionalJournal({ rootDir });
    const peerJournal = new FileTransactionalJournal({ rootDir });
    const begin = gate(), admitted = gate();
    const cancel = cut === "cancel" || cut === "late failure";
    const hold = pause(cancel || cut === "admission" ? "snapshot" : "hint", cut === "late failure");
    if (cut === "admission") {
      const admit = journal.admitStart.bind(journal);
      journal.admitStart = async (request, start) => {
        await admit(request, start);
        if (request.runId === "r") { admitted.release(); await hold.entered; }
      };
    }
    const calls: string[] = [];
    const modelPort: ModelPort = { canContinue: () => false, async *stream({ runId }) {
      calls.push(runId);
      if (runId === "r") {
        await begin.ready;
        if (cut === "admission") { await admitted.ready; hold.arm(); }
      }
      yield { type: "text_delta", text: "done" };
      if (runId === "r" && cut !== "admission") {
        const hint = journal.peekRunVersionHint.bind(journal);
        vi.spyOn(journal, "peekRunVersionHint").mockImplementationOnce(id => {
          hold.arm();
          if (cancel) return Promise.resolve(undefined);
          const read = hint(id);
          return cut === "wrapped" ? read.then(() => new Promise<number>(() => {})) : read;
        });
      }
      yield { type: "turn_end", stopReason: "end_turn" };
    } };
    const engine = createAgentEngine({ journal, modelPort });
    const peer = createAgentEngine({ journal: peerJournal, modelPort });
    const handle = await engine.open("r", spec, "i");
    const observe = async (reader: typeof engine, stop: boolean) => {
      let result: RunTerminal | undefined;
      for await (const { event } of reader.observe(handle)) {
        if (event.type === "run_terminal") { result = event.terminal; if (stop) break; }
      }
      return result;
    };
    const pending = [hold.check("wait", handle.waitForTerminal()), hold.check("break", observe(engine, true)),
      hold.check("end", observe(engine, false))];
    try {
      begin.release();
      await hold.entered;
      if (cancel) await engine.submit(handle, "stop", { type: "cancel" });
      await vi.waitFor(async () => expect((await peerJournal.snapshot("r"))?.terminal?.status)
        .toBe(cancel ? "cancelled" : "completed"), { timeout: 2500 });
      const sealed = (await peerJournal.snapshot("r"))!.terminal;
      pending.push(hold.check("reopen", (await engine.open("r", spec, "i")).waitForTerminal()),
        hold.check("resume", (await peer.resume("r")).waitForTerminal()), hold.check("replay", observe(peer, true)));
      const forwarded = createAgentEngine({ modelPort, journal: {
        isDurable: true, openRun: peerJournal.openRun.bind(peerJournal), append: peerJournal.append.bind(peerJournal),
        read: peerJournal.read.bind(peerJournal), snapshot: peerJournal.snapshot.bind(peerJournal),
      } });
      pending.push(hold.check("forwarded", observe(forwarded, true)));
      // An unrelated run on the same journal can still finish.
      expect((await (await engine.open("other", spec, "i")).waitForTerminal()).status).toBe("completed");
      if (cut === "wrapped") {
        const other = createAgentEngine({ journal: new MemoryJournal(), modelPort: {
          canContinue: () => false, async *stream() { yield { type: "turn_end", stopReason: "end_turn" }; },
        } });
        expect((await (await other.open("r", spec, "i")).waitForTerminal()).status).toBe("completed");
      }
      expect(hold.early).toEqual([]);
      hold.release();
      expect(await Promise.all(pending)).toEqual(pending.map(() => sealed));
      expect(calls).toEqual(["r", "other"]);
    } finally { begin.release(); hold.release(); await Promise.allSettled(pending); }
  },
);

it("hands back a foreground tree only after the sealed child's file read", async () => {
  const journal = new FileTransactionalJournal({ rootDir: await createTempDir("tree-handoff") });
  const parentStarted = gate(), finishParent = gate(), hold = pause("hint");
  const engine = createAgentEngine({ journal, modelPort: {
    canContinue: () => false,
    async *stream({ runId }) {
      if (runId === "parent") { parentStarted.release(); await finishParent.ready; }
      yield { type: "text_delta", text: "done" };
      if (runId === "child") hold.arm();
      yield { type: "turn_end", stopReason: "end_turn" };
    },
  } });
  const parent = await engine.open("parent", spec, "i");
  const delivered = hold.check("parent", parent.waitForTerminal());
  try {
    await parentStarted.ready;
    const child = await engine.spawnSubRun!("parent", { runId: "child", input: "go" }, "i");
    await hold.entered;
    await vi.waitFor(async () => expect((await child.getSnapshot())?.terminal?.status).toBe("completed"), { timeout: 2500 });
    finishParent.release();
    await vi.waitFor(async () => expect((await parent.getSnapshot())?.terminal?.status).toBe("completed"), { timeout: 2500 });
    expect((await (await engine.open("independent", spec, "i")).waitForTerminal()).status).toBe("completed");
    expect(hold.early).toEqual([]);
    hold.release();
    expect(await delivered).toEqual((await parent.getSnapshot())?.terminal);
    expect((await child.waitForTerminal()).status).toBe("completed");
  } finally { hold.release(); finishParent.release(); await delivered; }
});

it("a suspended third-party version hint cannot hide a peer seal", async () => {
  const journal = new MemoryJournal();
  const entered = gate(), done = gate(), waiting = gate(), delayed = gate();
  const modelPort: ModelPort = { canContinue: () => false, async *stream() {
    entered.release(); await done.ready;
    yield { type: "turn_end", stopReason: "end_turn" };
  } };
  const owner = createAgentEngine({ journal, modelPort });
  const peer = createAgentEngine({ journal, modelPort });
  const run = await owner.open("r", spec, "i");
  await entered.ready;
  vi.spyOn(journal, "peekRunVersionHint").mockImplementation(async () => {
    waiting.release(); await delayed.ready; return undefined;
  });
  const replay = (async () => {
    for await (const { event } of peer.observe(run)) if (event.type === "run_terminal") return event.terminal;
  })();
  try {
    await waiting.ready;
    done.release();
    const sealed = await run.waitForTerminal();
    let reported: RunTerminal | undefined;
    void replay.then(terminal => { reported = terminal; });
    await vi.waitFor(() => expect(reported).toEqual(sealed));
  } finally { delayed.release(); done.release(); await replay; }
});

it("returns a cancelled grant before its acknowledgement and joins its physical withdrawal", async () => {
  const rootDir = await createTempDir("grant-handoff");
  const journal = new FileTransactionalJournal({ rootDir });
  const granted = gate(), ack = gate(), hold = pause("slot");
  const acquire = journal.tryAcquireExecutionSlot.bind(journal);
  journal.tryAcquireExecutionSlot = async request => {
    const grant = await acquire(request);
    if (grant) { hold.arm(); granted.release(); await ack.ready; }
    return grant;
  };
  const execute = vi.fn(async () => "unused");
  const engine = createAgentEngine({ journal, modelPort: {
    canContinue: () => false, async *stream() {
      const call = { sourceIndex: 0, providerCallId: "read" };
      yield { type: "tool_call_start", ...call, name: "read" };
      yield { type: "tool_call_delta", ...call, argsFragment: "{}" };
      yield { type: "tool_call_end", ...call };
      yield { type: "turn_end", stopReason: "tool_use" };
    },
  } });
  const handle = await engine.open("r", { ...spec, tools: [
    { name: "read", version: "1", effectClass: "pure_read", schema: { type: "object" }, execute },
  ] }, "i");
  const terminal = hold.check("wait", handle.waitForTerminal());
  try {
    await granted.ready;
    await engine.submit(handle, "stop", { type: "cancel" });
    await hold.entered;
    await vi.waitFor(async () => expect((await handle.getSnapshot())?.terminal?.status).toBe("cancelled"), { timeout: 2500 });
    expect(hold.early).toEqual([]);
    hold.release();
    expect((await terminal)?.status).toBe("cancelled");
    expect(await readdir(join(rootDir, "executions"))).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
  } finally { hold.release(); ack.release(); await terminal; }
});

it("keeps live owners without refreshing a path that can change hands", async () => {
  const file = join(await createTempDir("lock-handoff"), "owner.lock");
  const options = { staleLockAgeMs: 100, lockAcquireTimeoutMs: 150 };
  const owner = await acquireCrossProcessFileLock(file, options);
  try {
    await utimes(file, new Date(0), new Date(0));
    await new Promise(resolve => setTimeout(resolve, 320));
    await expect(acquireCrossProcessFileLock(file, options)).rejects.toThrow(/Timed out/);
    expect((await stat(file)).mtimeMs).toBe(0);
  } finally { await owner.release(); }
  await (await acquireCrossProcessFileLock(file)).release();
});
