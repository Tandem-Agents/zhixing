import { describe, expect, it } from "vitest";
import { SharedBudgetLineageCoordinator } from "../budget-lineage.js";
import type { BudgetLease, JournalRecord } from "../contracts.js";
import { MemoryJournal } from "../memory-journal.js";
import { InMemoryBudgetLease } from "../retry-and-budget.js";
import { serializeRunSpecHeader } from "../run-spec.js";

const target = { provider: "test", endpoint: "local", authDomain: "fixture", model: "m", protocol: "test" };
const cap = (n: number) => ({ maxTotalTokens: n, maxCostMicros: n * 2 });

async function tree() {
  const journal = new MemoryJournal();
  const snapshot = async (id: string) => (await journal.snapshot(id))!;
  async function open(id: string, parents: readonly string[]) {
    const parentRunId = parents.at(-1);
    const scopes = [ ...parents, id ].map(name => name === "P"
      ? { scopeId: "root", ...cap(500) } : { scopeId: "run:" + name, ...cap(100) });
    await journal.openRun({
      runId: id, inputId: id, payloadDigest: id, writerEpoch: 1,
      persistedSpec: serializeRunSpecHeader({ target, parentRunId, input: id }, {
        budgetSpec: {
          hardBudget: true, rootLeaseId: "root", rootMaxTotalTokens: 500, rootMaxCostMicros: 1000,
          lineageScopes: scopes, ...cap(parentRunId ? 100 : 500),
        },
      }),
    });
    if (parentRunId) {
      const parent = await snapshot(parentRunId);
      await journal.append(parentRunId, parent.version, 1, [{ kind: "fact", event: {
        channel: "fact", type: "subrun_spawned", runId: parentRunId, childRunId: id, depth: parents.length,
        contextMode: "isolated", seq: parent.version + 1, version: parent.version + 1,
      } }]);
    }
  }
  async function transfer(from: string, child: string, amount: number,
    preDetachTransferIds: readonly string[] = [], preDetachAttemptIds: readonly string[] = []) {
    const debit = (await snapshot(from)).version;
    const promotion = (await snapshot(child)).version;
    const terms = { channel: "fact" as const, transferId: from + child, transferredTokens: amount, transferredCostMicros: amount * 2 };
    await journal.commitMultiRun([
      { runId: from, expectedVersion: debit, writerEpoch: 1, entries: [{ kind: "fact", event: {
        ...terms, type: "subrun_detached_from_parent", runId: from, childRunId: child, seq: debit + 1, version: debit + 1,
      } }] },
      { runId: child, expectedVersion: promotion, writerEpoch: 1, entries: [{ kind: "fact", event: {
        ...terms, type: "subrun_promoted_to_background", runId: child, parentRunId: from, controllerId: "fixture",
        preDetachTransferIds, preDetachAttemptIds, seq: promotion + 1, version: promotion + 1,
      } }] },
    ]);
  }
  async function hydrate(id: string, coordinator = new SharedBudgetLineageCoordinator(journal), root?: InMemoryBudgetLease) {
    return (await coordinator.hydrateRunBudgetLease({
      runId: id, snap: await snapshot(id), defaultSharedRoot: root,
    })).budgetLease;
  }
  async function spend(runId: string, attemptId: string, amount: number) {
    const entry: JournalRecord["entry"] = { kind: "budget_intent", attemptId, status: "settled",
      estimatedInputTokens: amount, effectiveMaxOutputTokens: 0, actualTokens: amount, actualCostMicros: amount * 2 };
    await journal.append(runId, (await snapshot(runId)).version, 1, [entry]);
  }
  await open("P", []);
  await open("C", ["P"]);
  await open("G", ["P", "C"]);
  return { journal, open, transfer, hydrate, spend };
}

const charge = (lease: BudgetLease, amount: number) => lease.reserve({
  runId: "C", attemptId: "request-" + amount, estimatedInputTokens: amount, effectiveMaxOutputTokens: 0,
  explicitCostMicros: amount * 2, pricingKnown: true,
});

describe("transfers across promotion cuts", () => {
  it.each([true, false])("deducts the same transfer once whether the grandchild detached first (%s) or last", async first => {
    const { journal, hydrate, transfer } = await tree();
    if (first) await transfer("C", "G", 60);
    await transfer("P", "C", first ? 40 : 100, first ? ["CG"] : []);
    if (!first) await transfer("C", "G", 60);
    const coordinator = new SharedBudgetLineageCoordinator(journal);
    const root = new InMemoryBudgetLease({ leaseId: "root", ...cap(500) });
    root.applyPersistedTransferOut(first ? 40 : 100, first ? 80 : 200, "PC");
    for (let round = 0; round < 2; round++) {
      expect((await hydrate("P", coordinator, root)).snapshot()).toMatchObject({
        transferredOutTokens: 100, transferredOutCostMicros: 200,
      });
      const child = (await hydrate("C", coordinator)).snapshot();
      expect(child.transferredOutTokens ?? 0).toBe(first ? 0 : 60);
      expect(child.transferredOutCostMicros ?? 0).toBe(first ? 0 : 120);
    }
    const cold = await hydrate("C");
    expect((await charge(cold, 41)).granted).toBe(false);
    expect((await charge(cold, 40)).granted).toBe(true);
    expect((await hydrate("C")).snapshot().reservedPendingTokens).toBe(40);
  });

  it("assigns descendant payments on opposite sides of a parent cut without comparing unrelated versions", async () => {
    const { journal, open, spend, transfer, hydrate } = await tree();
    await open("H", ["P", "C", "G"]);
    await open("I", ["P", "C", "G"]);
    await spend("G", "before", 5);
    await transfer("G", "H", 20);
    await transfer("P", "C", 75, ["GH"], ["before"]);
    await transfer("G", "I", 15);
    await spend("G", "after", 7);
    const root = await hydrate("P");
    expect(root.snapshot()).toMatchObject({ transferredOutTokens: 95, transferredOutCostMicros: 190, consumedTokens: 5 });
    const detached = new SharedBudgetLineageCoordinator(journal);
    await hydrate("G", detached);
    const owner = await hydrate("C", detached);
    expect(owner.snapshot()).toMatchObject({ transferredOutTokens: 15, transferredOutCostMicros: 30, consumedTokens: 7 });
    expect((await charge(owner, 54)).granted).toBe(false);
    expect((await charge(owner, 53)).granted).toBe(true);
  });
});
