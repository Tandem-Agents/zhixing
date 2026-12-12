import { createTempDir } from "@zhixing-ai/test-utils";
import { describe, expect, it } from "vitest";
import {
  createAgentEngine, DefaultPolicyGate, FileTransactionalJournal, InMemoryBudgetLease, MemoryJournal,
  type EngineRunSpec, type JournalPort, type ModelPort, type ModelTargetDescriptor,
} from "../durable.js";

const target = { provider: "fixture", endpoint: "local", authDomain: "test", protocol: "openai-responses", model: "one" };
const usage = { totalInputTokens: 3, uncachedInputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 2, authoritative: true };
const rates = (price: number) => ({
  inputPerMillionMicros: price * 1e6, cacheReadPerMillionMicros: price * 1e6,
  cacheWritePerMillionMicros: price * 1e6, outputPerMillionMicros: price * 1e6,
});
async function store(mode: string): Promise<JournalPort | undefined> {
  if (mode === "private") return undefined;
  if (mode === "memory") return new MemoryJournal();
  return new FileTransactionalJournal({ rootDir: await createTempDir("governance") });
}

it.each([false, true])("uses the actual parent authority even when the child was claimed first (deny=%s)", async deny => {
  const journal = new MemoryJournal();
  const checked: string[] = [], writes: string[] = [];
  const tools: EngineRunSpec["tools"] = [{ name: "save", effectClass: "external", schema: { type: "object" },
    execute: async (_args, ctx) => { writes.push(ctx.runId); return "ok"; } }];
  const pause = () => {
    let release!: () => void;
    const ready = new Promise<void>(resolve => { release = resolve; });
    return { ready, release };
  };
  const oldParent = pause(), oldChild = pause(), oldEnd = pause(), claimed = pause(), entered = pause();
  const end = pause(), fire = pause();
  const make = (old: boolean) => {
    const seen = new Set<string>();
    return createAgentEngine({ journal, modelPort: { canContinue: () => false, async *stream({ runId }) {
      if (old) {
        (runId === "p" ? oldParent : oldChild).release();
        await oldEnd.ready;
      } else if (runId === "p") {
        claimed.release();
        await end.ready;
      } else if (!seen.has(runId)) {
        seen.add(runId);
        entered.release();
        await fire.ready;
        const key = { sourceIndex: 0, providerCallId: "k" };
        yield { ...key, type: "tool_call_start", name: "save" };
        yield { ...key, type: "tool_call_delta", argsFragment: "{}" };
        yield { ...key, type: "tool_call_end" };
        yield { type: "turn_end", stopReason: "tool_use", usage };
        return;
      }
      yield { type: "turn_end", stopReason: "end_turn", usage };
    } } });
  };
  const source = make(true), next = make(false);
  try {
    const p = await source.open("p", { target, tools, input: "parent", limits: { deadlineMs: 10_000 } }, "pi");
    await oldParent.ready;
    const c = await source.spawnSubRun!("p", { runId: "c", input: "child" }, "ci");
    await oldChild.ready;
    const child = await next.resume("c", { tools });
    await entered.ready;
    const parent = await next.resume("p", { tools, governance: { policyGate: { authorityId: "guard", authorize(ctx) {
      checked.push(ctx.runId);
      return deny ? { decision: "deny", reason: "closed", policyRev: "1" } : { decision: "allow", policyRev: "1" };
    } } } });
    await claimed.ready;
    fire.release();
    expect((await child.waitForTerminal()).settlements.map(s => s.status)).toEqual([deny ? "denied" : "ok"]);
    expect(checked).toContain("c");
    expect(writes).toEqual(deny ? [] : ["c"]);
    end.release();
    await parent.waitForTerminal();
    oldEnd.release();
    await Promise.allSettled([p.waitForTerminal(), c.waitForTerminal()]);
  } finally { end.release(); oldEnd.release(); fire.release(); }
}, 15_000);

describe.each(["private", "memory", "file"])("declared governance on %s", mode => {
  it("includes stable policy and quota facts in the named request without hashing live balances", async () => {
    const journal = await store(mode);
    let calls = 0;
    const modelPort: ModelPort = {
      canContinue: () => false, countInputTokensUpperBound: () => 3,
      async *stream() {
        calls++;
        yield { type: "text_delta", text: "ok" };
        yield { type: "turn_end", stopReason: "end_turn", usage };
      },
    };
    const engine = createAgentEngine({ modelPort, journal });
    const request = (names: string[], cap: number, leaseId?: string, requireApproval = false): EngineRunSpec => ({
      target, input: "request", maxOutputTokens: 2, governance: {
        budgetLease: new InMemoryBudgetLease({ maxTotalTokens: cap, hardBudget: true, leaseId }),
        policyGate: new DefaultPolicyGate({ allowedTools: names, approvalRequiredTools: requireApproval ? ["a"] : [] }),
      },
    });
    const spec = request(["a","b"], 5000);
    const terminal = await (await engine.open("r", spec, "i")).waitForTerminal();
    expect(terminal.status).toBe("completed");
    for (const same of [spec, request(["b","a"], 5000)]) {
      expect((await engine.open("r", same, "i")).created).toBe(false);
    }
    for (const changed of [request([],5000), request(["a","b"],1), request(["a","b"],5000,"other"),
      request(["a","b"],5000,undefined,true)]) {
      await expect(engine.open("r", changed, "i")).rejects.toMatchObject({ code: "idempotency_conflict" });
    }
    expect(calls).toBe(1);
  }, 15_000);

  it("keeps named parent and child retries stable after a live revocation without granting new starts", async () => {
    const journal = await store(mode);
    let entered!: () => void, release!: () => void, starts = 0;
    const active = new Promise<void>(r => { entered = r; });
    const hold = new Promise<void>(r => { release = r; });
    const turns: string[] = [];
    const engine = createAgentEngine({ journal, modelPort: {
      canContinue: () => false,
      async *stream({ runId }) {
        turns.push(runId);
        if (runId === "p" && turns.length === 1) {
          entered();
          await hold;
          const call = { providerCallId: "r", sourceIndex: 0 };
          yield { type: "tool_call_start", ...call, name: "read" };
          yield { type: "tool_call_delta", ...call, argsFragment: "{}" };
          yield { type: "tool_call_end", ...call };
          yield { type: "turn_end", stopReason: "tool_use" };
          return;
        }
        yield { type: "text_delta", text: "done" };
        yield { type: "turn_end", stopReason: "end_turn" };
      },
    } });
    const policy = () => new DefaultPolicyGate({ allowedTools: ["read"] });
    const spec: EngineRunSpec = {
      target, input: "start", governance: { policyGate: policy() },
      tools: [{ name: "read", schema: { type: "object" }, effectClass: "pure_read",
        async execute() { starts++; return "read"; } }],
    };
    const parent = await engine.open("p", spec, "pi");
    const childSpec = { runId: "c", input: "child", allowedTools: ["read"] };
    const spawn = () => engine.spawnSubRun!("p", childSpec, "ci");
    try {
      await active;
      const child = await (await spawn()).waitForTerminal();
      await engine.submit("p", "revoke", { type: "revoke_permission", toolName: "read" });
      expect((await engine.open("p", spec, "pi")).created).toBe(false);
      expect((await engine.open("p", { ...spec, governance: { policyGate: policy() } }, "pi")).created).toBe(false);
      expect(await (await spawn()).waitForTerminal()).toEqual(child);
      await expect(engine.spawnSubRun!("p", { ...childSpec, allowedTools: [] }, "ci"))
        .rejects.toMatchObject({ code: "idempotency_conflict" });
    } finally { release(); }
    const terminal = await parent.waitForTerminal();
    expect(terminal.settlements[0]?.status).toBe("denied");
    expect(await (await engine.open("p", spec, "pi")).waitForTerminal()).toEqual(terminal);
    expect(starts).toBe(0);
    expect(turns).toEqual(["p","c","p"]);
  }, 15_000);

  it("reserves the actual rate for the child's origin, or rejects before a billable call", async () => {
    const journal = await store(mode);
    const root = new InMemoryBudgetLease({ maxCostMicros: 12, hardBudget: true });
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>(r => { enter = r; });
    const held = new Promise<void>(r => { release = r; });
    const sent: string[] = [];
    const engine = createAgentEngine({ journal, modelPort: {
      canContinue: () => false, countInputTokensUpperBound: () => 3,
      async *stream(req) {
        sent.push(req.runId);
        if (req.runId === "p") { enter(); await held; }
        yield { type: "text_delta", text: "ok" };
        yield { type: "turn_end", stopReason: "end_turn",
          usage: { ...usage, costMicros: req.target.model === target.model ? 5 : 50 } };
      },
    } });
    const parent = await engine.open("p", {
      target, input: "begin", maxOutputTokens: 2, pricing: rates(1), governance: { budgetLease: root },
    }, "i");
    await entered;
    try {
      const child = async (runId: string, next: Partial<ModelTargetDescriptor>, price?: number) => {
        const run = await engine.spawnSubRun!("p", {
          runId, target: { ...target, ...next }, input: runId, ...(price ? { pricing: rates(price) } : {}),
        }, runId);
        return (await run.waitForTerminal()).status;
      };
      expect(await child("unknown", { model: "two" })).toBe("limit_exceeded");
      expect(await child("other-account", { authDomain: "another" })).toBe("limit_exceeded");
      expect(await child("expensive", { model: "two" }, 10)).toBe("limit_exceeded");
      expect(await child("same", { contextWindow: 8192 })).toBe("completed");
    } finally { release(); }
    expect((await parent.waitForTerminal()).status).toBe("completed");
    expect(sent).toEqual(["p", "same"]);
    expect(root.snapshot().consumedCostMicros).toBe(10);
  }, 25_000);
});
