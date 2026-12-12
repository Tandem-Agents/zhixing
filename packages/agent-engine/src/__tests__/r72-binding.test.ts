import { describe, expect, it } from "vitest";
import {
  createAgentEngine, InMemoryBudgetLease, MemoryJournal, rootBudgetCoordStreamId,
  SharedBudgetLineageCoordinator, type JournalPort, type JournalRecord,
} from "../durable.js";

const target = { provider: "fixture", endpoint: "local", authDomain: "test", protocol: "openai-responses", model: "m" };
const usage = { totalInputTokens: 3, uncachedInputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0,
  outputTokens: 2, authoritative: true };
const request = { runId: "live", writerEpoch: 1, rootLeaseId: "limited", attemptId: "try",
  hardBudget: true, reservedTokens: 5, reservedCostMicros: 0 };
const address = (root: string) => ({ coordinationId: rootBudgetCoordStreamId(root) });
const open = (journal: JournalPort, rootLeaseId = request.rootLeaseId) => journal.openRun({
  runId: request.runId, inputId: "i", payloadDigest: "fixture", writerEpoch: request.writerEpoch,
  persistedSpec: { target, budgetSpec: { rootLeaseId, hardBudget: true, rootMaxTotalTokens: 10 } },
});

// This adapter can answer known misses without ever invoking the underlying journal.
function indexed(memory: MemoryJournal, root: string, hideIdentity = false): JournalPort {
  let opened = false;
  return {
    isDurable: false, read: memory.read.bind(memory), append: memory.append.bind(memory),
    admitStart: memory.admitStart.bind(memory),
    async openRun(input) {
      const receipt = await memory.openRun(input);
      if (typeof input.runId !== "string") opened = true;
      return { ...receipt, ...(hideIdentity && { authorityId: undefined }) };
    },
    async snapshot(key) {
      if (typeof key !== "string") {
        expect(key).toEqual(address(root));
        if (!opened) return;
      }
      const snapshot = await memory.snapshot(key);
      return snapshot && { ...snapshot, ...(hideIdentity && { authorityId: undefined }) };
    },
  };
}

describe("budget authority at the journal commit", () => {
  it("recovers dormant charges from the real run through a fresh unnamed port", async () => {
    const memory = new MemoryJournal({ maxClosedRuns: 1, maxCompactedClosedRuns: 0 });
    const lease = new InMemoryBudgetLease({ maxTotalTokens: 10 });
    const rootLeaseId = lease.leaseId;
    let calls = 0;
    const engine = createAgentEngine({
      journal: indexed(memory, rootLeaseId),
      modelPort: { canContinue: () => false, countInputTokensUpperBound: () => 3,
        async *stream() { calls++; yield { type: "turn_end", stopReason: "end_turn", usage }; } },
    });
    const run = () => engine.run({ target, input: "test", maxOutputTokens: 2, governance: { budgetLease: lease } });
    for (const expected of [5, 10]) {
      expect((await run()).status).toBe("completed");
      expect(lease.snapshot().consumedTokens).toBe(expected);
      expect(lease.getTrackedAttemptIds()).toEqual([]);
      expect(await memory.snapshot(address(rootLeaseId))).toBeUndefined();
      expect(memory.retainedRunCount).toBe(0);
    }
    expect((await run()).status).toBe("limit_exceeded");
    expect(calls).toBe(2);
    const fresh = indexed(memory, rootLeaseId);
    await open(fresh, rootLeaseId);
    const cold = new SharedBudgetLineageCoordinator(fresh);
    expect((await cold.reserveSharedRootBudget({ ...request, rootLeaseId })).granted).toBe(false);
    expect(await memory.snapshot(address(rootLeaseId))).toBeUndefined();
  });

  it.each(["append", "commitMultiRun"])("rejects a claim racing %s even without owner metadata", async method => {
    const memory = new MemoryJournal();
    const journal = indexed(memory, request.rootLeaseId, true);
    await open(journal);
    let raced = false;
    async function claim(entries: readonly JournalRecord["entry"][]) {
      const entry = entries.find(e => e.kind === "coordination_state");
      if (!entry || raced) return;
      raced = true;
      expect(entry.requireActive).toEqual({ runId: request.runId, expectedVersion: 0, writerEpoch: 1 });
      await memory.claimRun(request.runId, 2);
    }
    if (method === "commitMultiRun") {
      journal.commitMultiRun = async ops => {
        await claim(ops.flatMap(op => op.entries));
        return memory.commitMultiRun(ops);
      };
    } else {
      journal.append = async (key, version, epoch, entries) => {
        await claim(entries);
        return memory.append(key, version, epoch, entries);
      };
    }
    const coordinator = new SharedBudgetLineageCoordinator(journal);
    expect((await coordinator.reserveSharedRootBudget(request)).granted).toBe(false);
    expect(raced).toBe(true);
    const row = await memory.snapshot(address(request.rootLeaseId));
    expect(row?.coordinationState?.attempts ?? {}).toEqual({});
  });

  it("does not create a row on a miss or grant from another root, run or epoch", async () => {
    const memory = new MemoryJournal();
    const journal = indexed(memory, request.rootLeaseId);
    const coordinator = new SharedBudgetLineageCoordinator(journal);
    await coordinator.settleSharedRootBudget(request);
    await coordinator.releaseSharedRootBudget(request);
    expect(await coordinator.listBudgetRecordsForRootLease(request.rootLeaseId)).toEqual([]);
    expect((await coordinator.reserveSharedRootBudget(request)).granted).toBe(false);
    expect(await memory.snapshot(address(request.rootLeaseId))).toBeUndefined();
    await open(journal);
    expect((await coordinator.reserveSharedRootBudget({ ...request, rootLeaseId: "other" })).granted).toBe(false);
    expect((await coordinator.reserveSharedRootBudget({ ...request, reservedTokens: 11 })).granted).toBe(false);
    expect((await coordinator.reserveSharedRootBudget(request)).granted).toBe(true);
    expect((await coordinator.reserveSharedRootBudget(request)).granted).toBe(true);
    await memory.claimRun(request.runId, 2);
    expect((await coordinator.reserveSharedRootBudget({ ...request, writerEpoch: 2 })).granted).toBe(false);
    const claimed = { ...request, writerEpoch: 2, attemptId: "new" };
    expect((await coordinator.reserveSharedRootBudget(claimed)).granted).toBe(true);
    const other = new SharedBudgetLineageCoordinator({ ...journal, authorityId: new MemoryJournal().authorityId });
    await expect(other.releaseSharedRootBudget(claimed)).rejects.toThrow();
    expect((await coordinator.reserveSharedRootBudget(claimed)).granted).toBe(true);
  });
});
