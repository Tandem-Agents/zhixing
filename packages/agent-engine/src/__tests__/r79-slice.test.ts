import { createTempDir } from "@zhixing-ai/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createAgentEngine, FileTransactionalJournal, InMemoryBudgetLease, MemoryJournal,
  type BudgetLease, type EngineToolSpec, type JournalPort, type ModelPort, type RunHandle,
} from "../durable.js";

const target = { provider: "fixture", endpoint: "local", protocol: "openai-responses", authDomain: "test", model: "m" };
const spec = { target, input: "run", maxOutputTokens: 2 };
const usage = { totalInputTokens: 3, uncachedInputTokens: 2, cacheReadTokens: 1, cacheWriteTokens: 0,
  outputTokens: 2, authoritative: true };
const pricing = { inputPerMillionMicros: 1e6, outputPerMillionMicros: 1e6,
  cacheReadPerMillionMicros: 1e6, cacheWritePerMillionMicros: 1e6 };

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}

let issuer: string;
beforeEach(() => { issuer = crypto.randomUUID(); });
function client(account: InMemoryBudgetLease, derive = false, authorityId = issuer): BudgetLease {
  return {
    authorityId, snapshot: () => account.snapshot(), reserve: r => account.reserve(r),
    settle: s => account.settle(s), releaseUndelivered: id => account.releaseUndelivered(id),
    ...(derive && { deriveChildLease: account.deriveChildLease.bind(account) }),
  };
}

describe.each([false, true])("external payer with deriveChildLease=%s", derive => {
  for (const path of ["private", "memory", "file", "delegate"]) {
    it.each(["unpriced", "overrun", "within"])(`enforces the cost slice through ${path} (%s)`, async mode => {
      const journal = path === "private" ? undefined : path === "file"
        ? new FileTransactionalJournal({ rootDir: await createTempDir("slice") }) : new MemoryJournal();
      const account = new InMemoryBudgetLease({ hardBudget: false });
      const budgetSlice = { maxCostMicros: mode === "overrun" ? 6 : 13 };
      const started = gate(), finish = gate();
      let parentCalls = 0, childCalls = 0, writes = 0;
      const base = { version: "1", schema: { type: "object" }, effectClass: "external" } as const;
      const tools: EngineToolSpec[] = [
        { ...base, name: "delegate", executionMode: "foreground", async execute() {
          return { kind: "delegate", input: "go", allowedTools: ["record"], budgetSlice };
        } },
        { ...base, name: "record", async execute() { writes++; return "ok"; } },
      ];
      const modelPort: ModelPort = {
        canContinue: () => false, countInputTokensUpperBound: () => 3,
        async *stream({ runId }) {
          const parent = runId === "p";
          const first = (parent ? ++parentCalls : ++childCalls) === 1;
          if (parent && path !== "delegate") { started.open(); await finish.wait; }
          const call = first && (!parent || path === "delegate");
          if (call) {
            const key = { sourceIndex: 0, providerCallId: "k" };
            yield { type: "tool_call_start", ...key, name: parent ? "delegate" : "record" };
            yield { type: "tool_call_delta", ...key, argsFragment: "{}" };
            yield { type: "tool_call_end", ...key };
          } else yield { type: "text_delta", text: "done" };
          yield { type: "turn_end", stopReason: call ? "tool_use" : "end_turn",
            usage: parent ? { ...usage, costMicros: 0 } : first ? { ...usage, costMicros: 8 } : usage };
        },
      };
      const engine = createAgentEngine({ journal, modelPort });
      const parent = await engine.open("p", { ...spec, tools, governance: { budgetLease: client(account, derive) },
        ...(mode !== "unpriced" && { pricing }) }, "pi");
      try {
        let child: RunHandle;
        if (path === "delegate") {
          const result = await parent.waitForTerminal();
          expect(result.settlements.map(s => s.status)).toEqual([mode === "within" ? "ok" : "error"]);
          const fact = (await parent.getSnapshot())!.facts.find(f => f.type === "subrun_spawned");
          child = await engine.resume(fact!.childRunId);
        } else {
          await started.wait;
          child = await engine.spawnSubRun!("p", { runId: "c", input: "go", budgetSlice }, "ci");
        }
        const result = await child.waitForTerminal();
        expect(result.status).toBe(mode === "within" ? "completed" : "limit_exceeded");
        if (mode === "unpriced") expect(result.error?.code).toBe("cost_upper_bound_unverifiable");
        expect([childCalls, writes, account.snapshot().consumedCostMicros]).toEqual(
          mode === "unpriced" ? [0, 0, 0] : mode === "overrun" ? [1, 0, 8] : [2, 1, 13]);
      } finally { finish.open(); }
      expect((await parent.waitForTerminal()).status).toBe("completed");
    }, 15_000);
  }
});

// Hold the two ancestors before reservation so every charge before takeover belongs to a worker.
async function tree(journal: JournalPort, budgetLease: BudgetLease, maxTotalTokens: number | undefined, worker: ModelPort) {
  const finish = gate(), resume = gate(), metering = gate();
  const owner = createAgentEngine({ journal, modelPort: {
    canContinue: () => false,
    async countInputTokensUpperBound(req) {
      if (req.runId === "p") await finish.wait;
      else if (req.runId === "team") { metering.open(); await resume.wait; }
      else return worker.countInputTokensUpperBound!(req);
      return 3;
    },
    async *stream(req) {
      if (req.runId === "p" || req.runId === "team") yield { type: "turn_end", stopReason: "end_turn", usage };
      else yield* worker.stream(req);
    },
  } });
  const parent = await owner.open("p", { ...spec, governance: { budgetLease } }, "pi");
  const team = await owner.spawnSubRun!("p", { runId: "team", input: "team", budgetSlice: maxTotalTokens === undefined ? undefined : { maxTotalTokens } }, "ti");
  await metering.wait;
  return {
    spawn: (runId: string) => owner.spawnSubRun!("team", { runId, input: "work" }, runId),
    async close() {
      resume.open();
      try { await team.waitForTerminal(); }
      finally { finish.open(); await parent.waitForTerminal(); }
    },
  };
}

it.each(["wide", "soft", "different", "missing", "relaxed", "paid", "pending", "exact", "restricted",
  "new charge cap", "no prior slice", "tighten after payment", "wider child"])(
  "checks the original payer and remaining team slice on takeover (%s)", async mode => {
    const compact = ["paid", "pending", "exact", "tighten after payment"].includes(mode);
    const rootDir = compact ? await createTempDir("team") : undefined;
    const memory = new MemoryJournal();
    const store = (): JournalPort => rootDir ? new FileTransactionalJournal({ rootDir }) : memory;
    const journal = store();
    const account = new InMemoryBudgetLease(mode === "soft" || mode === "pending"
      ? { hardBudget: false } : { hardBudget: true, maxTotalTokens: 40 });
    const active = await tree(journal, client(account, mode === "wide" || mode === "paid"), mode === "no prior slice" ? undefined : 10, {
      canContinue: () => false, countInputTokensUpperBound: () => 3,
      async *stream() { yield { type: "turn_end", stopReason: "end_turn", usage: mode === "pending" ? undefined : usage }; },
    });
    try {
      if (compact) {
        const worker = await active.spawn("worker");
        expect((await worker.waitForTerminal()).status).toBe("completed");
        expect(account.snapshot()).toMatchObject(mode === "pending"
          ? { consumedTokens: 0, reservedPendingTokens: 5 } : { consumedTokens: 5, reservedPendingTokens: 0 });
        expect((await journal.compactRun!("worker")).compactedThroughVersion).toBeGreaterThan(0);
      }
      const other = new InMemoryBudgetLease({ hardBudget: true, maxTotalTokens: mode === "relaxed" ? 80 : 10 });
      const candidate = mode === "different" ? client(other, false, "B") : mode === "relaxed" ? client(other) : client(account);
      const deny = vi.fn(() => ({ granted: false, reason: "budget_exceeded" as const, reservedTokens: 0 }));
      if (mode === "restricted") candidate.deriveChildLease = () => ({ ...client(account), reserve: deny });
      if (mode === "new charge cap") candidate.deriveChildLease = slice =>
        account.deriveChildLease({ ...slice, maxCostMicros: 1 });
      if (["no prior slice", "tighten after payment", "wider child"].includes(mode)) {
        const maxTotalTokens = mode === "wider child" ? 40 : mode === "no prior slice" ? 1 : 9;
        candidate.deriveChildLease = slice => account.deriveChildLease({ ...slice, maxTotalTokens });
      }
      const reserve = vi.spyOn(candidate, "reserve");
      const governance = mode === "missing" ? undefined : { budgetLease: candidate };
      let sent = 0;
      const peer = createAgentEngine({ journal: store(), defaultGovernance: compact ? governance : undefined, modelPort: {
        canContinue: () => false, countInputTokensUpperBound: () => mode === "wider child" ? 9 : mode === "paid" || mode === "pending" ? 4 : 3,
        async *stream() { sent++; yield { type: "turn_end", stopReason: "end_turn", usage }; },
      } });
      const team = await peer.resume("team", compact ? undefined : { governance });
      const allowed = ["wide", "soft", "exact"].includes(mode);
      expect((await team.waitForTerminal()).status).toBe(allowed ? "completed" : "limit_exceeded");
      expect(sent).toBe(allowed ? 1 : 0);
      expect(reserve).toHaveBeenCalledTimes(sent);
      expect(deny).toHaveBeenCalledTimes(mode === "restricted" ? 1 : 0);
      expect(other.snapshot()).toMatchObject({ consumedTokens: 0, reservedPendingTokens: 0 });
      expect(account.snapshot()).toMatchObject({ consumedTokens: (compact && mode !== "pending" ? 5 : 0) + sent * 5,
        reservedPendingTokens: mode === "pending" ? 5 : 0 });
    } finally { await active.close(); }
  }, 15_000,
);

it("admits exactly two concurrent reservations of 60 in one 125-token team", async () => {
  const account = new InMemoryBudgetLease({ hardBudget: false });
  const start = gate(), confirm = gate(), requests: string[] = [], sent: string[] = [];
  let metered = 0;
  const active = await tree(new MemoryJournal(), {
    ...client(account),
    async reserve(req) {
      requests.push(req.runId);
      await confirm.wait;
      return account.reserve(req);
    },
  }, 125, {
    canContinue: () => false,
    async countInputTokensUpperBound() { if (++metered === 3) start.open(); await start.wait; return 58; },
    async *stream({ runId }) {
      sent.push(runId);
      yield { type: "turn_end", stopReason: "end_turn", usage: { ...usage, totalInputTokens: 58, cacheReadTokens: 56 } };
    },
  });
  try {
    const runs = await Promise.all(["one", "two", "three"].map(active.spawn));
    const statuses: string[] = [];
    const results = runs.map(async run => statuses.push((await run.waitForTerminal()).status));
    await vi.waitFor(() => {
      expect(requests).toHaveLength(2);
      expect(statuses).toEqual(["limit_exceeded"]);
    });
    expect(sent).toEqual([]);
    confirm.open();
    await Promise.all(results);
    expect(statuses.sort()).toEqual(["completed", "completed", "limit_exceeded"]);
    expect(sent.sort()).toEqual(requests.sort());
    expect(account.snapshot()).toMatchObject({ consumedTokens: 120, reservedPendingTokens: 0 });
  } finally { start.open(); confirm.open(); await active.close(); }
});
