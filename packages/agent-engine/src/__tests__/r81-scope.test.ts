import { expect, it } from "vitest";
import {
  createAgentEngine, InMemoryBudgetLease, MemoryJournal, StaleWriterEpochError,
  type InMemoryBudgetLeaseOptions, type SubRunSpec,
} from "../durable.js";

const target = { provider: "fixture", endpoint: "local", authDomain: "test", protocol: "openai-responses", model: "m" };
const pricing = { inputPerMillionMicros: 1e6, outputPerMillionMicros: 1e6,
  cacheReadPerMillionMicros: 1e6, cacheWritePerMillionMicros: 1e6 };
const usage = { totalInputTokens: 3, uncachedInputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0,
  outputTokens: 2, authoritative: true };

function pause() {
  let enter!: () => void, release!: () => void;
  const ready = new Promise<void>(resolve => { enter = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { ready, release, block() { enter(); return wait; } };
}

// Stop the old writer before reservation. Each dispatch then spends exactly five tokens.
async function tree(terms: InMemoryBudgetLeaseOptions, priced = true,
  holds: Record<string, ReturnType<typeof pause>> = {}) {
  const journal = new MemoryJournal(), sent: string[] = [];
  const account = new InMemoryBudgetLease({ leaseId: "root", ...terms });
  const spec = { target, input: "work", maxOutputTokens: 2, ...(priced && { pricing }) };
  const engine = (writer: string, gates: typeof holds) => createAgentEngine({ journal, modelPort: {
    canContinue: () => false,
    async countInputTokensUpperBound({ runId }) { await gates[runId]?.block(); return 3; },
    async *stream({ runId }) {
      sent.push(writer + "/" + runId);
      yield { type: "turn_end", stopReason: "end_turn", usage };
    },
  } });
  const p = pause(), owner = engine("old", { p, ...holds });
  const parent = await owner.open("p", { ...spec, governance: { budgetLease: account } }, "p");
  await p.ready;
  return {
    sent, account, spec, parent, release: p.release, peer: () => engine("new", {}),
    spawn: (runId: string, budgetSlice?: SubRunSpec["budgetSlice"], parentId = "p") =>
      owner.spawnSubRun!(parentId, { runId, input: "work", budgetSlice }, runId),
  };
}

for (const metric of ["maxTotalTokens", "maxCostMicros"] as const) {
  it.each([false, true])(`keeps the ${metric} root across children and a new engine (hard=%s)`, async hardBudget => {
    const t = await tree({ hardBudget, [metric]: 7 });
    const after = hardBudget ? "limit_exceeded" : "completed";
    try {
      const child = await t.spawn("child", { [metric]: 10 });
      expect((await child.waitForTerminal()).status).toBe("completed");
      const sibling = await t.spawn("sibling");
      expect((await sibling.waitForTerminal()).status).toBe(after);
    } finally { t.release(); }
    expect((await t.parent.waitForTerminal()).status).toBe(after);
    const budgetLease = hardBudget ? new InMemoryBudgetLease({ leaseId: "root", hardBudget: false }) : t.account;
    const next = await t.peer().open("next", { ...t.spec, governance: { budgetLease } }, "next");
    expect((await next.waitForTerminal()).status).toBe(after);
    expect(t.sent).toEqual(hardBudget ? ["old/child"] : ["old/child", "old/sibling", "old/p", "new/next"]);
    const paid = hardBudget ? 5 : 20;
    expect(t.account.snapshot()).toMatchObject({ hardBudget, [metric]: 7, consumedTokens: paid, consumedCostMicros: paid });
  });
}

const unpriced = "cost_upper_bound_unverifiable";
it.each([
  { hardBudget: false, slice: { maxTotalTokens: 5 }, code: undefined },
  { hardBudget: false, slice: { maxTotalTokens: 0 }, code: "budget_exceeded" },
  { hardBudget: false, slice: { maxCostMicros: 10 }, code: unpriced },
  { hardBudget: true, slice: { maxTotalTokens: 5 }, code: unpriced },
])("requires rates only for hard costs (root hard=$hardBudget, slice=$slice)", async ({ hardBudget, slice, code }) => {
  const t = await tree({ hardBudget, maxCostMicros: 1 }, false);
  try {
    const child = await (await t.spawn("child", slice)).waitForTerminal();
    expect(child.status).toBe(code ? "limit_exceeded" : "completed");
    expect(child.error?.code).toBe(code);
  } finally { t.release(); }
  const parent = await t.parent.waitForTerminal();
  expect(parent.status).toBe(hardBudget ? "limit_exceeded" : "completed");
  expect(parent.error?.code).toBe(hardBudget ? unpriced : undefined);
  expect(t.sent).toEqual(hardBudget ? [] : code ? ["old/p"] : ["old/child", "old/p"]);
});

it.each([
  { hardBudget: false, teamCap: 10, sent: ["old/first", "new/worker", "old/p"] },
  { hardBudget: false, teamCap: 7, sent: ["old/first", "old/p"] },
  { hardBudget: true, teamCap: 10, sent: [] },
])("restores root hard=$hardBudget and the remaining team slice of $teamCap on takeover", async ({
  hardBudget, teamCap, sent,
}) => {
  const team = pause(), worker = pause();
  const t = await tree({ hardBudget, maxTotalTokens: 1 }, true, { team, worker });
  try {
    const middle = await t.spawn("team", { maxTotalTokens: teamCap });
    await team.ready;
    if (!hardBudget) {
      const first = await t.spawn("first", undefined, "team");
      expect((await first.waitForTerminal()).status).toBe("completed");
    }
    const original = await t.spawn("worker", { maxTotalTokens: 10 }, "team");
    await worker.ready;
    const budgetLease = new InMemoryBudgetLease({ leaseId: "root", hardBudget: false, maxTotalTokens: 100 });
    const resumed = await t.peer().resume("worker", { governance: { budgetLease } });
    const result = await resumed.waitForTerminal();
    expect(result.status).toBe(!hardBudget && teamCap === 10 ? "completed" : "limit_exceeded");
    worker.release();
    await original.waitForTerminal().catch(error => { if (!(error instanceof StaleWriterEpochError)) throw error; });
    team.release();
    expect((await middle.waitForTerminal()).error?.code).toBe("budget_exceeded");
  } finally { worker.release(); team.release(); t.release(); }
  expect((await t.parent.waitForTerminal()).status).toBe(hardBudget ? "limit_exceeded" : "completed");
  expect(t.sent).toEqual(sent);
});

it.each([false, true])("uses the R80 parent's own declaration (hard=%s) despite a softer replacement", async hardBudget => {
  const journal = new MemoryJournal(), sent: string[] = [];
  const root = { scopeId: "root", maxTotalTokens: 1 };
  // The old child header was identical for a soft and a hard parent.
  for (const runId of ["p", "child"]) {
    const child = runId === "child";
    await journal.openRun({ runId, inputId: runId, payloadDigest: runId, writerEpoch: 1,
      persistedSpec: { target, maxOutputTokens: 2, ...(child && { parentRunId: "p", subRunDepth: 1 }),
        budgetSpec: { rootLeaseId: "root", rootMaxTotalTokens: 1, hardBudget: child || hardBudget,
          maxTotalTokens: child ? 10 : 1,
          lineageScopes: child ? [root, { scopeId: "run:child", maxTotalTokens: 10 }] : [root] } },
      initialEntries: [
        { kind: "fact", event: { channel: "fact", type: "run_opened", runId, inputId: runId, seq: 1, version: 1,
          initialHistoryLength: 0 } },
        { kind: "canonical", item: { kind: "user_input", seq: 2, commandId: runId, parts: [{ type: "text", text: "work" }] } },
      ] });
  }
  await journal.append("p", 2, 1, [{ kind: "fact", event: { channel: "fact", type: "subrun_spawned",
    runId: "p", childRunId: "child", seq: 3, version: 3, depth: 1, contextMode: "isolated" } }]);
  const peer = createAgentEngine({ journal, modelPort: {
    canContinue: () => false, countInputTokensUpperBound: () => 3,
    async *stream({ runId }) { sent.push(runId); yield { type: "turn_end", stopReason: "end_turn", usage }; },
  } });
  const budgetLease = new InMemoryBudgetLease({ leaseId: "root", hardBudget: false });
  const child = await peer.resume("child", { governance: { budgetLease } });
  expect((await child.waitForTerminal()).status).toBe(hardBudget ? "limit_exceeded" : "completed");
  expect(sent).toEqual(hardBudget ? [] : ["child"]);
});
