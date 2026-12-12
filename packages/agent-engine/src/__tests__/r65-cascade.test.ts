import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { createTempDir } from "@zhixing-ai/test-utils";
import { expect, it, vi } from "vitest";
import {
  createAgentEngine, DefaultPolicyGate, FileTransactionalJournal, RunTreeCoordinator, StaleWriterEpochError,
  type EngineToolSpec, type ModelPort, type ModelStreamFrame,
} from "../durable.js";

const target = { provider: "fixture", endpoint: "local", authDomain: "test", protocol: "openai-responses", model: "m" };
const transfer = { parentRunId: "p", childRunId: "c", transferId: "transfer", controllerId: "background" };

function latch() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

function* calls(names: string[]): Iterable<ModelStreamFrame> {
  for (const [sourceIndex, name] of names.entries()) {
    const id = { sourceIndex, providerCallId: "call-" + name };
    yield { type: "tool_call_start", ...id, name };
    yield { type: "tool_call_delta", ...id, argsFragment: "{}" };
    yield { type: "tool_call_end", ...id };
  }
  yield { type: "turn_end", stopReason: "tool_use" };
}

async function fixture(park: boolean) {
  const rootDir = await createTempDir("cascade");
  const journal = new FileTransactionalJournal({ rootDir });
  const parentReady = latch(), childReady = latch(), finishParent = latch(), finishChild = latch();
  const ran: string[] = [];
  const allowedTools = ["pause", "read", "revoked"];
  const policyGate = new DefaultPolicyGate({ allowedTools, approvalRequiredTools: ["pause"] });
  const tools: EngineToolSpec[] = allowedTools.map(name => ({
    name, version: "1", effectClass: "pure_read", schema: { type: "object" },
    async execute() { ran.push(name); return "ok"; },
  }));
  let firstChild = true;
  const modelPort: ModelPort = {
    canContinue: () => false,
    async *stream({ runId, abortSignal }) {
      if (runId === "p") {
        parentReady.release();
        await finishParent.promise;
        if (park) return yield* calls(["pause"]);
      } else if (firstChild) {
        firstChild = false;
        childReady.release();
        abortSignal.addEventListener("abort", finishChild.release, { once: true });
        await finishChild.promise;
        if (!abortSignal.aborted) return yield* calls(["read", "revoked"]);
      }
      yield { type: "text_delta", text: "done" };
      yield { type: "turn_end", stopReason: "end_turn" };
    },
  };
  const engine = createAgentEngine({ journal, modelPort, autoResumeParked: false });
  const parent = await engine.open("p", { target, tools, governance: { policyGate }, input: "start" }, "p-in");
  await parentReady.promise;
  const child = await engine.spawnSubRun!("p", { runId: "c", input: "child" }, "c-in");
  await childReady.promise;
  return {
    rootDir, journal, modelPort, engine, parent, child, ran, policyGate, finishParent, finishChild,
    cleanup() { finishParent.release(); finishChild.release(); },
  };
}

it("a parked parent with a stale local link cannot cancel a child already detached by another process", async () => {
  const f = await fixture(true);
  const poll = vi.spyOn(f.journal, "peekRunVersionHint").mockResolvedValue(0);
  try {
    f.finishParent.release();
    await vi.waitFor(async () => {
      expect((await f.journal.snapshot("p"))?.parked).toBe(true);
      expect(f.engine.getActiveDriverCount!()).toBe(1);
    }, { timeout: 5000 });
    const dist = pathToFileURL(resolve(import.meta.dirname, "../../dist/durable.js")).href;
    const script = `
      import { createAgentEngine, FileTransactionalJournal } from ${JSON.stringify(dist)};
      const journal = new FileTransactionalJournal({ rootDir: process.argv[1] });
      const peer = createAgentEngine({ journal, modelPort: { canContinue: () => false, async *stream() {} } });
      const receipt = await peer.detachSubRun(${JSON.stringify(transfer)});
      if (!receipt.detached) throw Error(JSON.stringify(receipt));
    `;
    await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, f.rootDir],
      { windowsHide: true, timeout: 8000 });
    await f.engine.submit("p", "stop", { type: "cancel" });
    const parent = await f.engine.resume("p");
    expect((await parent.waitForTerminal()).status).toBe("cancelled");
    expect((await f.journal.snapshot("c"))?.cancelAccepted).toBe(false);
    f.policyGate.revokeTool("revoked");
    poll.mockRestore();
    f.finishChild.release();
    const result = await f.child.waitForTerminal();
    expect(result.status).toBe("completed");
    expect(result.settlements.map(s => s.status)).toEqual(["ok", "denied"]);
    expect(f.ran).toEqual(["read"]);
  } finally { poll.mockRestore(); f.cleanup(); }
}, 20000);

it.each(["detach", "lost-ack"])("arbitrates foreground teardown at the joint commit (%s)", async mode => {
  const f = await fixture(false);
  const peer = createAgentEngine({ journal: new FileTransactionalJournal({ rootDir: f.rootDir }), modelPort: f.modelPort });
  const commit = f.journal.commitMultiRun.bind(f.journal);
  let attempts = 0;
  const spy = vi.spyOn(f.journal, "commitMultiRun").mockImplementation(async ops => {
    const cascade = ops.find(op => op.runId === "c" && op.entries.some(e => e.kind === "fact" && e.event.type === "cancel_accepted"));
    if (!cascade) return commit(ops);
    attempts++;
    if (mode === "detach" && attempts === 1) await peer.detachSubRun!(transfer);
    await commit(ops);
    if (mode === "lost-ack") throw new Error("lost cancellation acknowledgement");
  });
  try {
    const tree = new RunTreeCoordinator(f.journal);
    await expect(tree.cancelForegroundChild("p", "c", "expired writer", 0)).rejects.toBeInstanceOf(StaleWriterEpochError);
    f.finishParent.release();
    const parent = await f.parent.waitForTerminal();
    expect(parent.status).toBe("completed");
    expect(attempts).toBe(1);
    const child = (await f.journal.snapshot("c"))!;
    const accepted = child.facts.filter(fact => fact.type === "cancel_accepted");
    if (mode === "detach") {
      expect(accepted).toHaveLength(0);
      expect(child.detachedTransferIds).toContain(transfer.transferId);
      f.finishChild.release();
      expect((await f.child.waitForTerminal()).status).toBe("completed");
    } else {
      expect(accepted).toHaveLength(1);
      expect((await f.journal.getCommandReceipt("c", accepted[0]!.commandId))?.receipt)
        .toMatchObject({ status: "consumed", acceptedSeq: accepted[0]!.seq });
      expect((await f.child.waitForTerminal()).status).toBe("cancelled");
      expect((await peer.detachSubRun!(transfer)).detached).toBe(false);
    }
  } finally { spy.mockRestore(); f.cleanup(); }
}, 15000);

it("resolves a lost creation acknowledgement and pairs a hot transfer before the child finishes", async () => {
  const rootDir = await createTempDir("delegate-transfer");
  const journal = new FileTransactionalJournal({ rootDir });
  const started = latch(), finishChild = latch();
  const sent = new Set<string>();
  const modelPort: ModelPort = {
    canContinue: () => false,
    async *stream({ runId }) {
      if (runId !== "p") {
        started.release();
        await finishChild.promise;
      } else if (!sent.has(runId)) {
        sent.add(runId);
        return yield* calls(["delegate"]);
      }
      yield { type: "text_delta", text: "done" };
      yield { type: "turn_end", stopReason: "end_turn" };
    },
  };
  const delegate = vi.fn(async () => ({ kind: "delegate" as const, input: "work", allowedTools: [] }));
  const tools: EngineToolSpec[] = [{
    name: "delegate", version: "1", executionMode: "foreground", effectClass: "pure_read",
    schema: { type: "object" }, execute: delegate,
  }];
  const commit = journal.commitMultiRun.bind(journal);
  let creations = 0;
  const spy = vi.spyOn(journal, "commitMultiRun").mockImplementation(async ops => {
    await commit(ops);
    if (ops.some(op => op.create && op.entries.some(e => e.kind === "fact" && e.event.type === "run_opened"))) {
      creations++;
      throw new Error("lost create acknowledgement");
    }
  });
  const engine = createAgentEngine({ journal, modelPort });
  const parent = await engine.open("p", { target, input: "delegate", tools }, "p-in");
  try {
    await started.promise;
    const spawns = (await journal.snapshot("p"))!.facts.filter(f => f.type === "subrun_spawned");
    expect(spawns).toHaveLength(1);
    const { parentCallKey, childRunId, childInputId } = spawns[0]!;
    expect(parentCallKey).toBeTruthy();
    expect((await journal.snapshot(childRunId))?.openInputId).toBe(childInputId);
    const peer = createAgentEngine({ journal: new FileTransactionalJournal({ rootDir }), modelPort });
    expect((await peer.detachSubRun!({ ...transfer, childRunId })).detached).toBe(true);
    const terminal = await parent.waitForTerminal();
    expect(terminal.status).toBe("completed");
    expect(terminal.settlements).toHaveLength(1);
    expect(terminal.settlements[0]).toMatchObject({ callKey: parentCallKey, status: "ok" });
    expect(JSON.stringify(terminal.settlements[0]!.content)).toContain("detached");
    expect(delegate).toHaveBeenCalledOnce();
    expect(creations).toBe(1);
    expect(await journal.snapshot(childRunId)).toMatchObject({ closed: false, cancelAccepted: false });
    finishChild.release();
    await vi.waitFor(async () => {
      expect((await journal.snapshot(childRunId))?.terminal?.status).toBe("completed");
    }, { timeout: 5000 });
  } finally { spy.mockRestore(); finishChild.release(); }
}, 20000);
