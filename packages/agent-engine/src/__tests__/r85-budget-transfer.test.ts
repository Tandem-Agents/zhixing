import { createTempDir } from "@zhixing-ai/test-utils";
import { expect, it } from "vitest";
import {
  createAgentEngine, FileTransactionalJournal, InMemoryBudgetLease, rootBudgetCoordStreamId,
  type EngineToolSpec, type JournalPort, type ModelPort,
} from "../durable.js";

const target = { provider: "fixture", endpoint: "local", model: "m", authDomain: "fixture", protocol: "openai-responses" };
const usage = { totalInputTokens: 3, uncachedInputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0,
  outputTokens: 2, authoritative: true };
const spec = { target, input: "go", maxOutputTokens: 2 };

function gate() {
  let ready!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { ready = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { entered, release, pause() { ready(); return wait; } };
}

it.each(["recheck", "collision"])("uses the original payer and exact transfer identity (%s)", async mode => {
  const rootDir = await createTempDir("transfer-payer");
  const journal = new FileTransactionalJournal({ rootDir });
  const budgetLease = new InMemoryBudgetLease({ leaseId: "pool", maxTotalTokens: 500 });
  const gates: Record<string, ReturnType<typeof gate>> = { p: gate(), c: gate(), g: gate() };
  const modelPort: ModelPort = {
    canContinue: () => false,
    async countInputTokensUpperBound({ runId }) { await gates[runId]!.pause(); return 3; },
    async *stream() { yield { type: "turn_end", stopReason: "end_turn", usage }; },
  };
  const owner = createAgentEngine({ journal, modelPort });
  const peer = createAgentEngine({ journal: new FileTransactionalJournal({ rootDir }), modelPort });
  const parent = await owner.open("p", { ...spec, governance: { budgetLease } }, "p");
  const spawn = (parentId: string, runId: string) =>
    owner.spawnSubRun!(parentId, { runId, input: runId, budgetSlice: { maxTotalTokens: 100 } }, runId);
  const first = { parentRunId: "c", childRunId: "g", controllerId: "job", transferId: "",
    backgroundLimits: { maxTotalTokens: 60 } };
  const next = { parentRunId: "p", childRunId: "c", controllerId: "job", transferId: "",
    backgroundLimits: { maxTotalTokens: 100 } };
  try {
    await gates.p!.entered;
    const child = await spawn("p", "c");
    await gates.c!.entered;
    const grandchild = await spawn("c", "g");
    await gates.g!.entered;
    const receipt = await owner.detachSubRun!(first);
    expect(receipt).toMatchObject({ detached: true, transferredTokens: 60 });
    if (mode === "collision") {
      await expect(peer.detachSubRun!(next)).rejects.toMatchObject({ code: "idempotency_conflict" });
    }
    const second = await owner.detachSubRun!({ ...next, transferId: "other" });
    expect(second).toMatchObject({ detached: true, transferredTokens: 40 });
    for (const engine of [peer, owner]) expect(await engine.detachSubRun!(first)).toEqual(receipt);
    await expect(peer.detachSubRun!({ ...first, controllerId: "changed" })).rejects.toMatchObject({ code: "idempotency_conflict" });
    expect(budgetLease.snapshot().transferredOutTokens).toBe(100);
    for (const handle of [child, grandchild, parent]) {
      gates[handle.runId]!.release();
      expect((await handle.waitForTerminal()).status).toBe("completed");
    }
  } finally { for (const g of Object.values(gates)) g.release(); }
}, 18_000);

it.each([false, true])("retains the original charge across promotion and takeover (paid=%s)", async paid => {
  const rootDir = await createTempDir("charge-cut");
  const journal = new FileTransactionalJournal({ rootDir });
  const parentGate = gate(), childGate = gate();
  const budgetLease = new InMemoryBudgetLease({ leaseId: "pool", maxTotalTokens: 500 });
  const tools: EngineToolSpec[] = [{ name: "read", effectClass: "pure_read", schema: { type: "object" },
    async execute() { return "ok"; } }];
  let held = false;
  const append = journal.append.bind(journal);
  journal.append = async (...args) => {
    const result = await append(...args);
    if (!held && args[0] === "c" && args[3].some(entry => entry.kind === "in_flight_turn" && entry.state &&
        Boolean(entry.state.budgetSettled) === paid)) {
      held = true;
      await childGate.pause();
    }
    return result;
  };
  const calls: string[] = [];
  const engine = (store: JournalPort, original: boolean) => createAgentEngine({
    journal: store, defaultTools: tools, modelPort: {
      canContinue: () => false,
      async countInputTokensUpperBound({ runId }) { if (runId === "p") await parentGate.pause(); return 3; },
      async *stream({ runId }) {
        calls.push(runId);
        if (runId === "c" && original) {
          const key = { sourceIndex: 0, providerCallId: "read" };
          yield { type: "tool_call_start", ...key, name: "read" };
          yield { type: "tool_call_delta", ...key, argsFragment: "{}" };
          yield { type: "tool_call_end", ...key };
          yield { type: "turn_end", stopReason: "tool_use", usage };
        } else yield { type: "turn_end", stopReason: "end_turn", usage };
      },
    },
  });
  const owner = engine(journal, true);
  const peer = engine(new FileTransactionalJournal({ rootDir }), false);
  const parent = await owner.open("p", { ...spec, tools, governance: { budgetLease } }, "p");
  try {
    await parentGate.entered;
    const child = await owner.spawnSubRun!("p", { runId: "c", input: "c", budgetSlice: { maxTotalTokens: 10 } }, "c");
    await childGate.entered;
    const old = Object.values((await child.getSnapshot())!.budgetIntents!)[0]!;
    expect(old.status).toBe(paid ? "settled" : "reserved");
    const receipt = await peer.detachSubRun!({ parentRunId: "p", childRunId: "c", controllerId: "job", transferId: "move" });
    expect(receipt.transferredTokens).toBe(5);
    const resumed = await peer.resume("c", { tools });
    const result = await resumed.waitForTerminal();
    expect(result.status).toBe("completed");
    expect(result.settlements.map(s => s.status)).toEqual(["ok"]);
    expect(calls).toEqual(["c", "c"]);
    const state = (await journal.snapshot({ coordinationId: rootBudgetCoordStreamId("pool") }))!.coordinationState!;
    const attempts = state.attempts as Record<string, { scopeIds: string[]; actualTokens?: number }>;
    expect(Object.values(attempts).map(a => a.actualTokens)).toEqual([5, 5]);
    expect(attempts[old.attemptId]?.scopeIds).toEqual(["pool", JSON.stringify(["pool", "run:c"])]);
    const current = Object.entries(attempts).find(([id]) => id !== old.attemptId)![1];
    expect(current.scopeIds).toEqual(["pool", JSON.stringify(["pool", null, "detached:c"])]);
    childGate.release();
    expect(await child.waitForTerminal()).toEqual(result);
    parentGate.release();
    await parent.waitForTerminal();
  } finally { childGate.release(); parentGate.release(); }
}, 18_000);

it.each([5, 8])("transfers only the unused part of a slice while the child is reporting %i", async reported => {
  const rootDir = await createTempDir("live-transfer");
  const parentGate = gate(), childGate = gate();
  const budgetLease = new InMemoryBudgetLease({ leaseId: "pool", maxTotalTokens: 10 });
  const modelPort: ModelPort = {
    canContinue: () => false,
    async countInputTokensUpperBound({ runId }) { if (runId === "p") await parentGate.pause(); return 3; },
    async *stream() {
      yield { type: "turn_end", stopReason: "end_turn", usage: {
        ...usage, totalInputTokens: reported - 2, cacheReadTokens: reported - 5,
      } };
      await childGate.pause();
    },
  };
  const open = () => createAgentEngine({ journal: new FileTransactionalJournal({ rootDir }), modelPort });
  const owner = open();
  const parent = await owner.open("p", { ...spec, governance: { budgetLease } }, "p");
  try {
    await parentGate.entered;
    const child = await owner.spawnSubRun!("p", { runId: "c", input: "c", budgetSlice: { maxTotalTokens: 10 } }, "c");
    await childGate.entered;
    const transfer = { parentRunId: "p", childRunId: "c", controllerId: "job", transferId: "move" };
    const receipt = await open().detachSubRun!(transfer);
    expect(receipt).toMatchObject({ detached: true, transferredTokens: 10 - reported });
    expect(await open().detachSubRun!(transfer)).toEqual(receipt);
    await owner.submit("p", "stop", { type: "cancel" });
    childGate.release();
    expect((await child.waitForTerminal()).status).toBe("completed");
  } finally {
    childGate.release();
    parentGate.release();
    await parent.waitForTerminal();
  }
}, 12_000);
