import { createTempDir } from "@zhixing-ai/test-utils";
import { expect, it } from "vitest";
import {
  createAgentEngine, FileTransactionalJournal, InMemoryBudgetLease, MemoryJournal,
  rootBudgetCoordStreamId, SharedBudgetLineageCoordinator, type JournalPort, type ModelPort,
} from "../durable.js";

const target = { provider: "fixture", endpoint: "local", protocol: "openai-responses", authDomain: "test", model: "m" };
const usage = { totalInputTokens: 3, uncachedInputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0,
  outputTokens: 2, costMicros: 5, authoritative: true };
const spec = { target, input: "work", maxOutputTokens: 2, pricing: {
  inputPerMillionMicros: 1e6, outputPerMillionMicros: 1e6,
  cacheReadPerMillionMicros: 1e6, cacheWritePerMillionMicros: 1e6,
} };

function barrier() {
  let release!: () => void, enter!: () => void;
  const ready = new Promise<void>(resolve => { enter = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { ready, release, block() { enter(); return wait; } };
}

function engine(journal: JournalPort, sent: string[] = [], gates: Record<string, ReturnType<typeof barrier>> = {}) {
  const modelPort: ModelPort = {
    canContinue: () => false,
    async countInputTokensUpperBound({ runId }) { await gates[runId]?.block(); return 3; },
    async *stream({ runId }) {
      sent.push(runId);
      yield { type: "turn_end", stopReason: "end_turn", usage };
    },
  };
  return createAgentEngine({ journal, modelPort });
}

for (const metric of ["maxTotalTokens", "maxCostMicros"] as const) {
  it.each([false, true])(`keeps the root named run:team separate from team (${metric}, hard=%s)`, async hardBudget => {
    const journal = new MemoryJournal(), sent: string[] = [], p = barrier();
    const owner = engine(journal, sent, { p });
    const account = new InMemoryBudgetLease({ leaseId: "run:team", hardBudget, [metric]: 7 });
    const parent = await owner.open("p", { ...spec, governance: { budgetLease: account } }, "p");
    const expected = hardBudget ? "limit_exceeded" : "completed";
    try {
      await p.ready;
      const team = await owner.spawnSubRun!("p", { runId: "team", input: "go", budgetSlice: { [metric]: 10 } }, "t");
      expect((await team.waitForTerminal()).status).toBe("completed");
      const sibling = await owner.spawnSubRun!("p", { runId: "other", input: "go" }, "s");
      expect((await sibling.waitForTerminal()).status).toBe(expected);
    } finally { p.release(); }
    expect((await parent.waitForTerminal()).status).toBe(expected);
    const budgetLease = new InMemoryBudgetLease({ leaseId: "run:team", hardBudget: false });
    const next = await engine(journal, sent).open("next", { ...spec, governance: { budgetLease } }, "next");
    expect((await next.waitForTerminal()).status).toBe(expected);
    expect(sent).toEqual(hardBudget ? ["team"] : ["team", "other", "p", "next"]);
  });

  it(`folds only the charged path across anonymous runs with repeated names (${metric})`, async () => {
    const journal = new MemoryJournal();
    const root = () => new InMemoryBudgetLease({ leaseId: "run:x", [metric]: 15 });
    const branch = (id: string) => root().deriveChildLease({ childRunId: id, [metric]: 10 });
    const leaf = (id: string) => branch(id).deriveChildLease({ childRunId: "x", [metric]: 5 });
    const run = async (budgetLease: InMemoryBudgetLease) =>
      (await engine(journal).run({ ...spec, governance: { budgetLease } })).status;
    expect(await run(leaf("x"))).toBe("completed");
    expect(await run(leaf("x"))).toBe("limit_exceeded");
    expect(await run(branch("x"))).toBe("completed");
    expect(await run(leaf("y"))).toBe("completed");
    expect(await run(root())).toBe("limit_exceeded");
    expect(journal.retainedRunCount).toBe(0);
  });
}

it("does not share cold leases between paths with the same delimiter spelling", async () => {
  const journal = new MemoryJournal(), coordinator = new SharedBudgetLineageCoordinator(journal);
  const root = new InMemoryBudgetLease({ leaseId: "detached:team", hardBudget: false });
  const flat = root.deriveChildLease({ childRunId: "a>run:b", maxTotalTokens: 5 });
  const deep = root.deriveChildLease({ childRunId: "a" }).deriveChildLease({ childRunId: "b", maxTotalTokens: 10 });
  const owner = engine(journal);
  for (const [runId, budgetLease] of [["first", flat], ["second", deep]] as const) {
    const run = await owner.open(runId, { ...spec, governance: { budgetLease } }, runId);
    expect((await run.waitForTerminal()).status).toBe("completed");
    const cold = await coordinator.hydrateRunBudgetLease({ runId, snap: (await journal.snapshot(runId))! });
    expect(cold.budgetLease.snapshot()).toMatchObject({ consumedTokens: 5, maxTotalTokens: runId === "first" ? 5 : 10 });
  }
});

it("keeps an already paid transfer separate from a root named detached:team across engines", async () => {
  const rootDir = await createTempDir("transfer-scope");
  const store = () => new FileTransactionalJournal({ rootDir });
  const sent: string[] = [], p = barrier(), team = barrier();
  const owner = engine(store(), sent, { p, team }), peer = engine(store(), sent);
  const account = new InMemoryBudgetLease({ leaseId: "detached:team", maxTotalTokens: 15 });
  const parent = await owner.open("p", { ...spec, governance: { budgetLease: account } }, "p");
  try {
    await p.ready;
    const child = await owner.spawnSubRun!("p", { runId: "team", input: "go", budgetSlice: { maxTotalTokens: 10 } }, "t");
    await team.ready;
    const request = { parentRunId: "p", childRunId: "team", transferId: "move", controllerId: "worker" };
    const moved = await peer.detachSubRun!(request);
    expect(moved).toMatchObject({ detached: true, transferredTokens: 10 });
    expect(await owner.detachSubRun!(request)).toEqual(moved);
    const cold = await engine(store(), sent).resume("team");
    expect((await cold.waitForTerminal()).status).toBe("completed");
    team.release();
    expect((await child.waitForTerminal()).status).toBe("completed");
  } finally { team.release(); p.release(); }
  expect((await parent.waitForTerminal()).status).toBe("completed");
  const budgetLease = new InMemoryBudgetLease({ leaseId: account.leaseId, hardBudget: false });
  const next = await peer.open("next", { ...spec, governance: { budgetLease } }, "next");
  expect((await next.waitForTerminal()).status).toBe("limit_exceeded");
  expect(sent).toEqual(["team", "p"]);
}, 18_000);

it("keeps a legacy slice's tighter limit and outstanding reservation on its original path", async () => {
  const journal = new MemoryJournal();
  const root = { scopeId: "pool", hardBudget: false };
  const branch = { scopeId: "run:a", hardBudget: false };
  const leaf = { scopeId: "run:x", hardBudget: true, maxTotalTokens: 8 };
  const lineageScopes = [root, branch, leaf];
  await journal.openRun({ runId: "old", inputId: "old", payloadDigest: "old", writerEpoch: 1,
    persistedSpec: { target, budgetSpec: { rootLeaseId: "pool", hardBudget: true, lineageScopes } } });
  const stream = { coordinationId: rootBudgetCoordStreamId("pool") };
  await journal.openRun({ runId: stream, inputId: "coord", payloadDigest: "coord", writerEpoch: 1 });
  await journal.append(stream, 0, 1, [{ kind: "coordination_state", doc: {
    schemaVersion: 1, rootLeaseId: "pool", scopeCaps: { pool: root, "run:a": branch, "run:x": leaf },
    runs: { old: { runId: "old", childRunIds: [], lineageScopes } },
    promotedByRunId: {}, detachedOutByScopeId: {}, detachedOutByRunId: {}, recordedTransferIds: [],
    attempts: { held: { runId: "old", attemptId: "held", scopeIds: ["pool", "run:a", "run:x"],
      reservedTokens: 5, reservedCostMicros: 5, status: "reserved", conservativeRetained: true, updatedAtMs: 1 } },
  } }]);
  const spend = async (id: string) => {
    const budgetLease = new InMemoryBudgetLease({ leaseId: "pool", hardBudget: false })
      .deriveChildLease({ childRunId: id }).deriveChildLease({ childRunId: "x", maxTotalTokens: 50 });
    return (await engine(journal).run({ ...spec, governance: { budgetLease } })).status;
  };
  expect(await spend("b")).toBe("completed");
  expect(await spend("a")).toBe("limit_exceeded");
  expect((await journal.snapshot(stream))?.coordinationState?.attempts).toMatchObject({
    held: { reservedTokens: 5, status: "reserved", conservativeRetained: true },
  });
});
