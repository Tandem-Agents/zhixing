import { createHash } from "node:crypto";
import { createTempDir } from "@zhixing-ai/test-utils";
import { canonicalJsonStringify } from "../schema-validator.js";
import { describe, expect, it } from "vitest";
import {
  createAgentEngine, DurableRecoveryOrchestrator, FileTransactionalJournal, MemoryJournal,
  ResourceLockCoordinator, WriterLivenessTracker,
  type EngineToolSpec, type JournalRecord, type ModelPort, type ModelStreamFrame,
} from "../durable.js";
import { effectKey, modelCall, nestedCall, toolAttemptId } from "../call-identity.js";

const target = { provider: "fixture", endpoint: "local", authDomain: "test", protocol: "openai-responses", model: "m" };
const usage = { totalInputTokens: 2, uncachedInputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0,
  outputTokens: 1, authoritative: true };

describe("Call identity across execution, projection and recovery", () => {
  it.each(["private", "shared", "file"])("pairs same-name calls once per source (%s)", async mode => {
    const journal = mode === "private" ? undefined : mode === "shared" ? new MemoryJournal() :
      new FileTransactionalJournal({ rootDir: await createTempDir("r67-identity") });
    const ids = ["x", "x:nested:0", "x:item:0", "x%3Anested%3A0", "", "4", "", "index:4"];
    const sent: string[] = [], returned: string[] = [], calls: string[] = [], effects: string[] = [];
    let turn = 0;
    let firstAttempt = "";
    const modelPort: ModelPort = {
      canContinue: () => false,
      async *stream(req): AsyncIterable<ModelStreamFrame> {
        firstAttempt ||= req.attemptId;
        if (++turn === 3) {
          for (const msg of req.messages) for (const block of msg.blocks) {
            if (block.type === "tool_call") sent.push(block.providerCallId);
            if (block.type === "tool_result") returned.push(block.toolCallId);
          }
          yield { type: "text_delta", text: "done" };
          yield { type: "turn_end", stopReason: "end_turn", usage };
          return;
        }
        for (const [sourceIndex, providerCallId] of (turn === 1 ? ids : ["x"]).entries()) {
          const source = { sourceIndex, providerCallId };
          const name = turn === 1 && sourceIndex === 0 ? "outer" : "leaf";
          yield { type: "tool_call_start", ...source, name };
          yield { type: "tool_call_delta", ...source, argsFragment: "{}" };
          yield { type: "tool_call_end", ...source };
        }
        yield { type: "turn_end", stopReason: "tool_use", usage };
      },
    };
    const tools = ["outer", "leaf"].map<EngineToolSpec>(name => ({
      name, schema: { type: "object" }, effectClass: "external", conflictDomain: name,
      resolveResources: () => ["report:" + name],
      async execute(_, ctx) {
        calls.push(ctx.callKey);
        effects.push(ctx.effectIdempotencyKey);
        return name === "outer" ? (await ctx.invokeNestedTool!("leaf", {})).status : "ok";
      },
    }));
    const engine = createAgentEngine({ journal, modelPort });
    const run = await engine.open("r", { target, input: "go", tools }, "input");
    const end = await run.waitForTerminal();
    expect(end.status).toBe("completed");
    expect(end.settlements.map(s => s.providerCallId)).toEqual([...ids, "x"]);
    expect(new Set(sent).size).toBe(ids.length + 1);
    expect(returned).toEqual(sent);
    expect(calls).toHaveLength(ids.length + 2);
    expect(new Set(calls).size).toBe(calls.length);
    expect(new Set(effects).size).toBe(calls.length);
    expect(firstAttempt).toMatch(/^r:.*:step-1:try-0$/);
    const root = `${firstAttempt}:x`;
    expect(calls).toContain(root);
    expect(calls).toContain(root + ":nested:0");
    expect(effects).toContain("r:" + root);
    if (!journal) return;
    const snap = await journal.snapshot("r");
    const settled = snap!.facts.flatMap(f => f.type === "tool_settled" ? [f.settlement] : []);
    expect(settled.map(s => s.callKey).sort()).toEqual(calls.sort());
    expect(settled.filter(s => s.nested)).toMatchObject([{ nested: { parentCallKey: root, index: 0 } }]);
  }, 20_000);

  it("separates model IDs, index-only frames, repairs, child paths and writer epochs", () => {
    const attempt = toolAttemptId("r", 1, 1, 0);
    const root = modelCall(attempt, "x", 0);
    const deep = nestedCall(nestedCall(root, 0), 1);
    const identities = [deep, modelCall(attempt, "x:nested:0:nested:1", 1), modelCall(attempt, "", 2),
      modelCall(attempt, "2", 3), modelCall(attempt, "repair:0", 4), modelCall(attempt, "repaired_1_0", 0, true),
      modelCall(attempt, "repaired_1_0", 0), modelCall(attempt, "\ud800:%3A", 5)];
    expect(new Set(identities.map(id => id.callKey)).size).toBe(identities.length);
    expect(toolAttemptId("r:e2", 1, 1, 0)).not.toBe(toolAttemptId("r", 2, 1, 0));
  });

  it("accepts an unchanged historical opening without weakening its identity", async () => {
    const journal = new MemoryJournal();
    const input = [{ type: "text" as const, text: "original" }];
    const old = {
      target, input, systemPrompt: "", catalogRev: "catalog-rev-1", maxOutputTokens: null, temperature: null,
      stopSequences: null, pricing: null, pricingKnown: false, lossyModalityPolicy: "reject",
      exposeRawReasoningProgress: false, initialContext: null, limits: null, branchId: "main",
      metadata: null, toolVisibilityStrategyId: null, contextTransformId: null, tools: [],
    };
    const payloadDigest = createHash("sha256").update(canonicalJsonStringify(old)).digest("hex");
    await journal.openRun({
      runId: "history", inputId: "legacy", payloadDigest, writerEpoch: 1, persistedSpec: { target },
      initialEntries: [
        { kind: "fact", event: { channel: "fact", type: "run_opened", runId: "history", version: 1, seq: 1, inputId: "legacy", initialHistoryLength: 0 } },
        { kind: "canonical", item: { kind: "user_input", commandId: "legacy", seq: 2, deliveryMode: "initial", parts: input } },
      ],
    });
    const engine = createAgentEngine({ journal, modelPort: { canContinue: () => false, stream: () => { throw Error("unexpected model replay"); } } });
    const handle = await engine.open("history", { input, target }, "legacy");
    expect(handle.created).toBe(false);
    expect((await handle.getSnapshot())?.openPayloadDigest).toBe(payloadDigest);
    await expect(engine.open("history", { input: "changed", target }, "legacy")).rejects.toMatchObject({ code: "idempotency_conflict" });
  });

  it("reads legacy child paths once, respects model roots and retains the original effect key", async () => {
    const journal = new MemoryJournal();
    const opening = await journal.openRun({ runId: "r", inputId: "i", writerEpoch: 1, payloadDigest: "p" });
    function intent(key: string, sourceIndex: number): Extract<JournalRecord["entry"], { kind: "dispatch_intent" }> {
      return { kind: "dispatch_intent", callKey: "a:" + key, providerCallId: key, sourceIndex, toolName: "same",
        args: {}, argsDigest: "d", effectClass: "external", targetResources: ["report:A"], conflictDomain: "report",
        effectIdempotencyKey: "old-" + key, writerLiveness: "terminated_verified", effectOutcome: "pending" };
    }
    await journal.append("r", opening.version, 1, [
      { kind: "in_flight_turn", state: {
        step: 1, attemptId: "a", origin: target, stopReason: "tool_use", lastAssistantText: "",
        stepToolSnapshots: {}, mutationsUnlocked: true,
        assistantBlocks: ["x", "x:nested:0"].map((id, sourceIndex) => ({
          type: "tool_call", name: "same", args: {}, argsDigest: "d", sourceIndex, callKey: "a:" + id,
          providerCallId: id, effectIdempotencyKey: "old-" + id,
        })),
      } },
      intent("x", 0), intent("x:nested:0", 1), intent("x:item:0", 0), intent("x:item:0:nested:1", 0),
    ]);
    const recovery = new DurableRecoveryOrchestrator(journal, new ResourceLockCoordinator(), new WriterLivenessTracker());
    const state = await recovery.reconstructRunState("r");
    const original = state!.nestedCalls!.get("a:x")!.get(0)!;
    expect(original.callKey).toBe("a:x:item:0");
    expect(effectKey("r", original)).toBe("old-x:item:0");
    expect(state!.nestedCalls!.get(original.callKey)?.get(1)?.callKey).toBe("a:x:item:0:nested:1");
    expect(state!.allIntentsByCallKey.get("a:x:nested:0")?.nested).toBeUndefined();
  });
});
