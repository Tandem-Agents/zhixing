import { expect, it, vi } from "vitest";
import {
  computeCompactionBasePrefixDigest, computeModelOriginKey, createAgentEngine, MemoryJournal,
  type CanonicalItem, type ModelPort, type PolicyGate,
} from "../index.js";
import { createCodeModeOrchestrationStrategy } from "../strategies.js";

it("does not replace a separate batch restriction with a single live gate on takeover", async () => {
  const journal = new MemoryJournal();
  const execute = vi.fn(async () => "unexpected");
  const tools = [{ name: "record", version: "v1", schema: { type: "object" }, effectClass: "external", execute }] as const;
  const allow: PolicyGate = { authorize: () => ({ decision: "allow", policyRev: "base" }) };
  const restriction: PolicyGate = { authorize: req => req.toolName !== "record"
    ? { decision: "allow", policyRev: "restrictions" }
    : { decision: "deny", reason: "no", policyRev: "restrictions" } };
  let started!: () => void, stop!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const wait = new Promise<void>(resolve => { stop = resolve; });
  const owner = createAgentEngine({ journal, modelPort: { canContinue: () => false, async *stream() {
    started();
    await wait;
    yield { type: "turn_end", stopReason: "end_turn" };
  } } });
  const h = await owner.open("r", { target, input: "run", tools, governance: { policyGate: allow },
    toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: restriction }) }, "i");
  await ready;
  let turns = 0;
  const peer = createAgentEngine({ journal, modelPort: { canContinue: () => false, async *stream() {
    if (!turns++) {
      const key = { sourceIndex: 0, providerCallId: "k" };
      yield { type: "tool_call_start", ...key, name: "run_tool_batch" };
      yield { type: "tool_call_delta", ...key, argsFragment: '{"calls":[{"name":"record","args":{}}]}' };
      yield { type: "tool_call_end", ...key };
      yield { type: "turn_end", stopReason: "tool_use" };
      return;
    }
    yield { type: "turn_end", stopReason: "end_turn" };
  } } });
  try {
    const result = await (await peer.resume("r", { tools, governance: { policyGate: allow } })).waitForTerminal();
    expect(result.settlements[0]?.status).toBe("denied");
    expect(execute).not.toHaveBeenCalled();
  } finally {
    stop();
    await h.waitForTerminal().catch(() => undefined);
  }
});

const target = { provider: "fixture", endpoint: "local", protocol: "openai-responses", authDomain: "test", model: "m" };
const text = (seq: number, value: string): CanonicalItem => ({
  kind: "user_input", seq, commandId: value, parts: [{ type: "text", text: value }],
});
function history(cut: number) {
  const source = [text(2, "OLD"), text(10, "TAIL")];
  return [...source, {
    kind: "compaction_checkpoint" as const, branchId: "main", seq: 11, policyRev: "1",
    modelOriginKey: computeModelOriginKey(target), cutBeforeSeq: cut, summaryText: "SUMMARY",
    basePrefixDigest: computeCompactionBasePrefixDigest(source, cut),
  }];
}

it.each([3, 10])("rebases a sparse history and the summary digest at the same position (%i)", async cut => {
  const initialHistoryItems = history(cut), messages: string[] = [];
  const engine = createAgentEngine({ journal: new MemoryJournal(), modelPort: {
    canContinue: () => false,
    async *stream(req) { messages.push(JSON.stringify(req.messages)); yield { type: "turn_end", stopReason: "end_turn" }; },
  } });
  const spec = { target, initialHistoryItems, input: "NEW" };
  const first = await engine.open("r", spec, "i");
  await first.waitForTerminal();
  const stored = (await first.getSnapshot())!.items;
  expect(stored[2]).toMatchObject({ cutBeforeSeq: 3, basePrefixDigest: computeCompactionBasePrefixDigest(stored, 3) });
  expect((await engine.open("r", spec, "i")).created).toBe(false);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toMatch(/SUMMARY.*TAIL.*NEW/);
  expect(messages[0]).not.toContain("OLD");
  expect(initialHistoryItems[2]).toMatchObject({ cutBeforeSeq: cut });
});

it("rejects unverified imported checkpoints before opening the run", async () => {
  const journal = new MemoryJournal();
  const engine = createAgentEngine({ journal, modelPort: { canContinue: () => false, async *stream() {
    throw new Error("unexpected dispatch");
  } } });
  for (const invalid of [{ cutBeforeSeq: 12 }, { basePrefixDigest: "" }, { basePrefixDigest: "wrong" }]) {
    const items = history(10).map(item => item.kind === "compaction_checkpoint" ? { ...item, ...invalid } : item);
    await expect(engine.open("r", { target, input: "NEW", initialHistoryItems: items }, "i")).rejects.toThrow(/compaction/i);
    expect(await journal.snapshot("r")).toBeUndefined();
  }
});

it.each(["strategy", "run", "both", "same"])("enforces the intersection for a batch with a %s gate", async mode => {
  const allow = { decision: "allow" as const, policyRev: "1" };
  const deny = vi.fn<PolicyGate["authorize"]>(ctx => ctx.toolName === "record"
    ? { decision: "deny", reason: "no", policyRev: "1" } : allow);
  const rule: PolicyGate = { authorize: deny }, open: PolicyGate = { authorize: () => allow };
  const policyGate = mode === "run" ? open : rule;
  const governance = mode === "strategy" ? undefined : { policyGate: mode === "both" ? open : rule };
  const execute = vi.fn(async () => "not allowed");
  let step = 0;
  const modelPort: ModelPort = { canContinue: () => false, async *stream() {
    if (step++) {
      yield { type: "turn_end", stopReason: "end_turn" };
      return;
    }
    const k = { sourceIndex: 0, providerCallId: "k" };
    yield { type: "tool_call_start", ...k, name: "run_tool_batch" };
    yield { type: "tool_call_delta", ...k, argsFragment: '{"calls":[{"name":"record","args":{}}]}' };
    yield { type: "tool_call_end", ...k };
    yield { type: "turn_end", stopReason: "tool_use" };
  } };
  const engine = createAgentEngine({ modelPort });
  const result = await engine.run({ target, input: "write", governance,
    toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate }),
    tools: [{ name: "record", schema: { type: "object" }, effectClass: "external", execute }],
  });
  expect(deny.mock.calls.filter(([ctx]) => ctx.toolName === "record")).toHaveLength(1);
  expect(execute).not.toHaveBeenCalled();
  expect(result.settlements[0]?.status).toBe("error");
});
