import { createTempDir } from "@zhixing-ai/test-utils";
import { expect, it, vi } from "vitest";
import {
  createAgentEngine, FileTransactionalJournal, MemoryJournal,
  type EngineToolSpec, type ModelPort, type ModelStreamFrame,
} from "../durable.js";

const target = { provider: "fixture", endpoint: "local", model: "m", authDomain: "test", protocol: "openai-responses" };
const base = { version: "1", schema: { type: "object" }, effectClass: "external", conflictDomain: "report" } as const;

function latch() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

function writer() {
  return { ...base, name: "write", execute: vi.fn(async () => {
    throw Object.assign(new Error("unknown outcome"), { writerStopped: true });
  }) };
}

function* call(name: string): Iterable<ModelStreamFrame> {
  const id = { sourceIndex: 0, providerCallId: "call" };
  yield { type: "tool_call_start", ...id, name };
  yield { type: "tool_call_delta", ...id, argsFragment: "{}" };
  yield { type: "tool_call_end", ...id };
  yield { type: "turn_end", stopReason: "tool_use" };
}

it.each(["hot", "restored", "fenced", "lost acknowledgement", "detached"])(
  "reuses the last slot without losing or rereading a sealed child (%s)", async mode => {
    const journal = mode === "hot" || mode === "detached"
      ? new FileTransactionalJournal({ rootDir: await createTempDir("membership") }) : new MemoryJournal();
    // Neither the old writer nor its observer can report a peer seal before the next spawn.
    vi.spyOn(journal, "peekRunVersionHint").mockResolvedValue(-1);
    const ready = latch(), finish = latch(), started = latch(), finishChild = latch(), finishSibling = latch();
    const write = writer(), tools = [write];
    const make = (remote: boolean) => {
      let first = true;
      const modelPort: ModelPort = {
        canContinue: () => false,
        async *stream({ runId }) {
          if (runId === "p") { ready.release(); await finish.promise; }
          if (runId === "s") await finishSibling.promise;
          if (runId === "c" && first) {
            first = false;
            if (!remote) { started.release(); await finishChild.promise; }
            return yield* call("write");
          }
          yield { type: "text_delta", text: "done" };
          yield { type: "turn_end", stopReason: "end_turn" };
        },
      };
      return createAgentEngine({ journal, modelPort, defaultTools: tools });
    };
    const local = make(false), peer = make(true);
    const parent = await local.open("p", { input: "root", target, tools, limits: { maxActiveSubRuns: 1 } }, "p");
    await ready.promise;
    const owner = mode === "restored" ? peer : local;
    const spawn = (runId: string) => owner.spawnSubRun!("p", { runId, input: runId }, runId);
    try {
      if (mode === "lost acknowledgement") {
        const commit = journal.commitMultiRun.bind(journal);
        vi.spyOn(journal, "commitMultiRun").mockImplementation(async ops => {
          await commit(ops);
          if (ops.some(op => op.create && op.runId === "c")) {
            await (await peer.resume("c")).waitForTerminal();
            throw new Error("lost creation acknowledgement");
          }
        });
      }
      const child = await local.spawnSubRun!("p", { runId: "c", input: "c" }, "c");
      if (mode === "lost acknowledgement") {
        expect(child.created).toBe(false);
      } else {
        await started.promise;
        if (mode === "detached") {
          const receipt = await peer.detachSubRun!({
            parentRunId: "p", childRunId: "c", transferId: "transfer", controllerId: "background",
          });
          expect(receipt.detached).toBe(true);
        }
        if (mode !== "fenced") finishChild.release();
      }
      const sealed = await (mode === "fenced" ? await peer.resume("c") : child).waitForTerminal();
      expect(sealed.status).toBe("uncertain");
      expect(sealed.unconfirmedEffects).toMatchObject([{ toolName: "write" }]);
      const root = mode === "restored" ? await peer.resume("p") : parent;
      const sibling = await spawn("s");
      if (mode === "fenced") {
        finishChild.release();
        expect(await child.waitForTerminal()).toEqual(sealed);
        await expect(spawn("blocked")).rejects.toMatchObject({ limitKind: "max_active_subruns", actualValue: 2 });
      }
      finishSibling.release();
      expect((await sibling.waitForTerminal()).status).toBe("completed");
      const reads = vi.spyOn(journal, "snapshot");
      const next = await spawn("t");
      expect(reads).not.toHaveBeenCalledWith("c");
      expect((await next.waitForTerminal()).status).toBe("completed");
      reads.mockClear();
      if (mode === "restored") await owner.submit(root, "stop", { type: "cancel" });
      finish.release();
      const terminal = await root.waitForTerminal();
      expect(reads).not.toHaveBeenCalledWith("c");
      expect(terminal.status).toBe(mode === "detached" ? "completed" : "uncertain");
      expect(terminal.cancelAccepted).toBe(mode === "restored");
      expect(terminal.unconfirmedEffects).toEqual(mode === "detached" ? [] : sealed.unconfirmedEffects);
      expect((await root.getSnapshot())?.terminal).toEqual(terminal);
      expect(write.execute).toHaveBeenCalledOnce();
    } finally { finishChild.release(); finishSibling.release(); finish.release(); }
  }, 15_000,
);

it("merges the same write reported by delegate settlement and child teardown once", async () => {
  const journal = new MemoryJournal(), write = writer();
  const delegate: EngineToolSpec = {
    ...base, name: "delegate", executionMode: "foreground",
    async execute() { return { kind: "delegate", input: "report", allowedTools: ["write"] }; },
  };
  const seen = new Set<string>();
  const engine = createAgentEngine({ journal, modelPort: {
    canContinue: () => false,
    async *stream({ runId }) {
      if (!seen.has(runId)) {
        seen.add(runId);
        return yield* call(runId === "p" ? "delegate" : "write");
      }
      yield { type: "text_delta", text: "done" };
      yield { type: "turn_end", stopReason: "end_turn" };
    },
  } });
  const parent = await engine.open("p", { input: "go", target, tools: [delegate, write] }, "p");
  const terminal = await parent.waitForTerminal();
  const spawn = (await parent.getSnapshot())!.facts.find(f => f.type === "subrun_spawned")!;
  const child = (await journal.snapshot(spawn.childRunId))!.terminal!;
  expect(child.unconfirmedEffects).toMatchObject([{ toolName: "write" }]);
  expect(terminal.settlements).toMatchObject([{ callKey: spawn.parentCallKey, status: "uncertain" }]);
  expect(terminal.status).toBe("uncertain");
  expect(terminal.unconfirmedEffects).toEqual(child.unconfirmedEffects);
  expect(write.execute).toHaveBeenCalledOnce();
});
