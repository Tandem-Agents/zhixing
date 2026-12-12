import { describe, expect, it } from "vitest";
import {
  createAgentEngine, InMemoryBudgetLease, MemoryJournal, rootBudgetCoordStreamId,
  SharedBudgetLineageCoordinator, type JournalPort, type ModelPort, type ModelStreamFrame,
} from "../durable.js";

const target = { provider: "fixture", endpoint: "local", authDomain: "test", protocol: "openai-responses", model: "m" };
const usage = { totalInputTokens: 3, uncachedInputTokens: 2, cacheReadTokens: 1, cacheWriteTokens: 0,
  outputTokens: 2, authoritative: true, costMicros: 5 };
const pricing = { inputPerMillionMicros: 1e6, outputPerMillionMicros: 1e6,
  cacheReadPerMillionMicros: 1e6, cacheWritePerMillionMicros: 1e6 };
const spec = (budgetLease: InMemoryBudgetLease) =>
  ({ target, input: "test", maxOutputTokens: 2, pricing, governance: { budgetLease } });
const address = (lease: InMemoryBudgetLease) => ({ coordinationId: rootBudgetCoordStreamId(lease.leaseId) });
function fixture(journal: JournalPort | undefined, calls: string[] = [], end: ModelStreamFrame =
  { type: "turn_end", stopReason: "end_turn", usage }) {
  const modelPort: ModelPort = {
    canContinue: () => false, countInputTokensUpperBound: () => 3,
    async *stream(request) {
      calls.push(request.attemptId);
      yield end;
    },
  };
  return createAgentEngine({ journal, modelPort, maxRetainedClosedRuns: 1 });
}

describe("anonymous budget lineage", () => {
  it.each(["private", "forwarded", "unnamed", "minimal"])("retires only internal attempts on %s entry", async mode => {
    const memory = new MemoryJournal({ maxClosedRuns: 1, maxCompactedClosedRuns: 0 });
    const port: JournalPort | undefined = mode === "private" ? undefined : {
      isDurable: false, ...(mode === "forwarded" ? { authorityId: memory.authorityId } : {}),
      openRun: request => memory.openRun({ ...request }),
      snapshot: key => memory.snapshot(typeof key === "string" ? key : { coordinationId: key.coordinationId }),
      read: memory.read.bind(memory), append: memory.append.bind(memory),
      admitStart: memory.admitStart.bind(memory),
      ...(mode !== "minimal" ? { commitMultiRun: memory.commitMultiRun.bind(memory),
        listUnverifiedWritersInDomain: memory.listUnverifiedWritersInDomain.bind(memory) } : {}),
    };
    const lease = new InMemoryBudgetLease({ maxTotalTokens: 15 });
    const manual = { runId: "caller", attemptId: "caller-attempt", estimatedInputTokens: 3,
      effectiveMaxOutputTokens: 2, pricingKnown: true, pricing };
    lease.reserve(manual);
    lease.settle({ ...manual, usage, terminalUsageMissing: false });
    const calls: string[] = [];
    const engine = fixture(port, calls);
    for (const status of ["completed", "completed", "limit_exceeded"]) {
      const terminal = await engine.run(spec(lease));
      expect(terminal.status).toBe(status);
      if (status === "completed" && port) {
        const cold = new SharedBudgetLineageCoordinator(port);
        const late = await cold.reserveSharedRootBudget({
          runId: terminal.runId, writerEpoch: 1, attemptId: calls.at(-1)!, rootLeaseId: lease.leaseId,
          hardBudget: true, reservedTokens: 5, reservedCostMicros: 5,
        });
        expect(late.granted).toBe(false);
      }
      expect(lease.getTrackedAttemptIds()).toEqual(["caller-attempt"]);
      expect(memory.retainedRunCount).toBe(0);
    }
    expect(calls).toHaveLength(2);
    expect(lease.snapshot().consumedTokens).toBe(15);
  });

  it("retries a failed real opening without side effects or probing unrelated coordination addresses", async () => {
    const journal = new MemoryJournal({ maxClosedRuns: 1 });
    let reject = true;
    const calls: string[] = [];
    const engine = fixture({
      isDurable: false, read: journal.read.bind(journal),
      append: journal.append.bind(journal), admitStart: journal.admitStart.bind(journal),
      async openRun(request) {
        if (reject) {
          reject = false;
          throw new Error("opening unavailable");
        }
        return journal.openRun(request);
      },
      async snapshot(key) {
        if (typeof key !== "string") expect(key.coordinationId).toBe(rootBudgetCoordStreamId(lease.leaseId));
        return journal.snapshot(key);
      },
    }, calls);
    const lease = new InMemoryBudgetLease({ maxTotalTokens: 10 });
    const request = spec(lease);
    await expect(engine.run(request)).rejects.toThrow("opening unavailable");
    expect(journal.retainedRunCount).toBe(0);
    expect((await engine.run(request)).status).toBe("completed");
    expect(calls).toHaveLength(1);
    expect(journal.retainedRunCount).toBe(0);
  });

  it("rechecks the live writer inside the forwarded single-stream append", async () => {
    const journal = new MemoryJournal({ maxClosedRuns: 1 });
    let claimed = false;
    const port: JournalPort = {
      isDurable: false,
      snapshot: journal.snapshot.bind(journal), openRun: journal.openRun.bind(journal),
      read: journal.read.bind(journal), admitStart: journal.admitStart.bind(journal),
      async append(key, version, epoch, entries) {
        const entry = entries.find(e => e.kind === "coordination_state");
        if (entry?.kind === "coordination_state" && entry.requireActive && !claimed) {
          claimed = true;
          await journal.claimRun(entry.requireActive.runId, entry.requireActive.writerEpoch + 1);
        }
        return journal.append(key, version, epoch, entries);
      },
    };
    await port.openRun({
      runId: "race", inputId: "i", payloadDigest: "fixture", writerEpoch: 1,
      persistedSpec: { target, budgetSpec: { rootLeaseId: "limited", hardBudget: true, rootMaxTotalTokens: 10 } },
    });
    const coordinator = new SharedBudgetLineageCoordinator(port);
    const result = await coordinator.reserveSharedRootBudget({
      runId: "race", writerEpoch: 1, rootLeaseId: "limited", attemptId: "one",
      reservedTokens: 5, reservedCostMicros: 0, rootMaxTotalTokens: 10, hardBudget: true,
    });
    expect(claimed).toBe(true);
    expect(result.granted).toBe(false);
    const row = (await journal.snapshot({ coordinationId: rootBudgetCoordStreamId("limited") }))?.coordinationState;
    expect(Object.keys((row?.attempts ?? {}) as object)).toEqual([]);
  }, 8_000);

  it.each(["same", "independent"])("retires generated roots without probing retired runs (%s)", async mode => {
    const journal = new MemoryJournal({ maxClosedRuns: 1, maxCompactedClosedRuns: 0 });
    const snapshot = journal.snapshot.bind(journal);
    const gone = new Set<string>(), reads: string[] = [], calls: string[] = [];
    journal.snapshot = async key => {
      if (typeof key === "string" && gone.has(key)) reads.push(key);
      return snapshot(key);
    };
    const shared = new InMemoryBudgetLease({ maxTotalTokens: 80 });
    const engine = fixture(journal, calls);
    for (let i = 1; i <= 16; i++) {
      const lease = mode === "same" ? shared : new InMemoryBudgetLease({ maxTotalTokens: 80 });
      const terminal = await engine.run(spec(lease));
      expect(terminal.status).toBe("completed");
      gone.add(terminal.runId);
      expect(journal.retainedRunCount).toBe(0);
      expect(await snapshot(address(lease))).toBeUndefined();
      expect(lease.snapshot().consumedTokens).toBe(mode === "same" ? 5 * i : 5);
      expect(lease.getTrackedAttemptIds()).toEqual([]);
    }
    expect(reads).toEqual([]);
    if (mode === "same") {
      expect((await engine.run(spec(shared))).status).toBe("limit_exceeded");
      expect(calls).toHaveLength(16);
    }
  });

  it.each([undefined, "__proto__"])("preserves charges across explicit rebinding of %s", async leaseId => {
    const journal = new MemoryJournal();
    const original = new InMemoryBudgetLease({ leaseId, maxCostMicros: 10 });
    const alias = () => new InMemoryBudgetLease({ leaseId: original.leaseId, maxCostMicros: 10 });
    const calls: string[] = [];
    const first = await fixture(journal, calls).run(spec(original));
    const second = alias();
    expect((await fixture(journal, calls).run(spec(second))).status).toBe("completed");
    expect((await fixture(journal, calls).run(spec(alias()))).status).toBe("limit_exceeded");
    expect(calls).toHaveLength(2);
    const coord = new SharedBudgetLineageCoordinator(journal);
    const late = { attemptId: calls[0]!, runId: first.runId, rootLeaseId: original.leaseId };
    original.settle({ ...late, usage, terminalUsageMissing: false });
    await coord.settleSharedRootBudget({ ...late, actualTokens: 5 });
    await coord.releaseSharedRootBudget(late);
    expect((await coord.reserveSharedRootBudget({ ...late, writerEpoch: 1, reservedTokens: 5,
      reservedCostMicros: 5, hardBudget: true })).granted).toBe(false);
    expect((await coord.inspectSharedBudgetHeadroom({ rootLeaseId: original.leaseId,
      parentRunId: "probe" })).remainingCostMicros).toBe(0);
    for (const lease of [original, second]) {
      expect(lease.snapshot()).toMatchObject({ consumedTokens: 10, consumedCostMicros: 10 });
      expect(lease.getTrackedAttemptIds()).toEqual([]);
    }
    const doc = (await journal.snapshot(address(original)))!.coordinationState!;
    expect(Object.keys(doc.runs as object)).toEqual([]);
    expect(Object.keys(doc.attempts as object)).toEqual([]);
  });

  it("shares the last grant across engines and keeps caller-owned retry keys", async () => {
    const journal = new MemoryJournal(), calls: string[] = [];
    const shared = new InMemoryBudgetLease({ leaseId: "named", maxTotalTokens: 10 });
    const manual = { runId: "caller", attemptId: "caller-attempt", estimatedInputTokens: 1,
      effectiveMaxOutputTokens: 1, pricingKnown: false };
    const direct = new InMemoryBudgetLease({ maxTotalTokens: 10 });
    direct.reserve(manual);
    direct.settle({ ...manual, usage, terminalUsageMissing: false });
    await fixture(journal).run(spec(direct));
    expect(direct.getTrackedAttemptIds()).toEqual(["caller-attempt"]);
    expect(direct.reserve(manual).granted).toBe(true);
    expect(direct.snapshot().consumedTokens).toBe(10);
    await fixture(journal, calls).run(spec(shared));
    const result = await Promise.all([shared, new InMemoryBudgetLease({ leaseId: "named", maxTotalTokens: 10 })]
      .map(lease => fixture(journal, calls).run(spec(lease))));
    expect(result.map(t => t.status).sort()).toEqual(["completed", "limit_exceeded"]);
    expect(calls).toHaveLength(2);
    expect(shared.snapshot().consumedTokens).toBe(10);
  });

  it("keeps a missing usage frame reserved and releases only proven undelivered attempts", async () => {
    const journal = new MemoryJournal(), calls: string[] = [];
    const lease = new InMemoryBudgetLease({ leaseId: "pending", maxTotalTokens: 5 });
    await fixture(journal, calls, { type: "stream_error", undelivered: true, retryable: false,
      error: new Error("not sent") }).run(spec(lease));
    expect(lease.snapshot()).toMatchObject({ consumedTokens: 0, reservedPendingTokens: 0 });
    expect(journal.retainedRunCount).toBe(0);
    const pending = await fixture(journal, calls, { type: "turn_end", stopReason: "end_turn" }).run(spec(lease));
    expect((await journal.snapshot(pending.runId))?.closed).toBe(true);
    expect(lease.snapshot()).toMatchObject({ consumedTokens: 0, reservedPendingTokens: 5 });
    expect((await fixture(journal, calls).run(spec(new InMemoryBudgetLease({ leaseId: "pending",
      maxTotalTokens: 5 })))).status).toBe("limit_exceeded");
    expect(calls).toHaveLength(2);
  });
});
