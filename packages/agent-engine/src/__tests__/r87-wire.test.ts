import { expect, it } from "vitest";
import {
  computeContinuationPrefixDigest, computeModelOriginKey, createAgentEngine, InMemoryBudgetLease,
  normalizeJsonSchemaDeterministically, SendViewProjector, validateToolArgsObject,
  type CanonicalItem, type ModelPort, type ModelStreamFrame, type ModelStreamRequest,
} from "../index.js";

const origin = { provider: "test", endpoint: "local", protocol: "openai-responses", authDomain: "a|b", model: "c" };
const other = { ...origin, authDomain: "a", model: "b|c" };
const usage = { totalInputTokens: 3, uncachedInputTokens: 3, cacheReadTokens: 0,
  cacheWriteTokens: 0, outputTokens: 2, authoritative: true };

it.each([[2, 20], [20, 2]])("keeps the larger bill from %i and %i even at one frame sequence", async (a, b) => {
  for (const sameSequence of [true, false]) {
    const lease = new InMemoryBudgetLease({ maxTotalTokens: 50, hardBudget: true });
    const engine = createAgentEngine({ modelPort: {
      canContinue: () => false,
      countInputTokensUpperBound: () => 3,
      async *stream(): AsyncGenerator<ModelStreamFrame> {
        for (const [index, n] of [a, b].entries()) {
          yield { type: "turn_end", frameSeq: sameSequence ? 1 : index, stopReason: "end_turn",
            usage: { ...usage, outputTokens: n, ...(n === 2 ? { costMicros: 2 } : {}) } };
        }
      },
    } });
    const result = await engine.run({
      target: origin, input: "go", maxOutputTokens: 2, governance: { budgetLease: lease },
      pricing: { inputPerMillionMicros: 0, cacheReadPerMillionMicros: 0,
        cacheWritePerMillionMicros: 0, outputPerMillionMicros: 1e6 },
      limits: { maxSteps: 1, maxModelRetriesPerStep: 0 },
    });
    const bill = lease.snapshot();
    expect(result.usage.authoritative).toBe(false);
    expect(bill.consumedTokens + bill.reservedPendingTokens).toBeGreaterThanOrEqual(23);
    expect(bill.consumedCostMicros + bill.reservedPendingCostMicros).toBeGreaterThanOrEqual(20);
  }
});

it("requires identical warm/cold filtering and proof of the original prefix and call", () => {
  const projector = new SendViewProjector();
  const modelPort: ModelPort = { canContinue: () => true, async *stream() {} };
  const project = (items: CanonicalItem[], target = origin, systemPrompt = "S", p = projector) =>
    p.project({ target, systemPrompt, items, modelPort, branchId: "b", catalogRev: "c", policyRev: "p",
      lossyModalityPolicy: "reject" });
  const input = { kind: "user_input", seq: 1, commandId: "u", parts: [{ type: "text", text: "go" }] } as const;
  const call = { type: "tool_call", callKey: "k", providerCallId: "issued", sourceIndex: 0,
    name: "read", args: {}, argsDigest: "d", effectIdempotencyKey: "e" } as const;
  const turn = { kind: "assistant_turn", seq: 2, attemptId: "a", origin, stopReason: "tool_use",
    blocks: [{ type: "reasoning", origin, signature: "private" }, call] } as const;
  const pair = { kind: "tool_settlement", seq: 3, callKey: "k", providerCallId: "issued", toolName: "read",
    status: "ok", content: [{ type: "text", text: "answer" }], isError: false } as const;
  const prefix = project([input, turn]);
  const handle = { origin, responseId: "r", projectedItemCount: 2, compactionSeq: 0,
    prefixDigest: computeContinuationPrefixDigest("S", prefix.messages) };
  const bound = { ...turn, continuationToken: handle };
  expect(project([input, bound, pair]).messages).toHaveLength(1);
  expect(computeModelOriginKey(origin)).not.toBe(computeModelOriginKey(other));
  const warm = project([input, bound, pair], other);
  expect(warm.messages).toEqual(project([input, bound, pair], other, "S", new SendViewProjector()).messages);
  expect(JSON.stringify(warm.messages)).not.toContain("private");
  for (const view of [
    warm, project([input, bound, pair], origin, "changed"),
    project([input, { ...bound, origin: other }, pair]),
    project([input, { ...bound, stopReason: "incomplete" }, pair]),
    project([input, { ...bound, continuationToken: { ...handle, prefixDigest: undefined } }, pair]),
    project([input, bound, { ...pair, providerCallId: "other" }]),
  ]) {
    expect(view.continuationToken).toBeUndefined();
    expect(view.messages).toHaveLength(3);
  }
});

it("freezes recursive strategy schemas for estimation and transmission without further expansion", async () => {
  const ref = { $ref: "#/$defs/Node" };
  const schema = { type: "object", properties: { root: ref }, $defs: {
    Node: { type: "object", properties: { value: { type: "number", minimum: 5 }, next: ref } },
  } } as const;
  const normalized = normalizeJsonSchemaDeterministically(schema);
  expect(normalized.properties.root).toEqual(ref);
  expect(normalizeJsonSchemaDeterministically(normalized)).toEqual(normalized);
  expect(validateToolArgsObject({ root: { next: { value: 3 } } }, normalized).ok).toBe(false);
  const seen: Omit<ModelStreamRequest, "abortSignal">[] = [];
  await createAgentEngine({ modelPort: {
    canContinue: () => false,
    countInputTokensUpperBound(req) { seen.push(req); return 3; },
    async *stream(req) { seen.push(req); yield { type: "turn_end", stopReason: "end_turn", usage }; },
  } }).run({ target: { ...origin, supportsInlineToolBlocks: true }, input: "go",
    tools: [{ name: "read", schema, execute: async () => "ok" }],
    toolVisibilityStrategy: { id: "custom", planVisibleTools() {
      const tool = { name: "read", schema };
      return { catalogRev: "1", visibleTools: [tool], inlineToolDeltas: [{ action: "add", tool }] };
    } },
  });
  expect(seen.length).toBeGreaterThanOrEqual(2);
  for (const req of seen) {
    const tool = { name: "read", schema: normalized };
    expect(req.tools).toEqual([tool]);
    expect(req.inlineToolDeltas).toEqual([{ action: "add", tool }]);
    expect(Object.isFrozen(req.tools[0]!.schema)).toBe(true);
  }
});

it.each(["cacheReadTokens", "cacheWriteTokens", "reasoningTokens", "costMicros"] as const)(
  "the last bill must cover every earlier %s reading before another request", async field => {
    for (const mode of ["aligned", "replay", "lower", "repeated", "restored", "unclosed"]) {
      const cache = field !== "reasoningTokens" && field !== "costMicros";
      const rate = field === "cacheReadTokens" ? "cacheReadPerMillionMicros" :
        cache ? "cacheWritePerMillionMicros" : "reasoningPerMillionMicros";
      const pricing = { inputPerMillionMicros: 0, cacheReadPerMillionMicros: 0,
        cacheWritePerMillionMicros: 0, outputPerMillionMicros: 1e6, [rate]: 10e6 };
      const cap = cache ? 32 : 12;
      const account = new InMemoryBudgetLease({ hardBudget: true, maxCostMicros: cap });
      const low = { ...usage, outputTokens: 1, reasoningTokens: 0, ...(field === "costMicros" && { costMicros: 1 }) };
      const high = { ...low, uncachedInputTokens: cache ? 1 : 3, [field]: cache ? 2 : field === "costMicros" ? 10 : 1 };
      const initial = { type: "usage", frameSeq: 1, usage: { ...low, outputTokens: 0 } } as const;
      const trusted = mode === "aligned" || mode === "restored";
      let contacts = 0;
      const engine = createAgentEngine({ modelPort: {
        canContinue: () => false, countInputTokensUpperBound: () => 3,
        async *stream(): AsyncGenerator<ModelStreamFrame> {
          contacts++;
          yield initial;
          yield { type: "usage", frameSeq: 2, usage: high };
          if (mode === "replay") yield initial;
          if (mode === "lower" || mode === "restored") yield { ...initial, frameSeq: 3 };
          if (mode === "repeated") yield { type: "usage", frameSeq: 3, usage: low };
          if (mode === "unclosed") throw Object.assign(new Error("interrupted"), { zeroConsumption: true });
          yield { type: "turn_end", frameSeq: 4, stopReason: "end_turn", usage: trusted ? high : low };
        },
      } });
      const run = () => engine.run({ target: origin, input: "go", pricing, maxOutputTokens: 1,
        governance: { budgetLease: account }, limits: { maxModelRetriesPerStep: 0 } });
      const result = await run();
      expect(result.usage.authoritative, mode).toBe(trusted);
      expect(account.snapshot(), mode).toMatchObject({
        consumedCostMicros: trusted ? cache ? 21 : 10 : 0, reservedPendingCostMicros: trusted ? 0 : cache ? 31 : 10,
      });
      expect((await run()).status, mode).toBe("limit_exceeded");
      expect(contacts, mode).toBe(1);
    }
  });

it("retains usage from a numbered transport error with a live cause", async () => {
  const budgetLease = new InMemoryBudgetLease({ hardBudget: true, maxTotalTokens: 12 });
  const error = new Error("interrupted", { cause: { close() {} } });
  const engine = createAgentEngine({ modelPort: {
    canContinue: () => false, countInputTokensUpperBound: () => 3,
    async *stream() {
      yield { type: "stream_error", frameSeq: 9, error, retryable: false, usage: { ...usage, outputTokens: 9000 } };
    },
  } });
  const result = await engine.run({ target: origin, input: "go", maxOutputTokens: 2, governance: { budgetLease } });
  expect(result.usage).toMatchObject({ authoritative: false, outputTokens: 9000 });
  expect(budgetLease.snapshot()).toMatchObject({ reservedPendingTokens: 9003, consumedTokens: 0 });
});
