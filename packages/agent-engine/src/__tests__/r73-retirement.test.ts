import { describe, expect, it } from "vitest";
import {
  createAgentEngine, InMemoryBudgetLease, MemoryJournal,
  type JournalPort, type ModelPort,
} from "../index.js";

const usage = { totalInputTokens: 3, uncachedInputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0,
  outputTokens: 2, authoritative: true };
const spec = {
  target: { provider: "fixture", endpoint: "local", protocol: "openai-responses", authDomain: "test", model: "m" },
  input: "start", maxOutputTokens: 2,
  pricing: { inputPerMillionMicros: 1e6, cacheReadPerMillionMicros: 1e6,
    cacheWritePerMillionMicros: 1e6, outputPerMillionMicros: 2e6 },
};

function model(before?: (runId: string) => Promise<void>) {
  const runs: string[] = [];
  const modelPort: ModelPort = {
    canContinue: () => false, countInputTokensUpperBound: () => 3,
    async *stream(request) {
      runs.push(request.runId);
      if (runs.length === 1) await before?.(request.runId);
      yield { type: "text_delta", text: "done" };
      yield { type: "turn_end", stopReason: "end_turn", usage };
    },
  };
  return { runs, modelPort };
}

function memoryJournal() {
  const memory = new MemoryJournal({ maxClosedRuns: 1, maxCompactedClosedRuns: 0 });
  const port: JournalPort = {
    isDurable: false, openRun: memory.openRun.bind(memory), read: memory.read.bind(memory),
    snapshot: memory.snapshot.bind(memory), append: memory.append.bind(memory), admitStart: memory.admitStart.bind(memory),
    commitMultiRun: memory.commitMultiRun.bind(memory),
  };
  return { memory, port };
}

function gate() {
  let open!: () => void;
  const promise = new Promise<void>(resolve => { open = resolve; });
  return { promise, open };
}

describe("anonymous retirement after a writer change", () => {
  for (const mode of ["default", "soft", "hard"]) {
    const binding = () => ({ budgetLease: mode === "default" ? undefined :
      new InMemoryBudgetLease(mode === "soft" ? { hardBudget: false } : { maxTotalTokens: 10 }) });

    it(`preserves the reservation and fences settlement at the new epoch (${mode})`, async () => {
      const { memory, port } = memoryJournal();
      const governance = binding();
      const entered = gate(), finish = gate();
      const { runs, modelPort } = model(() => { entered.open(); return finish.promise; });
      const payments: number[][] = [];
      const engine = createAgentEngine({ modelPort, journal: { ...port, async append(id, version, epoch, entries) {
        const out = await memory.append(id, version, epoch, entries);
        for (const e of entries) {
          if (e.kind === "budget_intent" && e.status === "settled") payments.push([e.writerEpoch!, epoch]);
        }
        if (out.released) throw new Error("lost retirement acknowledgement");
        return out;
      } } });
      const first = engine.run({ ...spec, governance });
      await entered.promise;
      try { await engine.resume(runs[0]!, { writerEpoch: 2 }); }
      finally { finish.open(); }
      expect((await first).status).toBe("completed");
      expect(payments).toEqual([[1, 2]]);
      expect(memory.retainedRunCount).toBe(0);
      expect((await engine.run({ ...spec, governance })).status).toBe("completed");
      expect(runs).toHaveLength(2);
      if (governance.budgetLease) {
        expect(governance.budgetLease.getTrackedAttemptIds()).toEqual([]);
        expect(governance.budgetLease.snapshot()).toMatchObject({ consumedTokens: 10, consumedCostMicros: 14 });
      }
    });

    for (const beforeSettlement of mode === "hard" ? [false, true] : [false]) {
      it(`keeps the terminal through takeover (${mode}, before settlement=${beforeSettlement})`, async () => {
        const { memory, port } = memoryJournal();
        const governance = binding();
        const entered = gate(), finish = gate();
        const { runs, modelPort } = model();
        let held = false;
        const engine = createAgentEngine({ modelPort, journal: { ...port,
          async append(id, version, epoch, entries) {
            const out = await memory.append(id, version, epoch, entries);
            if (!held && entries.some(e => e.kind === "in_flight_turn" && e.state &&
                Boolean(e.state.budgetSettled) !== beforeSettlement)) {
              held = true;
              entered.open();
              await finish.promise;
            }
            return out;
          },
          async snapshot(id) {
            const snap = await memory.snapshot(id);
            if (held && snap?.terminal) await finish.promise;
            return snap;
          },
        } });
        const first = engine.run({ ...spec, governance });
        await entered.promise;
        const peer = createAgentEngine({ journal: memory, modelPort });
        const id = runs[0]!;
        try {
          const terminal = await (await peer.resume(id, { governance })).waitForTerminal();
          expect(terminal.status).toBe("completed");
          const sealed = await memory.snapshot(id);
          expect(sealed?.terminal).toEqual(terminal);
          expect(Object.values(sealed?.budgetIntents ?? {})).toMatchObject([
            { writerEpoch: 1, status: "settled", actualTokens: 5, actualCostMicros: 7 },
          ]);
          finish.open();
          expect(await first).toEqual(terminal);
        } finally { finish.open(); }
        expect(memory.retainedRunCount).toBe(0);
        expect((await engine.run({ ...spec, governance })).status).toBe("completed");
        expect(runs).toHaveLength(2);
        if (governance.budgetLease) {
          expect(governance.budgetLease.getTrackedAttemptIds()).toEqual([]);
          expect(governance.budgetLease.snapshot()).toMatchObject({ consumedTokens: 10, consumedCostMicros: 14 });
        }
      });
    }
  }

  it("retires a recovered opening when the creator never acquired a driver", async () => {
    const { memory, port } = memoryJournal();
    const { runs, modelPort } = model();
    let runId = "";
    const failed = createAgentEngine({ modelPort, journal: { ...port, async claimRun(id) {
      runId = id;
      throw new Error("creator stopped");
    } } });
    await expect(failed.run(spec)).rejects.toThrow("creator stopped");
    expect((await memory.snapshot(runId))?.writerEpoch).toBe(0);
    const peer = createAgentEngine({ journal: port, modelPort });
    const handle = await peer.resume(runId);
    expect((await handle.waitForTerminal()).status).toBe("completed");
    expect(memory.retainedRunCount).toBe(0);
    expect((await peer.run(spec)).status).toBe("completed");
    expect(runs).toHaveLength(2);
  });

  it("refuses to retire a settlement from a different reservation", async () => {
    const { memory, port } = memoryJournal();
    const { modelPort } = model();
    const lease = new InMemoryBudgetLease({ maxTotalTokens: 10 });
    let confirmed: boolean | undefined;
    const engine = createAgentEngine({ modelPort, journal: { ...port, async append(id, version, epoch, entries) {
      const out = await memory.append(id, version, epoch, entries.map(e =>
        e.kind === "budget_intent" && e.status === "settled" ? { ...e, writerEpoch: 99 } : e));
      if (entries.some(e => e.kind === "release_ephemeral")) confirmed = out.released;
      return out;
    } } });
    expect((await engine.run({ ...spec, governance: { budgetLease: lease } })).status).toBe("completed");
    expect(confirmed).toBe(false);
    expect(memory.retainedRunCount).toBe(1);
    expect(lease.getTrackedAttemptIds()).toHaveLength(1);
  });
});
