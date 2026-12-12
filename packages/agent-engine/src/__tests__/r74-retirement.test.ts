import { describe, expect, it } from "vitest";
import {
  createAgentEngine, InMemoryBudgetLease, MemoryJournal, rootBudgetCoordStreamId,
  type BudgetSettlementInput, type EngineToolSpec, type JournalPort, type JournalRecord, type ModelPort,
} from "../durable.js";

const target = { provider: "fixture", endpoint: "local", protocol: "openai-responses", authDomain: "test", model: "m" };
const usage = { totalInputTokens: 3, uncachedInputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0,
  outputTokens: 2, authoritative: true };
const account = { coordinationId: rootBudgetCoordStreamId("pool") };

function fixture(maxTotalTokens = 10) {
  const memory = new MemoryJournal({ maxClosedRuns: 1, maxCompactedClosedRuns: 0 });
  const lease = new InMemoryBudgetLease({ leaseId: "pool", maxTotalTokens });
  const spec = { target, input: "go", maxOutputTokens: 2, governance: { budgetLease: lease } };
  const calls: string[] = [];
  const modelPort: ModelPort = {
    canContinue: () => false, countInputTokensUpperBound: () => 3,
    async *stream({ runId, tools }) {
      calls.push(runId);
      if (tools.length && calls.length === 1) {
        const call = { sourceIndex: 0, providerCallId: "k" };
        yield { type: "tool_call_start", ...call, name: "delegate" };
        yield { type: "tool_call_delta", ...call, argsFragment: "{}" };
        yield { type: "tool_call_end", ...call };
        yield { type: "turn_end", stopReason: "tool_use", usage };
      } else {
        yield { type: "text_delta", text: "ok" };
        yield { type: "turn_end", stopReason: "end_turn", usage };
      }
    },
  };
  function forward(append: JournalPort["append"]): JournalPort {
    return { isDurable: false, openRun: memory.openRun.bind(memory), read: memory.read.bind(memory),
      snapshot: memory.snapshot.bind(memory), admitStart: memory.admitStart.bind(memory),
      claimRun: memory.claimRun.bind(memory), commitMultiRun: memory.commitMultiRun.bind(memory), append };
  }
  async function retired(tokens: number) {
    expect(memory.retainedRunCount).toBe(0);
    expect(lease.getTrackedAttemptIds()).toEqual([]);
    expect(lease.snapshot()).toMatchObject({ consumedTokens: tokens, reservedPendingTokens: 0 });
    const doc = (await memory.snapshot(account))!.coordinationState!;
    expect(doc.attempts).toEqual({});
    expect(doc.runs).toEqual({});
    if (tokens) expect(doc.retiredByScopeId).toMatchObject({ pool: { tokens } });
  }
  return { memory, lease, spec, calls, modelPort, forward, retired };
}

describe("deferred anonymous retirement", () => {
  it.each(["fresh", "restored"])("delivers both terminals before the original payer returns (%s lease)", async mode => {
    const { memory, lease, spec, calls, modelPort, forward, retired } = fixture();
    let reached!: () => void, acknowledge!: () => void;
    const ready = new Promise<void>(resolve => { reached = resolve; });
    const held = new Promise<void>(resolve => { acknowledge = resolve; });
    const releases: boolean[] = [];
    const journal = forward(async (id, version, epoch, entries) => {
      const result = await memory.append(id, version, epoch, entries);
      if (entries.some(e => e.kind === "in_flight_turn" && e.state && !e.state.budgetSettled)) {
        reached();
        await held;
      }
      if (result.released !== undefined) {
        releases.push(result.released);
        if (mode === "restored" && releases.length === 1) throw new Error("lost release receipt");
      }
      return result;
    });
    const creator = createAgentEngine({ journal, modelPort });
    const peer = createAgentEngine({ journal: memory, modelPort });
    const alias = mode === "fresh" ? new InMemoryBudgetLease({ leaseId: "pool", maxTotalTokens: 10 }) : undefined;
    const first = creator.run(spec);
    await ready;
    try {
      const handle = await peer.resume(calls[0]!, alias ? { governance: { budgetLease: alias } } : undefined);
      const terminal = await handle.waitForTerminal();
      expect(terminal.status).toBe("completed");
      expect(await first).toEqual(terminal);
      expect(releases[0]).toBe(false);
      expect(memory.retainedRunCount).toBe(1);
      expect(lease.snapshot()).toMatchObject({ consumedTokens: 0, reservedPendingTokens: 5 });
      const ids = lease.getTrackedAttemptIds();
      expect(ids).toHaveLength(1);
      const projection = { [ids[0]!]: { status: "settled", actualTokens: 5, writerEpoch: 1 } };
      expect((await memory.snapshot(calls[0]!))?.budgetIntents).toMatchObject(projection);
      expect((await memory.snapshot(account))?.coordinationState?.attempts).toMatchObject(projection);
    } finally { acknowledge(); }
    await expect.poll(() => creator.getActiveDriverCount!()).toBe(0);
    if (mode === "fresh") expect(releases).toEqual([false]);
    await retired(5);
    expect((await creator.observe(calls[0]!)[Symbol.asyncIterator]().next()).done).toBe(true);
    expect((await creator.run(spec)).status).toBe("completed");
    await retired(10);
    expect((await creator.run(spec)).status).toBe("limit_exceeded");
    expect(calls).toHaveLength(2);
    await retired(10);
    if (alias) {
      expect(alias.getTrackedAttemptIds()).toEqual([]);
      expect(alias.snapshot().consumedTokens).toBe(10);
    }
  });

  it.each(["settle", "restore", "wrong amount"])("rechecks the whole tree on the last child payment (%s)", async mode => {
    const { memory, lease, spec, calls, modelPort, retired } = fixture(20);
    const derive = lease.deriveChildLease.bind(lease);
    let child!: InMemoryBudgetLease, pending!: BudgetSettlementInput, pay!: InMemoryBudgetLease["settle"];
    lease.deriveChildLease = slice => {
      child = derive(slice);
      pay = child.settle.bind(child);
      child.settle = input => { pending = input; };
      return child;
    };
    const delegate: EngineToolSpec = { name: "delegate", version: "1", schema: { type: "object" },
      executionMode: "foreground", effectClass: "pure_read", execute: async () => ({
        kind: "delegate", input: "child", allowedTools: [], budgetSlice: { maxTotalTokens: 10 },
      }) };
    const engine = createAgentEngine({ journal: memory, modelPort });
    const terminal = await engine.run({ ...spec, tools: [delegate] });
    expect(terminal.settlements.map(s => s.status)).toEqual(["ok"]);
    expect(calls).toEqual([terminal.runId, pending.runId, terminal.runId]);
    expect(memory.retainedRunCount).toBe(2);
    expect(lease.snapshot()).toMatchObject({ consumedTokens: 10, reservedPendingTokens: 5 });
    if (mode === "wrong amount") {
      pay({ ...pending, usage: { ...usage, outputTokens: 1 } });
      expect(memory.retainedRunCount).toBe(2);
      expect(lease.getTrackedAttemptIds()).toHaveLength(3);
      return;
    }
    if (mode === "restore") {
      const intent = (await memory.snapshot(pending.runId))!.budgetIntents![pending.attemptId]!;
      child.restorePersistedAttempts([intent, intent]);
      await Promise.resolve();
    } else pay(pending);
    expect(memory.retainedRunCount).toBe(0);
    pay(pending); // A duplicate receipt after retirement cannot recreate the attempt.
    await retired(15);
    expect(child.getTrackedAttemptIds()).toEqual([]);
    expect(child.snapshot().consumedTokens).toBe(5);
  });

  it.each(["release", "restore"])("waits for local withdrawal of an undelivered reservation (%s)", async mode => {
    const { memory, lease, spec, modelPort, retired } = fixture();
    const release = lease.releaseUndelivered.bind(lease);
    lease.releaseUndelivered = () => {};
    const engine = createAgentEngine({ journal: memory, modelPort: { ...modelPort, async *stream() {
      yield { type: "stream_error", undelivered: true, retryable: false, error: new Error("not sent") };
    } } });
    const { runId } = await engine.run(spec);
    expect(lease.snapshot().reservedPendingTokens).toBe(5);
    const [intent] = Object.values((await memory.snapshot(runId))!.budgetIntents!);
    expect(intent?.status).toBe("released");
    if (mode === "restore") {
      lease.restorePersistedAttempts([intent!]);
      await Promise.resolve();
    } else release(intent!.attemptId);
    await retired(0);
  });

  it.each(["run", "account", "run first", "account first"])("folds only after all payment evidence commits (%s)", async order => {
    const { memory, lease, spec, modelPort, calls, forward, retired } = fixture();
    let runEntry!: JournalRecord["entry"], accountEntry!: JournalRecord["entry"];
    // Delay one projection. Replaying the same account in the second half of a joint commit
    // would resurrect its attempt if the first half retired the run prematurely.
    const journal = forward((id, version, epoch, entries) => memory.append(id, version, epoch, entries.filter(e => {
      if (e.kind === "budget_intent" && e.status === "settled") {
        runEntry = e;
        return order === "account";
      }
      if (e.kind === "coordination_state" && calls.length) {
        accountEntry = e;
        return order !== "account";
      }
      return true;
    })));
    const { runId } = await createAgentEngine({ journal, modelPort }).run(spec);
    expect(memory.retainedRunCount).toBe(1);
    expect(lease.snapshot()).toMatchObject({ consumedTokens: 5, reservedPendingTokens: 0 });
    const run = (await memory.snapshot(runId))!, pool = (await memory.snapshot(account))!;
    if (order === "run") await memory.append(runId, run.version, run.writerEpoch, [runEntry]);
    else if (order === "account") await memory.append(account, pool.version, pool.writerEpoch, [accountEntry]);
    else {
      const a = { runId, expectedVersion: run.version, writerEpoch: run.writerEpoch, entries: [runEntry] };
      const b = { runId: account, expectedVersion: pool.version, writerEpoch: pool.writerEpoch, entries: [accountEntry] };
      await memory.commitMultiRun(order === "run first" ? [a, b] : [b, a]);
    }
    await retired(5);
  });
});
