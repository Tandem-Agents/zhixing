import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import {
  CapabilityMismatchError,
  CausalToolScheduler,
  DefaultPolicyGate,
  DualSpeedEventHub,
  ExecutionSlotLimiter,
  IdempotencyConflictError,
  InMemoryBudgetLease,
  MemoryJournal,
  ResourceLockCoordinator,
  SendViewProjector,
  UnsupportedSchemaKeywordError,
  assertSupportedToolSchema,
  computeCompactionBasePrefixDigest,
  createAgentEngine,
  normalizeJsonSchemaDeterministically,
  parseAndValidateToolArgs,
  resolveTerminalStatus,
  resourceKeysOverlap,
  runAgent,
  validateToolArgsObject,
  type BudgetLease,
  type CanonicalItem,
  type EngineRunSpec,
  type EngineToolSpec,
  type FactEvent,
  type JournalPort,
  type ModelPort,
  type ModelStreamFrame,
  type ModelStreamRequest,
  type ModelTargetDescriptor,
  type NormalizedTokenUsage,
  type PolicyGate,
  type ProgressEvent,
  type RunHandle,
} from "../index.js";
import {
  createCodeModeOrchestrationStrategy,
  createContextTransformPipeline,
  createOnDemandToolSearchStrategy,
} from "../strategies.js";

const DEFAULT_TARGET: ModelTargetDescriptor = {
  provider: "mock",
  endpoint: "https://mock.local/v1",
  authDomain: "default",
  protocol: "openai-responses",
  model: "gpt-test-1",
  contextWindow: 128_000,
  maxOutputTokens: 4096,
  supportedModalities: ["image"],
};

function makeScriptedModelPort(
  steps: readonly ((req: ModelStreamRequest) => AsyncIterable<ModelStreamFrame>)[],
  opts?: { readonly canContinueFn?: ModelPort["canContinue"] },
): {
  readonly port: ModelPort;
  readonly requests: ModelStreamRequest[];
} {
  const requests: ModelStreamRequest[] = [];
  let callIdx = 0;

  const port: ModelPort = {
    canContinue:
      opts?.canContinueFn ??
      ((prev, next) =>
        prev.protocol === next.protocol &&
        prev.provider === next.provider &&
        prev.endpoint === next.endpoint &&
        prev.authDomain === next.authDomain &&
        prev.model === next.model),
    async *stream(req) {
      requests.push(req);
      const handler = steps[callIdx++];
      if (!handler) {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, text: "done" };
        yield {
          type: "turn_end",
          frameSeq: 3,
          stopReason: "end_turn",
          usage: {
            totalInputTokens: 100,
            uncachedInputTokens: 100,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            outputTokens: 10,
            authoritative: true,
          },
        };
        return;
      }
      yield* handler(req);
    },
  };

  return { port, requests };
}

describe("@zhixing-ai/agent-engine core control surface, scheduling, projection & strategies", () => {
  it("enforces schema validation with zero {} fallback on malformed/truncated args", () => {
    const schema = {
      type: "object" as const,
      properties: {
        path: { type: "string" },
        count: { type: "integer", minimum: 1 },
      },
      required: ["path"],
      additionalProperties: false,
    };

    expect(parseAndValidateToolArgs('{"path":', schema).ok).toBe(false);
    expect(parseAndValidateToolArgs("null", schema).ok).toBe(false);
    expect(parseAndValidateToolArgs('["a"]', schema).ok).toBe(false);
    expect(parseAndValidateToolArgs("{}", schema).ok).toBe(false);
    expect(parseAndValidateToolArgs('{"path":"a","extra":1}', schema).ok).toBe(false);
    expect(parseAndValidateToolArgs('{"path":"a","count":0}', schema).ok).toBe(false);

    const valid = parseAndValidateToolArgs('{"path":"a.txt","count":2}', schema);
    expect(valid.ok).toBe(true);
    expect(valid.value).toEqual({ path: "a.txt", count: 2 });

    const normA = normalizeJsonSchemaDeterministically({
      type: "object",
      required: ["b", "a"],
      properties: {
        b: { type: "number" },
        a: { type: "string" },
      },
    });
    const normB = normalizeJsonSchemaDeterministically({
      type: "object",
      properties: {
        a: { type: "string" },
        b: { type: "number" },
      },
      required: ["a", "b"],
    });
    expect(JSON.stringify(normA)).toBe(JSON.stringify(normB));
  });

  it("prevents deadlocks under reverse-ordered multi-key locks and isolates conflict domains", async () => {
    const locks = new ResourceLockCoordinator();
    const order: string[] = [];

    const p1 = (async () => {
      const lease = await locks.acquire(["fs:id:1:200", "fs:id:1:100"], "write");
      order.push("p1:acquired");
      await new Promise((r) => setTimeout(r, 20));
      order.push("p1:releasing");
      lease.release();
    })();

    const p2 = (async () => {
      const lease = await locks.acquire(["fs:id:1:100", "fs:id:1:200"], "write");
      order.push("p2:acquired");
      lease.release();
    })();

    // Independent peripheral domain must run concurrently without waiting for workspace write lock!
    const p3 = (async () => {
      const lease = await locks.acquire(["domain:network-fetch:*"], "write");
      order.push("p3:network-acquired");
      lease.release();
    })();

    await Promise.all([p1, p2, p3]);
    expect(order).toContain("p3:network-acquired");
    expect(order.indexOf("p1:releasing")).toBeLessThan(order.indexOf("p2:acquired"));
  });

  it("dispatches pure_read early mid-stream, shields mutations on max_tokens, and settles out-of-order calls in sourceIndex order", async () => {
    const startedEarly: string[] = [];
    let readStartedBeforeTurnEnd = false;
    let mutationExecuted = false;

    const readTool: EngineToolSpec = {
      name: "read_file",
      schema: { type: "object", properties: { p: { type: "string" } }, required: ["p"] },
      effectClass: "pure_read",
      conflictDomain: "workspace",
      resolveResources: (a) => [`fs:path:${String(a.p)}`],
      execute: async (a) => {
        startedEarly.push(String(a.p));
        await new Promise((r) => setTimeout(r, 15));
        return `content:${String(a.p)}`;
      },
    };

    const writeTool: EngineToolSpec = {
      name: "write_file",
      schema: { type: "object", properties: { p: { type: "string" } }, required: ["p"] },
      effectClass: "stateful_local",
      conflictDomain: "workspace",
      resolveResources: (a) => [`fs:path:${String(a.p)}`],
      execute: async () => {
        mutationExecuted = true;
        return "wrote";
      },
    };

    // Case A: max_tokens truncation shield + causal barrier + out-of-order closure:
    //   - Call 0 (write a.txt) and Call 1 (pure_read b.txt) both open;
    //   - Call 1 closes BEFORE Call 0 -> causal barrier holds Call 1 while Call 0's target is unknown;
    //   - Once Call 0 closes with disjoint "a.txt", Call 1 (pure_read) IMMEDIATELY launches mid-stream BEFORE turn_end,
    //     while Call 0 (write) remains held by the mutation truncation shield until turn_end!
    //   - turn_end arrives with stopReason: "max_tokens" -> Call 0 NEVER executes, yet settlements commit in strict sourceIndex order [c0, c1]!
    let heldWhilePredecessorUnknown = false;
    const { port: truncPort } = makeScriptedModelPort([
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "c0", name: "write_file" };
        yield { type: "tool_call_start", frameSeq: 3, sourceIndex: 1, providerCallId: "c1", name: "read_file" };
        yield { type: "tool_call_delta", frameSeq: 4, sourceIndex: 1, providerCallId: "c1", argsFragment: '{"p":"b.txt"}' };
        yield { type: "tool_call_end", frameSeq: 5, sourceIndex: 1, providerCallId: "c1" };
        await new Promise((r) => setTimeout(r, 10));
        heldWhilePredecessorUnknown = !startedEarly.includes("b.txt");
        yield { type: "tool_call_delta", frameSeq: 6, sourceIndex: 0, providerCallId: "c0", argsFragment: '{"p":"a.txt"}' };
        yield { type: "tool_call_end", frameSeq: 7, sourceIndex: 0, providerCallId: "c0" };
        await new Promise((r) => setTimeout(r, 10));
        readStartedBeforeTurnEnd = startedEarly.includes("b.txt");
        yield {
          type: "turn_end",
          frameSeq: 8,
          stopReason: "max_tokens",
          usage: {
            totalInputTokens: 50,
            uncachedInputTokens: 50,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            outputTokens: 40,
            authoritative: true,
          },
        };
      },
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, text: "recovered after truncation" };
        yield {
          type: "turn_end",
          frameSeq: 3,
          stopReason: "end_turn",
          usage: {
            totalInputTokens: 80,
            uncachedInputTokens: 80,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            outputTokens: 10,
            authoritative: true,
          },
        };
      },
    ]);

    const terminal = await runAgent(truncPort, {
      target: DEFAULT_TARGET,
      input: "test early read & truncation shield",
      tools: [readTool, writeTool],
    });

    expect(heldWhilePredecessorUnknown).toBe(true);
    expect(readStartedBeforeTurnEnd).toBe(true);
    expect(mutationExecuted).toBe(false);
    expect(terminal.status).toBe("completed");
    // Strict sourceIndex order: c0 (index 0) settled BEFORE c1 (index 1) even though c1 finished first!
    expect(terminal.settlements.map((s) => s.providerCallId)).toEqual(["c0", "c1"]);
    expect(terminal.settlements[0]?.isError).toBe(true);
    expect(terminal.settlements[0]?.notStartedReason).toBe("truncated_before_turn_end");
    expect(terminal.settlements[1]?.isError).toBe(false);
  });

  it("refuses cross-restart durable actions pre-dispatch on non-durable MemoryJournal with zero side effects", async () => {
    let sideEffectRan = false;
    const durableTool: EngineToolSpec = {
      name: "wire_transfer",
      schema: { type: "object", properties: { amount: { type: "number" } }, required: ["amount"] },
      effectClass: "external",
      durabilityRequirement: "durable_journal_required",
      execute: async () => {
        sideEffectRan = true;
        return "transferred";
      },
    };

    const { port } = makeScriptedModelPort([
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "t1", name: "wire_transfer" };
        yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "t1", argsFragment: '{"amount":100}' };
        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "t1" };
        yield {
          type: "turn_end",
          frameSeq: 5,
          stopReason: "tool_use",
          usage: {
            totalInputTokens: 30,
            uncachedInputTokens: 30,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            outputTokens: 15,
            authoritative: true,
          },
        };
      },
    ]);

    const terminal = await runAgent(
      port,
      {
        target: DEFAULT_TARGET,
        input: "transfer funds",
        tools: [durableTool],
      },
      { journal: new MemoryJournal() },
    );

    expect(sideEffectRan).toBe(false);
    expect(terminal.status).toBe("failed");
    expect(terminal.durabilityRequired?.reason).toBe("non_replayable_durable_write");
    expect(terminal.error?.code).toBe("durability_required");
  });

  it("converges deterministically on terminateAfterCall:true across ok, isError, clean throw, and unverified throw with zero extra steps", async () => {
    for (const mode of ["ok", "isError", "throw_clean", "throw_unverified"] as const) {
      let siblingRan = false;
      const locks = new ResourceLockCoordinator();
      const events: string[] = [];
      const exclusiveTool: EngineToolSpec = {
        name: "handoff_action",
        schema: { type: "object", properties: {} },
        effectClass: "stateful_local",
        conflictDomain: "fs",
        resolveResources: () => ["res:handoff"],
        execute: async () => {
          if (mode === "throw_clean") {
            throw Object.assign(new Error("clean_business_abort"), {
              effectFailedCleanly: true,
              writerStopped: true,
            });
          }
          if (mode === "throw_unverified") {
            throw new Error("boom_inside_exclusive");
          }
          return { kind: "completed", content: `handoff:${mode}`, isError: mode === "isError" };
        },
      };
      const siblingTool: EngineToolSpec = {
        name: "sibling_write",
        schema: { type: "object", properties: {} },
        effectClass: "stateful_local",
        conflictDomain: "fs",
        resolveResources: () => ["res:handoff"],
        execute: async () => {
          siblingRan = true;
          return "sibling";
        },
      };
      const probeTool: EngineToolSpec = {
        name: "probe_handoff",
        schema: { type: "object", properties: {} },
        effectClass: "stateful_local",
        conflictDomain: "fs",
        resolveResources: () => ["res:handoff"],
        execute: async () => {
          events.push("probe:handoff");
          return "ok";
        },
      };

      const policyGate: PolicyGate = {
        authorize: (ctx) => ({
          decision: "allow",
          policyRev: "v1",
          ...(ctx.toolName === "handoff_action" ? { terminateAfterCall: true } : {}),
        }),
      };

      const { port, requests } = makeScriptedModelPort([
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "h0", name: "handoff_action" };
          yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "h0", argsFragment: "{}" };
          yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "h0" };
          yield { type: "tool_call_start", frameSeq: 5, sourceIndex: 1, providerCallId: "s1", name: "sibling_write" };
          yield { type: "tool_call_delta", frameSeq: 6, sourceIndex: 1, providerCallId: "s1", argsFragment: "{}" };
          yield { type: "tool_call_end", frameSeq: 7, sourceIndex: 1, providerCallId: "s1" };
          yield {
            type: "turn_end",
            frameSeq: 8,
            stopReason: "tool_use",
            usage: {
              totalInputTokens: 20,
              uncachedInputTokens: 20,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              outputTokens: 10,
              authoritative: true,
            },
          };
        },
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "p0", name: "probe_handoff" };
          yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "p0", argsFragment: "{}" };
          yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "p0" };
          yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
        },
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "text_delta", frameSeq: 2, text: "probe-done" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
        },
      ]);

      const eng = createAgentEngine({ modelPort: port, lockCoordinator: locks });
      const handle = await eng.open(
        `terminate-after-${mode}`,
        {
          target: DEFAULT_TARGET,
          input: `handoff-${mode}`,
          tools: [exclusiveTool, siblingTool],
          governance: { policyGate },
        },
        `in-term-${mode}`,
      );
      const terminal = await handle.waitForTerminal();

      expect(requests.length).toBe(1);
      expect(siblingRan).toBe(false);
      expect(terminal.settlements.length).toBe(2);
      expect(terminal.settlements[1]?.notStartedReason).toBe("terminated_by_peer_call");

      if (mode === "throw_unverified") {
        expect(terminal.status).toBe("uncertain");
        expect(terminal.settlements[0]?.status).toBe("uncertain");
        expect(terminal.unconfirmedEffects.length).toBe(1);
        expect(terminal.unconfirmedEffects[0]?.targetResources).toEqual(["res:handoff"]);
        const hProbe = await eng.open(
          `terminate-probe-${mode}`,
          { target: DEFAULT_TARGET, input: "probe", tools: [probeTool], governance: { policyGate } },
          `in-probe-${mode}`,
        );
        await new Promise((r) => setTimeout(r, 20));
        expect(events).toEqual([]);
        await eng.submit(handle, `cmd-proof-term-${mode}`, {
          type: "writer_termination_proof",
          callKey: terminal.unconfirmedEffects[0]!.callKey,
          evidence: "verified-handoff-stopped",
        });
        expect((await hProbe.waitForTerminal()).status).toBe("completed");
        expect(events).toEqual(["probe:handoff"]);
      } else {
        expect(terminal.status).toBe(mode === "ok" ? "completed" : "failed");
        expect(terminal.settlements[0]?.status).toBe(mode === "ok" ? "ok" : "error");
        expect(terminal.unconfirmedEffects.length).toBe(0);
        const hProbe = await eng.open(
          `terminate-probe-${mode}`,
          { target: DEFAULT_TARGET, input: "probe", tools: [probeTool], governance: { policyGate } },
          `in-probe-${mode}`,
        );
        expect((await hProbe.waitForTerminal()).status).toBe("completed");
        expect(events).toEqual(["probe:handoff"]);
      }
    }
  });

  it("enforces modality gate (zero consumption on unsupported media), cross-model sanitization, and multi-turn continuation slicing", async () => {
    const textOnlyTarget: ModelTargetDescriptor = {
      ...DEFAULT_TARGET,
      model: "text-only-v1",
      supportedModalities: [],
    };
    const { port: zeroPort, requests: zeroReqs } = makeScriptedModelPort([]);
    const rejectTerminal = await runAgent(zeroPort, {
      target: textOnlyTarget,
      input: [
        { type: "text", text: "describe this image" },
        {
          type: "media",
          modality: "image",
          media: {
            mediaId: "img1",
            sha256: "abc",
            mediaType: "image/png",
            byteLength: 128,
            inlineDataBase64: "AAAA",
          },
        },
      ],
    });

    expect(rejectTerminal.status).toBe("failed");
    expect(rejectTerminal.error?.code).toBe("capability_mismatch");
    expect(zeroReqs.length).toBe(0);

    // Explicit unread placeholder mode succeeds without silent drop.
    const { port: placeholderPort, requests: placeholderReqs } = makeScriptedModelPort([]);
    const placeholderTerminal = await runAgent(placeholderPort, {
      target: textOnlyTarget,
      lossyModalityPolicy: "explicit_unread_placeholder",
      input: [
        {
          type: "media",
          modality: "image",
          media: {
            mediaId: "img2",
            sha256: "def",
            mediaType: "image/png",
            byteLength: 256,
            inlineDataBase64: "BBBB",
          },
        },
      ],
    });
    expect(placeholderTerminal.status).toBe("completed");
    expect(placeholderReqs.length).toBe(1);
    const firstBlock = placeholderReqs[0]!.messages[0]!.blocks[0]!;
    expect(firstBlock.type).toBe("text");
    if (firstBlock.type === "text") {
      expect(firstBlock.text).toContain("Attachment not read");
    }

    // Direct SendViewProjector test: same-origin reasoning vs cross-model sanitization + bijective ID remap + error media split.
    const projector = new SendViewProjector();
    const originA: ModelTargetDescriptor = {
      ...DEFAULT_TARGET,
      protocol: "anthropic-messages",
      model: "claude-sonnet",
    };
    const targetB: ModelTargetDescriptor = {
      ...DEFAULT_TARGET,
      protocol: "openai-compatible",
      model: "deepseek-r1",
      maxToolCallIdLength: 20,
      toolCallIdPattern: /^[a-zA-Z0-9_]+$/u,
      forbidsMediaInErrorToolResult: true,
      supportedModalities: ["image"],
    };
    const items: CanonicalItem[] = [
      { kind: "user_input", seq: 1, commandId: "u1", parts: [{ type: "text", text: "hi" }] },
      {
        kind: "assistant_turn",
        seq: 2,
        attemptId: "a1",
        origin: originA,
        stopReason: "tool_use",
        blocks: [
          { type: "reasoning", origin: originA, summaryText: "secret thought", signature: "sig_123" },
          {
            type: "tool_call",
            callKey: "ck1",
            providerCallId: "toolu_very_long_provider_id_with-dashes_9999999999",
            sourceIndex: 0,
            name: "inspect",
            args: {},
            argsDigest: "d1",
            effectIdempotencyKey: "k1",
          },
        ],
      },
      {
        kind: "tool_settlement",
        seq: 3,
        callKey: "ck1",
        providerCallId: "toolu_very_long_provider_id_with-dashes_9999999999",
        toolName: "inspect",
        status: "error",
        isError: true,
        content: [
          { type: "text", text: "tool failed" },
          {
            type: "media",
            modality: "image",
            media: { mediaId: "m1", sha256: "1", mediaType: "image/png", byteLength: 4 },
          },
        ],
      },
    ];

    const sameView = projector.project({
      branchId: "main",
      items,
      target: originA,
      catalogRev: "c1",
      policyRev: "p1",
      modelPort: zeroPort,
      lossyModalityPolicy: "reject",
    });
    expect(sameView.messages[1]!.blocks.some((b) => b.type === "reasoning" && b.signature === "sig_123")).toBe(true);

    const switchedView = projector.project({
      branchId: "main",
      items,
      target: targetB,
      catalogRev: "c1",
      policyRev: "p1",
      modelPort: zeroPort,
      lossyModalityPolicy: "reject",
    });
    // Foreign reasoning stripped without touching canonical ledger; tool IDs bijectively remapped; error media split!
    expect(switchedView.messages[1]!.blocks.some((b) => b.type === "reasoning")).toBe(false);
    const callBlock = switchedView.messages[1]!.blocks.find((b) => b.type === "tool_call");
    const resultBlock = switchedView.messages[2]!.blocks.find((b) => b.type === "tool_result");
    expect(callBlock?.type).toBe("tool_call");
    expect(resultBlock?.type).toBe("tool_result");
    if (callBlock?.type === "tool_call" && resultBlock?.type === "tool_result") {
      expect(callBlock.providerCallId.length).toBeLessThanOrEqual(20);
      expect(resultBlock.toolCallId).toBe(callBlock.providerCallId);
      expect(resultBlock.content.some((p) => p.type === "media")).toBe(false);
    }
    expect(switchedView.messages[2]!.blocks.some((b) => b.type === "media")).toBe(true);
    // Original canonical ledger item untouched!
    expect((items[1] as Extract<CanonicalItem, { kind: "assistant_turn" }>).blocks[0]?.type).toBe("reasoning");

    // Multi-turn continuation slicing across 3 turns (verifying fullProjectedMessageCount!).
    const echoTool: EngineToolSpec = {
      name: "echo",
      schema: { type: "object", properties: { v: { type: "string" } }, required: ["v"] },
      effectClass: "pure_read",
      execute: async (a) => `echo:${String(a.v)}`,
    };
    const { port: contPort, requests: contReqs } = makeScriptedModelPort([
      async function* () {
        yield { type: "turn_start", frameSeq: 1, responseId: "resp_1" };
        yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "e1", name: "echo" };
        yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "e1", argsFragment: '{"v":"one"}' };
        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "e1" };
        yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use", responseId: "resp_1" };
      },
      async function* () {
        yield { type: "turn_start", frameSeq: 1, responseId: "resp_2" };
        yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "e2", name: "echo" };
        yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "e2", argsFragment: '{"v":"two"}' };
        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "e2" };
        yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use", responseId: "resp_2" };
      },
      async function* () {
        yield { type: "turn_start", frameSeq: 1, responseId: "resp_3" };
        yield { type: "text_delta", frameSeq: 2, text: "all echoed" };
        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn", responseId: "resp_3" };
      },
    ]);

    const contTerminal = await runAgent(contPort, {
      target: DEFAULT_TARGET,
      input: "start",
      tools: [echoTool],
    });
    expect(contTerminal.status).toBe("completed");
    expect(contReqs.length).toBe(3);
    expect(contReqs[0]!.continuationToken).toBeUndefined();
    expect(contReqs[1]!.continuationToken?.responseId).toBe("resp_1");
    expect(contReqs[1]!.messages.length).toBe(1);
    expect(contReqs[2]!.continuationToken?.responseId).toBe("resp_2");
    expect(contReqs[2]!.messages.length).toBe(1);
  });

  it("handles retry abort in milliseconds, hard budget unknown upper bound, conservative dropped-frame billing, and terminal precedence", async () => {
    // 1. Unknown upper bound under hardBudget rejects pre-dispatch with 0 calls.
    const hardLease = new InMemoryBudgetLease({ maxCostMicros: 50_000, hardBudget: true });
    const { port: bPort, requests: bReqs } = makeScriptedModelPort([]);
    const bTerminal = await runAgent(bPort, {
      target: DEFAULT_TARGET,
      input: "budget check",
      pricingKnown: false,
      governance: { budgetLease: hardLease },
    });
    expect(bTerminal.status).toBe("limit_exceeded");
    expect(bTerminal.error?.code).toBe("cost_upper_bound_unverifiable");
    expect(bReqs.length).toBe(0);

    // 2. Dropped terminal frame retains conservative reservation (not released as 0!).
    const dropLease = new InMemoryBudgetLease({ maxTotalTokens: 100_000, hardBudget: true });
    const { port: dropPort } = makeScriptedModelPort([
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, text: "partial..." };
        // Ends without turn_end!
      },
    ]);
    await runAgent(dropPort, {
      target: DEFAULT_TARGET,
      input: "drop frame",
      limits: { maxModelRetriesPerStep: 0 },
      governance: { budgetLease: dropLease },
    });
    expect(dropLease.snapshot().reservedPendingTokens).toBeGreaterThan(0);

    // 3. Abort during retry backoff sleep wakes in milliseconds with 0 extra model calls!
    const { port: retryPort, requests: retryReqs } = makeScriptedModelPort([
      async function* () {
        yield {
          type: "stream_error",
          frameSeq: 1,
          error: new Error("HTTP 429 rate limited"),
          status: 429,
          retryable: true,
          retryAfterMs: 10_000,
          undelivered: true,
        };
      },
    ]);
    const engine = createAgentEngine({ modelPort: retryPort });
    const handle = await engine.open(
      "run-retry-abort",
      {
        target: DEFAULT_TARGET,
        input: "retry abort",
        limits: { maxModelRetriesPerStep: 3, retryMaxDelayMs: 15_000 },
      },
      "in-1",
    );
    await new Promise((r) => setTimeout(r, 30));
    const t0 = Date.now();
    await engine.submit(handle, "cmd-cancel-1", { type: "cancel", reason: "user_cancelled" });
    const cancelledTerm = await handle.waitForTerminal();
    expect(Date.now() - t0).toBeLessThan(500);
    expect(cancelledTerm.status).toBe("cancelled");
    expect(cancelledTerm.cancelAccepted).toBe(true);
    expect(retryReqs.length).toBe(1);

    // 4. Terminal precedence invariant: unconfirmedEffects overrides cancelAccepted!
    expect(
      resolveTerminalStatus({
        unconfirmedEffects: [
          {
            callKey: "ck",
            toolName: "ext",
            effectIdempotencyKey: "ek",
            targetResources: ["*"],
            reason: "unknown_writer",
          },
        ],
        cancelAccepted: true,
        nominalStatus: "completed",
      }),
    ).toBe("uncertain");
  });

  it("supports idempotent open/submit, lossless FactEvents with bounded progress coalescing, and unconsumed input sealing", async () => {
    const { port } = makeScriptedModelPort([
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        for (let i = 0; i < 40; i++) {
          yield { type: "text_delta", frameSeq: i + 2, text: `chunk-${i} ` };
        }
        await new Promise((r) => setTimeout(r, 25));
        yield {
          type: "turn_end",
          frameSeq: 99,
          stopReason: "end_turn",
          usage: {
            totalInputTokens: 40,
            uncachedInputTokens: 40,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            outputTokens: 20,
            authoritative: true,
          },
        };
      },
    ]);

    const engine = createAgentEngine({ modelPort: port });
    const spec: EngineRunSpec = {
      target: DEFAULT_TARGET,
      input: "stream many chunks",
      limits: { maxSteps: 0, maxProgressBufferSize: 8 },
    };

    const h1 = await engine.open("run-idem-1", spec, "input-1");
    expect(h1.created).toBe(true);
    const h2 = await engine.open("run-idem-1", spec, "input-1");
    expect(h2.created).toBe(false);
    await expect(
      engine.open("run-idem-1", { ...spec, input: "DIFFERENT" }, "input-1"),
    ).rejects.toBeInstanceOf(IdempotencyConflictError);

    // Submit append_input during convergence step (maxSteps: 0) -> must be atomically sealed in unconsumedInputs[]!
    const subReceipt = await engine.submit(h1, "cmd-append-1", {
      type: "append_input",
      parts: [{ type: "text", text: "follow up note" }],
    });
    const subRetry = await engine.submit(h1, "cmd-append-1", {
      type: "append_input",
      parts: [{ type: "text", text: "follow up note" }],
    });
    expect(subRetry.commandId).toBe(subReceipt.commandId);
    await expect(
      engine.submit(h1, "cmd-append-1", {
        type: "append_input",
        parts: [{ type: "text", text: "CONFLICTING" }],
      }),
    ).rejects.toBeInstanceOf(IdempotencyConflictError);

    // Run completes even before any observer starts reading!
    const terminal = await h1.waitForTerminal();
    expect(terminal.status).toBe("limit_exceeded");
    expect(terminal.unconsumedInputs.some((u) => u.commandId === "cmd-append-1")).toBe(true);

    // Post-close submit returns run_closed deterministically.
    const lateReceipt = await engine.submit(h1, "cmd-late", {
      type: "append_input",
      parts: [{ type: "text", text: "too late" }],
    });
    expect(lateReceipt.status).toBe("run_closed");

    // Observe from cursor 0: ALL FactEvents delivered monotonically & losslessly!
    const observedFacts: FactEvent[] = [];
    const observedProgress: ProgressEvent[] = [];
    for await (const env of engine.observe(h1, 0)) {
      if (env.event.channel === "fact") observedFacts.push(env.event);
      else observedProgress.push(env.event);
    }
    expect(observedFacts[0]?.type).toBe("run_opened");
    expect(observedFacts[observedFacts.length - 1]?.type).toBe("run_terminal");
    for (let i = 1; i < observedFacts.length; i++) {
      expect(observedFacts[i]!.seq).toBeGreaterThan(observedFacts[i - 1]!.seq);
    }
  });

  it("supports detachable OnDemandToolSearch, CodeMode batch, and version-fenced ContextTransform strategies", async () => {
    const manyTools: EngineToolSpec[] = Array.from({ length: 40 }, (_, i) => ({
      name: `tool_${String(i).padStart(3, "0")}_${i === 17 ? "invoice_audit" : "helper"}`,
      description: i === 17 ? "Audit customer invoice records" : `Helper utility ${i}`,
      schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      effectClass: "pure_read",
      execute: async (a) => `audited:${String(a.id)}`,
    }));

    const searchStrategy = createOnDemandToolSearchStrategy({ directExposureThreshold: 8 });
    const inlineTarget: ModelTargetDescriptor = {
      ...DEFAULT_TARGET,
      supportsInlineToolBlocks: true,
    };

    const { port: searchPort, requests: searchReqs } = makeScriptedModelPort([
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "ts1", name: "tool_search" };
        yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "ts1", argsFragment: '{"query":"invoice audit"}' };
        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "ts1" };
        yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
      },
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "inv1", name: "tool_017_invoice_audit" };
        yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "inv1", argsFragment: '{"id":"INV-42"}' };
        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "inv1" };
        yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
      },
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, text: "invoice audited" };
        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
      },
    ]);

    const searchTerminal = await runAgent(searchPort, {
      target: inlineTarget,
      input: "audit invoice INV-42",
      tools: manyTools,
      toolVisibilityStrategy: searchStrategy,
    });

    expect(searchTerminal.status).toBe("completed");
    // Step 0 & Step 1 keep top-level visibleTools frozen at [tool_search] while revealing discovered tool via inlineToolDeltas!
    expect(searchReqs[0]!.tools.map((t) => t.name)).toEqual(["tool_search"]);
    expect(searchReqs[1]!.tools.map((t) => t.name)).toEqual(["tool_search"]);
    expect(
      searchReqs[1]!.inlineToolDeltas?.some(
        (d) => d.action === "add" && d.tool.name === "tool_017_invoice_audit",
      ),
    ).toBe(true);

    // CodeMode batch enforces PolicyGate per nested call!
    const deniedGate = new DefaultPolicyGate({ allowedTools: [] });
    deniedGate.revokeTool("tool_017_invoice_audit");
    const codeMode = createCodeModeOrchestrationStrategy({ policyGate: deniedGate });
    const plan = codeMode.planVisibleTools({
      step: 0,
      target: DEFAULT_TARGET,
      catalog: manyTools.slice(0, 20),
      catalogRev: "rev1",
      discoveredToolNames: new Set(),
    });
    const batchResult = await plan.metaTools![0]!.execute(
      { calls: [{ name: "tool_017_invoice_audit", args: { id: "X" } }] },
      {
        runId: "r1",
        callKey: "ck1",
        writerEpoch: 1,
        dispatchPermit: "p1",
        effectIdempotencyKey: "ik1",
        abortSignal: new AbortController().signal,
      },
    );
    expect(typeof batchResult !== "string" && batchResult.kind === "completed").toBe(true);
    if (typeof batchResult !== "string" && batchResult.kind === "completed") {
      expect(String(batchResult.content)).toContain('"status":"denied"');
    }

    // ContextTransformPipeline: default-off weak-model repair returns undefined when disabled,
    // and proposes structured calls (still gated by scheduler/PolicyGate) when enabled.
    const defaultTransform = createContextTransformPipeline();
    expect(
      defaultTransform.afterTextOnlyTurn?.({
        step: 0,
        text: '```tool_call\n{"name":"echo","arguments":{"v":"hi"}}\n```',
        target: DEFAULT_TARGET,
        allowedToolNames: new Set(["echo"]),
      }),
    ).toBeUndefined();

    const enabledTransform = createContextTransformPipeline({
      weakModelTextToolRepair: { enabled: true },
    });
    const proposals = enabledTransform.afterTextOnlyTurn?.({
      step: 0,
      text: '```tool_call\n{"name":"echo","arguments":{"v":"hi"}}\n```',
      target: DEFAULT_TARGET,
      allowedToolNames: new Set(["echo"]),
    });
    expect(proposals).toEqual([{ name: "echo", args: { v: "hi" } }]);
  });

  it("rejects duplicate callKey mismatch fail-closed inside CausalToolScheduler", async () => {
    const scheduler = new CausalToolScheduler({
      admitStart: (_request, begin) => begin(),
      runId: "r-dup",
      attemptId: "a1",
      writerEpoch: 1,
      isDurableJournal: false,
      catalogByName: new Map([
        [
          "t1",
          {
            name: "t1",
            schema: { type: "object", properties: {} },
            effectClass: "pure_read",
            execute: async () => "ok",
          },
        ],
      ]),
      policyGate: new DefaultPolicyGate(),
      lockCoordinator: new ResourceLockCoordinator(),
      slotLimiter: new ExecutionSlotLimiter(4),
      abortSignal: new AbortController().signal,
      nextSeq: (() => {
        let s = 1;
        return () => s++;
      })(),
    });

    scheduler.onToolCallStart(0, "dup_id", "t1");
    expect(() => scheduler.onToolCallStart(1, "dup_id", "t1")).toThrow(/protocol_conflict/u);
    expect(new CapabilityMismatchError("image", "text-model").zeroConsumption).toBe(true);
  });

  it("R1-#2: enforces verifiable hard budget upper bound over full tool catalog and idempotent settle()", async () => {
    const bigTools: EngineToolSpec[] = Array.from({ length: 30 }, (_, i) => ({
      name: `catalog_tool_${i}`,
      description: `Detailed tool specification ${"x".repeat(600)} #${i}`,
      schema: {
        type: "object",
        properties: { payload: { type: "string", description: "y".repeat(200) } },
        required: ["payload"],
      },
      effectClass: "pure_read",
      execute: async () => "ok",
    }));

    const { port, requests } = makeScriptedModelPort([
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, text: "should never run" };
        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
      },
    ]);
    const tightLease = new InMemoryBudgetLease({ maxTotalTokens: 100, hardBudget: true });
    const term = await runAgent(port, {
      target: DEFAULT_TARGET,
      input: "hi",
      tools: bigTools,
      governance: { budgetLease: tightLease },
    });
    expect(term.status).toBe("limit_exceeded");
    expect(term.error?.code).toBe("budget_exceeded");
    expect(requests.length).toBe(0);

    // Unverifiable token upper bound hook under hardBudget rejects with 0 calls.
    const unverifiablePort: ModelPort = {
      ...port,
      countInputTokensUpperBound: () => undefined,
    };
    const termUnverifiable = await runAgent(unverifiablePort, {
      target: DEFAULT_TARGET,
      input: "hi",
      governance: { budgetLease: new InMemoryBudgetLease({ maxTotalTokens: 1000, hardBudget: true }) },
    });
    expect(termUnverifiable.status).toBe("limit_exceeded");
    expect(termUnverifiable.error?.code).toBe("token_upper_bound_unverifiable");

    // Duplicate settle() on same attemptId must be strictly idempotent (never double-charge!).
    const lease = new InMemoryBudgetLease({ maxTotalTokens: 100, hardBudget: true });
    const res = lease.reserve({
      runId: "r-b",
      attemptId: "att-1",
      estimatedInputTokens: 10,
      effectiveMaxOutputTokens: 10,
      pricingKnown: false,
    });
    expect(res.granted).toBe(true);
    const usage = {
      totalInputTokens: 1,
      uncachedInputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 1,
      authoritative: true,
    };
    lease.settle({ runId: "r-b", attemptId: "att-1", usage, terminalUsageMissing: false });
    lease.settle({ runId: "r-b", attemptId: "att-1", usage, terminalUsageMissing: false });
    expect(lease.snapshot().consumedTokens).toBe(2);
  });

  it("R1-#3: enforces pre-dispatch background_job durability, honest uncertain on unexpected Accepted, live in-memory approval, throwing/custom PolicyGate, live catalog drift, and full-gate CodeMode", async () => {
    // 1. Declared background_job on MemoryJournal refuses pre-dispatch with 0 execute calls.
    let bgCalls = 0;
    const bgTool: EngineToolSpec = {
      name: "bg_job",
      schema: { type: "object", properties: {} },
      effectClass: "external",
      executionMode: "background_job",
      execute: async () => {
        bgCalls += 1;
        return { kind: "accepted", jobId: "j1", ownerEpoch: 1, targetResources: ["*"], deadlineMs: Date.now() + 1000 };
      },
    };
    const { port: bgPort } = makeScriptedModelPort([
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "b1", name: "bg_job" };
        yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "b1", argsFragment: "{}" };
        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "b1" };
        yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
      },
    ]);
    const bgTerm = await runAgent(bgPort, { target: DEFAULT_TARGET, input: "run bg", tools: [bgTool] });
    expect(bgCalls).toBe(0);
    expect(bgTerm.status).toBe("failed");
    expect(bgTerm.error?.code).toBe("durability_required");
    expect(bgTerm.settlements[0]?.notStartedReason).toBe("durability_required");

    // 2. Undeclared tool unexpectedly returning Accepted on MemoryJournal -> honest uncertain (NO notStartedReason!).
    let surpriseCancelled = 0;
    const surpriseTool: EngineToolSpec = {
      name: "surprise_bg",
      schema: { type: "object", properties: {} },
      effectClass: "external",
      execute: async () => ({
        kind: "accepted",
        jobId: "j-surprise",
        ownerEpoch: 1,
        targetResources: ["*"],
        deadlineMs: Date.now() + 1000,
        controlHandle: {
          cancel: async () => {
            surpriseCancelled += 1;
          },
        },
      }),
    };
    const { port: surPort } = makeScriptedModelPort([
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "s1", name: "surprise_bg" };
        yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "s1", argsFragment: "{}" };
        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "s1" };
        yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
      },
    ]);
    const surTerm = await runAgent(surPort, { target: DEFAULT_TARGET, input: "run surprise", tools: [surpriseTool] });
    expect(surpriseCancelled).toBe(1);
    expect(surTerm.status).toBe("uncertain");
    expect(surTerm.unconfirmedEffects.length).toBe(1);
    expect(surTerm.settlements[0]?.status).toBe("uncertain");
    expect(surTerm.settlements[0]?.notStartedReason).toBeUndefined();
    expect(surTerm.durabilityRequired?.reason).toBe("background_handoff");

    // 3. In-memory require_approval (requiresCrossRestartDurability: false) parks lock-free and resumes on approval_decision!
    const sharedLocks = new ResourceLockCoordinator();
    let approvedExecs = 0;
    const gatedTool: EngineToolSpec = {
      name: "deploy_mem",
      schema: { type: "object", properties: {} },
      effectClass: "stateful_local",
      conflictDomain: "deploy",
      execute: async () => {
        approvedExecs += 1;
        return "deployed-ok";
      },
    };
    const memApprovalGate: PolicyGate = {
      authorize: (ctx) => ({
        decision: "require_approval",
        policyRev: "p1",
        ticket: {
          requestId: "req-mem-1",
          toolName: ctx.toolName,
          targetResources: ctx.targetResources,
          effectClass: ctx.effectClass,
          argsDigest: ctx.argsDigest,
          deadlineMs: Date.now() + 5_000,
          requiresCrossRestartDurability: false,
        },
      }),
    };
    const { port: appPort } = makeScriptedModelPort([
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "ap1", name: "deploy_mem" };
        yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "ap1", argsFragment: "{}" };
        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "ap1" };
        yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
      },
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, text: "done after approval" };
        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
      },
    ]);
    const appEngine = createAgentEngine({ modelPort: appPort, lockCoordinator: sharedLocks });
    const appHandle = await appEngine.open(
      "run-mem-approval",
      {
        target: DEFAULT_TARGET,
        input: "deploy",
        tools: [gatedTool],
        governance: { policyGate: memApprovalGate },
      },
      "in-app-1",
    );
    // Wait briefly until run parks -> verify 0 locks held while awaiting approval!
    await new Promise((r) => setTimeout(r, 30));
    expect(sharedLocks.activeHoldCount).toBe(0);
    expect(approvedExecs).toBe(0);
    await appEngine.submit(appHandle, "cmd-approve-1", {
      type: "approval_decision",
      requestId: "req-mem-1",
      approved: true,
    });
    const appTerm = await appHandle.waitForTerminal();
    expect(appTerm.status).toBe("completed");
    expect(approvedExecs).toBe(1);
    expect(appTerm.settlements[0]?.status).toBe("ok");

    // 4. Throwing PolicyGate settles fail-closed (never completed with 0 settlements).
    let throwToolExecs = 0;
    const throwingGate: PolicyGate = {
      authorize: () => {
        throw new Error("policy backend unavailable");
      },
    };
    const { port: thPort } = makeScriptedModelPort([
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "th1", name: "deploy_mem" };
        yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "th1", argsFragment: "{}" };
        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "th1" };
        yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
      },
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, text: "acknowledged denial" };
        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
      },
    ]);
    const thTerm = await runAgent(thPort, {
      target: DEFAULT_TARGET,
      input: "try",
      tools: [{ ...gatedTool, execute: async () => { throwToolExecs += 1; return "no"; } }],
      governance: { policyGate: throwingGate },
    });
    expect(throwToolExecs).toBe(0);
    expect(thTerm.settlements[0]?.status).toBe("denied");
    expect(thTerm.settlements[0]?.notStartedReason).toBe("policy_gate_error");

    // 5. Custom PolicyGate without revokeTool STILL honors engine revoke_permission fence, AND CodeMode uses the same gate!
    let customToolRuns = 0;
    const customAllowAllGate: PolicyGate = {
      authorize: () => ({ decision: "allow", policyRev: "custom-1" }),
    };
    const customTool: EngineToolSpec = {
      name: "secret_op",
      schema: { type: "object", properties: {} },
      effectClass: "stateful_local",
      conflictDomain: "sec",
      execute: async () => {
        customToolRuns += 1;
        return "ran";
      },
    };
    const { port: revPort } = makeScriptedModelPort([
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        await new Promise((r) => setTimeout(r, 30));
        yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "rv1", name: "run_tool_batch" };
        yield {
          type: "tool_call_delta",
          frameSeq: 3,
          sourceIndex: 0,
          providerCallId: "rv1",
          argsFragment: '{"calls":[{"name":"secret_op","args":{}}]}',
        };
        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "rv1" };
        yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
      },
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, text: "revoked" };
        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
      },
    ]);
    const revEngine = createAgentEngine({ modelPort: revPort });
    const revHandle = await revEngine.open(
      "run-custom-revoke",
      {
        target: DEFAULT_TARGET,
        input: "batch",
        tools: [customTool],
        toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: customAllowAllGate }),
        governance: { policyGate: customAllowAllGate },
      },
      "in-rev-1",
    );
    await revEngine.submit(revHandle, "cmd-revoke", {
      type: "revoke_permission",
      toolName: "secret_op",
    });
    const revTerm = await revHandle.waitForTerminal();
    expect(customToolRuns).toBe(0);
    expect(revTerm.settlements[0]?.content[0]?.type === "text" && revTerm.settlements[0].content[0].text).toContain(
      "permission_revoked",
    );
  });

  it("R1-#4: serializes concurrent identical submits, freezes full open spec, deduplicates tool_call_end, preserves early reads on stream fail, and freezes snapshots", async () => {
    const { port, requests } = makeScriptedModelPort([
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        await new Promise((r) => setTimeout(r, 30));
        yield { type: "text_delta", frameSeq: 2, text: "first" };
        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
      },
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, text: "second" };
        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
      },
    ]);
    const engine = createAgentEngine({ modelPort: port });
    const baseSpec: EngineRunSpec = {
      target: DEFAULT_TARGET,
      input: "hello",
      maxOutputTokens: 20,
    };
    const h = await engine.open("run-conc-1", baseSpec, "in-conc");
    // Open with changed maxOutputTokens MUST throw IdempotencyConflictError!
    await expect(
      engine.open("run-conc-1", { ...baseSpec, maxOutputTokens: 1 }, "in-conc"),
    ).rejects.toBeInstanceOf(IdempotencyConflictError);

    // Concurrent identical submits MUST produce one acceptedSeq and one follow-up step!
    const [r1, r2] = await Promise.all([
      engine.submit(h, "same-cmd", { type: "append_input", parts: [{ type: "text", text: "follow" }] }),
      engine.submit(h, "same-cmd", { type: "append_input", parts: [{ type: "text", text: "follow" }] }),
    ]);
    expect(r1.acceptedSeq).toBe(r2.acceptedSeq);
    const concTerm = await h.waitForTerminal();
    expect(concTerm.status).toBe("completed");
    expect(requests.length).toBe(2);

    // Snapshot immutability: returned items are deeply frozen and cannot corrupt journal!
    const snap = await h.getSnapshot();
    expect(Object.isFrozen(snap!.items)).toBe(true);
    expect(Object.isFrozen(snap!.items[0])).toBe(true);
    expect(() => {
      (snap!.items[0] as { commandId: string }).commandId = "MUTATED";
    }).toThrow(TypeError);

    // Duplicate tool_call_end executes once, AND early pure_read is preserved if model stream subsequently fails!
    let readExecs = 0;
    const readTool: EngineToolSpec = {
      name: "peek",
      schema: { type: "object", properties: {} },
      effectClass: "pure_read",
      execute: async () => {
        readExecs += 1;
        return "peeked-data";
      },
    };
    const { port: dupFailPort } = makeScriptedModelPort([
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "pk1", name: "peek" };
        yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "pk1", argsFragment: "{}" };
        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "pk1" };
        yield { type: "tool_call_end", frameSeq: 5, sourceIndex: 0, providerCallId: "pk1" }; // duplicate!
        await new Promise((r) => setTimeout(r, 20));
        yield { type: "stream_error", frameSeq: 6, error: new Error("socket reset"), retryable: false };
      },
    ]);
    const dupFailTerm = await runAgent(dupFailPort, {
      target: DEFAULT_TARGET,
      input: "peek then fail",
      tools: [readTool],
    });
    expect(readExecs).toBe(1);
    expect(dupFailTerm.status).toBe("failed");
    expect(dupFailTerm.settlements.length).toBe(1);
    expect(dupFailTerm.settlements[0]?.status).toBe("ok");
  });

  it("R1-#5: absorbs non-native steer, enforces active deadlineMs mid-stream, and bounds non-cooperative timeoutMs / terminateAfterCall siblings", async () => {
    // 1. Non-native steer preempts active stream and enters next step (unconsumedInputs empty!).
    const { port: steerPort, requests: steerReqs } = makeScriptedModelPort([
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, text: "slow start..." };
        await new Promise((r) => setTimeout(r, 120));
        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
      },
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, text: "steered-final" };
        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
      },
    ]);
    const steerEngine = createAgentEngine({ modelPort: steerPort });
    const steerHandle = await steerEngine.open(
      "run-steer-1",
      { target: DEFAULT_TARGET, input: "initial" },
      "in-st-1",
    );
    await new Promise((r) => setTimeout(r, 20));
    await steerEngine.submit(steerHandle, "cmd-steer-1", {
      type: "steer",
      parts: [{ type: "text", text: "change direction now" }],
    });
    const steerTerm = await steerHandle.waitForTerminal();
    expect(steerTerm.status).toBe("completed");
    expect(steerTerm.finalOutputText).toBe("steered-final");
    expect(steerTerm.unconsumedInputs.length).toBe(0);
    expect(steerReqs.length).toBe(2);
    expect(JSON.stringify(steerReqs[1]!.messages)).toContain("change direction now");

    // 2. Active deadlineMs: 20 aborts a 200ms model call promptly with deadline_exceeded!
    const { port: slowPort } = makeScriptedModelPort([
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        await new Promise((r) => setTimeout(r, 250));
        yield { type: "text_delta", frameSeq: 2, text: "too late" };
        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
      },
    ]);
    const t0 = Date.now();
    const dlTerm = await runAgent(slowPort, {
      target: DEFAULT_TARGET,
      input: "be fast",
      limits: { deadlineMs: 25 },
    });
    expect(Date.now() - t0).toBeLessThan(180);
    expect(dlTerm.status).toBe("limit_exceeded");
    expect(dlTerm.error?.code).toBe("deadline_exceeded");

    // 3. Non-cooperative tool timeoutMs bounds execution and marks non-pure_read uncertain!
    const hungWriteTool: EngineToolSpec = {
      name: "hung_write",
      schema: { type: "object", properties: {} },
      effectClass: "external",
      timeoutMs: 25,
      execute: () => new Promise(() => {}), // deliberately ignores abortSignal!
    };
    const { port: hangPort } = makeScriptedModelPort([
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "hw1", name: "hung_write" };
        yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "hw1", argsFragment: "{}" };
        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "hw1" };
        yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
      },
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, text: "done" };
        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
      },
    ]);
    const tHang = Date.now();
    const hangTerm = await runAgent(hangPort, {
      target: DEFAULT_TARGET,
      input: "run hung write",
      tools: [hungWriteTool],
    });
    expect(Date.now() - tHang).toBeLessThan(300);
    expect(hangTerm.status).toBe("uncertain");
    expect(hangTerm.unconfirmedEffects.length).toBe(1);
    expect(hangTerm.settlements[0]?.status).toBe("uncertain");
  });

  it("releases only authorized progress and marks clipping at the affected fact boundary", async () => {
    const hub = new DualSpeedEventHub({ maxProgressBufferSize: 3, maxProgressEventBytes: 256 });
    const reader = hub.observe()[Symbol.asyncIterator]();
    const base = { runId: "r", channel: "progress" } as const;
    const text = { ...base, type: "text_delta", blockId: "one" } as const;
    const end = hub.beginModelProgress(true, () => true);
    hub.publishProgress({ ...text, text: "first" });
    const release = hub.progressCut()!;
    hub.publishProgress({ ...base, type: "tool_progress", callKey: "key", delta: "tool" });
    hub.publishFact({ channel: "fact", runId: "r", type: "input_accepted", kind: "append_input", seq: 1, version: 1, commandId: "later" });
    hub.publishProgress({ ...text, text: "x".repeat(254) + "🦞" });
    expect((await reader.next()).value).toEqual({ cursor: 0, event: { ...base, type: "tool_progress", callKey: "key", delta: "tool" } });
    expect((await reader.next()).value).toMatchObject({ cursor: 1, event: { type: "input_accepted" } });
    release();
    expect((await reader.next()).value).toEqual({ cursor: 1, event: { ...text, text: "first" } });
    end();
    expect((await reader.next()).value).toEqual({ cursor: 1, event: { ...text, text: "x".repeat(254), progressGap: true } });
    await reader.return!();
  });

  it("R1-#6 & R1-#7: invalidates continuation after compaction, retains cumulative inline deltas, suppresses private reasoning by default, bounds progress bytes, and enforces strict Schema intersection + pattern", async () => {
    // 1. Continuation invalidated after compaction_checkpoint -> full replay includes summary!
    const projector = new SendViewProjector();
    const contPort: ModelPort = {
      canContinue: () => true,
      async *stream() {},
    };
    const preCompItems: CanonicalItem[] = [
      { kind: "user_input", seq: 1, commandId: "u1", parts: [{ type: "text", text: "turn 1" }] },
      {
        kind: "assistant_turn",
        seq: 2,
        attemptId: "a1",
        origin: DEFAULT_TARGET,
        stopReason: "end_turn",
        blocks: [{ type: "text", text: "ans 1" }],
        continuationToken: { origin: DEFAULT_TARGET, responseId: "resp_old", projectedItemCount: 2, compactionSeq: 0 },
      },
      { kind: "user_input", seq: 3, commandId: "u2", parts: [{ type: "text", text: "turn 2" }] },
      {
        kind: "compaction_checkpoint",
        seq: 4,
        branchId: "main",
        basePrefixDigest: computeCompactionBasePrefixDigest(
          [{ kind: "user_input", seq: 1, commandId: "u1", parts: [{ type: "text", text: "turn 1" }] }],
          2,
        ),
        modelOriginKey: `${DEFAULT_TARGET.protocol}|${DEFAULT_TARGET.provider}|${DEFAULT_TARGET.endpoint}|${DEFAULT_TARGET.authDomain}|${DEFAULT_TARGET.model}`,
        policyRev: "p1",
        cutBeforeSeq: 3,
        summaryText: "Compacted summary of turn 1",
      },
    ];
    const postCompView = projector.project({
      branchId: "main",
      items: preCompItems,
      target: DEFAULT_TARGET,
      catalogRev: "c1",
      policyRev: "p1",
      modelPort: contPort,
      lossyModalityPolicy: "reject",
    });
    expect(postCompView.continuationToken).toBeUndefined();
    expect(JSON.stringify(postCompView.messages)).toContain("Compacted summary of turn 1");

    // 2. Cumulative inlineToolDeltas: [A] -> [A,B] -> [A,B] keeps B present on step 3!
    const toolA: EngineToolSpec = { name: "tool_a", schema: { type: "object", properties: {} }, execute: async () => "a" };
    const toolB: EngineToolSpec = { name: "tool_b", schema: { type: "object", properties: {} }, execute: async () => "b" };
    const strategy = createOnDemandToolSearchStrategy({ directExposureThreshold: 10 });
    const inlineTarget: ModelTargetDescriptor = { ...DEFAULT_TARGET, supportsInlineToolBlocks: true };
    const p1 = strategy.planVisibleTools({ step: 1, target: inlineTarget, catalog: [toolA], catalogRev: "r1", discoveredToolNames: new Set() });
    const p2 = strategy.planVisibleTools({ step: 2, target: inlineTarget, catalog: [toolA, toolB], catalogRev: "r2", discoveredToolNames: new Set() });
    const p3 = strategy.planVisibleTools({ step: 3, target: inlineTarget, catalog: [toolA, toolB], catalogRev: "r2", discoveredToolNames: new Set() });
    expect(p1.visibleTools.map((t) => t.name)).toEqual(["tool_a"]);
    expect(p2.inlineToolDeltas?.some((d) => d.action === "add" && d.tool.name === "tool_b")).toBe(true);
    expect(p3.inlineToolDeltas?.some((d) => d.action === "add" && d.tool.name === "tool_b")).toBe(true);

    // 3. Default observe() suppresses raw reasoning_delta; DualSpeedEventHub strictly bounds event bytes!
    const { port: reasonPort } = makeScriptedModelPort([
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "reasoning_start", frameSeq: 2 };
        yield { type: "reasoning_delta", frameSeq: 3, text: "PRIVATE CHAIN OF THOUGHT" };
        yield {
          type: "reasoning_end",
          frameSeq: 4,
          block: { type: "reasoning", origin: DEFAULT_TARGET, summaryText: "PRIVATE", signature: "sig" },
        };
        yield { type: "text_delta", frameSeq: 5, text: "public answer" };
        yield { type: "turn_end", frameSeq: 6, stopReason: "end_turn" };
      },
    ]);
    const reasonEngine = createAgentEngine({ modelPort: reasonPort });
    const rh = await reasonEngine.open("run-priv-1", { target: DEFAULT_TARGET, input: "think" }, "in-p");
    await rh.waitForTerminal();
    const observedProgress: ProgressEvent[] = [];
    for await (const env of reasonEngine.observe(rh, 0)) {
      if (env.event.channel === "progress") observedProgress.push(env.event);
    }
    expect(observedProgress.some((e) => e.type === "reasoning_delta")).toBe(false);

    const hub = new DualSpeedEventHub({
      maxProgressBufferSize: 2,
      maxProgressEventBytes: 512,
      maxProgressBufferBytes: 1024,
    });
    const iter = hub.observe(0)[Symbol.asyncIterator]();
    for (let i = 0; i < 40; i++) {
      hub.publishProgress({
        channel: "progress",
        runId: "r-hub",
        type: "text_delta",
        blockId: "b1",
        text: "Z".repeat(2048),
      });
    }
    hub.publishFact({
      channel: "fact",
      runId: "r-hub",
      seq: 1,
      version: 1,
      type: "run_terminal",
      terminal: {
        runId: "r-hub",
        terminalSeq: 1,
        version: 1,
        status: "completed",
        cancelAccepted: false,
        finalOutputText: "",
        settlements: [],
        unconfirmedEffects: [],
        unconsumedInputs: [],
        usage: { totalInputTokens: 0, uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, authoritative: false },
      },
    });
    const hubProgress: ProgressEvent[] = [];
    while (true) {
      const next = await iter.next();
      if (next.done) break;
      if (next.value.event.channel === "progress") hubProgress.push(next.value.event);
    }
    expect(hubProgress.length).toBeGreaterThan(0);
    expect(hubProgress.every((e) => e.type === "text_delta" && Buffer.byteLength(e.text, "utf8") <= 512)).toBe(true);
    expect(hubProgress.some((e) => e.progressGap === true)).toBe(true);

    // 4. Schema validator + normalizer: pattern + $ref sibling intersection + unsupported keyword fail-closed!
    const patternSchema = {
      type: "object",
      properties: { year: { type: "string", pattern: "^\\d{4}$" } },
      required: ["year"],
    } as const;
    expect(validateToolArgsObject({ year: "January" }, patternSchema).ok).toBe(false);
    expect(validateToolArgsObject({ year: "2026" }, patternSchema).ok).toBe(true);

    const refSiblingSchema = {
      type: "object",
      $defs: { AtLeastTen: { type: "integer", minimum: 10 } },
      properties: { n: { $ref: "#/$defs/AtLeastTen", minimum: 1 } },
      required: ["n"],
    } as const;
    const normalizedRef = normalizeJsonSchemaDeterministically(refSiblingSchema);
    expect(normalizedRef.properties?.n?.minimum).toBe(10);
    expect(validateToolArgsObject({ n: 5 }, refSiblingSchema).ok).toBe(false);
    expect(validateToolArgsObject({ n: 5 }, normalizedRef).ok).toBe(false);
    expect(validateToolArgsObject({ n: 10 }, refSiblingSchema).ok).toBe(true);
    expect(validateToolArgsObject({ n: 10 }, normalizedRef).ok).toBe(true);

    expect(() =>
      assertSupportedToolSchema({
        type: "object",
        if: { properties: { a: { const: 1 } } },
      } as unknown as Parameters<typeof assertSupportedToolSchema>[0]),
    ).toThrow(UnsupportedSchemaKeywordError);
  });

  it("R2-#1: non-cooperative writer timeout retains target resource lock until writer settles or writer_termination_proof arrives (direct + CodeMode nested) while releasing concurrency slot for disjoint keys", async () => {
    let releaseStuckDirect!: () => void;
    const directEvents: string[] = [];
    const sharedLocks = new ResourceLockCoordinator();
    const directEngine = createAgentEngine({
      lockCoordinator: sharedLocks,
      defaultLimits: { maxConcurrentTools: 1 },
      modelPort: makeScriptedModelPort([
        // Run A step 0: invokes non-cooperative writer on file:shared (timeoutMs=25) AND disjoint file:other in the SAME run with maxConcurrentTools=1!
        // Keep both writes in the original order. The queued write must not start after A becomes uncertain.
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "wa", name: "write_file" };
          yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "wa", argsFragment: '{"key":"file:shared"}' };
          yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "wa" };
          yield { type: "tool_call_start", frameSeq: 5, sourceIndex: 1, providerCallId: "wc", name: "write_file" };
          yield { type: "tool_call_delta", frameSeq: 6, sourceIndex: 1, providerCallId: "wc", argsFragment: '{"key":"file:other"}' };
          yield { type: "tool_call_end", frameSeq: 7, sourceIndex: 1, providerCallId: "wc" };
          yield { type: "turn_end", frameSeq: 8, stopReason: "tool_use" };
        },
        // Run A step 1: done
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "text_delta", frameSeq: 2, text: "A-and-C-done" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
        },
        // Run B step 0: SAME key file:shared MUST wait until A's writer settles!
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "wb", name: "write_file" };
          yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "wb", argsFragment: '{"key":"file:shared"}' };
          yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "wb" };
          yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
        },
        // Run B step 1: done
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "text_delta", frameSeq: 2, text: "B-done" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
        },
      ]).port,
    });

    const writeTool: EngineToolSpec = {
      name: "write_file",
      schema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
      effectClass: "stateful_local",
      conflictDomain: "fs",
      timeoutMs: 25,
      resolveResources: (args) => [String(args["key"])],
      execute: async (args) => {
        const key = String(args["key"]);
        if (key === "file:shared" && !directEvents.includes("A-start")) {
          directEvents.push("A-start");
          // Deliberately ignore abortSignal!
          await new Promise<void>((resolve) => {
            releaseStuckDirect = resolve;
          });
          directEvents.push("A-settled");
          return "A-ok";
        }
        directEvents.push(`run-${key}`);
        return `ok:${key}`;
      },
    };

    const runA = await directEngine.open(
      "r2-1-runA",
      { target: DEFAULT_TARGET, input: "A", tools: [writeTool] },
      "in-a",
    );
    const termA = await runA.waitForTerminal();
    expect(termA.status).toBe("uncertain");
    expect(termA.settlements).toMatchObject([
      { providerCallId: "wa", status: "uncertain", executionStarted: true },
      { providerCallId: "wc", status: "cancelled", notStartedReason: "predecessor_uncertain", isError: true },
    ]);
    expect(termA.settlements[1]?.executionStarted).toBeUndefined();
    expect(termA.unconfirmedEffects).toMatchObject([
      { callKey: termA.settlements[0]!.callKey, targetResources: ["file:shared"] },
    ]);
    expect(directEvents).toEqual(["A-start"]);

    // Same-key Run B MUST stay blocked until A settles!
    const runB = await directEngine.open(
      "r2-1-runB",
      { target: DEFAULT_TARGET, input: "B", tools: [writeTool] },
      "in-b",
    );
    await new Promise((r) => setTimeout(r, 80));
    expect(directEvents).toEqual(["A-start"]); // B has NOT overlapped with live A!

    releaseStuckDirect();
    const termB = await runB.waitForTerminal();
    expect(termB.status).toBe("completed");
    expect(directEvents).toEqual(["A-start", "A-settled", "run-file:shared"]);
    expect((await runA.getSnapshot())?.terminal).toMatchObject({
      status: "uncertain", unconfirmedEffects: termA.unconfirmedEffects,
    });

    // With one slot the read becomes ready only after the timed-out writer's settlement.
    // With two slots the other write starts before that settlement and finishes afterwards.
    for (const capacity of [1, 2]) {
      const slots = new ExecutionSlotLimiter(capacity);
      const trace: string[] = [];
      let stopWriter!: () => void;
      let notifySettlement!: () => void;
      const stopped = new Promise<void>((resolve) => { stopWriter = resolve; });
      const settled = new Promise<void>((resolve) => { notifySettlement = resolve; });
      const writer: EngineToolSpec = {
        ...writeTool,
        execute: async () => {
          trace.push(`writer:${slots.activeSlots}`);
          await stopped;
          return "late";
        },
      };
      const peer: EngineToolSpec = {
        name: capacity === 1 ? "read_file" : "parallel_write",
        schema: writeTool.schema,
        effectClass: capacity === 1 ? "pure_read" : "stateful_local",
        conflictDomain: "fs",
        resolveResources: async (args) => {
          if (capacity === 1) await settled;
          return [String(args["key"])];
        },
        execute: async () => {
          trace.push(`peer:${slots.activeSlots}`);
          await settled;
          trace.push("finished");
          return "ok";
        },
      };
      let seq = 0;
      const scheduler = new CausalToolScheduler({
        admitStart: (_request, begin) => begin(),
        runId: `r2-slots-${capacity}`, attemptId: "att", writerEpoch: 1, isDurableJournal: false,
        catalogByName: new Map([[writer.name, writer], [peer.name, peer]]),
        policyGate: new DefaultPolicyGate({ allowedTools: [writer.name, peer.name] }),
        lockCoordinator: new ResourceLockCoordinator(), slotLimiter: slots,
        abortSignal: new AbortController().signal, nextSeq: () => ++seq,
        onToolSettled: (s) => {
          if (s.providerCallId !== "writer") return;
          trace.push(s.status);
          notifySettlement();
        },
      });
      scheduler.onToolCallStart(0, "writer", writer.name);
      scheduler.onToolCallDelta(0, "writer", '{"key":"file:shared"}');
      await scheduler.onToolCallEnd(0, "writer");
      scheduler.onToolCallStart(1, "peer", peer.name);
      scheduler.onToolCallDelta(1, "peer", '{"key":"file:other"}');
      await scheduler.onToolCallEnd(1, "peer");
      const outcome = await scheduler.finalizeStep(true).finally(stopWriter);
      expect(outcome.settlements).toMatchObject([
        { providerCallId: "writer", status: "uncertain" },
        { providerCallId: "peer", status: "ok", executionStarted: true },
      ]);
      expect(slots.activeSlots).toBe(0);
      if (capacity === 1) {
        expect(trace).toEqual(["writer:1", "uncertain", "peer:1", "finished"]);
      } else {
        expect(trace[1]).toMatch(/^(writer|peer):2$/);
        expect(trace.slice(2)).toEqual(["uncertain", "finished"]);
      }
    }

    // Also verify writer_termination_proof unlocks a stuck writer after run close, AND CodeMode nested stuck writer retains lock!
    let nestedReleased = false;
    const nestedEvents: string[] = [];
    const codePolicy = new DefaultPolicyGate({ allowedTools: ["run_tool_batch", "nested_write"] });
    const codeEngine = createAgentEngine({
      modelPort: makeScriptedModelPort([
        // Run N1: run_tool_batch calls nested stuck writer on file:nested
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "ce1", name: "run_tool_batch" };
          yield {
            type: "tool_call_delta",
            frameSeq: 3,
            sourceIndex: 0,
            providerCallId: "ce1",
            argsFragment: JSON.stringify({ calls: [{ name: "nested_write", args: { key: "file:nested" } }] }),
          };
          yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "ce1" };
          yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
        },
        // Run N2: direct write on file:nested MUST wait until termination proof!
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "nw2", name: "nested_write" };
          yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "nw2", argsFragment: '{"key":"file:nested"}' };
          yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "nw2" };
          yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
        },
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "text_delta", frameSeq: 2, text: "N2-done" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
        },
      ]).port,
    });

    const nestedWriteTool: EngineToolSpec = {
      name: "nested_write",
      schema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
      effectClass: "stateful_local",
      conflictDomain: "fs",
      timeoutMs: 25,
      resolveResources: (args) => [String(args["key"])],
      execute: async () => {
        if (!nestedReleased) {
          nestedEvents.push("nested-A-start");
          // Never resolves on its own — unlocked solely via writer_termination_proof!
          await new Promise<void>(() => {});
        }
        nestedEvents.push("nested-B-ran");
        return "nested-B-ok";
      },
    };
    const codeStrategy = createCodeModeOrchestrationStrategy({
      policyGate: codePolicy,
    });
    const runN1 = await codeEngine.open(
      "r2-1-nested1",
      {
        target: DEFAULT_TARGET,
        input: "nested cancel",
        tools: [nestedWriteTool],
        governance: { policyGate: codePolicy },
        toolVisibilityStrategy: codeStrategy,
      },
      "in-n1",
    );
    await new Promise((r) => setTimeout(r, 15));
    await codeEngine.submit(runN1, "cancel-n1", { type: "cancel", reason: "abort_nested" });
    const termN1 = await runN1.waitForTerminal();
    expect(termN1.status).toBe("uncertain");
    const nestedUnconfirmed = termN1.unconfirmedEffects.find((e) => e.toolName === "nested_write");
    expect(nestedUnconfirmed).toBeDefined();

    nestedReleased = true;
    const runN2 = await codeEngine.open(
      "r2-1-nested2",
      {
        target: DEFAULT_TARGET,
        input: "nested followup",
        tools: [nestedWriteTool],
        governance: { policyGate: codePolicy },
      },
      "in-n2",
    );
    await new Promise((r) => setTimeout(r, 80));
    expect(nestedEvents).toEqual(["nested-A-start"]); // Blocked by retained nested lock!

    // Delivering writer_termination_proof for closed runN1 releases the retained lock cleanly!
    const proofReceipt = await codeEngine.submit(runN1, "proof-n1", {
      type: "writer_termination_proof",
      callKey: nestedUnconfirmed!.callKey,
      evidence: "os_pid_reaped_verified",
    });
    expect(proofReceipt.status).toBe("consumed");
    const termN2 = await runN2.waitForTerminal();
    expect(termN2.status).toBe("completed");
    expect(nestedEvents).toEqual(["nested-A-start", "nested-B-ran"]);
    expect((await runN1.getSnapshot())?.terminal).toMatchObject({
      status: "uncertain", unconfirmedEffects: termN1.unconfirmedEffects,
    });
  });

  it("R2-#2: slow steerInFlight never blocks cancel behind run control lock, and throwing steerInFlight preserves accepted input without data loss", async () => {
    // Part A: slow steerInFlight (120ms) MUST NOT block cancel submitted concurrently!
    let slowSteerStarted!: () => void;
    const slowSteerStartedPromise = new Promise<void>((r) => {
      slowSteerStarted = r;
    });
    const slowPort: ModelPort = {
      canContinue: () => false,
      async steerInFlight() {
        slowSteerStarted();
        await new Promise((r) => setTimeout(r, 120));
        return true;
      },
      async *stream(req) {
        yield { type: "turn_start", frameSeq: 1 };
        await new Promise<void>((resolve) => {
          if (req.abortSignal.aborted) {
            resolve();
            return;
          }
          req.abortSignal.addEventListener("abort", () => resolve(), { once: true });
        });
        yield { type: "stream_error", frameSeq: 2, error: new DOMException("Aborted", "AbortError"), retryable: false };
      },
    };
    const engSlow = createAgentEngine({ modelPort: slowPort });
    const hSlow = await engSlow.open("r2-2-slow", { target: DEFAULT_TARGET, input: "start" }, "in-s");
    await new Promise((r) => setTimeout(r, 15));
    const steerPromise = engSlow.submit(hSlow, "cmd-slow-steer", {
      type: "steer",
      parts: [{ type: "text", text: "steer while slow" }],
    });
    await slowSteerStartedPromise;
    const tCancel = performance.now();
    const cancelReceipt = await engSlow.submit(hSlow, "cmd-fast-cancel", {
      type: "cancel",
      reason: "urgent_stop",
    });
    const cancelMs = performance.now() - tCancel;
    expect(cancelReceipt.status).toBe("consumed");
    expect(cancelMs).toBeLessThan(60); // Did NOT wait 120ms for steerInFlight!
    await steerPromise;
    const termSlow = await hSlow.waitForTerminal();
    expect(termSlow.status).toBe("cancelled");
    expect(termSlow.unconsumedInputs.some((u) => u.commandId === "cmd-slow-steer")).toBe(true);

    // Part B: steerInFlight throws transport error -> accepted steer MUST be preserved (either consumed on preempted next step or in unconsumedInputs)!
    let throwSteerReqCount = 0;
    const seenTexts: string[] = [];
    const throwingPort: ModelPort = {
      canContinue: () => false,
      async steerInFlight() {
        throw new Error("realtime_transport_reset");
      },
      async *stream(req) {
        throwSteerReqCount += 1;
        seenTexts.push(
          req.messages
            .flatMap((m) => m.blocks)
            .filter((b): b is { readonly type: "text"; readonly text: string } => b.type === "text")
            .map((b) => b.text)
            .join("|"),
        );
        if (throwSteerReqCount === 1) {
          yield { type: "turn_start", frameSeq: 1 };
          await new Promise<void>((resolve) => {
            if (req.abortSignal.aborted) {
              resolve();
              return;
            }
            req.abortSignal.addEventListener("abort", () => resolve(), { once: true });
          });
          yield { type: "stream_error", frameSeq: 2, error: new DOMException("Preempted", "AbortError"), retryable: false };
          return;
        }
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, text: "recovered-steer" };
        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
      },
    };
    const engThrow = createAgentEngine({ modelPort: throwingPort });
    const hThrow = await engThrow.open("r2-2-throw", { target: DEFAULT_TARGET, input: "initial" }, "in-t");
    await new Promise((r) => setTimeout(r, 15));
    const throwReceipt = await engThrow.submit(hThrow, "cmd-throw-steer", {
      type: "steer",
      parts: [{ type: "text", text: "MUST_NOT_LOSE_STEER" }],
    });
    expect(throwReceipt.status).toBe("accepted_in_run");
    const termThrow = await hThrow.waitForTerminal();
    expect(termThrow.status).toBe("completed");
    expect(seenTexts.some((t) => t.includes("MUST_NOT_LOSE_STEER"))).toBe(true);
  });

  it("R2-#4: hardBudget rejects unverifiable media token upper bounds pre-dispatch AND stops before tool execution when post-settle authoritative usage exceeds maxTotalTokens", async () => {
    // Part A: hardBudget + image URL + no countInputTokensUpperBound -> pre-dispatch reject with 0 model calls!
    const { port: mediaPort, requests: mediaReqs } = makeScriptedModelPort([]);
    const mediaLease = new InMemoryBudgetLease({ maxTotalTokens: 100_000, hardBudget: true });
    const mediaTerm = await runAgent(mediaPort, {
      target: DEFAULT_TARGET,
      input: [
        { type: "text", text: "inspect" },
        {
          type: "media",
          modality: "image",
          media: {
            mediaId: "img-url-1",
            sha256: "abc",
            mediaType: "image/png",
            byteLength: 4_000_000,
            url: "https://example.com/a.png",
          },
        },
      ],
      governance: { budgetLease: mediaLease },
    });
    expect(mediaTerm.status).toBe("limit_exceeded");
    expect(mediaTerm.error?.code).toBe("token_upper_bound_unverifiable");
    expect(mediaReqs.length).toBe(0);

    // When ModelPort DOES supply countInputTokensUpperBound, hardBudget uses it and permits dispatch!
    const boundedMediaPort: ModelPort = {
      canContinue: () => false,
      countInputTokensUpperBound: () => 2500,
      async *stream() {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, text: "counted-ok" };
        yield {
          type: "turn_end",
          frameSeq: 3,
          stopReason: "end_turn",
          usage: {
            totalInputTokens: 2100,
            uncachedInputTokens: 2100,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            outputTokens: 10,
            authoritative: true,
          },
        };
      },
    };
    const boundedTerm = await runAgent(boundedMediaPort, {
      target: DEFAULT_TARGET,
      input: [
        { type: "text", text: "inspect" },
        {
          type: "media",
          modality: "image",
          media: {
            mediaId: "img-url-2",
            sha256: "def",
            mediaType: "image/png",
            byteLength: 4_000_000,
            url: "https://example.com/b.png",
          },
        },
      ],
      governance: { budgetLease: new InMemoryBudgetLease({ maxTotalTokens: 10_000, hardBudget: true }) },
    });
    expect(boundedTerm.status).toBe("completed");

    // Part B: Post-settle authoritative usage (1,201) exceeds hardBudget maxTotalTokens (1,000) -> 0 tool executions!
    let overBudgetToolRuns = 0;
    const { port: overPort } = makeScriptedModelPort([
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "ob1", name: "expensive_write" };
        yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "ob1", argsFragment: "{}" };
        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "ob1" };
        yield {
          type: "turn_end",
          frameSeq: 5,
          stopReason: "tool_use",
          usage: {
            totalInputTokens: 901,
            uncachedInputTokens: 901,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            outputTokens: 300,
            authoritative: true,
          },
        };
      },
    ]);
    const overTerm = await runAgent(overPort, {
      target: DEFAULT_TARGET,
      maxOutputTokens: 200,
      input: "short prompt",
      tools: [
        {
          name: "expensive_write",
          schema: { type: "object", properties: {} },
          effectClass: "stateful_local",
          execute: async () => {
            overBudgetToolRuns += 1;
            return "should-not-run";
          },
        },
      ],
      governance: { budgetLease: new InMemoryBudgetLease({ maxTotalTokens: 1000, hardBudget: true }) },
    });
    expect(overBudgetToolRuns).toBe(0);
    expect(overTerm.status).toBe("limit_exceeded");
    expect(overTerm.error?.code).toBe("budget_exceeded");
    expect(overTerm.settlements[0]?.notStartedReason).toBe("budget_exceeded");
  });

  it("R2-#5: open() and submit() deep-clone and freeze host inputs so post-call caller mutation cannot drift active run from journal", async () => {
    const seenPromptTexts: string[] = [];
    const { port } = makeScriptedModelPort(
      [
        async function* (req) {
          await new Promise((r) => setTimeout(r, 30));
          seenPromptTexts.push(
            req.messages
              .flatMap((m) => m.blocks)
              .filter((b): b is { readonly type: "text"; readonly text: string } => b.type === "text")
              .map((b) => b.text)
              .join("|"),
          );
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "im1", name: "noop" };
          yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "im1", argsFragment: "{}" };
          yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "im1" };
          yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
        },
        async function* (req) {
          seenPromptTexts.push(
            req.messages
              .flatMap((m) => m.blocks)
              .filter((b): b is { readonly type: "text"; readonly text: string } => b.type === "text")
              .map((b) => b.text)
              .join("|"),
          );
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "text_delta", frameSeq: 2, text: "first-turn-done" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
        },
        async function* (req) {
          seenPromptTexts.push(
            req.messages
              .flatMap((m) => m.blocks)
              .filter((b): b is { readonly type: "text"; readonly text: string } => b.type === "text")
              .map((b) => b.text)
              .join("|"),
          );
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "text_delta", frameSeq: 2, text: "immutable-ok" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
        },
      ],
      { canContinueFn: () => false },
    );
    const engine = createAgentEngine({ modelPort: port });
    const mutableInitialPart = { type: "text" as const, text: "ORIGINAL_OPEN_TEXT" };
    const mutableInitialInput = [mutableInitialPart];
    const handle = await engine.open(
      "r2-5-immut",
      {
        target: DEFAULT_TARGET,
        input: mutableInitialInput,
        tools: [{ name: "noop", schema: { type: "object", properties: {} }, effectClass: "pure_read", execute: async () => "ok" }],
      },
      "in-immut",
    );
    // Immediately mutate caller's array & object!
    mutableInitialPart.text = "MUTATED_OPEN_TEXT";
    mutableInitialInput.push({ type: "text", text: "INJECTED_OPEN_EXTRA" });

    const mutableAppendPart = { type: "text" as const, text: "ORIGINAL_APPEND_TEXT" };
    const mutableAppendParts = [mutableAppendPart];
    const mutableMeta: Record<string, unknown> = { tag: "orig-meta" };
    await engine.submit(handle, "cmd-append-immut", {
      type: "append_input",
      parts: mutableAppendParts,
      metadata: mutableMeta,
    });
    // Mutate submitted parts & metadata after submit returns!
    mutableAppendPart.text = "MUTATED_APPEND_TEXT";
    mutableAppendParts.push({ type: "text", text: "INJECTED_APPEND_EXTRA" });
    mutableMeta["tag"] = "mutated-meta";

    const term = await handle.waitForTerminal();
    expect(term.status).toBe("completed");
    expect(seenPromptTexts.length).toBe(3);
    expect(seenPromptTexts.every((s) => !s.includes("MUTATED_") && !s.includes("INJECTED_"))).toBe(true);
    expect(seenPromptTexts[0]).toContain("ORIGINAL_OPEN_TEXT");
    expect(seenPromptTexts[2]).toContain("ORIGINAL_APPEND_TEXT");
    const snap = await handle.getSnapshot();
    const appendedItem = snap?.items.find((i) => i.kind === "user_input" && i.commandId === "cmd-append-immut");
    expect(appendedItem?.kind === "user_input" && appendedItem.metadata?.["tag"]).toBe("orig-meta");
  });

  it("R2-#6: tool visibility detects same-name schema replacement v1->v2 AND engine preserves interleaved [text1, tool_call, text2] ordering", async () => {
    // Part A: Same-name tool replacement (v1 string -> v2 number) MUST NOT freeze stale v1 schema!
    const strat = createOnDemandToolSearchStrategy({ directExposureThreshold: 10 });
    const targetInline = { ...DEFAULT_TARGET, supportsInlineToolBlocks: true };
    const toolV1: EngineToolSpec = {
      name: "calc",
      description: "v1",
      schema: { type: "object", properties: { x: { type: "string" } }, required: ["x"] },
      effectClass: "pure_read",
      execute: async () => "v1",
    };
    const toolV2: EngineToolSpec = {
      name: "calc",
      description: "v2",
      schema: { type: "object", properties: { x: { type: "number" } }, required: ["x"] },
      effectClass: "pure_read",
      execute: async () => "v2",
    };
    const plan0 = strat.planVisibleTools({
      step: 0,
      target: targetInline,
      catalog: [toolV1],
      catalogRev: "rev-1",
      discoveredToolNames: new Set(),
    });
    expect(plan0.visibleTools[0]?.schema.properties?.["x"]?.type).toBe("string");
    const plan1 = strat.planVisibleTools({
      step: 1,
      target: targetInline,
      catalog: [toolV2],
      catalogRev: "rev-2",
      previousCatalogRev: "rev-1",
      discoveredToolNames: new Set(),
    });
    expect(plan1.visibleTools[0]?.schema.properties?.["x"]?.type).toBe("number");
    expect(plan1.visibleTools[0]?.description).toBe("v2");

    // Part B: Interleaved [text1, tool_call, text2] preserves exact block order in journal AND subsequent model projection!
    const { port, requests } = makeScriptedModelPort([
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, blockId: "t1", text: "BEFORE_CALL" };
        yield { type: "tool_call_start", frameSeq: 3, sourceIndex: 0, providerCallId: "inter_1", name: "probe" };
        yield { type: "tool_call_delta", frameSeq: 4, sourceIndex: 0, providerCallId: "inter_1", argsFragment: "{}" };
        yield { type: "tool_call_end", frameSeq: 5, sourceIndex: 0, providerCallId: "inter_1" };
        yield { type: "text_delta", frameSeq: 6, blockId: "t2", text: "AFTER_CALL" };
        yield { type: "turn_end", frameSeq: 7, stopReason: "tool_use" };
      },
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, text: "done" };
        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
      },
    ]);
    const eng = createAgentEngine({ modelPort: port });
    const h = await eng.open(
      "r2-6-interleave",
      {
        target: DEFAULT_TARGET,
        input: "interleave",
        tools: [{ name: "probe", schema: { type: "object", properties: {} }, effectClass: "pure_read", execute: async () => "ok" }],
      },
      "in-il",
    );
    const term = await h.waitForTerminal();
    expect(term.status).toBe("completed");
    const snap = await h.getSnapshot();
    const turn0 = snap?.items.find((i) => i.kind === "assistant_turn");
    expect(turn0?.kind).toBe("assistant_turn");
    if (turn0?.kind === "assistant_turn") {
      expect(turn0.blocks.map((b) => (b.type === "text" ? `text:${b.text}` : b.type))).toEqual([
        "text:BEFORE_CALL",
        "tool_call",
        "text:AFTER_CALL",
      ]);
    }
    const projectedAssistant = requests[1]?.messages.find((m) => m.role === "assistant");
    expect(projectedAssistant?.blocks.map((b) => (b.type === "text" ? `text:${b.text}` : b.type))).toEqual([
      "text:BEFORE_CALL",
      "tool_call",
      "text:AFTER_CALL",
    ]);
  });

  it("R2-#7: schema normalizer preserves allOf additionalProperties lexical scope equivalence AND exact BigInt decimal multipleOf rejects 1000000000.5", () => {
    const scopedAllOfSchema = {
      type: "object",
      properties: { label: { type: "string" } },
      allOf: [{ additionalProperties: false }],
    } as const;
    const normalizedScoped = normalizeJsonSchemaDeterministically(scopedAllOfSchema);
    // In JSON Schema, `{ properties: { label }, allOf: [{ additionalProperties: false }] }` MUST REJECT `{ label: "ok" }`
    // because the subschema inside `allOf` has no `properties` of its own!
    expect(validateToolArgsObject({ label: "ok" }, scopedAllOfSchema).ok).toBe(false);
    expect(validateToolArgsObject({ label: "ok" }, normalizedScoped).ok).toBe(false);
    expect(validateToolArgsObject({}, scopedAllOfSchema).ok).toBe(true);
    expect(validateToolArgsObject({}, normalizedScoped).ok).toBe(true);

    // Same for $ref + sibling additionalProperties lexical scope!
    const scopedRefSchema = {
      type: "object",
      $defs: { WithLabel: { type: "object", properties: { label: { type: "string" } } } },
      $ref: "#/$defs/WithLabel",
      additionalProperties: false,
    } as const;
    const normalizedScopedRef = normalizeJsonSchemaDeterministically(scopedRefSchema);
    expect(validateToolArgsObject({ label: "ok" }, scopedRefSchema).ok).toBe(false);
    expect(validateToolArgsObject({ label: "ok" }, normalizedScopedRef).ok).toBe(false);

    // Exact decimal multipleOf: 1000000000.5 MUST be rejected for multipleOf: 1, while 0.3 passes for 0.1!
    const multIntSchema = {
      type: "object",
      properties: { n: { type: "number", multipleOf: 1 } },
      required: ["n"],
    } as const;
    expect(validateToolArgsObject({ n: 1_000_000_000.5 }, multIntSchema).ok).toBe(false);
    expect(validateToolArgsObject({ n: 1_000_000_000 }, multIntSchema).ok).toBe(true);
    expect(validateToolArgsObject({ n: -1_000_000_000.5 }, multIntSchema).ok).toBe(false);

    const multDecSchema = {
      type: "object",
      properties: { price: { type: "number", multipleOf: 0.1 } },
      required: ["price"],
    } as const;
    expect(validateToolArgsObject({ price: 0.3 }, multDecSchema).ok).toBe(true);
    expect(validateToolArgsObject({ price: 0.35 }, multDecSchema).ok).toBe(false);
  });

  it("R3-#1: late Accepted(jobId) after timeout grace and bare void cancel() keep target resource lock until real termination while bounding cancel wait for disjoint keys", async () => {
    // Branch A: stateful_local tool times out past 50ms grace -> queued C stays unstarted ->
    // A late-returns Accepted(jobId, controlHandle: { onSettled }) -> same-key B MUST STILL WAIT until onSettled!
    let finishLateReturn!: () => void;
    let finishBackgroundJobA!: () => void;
    const bgSettledA = new Promise<void>((r) => {
      finishBackgroundJobA = r;
    });
    const logA: string[] = [];
    const engA = createAgentEngine({
      defaultLimits: { maxConcurrentTools: 1 },
      modelPort: makeScriptedModelPort([
        // Run A: write(shared, timeout=20) + write(other) in same concurrency=1 run!
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "la1", name: "w" };
          yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "la1", argsFragment: '{"k":"shared"}' };
          yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "la1" };
          yield { type: "tool_call_start", frameSeq: 5, sourceIndex: 1, providerCallId: "lc1", name: "w" };
          yield { type: "tool_call_delta", frameSeq: 6, sourceIndex: 1, providerCallId: "lc1", argsFragment: '{"k":"other"}' };
          yield { type: "tool_call_end", frameSeq: 7, sourceIndex: 1, providerCallId: "lc1" };
          yield { type: "turn_end", frameSeq: 8, stopReason: "tool_use" };
        },
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "text_delta", frameSeq: 2, text: "A-done" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
        },
        // Run B: same key shared
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "lb1", name: "w" };
          yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "lb1", argsFragment: '{"k":"shared"}' };
          yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "lb1" };
          yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
        },
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "text_delta", frameSeq: 2, text: "B-done" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
        },
      ]).port,
    });
    const lateAcceptedTool: EngineToolSpec = {
      name: "w",
      schema: { type: "object", properties: { k: { type: "string" } }, required: ["k"] },
      effectClass: "stateful_local",
      conflictDomain: "fs",
      timeoutMs: 20,
      resolveResources: (a) => [`res:${String(a["k"])}`],
      execute: async (a) => {
        const key = String(a["k"]);
        if (key === "shared" && !logA.includes("A-start")) {
          logA.push("A-start");
          await new Promise<void>((r) => {
            finishLateReturn = r;
          });
          logA.push("A-returned-accepted");
          return {
            kind: "accepted",
            jobId: "late-job-1",
            ownerEpoch: 1,
            targetResources: ["res:shared"],
            deadlineMs: Date.now() + 60_000,
            controlHandle: {
              // Bare void cancel acknowledges stop request ONLY — does NOT prove writer termination!
              cancel: async () => {
                logA.push("A-cancel-acked");
              },
              onSettled: bgSettledA,
            },
          };
        }
        logA.push(`ran:${key}`);
        return `ok:${key}`;
      },
    };
    const hA = await engA.open("r3-1-a", { target: DEFAULT_TARGET, input: "A", tools: [lateAcceptedTool] }, "in-a");
    const tA = await hA.waitForTerminal();
    expect(tA.status).toBe("uncertain");
    expect(tA.settlements).toMatchObject([
      { providerCallId: "la1", status: "uncertain", executionStarted: true },
      { providerCallId: "lc1", status: "cancelled", notStartedReason: "predecessor_uncertain", isError: true },
    ]);
    expect(tA.settlements[1]?.executionStarted).toBeUndefined();
    expect(tA.unconfirmedEffects).toMatchObject([
      { callKey: tA.settlements[0]!.callKey, targetResources: ["res:shared"] },
    ]);
    expect(logA).toEqual(["A-start"]);

    const hB = await engA.open("r3-1-b", { target: DEFAULT_TARGET, input: "B", tools: [lateAcceptedTool] }, "in-b");
    await new Promise((r) => setTimeout(r, 30));
    expect(logA).toEqual(["A-start"]);

    // Now A's execute() late-returns Accepted(jobId) AND cancel() acks void — B MUST STILL WAIT!
    finishLateReturn();
    await new Promise((r) => setTimeout(r, 80));
    expect(logA).toContain("A-returned-accepted");
    expect(logA).toContain("A-cancel-acked");
    expect(logA).not.toContain("ran:shared"); // B STILL blocked!

    // Now the external background job truly settles -> B immediately runs!
    finishBackgroundJobA();
    const tB = await hB.waitForTerminal();
    expect(tB.status).toBe("completed");
    expect(logA.at(-1)).toBe("ran:shared");
    expect(logA).not.toContain("ran:other");
    expect((await hA.getSnapshot())?.terminal).toMatchObject({
      status: "uncertain", unconfirmedEffects: tA.unconfirmedEffects,
    });

    // Branch B: immediate Accepted(jobId) on non-durable journal with HUNG cancel() (never resolves)
    // Independent run C may still write while same-key B waits until writer_termination_proof(jobId).
    const logB: string[] = [];
    const engB = createAgentEngine({
      defaultLimits: { maxConcurrentTools: 1 },
      modelPort: makeScriptedModelPort([
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "ba1", name: "job_w" };
          yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "ba1", argsFragment: '{"k":"shared"}' };
          yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "ba1" };
          yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
        },
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "bc1", name: "job_w" };
          yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "bc1", argsFragment: '{"k":"disjoint"}' };
          yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "bc1" };
          yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
        },
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "text_delta", frameSeq: 2, text: "C-ok" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
        },
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "bb1", name: "job_w" };
          yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "bb1", argsFragment: '{"k":"shared"}' };
          yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "bb1" };
          yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
        },
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "text_delta", frameSeq: 2, text: "B2-ok" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
        },
      ]).port,
    });
    const hungCancelTool: EngineToolSpec = {
      name: "job_w",
      schema: { type: "object", properties: { k: { type: "string" } }, required: ["k"] },
      effectClass: "stateful_local",
      conflictDomain: "fs",
      resolveResources: (a) => [`res:${String(a["k"])}`],
      execute: async (a) => {
        const key = String(a["k"]);
        if (key === "shared" && !logB.includes("hung-A-accepted")) {
          logB.push("hung-A-accepted");
          return {
            kind: "accepted",
            jobId: "hung-cancel-job-9",
            ownerEpoch: 1,
            targetResources: ["res:shared"],
            deadlineMs: Date.now() + 60_000,
            controlHandle: {
              cancel: () => new Promise<void>(() => {}), // Deliberately hangs forever!
            },
          };
        }
        logB.push(`ran:${key}`);
        return `ok:${key}`;
      },
    };
    const tHungStart = performance.now();
    const hHungA = await engB.open("r3-1-hung-a", { target: DEFAULT_TARGET, input: "A", tools: [hungCancelTool] }, "in-ha");
    const tHungA = await hHungA.waitForTerminal();
    expect(tHungA.status).toBe("uncertain");
    expect(performance.now() - tHungStart).toBeLessThan(300); // Bounded cancel wait!

    const hHungC = await engB.open("r3-1-hung-c", { target: DEFAULT_TARGET, input: "C", tools: [hungCancelTool] }, "in-hc");
    expect((await hHungC.waitForTerminal()).status).toBe("completed");
    expect(logB).toEqual(["hung-A-accepted", "ran:disjoint"]);

    const hHungB = await engB.open("r3-1-hung-b", { target: DEFAULT_TARGET, input: "B", tools: [hungCancelTool] }, "in-hb");
    await new Promise((r) => setTimeout(r, 60));
    expect(logB).toEqual(["hung-A-accepted", "ran:disjoint"]); // Same-key B blocked!

    const proof = await engB.submit(hHungA, "proof-job9", {
      type: "writer_termination_proof",
      callKey: tHungA.unconfirmedEffects[0]!.callKey,
      jobId: "hung-cancel-job-9",
      evidence: "remote_job_reaped",
    });
    expect(proof.status).toBe("consumed");
    expect((await hHungB.waitForTerminal()).status).toBe("completed");
    expect(logB).toEqual(["hung-A-accepted", "ran:disjoint", "ran:shared"]);
    expect((await hHungA.getSnapshot())?.terminal).toMatchObject({
      status: "uncertain", unconfirmedEffects: tHungA.unconfirmedEffects,
    });
  });

  it("R3-#2: successful native steerInFlight is recorded once in canonical history, preserved on full replay, and NOT duplicated on stateful continuation", async () => {
    // Part A: Full replay (canContinue = false)
    let releaseStep1!: () => void;
    let step1Started!: () => void;
    const step1StartedP = new Promise<void>((r) => {
      step1Started = r;
    });
    const fullReqs: ModelStreamRequest[] = [];
    const fullReplayPort: ModelPort = {
      canContinue: () => false,
      async steerInFlight() {
        return true;
      },
      async *stream(req) {
        fullReqs.push(req);
        if (fullReqs.length === 1) {
          yield { type: "turn_start", frameSeq: 1 };
          step1Started();
          await new Promise<void>((r) => {
            releaseStep1 = r;
          });
          yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "rd_1", name: "read_only" };
          yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "rd_1", argsFragment: "{}" };
          yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "rd_1" };
          yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
          return;
        }
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, text: "replayed-steer-ok" };
        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
      },
    };
    const engFull = createAgentEngine({ modelPort: fullReplayPort });
    const hFull = await engFull.open(
      "r3-2-full",
      {
        target: DEFAULT_TARGET,
        input: "initial task",
        tools: [{ name: "read_only", schema: { type: "object", properties: {} }, effectClass: "pure_read", execute: async () => "read-val" }],
      },
      "in-f",
    );
    await step1StartedP;
    const steerRec = await engFull.submit(hFull, "cmd-native-steer-1", {
      type: "steer",
      parts: [{ type: "text", text: "STEER_DIRECTIVE_METRIC_ONLY" }],
    });
    expect(steerRec.status).toBe("accepted_in_run");
    expect(steerRec.acceptedSeq).toBeGreaterThan(0);
    releaseStep1();
    const termFull = await hFull.waitForTerminal();
    expect(termFull.status).toBe("completed");
    expect(termFull.unconsumedInputs).toEqual([]);
    const steerAfterFull = await engFull.submit(hFull, "cmd-native-steer-1", {
      type: "steer",
      parts: [{ type: "text", text: "STEER_DIRECTIVE_METRIC_ONLY" }],
    });
    expect(steerAfterFull.status).toBe("consumed");
    expect(steerAfterFull.seenAtStep).toBe(1);
    expect(steerAfterFull.deliveryMode).toBe("native_in_flight");

    const snapFull = await hFull.getSnapshot();
    const matchingCanonical = snapFull?.items.filter(
      (i) => i.kind === "user_input" && i.commandId === "cmd-native-steer-1",
    );
    expect(matchingCanonical?.length).toBe(1);
    const steerItem = matchingCanonical?.[0];
    expect(steerItem?.kind === "user_input" && steerItem.seenAtStep).toBe(1);
    expect(steerItem?.kind === "user_input" && steerItem.deliveryMode).toBe("native_in_flight");
    expect(
      snapFull?.facts.some(
        (f) => f.type === "steer_absorbed" && f.commandId === "cmd-native-steer-1" && f.seenAtStep === 1,
      ),
    ).toBe(true);
    // Step 2 full replay MUST contain the steered directive text!
    const step2FullText = JSON.stringify(fullReqs[1]?.messages ?? []);
    expect(step2FullText).toContain("STEER_DIRECTIVE_METRIC_ONLY");

    // Part B: Stateful continuation (canContinue = true + responseId) MUST NOT duplicate steer on step 2 delta!
    let releaseCont1!: () => void;
    let cont1Started!: () => void;
    const cont1StartedP = new Promise<void>((r) => {
      cont1Started = r;
    });
    const contReqs: ModelStreamRequest[] = [];
    const statefulPort: ModelPort = {
      canContinue: () => true,
      async steerInFlight() {
        return true;
      },
      async *stream(req) {
        contReqs.push(req);
        if (contReqs.length === 1) {
          yield { type: "turn_start", frameSeq: 1, responseId: "resp_steer_1" };
          cont1Started();
          await new Promise<void>((r) => {
            releaseCont1 = r;
          });
          yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "rd_c1", name: "read_only" };
          yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "rd_c1", argsFragment: "{}" };
          yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "rd_c1" };
          yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use", responseId: "resp_steer_1" };
          return;
        }
        yield { type: "turn_start", frameSeq: 1, responseId: "resp_steer_2" };
        yield { type: "text_delta", frameSeq: 2, text: "continued-no-dup" };
        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn", responseId: "resp_steer_2" };
      },
    };
    const engCont = createAgentEngine({ modelPort: statefulPort });
    const hCont = await engCont.open(
      "r3-2-cont",
      {
        target: DEFAULT_TARGET,
        input: "initial stateful task",
        tools: [{ name: "read_only", schema: { type: "object", properties: {} }, effectClass: "pure_read", execute: async () => "read-val" }],
      },
      "in-c",
    );
    await cont1StartedP;
    const contRec = await engCont.submit(hCont, "cmd-native-steer-cont", {
      type: "steer",
      parts: [{ type: "text", text: "STATEFUL_STEER_UNIQUE_999" }],
    });
    expect(contRec.status).toBe("accepted_in_run");
    expect(contRec.acceptedSeq).toBeGreaterThan(0);
    releaseCont1();
    const termCont = await hCont.waitForTerminal();
    expect(termCont.status).toBe("completed");
    const contAfter = await engCont.submit(hCont, "cmd-native-steer-cont", {
      type: "steer",
      parts: [{ type: "text", text: "STATEFUL_STEER_UNIQUE_999" }],
    });
    expect(contAfter.status).toBe("consumed");
    expect(contAfter.deliveryMode).toBe("native_in_flight");
    expect(contReqs[1]?.continuationToken?.responseId).toBe("resp_steer_1");
    // Step 2 stateful continuation sends ONLY the new tool_result, NOT a duplicate copy of STATEFUL_STEER_UNIQUE_999!
    expect(JSON.stringify(contReqs[1]?.messages ?? [])).not.toContain("STATEFUL_STEER_UNIQUE_999");
    expect(JSON.stringify(contReqs[1]?.messages ?? [])).toContain("read-val");
    const snapCont = await hCont.getSnapshot();
    expect(
      snapCont?.items.filter((i) => i.kind === "user_input" && i.commandId === "cmd-native-steer-cont").length,
    ).toBe(1);
  });

  it("R3-#4: slow countInputTokensUpperBound and async reserve obey deadline/cancel immediately with 0 model calls and 0 leaked reservations", async () => {
    let streamCalls = 0;
    const slowMeterPort: ModelPort = {
      canContinue: () => false,
      async countInputTokensUpperBound() {
        await new Promise((r) => setTimeout(r, 95));
        return 50;
      },
      async *stream() {
        streamCalls += 1;
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "turn_end", frameSeq: 2, stopReason: "end_turn" };
      },
    };
    const lease = new InMemoryBudgetLease({ maxTotalTokens: 10_000, hardBudget: true });
    const t0 = performance.now();
    const term = await runAgent(slowMeterPort, {
      target: DEFAULT_TARGET,
      input: "deadline during meter",
      limits: { deadlineMs: 10 },
      governance: { budgetLease: lease },
    });
    const elapsedMs = performance.now() - t0;
    expect(term.status).toBe("limit_exceeded");
    expect(term.error?.code).toBe("deadline_exceeded");
    expect(streamCalls).toBe(0);
    expect(elapsedMs).toBeLessThan(65); // Did NOT wait 95ms for countInputTokensUpperBound!
    expect(lease.snapshot().reservedPendingTokens).toBe(0);

    // Async reserve interrupted by cancel before stream starts -> 0 stream calls & 0 pending tokens!
    const innerLease = new InMemoryBudgetLease({ maxTotalTokens: 10_000, hardBudget: true });
    let reserveEntered!: () => void;
    const reserveEnteredP = new Promise<void>((r) => {
      reserveEntered = r;
    });
    const asyncLease: BudgetLease = {
      reserve: async (req) => {
        reserveEntered();
        await new Promise((r) => setTimeout(r, 40));
        return innerLease.reserve(req);
      },
      settle: (input) => innerLease.settle(input),
      releaseUndelivered: (attemptId) => innerLease.releaseUndelivered(attemptId),
      deriveChildLease: (slice) => innerLease.deriveChildLease(slice),
      snapshot: () => innerLease.snapshot(),
    };
    let asyncResStreamCalls = 0;
    const fastMeterPort: ModelPort = {
      canContinue: () => false,
      countInputTokensUpperBound: () => 50,
      async *stream() {
        asyncResStreamCalls += 1;
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "turn_end", frameSeq: 2, stopReason: "end_turn" };
      },
    };
    const engRes2 = createAgentEngine({ modelPort: fastMeterPort });
    const hRes2 = await engRes2.open(
      "r3-4-async-reserve-2",
      {
        target: DEFAULT_TARGET,
        input: "cancel during async reserve",
        governance: { budgetLease: asyncLease },
      },
      "in-ar2",
    );
    await reserveEnteredP;
    await engRes2.submit(hRes2, "cancel-ar2", { type: "cancel", reason: "stop_before_dispatch" });
    const termRes2 = await hRes2.waitForTerminal();
    await new Promise((r) => setTimeout(r, 60)); // Let late reserve settle and verify cleanup ran!
    expect(termRes2.status).toBe("cancelled");
    expect(asyncResStreamCalls).toBe(0);
    expect(innerLease.snapshot().reservedPendingTokens).toBe(0);
  });

  it("R3-#5: shared createOnDemandToolSearchStrategy() isolates frozen tool baselines across separate runs while preserving prefix within a run", async () => {
    const sharedStrategy = createOnDemandToolSearchStrategy({ directExposureThreshold: 12 });
    const inlineTarget: ModelTargetDescriptor = { ...DEFAULT_TARGET, supportsInlineToolBlocks: true };
    let engRef!: ReturnType<typeof createAgentEngine>;

    const alphaTool: EngineToolSpec = {
      name: "alpha",
      description: "Alpha tool from Run 1",
      schema: { type: "object", properties: {} },
      effectClass: "pure_read",
      execute: async () => "a",
    };
    const betaTool: EngineToolSpec = {
      name: "beta",
      description: "Beta tool from Run 2",
      schema: { type: "object", properties: {} },
      effectClass: "pure_read",
      execute: async () => "b",
    };
    const betaExtra1: EngineToolSpec = {
      name: "beta_extra_1",
      description: "Extra 1",
      schema: { type: "object", properties: {} },
      effectClass: "pure_read",
      execute: async () => "b1",
    };
    const betaExtra2: EngineToolSpec = {
      name: "beta_extra_2",
      description: "Extra 2",
      schema: { type: "object", properties: {} },
      effectClass: "pure_read",
      execute: async () => "b2",
    };

    const { port, requests } = makeScriptedModelPort([
      // Run 1 step 1: alpha only
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, text: "run1-ok" };
        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
      },
      // Run 2 step 1: beta only -> updates catalog to [beta, beta_extra_1]
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "b_s1", name: "beta" };
        yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "b_s1", argsFragment: "{}" };
        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "b_s1" };
        yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
        engRef.updateToolCatalog?.("r3-5-run2", [betaTool, betaExtra1], "rev-2");
      },
      // Run 2 step 2: [beta] frozen + delta add beta_extra_1 -> updates catalog to [beta, beta_extra_1, beta_extra_2]
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "b_s2", name: "beta_extra_1" };
        yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "b_s2", argsFragment: "{}" };
        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "b_s2" };
        yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
        engRef.updateToolCatalog?.("r3-5-run2", [betaTool, betaExtra1, betaExtra2], "rev-3");
      },
      // Run 2 step 3: [beta] frozen + cumulative deltas [beta_extra_1, beta_extra_2]
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, text: "run2-ok" };
        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
      },
    ]);

    engRef = createAgentEngine({ modelPort: port });
    const h1 = await engRef.open(
      "r3-5-run1",
      { target: inlineTarget, input: "r1", tools: [alphaTool], toolVisibilityStrategy: sharedStrategy },
      "in-r1",
    );
    expect((await h1.waitForTerminal()).status).toBe("completed");

    const gate2 = new DefaultPolicyGate({ allowedTools: ["beta", "beta_extra_1", "beta_extra_2"] });
    const h2 = await engRef.open(
      "r3-5-run2",
      {
        target: inlineTarget,
        input: "r2",
        tools: [betaTool],
        governance: { policyGate: gate2 },
        toolVisibilityStrategy: sharedStrategy,
      },
      "in-r2",
    );
    expect((await h2.waitForTerminal()).status).toBe("completed");

    // Run 1 saw ONLY alpha
    expect(requests[0]?.tools.map((t) => t.name)).toEqual(["alpha"]);
    // Run 2 step 1 MUST see ONLY beta with ZERO alpha leak and NO inline deltas!
    expect(requests[1]?.tools.map((t) => t.name)).toEqual(["beta"]);
    expect(requests[1]?.inlineToolDeltas).toBeUndefined();
    // Run 2 steps 2 & 3 preserve top-level prefix ["beta"] with cumulative deltas!
    expect(requests[2]?.tools.map((t) => t.name)).toEqual(["beta"]);
    expect(requests[2]?.inlineToolDeltas?.map((d) => (d.action === "add" ? d.tool.name : d.name))).toEqual([
      "beta_extra_1",
    ]);
    expect(requests[3]?.tools.map((t) => t.name)).toEqual(["beta"]);
    expect(requests[3]?.inlineToolDeltas?.map((d) => (d.action === "add" ? d.tool.name : d.name))).toEqual([
      "beta_extra_1",
      "beta_extra_2",
    ]);
  });

  it("R3-#6: normalizeJsonSchemaDeterministically preserves explicit safe-integer bounds (MIN_SAFE_INTEGER / MAX_SAFE_INTEGER)", () => {
    const safeIntSchema = {
      type: "object",
      properties: {
        id: {
          type: "integer",
          minimum: Number.MIN_SAFE_INTEGER,
          maximum: Number.MAX_SAFE_INTEGER,
        },
      },
      required: ["id"],
    } as const;
    const normalized = normalizeJsonSchemaDeterministically(safeIntSchema);
    expect(normalized.properties?.id?.minimum).toBe(Number.MIN_SAFE_INTEGER);
    expect(normalized.properties?.id?.maximum).toBe(Number.MAX_SAFE_INTEGER);

    for (const schema of [safeIntSchema, normalized]) {
      expect(validateToolArgsObject({ id: Number.MAX_SAFE_INTEGER }, schema).ok).toBe(true);
      expect(validateToolArgsObject({ id: Number.MIN_SAFE_INTEGER }, schema).ok).toBe(true);
      expect(validateToolArgsObject({ id: 9_007_199_254_740_992 }, schema).ok).toBe(false);
      expect(validateToolArgsObject({ id: -9_007_199_254_740_992 }, schema).ok).toBe(false);
    }
  });

  it("R4-#1: early writer_termination_proof reconciles with delayed Accepted(jobId), late jobId binding, and same-commandId idempotency without dropping unproved lock protection", async () => {
    // Part A: Host submits proof with (callKey, jobId) BEFORE delayed Accepted(jobId) arrives -> B runs immediately, same commandId stays idempotent!
    const sharedLocks = new ResourceLockCoordinator();
    const eventsA: string[] = [];
    let capturedCallKeyA = "";
    let toolAEntered!: () => void;
    const toolAEnteredP = new Promise<void>((r) => {
      toolAEntered = r;
    });
    let releaseAcceptedA!: () => void;
    const releaseAcceptedAP = new Promise<void>((r) => {
      releaseAcceptedA = r;
    });

    const toolA: EngineToolSpec = {
      name: "delayed_job_writer",
      schema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
      effectClass: "stateful_local",
      conflictDomain: "fs",
      resolveResources: (args) => [`res:${String(args["key"])}`],
      async execute(_args, ctx) {
        capturedCallKeyA = ctx.callKey;
        eventsA.push("A-started");
        toolAEntered();
        await releaseAcceptedAP;
        return {
          kind: "accepted",
          jobId: "job-early-proof-1",
          ownerEpoch: ctx.writerEpoch,
          targetResources: ["res:early-key"],
          deadlineMs: Date.now() + 60_000,
        };
      },
    };
    const toolB: EngineToolSpec = {
      name: "peer_writer",
      schema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
      effectClass: "stateful_local",
      conflictDomain: "fs",
      resolveResources: (args) => [`res:${String(args["key"])}`],
      async execute(args) {
        eventsA.push(`B-ran:${String(args["key"])}`);
        return "b-ok";
      },
    };

    const { port: portA } = makeScriptedModelPort([
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "tc_ea", name: "delayed_job_writer" };
        yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "tc_ea", argsFragment: '{"key":"early-key"}' };
        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "tc_ea" };
        yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
      },
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "tc_eb", name: "peer_writer" };
        yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "tc_eb", argsFragment: '{"key":"early-key"}' };
        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "tc_eb" };
        yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
      },
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, text: "B-done" };
        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
      },
    ]);

    const engA = createAgentEngine({ modelPort: portA, lockCoordinator: sharedLocks });
    const hA = await engA.open("r4-1-early-A", { target: DEFAULT_TARGET, input: "run A", tools: [toolA] }, "in-ea");
    await toolAEnteredP;

    // Submit termination proof BEFORE delayed Accepted(jobId) returns!
    const earlyProofCmd = {
      type: "writer_termination_proof" as const,
      callKey: capturedCallKeyA,
      jobId: "job-early-proof-1",
      evidence: "short-job-already-finished",
    };
    const proofRec1 = await engA.submit(hA, "cmd-proof-early-1", earlyProofCmd);
    expect(proofRec1.status).toBe("consumed");
    // Replaying same commandId stays idempotent (and mismatched payload rejects!).
    const proofRecReplay = await engA.submit(hA, "cmd-proof-early-1", earlyProofCmd);
    expect(proofRecReplay.status).toBe("consumed");
    await expect(
      engA.submit(hA, "cmd-proof-early-1", { ...earlyProofCmd, evidence: "mutated" }),
    ).rejects.toThrow(IdempotencyConflictError);

    // Now release delayed Accepted(jobId) -> A seals uncertain, lock MUST reconcile against early proof immediately!
    releaseAcceptedA();
    const termA = await hA.waitForTerminal();
    expect(termA.status).toBe("uncertain");

    // Same-key B MUST proceed immediately without requiring any second proof or new commandId!
    const hB = await engA.open("r4-1-early-B", { target: DEFAULT_TARGET, input: "run B", tools: [toolB] }, "in-eb");
    const termB = await hB.waitForTerminal();
    expect(termB.status).toBe("completed");
    expect(eventsA).toEqual(["A-started", "B-ran:early-key"]);

    // Part B: Timeout grace -> late Accepted(jobId) WITHOUT proof keeps same-key blocked while disjoint runs;
    // early jobId-only proof BEFORE late Accepted(jobId) reconciles on late binding!
    const locksB = new ResourceLockCoordinator();
    const eventsB: string[] = [];
    let releaseLateAcceptB!: () => void;
    const releaseLateAcceptBP = new Promise<void>((r) => {
      releaseLateAcceptB = r;
    });
    const timedOutJobTool: EngineToolSpec = {
      name: "timeout_then_accept",
      schema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
      effectClass: "stateful_local",
      conflictDomain: "fs",
      timeoutMs: 20,
      resolveResources: (args) => [`res:${String(args["key"])}`],
      async execute(_args, ctx) {
        eventsB.push("A2-started");
        await releaseLateAcceptBP;
        return {
          kind: "accepted",
          jobId: "job-late-bind-2",
          ownerEpoch: ctx.writerEpoch,
          targetResources: ["res:bind-key"],
          deadlineMs: Date.now() + 60_000,
        };
      },
    };
    const peerWriterB: EngineToolSpec = {
      name: "peer_writer",
      schema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
      effectClass: "stateful_local",
      conflictDomain: "fs",
      resolveResources: (args) => [`res:${String(args["key"])}`],
      async execute(args) {
        eventsB.push(`ran:${String(args["key"])}`);
        return "ok";
      },
    };
    const { port: portB } = makeScriptedModelPort([
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "tc_b1", name: "timeout_then_accept" };
        yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "tc_b1", argsFragment: '{"key":"bind-key"}' };
        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "tc_b1" };
        yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
      },
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, text: "A2-done" };
        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
      },
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "tc_b2", name: "peer_writer" };
        yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "tc_b2", argsFragment: '{"key":"bind-key"}' };
        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "tc_b2" };
        yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
      },
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "tc_b3", name: "peer_writer" };
        yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "tc_b3", argsFragment: '{"key":"other-key"}' };
        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "tc_b3" };
        yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
      },
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, text: "other-done" };
        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
      },
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, text: "same-done" };
        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
      },
    ]);
    const engB = createAgentEngine({ modelPort: portB, lockCoordinator: locksB });
    const hA2 = await engB.open("r4-1-bind-A", { target: DEFAULT_TARGET, input: "a2", tools: [timedOutJobTool] }, "in-a2");
    expect((await hA2.waitForTerminal()).status).toBe("uncertain");

    // Without proof: same-key waits while disjoint-key finishes!
    const hSame = await engB.open("r4-1-bind-B", { target: DEFAULT_TARGET, input: "b", tools: [peerWriterB] }, "in-b2");
    const hOther = await engB.open("r4-1-bind-C", { target: DEFAULT_TARGET, input: "c", tools: [peerWriterB] }, "in-c2");
    expect((await hOther.waitForTerminal()).status).toBe("completed");
    await new Promise((r) => setTimeout(r, 30));
    expect(eventsB).toEqual(["A2-started", "ran:other-key"]);

    // Submit early jobId-only proof BEFORE late Accepted(jobId) binds jobId, then release late Accepted!
    const lateBindProof = await engB.submit(hA2, "cmd-jobid-early", {
      type: "writer_termination_proof",
      callKey: "",
      jobId: "job-late-bind-2",
      evidence: "job-finished-before-accept-returned",
    });
    expect(lateBindProof.status).toBe("consumed");
    releaseLateAcceptB();
    expect((await hSame.waitForTerminal()).status).toBe("completed");
    expect(eventsB).toEqual(["A2-started", "ran:other-key", "ran:bind-key"]);
  });

  it("R4-#2: native steer returns acceptedSeq immediately, settles finished attempt usage BEFORE steerInFlight ack, and handles late true / false / cancel / always-missing boundedly", async () => {
    const makeUsage = (): NormalizedTokenUsage => ({
      totalInputTokens: 6,
      uncachedInputTokens: 6,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 4,
      authoritative: true,
    });

    // Branch 1: Check submit() receipt & settled budget BEFORE releasing remote steerInFlight -> then resolve TRUE!
    let stream1Started!: () => void;
    const stream1StartedP = new Promise<void>((r) => {
      stream1Started = r;
    });
    let releaseStream1!: () => void;
    const releaseStream1P = new Promise<void>((r) => {
      releaseStream1 = r;
    });
    let resolveSteer1!: (v: boolean) => void;
    const steer1AckP = new Promise<boolean>((r) => {
      resolveSteer1 = r;
    });

    const lease1 = new InMemoryBudgetLease({ maxTotalTokens: 10_000, hardBudget: true });
    const eng1 = createAgentEngine({
      modelPort: {
        canContinue: () => false,
        steerInFlight: () => steer1AckP,
        async *stream() {
          yield { type: "turn_start", frameSeq: 1 };
          stream1Started();
          await releaseStream1P;
          yield { type: "text_delta", frameSeq: 2, text: "done-1" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn", usage: makeUsage() };
        },
      },
    });
    const h1 = await eng1.open(
      "r4-2-true",
      {
        target: DEFAULT_TARGET,
        input: "start",
        maxOutputTokens: 100,
        limits: { steerHandoffGraceMs: 300 },
        governance: { budgetLease: lease1 },
      },
      "in-1",
    );
    await stream1StartedP;

    const tSub = performance.now();
    const rec1 = await eng1.submit(h1, "cmd-r4-steer-1", {
      type: "steer",
      parts: [{ type: "text", text: "STEER_BRANCH_TRUE" }],
    });
    expect(performance.now() - tSub).toBeLessThan(40);
    expect(rec1.status).toBe("accepted_in_run");
    expect(rec1.acceptedSeq).toBeGreaterThan(0);

    // Let model stream finish with authoritative 10 tokens while remote steerInFlight is STILL pending!
    releaseStream1();
    await new Promise((r) => setTimeout(r, 40));

    // BEFORE releasing remote steerInFlight: budget ledger MUST ALREADY be settled (10 consumed, 0 pending)!
    expect(lease1.snapshot().consumedTokens).toBe(10);
    expect(lease1.snapshot().reservedPendingTokens).toBe(0);
    const snapMid = await h1.getSnapshot();
    expect(snapMid?.facts.some((f) => f.type === "input_accepted" && f.commandId === "cmd-r4-steer-1")).toBe(true);
    expect(snapMid?.facts.some((f) => f.type === "budget_updated" && f.snapshot.consumedTokens === 10)).toBe(true);

    // Now deliver late TRUE -> absorbed cleanly as native_in_flight!
    resolveSteer1(true);
    const term1 = await h1.waitForTerminal();
    expect(term1.status).toBe("completed");
    expect(term1.unconsumedInputs).toEqual([]);
    const query1 = await eng1.submit(h1, "cmd-r4-steer-1", {
      type: "steer",
      parts: [{ type: "text", text: "STEER_BRANCH_TRUE" }],
    });
    expect(query1.status).toBe("consumed");
    expect(query1.deliveryMode).toBe("native_in_flight");
    expect(query1.seenAtStep).toBe(1);

    // Branch 2: Check budget settled BEFORE releasing -> then resolve FALSE -> fallback step_replay on step 2!
    let s2Start!: () => void;
    const s2StartP = new Promise<void>((r) => {
      s2Start = r;
    });
    let s2End!: () => void;
    const s2EndP = new Promise<void>((r) => {
      s2End = r;
    });
    let resolveSteer2!: (v: boolean) => void;
    const steer2AckP = new Promise<boolean>((r) => {
      resolveSteer2 = r;
    });
    const reqs2: ModelStreamRequest[] = [];
    const lease2 = new InMemoryBudgetLease({ maxTotalTokens: 10_000, hardBudget: true });
    const eng2 = createAgentEngine({
      modelPort: {
        canContinue: () => false,
        steerInFlight: () => steer2AckP,
        async *stream(req) {
          reqs2.push(req);
          yield { type: "turn_start", frameSeq: 1 };
          if (reqs2.length === 1) {
            s2Start();
            await s2EndP;
            yield { type: "text_delta", frameSeq: 2, text: "turn1" };
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn", usage: makeUsage() };
            return;
          }
          yield { type: "text_delta", frameSeq: 2, text: "turn2-replayed" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn", usage: makeUsage() };
        },
      },
    });
    const h2 = await eng2.open(
      "r4-2-false",
      { target: DEFAULT_TARGET, input: "start2", maxOutputTokens: 100, limits: { steerHandoffGraceMs: 300 }, governance: { budgetLease: lease2 } },
      "in-2",
    );
    await s2StartP;
    const rec2 = await eng2.submit(h2, "cmd-r4-steer-2", {
      type: "steer",
      parts: [{ type: "text", text: "STEER_FALLBACK_REPLAY" }],
    });
    expect(rec2.status).toBe("accepted_in_run");
    s2End();
    await new Promise((r) => setTimeout(r, 35));
    expect(lease2.snapshot().consumedTokens).toBe(10);
    expect(lease2.snapshot().reservedPendingTokens).toBe(0);

    resolveSteer2(false);
    const term2 = await h2.waitForTerminal();
    expect(term2.status).toBe("completed");
    expect(reqs2.length).toBe(2);
    expect(JSON.stringify(reqs2[1]?.messages)).toContain("STEER_FALLBACK_REPLAY");
    const query2 = await eng2.submit(h2, "cmd-r4-steer-2", {
      type: "steer",
      parts: [{ type: "text", text: "STEER_FALLBACK_REPLAY" }],
    });
    expect(query2.status).toBe("consumed");
    expect(query2.deliveryMode).toBe("step_replay");
    expect(query2.seenAtStep).toBe(2);

    // Branch 3: Cancel while steerInFlight is STILL pending -> immediate cancelled terminal + sealed_unconsumed!
    let s3Start!: () => void;
    const s3StartP = new Promise<void>((r) => {
      s3Start = r;
    });
    let s3End!: () => void;
    const s3EndP = new Promise<void>((r) => {
      s3End = r;
    });
    const lease3 = new InMemoryBudgetLease({ maxTotalTokens: 10_000, hardBudget: true });
    const eng3 = createAgentEngine({
      modelPort: {
        canContinue: () => false,
        steerInFlight: () => new Promise<boolean>(() => {}),
        async *stream() {
          yield { type: "turn_start", frameSeq: 1 };
          s3Start();
          await s3EndP;
          yield { type: "text_delta", frameSeq: 2, text: "turn3" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn", usage: makeUsage() };
        },
      },
    });
    const h3 = await eng3.open(
      "r4-2-cancel",
      { target: DEFAULT_TARGET, input: "start3", maxOutputTokens: 100, limits: { steerHandoffGraceMs: 500 }, governance: { budgetLease: lease3 } },
      "in-3",
    );
    await s3StartP;
    const rec3 = await eng3.submit(h3, "cmd-r4-steer-3", {
      type: "steer",
      parts: [{ type: "text", text: "STEER_CANCELLED" }],
    });
    expect(rec3.status).toBe("accepted_in_run");
    s3End();
    await new Promise((r) => setTimeout(r, 30));
    expect(lease3.snapshot().consumedTokens).toBe(10);
    expect(lease3.snapshot().reservedPendingTokens).toBe(0);

    const tCancel0 = performance.now();
    await eng3.submit(h3, "cmd-r4-cancel-3", { type: "cancel", reason: "user_stop" });
    const term3 = await h3.waitForTerminal();
    expect(performance.now() - tCancel0).toBeLessThan(80);
    expect(term3.status).toBe("cancelled");
    expect(term3.unconsumedInputs.map((u) => u.commandId)).toEqual(["cmd-r4-steer-3"]);
    const query3 = await eng3.submit(h3, "cmd-r4-steer-3", {
      type: "steer",
      parts: [{ type: "text", text: "STEER_CANCELLED" }],
    });
    expect(query3.status).toBe("sealed_unconsumed");
    expect(query3.terminalSeq).toBe(term3.terminalSeq);

    // Branch 4: Always-missing steerInFlight -> bounded convergence via steerHandoffGraceMs + late true ignored!
    let s4Start!: () => void;
    const s4StartP = new Promise<void>((r) => {
      s4Start = r;
    });
    let resolveLate4!: (v: boolean) => void;
    const reqs4: ModelStreamRequest[] = [];
    const eng4 = createAgentEngine({
      modelPort: {
        canContinue: () => false,
        steerInFlight: () =>
          new Promise<boolean>((r) => {
            resolveLate4 = r;
          }),
        async *stream(req) {
          reqs4.push(req);
          yield { type: "turn_start", frameSeq: 1 };
          if (reqs4.length === 1) {
            s4Start();
            await new Promise((r) => setTimeout(r, 15));
            yield { type: "text_delta", frameSeq: 2, text: "t4-1" };
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn", usage: makeUsage() };
            return;
          }
          yield { type: "text_delta", frameSeq: 2, text: "t4-2" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn", usage: makeUsage() };
        },
      },
    });
    const h4 = await eng4.open(
      "r4-2-bounded",
      { target: DEFAULT_TARGET, input: "start4", limits: { steerHandoffGraceMs: 40 } },
      "in-4",
    );
    await s4StartP;
    await eng4.submit(h4, "cmd-r4-steer-4", {
      type: "steer",
      parts: [{ type: "text", text: "STEER_BOUNDED_FALLBACK" }],
    });
    const tBound0 = performance.now();
    const term4 = await h4.waitForTerminal();
    expect(performance.now() - tBound0).toBeLessThan(250);
    expect(term4.status).toBe("completed");
    expect(reqs4.length).toBe(2);
    expect(JSON.stringify(reqs4[1]?.messages)).toContain("STEER_BOUNDED_FALLBACK");
    // Late true after window close MUST NOT duplicate canonical user_input!
    resolveLate4(true);
    await new Promise((r) => setTimeout(r, 20));
    const snap4 = await h4.getSnapshot();
    expect(snap4?.items.filter((i) => i.kind === "user_input" && i.commandId === "cmd-r4-steer-4").length).toBe(1);
  });

  it("R4-#3: rejects non-revocable hard-budget lease pre-reserve, revokes late post-deadline async grants to 0 pending, and records revocation failures explicitly", async () => {
    // Part A: Untyped JS BudgetLease omitting releaseUndelivered under hardBudget -> refused BEFORE calling reserve()!
    let nonRevReserveCalls = 0;
    let nonRevStreamCalls = 0;
    let nonRevPending = 0;
    const nonRevocableLease = {
      async reserve() {
        nonRevReserveCalls += 1;
        nonRevPending += 181;
        return { granted: true, reservedTokens: 181 };
      },
      settle() {},
      snapshot: () => ({
        maxTotalTokens: 10_000,
        hardBudget: true,
        consumedTokens: 0,
        reservedPendingTokens: nonRevPending,
        consumedCostMicros: 0,
        reservedPendingCostMicros: 0,
      }),
    } as unknown as BudgetLease;

    const termNonRev = await runAgent(
      {
        canContinue: () => false,
        async *stream() {
          nonRevStreamCalls += 1;
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "turn_end", frameSeq: 2, stopReason: "end_turn" };
        },
      },
      {
        target: DEFAULT_TARGET,
        input: "irrevocable",
        governance: { budgetLease: nonRevocableLease },
      },
    );
    expect(termNonRev.status).toBe("failed");
    expect(termNonRev.error?.code).toBe("budget_lease_non_revocable");
    expect(nonRevReserveCalls).toBe(0);
    expect(nonRevStreamCalls).toBe(0);
    expect(nonRevPending).toBe(0);

    // Part B: Exact sequence: async reserve() called -> deadline expires -> late reserve() grants 181 -> revoked to 0 pending & 0 model calls!
    let reserveStarted!: () => void;
    const reserveStartedP = new Promise<void>((r) => {
      reserveStarted = r;
    });
    let grantLateReserve!: () => void;
    const grantLateReserveP = new Promise<void>((r) => {
      grantLateReserve = r;
    });
    const pendingByAttempt = new Map<string, number>();
    let lateStreamCalls = 0;
    const controllableLease: BudgetLease = {
      async reserve(req) {
        reserveStarted();
        await grantLateReserveP;
        pendingByAttempt.set(req.attemptId, 181);
        return { granted: true, reservedTokens: 181 };
      },
      settle() {},
      releaseUndelivered(attemptId) {
        pendingByAttempt.delete(attemptId);
      },
      snapshot: () => ({
        maxTotalTokens: 10_000,
        hardBudget: true,
        consumedTokens: 0,
        reservedPendingTokens: [...pendingByAttempt.values()].reduce((a, b) => a + b, 0),
        consumedCostMicros: 0,
        reservedPendingCostMicros: 0,
      }),
    };

    const runP = runAgent(
      {
        canContinue: () => false,
        async *stream() {
          lateStreamCalls += 1;
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "turn_end", frameSeq: 2, stopReason: "end_turn" };
        },
      },
      {
        target: DEFAULT_TARGET,
        input: "late grant",
        limits: { deadlineMs: 15 },
        governance: { budgetLease: controllableLease },
      },
    );
    await reserveStartedP;
    const termLate = await runP;
    expect(termLate.status).toBe("limit_exceeded");
    expect(termLate.error?.code).toBe("deadline_exceeded");
    expect(lateStreamCalls).toBe(0);

    // Now late grant arrives AFTER deadline expired -> MUST be revoked immediately to 0 pending!
    grantLateReserve();
    await new Promise((r) => setTimeout(r, 20));
    expect(controllableLease.snapshot().reservedPendingTokens).toBe(0);
    expect(lateStreamCalls).toBe(0);

    // Part C: Late revocation failure is NEVER silently swallowed -> recorded as explicit budget_revocation_failed fact!
    let releaseFailingReserve!: () => void;
    let revokeAttempts = 0;
    const failingRevokeLease: BudgetLease = {
      async reserve() {
        await new Promise<void>((r) => {
          releaseFailingReserve = r;
        });
        return { granted: true, reservedTokens: 181 };
      },
      settle() {},
      releaseUndelivered() {
        revokeAttempts += 1;
        throw new Error("ledger_unreachable");
      },
      snapshot: () => ({
        maxTotalTokens: 10_000,
        hardBudget: true,
        consumedTokens: 0,
        reservedPendingTokens: 181,
        consumedCostMicros: 0,
        reservedPendingCostMicros: 0,
      }),
    };
    const engFail = createAgentEngine({
      modelPort: {
        canContinue: () => false,
        async *stream() {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "turn_end", frameSeq: 2, stopReason: "end_turn" };
        },
      },
    });
    const hFail = await engFail.open(
      "r4-3-revoke-fail",
      { target: DEFAULT_TARGET, input: "revoke fail", limits: { deadlineMs: 15 }, governance: { budgetLease: failingRevokeLease } },
      "in-rf",
    );
    expect((await hFail.waitForTerminal()).status).toBe("limit_exceeded");
    releaseFailingReserve();
    await new Promise((r) => setTimeout(r, 25));
    expect(revokeAttempts).toBeGreaterThanOrEqual(2);
    const snapFail = await hFail.getSnapshot();
    expect(
      snapFail?.facts.some(
        (f) => f.type === "budget_revocation_failed" && f.error.includes("ledger_unreachable"),
      ),
    ).toBe(true);
  });

  it("R6-#1: writer termination proof is scoped strictly to (runId, callKey), resists colliding/reused jobIds and in-flight unbound races, and rejects conflicting (callKey, jobId)", async () => {
    // Part A: Two concurrent Accepted(jobId: "1") calls from distinct executors on res:A and res:B!
    const locksA = new ResourceLockCoordinator();
    const eventsA: string[] = [];
    let settleExecA!: () => void;
    const execASettledP = new Promise<void>((r) => {
      settleExecA = r;
    });
    let settleExecB!: () => void;
    const execBSettledP = new Promise<void>((r) => {
      settleExecB = r;
    });

    let dualEnteredCount = 0;
    let releaseDualBarrier!: () => void;
    const dualBarrierP = new Promise<void>((r) => {
      releaseDualBarrier = r;
    });
    const dualAcceptedTool: EngineToolSpec = {
      name: "dual_bg",
      schema: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
      effectClass: "stateful_local",
      conflictDomain: "fs",
      resolveResources: (a) => [`res:${String(a["target"])}`],
      execute: async (a) => {
        const tgt = String(a["target"]);
        dualEnteredCount += 1;
        if (dualEnteredCount >= 2) releaseDualBarrier();
        await dualBarrierP;
        eventsA.push(`accept:${tgt}`);
        return {
          kind: "accepted",
          jobId: "1", // Same per-executor numeric jobId "1" on BOTH executors!
          ownerEpoch: 1,
          targetResources: [`res:${tgt}`],
          deadlineMs: Date.now() + 60_000,
          controlHandle: {
            onSettled: tgt === "A" ? execASettledP : execBSettledP,
          },
        };
      },
    };
    const probeWriter: EngineToolSpec = {
      name: "probe_w",
      schema: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
      effectClass: "stateful_local",
      conflictDomain: "fs",
      resolveResources: (a) => [`res:${String(a["target"])}`],
      execute: async (a) => {
        eventsA.push(`probe:${String(a["target"])}`);
        return "ok";
      },
    };

    const { port: portA } = makeScriptedModelPort([
      // Run 1: dispatches BOTH dual_bg(A) and dual_bg(B) concurrently in one step!
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "da", name: "dual_bg" };
        yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "da", argsFragment: '{"target":"A"}' };
        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "da" };
        yield { type: "tool_call_start", frameSeq: 5, sourceIndex: 1, providerCallId: "db", name: "dual_bg" };
        yield { type: "tool_call_delta", frameSeq: 6, sourceIndex: 1, providerCallId: "db", argsFragment: '{"target":"B"}' };
        yield { type: "tool_call_end", frameSeq: 7, sourceIndex: 1, providerCallId: "db" };
        yield { type: "turn_end", frameSeq: 8, stopReason: "tool_use" };
      },
      // Probe A step 1 (opened first)
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "pa", name: "probe_w" };
        yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "pa", argsFragment: '{"target":"A"}' };
        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "pa" };
        yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
      },
      // Probe B step 1 (opened concurrently before A finishes!)
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "pb", name: "probe_w" };
        yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "pb", argsFragment: '{"target":"B"}' };
        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "pb" };
        yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
      },
      // Probe A step 2 (after res:A unlocks)
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, text: "pa-done" };
        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
      },
      // Probe B step 2 (after res:B unlocks)
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, text: "pb-done" };
        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
      },
    ]);
    const engA = createAgentEngine({ modelPort: portA, lockCoordinator: locksA });
    const hDual = await engA.open(
      "r6-1-dual",
      { target: DEFAULT_TARGET, input: "dual", tools: [dualAcceptedTool] },
      "in-d1",
    );
    const termDual = await hDual.waitForTerminal();
    expect(termDual.status).toBe("uncertain");
    expect(termDual.unconfirmedEffects.length).toBe(2);
    const ckA = termDual.unconfirmedEffects.find((u) => u.targetResources.includes("res:A"))!.callKey;
    const ckB = termDual.unconfirmedEffects.find((u) => u.targetResources.includes("res:B"))!.callKey;

    const hProbeA = await engA.open("r6-1-probe-a", { target: DEFAULT_TARGET, input: "pa", tools: [probeWriter] }, "in-pa");
    const hProbeB = await engA.open("r6-1-probe-b", { target: DEFAULT_TARGET, input: "pb", tools: [probeWriter] }, "in-pb");
    await new Promise((r) => setTimeout(r, 25));

    // Bare jobId "1" is AMBIGUOUS across ckA and ckB -> MUST unlock NEITHER!
    await engA.submit(hDual, "cmd-bare-ambig", {
      type: "writer_termination_proof",
      callKey: "",
      jobId: "1",
      evidence: "ambiguous-bare-job-1",
    });
    // Conflicting (ckA, wrong-job-id) -> MUST NOT unlock res:A!
    await engA.submit(hDual, "cmd-wrong-job", {
      type: "writer_termination_proof",
      callKey: ckA,
      jobId: "wrong-id",
      evidence: "wrong-job-id",
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(eventsA.filter((e) => e.startsWith("probe:"))).toEqual([]);

    // Now exec A settles onSettled (with ckA, jobId "1") -> MUST unlock ONLY res:A; res:B MUST stay locked!
    settleExecA();
    expect((await hProbeA.waitForTerminal()).status).toBe("completed");
    await new Promise((r) => setTimeout(r, 30));
    expect(eventsA).toContain("probe:A");
    expect(eventsA).not.toContain("probe:B");

    // Now explicit (ckB, jobId "1") unlocks res:B!
    await engA.submit(hDual, "cmd-ckb-proof", {
      type: "writer_termination_proof",
      callKey: ckB,
      jobId: "1",
      evidence: "explicit-ckB-stopped",
    });
    settleExecB();
    expect((await hProbeB.waitForTerminal()).status).toBe("completed");
    expect(eventsA).toContain("probe:B");

    // Part B: Dispatched-unbound race! Call A bound jobId "1" on res:A, while Call B on res:B has dispatched
    // (in-flight) and NOT yet returned Accepted(jobId: "1"). Early bare jobId "1" MUST NOT unlock res:A!
    const locksB = new ResourceLockCoordinator();
    const eventsB: string[] = [];
    let releaseCallB!: () => void;
    const callBGate = new Promise<void>((r) => {
      releaseCallB = r;
    });
    let callBStarted!: () => void;
    const callBStartedP = new Promise<void>((r) => {
      callBStarted = r;
    });
    let callAAccepted!: () => void;
    const callAAcceptedP = new Promise<void>((r) => {
      callAAccepted = r;
    });

    const raceTool: EngineToolSpec = {
      name: "race_bg",
      schema: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
      effectClass: "stateful_local",
      conflictDomain: "fs",
      resolveResources: (a) => [`res:${String(a["target"])}`],
      execute: async (a) => {
        const tgt = String(a["target"]);
        if (tgt === "A") {
          await callBStartedP;
          eventsB.push("A-accept");
          callAAccepted();
          return {
            kind: "accepted",
            jobId: "1",
            ownerEpoch: 1,
            targetResources: ["res:A"],
            deadlineMs: Date.now() + 60_000,
          };
        }
        eventsB.push("B-dispatched");
        callBStarted();
        await callBGate;
        eventsB.push("B-accept");
        return {
          kind: "accepted",
          jobId: "1",
          ownerEpoch: 1,
          targetResources: ["res:B"],
          deadlineMs: Date.now() + 60_000,
        };
      },
    };
    const probeB: EngineToolSpec = {
      name: "probe_b",
      schema: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
      effectClass: "stateful_local",
      conflictDomain: "fs",
      resolveResources: (a) => [`res:${String(a["target"])}`],
      execute: async (a) => {
        eventsB.push(`probe:${String(a["target"])}`);
        return "ok";
      },
    };

    const { port: portB } = makeScriptedModelPort([
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "ra", name: "race_bg" };
        yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "ra", argsFragment: '{"target":"A"}' };
        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "ra" };
        yield { type: "tool_call_start", frameSeq: 5, sourceIndex: 1, providerCallId: "rb", name: "race_bg" };
        yield { type: "tool_call_delta", frameSeq: 6, sourceIndex: 1, providerCallId: "rb", argsFragment: '{"target":"B"}' };
        yield { type: "tool_call_end", frameSeq: 7, sourceIndex: 1, providerCallId: "rb" };
        yield { type: "turn_end", frameSeq: 8, stopReason: "tool_use" };
      },
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "pba", name: "probe_b" };
        yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "pba", argsFragment: '{"target":"A"}' };
        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "pba" };
        yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
      },
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, text: "done" };
        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
      },
    ]);
    const engB = createAgentEngine({ modelPort: portB, lockCoordinator: locksB });
    const hRace = await engB.open(
      "r6-1-race",
      { target: DEFAULT_TARGET, input: "race", tools: [raceTool] },
      "in-r1",
    );
    await Promise.all([callAAcceptedP, callBStartedP]);
    await new Promise((r) => setTimeout(r, 15));

    // Launch probe on res:A and inject bare jobId "1" WHILE B is still in-flight unbound!
    const hProbeRaceA = await engB.open("r6-1-race-pa", { target: DEFAULT_TARGET, input: "pa", tools: [probeB] }, "in-rpa");
    await engB.submit(hRace, "cmd-early-bare-1", {
      type: "writer_termination_proof",
      callKey: "",
      jobId: "1",
      evidence: "early-bare-from-exec-B",
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(eventsB).not.toContain("probe:A"); // MUST NOT unlock A while B is in-flight unbound!

    // Now B binds jobId "1" -> bare "1" stays ambiguous (2 owners), so A STILL stays locked!
    releaseCallB();
    const termRace = await hRace.waitForTerminal();
    await new Promise((r) => setTimeout(r, 30));
    expect(eventsB).not.toContain("probe:A");

    // Disambiguate explicitly by A's callKey -> now res:A unlocks!
    const raceCkA = termRace.unconfirmedEffects.find((u) => u.targetResources.includes("res:A"))!.callKey;
    await engB.submit(hRace, "cmd-race-cka", {
      type: "writer_termination_proof",
      callKey: raceCkA,
      jobId: "1",
      evidence: "explicit-A",
    });
    expect((await hProbeRaceA.waitForTerminal()).status).toBe("completed");
    expect(eventsB).toContain("probe:A");
  });

  it("R6-#2: queued steer/append_input remain sealed_unconsumed on pre-dispatch reject, pre-first-frame abort, or undelivered stream_error, and unconfirmed steerInFlight forces full-replay continuation invalidation", async () => {
    // Part A: append_input and steer queued for step 2, but step 2 fails pre-dispatch (CapabilityMismatchError on image steer)
    // -> MUST stay sealed_unconsumed in RunTerminal.unconsumedInputs[] with ZERO CanonicalItem(user_input) / steer_absorbed!
    const textOnlyTarget: ModelTargetDescriptor = {
      ...DEFAULT_TARGET,
      model: "text-only-r6",
      supportedModalities: [],
    };
    let s1Start!: () => void;
    const s1StartP = new Promise<void>((r) => {
      s1Start = r;
    });
    let s1Release!: () => void;
    const s1ReleaseP = new Promise<void>((r) => {
      s1Release = r;
    });
    let streamCallsA = 0;
    const engPreReject = createAgentEngine({
      modelPort: {
        canContinue: () => false,
        async *stream() {
          streamCallsA += 1;
          yield { type: "turn_start", frameSeq: 1 };
          s1Start();
          await s1ReleaseP;
          yield { type: "text_delta", frameSeq: 2, text: "turn-1-ok" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
        },
      },
    });
    const hPre = await engPreReject.open(
      "r6-2-pre-reject",
      { target: textOnlyTarget, input: "hello" },
      "in-pre",
    );
    await s1StartP;
    await engPreReject.submit(hPre, "cmd-append-img", {
      type: "append_input",
      parts: [
        { type: "text", text: "see image" },
        {
          type: "media",
          modality: "image",
          media: { mediaId: "m-r6", sha256: "abc", mediaType: "image/png", byteLength: 8, inlineDataBase64: "AAAA" },
        },
      ],
    });
    s1Release();
    const termPre = await hPre.waitForTerminal();
    expect(termPre.status).toBe("failed");
    expect(termPre.error?.code).toBe("capability_mismatch");
    expect(streamCallsA).toBe(1);
    expect(termPre.unconsumedInputs.map((u) => u.commandId)).toEqual(["cmd-append-img"]);
    const recPre = await engPreReject.submit(hPre, "cmd-append-img", {
      type: "append_input",
      parts: [
        { type: "text", text: "see image" },
        {
          type: "media",
          modality: "image",
          media: { mediaId: "m-r6", sha256: "abc", mediaType: "image/png", byteLength: 8, inlineDataBase64: "AAAA" },
        },
      ],
    });
    expect(recPre.status).toBe("sealed_unconsumed");
    const snapPre = await hPre.getSnapshot();
    expect(snapPre?.items.some((i) => i.kind === "user_input" && i.commandId === "cmd-append-img")).toBe(false);

    // Part B: queued steer where step 2 yields stream_error { undelivered: true } (no retry) -> MUST remain sealed_unconsumed!
    let s2Turn1Start!: () => void;
    const s2Turn1StartP = new Promise<void>((r) => {
      s2Turn1Start = r;
    });
    let s2Turn1End!: () => void;
    const s2Turn1EndP = new Promise<void>((r) => {
      s2Turn1End = r;
    });
    let undelivCalls = 0;
    const engUndeliv = createAgentEngine({
      modelPort: {
        canContinue: () => false,
        steerInFlight: async () => false,
        async *stream() {
          undelivCalls += 1;
          if (undelivCalls === 1) {
            yield { type: "turn_start", frameSeq: 1 };
            s2Turn1Start();
            await s2Turn1EndP;
            yield { type: "text_delta", frameSeq: 2, text: "t1" };
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
            return;
          }
          yield {
            type: "stream_error",
            frameSeq: 1,
            error: new Error("connection_refused_before_send"),
            retryable: false,
            undelivered: true,
          };
        },
      },
    });
    const hUndeliv = await engUndeliv.open(
      "r6-2-undelivered",
      { target: DEFAULT_TARGET, input: "go", limits: { maxModelRetriesPerStep: 0 } },
      "in-u",
    );
    await s2Turn1StartP;
    await engUndeliv.submit(hUndeliv, "cmd-steer-undeliv", {
      type: "steer",
      parts: [{ type: "text", text: "UNSEEN_STEER" }],
    });
    s2Turn1End();
    const termUndeliv = await hUndeliv.waitForTerminal();
    expect(termUndeliv.status).toBe("failed");
    expect(termUndeliv.unconsumedInputs.map((u) => u.commandId)).toEqual(["cmd-steer-undeliv"]);
    const snapUndeliv = await hUndeliv.getSnapshot();
    expect(snapUndeliv?.items.some((i) => i.kind === "user_input" && i.commandId === "cmd-steer-undeliv")).toBe(false);
    expect(snapUndeliv?.facts.some((f) => f.type === "steer_absorbed" && f.commandId === "cmd-steer-undeliv")).toBe(false);

    // Part C: Unconfirmed steerInFlight (resolves true AFTER window closes) on a stateful continuation port:
    // Step 2 MUST NOT use resp_1 (or any ancestor resp_0) — must force full replay (continuationToken === undefined)
    // across retries until a full-replay attempt succeeds, then Step 3 may resume from Step 2's fresh resp_2!
    let turn2Started!: () => void;
    const turn2StartedP = new Promise<void>((r) => {
      turn2Started = r;
    });
    let resolveLateSteerC!: (v: boolean) => void;
    const contReqsC: ModelStreamRequest[] = [];
    const readToolC: EngineToolSpec = {
      name: "rd_c",
      schema: { type: "object", properties: {} },
      effectClass: "pure_read",
      execute: async () => "rd-val",
    };
    const engCont = createAgentEngine({
      modelPort: {
        canContinue: () => true,
        steerInFlight: () =>
          new Promise<boolean>((r) => {
            resolveLateSteerC = r;
          }),
        async *stream(req) {
          contReqsC.push(req);
          const idx = contReqsC.length;
          if (idx === 1) {
            // Step 1: clean turn with resp_0 and a tool call
            yield { type: "turn_start", frameSeq: 1, responseId: "resp_0" };
            yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "rc1", name: "rd_c" };
            yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "rc1", argsFragment: "{}" };
            yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "rc1" };
            yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use", responseId: "resp_0" };
            return;
          }
          if (idx === 2) {
            // Step 2: uses resp_0, receives unconfirmed steerInFlight, emits resp_1!
            yield { type: "turn_start", frameSeq: 1, responseId: "resp_1" };
            turn2Started();
            await new Promise((r) => setTimeout(r, 15));
            yield { type: "text_delta", frameSeq: 2, text: "step2-text" };
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn", responseId: "resp_1" };
            return;
          }
          if (idx === 3) {
            // Step 3 try 0: transient undelivered 429 retry -> retry MUST STILL stay full replay (no resp_0/resp_1)!
            yield {
              type: "stream_error",
              frameSeq: 1,
              error: new Error("429"),
              retryable: true,
              retryAfterMs: 1,
              undelivered: true,
            };
            return;
          }
          if (idx === 4) {
            // Step 3 try 1: succeeds with full replay and emits resp_2 + tool call!
            yield { type: "turn_start", frameSeq: 1, responseId: "resp_2" };
            yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "rc2", name: "rd_c" };
            yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "rc2", argsFragment: "{}" };
            yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "rc2" };
            yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use", responseId: "resp_2" };
            return;
          }
          // Step 4: resumes clean continuation from resp_2!
          yield { type: "turn_start", frameSeq: 1, responseId: "resp_3" };
          yield { type: "text_delta", frameSeq: 2, text: "final-ok" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn", responseId: "resp_3" };
        },
      },
    });
    const hCont = await engCont.open(
      "r6-2-cont-invalidate",
      {
        target: DEFAULT_TARGET,
        input: "start-c",
        tools: [readToolC],
        limits: { steerHandoffGraceMs: 25, retryBaseDelayMs: 1, retryMaxDelayMs: 5 },
      },
      "in-c",
    );
    await turn2StartedP;
    await engCont.submit(hCont, "cmd-unconf-steer", {
      type: "steer",
      parts: [{ type: "text", text: "FORCE_FULL_REPLAY_STEER" }],
    });
    const termCont = await hCont.waitForTerminal();
    resolveLateSteerC(true);
    expect(termCont.status).toBe("completed");
    expect(contReqsC.length).toBe(5);
    expect(contReqsC[1]!.continuationToken?.responseId).toBe("resp_0");
    // BOTH try-0 (undelivered) and try-1 of Step 3 MUST force full replay (NO resp_1 and NO ancestor resp_0)!
    expect(contReqsC[2]!.continuationToken).toBeUndefined();
    expect(contReqsC[3]!.continuationToken).toBeUndefined();
    expect(JSON.stringify(contReqsC[3]!.messages)).toContain("FORCE_FULL_REPLAY_STEER");
    // After Step 3 delivers cleanly with full replay, Step 4 resumes from resp_2!
    expect(contReqsC[4]!.continuationToken?.responseId).toBe("resp_2");
  });

  it("R6-#3: non-cooperative hung releaseUndelivered bounds foreground terminal (0ms clamp on expired deadline), emits budget_revocation_pending, and NEVER blocks independent late res.revoke()", async () => {
    // Part A: Already-expired deadline + hung pre-grant releaseUndelivered + late reserve() granting with independent res.revoke()!
    let reserveCalled!: () => void;
    const reserveCalledP = new Promise<void>((r) => {
      reserveCalled = r;
    });
    let grantLate!: () => void;
    const grantLateP = new Promise<void>((r) => {
      grantLate = r;
    });
    let pendingTokens = 0;
    let resRevokeCalled = 0;

    const hungEarlyLease: BudgetLease = {
      async reserve() {
        reserveCalled();
        await grantLateP;
        pendingTokens = 250;
        return {
          granted: true,
          reservedTokens: 250,
          revoke: async () => {
            resRevokeCalled += 1;
            pendingTokens = 0;
          },
        };
      },
      settle() {},
      // Hung pre-grant releaseUndelivered (never resolves!) MUST NOT hang waitForTerminal AND MUST NOT block res.revoke()!
      releaseUndelivered: () => new Promise<void>(() => {}),
      snapshot: () => ({
        maxTotalTokens: 10_000,
        hardBudget: true,
        consumedTokens: 0,
        reservedPendingTokens: pendingTokens,
        consumedCostMicros: 0,
        reservedPendingCostMicros: 0,
      }),
    };

    const engHung = createAgentEngine({
      modelPort: {
        canContinue: () => false,
        async *stream() {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "turn_end", frameSeq: 2, stopReason: "end_turn" };
        },
      },
    });
    const t0 = performance.now();
    const hHung = await engHung.open(
      "r6-3-hung-early",
      {
        target: DEFAULT_TARGET,
        input: "hung-revoke",
        limits: {
          deadlineMs: 20,
          budgetRevocationGraceMs: 200,
        },
        governance: { budgetLease: hungEarlyLease },
      },
      "in-h3",
    );
    await reserveCalledP;
    const termHung = await hHung.waitForTerminal();
    // Deadline was 20ms, budgetRevocationGraceMs was 200ms -> expired deadline clamps revocation wait to 0ms!
    expect(performance.now() - t0).toBeLessThan(120);
    expect(termHung.status).toBe("limit_exceeded");
    expect(termHung.error?.code).toBe("deadline_exceeded");

    const snapBeforeGrant = await hHung.getSnapshot();
    expect(snapBeforeGrant?.facts.some((f) => f.type === "budget_revocation_pending")).toBe(true);

    // Now late reserve() grants -> independent res.revoke() runs IMMEDIATELY despite hung early releaseUndelivered!
    grantLate();
    await new Promise((r) => setTimeout(r, 25));
    expect(resRevokeCalled).toBe(1);
    expect(hungEarlyLease.snapshot().reservedPendingTokens).toBe(0);
    const snapAfterRevoke = await hHung.getSnapshot();
    expect(
      snapAfterRevoke?.facts.some(
        (f) => f.type === "budget_updated" && f.snapshot.reservedPendingTokens === 0,
      ),
    ).toBe(true);

    // Part B: Fast early releaseUndelivered returning void while reserve() is STILL pending MUST STILL emit budget_revocation_pending
    // (NOT falsely assume already verified before grant settles!).
    let reserve2Called!: () => void;
    const reserve2CalledP = new Promise<void>((r) => {
      reserve2Called = r;
    });
    let grantLate2!: () => void;
    const grantLate2P = new Promise<void>((r) => {
      grantLate2 = r;
    });
    let pending2 = 0;
    const fastVoidLease: BudgetLease = {
      async reserve() {
        reserve2Called();
        await grantLate2P;
        pending2 = 300;
        return {
          granted: true,
          reservedTokens: 300,
          revoke: async () => {
            pending2 = 0;
          },
        };
      },
      settle() {},
      releaseUndelivered() {
        // Returns void immediately without tombstoning an in-flight reserve()!
      },
      snapshot: () => ({
        maxTotalTokens: 10_000,
        hardBudget: true,
        consumedTokens: 0,
        reservedPendingTokens: pending2,
        consumedCostMicros: 0,
        reservedPendingCostMicros: 0,
      }),
    };
    const engFastVoid = createAgentEngine({
      modelPort: {
        canContinue: () => false,
        async *stream() {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "turn_end", frameSeq: 2, stopReason: "end_turn" };
        },
      },
    });
    const hFastVoid = await engFastVoid.open(
      "r6-3-fast-void",
      {
        target: DEFAULT_TARGET,
        input: "fast-void",
        limits: { budgetRevocationGraceMs: 15 },
        governance: { budgetLease: fastVoidLease },
      },
      "in-fv",
    );
    await reserve2CalledP;
    await engFastVoid.submit(hFastVoid, "cmd-cancel-fv", { type: "cancel", reason: "stop" });
    const termFV = await hFastVoid.waitForTerminal();
    expect(termFV.status).toBe("cancelled");
    const snapFVBefore = await hFastVoid.getSnapshot();
    expect(snapFVBefore?.facts.some((f) => f.type === "budget_revocation_pending")).toBe(true);
    grantLate2();
    await new Promise((r) => setTimeout(r, 25));
    expect(fastVoidLease.snapshot().reservedPendingTokens).toBe(0);
  });

  it("R7-#1: external callKey-only proof unlocks own holder without clearing unbound_may_accept, while local non-accepted completion safely enables sole-owner bare jobId promotion", async () => {
    // Permutation 1: ckA bound jobId:"1" on res:A, ckB in-flight unbound on res:B ->
    //   external { callKey: ckB } (no jobId) unlocks ckB ONLY without clearing unbound_may_accept ->
    //   bare { jobId: "1" } MUST NOT unlock res:A -> ckB late-returns Accepted("1") -> res:A STILL locked ->
    //   explicit { callKey: ckA, jobId: "1" } unlocks res:A!
    const locks1 = new ResourceLockCoordinator();
    const events1: string[] = [];
    let ckB1 = "";
    let callA1Accepted!: () => void;
    const callA1AcceptedP = new Promise<void>((r) => {
      callA1Accepted = r;
    });
    let callB1Started!: () => void;
    const callB1StartedP = new Promise<void>((r) => {
      callB1Started = r;
    });
    let releaseB1!: () => void;
    const releaseB1P = new Promise<void>((r) => {
      releaseB1 = r;
    });

    const raceTool1: EngineToolSpec = {
      name: "r7_bg",
      schema: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
      effectClass: "stateful_local",
      conflictDomain: "fs",
      timeoutMs: 25,
      resolveResources: (a) => [`res:${String(a["target"])}`],
      execute: async (a, ctx) => {
        const tgt = String(a["target"]);
        if (tgt === "A") {
          await callB1StartedP;
          callA1Accepted();
          return {
            kind: "accepted",
            jobId: "1",
            ownerEpoch: ctx.writerEpoch,
            targetResources: ["res:A"],
            deadlineMs: Date.now() + 60_000,
          };
        }
        ckB1 = ctx.callKey;
        callB1Started();
        await releaseB1P;
        return {
          kind: "accepted",
          jobId: "1",
          ownerEpoch: ctx.writerEpoch,
          targetResources: ["res:B"],
          deadlineMs: Date.now() + 60_000,
        };
      },
    };
    const probeTool1: EngineToolSpec = {
      name: "r7_probe",
      schema: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
      effectClass: "stateful_local",
      conflictDomain: "fs",
      resolveResources: (a) => [`res:${String(a["target"])}`],
      execute: async (a) => {
        events1.push(`probe:${String(a["target"])}`);
        return "ok";
      },
    };
    const stepByRun1 = new Map<string, number>();
    const port1: ModelPort = {
      canContinue: () => false,
      async *stream(req) {
        const s = (stepByRun1.get(req.runId) ?? 0) + 1;
        stepByRun1.set(req.runId, s);
        if (req.runId === "r7-1-main" && s === 1) {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "m_a", name: "r7_bg" };
          yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "m_a", argsFragment: '{"target":"A"}' };
          yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "m_a" };
          yield { type: "tool_call_start", frameSeq: 5, sourceIndex: 1, providerCallId: "m_b", name: "r7_bg" };
          yield { type: "tool_call_delta", frameSeq: 6, sourceIndex: 1, providerCallId: "m_b", argsFragment: '{"target":"B"}' };
          yield { type: "tool_call_end", frameSeq: 7, sourceIndex: 1, providerCallId: "m_b" };
          yield { type: "turn_end", frameSeq: 8, stopReason: "tool_use" };
          return;
        }
        if (req.runId === "r7-1-probe-a" && s === 1) {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "p_a", name: "r7_probe" };
          yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "p_a", argsFragment: '{"target":"A"}' };
          yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "p_a" };
          yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
          return;
        }
        if (req.runId === "r7-1-probe-b" && s === 1) {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "p_b", name: "r7_probe" };
          yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "p_b", argsFragment: '{"target":"B"}' };
          yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "p_b" };
          yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
          return;
        }
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, text: "done" };
        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
      },
    };
    const eng1 = createAgentEngine({ modelPort: port1, lockCoordinator: locks1 });
    const hMain1 = await eng1.open("r7-1-main", { target: DEFAULT_TARGET, input: "go", tools: [raceTool1] }, "in-m1");
    await Promise.all([callA1AcceptedP, callB1StartedP]);
    // Let B hit its 25ms timeout + grace so main finishes uncertain with A bound("1") and B unbound_may_accept!
    const termMain1 = await hMain1.waitForTerminal();
    expect(termMain1.status).toBe("uncertain");
    const ckA1 = termMain1.unconfirmedEffects.find((u) => u.targetResources.includes("res:A"))!.callKey;

    const hProbeA1 = await eng1.open("r7-1-probe-a", { target: DEFAULT_TARGET, input: "pa", tools: [probeTool1] }, "in-pa1");
    const hProbeB1 = await eng1.open("r7-1-probe-b", { target: DEFAULT_TARGET, input: "pb", tools: [probeTool1] }, "in-pb1");
    await new Promise((r) => setTimeout(r, 25));
    expect(events1).toEqual([]);

    // Step 1: External callKey-only proof for ckB1 unlocks res:B immediately, WITHOUT clearing unbound_may_accept!
    await eng1.submit(hMain1, "cmd-r7-ckb-only", {
      type: "writer_termination_proof",
      callKey: ckB1,
      evidence: "exec-b-stopped-before-accept-returned",
    });
    expect((await hProbeB1.waitForTerminal()).status).toBe("completed");
    expect(events1).toEqual(["probe:B"]);

    // Step 2: Bare jobId:"1" arrives while ckB1 has not bound yet -> MUST NOT unlock res:A!
    await eng1.submit(hMain1, "cmd-r7-bare-1", {
      type: "writer_termination_proof",
      callKey: "",
      jobId: "1",
      evidence: "bare-from-exec-b",
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(events1).toEqual(["probe:B"]);

    // Step 3: ckB1 late-returns Accepted("1") -> owners("1") becomes {ckA1, ckB1} (size 2) -> res:A STILL locked!
    releaseB1();
    await new Promise((r) => setTimeout(r, 30));
    expect(events1).toEqual(["probe:B"]);

    // Step 4: Explicit (ckA1, "1") proof unlocks res:A!
    await eng1.submit(hMain1, "cmd-r7-cka-explicit", {
      type: "writer_termination_proof",
      callKey: ckA1,
      jobId: "1",
      evidence: "explicit-a",
    });
    expect((await hProbeA1.waitForTerminal()).status).toBe("completed");
    expect(events1).toEqual(["probe:B", "probe:A"]);

    // Permutation 2: Same setup, except ckB2 settles locally as completed (non-accepted) ->
    //   notifyWriterCompletedWithoutJob transitions ckB2 to completed_without_job, promoting buffered bare "1" to ckA2!
    const locks2 = new ResourceLockCoordinator();
    const events2: string[] = [];
    let callA2Accepted!: () => void;
    const callA2AcceptedP = new Promise<void>((r) => {
      callA2Accepted = r;
    });
    let callB2Started!: () => void;
    const callB2StartedP = new Promise<void>((r) => {
      callB2Started = r;
    });
    let releaseB2!: () => void;
    const releaseB2P = new Promise<void>((r) => {
      releaseB2 = r;
    });

    const localCompleteTool: EngineToolSpec = {
      name: "r7_mix",
      schema: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
      effectClass: "stateful_local",
      conflictDomain: "fs",
      timeoutMs: 25,
      resolveResources: (a) => [`res:${String(a["target"])}`],
      execute: async (a, ctx) => {
        if (String(a["target"]) === "A") {
          await callB2StartedP;
          callA2Accepted();
          return {
            kind: "accepted",
            jobId: "1",
            ownerEpoch: ctx.writerEpoch,
            targetResources: ["res:A"],
            deadlineMs: Date.now() + 60_000,
          };
        }
        callB2Started();
        await releaseB2P;
        return "local-done-no-job";
      },
    };
    const probeTool2: EngineToolSpec = {
      name: "r7_probe2",
      schema: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
      effectClass: "stateful_local",
      conflictDomain: "fs",
      resolveResources: (a) => [`res:${String(a["target"])}`],
      execute: async (a) => {
        events2.push(`probe2:${String(a["target"])}`);
        return "ok";
      },
    };
    const stepByRun2 = new Map<string, number>();
    const eng2 = createAgentEngine({
      lockCoordinator: locks2,
      modelPort: {
        canContinue: () => false,
        async *stream(req) {
          const s = (stepByRun2.get(req.runId) ?? 0) + 1;
          stepByRun2.set(req.runId, s);
          if (req.runId === "r7-1-p2-main" && s === 1) {
            yield { type: "turn_start", frameSeq: 1 };
            yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "m2a", name: "r7_mix" };
            yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "m2a", argsFragment: '{"target":"A"}' };
            yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "m2a" };
            yield { type: "tool_call_start", frameSeq: 5, sourceIndex: 1, providerCallId: "m2b", name: "r7_mix" };
            yield { type: "tool_call_delta", frameSeq: 6, sourceIndex: 1, providerCallId: "m2b", argsFragment: '{"target":"B"}' };
            yield { type: "tool_call_end", frameSeq: 7, sourceIndex: 1, providerCallId: "m2b" };
            yield { type: "turn_end", frameSeq: 8, stopReason: "tool_use" };
            return;
          }
          if (req.runId === "r7-1-p2-probe" && s === 1) {
            yield { type: "turn_start", frameSeq: 1 };
            yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "p2a", name: "r7_probe2" };
            yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "p2a", argsFragment: '{"target":"A"}' };
            yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "p2a" };
            yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
            return;
          }
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "text_delta", frameSeq: 2, text: "done" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
        },
      },
    });
    const hMain2 = await eng2.open("r7-1-p2-main", { target: DEFAULT_TARGET, input: "go2", tools: [localCompleteTool] }, "in-m2");
    await Promise.all([callA2AcceptedP, callB2StartedP]);
    await hMain2.waitForTerminal();
    const hProbe2 = await eng2.open("r7-1-p2-probe", { target: DEFAULT_TARGET, input: "p2", tools: [probeTool2] }, "in-p2");
    await eng2.submit(hMain2, "cmd-r7-p2-bare", {
      type: "writer_termination_proof",
      callKey: "",
      jobId: "1",
      evidence: "early-bare-while-b-running",
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(events2).toEqual([]); // Still held while B may accept!
    releaseB2(); // B settles locally without jobId -> sole owner A immediately unlocks!
    expect((await hProbe2.waitForTerminal()).status).toBe("completed");
    expect(events2).toEqual(["probe2:A"]);
  });

  it("R7-#2: enforces 4-state model transport delivery (bare pre-network turn_start never commits staged inputs; pre-frame HTTP cancel retains conservative budget & authoritative:false; bare stream_error retains budget and full-replay flag)", async () => {
    // Part A: Pre-network bare turn_start (no responseId, matching all 4 adapters) followed by stream_error(undelivered:true)
    // MUST keep staged append_input/steer as sealed_unconsumed AND revoke Step 2 budget reservation!
    let s1StartedA!: () => void;
    const s1StartedAP = new Promise<void>((r) => {
      s1StartedA = r;
    });
    let s1ReleaseA!: () => void;
    const s1ReleaseAP = new Promise<void>((r) => {
      s1ReleaseA = r;
    });
    let callsA = 0;
    const leaseA = new InMemoryBudgetLease({ maxTotalTokens: 100_000, hardBudget: true });
    const engA = createAgentEngine({
      modelPort: {
        canContinue: () => false,
        async *stream() {
          callsA += 1;
          if (callsA === 1) {
            yield { type: "turn_start", frameSeq: 0 };
            s1StartedA();
            await s1ReleaseAP;
            yield { type: "text_delta", frameSeq: 1, text: "step1-done" };
            yield {
              type: "turn_end",
              frameSeq: 2,
              stopReason: "end_turn",
              usage: {
                totalInputTokens: 10,
                uncachedInputTokens: 10,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                outputTokens: 5,
                authoritative: true,
              },
            };
            return;
          }
          // Exact adapter frame sequence on closed TCP port: local bare turn_start(0) then stream_error(undelivered:true)!
          yield { type: "turn_start", frameSeq: 0 };
          yield {
            type: "stream_error",
            frameSeq: 1,
            error: new Error("ECONNREFUSED"),
            retryable: false,
            undelivered: true,
          };
        },
      },
    });
    const hA = await engA.open(
      "r7-2-bare-turn-start",
      {
        target: DEFAULT_TARGET,
        input: "step1",
        maxOutputTokens: 10,
        limits: { maxModelRetriesPerStep: 0 },
        governance: { budgetLease: leaseA },
      },
      "in-r7-2a",
    );
    await s1StartedAP;
    await engA.submit(hA, "cmd-r7-append", {
      type: "append_input",
      parts: [{ type: "text", text: "QUEUED_FOR_CLOSED_STEP2" }],
    });
    s1ReleaseA();
    const termA = await hA.waitForTerminal();
    expect(termA.status).toBe("failed");
    expect(termA.unconsumedInputs.map((u) => u.commandId)).toEqual(["cmd-r7-append"]);
    const recA = await engA.submit(hA, "cmd-r7-append", {
      type: "append_input",
      parts: [{ type: "text", text: "QUEUED_FOR_CLOSED_STEP2" }],
    });
    expect(recA.status).toBe("sealed_unconsumed");
    const snapA = await hA.getSnapshot();
    expect(snapA?.items.some((i) => i.kind === "user_input" && i.commandId === "cmd-r7-append")).toBe(false);
    expect(leaseA.snapshot().reservedPendingTokens).toBe(0);
    expect(leaseA.snapshot().consumedTokens).toBe(15);

    // Part B: Compliant streaming ModelPort actually POSTs to a real loopback HTTP server (`serverRequests === 1`),
    // hangs before yielding any frame, and run is cancelled -> MUST retain exact 13-token reservation AND set terminal.usage.authoritative = false!
    let serverReceivedRequest!: () => void;
    const serverReceivedRequestP = new Promise<void>((r) => {
      serverReceivedRequest = r;
    });
    let serverRequestCount = 0;
    const openResponses: http.ServerResponse[] = [];
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      serverRequestCount += 1;
      openResponses.push(res);
      serverReceivedRequest();
      // Keep connection open without flushing response body until client aborts/server closes!
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    try {
      const leaseB = new InMemoryBudgetLease({ maxTotalTokens: 1000, hardBudget: true });
      const hungPostPort: ModelPort = {
        canContinue: () => false,
        countInputTokensUpperBound: () => 5,
        async *stream(req) {
          await fetch(`${baseUrl}/v1/completions`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ runId: req.runId }),
            signal: req.abortSignal,
          });
        },
      };
      const engB = createAgentEngine({ modelPort: hungPostPort });
      const hB = await engB.open(
        "r7-2-pre-frame-cancel",
        {
          target: DEFAULT_TARGET,
          input: "hello",
          maxOutputTokens: 8, // 5 upper-bound input + 8 maxOutputTokens = 13 reserved tokens!
          governance: { budgetLease: leaseB },
        },
        "in-r7-2b",
      );
      await serverReceivedRequestP;
      await engB.submit(hB, "cmd-r7-cancel-b", { type: "cancel", reason: "user_stop_after_post" });
      const termB = await hB.waitForTerminal();
      expect(serverRequestCount).toBe(1);
      expect(termB.status).toBe("cancelled");
      expect(leaseB.snapshot().reservedPendingTokens).toBe(13);
      expect(termB.usage.authoritative).toBe(false);
    } finally {
      for (const r of openResponses) {
        r.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // Part C: Bare stream_error (undelivered !== true) on Step 2 keeps staged input sealed_unconsumed,
    // retains conservative budget reservation, and does NOT clear forceFullReplayUntilDispatched until clean turn_end!
    let s1StartC!: () => void;
    const s1StartCP = new Promise<void>((r) => {
      s1StartC = r;
    });
    let resolveLateSteerC!: (v: boolean) => void;
    const reqsC: ModelStreamRequest[] = [];
    const leaseC = new InMemoryBudgetLease({ maxTotalTokens: 100_000, hardBudget: true });
    const engC = createAgentEngine({
      modelPort: {
        canContinue: () => true,
        steerInFlight: () =>
          new Promise<boolean>((r) => {
            resolveLateSteerC = r;
          }),
        async *stream(req) {
          reqsC.push(req);
          const idx = reqsC.length;
          if (idx === 1) {
            yield { type: "turn_start", frameSeq: 1, responseId: "r7_resp_1" };
            s1StartC();
            await new Promise((r) => setTimeout(r, 15));
            yield { type: "text_delta", frameSeq: 2, text: "step1" };
            yield {
              type: "turn_end",
              frameSeq: 3,
              stopReason: "end_turn",
              responseId: "r7_resp_1",
              usage: {
                totalInputTokens: 10,
                uncachedInputTokens: 10,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                outputTokens: 5,
                authoritative: true,
              },
            };
            return;
          }
          if (idx === 2) {
            // Step 2 try 0: local bare turn_start + retryable bare stream_error (undelivered NOT true!)
            yield { type: "turn_start", frameSeq: 0 };
            yield {
              type: "stream_error",
              frameSeq: 1,
              error: new Error("HTTP 502 bad gateway"),
              status: 502,
              retryable: true,
              retryAfterMs: 1,
            };
            return;
          }
          // Step 2 try 1: MUST still have continuationToken === undefined AND still carry queued steer!
          yield { type: "turn_start", frameSeq: 1, responseId: "r7_resp_2" };
          yield { type: "text_delta", frameSeq: 2, text: "recovered-step2" };
          yield {
            type: "turn_end",
            frameSeq: 3,
            stopReason: "end_turn",
            responseId: "r7_resp_2",
            usage: {
              totalInputTokens: 20,
              uncachedInputTokens: 20,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              outputTokens: 5,
              authoritative: true,
            },
          };
        },
      },
    });
    const hC = await engC.open(
      "r7-2-bare-error-full-replay",
      {
        target: DEFAULT_TARGET,
        input: "start",
        maxOutputTokens: 20,
        limits: { steerHandoffGraceMs: 20, retryBaseDelayMs: 1, retryMaxDelayMs: 5 },
        governance: { budgetLease: leaseC },
      },
      "in-r7-2c",
    );
    await s1StartCP;
    await engC.submit(hC, "cmd-r7-steer-c", {
      type: "steer",
      parts: [{ type: "text", text: "RETRY_FULL_REPLAY_STEER" }],
    });
    const termC = await hC.waitForTerminal();
    resolveLateSteerC(true);
    expect(termC.status).toBe("completed");
    expect(reqsC.length).toBe(3);
    expect(reqsC[1]?.continuationToken).toBeUndefined();
    expect(reqsC[2]?.continuationToken).toBeUndefined();
    expect(JSON.stringify(reqsC[2]?.messages)).toContain("RETRY_FULL_REPLAY_STEER");
    // Try 0 had bare stream_error (undelivered !== true) -> its conservative reservation stays pending & authoritative=false!
    expect(leaseC.snapshot().reservedPendingTokens).toBeGreaterThan(0);
    expect(termC.usage.authoritative).toBe(false);
  });

  it("R7-#3: reconciles same-turn granted+abort race without losing receipt AND invokes releaseUndelivered on reserve() Promise rejection", async () => {
    // Part A: Same-turn abort+grant race where reserve() resolves { granted: true, revoke } synchronously inside abortSignal listener!
    let reserveWaitingA!: () => void;
    const reserveWaitingAP = new Promise<void>((r) => {
      reserveWaitingA = r;
    });
    let pendingA = 0;
    let revokeCountA = 0;
    let streamCallsA = 0;
    const sameTickLease: BudgetLease = {
      reserve(req) {
        return new Promise((resolve) => {
          reserveWaitingA();
          req.abortSignal?.addEventListener(
            "abort",
            () => {
              pendingA = 77;
              resolve({
                granted: true,
                reservedTokens: 77,
                revoke: async () => {
                  revokeCountA += 1;
                  pendingA = 0;
                },
              });
            },
            { once: true },
          );
        });
      },
      settle() {},
      releaseUndelivered() {
        pendingA = 0;
      },
      snapshot: () => ({
        maxTotalTokens: 10_000,
        hardBudget: true,
        consumedTokens: 0,
        reservedPendingTokens: pendingA,
        consumedCostMicros: 0,
        reservedPendingCostMicros: 0,
      }),
    };
    const engSameTick = createAgentEngine({
      modelPort: {
        canContinue: () => false,
        async *stream() {
          streamCallsA += 1;
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "turn_end", frameSeq: 2, stopReason: "end_turn" };
        },
      },
    });
    const hSameTick = await engSameTick.open(
      "r7-3-same-tick",
      {
        target: DEFAULT_TARGET,
        input: "same-tick",
        limits: { budgetRevocationGraceMs: 100 },
        governance: { budgetLease: sameTickLease },
      },
      "in-r7-3a",
    );
    await reserveWaitingAP;
    await engSameTick.submit(hSameTick, "cmd-r7-cancel-3a", { type: "cancel", reason: "same_tick_race" });
    const termSameTick = await hSameTick.waitForTerminal();
    expect(termSameTick.status).toBe("cancelled");
    expect(streamCallsA).toBe(0);
    expect(revokeCountA).toBe(1);
    expect(sameTickLease.snapshot().reservedPendingTokens).toBe(0);
    const snapSameTick = await hSameTick.getSnapshot();
    expect(snapSameTick?.facts.some((f) => f.type === "budget_revocation_pending")).toBe(false);
    expect(
      snapSameTick?.facts.some(
        (f) => f.type === "budget_updated" && f.snapshot.reservedPendingTokens === 0,
      ),
    ).toBe(true);

    // Part B1: reserve() rejects AFTER remote ledger recorded 7 pending tokens -> releaseUndelivered(attemptId) restores balance to 0!
    let pendingB1 = 0;
    const releasedAttemptIdsB1: string[] = [];
    let streamCallsB1 = 0;
    const rejectAfterReserveLease: BudgetLease = {
      async reserve() {
        pendingB1 = 7;
        throw new Error("reserve_rpc_dropped_after_commit");
      },
      settle() {},
      async releaseUndelivered(attemptId) {
        releasedAttemptIdsB1.push(attemptId);
        pendingB1 = 0;
      },
      snapshot: () => ({
        maxTotalTokens: 10_000,
        hardBudget: true,
        consumedTokens: 0,
        reservedPendingTokens: pendingB1,
        consumedCostMicros: 0,
        reservedPendingCostMicros: 0,
      }),
    };
    const engReject1 = createAgentEngine({
      modelPort: {
        canContinue: () => false,
        async *stream() {
          streamCallsB1 += 1;
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "turn_end", frameSeq: 2, stopReason: "end_turn" };
        },
      },
    });
    const hReject1 = await engReject1.open(
      "r7-3-reject-ok",
      {
        target: DEFAULT_TARGET,
        input: "reject-reserve",
        governance: { budgetLease: rejectAfterReserveLease },
      },
      "in-r7-3b1",
    );
    const termReject1 = await hReject1.waitForTerminal();
    expect(termReject1.status).toBe("failed");
    expect(termReject1.error?.code).toBe("model_error");
    expect(streamCallsB1).toBe(0);
    expect(releasedAttemptIdsB1.length).toBe(1);
    expect(rejectAfterReserveLease.snapshot().reservedPendingTokens).toBe(0);
    const snapReject1 = await hReject1.getSnapshot();
    expect(
      snapReject1?.facts.some(
        (f) => f.type === "budget_updated" && f.snapshot.reservedPendingTokens === 0,
      ),
    ).toBe(true);

    // Part B2: reserve() rejects AND releaseUndelivered() also fails -> retries twice and records explicit budget_revocation_failed!
    let releaseFailsB2 = 0;
    const rejectAndFailRevokeLease: BudgetLease = {
      async reserve() {
        throw new Error("reserve_rpc_timeout");
      },
      settle() {},
      async releaseUndelivered() {
        releaseFailsB2 += 1;
        throw new Error("revoke_backend_down");
      },
      snapshot: () => ({
        maxTotalTokens: 10_000,
        hardBudget: true,
        consumedTokens: 0,
        reservedPendingTokens: 7,
        consumedCostMicros: 0,
        reservedPendingCostMicros: 0,
      }),
    };
    const engReject2 = createAgentEngine({
      modelPort: {
        canContinue: () => false,
        async *stream() {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "turn_end", frameSeq: 2, stopReason: "end_turn" };
        },
      },
    });
    const hReject2 = await engReject2.open(
      "r7-3-reject-fail",
      {
        target: DEFAULT_TARGET,
        input: "reject-and-fail",
        governance: { budgetLease: rejectAndFailRevokeLease },
      },
      "in-r7-3b2",
    );
    const termReject2 = await hReject2.waitForTerminal();
    expect(termReject2.status).toBe("failed");
    expect(releaseFailsB2).toBe(2);
    const snapReject2 = await hReject2.getSnapshot();
    expect(
      snapReject2?.facts.some(
        (f) => f.type === "budget_revocation_failed" && f.error.includes("revoke_backend_down"),
      ),
    ).toBe(true);
  });

  // R8/R10: keep the original serial batch as a negative control. To race two
  // writers, give each single-leaf CodeMode call its actual target up front.
  function concurrentJobBatches(policyGate: PolicyGate): NonNullable<EngineRunSpec["toolVisibilityStrategy"]> {
    const codeMode = createCodeModeOrchestrationStrategy({ policyGate });
    return {
      id: "targeted-job-batches",
      policyGate,
      planVisibleTools(ctx) {
        const plan = codeMode.planVisibleTools(ctx);
        return {
          ...plan,
          metaTools: plan.metaTools!.map<EngineToolSpec>((batch) => ({
            ...batch,
            resolveResources: (args) =>
              batch.describeBatch!(args)!.map(({ args }) => `res:${String(args["target"])}`),
          })),
        };
      },
    };
  }

  function* nestedJobPeers(name: string): Generator<ModelStreamFrame> {
    for (const [sourceIndex, target] of ["B", "A"].entries()) {
      const providerCallId = `batch-${target}`;
      const frameSeq = 2 + sourceIndex * 3;
      yield { type: "tool_call_start", frameSeq, sourceIndex, providerCallId, name: "run_tool_batch" };
      yield {
        type: "tool_call_delta", frameSeq: frameSeq + 1, sourceIndex, providerCallId,
        argsFragment: JSON.stringify({ calls: [{ name, args: { target } }] }),
      };
      yield { type: "tool_call_end", frameSeq: frameSeq + 2, sourceIndex, providerCallId };
    }
  }

  async function checkNestedJobPairs(
    handle: RunHandle,
    starts: readonly { target: string; callKey: string }[],
    layout: "serial" | "inflight",
  ) {
    const term = await handle.waitForTerminal();
    const snapshot = await handle.getSnapshot();
    const leaves = snapshot!.facts.flatMap((f) =>
      f.type === "tool_settled" && f.settlement.nested ? [f.settlement] : []);
    expect(term.status).toBe("uncertain");
    expect(term.settlements).toHaveLength(layout === "serial" ? 1 : 2);
    expect(leaves).toHaveLength(2);
    expect(new Set(leaves.map((leaf) => leaf.callKey)).size).toBe(2);
    const parentB = term.settlements[0]!;
    const parentA = layout === "serial" ? parentB : term.settlements[1]!;
    const b = leaves.find((s) => s.nested!.parentCallKey === parentB.callKey && s.nested!.index === 0)!;
    const a = leaves.find((s) => s !== b)!;
    expect(b).toMatchObject({ status: "uncertain", executionStarted: true });
    expect(a.nested).toEqual({ parentCallKey: parentA.callKey, index: layout === "serial" ? 1 : 0 });
    if (layout === "serial") {
      expect(starts).toEqual([{ target: "B", callKey: b.callKey }]);
      expect(a).toMatchObject({ status: "cancelled", notStartedReason: "predecessor_uncertain" });
      expect(a.executionStarted).toBeUndefined();
      expect(snapshot!.facts.some((f) => f.type === "tool_dispatched" && f.callKey === a.callKey)).toBe(false);
    } else {
      expect(a).toMatchObject({ status: "uncertain", executionStarted: true });
      expect(starts.map((s) => s.target).sort()).toEqual(["A", "B"]);
      expect(starts).toContainEqual({ target: "A", callKey: a.callKey });
      expect(starts).toContainEqual({ target: "B", callKey: b.callKey });
    }
    expect(term.unconfirmedEffects).toHaveLength(starts.length);
    for (const { target, callKey } of starts) {
      expect(term.unconfirmedEffects).toContainEqual(expect.objectContaining({ callKey, targetResources: [`res:${target}`] }));
    }
  }

  it("R8-#1: post-dispatch tool exception (direct, nested CodeMode, and post-timeout late reject) preserves jobId ambiguity, while unstarted or completed non-job calls allow sole-owner bare jobId promotion", async () => {
    // Branch 1: Direct post-dispatch throw (lost acceptance receipt) MUST NOT let bare jobId:"1" unlock res:A;
    // unrelated res:C proceeds freely; explicit (ckA, "1") unlocks res:A!
    const runLostReceiptScenario = async (mode: "direct" | "nested" | "nested_inflight" | "late_timeout") => {
      const locks = new ResourceLockCoordinator();
      const events: string[] = [];
      const starts: { target: string; callKey: string }[] = [];
      let bStarted!: () => void;
      const bStartedP = new Promise<void>((r) => {
        bStarted = r;
      });
      let aAccepted!: () => void;
      const aAcceptedP = new Promise<void>((r) => {
        aAccepted = r;
      });
      let releaseBThrow!: () => void;
      const releaseBThrowP = new Promise<void>((r) => {
        releaseBThrow = r;
      });

      const workerTool: EngineToolSpec = {
        name: "w_exec",
        schema: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
        effectClass: "stateful_local",
        conflictDomain: "fs",
        ...(mode === "late_timeout" ? { timeoutMs: 20 } : {}),
        resolveResources: (a) => [`res:${String(a["target"])}`],
        async execute(a, ctx) {
          const tgt = String(a["target"]);
          starts.push({ target: tgt, callKey: ctx.callKey });
          if (tgt === "A") {
            if (mode !== "nested") {
              await bStartedP;
            }
            aAccepted();
            return {
              kind: "accepted",
              jobId: "1",
              ownerEpoch: ctx.writerEpoch,
              targetResources: ["res:A"],
              deadlineMs: Date.now() + 60_000,
            };
          }
          bStarted();
          if (mode !== "nested") {
            await releaseBThrowP;
          }
          throw new Error(`transport_lost_acceptance_receipt:${mode}`);
        },
      };
      const probeTool: EngineToolSpec = {
        name: "w_probe",
        schema: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
        effectClass: "stateful_local",
        conflictDomain: "fs",
        resolveResources: (a) => [`res:${String(a["target"])}`],
        async execute(a) {
          events.push(`probe:${String(a["target"])}`);
          return "ok";
        },
      };
      const allowAllGate = new DefaultPolicyGate({ allowedTools: ["w_exec", "w_probe", "run_tool_batch"] });
      const steps = new Map<string, number>();
      const eng = createAgentEngine({
        lockCoordinator: locks,
        modelPort: {
          canContinue: () => false,
          async *stream(req) {
            const s = (steps.get(req.runId) ?? 0) + 1;
            steps.set(req.runId, s);
            if (req.runId === `r8-1-${mode}-main` && s === 1) {
              yield { type: "turn_start", frameSeq: 1 };
              if (mode === "nested") {
                yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "cb", name: "run_tool_batch" };
                yield {
                  type: "tool_call_delta",
                  frameSeq: 3,
                  sourceIndex: 0,
                  providerCallId: "cb",
                  argsFragment: '{"calls":[{"name":"w_exec","args":{"target":"B"}},{"name":"w_exec","args":{"target":"A"}}]}',
                };
                yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "cb" };
              } else if (mode === "nested_inflight") {
                yield* nestedJobPeers("w_exec");
              } else {
                yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "ca", name: "w_exec" };
                yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "ca", argsFragment: '{"target":"A"}' };
                yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "ca" };
                yield { type: "tool_call_start", frameSeq: 5, sourceIndex: 1, providerCallId: "cb", name: "w_exec" };
                yield { type: "tool_call_delta", frameSeq: 6, sourceIndex: 1, providerCallId: "cb", argsFragment: '{"target":"B"}' };
                yield { type: "tool_call_end", frameSeq: 7, sourceIndex: 1, providerCallId: "cb" };
              }
              yield { type: "turn_end", frameSeq: 8, stopReason: "tool_use" };
              return;
            }
            if ((req.runId.endsWith("-pa") || req.runId.endsWith("-pc")) && s === 1) {
              const tgt = req.runId.endsWith("-pa") ? "A" : "C";
              yield { type: "turn_start", frameSeq: 1 };
              yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: `p_${tgt}`, name: "w_probe" };
              yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: `p_${tgt}`, argsFragment: `{"target":"${tgt}"}` };
              yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: `p_${tgt}` };
              yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
              return;
            }
            yield { type: "turn_start", frameSeq: 1 };
            yield { type: "text_delta", frameSeq: 2, text: "done" };
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
          },
        },
      });

      const hMain = await eng.open(
        `r8-1-${mode}-main`,
        {
          target: DEFAULT_TARGET,
          input: mode,
          tools: [workerTool],
          governance: { policyGate: allowAllGate },
          ...(mode === "nested"
            ? { toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: allowAllGate }) }
            : mode === "nested_inflight"
            ? { toolVisibilityStrategy: concurrentJobBatches(allowAllGate) }
            : {}),
        },
        `in-${mode}`,
      );
      if (mode === "nested") {
        await checkNestedJobPairs(hMain, starts, "serial");
        return;
      }
      await Promise.all([aAcceptedP, bStartedP]);
      if (mode === "nested_inflight") {
        releaseBThrow();
        await checkNestedJobPairs(hMain, starts, "inflight");
      } else if (mode === "late_timeout") {
        await hMain.waitForTerminal();
      }
      // Bare jobId "1" from executor B arrives while B is still running/timed out (or after nested B threw)!
      await eng.submit(hMain, `cmd-bare-${mode}`, {
        type: "writer_termination_proof",
        callKey: "",
        jobId: "1",
        evidence: "bare-job-1-from-exec-b",
      });
      const hProbeA = await eng.open(
        `r8-1-${mode}-pa`,
        { target: DEFAULT_TARGET, input: "pa", tools: [probeTool], governance: { policyGate: allowAllGate } },
        `in-pa-${mode}`,
      );
      await new Promise((r) => setTimeout(r, 20));
      expect(events).toEqual([]);

      // Now B throws a transport exception (lost acceptance receipt) in direct/late_timeout modes!
      if (mode !== "nested_inflight") {
        releaseBThrow();
      }
      const termMain = await hMain.waitForTerminal();
      expect(termMain.status).toBe("uncertain");
      await new Promise((r) => setTimeout(r, 30));
      // CRITICAL: probe:A MUST STILL BE BLOCKED!
      expect(events).toEqual([]);

      // Unrelated resource C proceeds freely!
      const hProbeC = await eng.open(
        `r8-1-${mode}-pc`,
        { target: DEFAULT_TARGET, input: "pc", tools: [probeTool], governance: { policyGate: allowAllGate } },
        `in-pc-${mode}`,
      );
      expect((await hProbeC.waitForTerminal()).status).toBe("completed");
      expect(events).toEqual(["probe:C"]);

      // Explicit (ckA, "1") unlocks res:A immediately!
      const ckA = termMain.unconfirmedEffects.find((u) => u.targetResources.includes("res:A"))!.callKey;
      await eng.submit(hMain, `cmd-cka-${mode}`, {
        type: "writer_termination_proof",
        callKey: ckA,
        jobId: "1",
        evidence: "explicit-a-stopped",
      });
      expect((await hProbeA.waitForTerminal()).status).toBe("completed");
      expect(events).toEqual(["probe:C", "probe:A"]);
    };

    await runLostReceiptScenario("direct");
    await runLostReceiptScenario("nested");
    await runLostReceiptScenario("nested_inflight");
    await runLostReceiptScenario("late_timeout");

    // Branch 2: Positive controls — explicitly NOT dispatched (denied by policy) AND synchronous completed non-job (isError:true)
    // MUST exclude B so sole-owner bare jobId:"1" promotes and unlocks res:A!
    for (const controlMode of ["not_dispatched", "completed_error_no_job"] as const) {
      const locksC = new ResourceLockCoordinator();
      const eventsC: string[] = [];
      const stepsC = new Map<string, number>();
      let toolBExecuted = false;
      let bCtrlStarted!: () => void;
      const bCtrlStartedP = new Promise<void>((r) => {
        bCtrlStarted = r;
      });
      const toolA: EngineToolSpec = {
        name: "tool_a",
        schema: { type: "object", properties: {} },
        effectClass: "stateful_local",
        conflictDomain: "fs",
        resolveResources: () => ["res:A"],
        execute: async (_a, ctx) => {
          if (controlMode === "completed_error_no_job") {
            await bCtrlStartedP;
          }
          return {
            kind: "accepted",
            jobId: "1",
            ownerEpoch: ctx.writerEpoch,
            targetResources: ["res:A"],
            deadlineMs: Date.now() + 60_000,
          };
        },
      };
      const toolB: EngineToolSpec = {
        name: "tool_b",
        schema: { type: "object", properties: {} },
        effectClass: "stateful_local",
        conflictDomain: "fs",
        resolveResources: () => ["res:B"],
        execute: async () => {
          toolBExecuted = true;
          bCtrlStarted();
          return { kind: "completed", content: "validation failed locally", isError: true };
        },
      };
      const probeA: EngineToolSpec = {
        name: "probe_a",
        schema: { type: "object", properties: {} },
        effectClass: "stateful_local",
        conflictDomain: "fs",
        resolveResources: () => ["res:A"],
        execute: async () => {
          eventsC.push("probe:A");
          return "ok";
        },
      };
      const policyC = new DefaultPolicyGate({
        allowedTools: controlMode === "not_dispatched" ? ["tool_a", "probe_a"] : ["tool_a", "tool_b", "probe_a"],
      });
      const engC = createAgentEngine({
        lockCoordinator: locksC,
        modelPort: {
          canContinue: () => false,
          async *stream(req) {
            const s = (stepsC.get(req.runId) ?? 0) + 1;
            stepsC.set(req.runId, s);
            if (req.runId.endsWith("-main") && s === 1) {
              yield { type: "turn_start", frameSeq: 1 };
              yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "ca", name: "tool_a" };
              yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "ca", argsFragment: "{}" };
              yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "ca" };
              yield { type: "tool_call_start", frameSeq: 5, sourceIndex: 1, providerCallId: "cb", name: "tool_b" };
              yield { type: "tool_call_delta", frameSeq: 6, sourceIndex: 1, providerCallId: "cb", argsFragment: "{}" };
              yield { type: "tool_call_end", frameSeq: 7, sourceIndex: 1, providerCallId: "cb" };
              yield { type: "turn_end", frameSeq: 8, stopReason: "tool_use" };
              return;
            }
            if (req.runId.endsWith("-probe") && s === 1) {
              yield { type: "turn_start", frameSeq: 1 };
              yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "pa", name: "probe_a" };
              yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "pa", argsFragment: "{}" };
              yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "pa" };
              yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
              return;
            }
            yield { type: "turn_start", frameSeq: 1 };
            yield { type: "text_delta", frameSeq: 2, text: "done" };
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
          },
        },
      });
      const hMainC = await engC.open(
        `r8-1-ctrl-${controlMode}-main`,
        { target: DEFAULT_TARGET, input: "go", tools: [toolA, toolB], governance: { policyGate: policyC } },
        `in-c-${controlMode}`,
      );
      expect((await hMainC.waitForTerminal()).status).toBe("uncertain");
      if (controlMode === "completed_error_no_job") {
        expect(toolBExecuted).toBe(true);
      }
      const hProbeC = await engC.open(
        `r8-1-ctrl-${controlMode}-probe`,
        { target: DEFAULT_TARGET, input: "pa", tools: [probeA], governance: { policyGate: policyC } },
        `in-cp-${controlMode}`,
      );
      await engC.submit(hMainC, `cmd-bare-${controlMode}`, {
        type: "writer_termination_proof",
        callKey: "",
        jobId: "1",
        evidence: "sole-owner-bare-1",
      });
      expect((await hProbeC.waitForTerminal()).status).toBe("completed");
      expect(eventsC).toEqual(["probe:A"]);
    }

    // Branch 3: Reconciling an `unknown_job_outcome` writer by `(callKey, jobId)`:
    //   - `{ callKey: ckB }` (no jobId) keeps `res:A` locked under bare `"1"`;
    //   - `{ callKey: ckB, jobId: "2" }` proves B owned disjoint job "2", promoting buffered bare `"1"` to sole owner A!
    //   - `{ callKey: ckB, jobId: "1" }` proves B ALSO owned job "1" (2 owners), keeping `res:A` locked until explicit `(ckA, "1")`!
    for (const reconcileJobId of ["2", "1"] as const) {
      const locksR = new ResourceLockCoordinator();
      const eventsR: string[] = [];
      let capturedCkB = "";
      let bRecStarted!: () => void;
      const bRecStartedP = new Promise<void>((r) => {
        bRecStarted = r;
      });
      const stepsR = new Map<string, number>();
      const toolAR: EngineToolSpec = {
        name: "tool_ar",
        schema: { type: "object", properties: {} },
        effectClass: "stateful_local",
        conflictDomain: "fs",
        resolveResources: () => ["res:A"],
        execute: async (_a, ctx) => {
          await bRecStartedP;
          return {
            kind: "accepted",
            jobId: "1",
            ownerEpoch: ctx.writerEpoch,
            targetResources: ["res:A"],
            deadlineMs: Date.now() + 60_000,
          };
        },
      };
      const toolBR: EngineToolSpec = {
        name: "tool_br",
        schema: { type: "object", properties: {} },
        effectClass: "stateful_local",
        conflictDomain: "fs",
        resolveResources: () => ["res:B"],
        execute: async (_a, ctx) => {
          capturedCkB = ctx.callKey;
          bRecStarted();
          throw new Error("lost_receipt");
        },
      };
      const probeAR: EngineToolSpec = {
        name: "probe_ar",
        schema: { type: "object", properties: {} },
        effectClass: "stateful_local",
        conflictDomain: "fs",
        resolveResources: () => ["res:A"],
        execute: async () => {
          eventsR.push("probe:A");
          return "ok";
        },
      };
      const engR = createAgentEngine({
        lockCoordinator: locksR,
        modelPort: {
          canContinue: () => false,
          async *stream(req) {
            const s = (stepsR.get(req.runId) ?? 0) + 1;
            stepsR.set(req.runId, s);
            if (req.runId.endsWith("-main") && s === 1) {
              yield { type: "turn_start", frameSeq: 1 };
              yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "ra", name: "tool_ar" };
              yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "ra", argsFragment: "{}" };
              yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "ra" };
              yield { type: "tool_call_start", frameSeq: 5, sourceIndex: 1, providerCallId: "rb", name: "tool_br" };
              yield { type: "tool_call_delta", frameSeq: 6, sourceIndex: 1, providerCallId: "rb", argsFragment: "{}" };
              yield { type: "tool_call_end", frameSeq: 7, sourceIndex: 1, providerCallId: "rb" };
              yield { type: "turn_end", frameSeq: 8, stopReason: "tool_use" };
              return;
            }
            if (req.runId.endsWith("-probe") && s === 1) {
              yield { type: "turn_start", frameSeq: 1 };
              yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "pa", name: "probe_ar" };
              yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "pa", argsFragment: "{}" };
              yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "pa" };
              yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
              return;
            }
            yield { type: "turn_start", frameSeq: 1 };
            yield { type: "text_delta", frameSeq: 2, text: "done" };
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
          },
        },
      });
      const hMainR = await engR.open(
        `r8-1-rec-${reconcileJobId}-main`,
        { target: DEFAULT_TARGET, input: "go", tools: [toolAR, toolBR] },
        `in-rec-${reconcileJobId}`,
      );
      const termR = await hMainR.waitForTerminal();
      expect(capturedCkB.length).toBeGreaterThan(0);
      const ckAR = termR.unconfirmedEffects.find((u) => u.targetResources.includes("res:A"))!.callKey;
      const hProbeR = await engR.open(
        `r8-1-rec-${reconcileJobId}-probe`,
        { target: DEFAULT_TARGET, input: "pa", tools: [probeAR] },
        `in-recp-${reconcileJobId}`,
      );
      await engR.submit(hMainR, `cmd-bare-rec-${reconcileJobId}`, {
        type: "writer_termination_proof",
        callKey: "",
        jobId: "1",
        evidence: "bare-1",
      });
      // CallKey-only proof for ckB (no jobId) MUST keep res:A locked!
      await engR.submit(hMainR, `cmd-ckb-only-${reconcileJobId}`, {
        type: "writer_termination_proof",
        callKey: capturedCkB,
        evidence: "ckb-stopped-no-jobid",
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(eventsR).toEqual([]);

      // Now reconcile ckB with its actual jobId ("2" vs colliding "1")!
      await engR.submit(hMainR, `cmd-ckb-job-${reconcileJobId}`, {
        type: "writer_termination_proof",
        callKey: capturedCkB,
        jobId: reconcileJobId,
        evidence: `reconciled-job-${reconcileJobId}`,
      });
      if (reconcileJobId === "2") {
        expect((await hProbeR.waitForTerminal()).status).toBe("completed");
        expect(eventsR).toEqual(["probe:A"]);
      } else {
        await new Promise((r) => setTimeout(r, 25));
        expect(eventsR).toEqual([]);
        await engR.submit(hMainR, `cmd-cka-rec-${reconcileJobId}`, {
          type: "writer_termination_proof",
          callKey: ckAR,
          jobId: "1",
          evidence: "explicit-a",
        });
        expect((await hProbeR.waitForTerminal()).status).toBe("completed");
        expect(eventsR).toEqual(["probe:A"]);
      }
    }
  });

  it("R8-#2: positive remote delivery frame preserves consumed accounting for frozen attempt inputs even when cancel wins the run control lock first, while bare turn_start still seals unconsumed", async () => {
    const runControlledCancelRace = async (emitPositiveRemoteFrame: boolean) => {
      let holdAppendPaused!: () => void;
      const holdAppendPausedP = new Promise<void>((r) => {
        holdAppendPaused = r;
      });
      let releaseHoldAppend!: () => void;
      const releaseHoldAppendP = new Promise<void>((r) => {
        releaseHoldAppend = r;
      });

      class ControlledJournal extends MemoryJournal {
        override async append(
          runId: string,
          expectedVersion: number,
          writerEpoch: number,
          entries: Parameters<MemoryJournal["append"]>[3],
        ): ReturnType<MemoryJournal["append"]> {
          const isHoldInput = entries.some(
            (e) => e.kind === "fact" && e.event.type === "input_accepted" && e.event.commandId === "cmd-hold",
          );
          if (isHoldInput) {
            holdAppendPaused();
            await releaseHoldAppendP;
          }
          return super.append(runId, expectedVersion, writerEpoch, entries);
        }
      }
      const controlledJournal = new ControlledJournal();

      let s1Started!: () => void;
      const s1StartedP = new Promise<void>((r) => {
        s1Started = r;
      });
      let releaseS1!: () => void;
      const releaseS1P = new Promise<void>((r) => {
        releaseS1 = r;
      });
      let s2Entered!: () => void;
      const s2EnteredP = new Promise<void>((r) => {
        s2Entered = r;
      });
      let releaseS2Frame!: () => void;
      const releaseS2FrameP = new Promise<void>((r) => {
        releaseS2Frame = r;
      });

      const capturedReqs: ModelStreamRequest[] = [];
      const lease = new InMemoryBudgetLease({ maxTotalTokens: 100_000, hardBudget: true });
      const eng = createAgentEngine({
        journal: controlledJournal,
        modelPort: {
          canContinue: () => false,
          async *stream(req) {
            capturedReqs.push(req);
            if (capturedReqs.length === 1) {
              yield { type: "turn_start", frameSeq: 0 };
              s1Started();
              await releaseS1P;
              yield { type: "text_delta", frameSeq: 1, text: "step1-ok" };
              yield {
                type: "turn_end",
                frameSeq: 2,
                stopReason: "end_turn",
                usage: {
                  totalInputTokens: 10,
                  uncachedInputTokens: 10,
                  cacheReadTokens: 0,
                  cacheWriteTokens: 0,
                  outputTokens: 5,
                  authoritative: true,
                },
              };
              return;
            }
            yield { type: "turn_start", frameSeq: 0 };
            s2Entered();
            await releaseS2FrameP;
            if (emitPositiveRemoteFrame) {
              yield { type: "text_delta", frameSeq: 1, text: "REMOTE_DELIVERED_CHUNK" };
            }
            await new Promise<void>((resolve) => {
              if (req.abortSignal.aborted) {
                resolve();
                return;
              }
              req.abortSignal.addEventListener("abort", () => resolve(), { once: true });
            });
          },
        },
      });

      const runId = emitPositiveRemoteFrame ? "r8-2-positive-race" : "r8-2-bare-race";
      const h = await eng.open(
        runId,
        {
          target: DEFAULT_TARGET,
          input: "initial",
          maxOutputTokens: 20,
          governance: { budgetLease: lease },
        },
        `in-${runId}`,
      );
      await s1StartedP;
      await eng.submit(h, "cmd-next", {
        type: "append_input",
        parts: [{ type: "text", text: "NEXT_SENT_TO_STEP2" }],
      });
      releaseS1();

      // Step 2 has now sent Request 2 containing `cmd-next`!
      await s2EnteredP;

      // 1. Submit `cmd-hold` -> pauses inside journal.append while holding withRunControlLock!
      const holdPromise = eng.submit(h, "cmd-hold", {
        type: "append_input",
        parts: [{ type: "text", text: "HOLD_NEVER_SENT" }],
      });
      await holdAppendPausedP;

      // 2. Queue `cancel` directly behind `cmd-hold` on withRunControlLock!
      const cancelPromise = eng.submit(h, "cmd-cancel", { type: "cancel", reason: "race_cancel" });

      // 3. Deliver Step 2's remote frame (or keep only bare turn_start in negative control)!
      releaseS2Frame();
      await new Promise((r) => setTimeout(r, 15));

      // 4. Release `cmd-hold` journal commit -> `cancel` wins withRunControlLock BEFORE `commitStagedInputsOnDelivery`!
      releaseHoldAppend();
      await Promise.all([holdPromise, cancelPromise]);

      const term = await h.waitForTerminal();
      const snap = await h.getSnapshot();
      const nextRec = await eng.submit(h, "cmd-next", {
        type: "append_input",
        parts: [{ type: "text", text: "NEXT_SENT_TO_STEP2" }],
      });
      const holdRec = await eng.submit(h, "cmd-hold", {
        type: "append_input",
        parts: [{ type: "text", text: "HOLD_NEVER_SENT" }],
      });

      expect(capturedReqs.length).toBe(2);
      expect(JSON.stringify(capturedReqs[1]!.messages)).toContain("NEXT_SENT_TO_STEP2");
      expect(JSON.stringify(capturedReqs[1]!.messages)).not.toContain("HOLD_NEVER_SENT");
      expect(term.status).toBe("cancelled");
      expect(holdRec.status).toBe("sealed_unconsumed");
      expect(snap?.items.some((i) => i.kind === "user_input" && i.commandId === "cmd-hold")).toBe(false);

      if (emitPositiveRemoteFrame) {
        // Positive remote delivery frame arrived -> `cmd-next` MUST be consumed, ONLY `cmd-hold` unconsumed!
        expect(term.unconsumedInputs.map((u) => u.commandId)).toEqual(["cmd-hold"]);
        expect(nextRec.status).toBe("consumed");
        expect(nextRec.seenAtStep).toBe(2);
        expect(nextRec.deliveryMode).toBe("append");
        expect(snap?.items.some((i) => i.kind === "user_input" && i.commandId === "cmd-next" && i.seenAtStep === 2)).toBe(true);
      } else {
        // Only bare local turn_start arrived -> BOTH `cmd-next` and `cmd-hold` MUST remain sealed_unconsumed!
        expect(term.unconsumedInputs.map((u) => u.commandId)).toEqual(["cmd-next", "cmd-hold"]);
        expect(nextRec.status).toBe("sealed_unconsumed");
        expect(snap?.items.some((i) => i.kind === "user_input" && i.commandId === "cmd-next")).toBe(false);
      }
    };

    await runControlledCancelRace(true);
    await runControlledCancelRace(false);
  });

  it("R9-#1: post-dispatch writer exception without verified stop evidence fails closed as uncertain + retains B's own lock across direct/nested and before/after grace, while honoring structured evidence controls", async () => {
    const runSingleLostReceipt = async (
      mode: "direct_before_grace" | "nested_before_grace" | "direct_after_grace" | "nested_after_grace",
    ) => {
      const locks = new ResourceLockCoordinator();
      const events: string[] = [];
      const isNested = mode.startsWith("nested_");
      const isAfterGrace = mode.endsWith("_after_grace");
      let releaseLateReject!: () => void;
      const releaseLateRejectP = new Promise<void>((r) => {
        releaseLateReject = r;
      });
      let bInvoked!: () => void;
      const bInvokedP = new Promise<void>((r) => {
        bInvoked = r;
      });

      const extTool: EngineToolSpec = {
        name: "ext_writer",
        schema: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
        effectClass: "external",
        conflictDomain: "remote",
        ...(isAfterGrace ? { timeoutMs: 15 } : {}),
        resolveResources: (a) => [`res:${String(a["target"])}`],
        async execute() {
          bInvoked();
          if (isAfterGrace) {
            await releaseLateRejectP;
          }
          throw new Error(`transport_dropped_acceptance:${mode}`);
        },
      };
      const probeTool: EngineToolSpec = {
        name: "ext_probe",
        schema: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
        effectClass: "external",
        conflictDomain: "remote",
        resolveResources: (a) => [`res:${String(a["target"])}`],
        async execute(a) {
          events.push(`probe:${String(a["target"])}`);
          return "ok";
        },
      };

      const gate = new DefaultPolicyGate({ allowedTools: ["ext_writer", "ext_probe", "run_tool_batch"] });
      const steps = new Map<string, number>();
      const eng = createAgentEngine({
        lockCoordinator: locks,
        defaultLimits: { maxConcurrentTools: 1 },
        modelPort: {
          canContinue: () => false,
          async *stream(req) {
            const s = (steps.get(req.runId) ?? 0) + 1;
            steps.set(req.runId, s);
            if (req.runId === `r9-1-${mode}-main` && s === 1) {
              yield { type: "turn_start", frameSeq: 1 };
              if (isNested) {
                yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "nb", name: "run_tool_batch" };
                yield {
                  type: "tool_call_delta",
                  frameSeq: 3,
                  sourceIndex: 0,
                  providerCallId: "nb",
                  argsFragment: '{"calls":[{"name":"ext_writer","args":{"target":"B"}}]}',
                };
                yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "nb" };
              } else {
                yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "db", name: "ext_writer" };
                yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "db", argsFragment: '{"target":"B"}' };
                yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "db" };
              }
              yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
              return;
            }
            if (req.runId === `r9-1-${mode}-main` && s === 2) {
              // Step 2 runs on the SAME run with `maxConcurrentTools: 1` to prove B's execution slot was freed!
              yield { type: "turn_start", frameSeq: 1 };
              yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "dc_same", name: "ext_probe" };
              yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "dc_same", argsFragment: '{"target":"C_same_run"}' };
              yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "dc_same" };
              yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
              return;
            }
            if ((req.runId.endsWith("-pb") || req.runId.endsWith("-pc")) && s === 1) {
              const tgt = req.runId.endsWith("-pb") ? "B" : "C";
              yield { type: "turn_start", frameSeq: 1 };
              yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: `p_${tgt}`, name: "ext_probe" };
              yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: `p_${tgt}`, argsFragment: `{"target":"${tgt}"}` };
              yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: `p_${tgt}` };
              yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
              return;
            }
            yield { type: "turn_start", frameSeq: 1 };
            yield { type: "text_delta", frameSeq: 2, text: "done" };
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
          },
        },
      });

      const hMain = await eng.open(
        `r9-1-${mode}-main`,
        {
          target: DEFAULT_TARGET,
          input: mode,
          tools: [extTool, probeTool],
          governance: { policyGate: gate },
          ...(isNested ? { toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: gate }) } : {}),
        },
        `in-r9-1-${mode}`,
      );
      await bInvokedP;
      const termMain = await hMain.waitForTerminal();
      const snapMain = await hMain.getSnapshot();

      // 1. Run and tool settlement MUST fail closed as `uncertain` with `res:B` in `unconfirmedEffects`.
      expect(termMain.status).toBe("uncertain");
      const unconfB = termMain.unconfirmedEffects.find((u) => u.targetResources.includes("res:B"));
      expect(unconfB).toBeDefined();
      if (isNested) {
        expect(
          snapMain?.facts.some(
            (f) => f.type === "tool_settled" && f.settlement.toolName === "ext_writer" && f.settlement.status === "uncertain",
          ),
        ).toBe(true);
      } else {
        expect(termMain.settlements[0]?.status).toBe("uncertain");
      }
      // Step 2 inside the SAME run with `maxConcurrentTools: 1` succeeded on unrelated `res:C_same_run`!
      expect(events).toEqual(["probe:C_same_run"]);

      // 2. For after-grace modes, let the late Promise reject NOW and verify lock STILL stays held!
      if (isAfterGrace) {
        releaseLateReject();
        await new Promise((r) => setTimeout(r, 20));
      }

      // 3. Concurrent write on B's OWN resource `res:B` MUST stay blocked while unrelated `res:C` completes immediately!
      const hProbeB = await eng.open(
        `r9-1-${mode}-pb`,
        { target: DEFAULT_TARGET, input: "pb", tools: [probeTool], governance: { policyGate: gate } },
        `in-pb-${mode}`,
      );
      const hProbeC = await eng.open(
        `r9-1-${mode}-pc`,
        { target: DEFAULT_TARGET, input: "pc", tools: [probeTool], governance: { policyGate: gate } },
        `in-pc-${mode}`,
      );
      expect((await hProbeC.waitForTerminal()).status).toBe("completed");
      await new Promise((r) => setTimeout(r, 25));
      expect(events).toEqual(["probe:C_same_run", "probe:C"]);

      // 4. Verified termination proof for B unlocks `res:B` immediately!
      await eng.submit(hMain, `cmd-proof-b-${mode}`, {
        type: "writer_termination_proof",
        callKey: unconfB!.callKey,
        jobId: `job-b-${mode}`,
        evidence: "verified-b-stopped",
      });
      expect((await hProbeB.waitForTerminal()).status).toBe("completed");
      expect(events).toEqual(["probe:C_same_run", "probe:C", "probe:B"]);
    };

    await runSingleLostReceipt("direct_before_grace");
    await runSingleLostReceipt("nested_before_grace");
    await runSingleLostReceipt("direct_after_grace");
    await runSingleLostReceipt("nested_after_grace");

    // Positive & two-axis controls on structured `ThrownToolExecutionEvidence` and `ToolCompletedOutcome`:
    for (const ctrl of [
      "effect_not_started",
      "clean_failure_stopped",
      "completed_is_error",
      "stopped_only_two_axis",
      "clean_without_stop_fails_closed",
    ] as const) {
      const locksC = new ResourceLockCoordinator();
      const evC: string[] = [];
      const stepsC = new Map<string, number>();
      const ctrlTool: EngineToolSpec = {
        name: "ctrl_writer",
        schema: { type: "object", properties: {} },
        effectClass: "external",
        conflictDomain: "remote",
        resolveResources: () => ["res:ctrl"],
        async execute() {
          if (ctrl === "effect_not_started") {
            throw Object.assign(new Error("pre_connect_invalid"), {
              effectNotStarted: true,
              writerStopped: true,
              noExternalJob: true,
            });
          }
          if (ctrl === "clean_failure_stopped") {
            throw Object.assign(new Error("clean_rollback"), { effectFailedCleanly: true, writerStopped: true });
          }
          if (ctrl === "completed_is_error") {
            return { kind: "completed", content: "validation_error", isError: true };
          }
          if (ctrl === "stopped_only_two_axis") {
            throw Object.assign(new Error("killed_mid_write"), { writerStopped: true });
          }
          // `effectFailedCleanly: true` WITHOUT `writerStopped`/`finalCommitEpochFenced` MUST fail closed!
          throw Object.assign(new Error("unverified_clean_claim"), { effectFailedCleanly: true });
        },
      };
      const probeCtrl: EngineToolSpec = {
        name: "ctrl_probe",
        schema: { type: "object", properties: {} },
        effectClass: "external",
        conflictDomain: "remote",
        resolveResources: () => ["res:ctrl"],
        async execute() {
          evC.push("probe:ctrl");
          return "ok";
        },
      };
      const engC = createAgentEngine({
        lockCoordinator: locksC,
        modelPort: {
          canContinue: () => false,
          async *stream(req) {
            const s = (stepsC.get(req.runId) ?? 0) + 1;
            stepsC.set(req.runId, s);
            if (req.runId.endsWith("-main") && s === 1) {
              yield { type: "turn_start", frameSeq: 1 };
              yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "c1", name: "ctrl_writer" };
              yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "c1", argsFragment: "{}" };
              yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "c1" };
              yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
              return;
            }
            if (req.runId.endsWith("-probe") && s === 1) {
              yield { type: "turn_start", frameSeq: 1 };
              yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "p1", name: "ctrl_probe" };
              yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "p1", argsFragment: "{}" };
              yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "p1" };
              yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
              return;
            }
            yield { type: "turn_start", frameSeq: 1 };
            yield { type: "text_delta", frameSeq: 2, text: "done" };
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
          },
        },
      });
      const hM = await engC.open(`r9-1-ctrl-${ctrl}-main`, { target: DEFAULT_TARGET, input: ctrl, tools: [ctrlTool] }, `in-${ctrl}`);
      const tM = await hM.waitForTerminal();
      const hP = await engC.open(`r9-1-ctrl-${ctrl}-probe`, { target: DEFAULT_TARGET, input: "p", tools: [probeCtrl] }, `in-p-${ctrl}`);

      if (ctrl === "effect_not_started") {
        expect(tM.status).toBe("completed");
        expect(tM.settlements[0]?.status).toBe("error");
        expect(tM.settlements[0]?.notStartedReason).toBe("dispatch_failed");
        expect(tM.unconfirmedEffects).toEqual([]);
        expect((await hP.waitForTerminal()).status).toBe("completed");
        expect(evC).toEqual(["probe:ctrl"]);
      } else if (ctrl === "clean_failure_stopped" || ctrl === "completed_is_error") {
        expect(tM.status).toBe("completed");
        expect(tM.settlements[0]?.status).toBe("error");
        expect(tM.unconfirmedEffects).toEqual([]);
        expect((await hP.waitForTerminal()).status).toBe("completed");
        expect(evC).toEqual(["probe:ctrl"]);
      } else if (ctrl === "stopped_only_two_axis") {
        // Two-axis separation: historical effect is `uncertain` (`unconfirmedEffects` non-empty),
        // while `writerStopped: true` releases `res:ctrl` immediately!
        expect(tM.status).toBe("uncertain");
        expect(tM.settlements[0]?.status).toBe("uncertain");
        expect(tM.unconfirmedEffects.length).toBe(1);
        expect((await hP.waitForTerminal()).status).toBe("completed");
        expect(evC).toEqual(["probe:ctrl"]);
      } else {
        // `effectFailedCleanly: true` without `writerStopped` fails closed & retains lock until proof!
        expect(tM.status).toBe("uncertain");
        expect(tM.settlements[0]?.status).toBe("uncertain");
        expect(tM.unconfirmedEffects.length).toBe(1);
        await new Promise((r) => setTimeout(r, 20));
        expect(evC).toEqual([]);
        await engC.submit(hM, "cmd-unverified-clean-proof", {
          type: "writer_termination_proof",
          callKey: tM.unconfirmedEffects[0]!.callKey,
          evidence: "verified-stopped",
        });
        expect((await hP.waitForTerminal()).status).toBe("completed");
        expect(evC).toEqual(["probe:ctrl"]);
      }
    }
  });

  it("R9-#2: writer proof and lifecycle fact merging is strictly commutative across all arrival orders without replay and fails closed on colliding or conflicting jobIds", async () => {
    type ArrivalOrder = "bare_throw_ckb" | "bare_ckb_throw" | "ckb_bare_throw";
    const runOrder = async (order: ArrivalOrder, jobIdB: "2" | "1") => {
      const locks = new ResourceLockCoordinator();
      const events: string[] = [];
      let ckB = "";
      let aAccepted!: () => void;
      const aAcceptedP = new Promise<void>((r) => {
        aAccepted = r;
      });
      let bStarted!: () => void;
      const bStartedP = new Promise<void>((r) => {
        bStarted = r;
      });
      let releaseB!: () => void;
      const releaseBP = new Promise<void>((r) => {
        releaseB = r;
      });

      const worker: EngineToolSpec = {
        name: "comm_writer",
        schema: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
        effectClass: "stateful_local",
        conflictDomain: "fs",
        resolveResources: (a) => [`res:${String(a["target"])}`],
        async execute(a, ctx) {
          if (a["target"] === "A") {
            await bStartedP;
            aAccepted();
            return {
              kind: "accepted",
              jobId: "1",
              ownerEpoch: ctx.writerEpoch,
              targetResources: ["res:A"],
              deadlineMs: Date.now() + 60_000,
            };
          }
          ckB = ctx.callKey;
          bStarted();
          await releaseBP;
          throw new Error("lost_receipt_b");
        },
      };
      const probe: EngineToolSpec = {
        name: "comm_probe",
        schema: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
        effectClass: "stateful_local",
        conflictDomain: "fs",
        resolveResources: (a) => [`res:${String(a["target"])}`],
        async execute(a) {
          events.push(`probe:${String(a["target"])}`);
          return "ok";
        },
      };
      const steps = new Map<string, number>();
      const eng = createAgentEngine({
        lockCoordinator: locks,
        modelPort: {
          canContinue: () => false,
          async *stream(req) {
            const s = (steps.get(req.runId) ?? 0) + 1;
            steps.set(req.runId, s);
            if (req.runId.endsWith("-main") && s === 1) {
              yield { type: "turn_start", frameSeq: 1 };
              yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "ca", name: "comm_writer" };
              yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "ca", argsFragment: '{"target":"A"}' };
              yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "ca" };
              yield { type: "tool_call_start", frameSeq: 5, sourceIndex: 1, providerCallId: "cb", name: "comm_writer" };
              yield { type: "tool_call_delta", frameSeq: 6, sourceIndex: 1, providerCallId: "cb", argsFragment: '{"target":"B"}' };
              yield { type: "tool_call_end", frameSeq: 7, sourceIndex: 1, providerCallId: "cb" };
              yield { type: "turn_end", frameSeq: 8, stopReason: "tool_use" };
              return;
            }
            if ((req.runId.endsWith("-pa") || req.runId.endsWith("-pb")) && s === 1) {
              const tgt = req.runId.endsWith("-pa") ? "A" : "B";
              yield { type: "turn_start", frameSeq: 1 };
              yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: `p_${tgt}`, name: "comm_probe" };
              yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: `p_${tgt}`, argsFragment: `{"target":"${tgt}"}` };
              yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: `p_${tgt}` };
              yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
              return;
            }
            yield { type: "turn_start", frameSeq: 1 };
            yield { type: "text_delta", frameSeq: 2, text: "done" };
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
          },
        },
      });

      const runPrefix = `r9-2-${order}-j${jobIdB}`;
      const hMain = await eng.open(`${runPrefix}-main`, { target: DEFAULT_TARGET, input: runPrefix, tools: [worker] }, `in-${runPrefix}`);
      await Promise.all([aAcceptedP, bStartedP]);
      const hProbeA = await eng.open(`${runPrefix}-pa`, { target: DEFAULT_TARGET, input: "pa", tools: [probe] }, `in-pa-${runPrefix}`);
      const hProbeB = await eng.open(`${runPrefix}-pb`, { target: DEFAULT_TARGET, input: "pb", tools: [probe] }, `in-pb-${runPrefix}`);

      const bareCmd = { type: "writer_termination_proof" as const, callKey: "", jobId: "1", evidence: "bare-1" };
      const ckbCmd = { type: "writer_termination_proof" as const, callKey: ckB, jobId: jobIdB, evidence: `ckb-${jobIdB}` };

      if (order === "bare_throw_ckb") {
        await eng.submit(hMain, `bare-${runPrefix}`, bareCmd);
        releaseB();
        await hMain.waitForTerminal();
        await new Promise((r) => setTimeout(r, 20));
        expect(events).toEqual([]);
        await eng.submit(hMain, `ckb-${runPrefix}`, ckbCmd);
      } else if (order === "bare_ckb_throw") {
        await eng.submit(hMain, `bare-${runPrefix}`, bareCmd);
        await eng.submit(hMain, `ckb-${runPrefix}`, ckbCmd);
        await new Promise((r) => setTimeout(r, 20));
        // While B is still `in_flight`, neither lock is prematurely released!
        expect(events).toEqual([]);
        releaseB();
        await hMain.waitForTerminal();
      } else {
        await eng.submit(hMain, `ckb-${runPrefix}`, ckbCmd);
        await eng.submit(hMain, `bare-${runPrefix}`, bareCmd);
        await new Promise((r) => setTimeout(r, 20));
        expect(events).toEqual([]);
        releaseB();
        await hMain.waitForTerminal();
      }

      const termMain = await hMain.waitForTerminal();
      expect(termMain.status).toBe("uncertain");
      const ckA = termMain.unconfirmedEffects.find((u) => u.targetResources.includes("res:A"))!.callKey;

      // In ALL 3 orders, B's own proof `(ckB, jobIdB)` unlocks `res:B` immediately!
      expect((await hProbeB.waitForTerminal()).status).toBe("completed");

      if (jobIdB === "2") {
        // Disjoint jobIdB="2": waiting writer on `res:A` MUST unlock IMMEDIATELY WITHOUT any bare-"1" replay!
        expect((await hProbeA.waitForTerminal()).status).toBe("completed");
        expect(events.sort()).toEqual(["probe:A", "probe:B"]);
        // Replaying the same bare-"1" commandId stays an idempotent no-op.
        const replayRec = await eng.submit(hMain, `bare-${runPrefix}`, bareCmd);
        expect(replayRec.status).toBe("consumed");
      } else {
        // Colliding jobIdB="1": `res:B` unlocked, `res:A` MUST stay blocked until explicit `(ckA, "1")`!
        await new Promise((r) => setTimeout(r, 25));
        expect(events).toEqual(["probe:B"]);
        await eng.submit(hMain, `cka-${runPrefix}`, {
          type: "writer_termination_proof",
          callKey: ckA,
          jobId: "1",
          evidence: "explicit-a",
        });
        expect((await hProbeA.waitForTerminal()).status).toBe("completed");
        expect(events).toEqual(["probe:B", "probe:A"]);
      }
    };

    for (const order of ["bare_throw_ckb", "bare_ckb_throw", "ckb_bare_throw"] as const) {
      await runOrder(order, "2");
      await runOrder(order, "1");
    }

    // Conflicting attested jobIds for `ckB` (`(ckB, "2")` + `(ckB, "3")`) MUST resolve `conflict`:
    // BOTH `res:B` and `res:A` (under bare `"1"`) stay blocked, while explicit `(ckA, "1")` still unlocks `res:A`!
    const locksConf = new ResourceLockCoordinator();
    const evConf: string[] = [];
    let ckBConf = "";
    let aAccConf!: () => void;
    const aAccConfP = new Promise<void>((r) => {
      aAccConf = r;
    });
    let bStartConf!: () => void;
    const bStartConfP = new Promise<void>((r) => {
      bStartConf = r;
    });
    let relBConf!: () => void;
    const relBConfP = new Promise<void>((r) => {
      relBConf = r;
    });
    const confWorker: EngineToolSpec = {
      name: "conf_w",
      schema: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
      effectClass: "stateful_local",
      conflictDomain: "fs",
      resolveResources: (a) => [`res:${String(a["target"])}`],
      async execute(a, ctx) {
        if (a["target"] === "A") {
          await bStartConfP;
          aAccConf();
          return { kind: "accepted", jobId: "1", ownerEpoch: ctx.writerEpoch, targetResources: ["res:A"], deadlineMs: Date.now() + 60_000 };
        }
        ckBConf = ctx.callKey;
        bStartConf();
        await relBConfP;
        throw new Error("lost_receipt_conf");
      },
    };
    const confProbe: EngineToolSpec = {
      name: "conf_p",
      schema: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
      effectClass: "stateful_local",
      conflictDomain: "fs",
      resolveResources: (a) => [`res:${String(a["target"])}`],
      async execute(a) {
        evConf.push(`probe:${String(a["target"])}`);
        return "ok";
      },
    };
    const stepsConf = new Map<string, number>();
    const engConf = createAgentEngine({
      lockCoordinator: locksConf,
      modelPort: {
        canContinue: () => false,
        async *stream(req) {
          const s = (stepsConf.get(req.runId) ?? 0) + 1;
          stepsConf.set(req.runId, s);
          if (req.runId === "r9-2-conf-main" && s === 1) {
            yield { type: "turn_start", frameSeq: 1 };
            yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "ca", name: "conf_w" };
            yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "ca", argsFragment: '{"target":"A"}' };
            yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "ca" };
            yield { type: "tool_call_start", frameSeq: 5, sourceIndex: 1, providerCallId: "cb", name: "conf_w" };
            yield { type: "tool_call_delta", frameSeq: 6, sourceIndex: 1, providerCallId: "cb", argsFragment: '{"target":"B"}' };
            yield { type: "tool_call_end", frameSeq: 7, sourceIndex: 1, providerCallId: "cb" };
            yield { type: "turn_end", frameSeq: 8, stopReason: "tool_use" };
            return;
          }
          if ((req.runId.endsWith("-pa") || req.runId.endsWith("-pb")) && s === 1) {
            const tgt = req.runId.endsWith("-pa") ? "A" : "B";
            yield { type: "turn_start", frameSeq: 1 };
            yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: `p_${tgt}`, name: "conf_p" };
            yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: `p_${tgt}`, argsFragment: `{"target":"${tgt}"}` };
            yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: `p_${tgt}` };
            yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
            return;
          }
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "text_delta", frameSeq: 2, text: "done" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
        },
      },
    });
    const hConf = await engConf.open("r9-2-conf-main", { target: DEFAULT_TARGET, input: "conf", tools: [confWorker] }, "in-conf");
    await Promise.all([aAccConfP, bStartConfP]);
    const hConfA = await engConf.open("r9-2-conf-pa", { target: DEFAULT_TARGET, input: "pa", tools: [confProbe] }, "in-confa");
    const hConfB = await engConf.open("r9-2-conf-pb", { target: DEFAULT_TARGET, input: "pb", tools: [confProbe] }, "in-confb");
    await engConf.submit(hConf, "conf-ckb-2", { type: "writer_termination_proof", callKey: ckBConf, jobId: "2", evidence: "j2" });
    await engConf.submit(hConf, "conf-ckb-3", { type: "writer_termination_proof", callKey: ckBConf, jobId: "3", evidence: "j3" });
    await engConf.submit(hConf, "conf-bare-1", { type: "writer_termination_proof", callKey: "", jobId: "1", evidence: "bare-1" });
    relBConf();
    const tConf = await hConf.waitForTerminal();
    await new Promise((r) => setTimeout(r, 25));
    expect(evConf).toEqual([]);
    const ckAConf = tConf.unconfirmedEffects.find((u) => u.targetResources.includes("res:A"))!.callKey;
    await engConf.submit(hConf, "conf-cka-1", { type: "writer_termination_proof", callKey: ckAConf, jobId: "1", evidence: "explicit-a" });
    expect((await hConfA.waitForTerminal()).status).toBe("completed");
    await new Promise((r) => setTimeout(r, 20));
    // `res:A` unlocked by explicit `(ckA, "1")`, while conflicted `res:B` remains locked!
    expect(evConf).toEqual(["probe:A"]);
    // Cancel pending `hConfB` so no dangling lock wait lingers.
    await engConf.submit(hConfB, "conf-cancel-b", { type: "cancel", reason: "cleanup" });
    expect((await hConfB.waitForTerminal()).status).toBe("cancelled");
  });

  it("R10: enforces strict 3-axis orthogonality (effectOutcome / writerLiveness / jobIdOwnership) across direct, nested, and late post-timeout throws plus durable-journal Accepted lock retention", async () => {
    type ExecPath = "direct" | "nested" | "late_timeout";

    // Helper: runs peer A (`Accepted(jobId: "1")` on `res:A`) + peer B (throwing custom evidence on `res:B`)
    // across direct, nested CodeMode (`run_tool_batch`), and late post-timeout rejection paths.
    const runAxisCase = async (opts: {
      readonly id: string;
      readonly execPath: ExecPath;
      readonly buildBError: () => Error;
      readonly bareBeforeBSettles: boolean;
      readonly uncertainB?: "live" | "stopped";
    }, inflightBatch = false) => {
      const locks = new ResourceLockCoordinator();
      const events: string[] = [];
      const serialBatch = opts.execPath === "nested" && !inflightBatch;
      const starts: { target: string; callKey: string }[] = [];
      let ckB = "";
      let aAccepted!: () => void;
      const aAcceptedP = new Promise<void>((r) => {
        aAccepted = r;
      });
      let bStarted!: () => void;
      const bStartedP = new Promise<void>((r) => {
        bStarted = r;
      });
      let releaseB!: () => void;
      const releaseBP = new Promise<void>((r) => {
        releaseB = r;
      });

      const worker: EngineToolSpec = {
        name: "axis_w",
        schema: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
        effectClass: "stateful_local",
        conflictDomain: "fs",
        ...(opts.execPath === "late_timeout" ? { timeoutMs: 15 } : {}),
        resolveResources: (a) => [`res:${String(a["target"])}`],
        async execute(a, ctx) {
          starts.push({ target: String(a["target"]), callKey: ctx.callKey });
          if (a["target"] === "A") {
            if (!serialBatch) {
              await bStartedP;
            }
            aAccepted();
            return {
              kind: "accepted",
              jobId: "1",
              ownerEpoch: ctx.writerEpoch,
              targetResources: ["res:A"],
              deadlineMs: Date.now() + 60_000,
            };
          }
          ckB = ctx.callKey;
          bStarted();
          await releaseBP;
          throw opts.buildBError();
        },
      };
      const probe: EngineToolSpec = {
        name: "axis_p",
        schema: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
        effectClass: "stateful_local",
        conflictDomain: "fs",
        resolveResources: (a) => [`res:${String(a["target"])}`],
        async execute(a) {
          events.push(`probe:${String(a["target"])}`);
          return "ok";
        },
      };
      const gate = new DefaultPolicyGate({ allowedTools: ["axis_w", "axis_p", "run_tool_batch"] });
      const steps = new Map<string, number>();
      const eng = createAgentEngine({
        lockCoordinator: locks,
        modelPort: {
          canContinue: () => false,
          async *stream(req) {
            const s = (steps.get(req.runId) ?? 0) + 1;
            steps.set(req.runId, s);
            if (req.runId === `${opts.id}-main` && s === 1) {
              yield { type: "turn_start", frameSeq: 1 };
              if (inflightBatch) {
                yield* nestedJobPeers("axis_w");
              } else if (serialBatch) {
                yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "nb", name: "run_tool_batch" };
                yield {
                  type: "tool_call_delta",
                  frameSeq: 3,
                  sourceIndex: 0,
                  providerCallId: "nb",
                  argsFragment: '{"calls":[{"name":"axis_w","args":{"target":"B"}},{"name":"axis_w","args":{"target":"A"}}]}',
                };
                yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "nb" };
              } else {
                yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "ca", name: "axis_w" };
                yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "ca", argsFragment: '{"target":"A"}' };
                yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "ca" };
                yield { type: "tool_call_start", frameSeq: 5, sourceIndex: 1, providerCallId: "cb", name: "axis_w" };
                yield { type: "tool_call_delta", frameSeq: 6, sourceIndex: 1, providerCallId: "cb", argsFragment: '{"target":"B"}' };
                yield { type: "tool_call_end", frameSeq: 7, sourceIndex: 1, providerCallId: "cb" };
              }
              yield { type: "turn_end", frameSeq: 8, stopReason: "tool_use" };
              return;
            }
            if ((req.runId.endsWith("-pa") || req.runId.endsWith("-pb")) && s === 1) {
              const tgt = req.runId.endsWith("-pa") ? "A" : "B";
              yield { type: "turn_start", frameSeq: 1 };
              yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: `p_${tgt}`, name: "axis_p" };
              yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: `p_${tgt}`, argsFragment: `{"target":"${tgt}"}` };
              yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: `p_${tgt}` };
              yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
              return;
            }
            yield { type: "turn_start", frameSeq: 1 };
            yield { type: "text_delta", frameSeq: 2, text: "done" };
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
          },
        },
      });

      const hMain = await eng.open(
        `${opts.id}-main`,
        {
          target: DEFAULT_TARGET,
          input: opts.id,
          tools: [worker],
          governance: { policyGate: gate },
          ...(inflightBatch
            ? { toolVisibilityStrategy: concurrentJobBatches(gate) }
            : serialBatch
            ? { toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: gate }) }
            : {}),
        },
        `in-${opts.id}`,
      );
      if (serialBatch) {
        await bStartedP;
      } else {
        await Promise.all([aAcceptedP, bStartedP]);
      }
      if (opts.execPath === "late_timeout") {
        await hMain.waitForTerminal();
      }
      const hProbeB = await eng.open(
        `${opts.id}-pb`,
        { target: DEFAULT_TARGET, input: "pb", tools: [probe], governance: { policyGate: gate } },
        `in-pb-${opts.id}`,
      );
      let hProbeA =
        serialBatch
          ? undefined
          : await eng.open(
              `${opts.id}-pa`,
              { target: DEFAULT_TARGET, input: "pa", tools: [probe], governance: { policyGate: gate } },
              `in-pa-${opts.id}`,
            );

      if (opts.bareBeforeBSettles) {
        await eng.submit(hMain, `bare-${opts.id}`, {
          type: "writer_termination_proof",
          callKey: "",
          jobId: "1",
          evidence: "bare-1-while-b-inflight",
        });
        await new Promise((r) => setTimeout(r, 20));
        expect(events).toEqual([]);
      }

      releaseB();
      if (serialBatch && opts.uncertainB) {
        await checkNestedJobPairs(hMain, starts, "serial");
        if (opts.uncertainB === "live") {
          expect(events).toEqual([]);
          await eng.submit(hMain, `stop-b-${opts.id}`, {
            type: "writer_termination_proof", callKey: ckB, evidence: "local-writer-stopped",
          });
        }
        expect((await hProbeB.waitForTerminal()).status).toBe("completed");
        expect(events).toEqual(["probe:B"]);
        expect((await hMain.getSnapshot())?.terminal?.status).toBe("uncertain");
        return;
      }
      await aAcceptedP;
      const termMain = await hMain.waitForTerminal();
      if (inflightBatch) await checkNestedJobPairs(hMain, starts, "inflight");
      if (!hProbeA) {
        hProbeA = await eng.open(
          `${opts.id}-pa`,
          { target: DEFAULT_TARGET, input: "pa", tools: [probe], governance: { policyGate: gate } },
          `in-pa-${opts.id}`,
        );
      }
      const snapMain = await hMain.getSnapshot();
      const ckA = termMain.unconfirmedEffects.find((u) => u.targetResources.includes("res:A"))!.callKey;
      const bSettlementFact = snapMain?.facts.find(
        (f): f is Extract<FactEvent, { type: "tool_settled" }> =>
          f.type === "tool_settled" && f.settlement.callKey === ckB,
      );
      const bSettlement =
        opts.execPath === "nested"
          ? bSettlementFact?.settlement
          : termMain.settlements.find((s) => s.callKey === ckB);

      if (!opts.bareBeforeBSettles) {
        await eng.submit(hMain, `bare-${opts.id}`, {
          type: "writer_termination_proof",
          callKey: "",
          jobId: "1",
          evidence: "bare-1-after-b",
        });
      }

      return { eng, hMain, hProbeA, hProbeB, termMain, bSettlement, events, ckA, ckB };
    };

    const runDualAxisScenario = async (opts: Parameters<typeof runAxisCase>[0]) => {
      const needsPeers = opts.execPath === "nested" && opts.uncertainB !== undefined;
      if (needsPeers) await runAxisCase(opts);
      const pair = await runAxisCase(opts, needsPeers);
      if (!pair) throw new Error(`Both job peers must start in ${opts.id}.`);
      return pair;
    };

    // ─── R10-Gap1: `effectFailedCleanly:true, writerStopped:true` MUST NOT imply `noExternalJob:true`! ───
    for (const execPath of ["direct", "nested", "late_timeout"] as const) {
      // 1a. Omitted `noExternalJob` + disambiguation ("2" vs colliding "1"):
      for (const disambigJobId of ["2", "1"] as const) {
        const s = await runDualAxisScenario({
          id: `r10-g1-omit-${execPath}-j${disambigJobId}`,
          execPath,
          bareBeforeBSettles: false,
          buildBError: () =>
            Object.assign(new Error("clean_rollback_omitted_nojob"), {
              effectFailedCleanly: true,
              writerStopped: true,
            }),
        });
        expect(s.termMain.status).toBe("uncertain");
        if (execPath !== "late_timeout") {
          expect(s.bSettlement?.status).toBe("error");
          expect(s.termMain.unconfirmedEffects.some((u) => u.callKey === s.ckB)).toBe(false);
        }
        // B stopped -> `probe:B` unlocks immediately, while live A MUST STAY BLOCKED under bare `"1"`!
        expect((await s.hProbeB.waitForTerminal()).status).toBe("completed");
        await new Promise((r) => setTimeout(r, 25));
        expect(s.events).toEqual(["probe:B"]);

        // Disambiguate B's historical jobId ("2" promotes bare `"1"` to A; colliding `"1"` keeps A blocked until `(ckA, "1")`):
        await s.eng.submit(s.hMain, `disambig-${execPath}-${disambigJobId}`, {
          type: "writer_termination_proof",
          callKey: s.ckB,
          jobId: disambigJobId,
          evidence: `b-had-job-${disambigJobId}`,
        });
        if (disambigJobId === "2") {
          expect((await s.hProbeA.waitForTerminal()).status).toBe("completed");
          expect(s.events).toEqual(["probe:B", "probe:A"]);
        } else {
          await new Promise((r) => setTimeout(r, 25));
          expect(s.events).toEqual(["probe:B"]);
          await s.eng.submit(s.hMain, `cka-${execPath}-${disambigJobId}`, {
            type: "writer_termination_proof",
            callKey: s.ckA,
            jobId: "1",
            evidence: "explicit-a",
          });
          expect((await s.hProbeA.waitForTerminal()).status).toBe("completed");
          expect(s.events).toEqual(["probe:B", "probe:A"]);
        }
      }

      // 1b. Explicit `noExternalJob: false` -> B unlocks, A stays blocked under bare `"1"` until `(ckA, "1")`:
      const sFalse = await runDualAxisScenario({
        id: `r10-g1-false-${execPath}`,
        execPath,
        bareBeforeBSettles: false,
        buildBError: () =>
          Object.assign(new Error("clean_rollback_had_job"), {
            effectFailedCleanly: true,
            writerStopped: true,
            noExternalJob: false,
          }),
      });
      expect((await sFalse.hProbeB.waitForTerminal()).status).toBe("completed");
      await new Promise((r) => setTimeout(r, 25));
      expect(sFalse.events).toEqual(["probe:B"]);
      await sFalse.eng.submit(sFalse.hMain, `cka-false-${execPath}`, {
        type: "writer_termination_proof",
        callKey: sFalse.ckA,
        jobId: "1",
        evidence: "explicit-a",
      });
      expect((await sFalse.hProbeA.waitForTerminal()).status).toBe("completed");
      expect(sFalse.events).toEqual(["probe:B", "probe:A"]);

      // 1c. Explicit `noExternalJob: true` -> BOTH B AND A (via bare `"1"`) unlock immediately!
      const sTrue = await runDualAxisScenario({
        id: `r10-g1-true-${execPath}`,
        execPath,
        bareBeforeBSettles: false,
        buildBError: () =>
          Object.assign(new Error("clean_rollback_no_job"), {
            effectFailedCleanly: true,
            writerStopped: true,
            noExternalJob: true,
          }),
      });
      expect((await sTrue.hProbeB.waitForTerminal()).status).toBe("completed");
      expect((await sTrue.hProbeA.waitForTerminal()).status).toBe("completed");
      expect([...sTrue.events].sort()).toEqual(["probe:A", "probe:B"]);
    }

    // ─── R10-Gap2: `noExternalJob: true` WITHOUT `writerStopped` MUST unlock peer A via bare `"1"` while keeping `res:B` locked! ───
    for (const execPath of ["direct", "nested", "late_timeout"] as const) {
      const sNoStop = await runDualAxisScenario({
        id: `r10-g2-unstopped-${execPath}`,
        execPath,
        uncertainB: "live",
        bareBeforeBSettles: execPath === "late_timeout",
        buildBError: () => Object.assign(new Error("local_writer_still_live_no_job"), { noExternalJob: true }),
      });
      expect(sNoStop.termMain.status).toBe("uncertain");
      expect(sNoStop.bSettlement?.status).toBe("uncertain");
      expect(sNoStop.termMain.unconfirmedEffects.some((u) => u.callKey === sNoStop.ckB)).toBe(true);
      // Peer A MUST unlock immediately on bare `"1"`, while unstopped B keeps holding `res:B`!
      expect((await sNoStop.hProbeA.waitForTerminal()).status).toBe("completed");
      await new Promise((r) => setTimeout(r, 25));
      expect(sNoStop.events).toEqual(["probe:A"]);
      // Submitting stop proof for B (`callKey: ckB`) then unlocks `res:B`!
      await sNoStop.eng.submit(sNoStop.hMain, `stop-b-${execPath}`, {
        type: "writer_termination_proof",
        callKey: sNoStop.ckB,
        evidence: "local-writer-stopped",
      });
      expect((await sNoStop.hProbeB.waitForTerminal()).status).toBe("completed");
      expect(sNoStop.events).toEqual(["probe:A", "probe:B"]);

      // Control: `{ writerStopped: true, noExternalJob: true }` (still `uncertain` effect, but stopped + no job) -> BOTH unlock!
      const sStoppedCtrl = await runDualAxisScenario({
        id: `r10-g2-ctrl-${execPath}`,
        execPath,
        uncertainB: "stopped",
        bareBeforeBSettles: false,
        buildBError: () =>
          Object.assign(new Error("stopped_uncertain_no_job"), {
            writerStopped: true,
            noExternalJob: true,
          }),
      });
      expect(sStoppedCtrl.termMain.status).toBe("uncertain");
      expect(sStoppedCtrl.bSettlement?.status).toBe("uncertain");
      expect((await sStoppedCtrl.hProbeA.waitForTerminal()).status).toBe("completed");
      expect((await sStoppedCtrl.hProbeB.waitForTerminal()).status).toBe("completed");
      expect([...sStoppedCtrl.events].sort()).toEqual(["probe:A", "probe:B"]);
    }

    // ─── R10-Gap3 & R11: `effectNotStarted: true` strictly obeys zero cross-axis inference across direct, nested, and late post-timeout! ───
    // 3a. True never-started + stopped + noExternalJob (`{ effectNotStarted: true, writerStopped: true, noExternalJob: true }`)
    //     unregisters active holder and promotes bare `"1"` for BOTH before-grace and late-after-grace!
    for (const execPath of ["direct", "nested", "late_timeout"] as const) {
      for (const bareBefore of [true, false] as const) {
        const sNotStarted = await runDualAxisScenario({
          id: `r10-g3-${execPath}-pre${String(bareBefore)}`,
          execPath,
          bareBeforeBSettles: bareBefore,
          buildBError: () =>
            Object.assign(new Error("effect_never_started"), {
              effectNotStarted: true,
              writerStopped: true,
              noExternalJob: true,
            }),
        });
        expect(sNotStarted.termMain.status).toBe("uncertain");
        if (execPath !== "late_timeout") {
          expect(sNotStarted.bSettlement?.status).toBe("error");
          expect(sNotStarted.bSettlement?.notStartedReason).toBe("dispatch_failed");
          expect(sNotStarted.termMain.unconfirmedEffects.some((u) => u.callKey === sNotStarted.ckB)).toBe(false);
        }
        expect((await sNotStarted.hProbeB.waitForTerminal()).status).toBe("completed");
        expect((await sNotStarted.hProbeA.waitForTerminal()).status).toBe("completed");
        expect([...sNotStarted.events].sort()).toEqual(["probe:A", "probe:B"]);
      }

      // 3b (R11 Fixture 2): `{ effectNotStarted: true, writerStopped: true }` OMITTING `noExternalJob`:
      //     releases `res:B` & settles B cleanly (before grace), while preserving jobId ambiguity so bare `"1"` MUST NOT unlock live A!
      const sOmitNoJob = await runDualAxisScenario({
        id: `r11-ens-omit-nj-${execPath}`,
        execPath,
        bareBeforeBSettles: false,
        buildBError: () =>
          Object.assign(new Error("cancelled_before_write_unknown_job"), {
            effectNotStarted: true,
            writerStopped: true,
          }),
      });
      if (execPath !== "late_timeout") {
        expect(sOmitNoJob.bSettlement?.status).toBe("error");
        expect(sOmitNoJob.bSettlement?.notStartedReason).toBe("dispatch_failed");
        expect(sOmitNoJob.termMain.unconfirmedEffects.some((u) => u.callKey === sOmitNoJob.ckB)).toBe(false);
      }
      expect((await sOmitNoJob.hProbeB.waitForTerminal()).status).toBe("completed");
      await new Promise((r) => setTimeout(r, 25));
      expect(sOmitNoJob.events).toEqual(["probe:B"]);
      await sOmitNoJob.eng.submit(sOmitNoJob.hMain, `r11-cka-${execPath}`, {
        type: "writer_termination_proof",
        callKey: sOmitNoJob.ckA,
        jobId: "1",
        evidence: "explicit-a",
      });
      expect((await sOmitNoJob.hProbeA.waitForTerminal()).status).toBe("completed");
      expect(sOmitNoJob.events).toEqual(["probe:B", "probe:A"]);
    }

    // 3c (R11 Fixture 1): Queued local edit NOT YET WRITING `{ effectNotStarted: true, writerStopped: false, noExternalJob: false }`
    //     across direct, nested, AND late post-timeout MUST settle `uncertain` AND RETAIN target lock so a new edit
    //     waits until the queued edit stops (final stored value MUST be `"NEW_EDIT"`, NEVER overwritten by `"OLD_QUEUED_EDIT"`)!
    for (const execPath of ["direct", "nested", "late_timeout"] as const) {
      const qLocks = new ResourceLockCoordinator();
      const qOrder: string[] = [];
      let finalStoredValue = "INIT";
      let releaseQueuedLateThrow!: () => void;
      const releaseQueuedLateThrowP = new Promise<void>((r) => {
        releaseQueuedLateThrow = r;
      });
      let oldQueuedFinished!: () => void;
      const oldQueuedFinishedP = new Promise<void>((r) => {
        oldQueuedFinished = r;
      });
      let runOldQueuedWrite!: () => void;
      const runOldQueuedWriteP = new Promise<void>((r) => {
        runOldQueuedWrite = r;
      });

      const queuedEditTool: EngineToolSpec = {
        name: "queued_edit",
        schema: { type: "object", properties: {} },
        effectClass: "stateful_local",
        conflictDomain: "fs",
        ...(execPath === "late_timeout" ? { timeoutMs: 15 } : {}),
        resolveResources: () => ["res:doc"],
        async execute() {
          // Simulates local queue having accepted old edit (not yet started writing -> will write when triggered).
          void runOldQueuedWriteP.then(() => {
            qOrder.push("old_edit_write");
            finalStoredValue = "OLD_QUEUED_EDIT";
            oldQueuedFinished();
          });
          if (execPath === "late_timeout") {
            await releaseQueuedLateThrowP;
          }
          throw Object.assign(new Error("queued_not_yet_writing"), {
            effectNotStarted: true,
            writerStopped: false,
            noExternalJob: false,
          });
        },
      };
      const newEditTool: EngineToolSpec = {
        name: "new_edit",
        schema: { type: "object", properties: {} },
        effectClass: "stateful_local",
        conflictDomain: "fs",
        resolveResources: () => ["res:doc"],
        async execute() {
          qOrder.push("new_edit_write");
          finalStoredValue = "NEW_EDIT";
          return "ok";
        },
      };
      const qGate = new DefaultPolicyGate({ allowedTools: ["queued_edit", "new_edit", "run_tool_batch"] });
      const qSteps = new Map<string, number>();
      const qEng = createAgentEngine({
        lockCoordinator: qLocks,
        modelPort: {
          canContinue: () => false,
          async *stream(req) {
            const s = (qSteps.get(req.runId) ?? 0) + 1;
            qSteps.set(req.runId, s);
            if (req.runId === `r11-q-${execPath}-old` && s === 1) {
              yield { type: "turn_start", frameSeq: 1 };
              if (execPath === "nested") {
                yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "nq", name: "run_tool_batch" };
                yield {
                  type: "tool_call_delta",
                  frameSeq: 3,
                  sourceIndex: 0,
                  providerCallId: "nq",
                  argsFragment: '{"calls":[{"name":"queued_edit","args":{}}]}',
                };
                yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "nq" };
              } else {
                yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "dq", name: "queued_edit" };
                yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "dq", argsFragment: "{}" };
                yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "dq" };
              }
              yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
              return;
            }
            if (req.runId === `r11-q-${execPath}-new` && s === 1) {
              yield { type: "turn_start", frameSeq: 1 };
              yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "ne", name: "new_edit" };
              yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "ne", argsFragment: "{}" };
              yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "ne" };
              yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
              return;
            }
            yield { type: "turn_start", frameSeq: 1 };
            yield { type: "text_delta", frameSeq: 2, text: "done" };
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
          },
        },
      });

      const hOld = await qEng.open(
        `r11-q-${execPath}-old`,
        {
          target: DEFAULT_TARGET,
          input: "old",
          tools: [queuedEditTool],
          governance: { policyGate: qGate },
          ...(execPath === "nested"
            ? { toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: qGate }) }
            : {}),
        },
        `in-q-old-${execPath}`,
      );
      const tOld = await hOld.waitForTerminal();
      expect(tOld.status).toBe("uncertain");
      expect(tOld.unconfirmedEffects.length).toBe(1);
      if (execPath === "direct") {
        expect(tOld.settlements[0]?.status).toBe("uncertain");
      }
      if (execPath === "late_timeout") {
        releaseQueuedLateThrow();
        await new Promise((r) => setTimeout(r, 20));
      }

      // Launch new edit on `res:doc` -> MUST WAIT while queued old edit is unstopped!
      const hNew = await qEng.open(
        `r11-q-${execPath}-new`,
        { target: DEFAULT_TARGET, input: "new", tools: [newEditTool], governance: { policyGate: qGate } },
        `in-q-new-${execPath}`,
      );
      await new Promise((r) => setTimeout(r, 25));
      expect(qOrder).toEqual([]);
      expect(finalStoredValue).toBe("INIT");

      // Old queued edit runs & finishes FIRST, then host submits stop proof -> new edit runs AFTER and wins!
      runOldQueuedWrite();
      await oldQueuedFinishedP;
      expect(qOrder).toEqual(["old_edit_write"]);
      expect(finalStoredValue).toBe("OLD_QUEUED_EDIT");

      await qEng.submit(hOld, `r11-q-stop-${execPath}`, {
        type: "writer_termination_proof",
        callKey: tOld.unconfirmedEffects[0]!.callKey,
        evidence: "queued-old-edit-finished",
      });
      expect((await hNew.waitForTerminal()).status).toBe("completed");
      expect(qOrder).toEqual(["old_edit_write", "new_edit_write"]);
      expect(finalStoredValue).toBe("NEW_EDIT");
    }

    // A verified job outcome can advance the model while its unverified writer still holds the target.
    const baseDurJournal = new MemoryJournal();
    const durableJournal: JournalPort = {
      isDurable: true,
      listUnverifiedWritersInDomain: baseDurJournal.listUnverifiedWritersInDomain.bind(baseDurJournal),
      admitStart: baseDurJournal.admitStart.bind(baseDurJournal),
      openRun: (input) => baseDurJournal.openRun(input),
      append: (runId, expectedVersion, writerEpoch, entries) =>
        baseDurJournal.append(runId, expectedVersion, writerEpoch, entries),
      read: (runId, fromVersion) => baseDurJournal.read(runId, fromVersion),
      snapshot: (runId) => baseDurJournal.snapshot(runId),
    };
    const durLocks = new ResourceLockCoordinator();
    const durEvents: string[] = [];
    let settleDurJob!: () => void;
    const settleDurJobP = new Promise<void>((r) => {
      settleDurJob = r;
    });
    const durJobTool: EngineToolSpec = {
      name: "dur_job",
      schema: { type: "object", properties: {} },
      effectClass: "external",
      conflictDomain: "remote",
      resolveResources: () => ["res:durA"],
      execute: async (_a, ctx) => ({
        kind: "accepted",
        jobId: "dur-job-1",
        ownerEpoch: ctx.writerEpoch,
        targetResources: ["res:durA"],
        deadlineMs: Date.now() + 60_000,
        controlHandle: { onSettled: settleDurJobP },
      }),
    };
    const durProbe: EngineToolSpec = {
      name: "dur_probe",
      schema: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
      effectClass: "external",
      conflictDomain: "remote",
      resolveResources: (a) => [`res:${String(a["target"])}`],
      execute: async (a) => {
        durEvents.push(`probe:${String(a["target"])}`);
        return "ok";
      },
    };
    const durSteps = new Map<string, number>();
    const durEng = createAgentEngine({
      journal: durableJournal,
      lockCoordinator: durLocks,
      defaultLimits: { maxConcurrentTools: 1 },
      modelPort: {
        canContinue: () => false,
        async *stream(req) {
          const s = (durSteps.get(req.runId) ?? 0) + 1;
          durSteps.set(req.runId, s);
          if (req.runId === "r10-dur-main" && s === 1) {
            yield { type: "turn_start", frameSeq: 1 };
            yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "dj1", name: "dur_job" };
            yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "dj1", argsFragment: "{}" };
            yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "dj1" };
            yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
            return;
          }
          if (req.runId === "r10-dur-main" && s === 2) {
            yield { type: "turn_start", frameSeq: 1 };
            yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "dc1", name: "dur_probe" };
            yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "dc1", argsFragment: '{"target":"durC"}' };
            yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "dc1" };
            yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
            return;
          }
          if (req.runId === "r10-dur-pa" && s === 1) {
            yield { type: "turn_start", frameSeq: 1 };
            yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "da1", name: "dur_probe" };
            yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "da1", argsFragment: '{"target":"durA"}' };
            yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "da1" };
            yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
            return;
          }
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "text_delta", frameSeq: 2, text: "done" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
        },
      },
    });
    const hDur = await durEng.open("r10-dur-main", { target: DEFAULT_TARGET, input: "dur", tools: [durJobTool, durProbe] }, "in-dur");
    await vi.waitFor(async () => expect((await hDur.getSnapshot())?.parked).toBe(true));
    expect(durSteps.get("r10-dur-main")).toBe(1);
    await durEng.submit(hDur, "r10-job-result", {
      type: "external_job_result", jobId: "dur-job-1",
      outcome: { kind: "completed", content: "durable result" }, writerStopped: false,
    });
    const tDur = await hDur.waitForTerminal();
    expect(tDur.settlements[0]).toMatchObject({ status: "ok", content: [{ type: "text", text: "durable result" }] });
    const snapDur = await hDur.getSnapshot();
    expect(snapDur?.facts.some((f) => f.type === "run_parked" && f.reason === "awaiting_external_job" && f.requestIdOrJobId === "dur-job-1")).toBe(true);
    expect(durEvents).toEqual(["probe:durC"]);

    const hDurA = await durEng.open("r10-dur-pa", { target: DEFAULT_TARGET, input: "pa", tools: [durProbe] }, "in-dura");
    await new Promise((r) => setTimeout(r, 25));
    expect(durEvents).toEqual(["probe:durC"]);
    settleDurJob();
    expect((await hDurA.waitForTerminal()).status).toBe("completed");
    expect(durEvents).toEqual(["probe:durC", "probe:durA"]);
  }, 15_000);

  it("R12-#1: natural completion atomically checks inbox (steer & append_input), closes admission, and seals completed under one control lock (zero completed+unconsumedInputs TOCTOU)", async () => {
    // Test BOTH `append_input` and `steer` arriving right after step-1 assistant_turn commits,
    // immediately before natural completion acquires the run control lock!
    for (const kind of ["append_input", "steer"] as const) {
      const innerJournal = new MemoryJournal();
      let engineRef!: ReturnType<typeof createAgentEngine>;
      let injected = false;
      let submitPromise: Promise<unknown> | undefined;
      const interceptedJournal: JournalPort = {
        isDurable: false,
        admitStart: innerJournal.admitStart.bind(innerJournal),
      openRun: (i) => innerJournal.openRun(i),
        read: (r, v) => innerJournal.read(r, v),
        snapshot: (r) => innerJournal.snapshot(r),
        async append(runId, expectedVersion, writerEpoch, entries) {
          const res = await innerJournal.append(runId, expectedVersion, writerEpoch, entries);
          if (
            !injected && typeof runId === "string" &&
            entries.some((e) => e.kind === "canonical" && e.item.kind === "assistant_turn")
          ) {
            injected = true;
            // Race `submit(kind)` right inside the window after step-1 commit and before natural completion lock!
            submitPromise = engineRef.submit(runId, `cmd-race-${kind}`, {
              type: kind,
              parts: [{ type: "text", text: `RACED_${kind.toUpperCase()}` }],
            });
          }
          return res;
        },
      };

      const { port, requests } = makeScriptedModelPort([
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "text_delta", frameSeq: 2, text: "step1-done" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
        },
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "text_delta", frameSeq: 2, text: `step2-consumed-${kind}` };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
        },
      ]);

      engineRef = createAgentEngine({ modelPort: port, journal: interceptedJournal });
      const h = await engineRef.open(
        `r12-1-atomic-${kind}`,
        { target: DEFAULT_TARGET, input: "go" },
        `in-r12-1-${kind}`,
      );
      const term = await h.waitForTerminal();
      const raceReceipt = (await submitPromise) as { status: string; terminalSeq?: number };

      expect(term.status).toBe("completed");
      // Invariant: `status === "completed"` MUST NEVER have non-empty `unconsumedInputs[]`!
      expect(term.unconsumedInputs).toEqual([]);
      if (raceReceipt.status === "accepted_in_run") {
        // If admitted before close, it MUST have driven Step 2 and been consumed!
        expect(requests.length).toBe(2);
        expect(JSON.stringify(requests[1]?.messages)).toContain(`RACED_${kind.toUpperCase()}`);
        expect(term.finalOutputText).toBe(`step2-consumed-${kind}`);
        const replayed = await engineRef.submit(h, `cmd-race-${kind}`, {
          type: kind,
          parts: [{ type: "text", text: `RACED_${kind.toUpperCase()}` }],
        });
        expect(replayed.status).toBe("consumed");
      } else {
        // Otherwise it MUST have been rejected cleanly as `run_closed`!
        expect(raceReceipt.status).toBe("run_closed");
        expect(raceReceipt.terminalSeq).toBe(term.terminalSeq);
      }
    }
  });

  it("R12-#2: serialized commitJournal stamps authoritative FactEvent.version & RunTerminal.version with zero collisions/inversions, and MemoryJournal drops dead receipt methods", async () => {
    const inner = new MemoryJournal();
    // Dead unused duplicate receipt methods removed from MemoryJournal
    expect("getCommandReceipt" in inner).toBe(false);
    expect("recordCommandReceipt" in inner).toBe(false);

    // Add slight async jitter inside `append` so parallel pure_read dispatches and concurrent submits queue on commitTail!
    const jitterJournal: JournalPort = {
      isDurable: false,
      admitStart: inner.admitStart.bind(inner),
      openRun: (i) => inner.openRun(i),
      read: (r, v) => inner.read(r, v),
      snapshot: (r) => inner.snapshot(r),
      async append(runId, expectedVersion, writerEpoch, entries) {
        await new Promise((r) => setTimeout(r, 4));
        return inner.append(runId, expectedVersion, writerEpoch, entries);
      },
    };

    const readTool: EngineToolSpec = {
      name: "par_read",
      schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      effectClass: "pure_read",
      conflictDomain: "workspace",
      resolveResources: (a) => [`fs:path:r12-${String(a["id"])}`],
      execute: async (a) => {
        await new Promise((r) => setTimeout(r, 10));
        return `ok:${String(a["id"])}`;
      },
    };

    let engineRef!: ReturnType<typeof createAgentEngine>;
    const { port } = makeScriptedModelPort([
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        for (let i = 0; i < 3; i++) {
          yield { type: "tool_call_start", frameSeq: 2 + i * 3, sourceIndex: i, providerCallId: `pr_${i}`, name: "par_read" };
          yield { type: "tool_call_delta", frameSeq: 3 + i * 3, sourceIndex: i, providerCallId: `pr_${i}`, argsFragment: `{"id":"${i}"}` };
          yield { type: "tool_call_end", frameSeq: 4 + i * 3, sourceIndex: i, providerCallId: `pr_${i}` };
        }
        // Concurrently enqueue an append_input while the 3 parallel pure_read dispatches are committing!
        void engineRef.submit("r12-2-versions", "cmd-par-append", {
          type: "append_input",
          parts: [{ type: "text", text: "concurrent-append" }],
        });
        await new Promise((r) => setTimeout(r, 15));
        yield { type: "turn_end", frameSeq: 20, stopReason: "tool_use" };
      },
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, text: "done-v" };
        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
      },
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, text: "done-append" };
        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
      },
    ]);

    engineRef = createAgentEngine({ modelPort: port, journal: jitterJournal });
    const h = await engineRef.open(
      "r12-2-versions",
      { target: DEFAULT_TARGET, input: "go", tools: [readTool] },
      "in-r12-2",
    );
    const term = await h.waitForTerminal();
    expect(term.status).toBe("completed");

    const records = await jitterJournal.read("r12-2-versions", 0);
    const snap = await jitterJournal.snapshot("r12-2-versions");
    expect(records.length).toBeGreaterThan(5);

    let prevFactVer = 0;
    for (const rec of records) {
      if (rec.entry.kind === "fact") {
        expect(rec.entry.event.version).toBe(rec.version);
        expect(rec.entry.event.version).toBeGreaterThan(prevFactVer);
        prevFactVer = rec.entry.event.version;
        if (rec.entry.event.type === "run_terminal") {
          expect(rec.entry.event.terminal.version).toBe(rec.version);
          expect(term.version).toBe(rec.version);
        }
      }
    }
    expect(snap?.version).toBe(records[records.length - 1]!.version);
    expect(snap?.terminal?.version).toBe(snap?.version);
    expect(term.version).toBe(snap?.version);
  });

  it("R12-#3: resourceKeysOverlap handles both canonical domain:<d>:* and defensive two-segment <d>:* wildcards without false positives on fs: keys", () => {
    expect(resourceKeysOverlap("domain:workspace:*", "fs:id:1:2")).toBe(true);
    expect(resourceKeysOverlap("fs:id:1:2", "domain:workspace:*")).toBe(true);
    expect(resourceKeysOverlap("workspace:*", "fs:id:1:2")).toBe(true);
    expect(resourceKeysOverlap("fs:entry:1:2:file.ts", "workspace:*")).toBe(true);
    expect(resourceKeysOverlap("workspace:*", "domain:workspace:*")).toBe(true);
    expect(resourceKeysOverlap("domain:skill-catalog:*", "skill-catalog:item-1")).toBe(true);
    expect(resourceKeysOverlap("domain:skill-catalog:*", "fs:id:1:2")).toBe(false);
    expect(resourceKeysOverlap("fs:entry:1:2:weird:*", "fs:id:1:2")).toBe(false);
  });

  it("R12-#4: enforces cross-slot providerCallId bijection poisoning, aborts waiting siblings on durability_required, and preserves reauthorizeOnAcquire terminateAfterCall", async () => {
    // 4a-1: Cross-slot duplicate providerCallId via onToolCallDelta/onToolCallEnd WITHOUT onToolCallStart
    // MUST throw protocol_conflict AND poison original slot 0 so it NEVER dispatches on finalizeStep(true)!
    let slot0WriteCount = 0;
    const writeSpec: EngineToolSpec = {
      name: "w_dup",
      schema: { type: "object", properties: { v: { type: "number" } }, required: ["v"] },
      effectClass: "stateful_local",
      conflictDomain: "fs",
      resolveResources: () => ["res:dup"],
      execute: async () => {
        slot0WriteCount += 1;
        return "written";
      },
    };
    const schedDup = new CausalToolScheduler({
      admitStart: (_request, begin) => begin(),
      runId: "r12-4a",
      attemptId: "att-1",
      writerEpoch: 1,
      isDurableJournal: false,
      catalogByName: new Map([["w_dup", writeSpec]]),
      policyGate: new DefaultPolicyGate({ allowedTools: ["w_dup"] }),
      lockCoordinator: new ResourceLockCoordinator(),
      slotLimiter: new ExecutionSlotLimiter(4),
      abortSignal: new AbortController().signal,
      nextSeq: (() => {
        let s = 0;
        return () => ++s;
      })(),
    });
    schedDup.onToolCallStart(0, "dup_id", "w_dup");
    schedDup.onToolCallDelta(0, "dup_id", '{"v":1}');
    await schedDup.onToolCallEnd(0, "dup_id");
    expect(() => schedDup.onToolCallDelta(1, "dup_id", '{"v":2}')).toThrow(/protocol_conflict/);
    await expect(schedDup.onToolCallEnd(1, "dup_id")).rejects.toThrow(/protocol_conflict/);
    const dupOutcome = await schedDup.finalizeStep(true);
    expect(slot0WriteCount).toBe(0);
    expect(dupOutcome.settlements.some((s) => s.notStartedReason === "protocol_conflict")).toBe(true);

    // 4a-2: Already-launched pure_read callKey closed again with conflicting args MUST throw protocol_conflict (never silently swallow)!
    const readSpec4a: EngineToolSpec = {
      name: "r_dup",
      schema: { type: "object", properties: { v: { type: "number" } }, required: ["v"] },
      effectClass: "pure_read",
      conflictDomain: "fs",
      resolveResources: () => ["res:rdup"],
      execute: async () => "ok",
    };
    const schedLaunched = new CausalToolScheduler({
      admitStart: (_request, begin) => begin(),
      runId: "r12-4a2",
      attemptId: "att-2",
      writerEpoch: 1,
      isDurableJournal: false,
      catalogByName: new Map([["r_dup", readSpec4a]]),
      policyGate: new DefaultPolicyGate({ allowedTools: ["r_dup"] }),
      lockCoordinator: new ResourceLockCoordinator(),
      slotLimiter: new ExecutionSlotLimiter(4),
      abortSignal: new AbortController().signal,
      nextSeq: (() => {
        let s = 0;
        return () => ++s;
      })(),
    });
    schedLaunched.onToolCallStart(0, "rd_1", "r_dup");
    schedLaunched.onToolCallDelta(0, "rd_1", '{"v":1}');
    await schedLaunched.onToolCallEnd(0, "rd_1");
    // Conflicting cross-slot reuse after slot 0 launched MUST throw protocol_conflict!
    await expect(schedLaunched.onToolCallEnd(1, "rd_1")).rejects.toThrow(/protocol_conflict/);
    await schedLaunched.finalizeStep(false);

    // 4b: Mixed batch [ordinaryWrite A waiting on lockCoordinator, durableWrite B triggering durability_required]
    // MUST abort A BEFORE execution with zero side effects and `notStartedReason: "durability_required"`!
    const sharedLocks4b = new ResourceLockCoordinator();
    const externalLease = await sharedLocks4b.acquire(["res:a_wait"], "write");
    let ordinaryWriteCount = 0;
    let durableWriteCount = 0;
    const ordinaryTool: EngineToolSpec = {
      name: "ord_write",
      schema: { type: "object", properties: {} },
      effectClass: "stateful_local",
      conflictDomain: "workspace",
      resolveResources: () => ["res:a_wait"],
      execute: async () => {
        ordinaryWriteCount += 1;
        return "wrote";
      },
    };
    const durableTool: EngineToolSpec = {
      name: "dur_write",
      schema: { type: "object", properties: {} },
      effectClass: "external",
      conflictDomain: "remote",
      durabilityRequirement: "durable_journal_required",
      resolveResources: () => ["res:b_dur"],
      execute: async () => {
        durableWriteCount += 1;
        return "dur";
      },
    };
    const delayedDurGate: PolicyGate = {
      async authorize(req) {
        if (req.toolName === "dur_write") {
          await new Promise((r) => setTimeout(r, 15));
        }
        return { decision: "allow", policyRev: "p1" };
      },
    };
    const { port: port4b } = makeScriptedModelPort([
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "ord0", name: "ord_write" };
        yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "ord0", argsFragment: "{}" };
        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "ord0" };
        yield { type: "tool_call_start", frameSeq: 5, sourceIndex: 1, providerCallId: "dur1", name: "dur_write" };
        yield { type: "tool_call_delta", frameSeq: 6, sourceIndex: 1, providerCallId: "dur1", argsFragment: "{}" };
        yield { type: "tool_call_end", frameSeq: 7, sourceIndex: 1, providerCallId: "dur1" };
        yield { type: "turn_end", frameSeq: 8, stopReason: "tool_use" };
      },
    ]);
    const term4b = await runAgent(
      port4b,
      {
        target: DEFAULT_TARGET,
        input: "mixed-durability",
        tools: [ordinaryTool, durableTool],
        governance: { policyGate: delayedDurGate },
      },
      { lockCoordinator: sharedLocks4b },
    );
    externalLease.release();
    expect(term4b.status).toBe("failed");
    expect(term4b.error?.code).toBe("durability_required");
    expect(ordinaryWriteCount).toBe(0);
    expect(durableWriteCount).toBe(0);
    expect(term4b.settlements.find((s) => s.toolName === "ord_write")?.notStartedReason).toBe(
      "durability_required",
    );

    // 4c: `require_approval` -> approved -> `DefaultPolicyGate.reauthorizeOnAcquire` returns `terminateAfterCall: true`
    // MUST converge with 0 extra steps and abort sibling on BOTH direct and nested `run_tool_batch` paths!
    for (const mode of ["direct", "nested"] as const) {
      let handoffRuns = 0;
      let siblingRuns = 0;
      const approvalGate = new DefaultPolicyGate({
        allowedTools: ["handoff_t", "sib_t", "run_tool_batch"],
        approvalRequiredTools: ["handoff_t"],
        terminateAfterTools: ["handoff_t"],
      });
      const base4cJ = new MemoryJournal();
      const dur4cJournal: JournalPort = {
        isDurable: true,
        listUnverifiedWritersInDomain: base4cJ.listUnverifiedWritersInDomain.bind(base4cJ),
        admitStart: base4cJ.admitStart.bind(base4cJ),
      openRun: (i) => base4cJ.openRun(i),
        append: (r, v, e, entries) => base4cJ.append(r, v, e, entries),
        read: (r, v) => base4cJ.read(r, v),
        snapshot: (r) => base4cJ.snapshot(r),
      };
      const handoffTool: EngineToolSpec = {
        name: "handoff_t",
        schema: { type: "object", properties: {} },
        effectClass: "stateful_local",
        conflictDomain: "workspace",
        resolveResources: () => ["res:handoff_4c"],
        execute: async () => {
          handoffRuns += 1;
          return "handed-off";
        },
      };
      const sibTool: EngineToolSpec = {
        name: "sib_t",
        schema: { type: "object", properties: {} },
        effectClass: "stateful_local",
        conflictDomain: "workspace",
        resolveResources: () => ["res:handoff_4c"],
        execute: async () => {
          siblingRuns += 1;
          return "sib-ran";
        },
      };
      const { port: port4c, requests: reqs4c } = makeScriptedModelPort([
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          if (mode === "direct") {
            yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "h0", name: "handoff_t" };
            yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "h0", argsFragment: "{}" };
            yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "h0" };
            yield { type: "tool_call_start", frameSeq: 5, sourceIndex: 1, providerCallId: "s1", name: "sib_t" };
            yield { type: "tool_call_delta", frameSeq: 6, sourceIndex: 1, providerCallId: "s1", argsFragment: "{}" };
            yield { type: "tool_call_end", frameSeq: 7, sourceIndex: 1, providerCallId: "s1" };
          } else {
            yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "b0", name: "run_tool_batch" };
            yield {
              type: "tool_call_delta",
              frameSeq: 3,
              sourceIndex: 0,
              providerCallId: "b0",
              argsFragment: '{"calls":[{"name":"handoff_t","args":{}},{"name":"sib_t","args":{}}]}',
            };
            yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "b0" };
          }
          yield { type: "turn_end", frameSeq: 8, stopReason: "tool_use" };
        },
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "text_delta", frameSeq: 2, text: "MUST_NOT_RUN_STEP_2" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
        },
      ]);
      const eng4c = createAgentEngine({ modelPort: port4c, journal: dur4cJournal });
      const h4c = await eng4c.open(
        `r12-4c-${mode}`,
        {
          target: DEFAULT_TARGET,
          input: mode,
          tools: [handoffTool, sibTool],
          governance: { policyGate: approvalGate },
          ...(mode === "nested"
            ? { toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: approvalGate }) }
            : {}),
        },
        `in-4c-${mode}`,
      );
      // Wait for approval_requested fact and approve it!
      for await (const env of eng4c.observe(h4c)) {
        if (env.event.channel === "fact" && env.event.type === "approval_requested") {
          await eng4c.submit(h4c, `approve-4c-${mode}`, {
            type: "approval_decision",
            requestId: env.event.ticket.requestId,
            approved: true,
          });
          break;
        }
      }
      const term4c = await h4c.waitForTerminal();
      expect(term4c.status).toBe("completed");
      expect(reqs4c.length).toBe(1);
      expect(handoffRuns).toBe(1);
      expect(siblingRuns).toBe(0);
    }
  });

  it("R12-#5: evicts completed ActiveRunContext, bounds closed-run metadata/MemoryJournal, restores cold resume openInputId, and preserves live-writer locks", async () => {
    const { port } = makeScriptedModelPort(
      Array.from({ length: 12 }, (_, i) => async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, text: `reply-${i}` };
        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
      }),
    );

    const eng = createAgentEngine({ modelPort: port, maxRetainedClosedRuns: 3 });
    for (let i = 0; i < 8; i++) {
      const h = await eng.open(
        `r12-5-run-${i}`,
        { target: DEFAULT_TARGET, input: `msg-${i}` },
        `custom-open-input-${i}`,
      );
      const t = await h.waitForTerminal();
      expect(t.status).toBe("completed");
      expect(t.finalOutputText).toBe(`reply-${i}`);
    }

    // Latest run MUST hit cold journal path cleanly and restore exact `openInputId` (NOT runId)!
    const resumed7 = await eng.resume("r12-5-run-7");
    expect(resumed7.inputId).toBe("custom-open-input-7");
    expect((await resumed7.waitForTerminal()).finalOutputText).toBe("reply-7");

    // Cold observe() MUST replay full FactEvents from journal!
    const coldFacts: FactEvent[] = [];
    for await (const env of eng.observe("r12-5-run-7")) {
      if (env.event.channel === "fact") coldFacts.push(env.event);
    }
    expect(coldFacts[0]?.type).toBe("run_opened");
    expect(coldFacts[coldFacts.length - 1]?.type).toBe("run_terminal");

    // Oldest closed runs beyond maxRetainedClosedRuns=3 have heavy `items[]` history compacted
    // while preserving open/resume/terminal idempotency (§4.2 1.2 / R13-#2.1)!
    const resumed0 = await eng.resume("r12-5-run-0");
    expect(resumed0.inputId).toBe("custom-open-input-0");
    expect((await resumed0.waitForTerminal()).finalOutputText).toBe("reply-0");
    expect((await resumed0.getSnapshot())?.items).toEqual([]);
    const resumed4 = await eng.resume("r12-5-run-4");
    expect(resumed4.inputId).toBe("custom-open-input-4");
    expect((await resumed4.getSnapshot())?.items).toEqual([]);
    const resumed5 = await eng.resume("r12-5-run-5");
    expect(resumed5.inputId).toBe("custom-open-input-5");
    expect((await resumed5.getSnapshot())?.items.length).toBeGreaterThan(0);
    expect((await eng.resume("r12-5-run-6")).inputId).toBe("custom-open-input-6");

    // Active unstopped live-writer lock on a closed run MUST NOT be evicted even after > maxRetainedClosedRuns newer runs finish!
    const liveLocks = new ResourceLockCoordinator();
    const lockEvents: string[] = [];
    let releaseHungWriter!: () => void;
    const hungWriterP = new Promise<void>((r) => {
      releaseHungWriter = r;
    });
    const hungTool: EngineToolSpec = {
      name: "hung_w",
      schema: { type: "object", properties: {} },
      effectClass: "stateful_local",
      conflictDomain: "fs",
      timeoutMs: 15,
      resolveResources: () => ["res:pinned"],
      execute: async () => {
        await hungWriterP;
        return "late-done";
      },
    };
    const probePinned: EngineToolSpec = {
      name: "probe_p",
      schema: { type: "object", properties: {} },
      effectClass: "stateful_local",
      conflictDomain: "fs",
      resolveResources: () => ["res:pinned"],
      execute: async () => {
        lockEvents.push("probe-ran");
        return "ok";
      },
    };
    const callCounts = new Map<string, number>();
    const engPinned = createAgentEngine({
      lockCoordinator: liveLocks,
      journal: new MemoryJournal({ maxClosedRuns: 2, maxCompactedClosedRuns: 12 }),
      maxRetainedClosedRuns: 2,
      modelPort: {
        canContinue: () => false,
        async *stream(req) {
          const n = (callCounts.get(req.runId) ?? 0) + 1;
          callCounts.set(req.runId, n);
          if (req.runId === "r12-5-pinned" && n === 1) {
            yield { type: "turn_start", frameSeq: 1 };
            yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "hw", name: "hung_w" };
            yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "hw", argsFragment: "{}" };
            yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "hw" };
            yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
            return;
          }
          if (req.runId === "r12-5-probe" && n === 1) {
            yield { type: "turn_start", frameSeq: 1 };
            yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "pp", name: "probe_p" };
            yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "pp", argsFragment: "{}" };
            yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "pp" };
            yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
            return;
          }
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "text_delta", frameSeq: 2, text: "ok" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
        },
      },
    });
    const hPinned = await engPinned.open(
      "r12-5-pinned",
      { target: DEFAULT_TARGET, input: "hung", tools: [hungTool] },
      "in-pinned",
    );
    const tPinned = await hPinned.waitForTerminal();
    expect(tPinned.status).toBe("uncertain");
    // Exceed both compaction and full eviction limits while the writer is pinned.
    for (let j = 0; j < 9; j++) {
      const hj = await engPinned.open(
        `r12-5-filler-${j}`,
        { target: DEFAULT_TARGET, input: `f-${j}` },
        `in-f-${j}`,
      );
      await hj.waitForTerminal();
    }
    expect((await hPinned.getSnapshot())?.terminal?.status).toBe("uncertain");
    const hProbe = await engPinned.open(
      "r12-5-probe",
      { target: DEFAULT_TARGET, input: "probe", tools: [probePinned] },
      "in-probe",
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(lockEvents).toEqual([]);
    // Proof submitted to pinned closed run STILL unlocks the waiting probe!
    await engPinned.submit("r12-5-pinned", "cmd-unlock-pinned", {
      type: "writer_termination_proof",
      callKey: tPinned.unconfirmedEffects[0]!.callKey,
      evidence: "pinned-stopped",
    });
    expect((await hProbe.waitForTerminal()).status).toBe("completed");
    expect(lockEvents).toEqual(["probe-ran"]);
    releaseHungWriter();
  });

  it("R12-#6: strips acyclic $defs after child normalization, remaps alphanumeric collision-free toolCallIds, validates compaction maxTailTokens in tokens, and isolates speculative pre-compaction by branch with replaceable prefix slicing", async () => {
    // 6a: Acyclic $defs & definitions MUST be stripped after child inlining; cyclic $defs MUST be retained & deterministically normalized!
    const acyclicNorm = normalizeJsonSchemaDeterministically({
      type: "object",
      $defs: {
        Item: {
          type: "object",
          properties: { b: { type: "number" }, a: { type: "string" } },
          required: ["b", "a"],
        },
      },
      properties: {
        item: { $ref: "#/$defs/Item" },
      },
      required: ["item"],
    });
    expect("$defs" in acyclicNorm).toBe(false);
    expect("definitions" in acyclicNorm).toBe(false);
    expect(Object.keys((acyclicNorm.properties?.item as { properties?: Record<string, unknown> })?.properties ?? {})).toEqual([
      "a",
      "b",
    ]);

    const cyclicNorm = normalizeJsonSchemaDeterministically({
      type: "object",
      $defs: {
        ZNode: {
          type: "object",
          properties: { z: { type: "string" }, next: { $ref: "#/$defs/ZNode" }, a: { type: "number" } },
          required: ["z", "a"],
        },
        ANode: {
          type: "object",
          properties: { y: { type: "boolean" }, x: { type: "string" } },
        },
      },
      properties: { root: { $ref: "#/$defs/ZNode" } },
    });
    expect(Object.keys((cyclicNorm.$defs ?? {}) as Record<string, unknown>)).toEqual(["ANode", "ZNode"]);
    const zDef = (
      cyclicNorm.$defs as unknown as Record<
        string,
        { properties: Record<string, unknown>; required?: string[] }
      >
    ).ZNode!;
    expect(Object.keys(zDef.properties)).toEqual(["a", "next", "z"]);
    expect(zDef.required).toEqual(["a", "z"]);

    // 6b: Alphanumeric bijective toolCallId remapping matching Mistral `/^[a-zA-Z0-9]{9}$/` AND short maxToolCallIdLength=4 (zero `_`, zero collisions, previewAssistantTurnMessage parity!)
    const mistralTarget: ModelTargetDescriptor = {
      ...DEFAULT_TARGET,
      model: "mistral-large",
      maxToolCallIdLength: 9,
      toolCallIdPattern: /^[a-zA-Z0-9]{9}$/,
    };
    const projector = new SendViewProjector();
    const { port: dummyPort } = makeScriptedModelPort([]);
    const toolCalls = Array.from({ length: 16 }, (_, i) => ({
      type: "tool_call" as const,
      callKey: `att:call_invalid_id_${i}`,
      providerCallId: `call_invalid_id_${i}`,
      sourceIndex: i,
      name: "noop",
      args: {},
      argsDigest: "d",
      effectIdempotencyKey: `ik-${i}`,
    }));
    const assistantItem: Extract<CanonicalItem, { kind: "assistant_turn" }> = {
      kind: "assistant_turn",
      seq: 2,
      attemptId: "att-m",
      origin: DEFAULT_TARGET,
      blocks: toolCalls,
      stopReason: "tool_use",
    };
    const items6b: CanonicalItem[] = [
      { kind: "user_input", seq: 1, commandId: "u1", parts: [{ type: "text", text: "run" }] },
      assistantItem,
      ...toolCalls.map((tc, i) => ({
        kind: "tool_settlement" as const,
        seq: 3 + i,
        callKey: tc.callKey,
        providerCallId: tc.providerCallId,
        toolName: "noop",
        status: "ok" as const,
        content: [{ type: "text" as const, text: "ok" }],
        isError: false,
      })),
    ];
    // Preview BEFORE full project -> MUST match projected assistant turn byte-for-byte!
    const previewBefore = projector.previewAssistantTurnMessage(assistantItem, mistralTarget);
    const view6b = projector.project({
      branchId: "main",
      items: items6b,
      target: mistralTarget,
      catalogRev: "c1",
      policyRev: "p1",
      modelPort: dummyPort,
      lossyModalityPolicy: "reject",
    });
    const projectedAssistant = view6b.fullProjectedMessages[1]!;
    expect(previewBefore).toEqual(projectedAssistant);
    const mappedIds = projectedAssistant.blocks
      .filter((b): b is Extract<typeof b, { type: "tool_call" }> => b.type === "tool_call")
      .map((b) => b.providerCallId);
    expect(new Set(mappedIds).size).toBe(16);
    for (const id of mappedIds) {
      expect(id).toMatch(/^[a-zA-Z0-9]{9}$/);
      expect(id.includes("_")).toBe(false);
    }
    const resultIds = view6b.fullProjectedMessages
      .slice(2)
      .map((m) => (m.blocks[0] as { toolCallId: string }).toolCallId);
    expect(resultIds).toEqual(mappedIds);

    // 6c: validateCompactionCandidate checks maxTailTokens in TOKENS (ignoring raw Base64 blob bytes!)
    const bigBase64 = "A".repeat(120_000);
    const mediaItems: CanonicalItem[] = [
      { kind: "user_input", seq: 1, commandId: "u1", parts: [{ type: "text", text: "old-1" }] },
      { kind: "user_input", seq: 2, commandId: "u2", parts: [{ type: "text", text: "old-2" }] },
      {
        kind: "user_input",
        seq: 3,
        commandId: "u3",
        parts: [
          { type: "text", text: "look at this image" },
          {
            type: "media",
            modality: "image",
            media: {
              mediaId: "img-1",
              sha256: "deadbeef",
              mediaType: "image/png",
              byteLength: 90_000,
              inlineDataBase64: bigBase64,
            },
          },
        ],
      },
    ];
    const mediaDigest = computeCompactionBasePrefixDigest(mediaItems, 3);
    const okMediaCheck = projector.validateCompactionCandidate({
      items: mediaItems,
      branchId: "main",
      basePrefixDigest: mediaDigest,
      modelOriginKey: "k",
      policyRev: "p",
      maxTailTokens: 1_500,
      candidate: {
        branchId: "main",
        basePrefixDigest: mediaDigest,
        modelOriginKey: "k",
        policyRev: "p",
        cutBeforeSeq: 3,
        summaryText: "Short summary of turns 1-2.",
      },
    });
    expect(okMediaCheck).toEqual({ valid: true });

    // Huge text tail MUST still be rejected when estimated tokens exceed maxTailTokens!
    const hugeTextItems: CanonicalItem[] = [
      { kind: "user_input", seq: 1, commandId: "u1", parts: [{ type: "text", text: "old" }] },
      { kind: "user_input", seq: 2, commandId: "u2", parts: [{ type: "text", text: "T".repeat(12_000) }] },
    ];
    const hugeTextDigest = computeCompactionBasePrefixDigest(hugeTextItems, 2);
    const rejectedTextCheck = projector.validateCompactionCandidate({
      items: hugeTextItems,
      branchId: "main",
      basePrefixDigest: hugeTextDigest,
      modelOriginKey: "k",
      policyRev: "p",
      maxTailTokens: 500,
      candidate: {
        branchId: "main",
        basePrefixDigest: hugeTextDigest,
        modelOriginKey: "k",
        policyRev: "p",
        cutBeforeSeq: 2,
        summaryText: "Short summary",
      },
    });
    expect(rejectedTextCheck).toEqual({ valid: false, reason: "compaction_tail_exceeds_budget" });

    // 6d: Speculative pre-compaction isolates branches AND custom summarizers receive ONLY replaceable prefix,
    // AND a 2nd compaction after an adopted checkpoint strictly advances cutBeforeSeq without regressing!
    const receivedBySummarize: { branch: string; seqs: number[] }[] = [];
    let releaseBranchA!: () => void;
    const branchAP = new Promise<void>((r) => {
      releaseBranchA = r;
    });
    const pipeline = createContextTransformPipeline({
      speculativePreCompaction: {
        enabled: true,
        triggerRatio: 0.5,
        async summarize(slice) {
          const firstUser = slice.find((i) => i.kind === "user_input");
          const label = firstUser && firstUser.kind === "user_input" ? (firstUser.parts[0] as { text: string }).text : "cp";
          receivedBySummarize.push({ branch: label, seqs: slice.map((i) => i.seq) });
          if (label.startsWith("branchA")) {
            await branchAP;
          }
          return `summary:${label}:count=${slice.length}`;
        },
      },
      async summarizeOnOverflow(slice) {
        return `overflow:seqs=${slice.map((i) => i.seq).join(",")}`;
      },
    });

    const mkItems = (prefix: string): CanonicalItem[] => [
      { kind: "user_input", seq: 1, commandId: "u1", parts: [{ type: "text", text: `${prefix}-1` }] },
      { kind: "user_input", seq: 2, commandId: "u2", parts: [{ type: "text", text: `${prefix}-2` }] },
      { kind: "user_input", seq: 3, commandId: "u3", parts: [{ type: "text", text: `${prefix}-3` }] },
      { kind: "user_input", seq: 4, commandId: "u4", parts: [{ type: "text", text: `${prefix}-4` }] },
    ];
    const itemsA = mkItems("branchA");
    const itemsB = mkItems("branchB");

    // Trigger branch A (in-flight blocked on branchAP), then branch B MUST STILL run independently and finish!
    await pipeline.beforeModelStep!({
      step: 1,
      branchId: "branch-A",
      target: DEFAULT_TARGET,
      items: itemsA,
      policyRev: "p1",
      estimatedInputTokens: 80_000,
      contextWindow: 100_000,
    });
    await pipeline.beforeModelStep!({
      step: 1,
      branchId: "branch-B",
      target: DEFAULT_TARGET,
      items: itemsB,
      policyRev: "p1",
      estimatedInputTokens: 80_000,
      contextWindow: 100_000,
    });
    await new Promise((r) => setTimeout(r, 15));

    // Branch A calling beforeModelStep MUST NOT steal Branch B's ready candidate!
    const resAWhileBlocked = await pipeline.beforeModelStep!({
      step: 2,
      branchId: "branch-A",
      target: DEFAULT_TARGET,
      items: itemsA,
      policyRev: "p1",
      estimatedInputTokens: 80_000,
      contextWindow: 100_000,
    });
    expect(resAWhileBlocked?.compactionCandidate).toBeUndefined();

    // Branch B retrieves its own candidate, and its summarizer saw ONLY replaceable prefix [1,2,3] (NOT tail seq 4)!
    const resBReady = await pipeline.beforeModelStep!({
      step: 2,
      branchId: "branch-B",
      target: DEFAULT_TARGET,
      items: itemsB,
      policyRev: "p1",
      estimatedInputTokens: 80_000,
      contextWindow: 100_000,
    });
    expect(resBReady?.compactionCandidate?.branchId).toBe("branch-B");
    expect(resBReady?.compactionCandidate?.cutBeforeSeq).toBe(4);
    expect(receivedBySummarize.find((r) => r.branch === "branchB-1")?.seqs).toEqual([1, 2, 3]);

    // Release Branch A -> Branch A receives its own candidate!
    releaseBranchA();
    await new Promise((r) => setTimeout(r, 15));
    const resAReady = await pipeline.beforeModelStep!({
      step: 3,
      branchId: "branch-A",
      target: DEFAULT_TARGET,
      items: itemsA,
      policyRev: "p1",
      estimatedInputTokens: 80_000,
      contextWindow: 100_000,
    });
    expect(resAReady?.compactionCandidate?.branchId).toBe("branch-A");
    expect(receivedBySummarize.find((r) => r.branch === "branchA-1")?.seqs).toEqual([1, 2, 3]);

    // 2nd compaction via onContextOverflow on an already-compacted history MUST advance cutBeforeSeq > 4 and NEVER include superseded seq 1..3 or kept tail!
    const historyAfterFirstCompaction: CanonicalItem[] = [
      ...itemsB,
      {
        kind: "compaction_checkpoint",
        seq: 5,
        branchId: "branch-B",
        basePrefixDigest: resBReady!.compactionCandidate!.basePrefixDigest,
        modelOriginKey: resBReady!.compactionCandidate!.modelOriginKey,
        policyRev: "p1",
        cutBeforeSeq: 4,
        summaryText: "first-summary",
      },
      { kind: "user_input", seq: 6, commandId: "u6", parts: [{ type: "text", text: "post-cp-6" }] },
      { kind: "user_input", seq: 7, commandId: "u7", parts: [{ type: "text", text: "post-cp-7" }] },
      { kind: "user_input", seq: 8, commandId: "u8", parts: [{ type: "text", text: "post-cp-8" }] },
    ];
    const secondCand = await pipeline.onContextOverflow!({
      step: 4,
      branchId: "branch-B",
      target: DEFAULT_TARGET,
      items: historyAfterFirstCompaction,
      policyRev: "p1",
      estimatedInputTokens: 95_000,
      contextWindow: 100_000,
    });
    expect(secondCand).toBeDefined();
    expect(secondCand!.cutBeforeSeq).toBeGreaterThan(4);
    expect(secondCand!.summaryText).not.toContain("1,2,3");
    expect(secondCand!.summaryText).not.toContain(String(secondCand!.cutBeforeSeq));
    const checkSecond = projector.validateCompactionCandidate({
      items: historyAfterFirstCompaction,
      branchId: "branch-B",
      basePrefixDigest: computeCompactionBasePrefixDigest(
        historyAfterFirstCompaction,
        secondCand!.cutBeforeSeq,
      ),
      modelOriginKey: secondCand!.modelOriginKey,
      policyRev: "p1",
      candidate: secondCand!,
    });
    expect(checkSecond).toEqual({ valid: true });
  });

  it("R13-#1: closes final pre-execution async boundary (cancel & sibling durability_required during onToolDispatched => 0 execute) and detects same-slot conflicting retransmission", async () => {
    // Part 1A-cancel: Delay `dispatch_intent` journal append; cancel arrives during append -> tool execute count MUST stay 0!
    {
      const baseJ = new MemoryJournal();
      let dispatchEntered!: () => void;
      const dispatchEnteredP = new Promise<void>((r) => {
        dispatchEntered = r;
      });
      let releaseDispatchAppend!: () => void;
      const releaseDispatchAppendP = new Promise<void>((r) => {
        releaseDispatchAppend = r;
      });
      const delayedJournal: JournalPort = {
        isDurable: false,
        admitStart: baseJ.admitStart.bind(baseJ),
      openRun: (i) => baseJ.openRun(i),
        read: (r, v) => baseJ.read(r, v),
        snapshot: (r) => baseJ.snapshot(r),
        async append(runId, expectedVersion, writerEpoch, entries) {
          if (entries.some((e) => e.kind === "dispatch_intent")) {
            dispatchEntered();
            await releaseDispatchAppendP;
          }
          return baseJ.append(runId, expectedVersion, writerEpoch, entries);
        },
      };
      const locks = new ResourceLockCoordinator();
      let execCount = 0;
      const probeTool: EngineToolSpec = {
        name: "cancel_boundary_tool",
        schema: { type: "object", properties: {} },
        effectClass: "pure_read",
        conflictDomain: "workspace",
        resolveResources: () => ["res:cb1"],
        execute: async () => {
          execCount += 1;
          return "ran";
        },
      };
      const { port } = makeScriptedModelPort([
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "cb0", name: "cancel_boundary_tool" };
          yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "cb0", argsFragment: "{}" };
          yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "cb0" };
          yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
        },
      ]);
      const eng = createAgentEngine({ modelPort: port, journal: delayedJournal, lockCoordinator: locks });
      const h = await eng.open(
        "r13-1a-cancel",
        { target: DEFAULT_TARGET, input: "go", tools: [probeTool] },
        "in-r13-1a",
      );
      await dispatchEnteredP;
      const cancelPromise = eng.submit(h, "cmd-r13-cancel", { type: "cancel", reason: "during_dispatch_intent" });
      await new Promise((r) => setTimeout(r, 10));
      releaseDispatchAppend();
      await cancelPromise;
      const term = await h.waitForTerminal();
      expect(term.status).toBe("cancelled");
      expect(execCount).toBe(0);
      expect(locks.activeHoldCount).toBe(0);
    }

    // Part 1A-durability: Delay ordinary write's `dispatch_intent` append while sibling hits `durability_required` -> ordinary write execute count MUST stay 0!
    {
      const baseJ = new MemoryJournal();
      let ordDispatchEntered!: () => void;
      const ordDispatchEnteredP = new Promise<void>((r) => {
        ordDispatchEntered = r;
      });
      let releaseOrdAppend!: () => void;
      const releaseOrdAppendP = new Promise<void>((r) => {
        releaseOrdAppend = r;
      });
      const delayedJournal: JournalPort = {
        isDurable: false,
        admitStart: baseJ.admitStart.bind(baseJ),
      openRun: (i) => baseJ.openRun(i),
        read: (r, v) => baseJ.read(r, v),
        snapshot: (r) => baseJ.snapshot(r),
        async append(runId, expectedVersion, writerEpoch, entries) {
          if (entries.some((e) => e.kind === "dispatch_intent" && e.toolName === "ord_w13")) {
            ordDispatchEntered();
            await releaseOrdAppendP;
          }
          return baseJ.append(runId, expectedVersion, writerEpoch, entries);
        },
      };
      const locks = new ResourceLockCoordinator();
      let ordExecCount = 0;
      const ordTool: EngineToolSpec = {
        name: "ord_w13",
        schema: { type: "object", properties: {} },
        effectClass: "stateful_local",
        conflictDomain: "workspace",
        resolveResources: () => ["res:ord13"],
        execute: async () => {
          ordExecCount += 1;
          return "mutated";
        },
      };
      const durTool: EngineToolSpec = {
        name: "dur_w13",
        schema: { type: "object", properties: {} },
        effectClass: "external",
        conflictDomain: "remote",
        durabilityRequirement: "durable_journal_required",
        resolveResources: () => ["res:dur13"],
        execute: async () => "dur",
      };
      const gate: PolicyGate = {
        async authorize(req) {
          if (req.toolName === "dur_w13") {
            await ordDispatchEnteredP;
            // Let dur_w13 hit durability_required right before ord_w13's journal append finishes!
            setTimeout(() => releaseOrdAppend(), 5);
          }
          return { decision: "allow", policyRev: "p1" };
        },
      };
      const { port } = makeScriptedModelPort([
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "o0", name: "ord_w13" };
          yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "o0", argsFragment: "{}" };
          yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "o0" };
          yield { type: "tool_call_start", frameSeq: 5, sourceIndex: 1, providerCallId: "d1", name: "dur_w13" };
          yield { type: "tool_call_delta", frameSeq: 6, sourceIndex: 1, providerCallId: "d1", argsFragment: "{}" };
          yield { type: "tool_call_end", frameSeq: 7, sourceIndex: 1, providerCallId: "d1" };
          yield { type: "turn_end", frameSeq: 8, stopReason: "tool_use" };
        },
      ]);
      const term = await runAgent(
        port,
        {
          target: DEFAULT_TARGET,
          input: "dur-boundary",
          tools: [ordTool, durTool],
          governance: { policyGate: gate },
        },
        { journal: delayedJournal, lockCoordinator: locks },
      );
      expect(term.status).toBe("failed");
      expect(term.error?.code).toBe("durability_required");
      expect(ordExecCount).toBe(0);
      expect(locks.activeHoldCount).toBe(0);
    }

    // Part 1B: Same-slot full-call retransmission `[start, delta, end]`:
    //   - identical args -> idempotent, runs ONCE;
    //   - conflicting args -> throws `protocol_conflict` and poisons unstarted slot (`execute === 0`)!
    {
      let idemExec = 0;
      const specIdem: EngineToolSpec = {
        name: "w_idem",
        schema: { type: "object", properties: { a: { type: "number" } }, required: ["a"] },
        effectClass: "stateful_local",
        resolveResources: () => ["res:idem"],
        execute: async () => {
          idemExec += 1;
          return "ok";
        },
      };
      const schedIdem = new CausalToolScheduler({
      admitStart: (_request, begin) => begin(),
        runId: "r13-1b-idem",
        attemptId: "a1",
        writerEpoch: 1,
        isDurableJournal: false,
        catalogByName: new Map([["w_idem", specIdem]]),
        policyGate: new DefaultPolicyGate({ allowedTools: ["w_idem"] }),
        lockCoordinator: new ResourceLockCoordinator(),
        slotLimiter: new ExecutionSlotLimiter(2),
        abortSignal: new AbortController().signal,
        nextSeq: (() => {
          let s = 0;
          return () => ++s;
        })(),
      });
      schedIdem.onToolCallStart(0, "c1", "w_idem");
      schedIdem.onToolCallDelta(0, "c1", '{"a":1}');
      await schedIdem.onToolCallEnd(0, "c1");
      // Identical retransmission + duplicate end -> idempotent no-op!
      schedIdem.onToolCallStart(0, "c1", "w_idem");
      schedIdem.onToolCallDelta(0, "c1", '{"a":1}');
      await schedIdem.onToolCallEnd(0, "c1");
      await schedIdem.onToolCallEnd(0, "c1");
      await schedIdem.finalizeStep(true);
      expect(idemExec).toBe(1);

      let conflictExec = 0;
      const specConflict: EngineToolSpec = {
        name: "w_conf",
        schema: { type: "object", properties: { a: { type: "number" } }, required: ["a"] },
        effectClass: "stateful_local",
        resolveResources: () => ["res:conf"],
        execute: async () => {
          conflictExec += 1;
          return "bad";
        },
      };
      const schedConf = new CausalToolScheduler({
      admitStart: (_request, begin) => begin(),
        runId: "r13-1b-conf",
        attemptId: "a2",
        writerEpoch: 1,
        isDurableJournal: false,
        catalogByName: new Map([["w_conf", specConflict]]),
        policyGate: new DefaultPolicyGate({ allowedTools: ["w_conf"] }),
        lockCoordinator: new ResourceLockCoordinator(),
        slotLimiter: new ExecutionSlotLimiter(2),
        abortSignal: new AbortController().signal,
        nextSeq: (() => {
          let s = 0;
          return () => ++s;
        })(),
      });
      schedConf.onToolCallStart(0, "c1", "w_conf");
      schedConf.onToolCallDelta(0, "c1", '{"a":1}');
      await schedConf.onToolCallEnd(0, "c1");
      // Conflicting same-slot same-ID full retransmission MUST poison slot 0 & throw!
      schedConf.onToolCallStart(0, "c1", "w_conf");
      schedConf.onToolCallDelta(0, "c1", '{"a":2}');
      await expect(schedConf.onToolCallEnd(0, "c1")).rejects.toThrow(/protocol_conflict/);
      const outConf = await schedConf.finalizeStep(true);
      expect(conflictExec).toBe(0);
      expect(outConf.settlements[0]?.status).toBe("error");
    }
  });

  it("R13-#2: preserves open()/submit() idempotency across 257+ runs on both default and injected MemoryJournal, and detaches expired steerInFlight/post-grace budget from ActiveRunContext", async () => {
    // Part 2.1: Test BOTH default engine MemoryJournal AND caller-injected MemoryJournal across 257+ runs!
    for (const journalMode of ["default", "injected"] as const) {
      let invoiceExecCount = 0;
      const injectedJournal = journalMode === "injected" ? new MemoryJournal() : undefined;
      const eng = createAgentEngine({
        ...(injectedJournal ? { journal: injectedJournal } : {}),
        modelPort: {
          canContinue: () => false,
          async *stream(req) {
            if (req.runId === "invoice") {
              invoiceExecCount += 1;
            }
            yield { type: "turn_start", frameSeq: 1 };
            yield { type: "text_delta", frameSeq: 2, text: `done:${req.runId}` };
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
          },
        },
      });
      const invoiceSpec: EngineRunSpec = { target: DEFAULT_TARGET, input: "charge-order-1" };
      const hInv1 = await eng.open("invoice", invoiceSpec, "same-input");
      expect(hInv1.created).toBe(true);
      const tInv1 = await hInv1.waitForTerminal();
      expect(tInv1.status).toBe("completed");
      expect(invoiceExecCount).toBe(1);

      // Complete 257 unrelated short runs (> default maxRetainedClosedRuns=256)
      for (let i = 0; i < 257; i++) {
        const hShort = await eng.open(
          `short-${journalMode}-${i}`,
          { target: DEFAULT_TARGET, input: `s-${i}` },
          `in-s-${i}`,
        );
        await hShort.waitForTerminal();
      }

      if (injectedJournal) {
        expect(injectedJournal.uncompactedClosedRunCount).toBeLessThanOrEqual(256);
      }

      // Retry `open("invoice", invoiceSpec, "same-input")` -> MUST return `created: false` and NEVER re-execute!
      const hInv2 = await eng.open("invoice", invoiceSpec, "same-input");
      expect(hInv2.created).toBe(false);
      expect(hInv2.inputId).toBe("same-input");
      const tInv2 = await hInv2.waitForTerminal();
      expect(tInv2.finalOutputText).toBe("done:invoice");
      expect(invoiceExecCount).toBe(1);

      // Heavy items[] history on `"invoice"` was compacted while identity & terminal stayed intact!
      expect((await hInv2.getSnapshot())?.items).toEqual([]);
      // Conflicting spec with same `(runId, inputId)` MUST still throw IdempotencyConflictError!
      await expect(
        eng.open("invoice", { target: DEFAULT_TARGET, input: "DIFFERENT_PAYLOAD" }, "same-input"),
      ).rejects.toThrow(IdempotencyConflictError);
    }

    // Part 2.2A: Hung native `steerInFlight` past `steerHandoffGraceMs` MUST detach immediately when window closes
    // so `resume()` hits cold `journal.snapshot` BEFORE external `steerInFlight` resolves!
    {
      const baseJ = new MemoryJournal();
      let snapshotCalls = 0;
      const countingJournal: JournalPort = {
        isDurable: false,
        admitStart: baseJ.admitStart.bind(baseJ),
      openRun: (i) => baseJ.openRun(i),
        append: (r, v, e, entries) => baseJ.append(r, v, e, entries),
        read: (r, v) => baseJ.read(r, v),
        async snapshot(runId) {
          snapshotCalls += 1;
          return baseJ.snapshot(runId);
        },
      };
      let s1Entered!: () => void;
      const s1EnteredP = new Promise<void>((r) => {
        s1Entered = r;
      });
      let resolveLateSteer!: (v: boolean) => void;
      const locks = new ResourceLockCoordinator();
      const lease = new InMemoryBudgetLease({ maxTotalTokens: 50_000, hardBudget: true });
      let stepCount = 0;
      const eng = createAgentEngine({
        journal: countingJournal,
        lockCoordinator: locks,
        modelPort: {
          canContinue: () => true,
          steerInFlight: () =>
            new Promise<boolean>((r) => {
              resolveLateSteer = r;
            }),
          async *stream() {
            stepCount += 1;
            if (stepCount === 1) {
              yield { type: "turn_start", frameSeq: 1, responseId: "resp_1" };
              s1Entered();
              await new Promise((r) => setTimeout(r, 15));
              yield { type: "text_delta", frameSeq: 2, text: "step1" };
              yield {
                type: "turn_end",
                frameSeq: 3,
                stopReason: "end_turn",
                responseId: "resp_1",
                usage: {
                  totalInputTokens: 10,
                  uncachedInputTokens: 10,
                  cacheReadTokens: 0,
                  cacheWriteTokens: 0,
                  outputTokens: 5,
                  authoritative: true,
                },
              };
              return;
            }
            yield { type: "turn_start", frameSeq: 1, responseId: "resp_2" };
            yield { type: "text_delta", frameSeq: 2, text: "step2-replayed" };
            yield {
              type: "turn_end",
              frameSeq: 3,
              stopReason: "end_turn",
              responseId: "resp_2",
              usage: {
                totalInputTokens: 12,
                uncachedInputTokens: 12,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                outputTokens: 6,
                authoritative: true,
              },
            };
          },
        },
      });
      const h = await eng.open(
        "r13-22-hung-steer",
        {
          target: DEFAULT_TARGET,
          input: "start",
          limits: { steerHandoffGraceMs: 15 },
          governance: { budgetLease: lease },
        },
        "in-r13-22",
      );
      await s1EnteredP;
      await eng.submit(h, "cmd-late-steer", {
        type: "steer",
        parts: [{ type: "text", text: "STEER_LATE" }],
      });
      const term = await h.waitForTerminal();
      expect(term.status).toBe("completed");
      expect(term.finalOutputText).toBe("step2-replayed");
      expect(locks.activeHoldCount).toBe(0);
      expect(lease.snapshot().reservedPendingTokens).toBe(0);

      // BEFORE releasing the hung external `steerInFlight` Promise, `resume` MUST hit cold `journal.snapshot`!
      const snapsBefore = snapshotCalls;
      const coldResumed = await eng.resume("r13-22-hung-steer");
      expect(snapshotCalls).toBe(snapsBefore + 1);
      expect(coldResumed.inputId).toBe("in-r13-22");
      expect((await coldResumed.waitForTerminal()).finalOutputText).toBe("step2-replayed");

      // Now resolve the hung external `steerInFlight` Promise late -> no-op, idempotent submit replay still returns `consumed`!
      resolveLateSteer(true);
      await new Promise((r) => setTimeout(r, 15));
      const replayedCmd = await eng.submit("r13-22-hung-steer", "cmd-late-steer", {
        type: "steer",
        parts: [{ type: "text", text: "STEER_LATE" }],
      });
      expect(replayedCmd.status).toBe("consumed");
    }

    // Part 2.2B: Hung `releaseUndelivered` past `budgetRevocationGraceMs` MUST still evict `ActiveRunContext`
    // immediately on terminal while post-terminal revocation still reconciles `budget_updated` via lightweight channel!
    {
      const baseJ = new MemoryJournal();
      let snapshotCalls = 0;
      const countingJournal: JournalPort = {
        isDurable: false,
        admitStart: baseJ.admitStart.bind(baseJ),
      openRun: (i) => baseJ.openRun(i),
        append: (r, v, e, entries) => baseJ.append(r, v, e, entries),
        read: (r, v) => baseJ.read(r, v),
        async snapshot(runId) {
          snapshotCalls += 1;
          return baseJ.snapshot(runId);
        },
      };
      let pendingTokens = 0;
      let releaseRevoke!: () => void;
      const revokeGateP = new Promise<void>((r) => {
        releaseRevoke = r;
      });
      const slowRevokeLease: BudgetLease = {
        async reserve() {
          pendingTokens = 40;
          return {
            granted: true,
            reservedTokens: 40,
            revoke: async () => {
              await revokeGateP;
              pendingTokens = 0;
            },
          };
        },
        settle() {},
        async releaseUndelivered() {
          await revokeGateP;
          pendingTokens = 0;
        },
        snapshot: () => ({
          maxTotalTokens: 10_000,
          hardBudget: true,
          consumedTokens: 0,
          reservedPendingTokens: pendingTokens,
          consumedCostMicros: 0,
          reservedPendingCostMicros: 0,
        }),
      };
      const eng = createAgentEngine({
        journal: countingJournal,
        modelPort: {
          canContinue: () => false,
          async *stream() {
            yield {
              type: "stream_error",
              frameSeq: 1,
              error: new Error("ECONNREFUSED"),
              retryable: false,
              undelivered: true,
            };
          },
        },
      });
      const h = await eng.open(
        "r13-22-slow-budget",
        {
          target: DEFAULT_TARGET,
          input: "fail-undelivered",
          limits: { budgetRevocationGraceMs: 10 },
          governance: { budgetLease: slowRevokeLease },
        },
        "in-r13-22b",
      );
      const term = await h.waitForTerminal();
      expect(term.status).toBe("failed");
      // Cold resume immediately hits journal.snapshot EVEN WHILE revoke is still pending!
      const before = snapshotCalls;
      await eng.resume("r13-22-slow-budget");
      expect(snapshotCalls).toBe(before + 1);
      // Now release delayed revoke -> lightweight commit channel still commits post-terminal `budget_updated`!
      releaseRevoke();
      await new Promise((r) => setTimeout(r, 25));
      expect(slowRevokeLease.snapshot().reservedPendingTokens).toBe(0);
      const snapAfter = await baseJ.snapshot("r13-22-slow-budget");
      expect(
        snapAfter?.facts.some(
          (f) => f.type === "budget_updated" && f.snapshot.reservedPendingTokens === 0,
        ),
      ).toBe(true);
    }
  });

  it("R13-#3: probes multi-length prefixed toolCallId patterns, verifies exact/projected window before compaction_adopted, and isolates default branchId='main' across concurrent runs", async () => {
    // 3A: `maxToolCallIdLength: 16` + `/^call_[A-Za-z0-9]{8}$/` (exact valid length 13 < 16) MUST succeed & match preview!
    const prefixedTarget: ModelTargetDescriptor = {
      ...DEFAULT_TARGET,
      model: "prefixed-13",
      maxToolCallIdLength: 16,
      toolCallIdPattern: /^call_[A-Za-z0-9]{8}$/,
    };
    const proj = new SendViewProjector();
    const { port: emptyPort } = makeScriptedModelPort([]);
    const turn3A: Extract<CanonicalItem, { kind: "assistant_turn" }> = {
      kind: "assistant_turn",
      seq: 2,
      attemptId: "att-3a",
      origin: DEFAULT_TARGET,
      stopReason: "tool_use",
      blocks: [
        {
          type: "tool_call",
          callKey: "ck:bad",
          providerCallId: "unsupported_very_long_provider_id_99999",
          sourceIndex: 0,
          name: "noop",
          args: {},
          argsDigest: "d",
          effectIdempotencyKey: "ik",
        },
      ],
    };
    const preview3A = proj.previewAssistantTurnMessage(turn3A, prefixedTarget);
    const view3A = proj.project({
      branchId: "main",
      items: [
        { kind: "user_input", seq: 1, commandId: "u1", parts: [{ type: "text", text: "go" }] },
        turn3A,
      ],
      target: prefixedTarget,
      catalogRev: "c1",
      policyRev: "p1",
      modelPort: emptyPort,
      lossyModalityPolicy: "reject",
    });
    expect(preview3A).toEqual(view3A.fullProjectedMessages[1]);
    const remapped3A = (
      view3A.fullProjectedMessages[1]!.blocks[0] as Extract<
        (typeof view3A.fullProjectedMessages)[number]["blocks"][number],
        { type: "tool_call" }
      >
    ).providerCallId;
    expect(remapped3A).toMatch(/^call_[A-Za-z0-9]{8}$/);
    expect(remapped3A.length).toBe(13);

    // Impossible constraint (`maxToolCallIdLength: 3` vs `^call_[a-z]{8}$`) surfaces explicit CapabilityMismatchError!
    expect(() =>
      proj.project({
        branchId: "main",
        items: [
          { kind: "user_input", seq: 1, commandId: "u1", parts: [{ type: "text", text: "go" }] },
          turn3A,
        ],
        target: { ...DEFAULT_TARGET, model: "impossible", maxToolCallIdLength: 3, toolCallIdPattern: /^call_[a-z]{8}$/ },
        catalogRev: "c1",
        policyRev: "p1",
        modelPort: emptyPort,
        lossyModalityPolicy: "reject",
      }),
    ).toThrow(CapabilityMismatchError);

    // 3B: Synthetic model with exact `countInputTokensUpperBound` returning 523 under `contextWindow: 512, maxOutputTokens: 1` (available=511)
    // MUST reject compaction candidate BEFORE committing `compaction_adopted`!
    {
      const j3B = new MemoryJournal();
      let step3B = 0;
      const eng3B = createAgentEngine({
        journal: j3B,
        modelPort: {
          canContinue: () => false,
          countInputTokensUpperBound: (req) => {
            // Post-compaction candidate still measures 523 > 511 available!
            if (req.attemptId.endsWith(":compaction-check")) {
              return 523;
            }
            return 523;
          },
          async *stream() {
            step3B += 1;
            if (step3B === 1) {
              yield { type: "turn_start", frameSeq: 1 };
              yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "t1", name: "p_read" };
              yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "t1", argsFragment: "{}" };
              yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "t1" };
              yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
              return;
            }
            yield {
              type: "stream_error",
              frameSeq: 1,
              error: new Error("context length exceeded"),
              contextOverflow: true,
              retryable: false,
            };
          },
        },
      });
      const h3B = await eng3B.open(
        "r13-3b-overflow",
        {
          target: { ...DEFAULT_TARGET, contextWindow: 512, maxOutputTokens: 1 },
          maxOutputTokens: 1,
          input: "start",
          tools: [
            {
              name: "p_read",
              schema: { type: "object", properties: {} },
              effectClass: "pure_read",
              execute: async () => "small-result",
            },
          ],
          contextTransform: createContextTransformPipeline({
            summarizeOnOverflow: async () => "Short summary that still measures 523 tokens",
          }),
        },
        "in-r13-3b",
      );
      const t3B = await h3B.waitForTerminal();
      expect(t3B.status).toBe("limit_exceeded");
      expect(t3B.error?.code).toBe("context_overflow");
      const snap3B = await j3B.snapshot("r13-3b-overflow");
      expect(snap3B?.facts.some((f) => f.type === "compaction_adopted")).toBe(false);
      expect(snap3B?.items.some((i) => i.kind === "compaction_checkpoint")).toBe(false);
    }

    // 3C: Two concurrent runs sharing ONE `createContextTransformPipeline` instance with default `branchId = "main"`
    // MUST NOT block or steal each other's speculative pre-compaction candidate, and `onRunClosed` cleans up!
    {
      let releaseSummaryA!: () => void;
      const summaryAP = new Promise<void>((r) => {
        releaseSummaryA = r;
      });
      let summaryAStarted!: () => void;
      const summaryAStartedP = new Promise<void>((r) => {
        summaryAStarted = r;
      });
      const startedLabels: string[] = [];
      const sharedPipeline = createContextTransformPipeline({
        speculativePreCompaction: {
          enabled: true,
          triggerRatio: 0.1,
          async summarize(slice) {
            const firstUser = slice.find((i) => i.kind === "user_input");
            const label =
              firstUser && firstUser.kind === "user_input"
                ? (firstUser.parts[0] as { text: string }).text
                : "unknown";
            startedLabels.push(label);
            if (label === "RUN_A_HISTORY") {
              summaryAStarted();
              await summaryAP;
            }
            return `summary-for-${label}`;
          },
        },
      });

      const itemsRunA: CanonicalItem[] = [
        { kind: "user_input", seq: 1, commandId: "a1", parts: [{ type: "text", text: "RUN_A_HISTORY" }] },
        { kind: "user_input", seq: 2, commandId: "a2", parts: [{ type: "text", text: "a-2" }] },
        { kind: "user_input", seq: 3, commandId: "a3", parts: [{ type: "text", text: "a-3" }] },
        { kind: "user_input", seq: 4, commandId: "a4", parts: [{ type: "text", text: "a-4" }] },
      ];
      const itemsRunB: CanonicalItem[] = [
        { kind: "user_input", seq: 1, commandId: "b1", parts: [{ type: "text", text: "RUN_B_HISTORY" }] },
        { kind: "user_input", seq: 2, commandId: "b2", parts: [{ type: "text", text: "b-2" }] },
        { kind: "user_input", seq: 3, commandId: "b3", parts: [{ type: "text", text: "b-3" }] },
        { kind: "user_input", seq: 4, commandId: "b4", parts: [{ type: "text", text: "b-4" }] },
      ];

      // Both runs use default `branchId: "main"`, differentiated by `runId`!
      await sharedPipeline.beforeModelStep!({
        runId: "run-A",
        step: 1,
        branchId: "main",
        target: DEFAULT_TARGET,
        items: itemsRunA,
        policyRev: "p1",
        estimatedInputTokens: 50_000,
        contextWindow: 100_000,
      });
      await summaryAStartedP;
      await sharedPipeline.beforeModelStep!({
        runId: "run-B",
        step: 1,
        branchId: "main",
        target: DEFAULT_TARGET,
        items: itemsRunB,
        policyRev: "p1",
        estimatedInputTokens: 50_000,
        contextWindow: 100_000,
      });
      await new Promise((r) => setTimeout(r, 15));
      expect(startedLabels).toEqual(["RUN_A_HISTORY", "RUN_B_HISTORY"]);

      // Run B retrieves its own summary while Run A is still blocked; Run A does NOT steal B's summary!
      const resAStillPending = await sharedPipeline.beforeModelStep!({
        runId: "run-A",
        step: 2,
        branchId: "main",
        target: DEFAULT_TARGET,
        items: itemsRunA,
        policyRev: "p1",
        estimatedInputTokens: 50_000,
        contextWindow: 100_000,
      });
      expect(resAStillPending?.compactionCandidate).toBeUndefined();

      const resBReady = await sharedPipeline.beforeModelStep!({
        runId: "run-B",
        step: 2,
        branchId: "main",
        target: DEFAULT_TARGET,
        items: itemsRunB,
        policyRev: "p1",
        estimatedInputTokens: 50_000,
        contextWindow: 100_000,
      });
      expect(resBReady?.compactionCandidate?.summaryText).toBe("summary-for-RUN_B_HISTORY");

      // Release A -> A receives its own summary (not stolen by B); closing run-A clears any unclaimed state!
      releaseSummaryA();
      await new Promise((r) => setTimeout(r, 15));
      const resAReady = await sharedPipeline.beforeModelStep!({
        runId: "run-A",
        step: 3,
        branchId: "main",
        target: DEFAULT_TARGET,
        items: itemsRunA,
        policyRev: "p1",
        estimatedInputTokens: 50_000,
        contextWindow: 100_000,
      });
      expect(resAReady?.compactionCandidate?.summaryText).toBe("summary-for-RUN_A_HISTORY");

      // Closing run-A while a new speculative summary is ready/in-flight discards it cleanly!
      sharedPipeline.onRunClosed!({ runId: "run-A", branchId: "main" });
      await new Promise((r) => setTimeout(r, 15));
      const afterClose = await sharedPipeline.beforeModelStep!({
        runId: "run-A",
        step: 4,
        branchId: "main",
        target: DEFAULT_TARGET,
        items: itemsRunA,
        policyRev: "p1",
        estimatedInputTokens: 100,
        contextWindow: 100_000,
      });
      expect(afterClose?.compactionCandidate).toBeUndefined();
    }
  });

  it("R14-#1: enforces live revoke_permission & catalog drift at final post-onToolDispatched boundary (direct + nested) and deduplicates same-slot calls by canonical parsed args digest", async () => {
    // 1A: revoke_permission AND live updateToolCatalog drift arriving during paused onToolDispatched
    // MUST block execution (0 execute calls) with denied settlement and zero leaked locks (direct + nested)!
    for (const mode of ["direct", "nested"] as const) {
      for (const trigger of ["revoke", "catalog_drift"] as const) {
        const baseJournal = new MemoryJournal();
        let dispatchPaused!: () => void;
        const dispatchPausedP = new Promise<void>((r) => {
          dispatchPaused = r;
        });
        let releaseDispatch!: () => void;
        const releaseDispatchP = new Promise<void>((r) => {
          releaseDispatch = r;
        });
        let pausedOnce = false;
        const delayedJournal: JournalPort = {
          isDurable: false,
          admitStart: baseJournal.admitStart.bind(baseJournal),
      openRun: (i) => baseJournal.openRun(i),
          read: (r, v) => baseJournal.read(r, v),
          snapshot: (r) => baseJournal.snapshot(r),
          async append(runId, expectedVersion, writerEpoch, entries) {
            if (
              !pausedOnce &&
              entries.some((e) => e.kind === "dispatch_intent" && e.toolName === "guarded_tool")
            ) {
              pausedOnce = true;
              dispatchPaused();
              await releaseDispatchP;
            }
            return baseJournal.append(runId, expectedVersion, writerEpoch, entries);
          },
        };

        const locks = new ResourceLockCoordinator();
        let execCount = 0;
        const guardedTool: EngineToolSpec = {
          name: "guarded_tool",
          schema: { type: "object", properties: {} },
          effectClass: "stateful_local",
          conflictDomain: "fs",
          resolveResources: () => [`res:r14-1a-${mode}-${trigger}`],
          execute: async () => {
            execCount += 1;
            return "MUST_NOT_RUN";
          },
        };
        const allowAll = new DefaultPolicyGate({ allowedTools: ["guarded_tool", "run_tool_batch"] });
        let step = 0;
        const eng = createAgentEngine({
          journal: delayedJournal,
          lockCoordinator: locks,
          modelPort: {
            canContinue: () => false,
            async *stream() {
              step += 1;
              if (step === 1) {
                yield { type: "turn_start", frameSeq: 1 };
                if (mode === "nested") {
                  yield {
                    type: "tool_call_start",
                    frameSeq: 2,
                    sourceIndex: 0,
                    providerCallId: "nb1",
                    name: "run_tool_batch",
                  };
                  yield {
                    type: "tool_call_delta",
                    frameSeq: 3,
                    sourceIndex: 0,
                    providerCallId: "nb1",
                    argsFragment: '{"calls":[{"name":"guarded_tool","args":{}}]}',
                  };
                  yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "nb1" };
                } else {
                  yield {
                    type: "tool_call_start",
                    frameSeq: 2,
                    sourceIndex: 0,
                    providerCallId: "d1",
                    name: "guarded_tool",
                  };
                  yield {
                    type: "tool_call_delta",
                    frameSeq: 3,
                    sourceIndex: 0,
                    providerCallId: "d1",
                    argsFragment: "{}",
                  };
                  yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "d1" };
                }
                yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
                return;
              }
              yield { type: "turn_start", frameSeq: 1 };
              yield { type: "text_delta", frameSeq: 2, text: "done" };
              yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
            },
          },
        });

        const runId = `r14-1a-${mode}-${trigger}`;
        const h = await eng.open(
          runId,
          {
            target: DEFAULT_TARGET,
            input: "go",
            tools: [guardedTool],
            governance: { policyGate: allowAll },
            ...(mode === "nested"
              ? { toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: allowAll }) }
              : {}),
          },
          `in-${runId}`,
        );
        await dispatchPausedP;
        if (trigger === "revoke") {
          const rec = await eng.submit(h, `rev-${runId}`, {
            type: "revoke_permission",
            toolName: "guarded_tool",
          });
          expect(rec.status).toBe("consumed");
        } else {
          eng.updateToolCatalog!(runId, [], "cat-removed-v2");
        }
        releaseDispatch();
        const term = await h.waitForTerminal();
        expect(term.status).toBe("completed");
        expect(execCount).toBe(0);
        expect(locks.activeHoldCount).toBe(0);

        const snap = (await h.getSnapshot())!;
        if (mode === "direct") {
          const settled = snap.items.find(
            (i): i is Extract<CanonicalItem, { kind: "tool_settlement" }> =>
              i.kind === "tool_settlement" && i.toolName === "guarded_tool",
          );
          expect(settled?.status).toBe("denied");
          expect(settled?.notStartedReason).toBe(
            trigger === "revoke" ? "permission_revoked" : "tool_removed",
          );
        } else {
          const nestedFact = snap.facts.find(
            (f): f is Extract<FactEvent, { type: "tool_settled" }> =>
              f.type === "tool_settled" && f.settlement.toolName === "guarded_tool",
          );
          expect(nestedFact?.settlement.status).toBe("denied");
          expect(nestedFact?.settlement.notStartedReason).toBe(
            trigger === "revoke" ? "permission_revoked" : "tool_removed",
          );
        }
      }
    }

    // 1B: Same-slot duplicate complete call with reordered JSON keys deduplicates idempotently (1 exec, completed),
    // while differing values OR incomplete post-close retransmission fail closed (0 exec)!
    const runDupCase = async (
      secondMode: "same_canonical" | "conflicting_value" | "incomplete_unclosed",
    ) => {
      let runs = 0;
      const tool: EngineToolSpec = {
        name: "dup_tool",
        schema: {
          type: "object",
          properties: { a: { type: "number" }, b: { type: "number" } },
          required: ["a", "b"],
        },
        effectClass: "stateful_local",
        conflictDomain: "fs",
        resolveResources: () => ["res:dup-14"],
        execute: async () => {
          runs += 1;
          return "ok";
        },
      };
      let step = 0;
      const eng = createAgentEngine({
        modelPort: {
          canContinue: () => false,
          async *stream() {
            step += 1;
            if (step === 1) {
              yield { type: "turn_start", frameSeq: 1 };
              yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "c1", name: "dup_tool" };
              yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "c1", argsFragment: '{"a":1,"b":2}' };
              yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "c1" };
              yield { type: "tool_call_start", frameSeq: 5, sourceIndex: 0, providerCallId: "c1", name: "dup_tool" };
              if (secondMode === "same_canonical") {
                yield { type: "tool_call_delta", frameSeq: 6, sourceIndex: 0, providerCallId: "c1", argsFragment: '{"b":2, "a":1}' };
                yield { type: "tool_call_end", frameSeq: 7, sourceIndex: 0, providerCallId: "c1" };
              } else if (secondMode === "conflicting_value") {
                yield { type: "tool_call_delta", frameSeq: 6, sourceIndex: 0, providerCallId: "c1", argsFragment: '{"a":1,"b":3}' };
                yield { type: "tool_call_end", frameSeq: 7, sourceIndex: 0, providerCallId: "c1" };
              } else {
                // Incomplete unclosed retransmission (no second tool_call_end)
                yield { type: "tool_call_delta", frameSeq: 6, sourceIndex: 0, providerCallId: "c1", argsFragment: '{"a":1' };
              }
              yield { type: "turn_end", frameSeq: 8, stopReason: "tool_use" };
              return;
            }
            yield { type: "turn_start", frameSeq: 1 };
            yield { type: "text_delta", frameSeq: 2, text: "finished" };
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
          },
        },
      });
      const h = await eng.open(
        `r14-1b-${secondMode}`,
        { target: DEFAULT_TARGET, input: "go", tools: [tool] },
        `in-1b-${secondMode}`,
      );
      const term = await h.waitForTerminal();
      const snap = await h.getSnapshot();
      return { runs, term, snap };
    };

    const sameRes = await runDupCase("same_canonical");
    expect(sameRes.runs).toBe(1);
    expect(sameRes.term.status).toBe("completed");

    const conflictRes = await runDupCase("conflicting_value");
    expect(conflictRes.runs).toBe(0);
    expect(conflictRes.term.status).toBe("failed");

    const incompleteRes = await runDupCase("incomplete_unclosed");
    expect(incompleteRes.runs).toBe(0);
    const incompleteSettlement = incompleteRes.snap?.items.find(
      (i): i is Extract<CanonicalItem, { kind: "tool_settlement" }> => i.kind === "tool_settlement",
    );
    expect(incompleteSettlement?.notStartedReason).toBe("protocol_conflict");
  });

  it("R14-#2: preserves authoritative replayable facts and exact 1-based observe() cursors past 256+ closed runs on both default and injected MemoryJournal while compacting heavy items", async () => {
    for (const useInjectedJournal of [false, true] as const) {
      const injected = useInjectedJournal ? new MemoryJournal() : undefined;
      let invoiceCalls = 0;
      const eng = createAgentEngine({
        ...(injected ? { journal: injected } : {}),
        modelPort: {
          canContinue: () => false,
          async *stream(req) {
            if (req.runId === "r14-2-first") invoiceCalls += 1;
            yield { type: "turn_start", frameSeq: 1 };
            yield { type: "text_delta", frameSeq: 2, text: `out:${req.runId}` };
            yield {
              type: "turn_end",
              frameSeq: 3,
              stopReason: "end_turn",
              usage: {
                totalInputTokens: 10,
                uncachedInputTokens: 10,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                outputTokens: 4,
                authoritative: true,
              },
            };
          },
        },
      });

      const firstSpec: EngineRunSpec = { target: DEFAULT_TARGET, input: "first-payload" };
      const first = await eng.open("r14-2-first", firstSpec, "in-first");
      expect(first.created).toBe(true);
      expect((await first.waitForTerminal()).status).toBe("completed");

      const beforeAll: { cursor: number; type: string }[] = [];
      for await (const env of eng.observe(first, 0)) {
        if (env.event.channel === "fact") {
          beforeAll.push({ cursor: env.cursor, type: env.event.type });
        }
      }
      expect(beforeAll).toEqual([
        { cursor: 1, type: "run_opened" },
        { cursor: 2, type: "budget_updated" },
        { cursor: 3, type: "turn_committed" },
        { cursor: 4, type: "run_terminal" },
      ]);

      // Complete 257 unrelated short runs to cross default `maxClosedRuns = 256` compaction threshold!
      for (let i = 0; i < 257; i++) {
        const h = await eng.open(
          `r14-2-short-${i}`,
          { target: DEFAULT_TARGET, input: `s-${i}` },
          `in-s-${i}`,
        );
        await h.waitForTerminal();
      }

      // Replaying from a fact cursor must preserve the entire original suffix.
      const afterFrom1: { cursor: number; type: string }[] = [];
      for await (const env of eng.observe(first, 1)) {
        if (env.event.channel === "fact") {
          afterFrom1.push({ cursor: env.cursor, type: env.event.type });
        }
      }
      expect(afterFrom1).toEqual(beforeAll.slice(1));

      // The same positions remain addressable after compaction.
      const afterFrom0: { cursor: number; type: string }[] = [];
      for await (const env of eng.observe(first, 0)) {
        if (env.event.channel === "fact") {
          afterFrom0.push({ cursor: env.cursor, type: env.event.type });
        }
      }
      expect(afterFrom0).toEqual(beforeAll);

      const afterTurn: unknown[] = [];
      for await (const env of eng.observe(first, 3)) afterTurn.push(env);
      expect(afterTurn).toMatchObject([{ cursor: 4, event: { type: "run_terminal" } }]);
      expect((await eng.observe(first, 4)[Symbol.asyncIterator]().next()).done).toBe(true);
      expect((await first.getSnapshot())?.items).toEqual([]);
      const retryOpen = await eng.open("r14-2-first", firstSpec, "in-first");
      expect(retryOpen.created).toBe(false);
      expect(invoiceCalls).toBe(1);
    }
  });

  it("R14-#3: supports uppercase/affix/adapter toolCallId encoding, prioritizes model countInputTokensUpperBound before heuristic compaction veto, and uses collision-free 2-tuple scope keys with zero-leak onRunClosed", async () => {
    // 3A: `^call_[A-Z]{8}$`, `^call_[a-z]{6}_v1$`, and custom `formatToolCallId` encoder + impossible throws CapabilityMismatchError
    {
      const projector = new SendViewProjector();
      const { port } = makeScriptedModelPort([]);
      const calls = Array.from({ length: 6 }, (_, i) => ({
        type: "tool_call" as const,
        callKey: `att:raw-${i}`,
        providerCallId: `raw_bad_id_${i}_999999`,
        sourceIndex: i,
        name: "t",
        args: {},
        argsDigest: "d",
        effectIdempotencyKey: `ik-${i}`,
      }));
      const turn: Extract<CanonicalItem, { kind: "assistant_turn" }> = {
        kind: "assistant_turn",
        seq: 2,
        attemptId: "att-3a",
        origin: DEFAULT_TARGET,
        blocks: calls,
        stopReason: "tool_use",
      };
      const items: CanonicalItem[] = [
        { kind: "user_input", seq: 1, commandId: "u1", parts: [{ type: "text", text: "go" }] },
        turn,
      ];

      const customAdapterPort: ModelPort = {
        ...port,
        formatToolCallId: ({ rawId, attempt }) => {
          const alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
          const hex = crypto
            .createHash("sha256")
            .update(`${rawId}#${attempt}`, "utf8")
            .digest();
          const body = `${alpha[hex[0]! % 26]}${alpha[hex[1]! % 26]}${alpha[hex[2]! % 26]}${alpha[hex[3]! % 26]}`;
          return `X/${body}/OK`;
        },
      };

      for (const entry of [
        {
          target: {
            ...DEFAULT_TARGET,
            model: "upper-prefixed",
            maxToolCallIdLength: 16,
            toolCallIdPattern: /^call_[A-Z]{8}$/,
          } satisfies ModelTargetDescriptor,
          usePort: port,
        },
        {
          target: {
            ...DEFAULT_TARGET,
            model: "affixed-lower",
            maxToolCallIdLength: 16,
            toolCallIdPattern: /^call_[a-z]{6}_v1$/,
          } satisfies ModelTargetDescriptor,
          usePort: port,
        },
        {
          target: {
            ...DEFAULT_TARGET,
            model: "custom-adapter",
            maxToolCallIdLength: 16,
            toolCallIdPattern: /^X\/[A-Z]{4}\/OK$/,
          } satisfies ModelTargetDescriptor,
          usePort: customAdapterPort,
        },
      ]) {
        const specTarget = entry.target;
        const preview = projector.previewAssistantTurnMessage(turn, specTarget, {
          modelPort: entry.usePort,
        });
        const view = projector.project({
          branchId: "main",
          items,
          target: specTarget,
          catalogRev: "c1",
          policyRev: "p1",
          modelPort: entry.usePort,
          lossyModalityPolicy: "reject",
        });
        expect(preview).toEqual(view.fullProjectedMessages[1]);
        const mappedIds = preview!.blocks
          .filter((b): b is Extract<typeof b, { type: "tool_call" }> => b.type === "tool_call")
          .map((b) => b.providerCallId);
        expect(new Set(mappedIds).size).toBe(6);
        for (const id of mappedIds) {
          expect(id.length).toBeLessThanOrEqual(specTarget.maxToolCallIdLength!);
          expect(id).toMatch(specTarget.toolCallIdPattern!);
        }
      }

      expect(() =>
        projector.previewAssistantTurnMessage(turn, {
          ...DEFAULT_TARGET,
          model: "impossible",
          maxToolCallIdLength: 3,
          toolCallIdPattern: /^call_[A-Z]{8}$/,
        }),
      ).toThrow(CapabilityMismatchError);
    }

    // 3B: 2,800-char repetitive summary with model `countInputTokensUpperBound` returning 300 (<= 511)
    // MUST query model counter (NOT be pre-vetoed by bytes/4 heuristic), adopt compaction, and complete!
    {
      const run3ItemOverflow = async (opts: {
        readonly summaryText: string;
        readonly reportedTokens?: number;
      }) => {
        let compactionCountQueries = 0;
        let step = 0;
        const target512: ModelTargetDescriptor = {
          ...DEFAULT_TARGET,
          contextWindow: 512,
          maxOutputTokens: 1,
        };
        const eng = createAgentEngine({
          modelPort: {
            canContinue: () => false,
            ...(opts.reportedTokens !== undefined
              ? {
                  async countInputTokensUpperBound(req) {
                    if (req.attemptId.endsWith(":compaction-check")) {
                      compactionCountQueries += 1;
                    }
                    return opts.reportedTokens!;
                  },
                }
              : {}),
            async *stream() {
              step += 1;
              if (step === 1 || step === 2) {
                yield { type: "turn_start", frameSeq: 1 };
                yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: `t${step}`, name: "noop" };
                yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: `t${step}`, argsFragment: "{}" };
                yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: `t${step}` };
                yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
                return;
              }
              if (step === 3) {
                yield {
                  type: "stream_error",
                  frameSeq: 1,
                  error: new Error("context_length_exceeded"),
                  contextOverflow: true,
                  retryable: false,
                };
                return;
              }
              yield { type: "turn_start", frameSeq: 1 };
              yield { type: "text_delta", frameSeq: 2, text: "recovered-3b" };
              yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
            },
          },
        });
        const noopTool: EngineToolSpec = {
          name: "noop",
          schema: { type: "object", properties: {} },
          effectClass: "pure_read",
          execute: async () => "ok",
        };
        const pipeline = createContextTransformPipeline({
          summarizeOnOverflow: async () => opts.summaryText,
        });
        const runId = `r14-3b-3i-${opts.summaryText.length}-${opts.reportedTokens ?? "none"}`;
        const h = await eng.open(
          runId,
          { target: target512, maxOutputTokens: 1, input: "initial-msg", tools: [noopTool], contextTransform: pipeline },
          `in-${runId}`,
        );
        const term = await h.waitForTerminal();
        const snap = (await h.getSnapshot())!;
        const adopted = snap.facts.filter((f) => f.type === "compaction_adopted").length;
        return { term, adopted, compactionCountQueries };
      };

      // 2,800 repetitive chars where model counter says 300 (<= 511): MUST query counter 1x, adopt, and complete!
      const longRepFit = await run3ItemOverflow({ summaryText: "a".repeat(2800), reportedTokens: 300 });
      expect(longRepFit.compactionCountQueries).toBe(1);
      expect(longRepFit.adopted).toBe(1);
      expect(longRepFit.term.status).toBe("completed");
      expect(longRepFit.term.finalOutputText).toBe("recovered-3b");

      // Short summary where model counter says 523 (> 511): MUST query counter 1x and reject!
      const shortOver = await run3ItemOverflow({ summaryText: "short-sum-12", reportedTokens: 523 });
      expect(shortOver.compactionCountQueries).toBe(1);
      expect(shortOver.adopted).toBe(0);
      expect(shortOver.term.status).toBe("limit_exceeded");
      expect(shortOver.term.error?.code).toBe("context_overflow");

      // Without model counter, 2,800-char summary (~700+ tokens > 511) MUST still be rejected by fallback!
      const noCounterOver = await run3ItemOverflow({ summaryText: "a".repeat(2800) });
      expect(noCounterOver.compactionCountQueries).toBe(0);
      expect(noCounterOver.adopted).toBe(0);
      expect(noCounterOver.term.status).toBe("limit_exceeded");
      expect(noCounterOver.term.error?.code).toBe("context_overflow");
    }

    // 3C: Unambiguous 2-tuple identity `("project|east","main")` vs `("project","east|main")` + late callback discard on `onRunClosed`
    {
      let releaseLate!: () => void;
      const lateGateP = new Promise<void>((r) => {
        releaseLate = r;
      });
      const pipeline = createContextTransformPipeline({
        speculativePreCompaction: {
          enabled: true,
          triggerRatio: 0.4,
          summarize: async (prefix) => {
            const first = prefix[0];
            const label =
              first && first.kind === "user_input" && first.parts[0]?.type === "text"
                ? first.parts[0].text
                : "unknown";
            if (label === "LATE_CLOSED_RUN") {
              await lateGateP;
            }
            return `sum-${label}`;
          },
        },
      });
      const makeItems = (label: string): CanonicalItem[] => [
        { kind: "user_input", seq: 1, commandId: "u1", parts: [{ type: "text", text: label }] },
        { kind: "user_input", seq: 2, commandId: "u2", parts: [{ type: "text", text: `${label}-2` }] },
        { kind: "user_input", seq: 3, commandId: "u3", parts: [{ type: "text", text: `${label}-3` }] },
      ];

      // Launch for ("project|east", "main")
      await pipeline.beforeModelStep!({
        runId: "project|east",
        step: 1,
        branchId: "main",
        target: DEFAULT_TARGET,
        items: makeItems("A"),
        policyRev: "p1",
        estimatedInputTokens: 60_000,
        contextWindow: 100_000,
      });
      await new Promise((r) => setTimeout(r, 15));

      // ("project", "east|main") MUST NOT collide with or steal ("project|east", "main")'s ready candidate!
      const resSecond = await pipeline.beforeModelStep!({
        runId: "project",
        step: 1,
        branchId: "east|main",
        target: DEFAULT_TARGET,
        items: makeItems("B"),
        policyRev: "p1",
        estimatedInputTokens: 60_000,
        contextWindow: 100_000,
      });
      expect(resSecond?.compactionCandidate).toBeUndefined();

      // ("project|east", "main") STILL receives its own `sum-A`!
      const resFirst = await pipeline.beforeModelStep!({
        runId: "project|east",
        step: 2,
        branchId: "main",
        target: DEFAULT_TARGET,
        items: makeItems("A"),
        policyRev: "p1",
        estimatedInputTokens: 100,
        contextWindow: 100_000,
      });
      expect(resFirst?.compactionCandidate?.branchId).toBe("main");
      expect(resFirst?.compactionCandidate?.summaryText).toBe("sum-A");

      await new Promise((r) => setTimeout(r, 15));
      const resSecondReady = await pipeline.beforeModelStep!({
        runId: "project",
        step: 2,
        branchId: "east|main",
        target: DEFAULT_TARGET,
        items: makeItems("B"),
        policyRev: "p1",
        estimatedInputTokens: 100,
        contextWindow: 100_000,
      });
      expect(resSecondReady?.compactionCandidate?.branchId).toBe("east|main");
      expect(resSecondReady?.compactionCandidate?.summaryText).toBe("sum-B");

      // Start speculative summary on `late-run`, close it BEFORE summarize resolves, then resolve late -> MUST NOT write back!
      await pipeline.beforeModelStep!({
        runId: "late-run",
        step: 1,
        branchId: "main",
        target: DEFAULT_TARGET,
        items: makeItems("LATE_CLOSED_RUN"),
        policyRev: "p1",
        estimatedInputTokens: 60_000,
        contextWindow: 100_000,
      });
      pipeline.onRunClosed!({ runId: "late-run", branchId: "main" });
      releaseLate();
      await new Promise((r) => setTimeout(r, 20));
      const afterLate = await pipeline.beforeModelStep!({
        runId: "late-run",
        step: 2,
        branchId: "main",
        target: DEFAULT_TARGET,
        items: makeItems("LATE_CLOSED_RUN"),
        policyRev: "p1",
        estimatedInputTokens: 100,
        contextWindow: 100_000,
      });
      expect(afterLate?.compactionCandidate).toBeUndefined();
    }
  });

  it("R15: threads adapter formatToolCallId & stateful /g regex cleanly through engine.open(), preserves historical ID occupation in cross-model preview, and retains __proto__ own properties in canonical digests & schema validation", async () => {
    // 15A: Public `createAgentEngine().open()` 2-step roundtrip with adapter `ModelPort.formatToolCallId`,
    // stateful `/g` `toolCallIdPattern`, pure-data journal snapshots, same-key idempotency, and regex-change IdempotencyConflictError!
    for (const mode of ["adapter_encoder", "global_regex"] as const) {
      let step = 0;
      let toolCalls = 0;
      let capturedStep2CallId = "";
      let capturedStep2ResultId = "";
      const expectedRegex = mode === "adapter_encoder" ? /^X\/[A-Z]{4}\/OK$/ : /^call_[A-Z]{8}$/;
      const targetA: ModelTargetDescriptor =
        mode === "adapter_encoder"
          ? {
              ...DEFAULT_TARGET,
              model: "r15-adapter-model",
              maxToolCallIdLength: 16,
              toolCallIdPattern: /^X\/[A-Z]{4}\/OK$/,
            }
          : {
              ...DEFAULT_TARGET,
              model: "r15-global-regex-model",
              maxToolCallIdLength: 16,
              toolCallIdPattern: /^call_[A-Z]{8}$/g,
            };
      const targetDifferentPattern: ModelTargetDescriptor =
        mode === "adapter_encoder"
          ? {
              ...targetA,
              toolCallIdPattern: /^X\/[0-9]{4}\/OK$/,
            }
          : {
              ...targetA,
              toolCallIdPattern: /^call_[0-9]{8}$/g,
            };

      const readTool: EngineToolSpec = {
        name: "r15_read",
        schema: { type: "object", properties: {} },
        effectClass: "pure_read",
        execute: async () => {
          toolCalls += 1;
          return "read-ok";
        },
      };
      const eng = createAgentEngine({
        modelPort: {
          canContinue: () => true,
          ...(mode === "adapter_encoder"
            ? {
                formatToolCallId: ({ rawId, attempt }) => {
                  const alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
                  const digest = crypto
                    .createHash("sha256")
                    .update(`${rawId}#${attempt}`, "utf8")
                    .digest();
                  return `X/${alpha[digest[0]! % 26]}${alpha[digest[1]! % 26]}${alpha[digest[2]! % 26]}${alpha[digest[3]! % 26]}/OK`;
                },
              }
            : {}),
          async *stream(req) {
            step += 1;
            if (step === 1) {
              yield { type: "turn_start", frameSeq: 1, responseId: "r15_resp_1" };
              yield {
                type: "tool_call_start",
                frameSeq: 2,
                sourceIndex: 0,
                providerCallId: "raw_nonconforming_id_999999999",
                name: "r15_read",
              };
              yield {
                type: "tool_call_delta",
                frameSeq: 3,
                sourceIndex: 0,
                providerCallId: "raw_nonconforming_id_999999999",
                argsFragment: "{}",
              };
              yield {
                type: "tool_call_end",
                frameSeq: 4,
                sourceIndex: 0,
                providerCallId: "raw_nonconforming_id_999999999",
              };
              yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use", responseId: "r15_resp_1" };
              return;
            }
            for (const msg of req.messages) {
              for (const b of msg.blocks) {
                if (b.type === "tool_call") capturedStep2CallId = b.providerCallId;
                if (b.type === "tool_result") capturedStep2ResultId = b.toolCallId;
              }
            }
            yield { type: "turn_start", frameSeq: 1, responseId: "r15_resp_2" };
            yield { type: "text_delta", frameSeq: 2, text: "r15-done" };
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn", responseId: "r15_resp_2" };
          },
        },
      });

      const specA: EngineRunSpec = { target: targetA, input: "go", tools: [readTool] };
      const h1 = await eng.open(`r15-15a-${mode}`, specA, `in-15a-${mode}`);
      expect(h1.created).toBe(true);
      const term = await h1.waitForTerminal();
      expect(term.status).toBe("completed");
      expect(term.finalOutputText).toBe("r15-done");
      expect(toolCalls).toBe(1);
      expect(capturedStep2ResultId).toMatch(expectedRegex);
      if (capturedStep2CallId) {
        expect(capturedStep2CallId).toBe(capturedStep2ResultId);
      }

      const snap = (await h1.getSnapshot())!;
      const turnItem = snap.items.find(
        (i): i is Extract<CanonicalItem, { kind: "assistant_turn" }> => i.kind === "assistant_turn",
      );
      expect(turnItem).toBeDefined();
      expect("toolCallIdPattern" in turnItem!.origin).toBe(false);

      // Identical key + identical target pattern -> idempotent `created: false`
      const hRetry = await eng.open(`r15-15a-${mode}`, specA, `in-15a-${mode}`);
      expect(hRetry.created).toBe(false);
      expect(toolCalls).toBe(1);

      // Identical key + DIFFERENT `toolCallIdPattern` -> MUST throw `IdempotencyConflictError`!
      await expect(
        eng.open(
          `r15-15a-${mode}`,
          { target: targetDifferentPattern, input: "go", tools: [readTool] },
          `in-15a-${mode}`,
        ),
      ).rejects.toThrow(IdempotencyConflictError);
    }

    // 15B: Cross-model switch on the same `SendViewProjector` MUST account for historical ID occupation
    // so `previewAssistantTurnMessage(newTurn, newTarget)` matches full `project([...history, newTurn], newTarget)` (`"B"`, not `"A"`)!
    {
      const projector = new SendViewProjector();
      const seqPort: ModelPort = {
        canContinue: () => false,
        formatToolCallId: ({ attempt }) => ["A", "B", "C", "D"][attempt],
        async *stream() {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "turn_end", frameSeq: 2, stopReason: "end_turn" };
        },
      };
      const oldTarget: ModelTargetDescriptor = { ...DEFAULT_TARGET, model: "old-model" };
      const newTarget: ModelTargetDescriptor = {
        ...DEFAULT_TARGET,
        model: "single-letter-model",
        maxToolCallIdLength: 1,
        toolCallIdPattern: /^[A-Z]$/,
      };
      const histItems: CanonicalItem[] = [
        { kind: "user_input", seq: 1, commandId: "u1", parts: [{ type: "text", text: "hi" }] },
        {
          kind: "assistant_turn",
          seq: 2,
          attemptId: "att-1",
          origin: oldTarget,
          stopReason: "tool_use",
          blocks: [
            {
              type: "tool_call",
              callKey: "att-1:hist_call",
              providerCallId: "hist_call_long",
              sourceIndex: 0,
              name: "t",
              args: {},
              argsDigest: "d",
              effectIdempotencyKey: "ik-1",
            },
          ],
        },
        {
          kind: "tool_settlement",
          seq: 3,
          callKey: "att-1:hist_call",
          providerCallId: "hist_call_long",
          toolName: "t",
          status: "ok",
          content: [{ type: "text", text: "ok" }],
          isError: false,
        },
      ];
      const newTurn: Extract<CanonicalItem, { kind: "assistant_turn" }> = {
        kind: "assistant_turn",
        seq: 4,
        attemptId: "att-2",
        origin: newTarget,
        stopReason: "tool_use",
        blocks: [
          {
            type: "tool_call",
            callKey: "att-2:next_call",
            providerCallId: "next_call_long",
            sourceIndex: 0,
            name: "t",
            args: {},
            argsDigest: "d",
            effectIdempotencyKey: "ik-2",
          },
        ],
      };

      // Step 1: Project history on oldTarget
      projector.project({
        branchId: "main",
        items: histItems,
        target: oldTarget,
        catalogRev: "c1",
        policyRev: "p1",
        modelPort: seqPort,
        lossyModalityPolicy: "reject",
      });

      // Step 2: Switch to newTarget -> preview MUST assign "B" (history claims "A"), matching full project!
      const previewNew = projector.previewAssistantTurnMessage(newTurn, newTarget, {
        modelPort: seqPort,
      });
      const fullNew = projector.project({
        branchId: "main",
        items: [...histItems, newTurn],
        target: newTarget,
        catalogRev: "c1",
        policyRev: "p1",
        modelPort: seqPort,
        lossyModalityPolicy: "reject",
      });
      const histCallId = (fullNew.fullProjectedMessages[1]!.blocks[0] as { providerCallId: string }).providerCallId;
      const histResId = (fullNew.fullProjectedMessages[2]!.blocks[0] as { toolCallId: string }).toolCallId;
      const nextCallIdFull = (fullNew.fullProjectedMessages[3]!.blocks[0] as { providerCallId: string }).providerCallId;
      const nextCallIdPreview = (previewNew!.blocks[0] as { providerCallId: string }).providerCallId;
      expect(histCallId).toBe("A");
      expect(histResId).toBe("A");
      expect(nextCallIdFull).toBe("B");
      expect(nextCallIdPreview).toBe("B");
      expect(previewNew).toEqual(fullNew.fullProjectedMessages[3]);
    }

    // 15C: Own JSON property `"__proto__"` MUST be preserved in canonical digests & rejected under `additionalProperties: false`!
    {
      const strictCheck = parseAndValidateToolArgs('{"__proto__":1,"a":2}', {
        type: "object",
        properties: { a: { type: "number" } },
        additionalProperties: false,
      });
      expect(strictCheck.ok).toBe(false);

      const runProtoDup = async (secondArgsJson: string) => {
        let runs = 0;
        let step = 0;
        const tool: EngineToolSpec = {
          name: "proto_tool",
          schema: { type: "object", properties: { a: { type: "number" } }, required: ["a"] },
          effectClass: "stateful_local",
          conflictDomain: "fs",
          resolveResources: () => ["res:proto-15"],
          execute: async () => {
            runs += 1;
            return "ok";
          },
        };
        const eng = createAgentEngine({
          modelPort: {
            canContinue: () => false,
            async *stream() {
              step += 1;
              if (step === 1) {
                yield { type: "turn_start", frameSeq: 1 };
                yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "p1", name: "proto_tool" };
                yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "p1", argsFragment: '{"__proto__":{"x":1},"a":2}' };
                yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "p1" };
                yield { type: "tool_call_start", frameSeq: 5, sourceIndex: 0, providerCallId: "p1", name: "proto_tool" };
                yield { type: "tool_call_delta", frameSeq: 6, sourceIndex: 0, providerCallId: "p1", argsFragment: secondArgsJson };
                yield { type: "tool_call_end", frameSeq: 7, sourceIndex: 0, providerCallId: "p1" };
                yield { type: "turn_end", frameSeq: 8, stopReason: "tool_use" };
                return;
              }
              yield { type: "turn_start", frameSeq: 1 };
              yield { type: "text_delta", frameSeq: 2, text: "done" };
              yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
            },
          },
        });
        const h = await eng.open(
          `r15-15c-${secondArgsJson.length}`,
          { target: DEFAULT_TARGET, input: "go", tools: [tool] },
          `in-15c-${secondArgsJson.length}`,
        );
        const term = await h.waitForTerminal();
        return { runs, status: term.status };
      };

      const eqProto = await runProtoDup('{"a":2,"__proto__":{"x":1}}');
      expect(eqProto).toEqual({ runs: 1, status: "completed" });

      const diffProto = await runProtoDup('{"__proto__":{"x":999},"a":2}');
      expect(diffProto).toEqual({ runs: 0, status: "failed" });
    }
  });

  it("R16: warm same-model continuation preview reuses projected IDs in O(1) (32 tool calls => 32 encoder invocations, first ID encoded once) while preserving cross-model collision parity", async () => {
    for (const withResponseId of [false, true] as const) {
      const totalToolSteps = 32;
      let step = 0;
      let toolExecs = 0;
      let totalEncoderCalls = 0;
      const callsByRawId = new Map<string, number>();

      const target32: ModelTargetDescriptor = {
        ...DEFAULT_TARGET,
        model: "r16-warm-model",
        maxToolCallIdLength: 16,
        toolCallIdPattern: /^ID-[0-9]{2}$/,
      };
      const readTool: EngineToolSpec = {
        name: "r16_read",
        schema: { type: "object", properties: {} },
        effectClass: "pure_read",
        execute: async () => {
          toolExecs += 1;
          return `ok-${toolExecs}`;
        },
      };
      const eng = createAgentEngine({
        modelPort: {
          canContinue: () => true,
          formatToolCallId: ({ rawId, attempt }) => {
            totalEncoderCalls += 1;
            callsByRawId.set(rawId, (callsByRawId.get(rawId) ?? 0) + 1);
            const num = Number.parseInt(rawId.replace("raw_call_", ""), 10) + attempt * 50;
            return `ID-${String(num).padStart(2, "0")}`;
          },
          async *stream() {
            step += 1;
            const resp = withResponseId ? { responseId: `resp_${step}` } : {};
            if (step <= totalToolSteps) {
              const rawId = `raw_call_${step}`;
              yield { type: "turn_start", frameSeq: 1, ...resp };
              yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: rawId, name: "r16_read" };
              yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: rawId, argsFragment: "{}" };
              yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: rawId };
              yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use", ...resp };
              return;
            }
            yield { type: "turn_start", frameSeq: 1, ...resp };
            yield { type: "text_delta", frameSeq: 2, text: "warm-32-done" };
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn", ...resp };
          },
        },
      });

      const h = await eng.open(
        `r16-warm-${String(withResponseId)}`,
        { target: target32, input: "go", tools: [readTool], limits: { maxSteps: 40 } },
        `in-r16-${String(withResponseId)}`,
      );
      const term = await h.waitForTerminal();
      expect(term.status).toBe("completed");
      expect(toolExecs).toBe(totalToolSteps);
      expect(totalEncoderCalls).toBe(totalToolSteps);
      expect(callsByRawId.get("raw_call_1")).toBe(1);
    }

    // Cross-model switch control with 2 historical calls + collision sequence ["A","B","C"] MUST still produce A/A, B/B, C!
    const proj = new SendViewProjector();
    const seqPort: ModelPort = {
      canContinue: () => false,
      formatToolCallId: ({ attempt }) => ["A", "B", "C", "D"][attempt],
      async *stream() {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "turn_end", frameSeq: 2, stopReason: "end_turn" };
      },
    };
    const oldT: ModelTargetDescriptor = { ...DEFAULT_TARGET, model: "old-r16" };
    const newT: ModelTargetDescriptor = {
      ...DEFAULT_TARGET,
      model: "single-r16",
      maxToolCallIdLength: 1,
      toolCallIdPattern: /^[A-Z]$/,
    };
    const hist2: CanonicalItem[] = [
      { kind: "user_input", seq: 1, commandId: "u1", parts: [{ type: "text", text: "hi" }] },
      {
        kind: "assistant_turn",
        seq: 2,
        attemptId: "a1",
        origin: oldT,
        stopReason: "tool_use",
        blocks: [
          { type: "tool_call", callKey: "k1", providerCallId: "old_c1", sourceIndex: 0, name: "t", args: {}, argsDigest: "d", effectIdempotencyKey: "i1" },
          { type: "tool_call", callKey: "k2", providerCallId: "old_c2", sourceIndex: 1, name: "t", args: {}, argsDigest: "d", effectIdempotencyKey: "i2" },
        ],
      },
      { kind: "tool_settlement", seq: 3, callKey: "k1", providerCallId: "old_c1", toolName: "t", status: "ok", content: [{ type: "text", text: "1" }], isError: false },
      { kind: "tool_settlement", seq: 4, callKey: "k2", providerCallId: "old_c2", toolName: "t", status: "ok", content: [{ type: "text", text: "2" }], isError: false },
    ];
    const nextTurn: Extract<CanonicalItem, { kind: "assistant_turn" }> = {
      kind: "assistant_turn",
      seq: 5,
      attemptId: "a2",
      origin: newT,
      stopReason: "tool_use",
      blocks: [
        { type: "tool_call", callKey: "k3", providerCallId: "new_c3", sourceIndex: 0, name: "t", args: {}, argsDigest: "d", effectIdempotencyKey: "i3" },
      ],
    };
    proj.project({ branchId: "main", items: hist2, target: oldT, catalogRev: "c1", policyRev: "p1", modelPort: seqPort, lossyModalityPolicy: "reject" });
    const prevC = proj.previewAssistantTurnMessage(nextTurn, newT, { modelPort: seqPort, historyItems: hist2 });
    const fullC = proj.project({ branchId: "main", items: [...hist2, nextTurn], target: newT, catalogRev: "c1", policyRev: "p1", modelPort: seqPort, lossyModalityPolicy: "reject" });
    expect((prevC!.blocks[0] as { providerCallId: string }).providerCallId).toBe("C");
    expect(prevC).toEqual(fullC.fullProjectedMessages[4]);
  });

  it("R17: prevents stale lastPreview anchor clobbering across mixed responseId/non-responseId turns ([BUG-1]), enforces pure 5-field ReasoningBlock.origin in ledger ([BUG-2]), and checks nested CodeMode live catalog integrity before PolicyGate.authorize ([ARCH-1])", async () => {
    // 1. [BUG-1]: Step 1 with responseId (seeds lastPreview at priorItems=1) -> Step 2 WITHOUT responseId (advances anchor with tc2 -> "B")
    // -> Step 3 WITHOUT responseId (tc3) -> Step 4 MUST project distinct ["A", "B", "C"] with ZERO ID collision!
    {
      let step = 0;
      let step4ToolCallIds: string[] = [];
      let step4ToolResultIds: string[] = [];
      const target1Char: ModelTargetDescriptor = {
        ...DEFAULT_TARGET,
        model: "r17-mixed-response-id",
        maxToolCallIdLength: 1,
        toolCallIdPattern: /^[A-Z]$/,
      };
      const eng = createAgentEngine({
        modelPort: {
          canContinue: () => true,
          formatToolCallId: ({ attempt }) => ["A", "B", "C", "D"][attempt],
          async *stream(req) {
            step += 1;
            if (step <= 3) {
              const rawId = `mixed_call_${step}`;
              const resp = step === 1 ? { responseId: "resp_r17_1" } : {};
              yield { type: "turn_start", frameSeq: 1, ...resp };
              yield {
                type: "tool_call_start",
                frameSeq: 2,
                sourceIndex: 0,
                providerCallId: rawId,
                name: "r17_read",
              };
              yield {
                type: "tool_call_delta",
                frameSeq: 3,
                sourceIndex: 0,
                providerCallId: rawId,
                argsFragment: "{}",
              };
              yield {
                type: "tool_call_end",
                frameSeq: 4,
                sourceIndex: 0,
                providerCallId: rawId,
              };
              yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use", ...resp };
              return;
            }
            step4ToolCallIds = [];
            step4ToolResultIds = [];
            for (const m of req.messages) {
              for (const b of m.blocks) {
                if (b.type === "tool_call") step4ToolCallIds.push(b.providerCallId);
                if (b.type === "tool_result") step4ToolResultIds.push(b.toolCallId);
              }
            }
            yield { type: "turn_start", frameSeq: 1 };
            yield { type: "text_delta", frameSeq: 2, text: "r17-mixed-ok" };
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
          },
        },
      });
      const h = await eng.open(
        "r17-bug1-mixed-response-id",
        {
          target: target1Char,
          input: "go",
          tools: [
            {
              name: "r17_read",
              schema: { type: "object", properties: {} },
              effectClass: "pure_read",
              execute: async () => "ok",
            },
          ],
        },
        "in-r17-bug1",
      );
      const term = await h.waitForTerminal();
      expect(term.status).toBe("completed");
      expect(step4ToolCallIds).toEqual(["A", "B", "C"]);
      expect(step4ToolResultIds).toEqual(["A", "B", "C"]);
    }

    // 2. [BUG-2]: ReasoningBlock.origin persisted into authoritative CanonicalItem ledger MUST be narrowed
    // to pure 5-field ModelOrigin even if a ModelPort emits a full ModelTargetDescriptor with RegExp!
    {
      const richTarget: ModelTargetDescriptor = {
        ...DEFAULT_TARGET,
        model: "r17-reason-pure",
        contextWindow: 128_000,
        maxOutputTokens: 2048,
        supportedModalities: ["image"],
        maxToolCallIdLength: 16,
        toolCallIdPattern: /^call_[a-z]+$/g,
      };
      const eng = createAgentEngine({
        modelPort: {
          canContinue: () => false,
          async *stream() {
            yield { type: "turn_start", frameSeq: 1 };
            yield {
              type: "reasoning_end",
              frameSeq: 2,
              block: {
                type: "reasoning",
                origin: richTarget,
                summaryText: "private-step",
                signature: "sig_r17_engine",
              },
            };
            yield { type: "text_delta", frameSeq: 3, text: "r17-pure-origin" };
            yield { type: "turn_end", frameSeq: 4, stopReason: "end_turn" };
          },
        },
      });
      const h = await eng.open(
        "r17-bug2-reasoning-origin",
        { target: richTarget, input: "think" },
        "in-r17-bug2",
      );
      const term = await h.waitForTerminal();
      expect(term.status).toBe("completed");
      const snap = (await h.getSnapshot())!;
      const turn = snap.items.find(
        (i): i is Extract<CanonicalItem, { kind: "assistant_turn" }> => i.kind === "assistant_turn",
      );
      const reasonBlock = turn?.blocks.find((b) => b.type === "reasoning");
      expect(reasonBlock?.type).toBe("reasoning");
      if (reasonBlock?.type === "reasoning") {
        expect(Object.keys(reasonBlock.origin).sort()).toEqual([
          "authDomain",
          "endpoint",
          "model",
          "protocol",
          "provider",
        ]);
        expect("toolCallIdPattern" in reasonBlock.origin).toBe(false);
        expect("contextWindow" in reasonBlock.origin).toBe(false);
      }
    }

    // 3. [ARCH-1]: Nested CodeMode call through unified pipeline detects live catalog drift BEFORE PolicyGate.authorize!
    {
      let nestedAuthCalls = 0;
      let nestedExecCalls = 0;
      let step = 0;
      const eng = createAgentEngine({
        modelPort: {
          canContinue: () => false,
          async *stream() {
            step += 1;
            if (step === 1) {
              yield { type: "turn_start", frameSeq: 1 };
              yield {
                type: "tool_call_start",
                frameSeq: 2,
                sourceIndex: 0,
                providerCallId: "cm_r17",
                name: "run_tool_batch",
              };
              yield {
                type: "tool_call_delta",
                frameSeq: 3,
                sourceIndex: 0,
                providerCallId: "cm_r17",
                argsFragment: '{"calls":[{"name":"drift_nested","args":{}}]}',
              };
              yield {
                type: "tool_call_end",
                frameSeq: 4,
                sourceIndex: 0,
                providerCallId: "cm_r17",
              };
              yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
              return;
            }
            yield { type: "turn_start", frameSeq: 1 };
            yield { type: "text_delta", frameSeq: 2, text: "r17-nested-parity" };
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
          },
        },
      });
      const driftedV2: EngineToolSpec = {
        name: "drift_nested",
        version: "v2",
        schema: { type: "object", properties: {} },
        effectClass: "pure_read",
        execute: async () => {
          nestedExecCalls += 1;
          return "v2";
        },
      };
      const driftedV1: EngineToolSpec = {
        name: "drift_nested",
        version: "v1",
        schema: { type: "object", properties: {} },
        effectClass: "pure_read",
        resolveResources: async () => {
          eng.updateToolCatalog?.("r17-arch1-nested-drift", [driftedV2], "rev-v2");
          return ["domain:drift:item"];
        },
        execute: async () => {
          nestedExecCalls += 1;
          return "v1";
        },
      };
      const gate: PolicyGate = {
        authorize: (ctx) => {
          if (ctx.toolName === "drift_nested") nestedAuthCalls += 1;
          return { decision: "allow", policyRev: "p17" };
        },
      };
      const h = await eng.open(
        "r17-arch1-nested-drift",
        {
          target: DEFAULT_TARGET,
          input: "nested drift",
          tools: [driftedV1],
          governance: { policyGate: gate },
          toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: gate }),
        },
        "in-r17-arch1",
      );
      const term = await h.waitForTerminal();
      expect(term.status).toBe("completed");
      expect(nestedAuthCalls).toBe(0);
      expect(nestedExecCalls).toBe(0);
      const snap = (await h.getSnapshot())!;
      const nestedSettled = snap.facts.find(
        (f) => f.type === "tool_settled" && f.settlement.toolName === "drift_nested",
      );
      expect(nestedSettled?.type).toBe("tool_settled");
      if (nestedSettled?.type === "tool_settled") {
        expect(nestedSettled.settlement.status).toBe("denied");
        expect(nestedSettled.settlement.notStartedReason).toBe("tool_changed");
      }
    }
  });

  it("R18: preserves commit-first atomicity, post-action outcome backfill, and known tool receipts across recoverable single-fault JournalPort.append failures", async () => {
    const makeSingleFaultJournal = (
      shouldRejectOnce: (entries: readonly import("../contracts.js").JournalRecord["entry"][]) => boolean,
    ) => {
      const inner = new MemoryJournal();
      let faultFired = false;
      const journal: JournalPort = {
        get isDurable() {
          return inner.isDurable;
        },
        listUnverifiedWritersInDomain: inner.listUnverifiedWritersInDomain.bind(inner),
        admitStart: inner.admitStart.bind(inner),
      openRun: (input) => inner.openRun(input),
        append: async (runId, expectedVersion, writerEpoch, entries) => {
          if (!faultFired && shouldRejectOnce(entries)) {
            faultFired = true;
            throw new Error("injected_transient_append_failure");
          }
          return inner.append(runId, expectedVersion, writerEpoch, entries);
        },
        commitMultiRun: (ops) => inner.commitMultiRun(ops),
        read: (runId, fromVersion) => inner.read(runId, fromVersion),
        snapshot: (runId) => inner.snapshot(runId),
      };
      return { journal, wasFaultFired: () => faultFired };
    };

    // 1. Reject initial `run_opened` append once -> 1st open rejects, same-key retry completes deterministically!
    {
      const { journal, wasFaultFired } = makeSingleFaultJournal((entries) =>
        entries.some((e) => e.kind === "fact" && e.event.type === "run_opened"),
      );
      let modelCalls = 0;
      const eng = createAgentEngine({
        journal,
        modelPort: {
          canContinue: () => false,
          async *stream() {
            modelCalls += 1;
            yield { type: "turn_start", frameSeq: 1 };
            yield { type: "text_delta", frameSeq: 2, text: "r18-open-recovered" };
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
          },
        },
      });
      const spec: EngineRunSpec = { target: DEFAULT_TARGET, input: "hello" };
      await expect(eng.open("r18-open-fault", spec, "in-open-1")).rejects.toThrow(
        "injected_transient_append_failure",
      );
      expect(wasFaultFired()).toBe(true);
      expect(modelCalls).toBe(0);

      const h2 = await eng.open("r18-open-fault", spec, "in-open-1");
      expect(h2.created).toBe(true);
      const term = await h2.waitForTerminal();
      expect(term.status).toBe("completed");
      expect(term.finalOutputText).toBe("r18-open-recovered");
      expect(modelCalls).toBe(1);
      const snap = (await h2.getSnapshot())!;
      expect(snap.facts.some((f) => f.type === "run_opened")).toBe(true);
      expect(snap.facts.some((f) => f.type === "run_terminal")).toBe(true);

      const h3 = await eng.open("r18-open-fault", spec, "in-open-1");
      expect(h3.created).toBe(false);
    }

    // 2. Reject ordinary accepted input delivery (`user_input` for cmd "x") once after remote delivery ->
    // backfilled before failed terminal: snap.items has "x", unconsumedInputs is [], receipt is `consumed`!
    {
      const { journal, wasFaultFired } = makeSingleFaultJournal((entries) =>
        entries.some((e) => e.kind === "canonical" && e.item.kind === "user_input" && e.item.commandId === "x"),
      );
      let step1Started!: () => void;
      const step1StartedP = new Promise<void>((r) => {
        step1Started = r;
      });
      let releaseStep1!: () => void;
      const releaseStep1P = new Promise<void>((r) => {
        releaseStep1 = r;
      });
      let step = 0;
      let modelSawXCount = 0;
      const eng = createAgentEngine({
        journal,
        modelPort: {
          canContinue: () => false,
          async *stream(req) {
            step += 1;
            if (step === 1) {
              step1Started();
              await releaseStep1P;
              yield { type: "turn_start", frameSeq: 1 };
              yield { type: "text_delta", frameSeq: 2, text: "step1" };
              yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
              return;
            }
            if (JSON.stringify(req.messages).includes("FOLLOWUP_X")) {
              modelSawXCount += 1;
            }
            yield { type: "turn_start", frameSeq: 1, responseId: "resp_x" };
            yield { type: "text_delta", frameSeq: 2, text: "saw-x" };
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
          },
        },
      });
      const h = await eng.open("r18-delivery-fault", { target: DEFAULT_TARGET, input: "init" }, "in-del");
      await step1StartedP;
      const acc = await eng.submit(h, "x", {
        type: "append_input",
        parts: [{ type: "text", text: "FOLLOWUP_X" }],
      });
      expect(acc.status).toBe("accepted_in_run");
      releaseStep1();

      const term = await h.waitForTerminal();
      expect(wasFaultFired()).toBe(true);
      expect(modelSawXCount).toBe(1);
      expect(term.status).toBe("failed");
      expect(term.unconsumedInputs).toEqual([]);
      const snap = (await h.getSnapshot())!;
      expect(snap.items.some((i) => i.kind === "user_input" && i.commandId === "x")).toBe(true);
      const rec = await eng.submit(h, "x", {
        type: "append_input",
        parts: [{ type: "text", text: "FOLLOWUP_X" }],
      });
      expect(rec.status).toBe("consumed");
    }

    // 3. Reject confirmed native steerInFlight `steer_absorbed` once -> backfilled before completed terminal!
    {
      const { journal, wasFaultFired } = makeSingleFaultJournal((entries) =>
        entries.some((e) => e.kind === "fact" && e.event.type === "steer_absorbed"),
      );
      let streamStarted!: () => void;
      const streamStartedP = new Promise<void>((r) => {
        streamStarted = r;
      });
      let releaseStream!: () => void;
      const releaseStreamP = new Promise<void>((r) => {
        releaseStream = r;
      });
      const eng = createAgentEngine({
        journal,
        modelPort: {
          canContinue: () => false,
          steerInFlight: async () => true,
          async *stream() {
            streamStarted();
            yield { type: "turn_start", frameSeq: 1 };
            await releaseStreamP;
            yield { type: "text_delta", frameSeq: 2, text: "steered-done" };
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
          },
        },
      });
      const h = await eng.open("r18-native-steer-fault", { target: DEFAULT_TARGET, input: "go" }, "in-ns");
      await streamStartedP;
      const acc = await eng.submit(h, "s-native", {
        type: "steer",
        parts: [{ type: "text", text: "STEER_NATIVE" }],
      });
      expect(acc.status).toBe("accepted_in_run");
      await new Promise((r) => setTimeout(r, 20));
      releaseStream();

      const term = await h.waitForTerminal();
      expect(wasFaultFired()).toBe(true);
      expect(term.status).toBe("completed");
      expect(term.unconsumedInputs).toEqual([]);
      const snap = (await h.getSnapshot())!;
      expect(snap.items.some((i) => i.kind === "user_input" && i.commandId === "s-native")).toBe(true);
      expect(snap.facts.some((f) => f.type === "steer_absorbed" && f.commandId === "s-native")).toBe(true);
      const rec = await eng.submit(h, "s-native", {
        type: "steer",
        parts: [{ type: "text", text: "STEER_NATIVE" }],
      });
      expect(rec.status).toBe("consumed");
    }

    // 4. Reject first `run_terminal` append after `cancel` while "x" is queued unconsumed ->
    // recovered seal preserves unconsumedInputs=["x"] and receipt="sealed_unconsumed"!
    {
      const { journal, wasFaultFired } = makeSingleFaultJournal((entries) =>
        entries.some((e) => e.kind === "fact" && e.event.type === "run_terminal"),
      );
      let streamStarted!: () => void;
      const streamStartedP = new Promise<void>((r) => {
        streamStarted = r;
      });
      const eng = createAgentEngine({
        journal,
        modelPort: {
          canContinue: () => false,
          async *stream(req) {
            streamStarted();
            yield { type: "turn_start", frameSeq: 1 };
            await new Promise<void>((resolve) => {
              req.abortSignal.addEventListener("abort", () => resolve(), { once: true });
            });
          },
        },
      });
      const h = await eng.open("r18-terminal-fault", { target: DEFAULT_TARGET, input: "go" }, "in-term");
      await streamStartedP;
      const acc = await eng.submit(h, "x-unconsumed", {
        type: "append_input",
        parts: [{ type: "text", text: "UNCONSUMED_X" }],
      });
      expect(acc.status).toBe("accepted_in_run");
      await eng.submit(h, "c-term", { type: "cancel", reason: "stop" });

      const term = await h.waitForTerminal();
      expect(wasFaultFired()).toBe(true);
      expect(term.status).toBe("cancelled");
      expect(term.cancelAccepted).toBe(true);
      expect(term.unconsumedInputs.map((u) => u.commandId)).toEqual(["x-unconsumed"]);
      const rec = await eng.submit(h, "x-unconsumed", {
        type: "append_input",
        parts: [{ type: "text", text: "UNCONSUMED_X" }],
      });
      expect(rec.status).toBe("sealed_unconsumed");
    }

    // 5. Reject `cancel_accepted` append once -> 1st cancel rejects without mutating cancelAccepted/closing run;
    // same-key retry succeeds with consistent consumed receipt + cancel_accepted fact + cancelled terminal!
    {
      const { journal, wasFaultFired } = makeSingleFaultJournal((entries) =>
        entries.some((e) => e.kind === "fact" && e.event.type === "cancel_accepted"),
      );
      let streamStarted!: () => void;
      const streamStartedP = new Promise<void>((r) => {
        streamStarted = r;
      });
      const eng = createAgentEngine({
        journal,
        modelPort: {
          canContinue: () => false,
          async *stream(req) {
            streamStarted();
            yield { type: "turn_start", frameSeq: 1 };
            await new Promise<void>((resolve) => {
              req.abortSignal.addEventListener("abort", () => resolve(), { once: true });
            });
          },
        },
      });
      const h = await eng.open("r18-cancel-fault", { target: DEFAULT_TARGET, input: "go" }, "in-can");
      await streamStartedP;
      await expect(eng.submit(h, "c-retry", { type: "cancel", reason: "user" })).rejects.toThrow(
        "injected_transient_append_failure",
      );
      expect(wasFaultFired()).toBe(true);

      const rec = await eng.submit(h, "c-retry", { type: "cancel", reason: "user" });
      expect(rec.status).toBe("consumed");
      const term = await h.waitForTerminal();
      expect(term.status).toBe("cancelled");
      expect(term.cancelAccepted).toBe(true);
      const snap = (await h.getSnapshot())!;
      expect(snap.facts.some((f) => f.type === "cancel_accepted" && f.commandId === "c-retry")).toBe(true);
    }

    // 6 & 7. Reject 1st `tool_settled` append on BOTH top-level and nested CodeMode (`run_tool_batch`)
    // returning `writeReceipt: { committed: true }`, plus `dispatch_intent` positive controls (0 execs)!
    for (const mode of ["top_level", "nested"] as const) {
      let execCount = 0;
      const { journal, wasFaultFired } = makeSingleFaultJournal((entries) =>
        entries.some(
          (e) =>
            e.kind === "fact" &&
            e.event.type === "tool_settled" &&
            e.event.settlement.toolName === "mem_commit_tool",
        ),
      );
      let step = 0;
      const leafTool: EngineToolSpec = {
        name: "mem_commit_tool",
        schema: { type: "object", properties: {} },
        effectClass: "stateful_local",
        execute: async () => {
          execCount += 1;
          return {
            kind: "completed",
            content: "committed-ok",
            isError: false,
            writeReceipt: { committed: true, target: `mem:${mode}` },
          };
        },
      };
      const gate: PolicyGate = { authorize: () => ({ decision: "allow", policyRev: "p18" }) };
      const eng = createAgentEngine({
        journal,
        modelPort: {
          canContinue: () => false,
          async *stream() {
            step += 1;
            if (step === 1) {
              yield { type: "turn_start", frameSeq: 1 };
              if (mode === "top_level") {
                yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "tc_top", name: "mem_commit_tool" };
                yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "tc_top", argsFragment: "{}" };
                yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "tc_top" };
              } else {
                yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "tc_batch", name: "run_tool_batch" };
                yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "tc_batch", argsFragment: '{"calls":[{"name":"mem_commit_tool","args":{}}]}' };
                yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "tc_batch" };
              }
              yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
              return;
            }
            yield { type: "turn_start", frameSeq: 1 };
            yield { type: "text_delta", frameSeq: 2, text: `done-${mode}` };
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
          },
        },
      });
      const h = await eng.open(
        `r18-settle-fault-${mode}`,
        {
          target: DEFAULT_TARGET,
          input: "commit",
          tools: [leafTool],
          governance: { policyGate: gate },
          ...(mode === "nested"
            ? { toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: gate }) }
            : {}),
        },
        `in-settle-${mode}`,
      );
      const term = await h.waitForTerminal();
      expect(wasFaultFired()).toBe(true);
      expect(execCount).toBe(1);
      expect(term.unconfirmedEffects).toEqual([]);
      expect(term.status).not.toBe("uncertain");
      if (mode === "nested") {
        expect(term.status).toBe("completed");
      }

      const observedFacts: FactEvent[] = [];
      for await (const env of eng.observe(h, 0)) {
        if (env.event.channel === "fact") observedFacts.push(env.event);
      }
      const leafSettledFacts = observedFacts.filter(
        (f): f is Extract<FactEvent, { type: "tool_settled" }> =>
          f.type === "tool_settled" && f.settlement.toolName === "mem_commit_tool",
      );
      expect(leafSettledFacts).toHaveLength(1);
      expect(leafSettledFacts[0]!.settlement.status).toBe("ok");
      expect(leafSettledFacts[0]!.settlement.writeReceipt?.committed).toBe(true);
      if (mode === "top_level") {
        expect(term.settlements).toHaveLength(1);
        expect(term.settlements[0]!.status).toBe("ok");
        expect(term.settlements[0]!.writeReceipt?.committed).toBe(true);
      }

      // Positive control: fault on `dispatch_intent` append MUST result in 0 tool executions!
      let dispatchFaultExecs = 0;
      const { journal: dJournal, wasFaultFired: dFired } = makeSingleFaultJournal((entries) =>
        entries.some((e) => e.kind === "dispatch_intent" && e.toolName === "mem_commit_tool"),
      );
      let dStep = 0;
      const dEng = createAgentEngine({
        journal: dJournal,
        modelPort: {
          canContinue: () => false,
          async *stream() {
            dStep += 1;
            if (dStep === 1) {
              yield { type: "turn_start", frameSeq: 1 };
              if (mode === "top_level") {
                yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "d_top", name: "mem_commit_tool" };
                yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "d_top", argsFragment: "{}" };
                yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "d_top" };
              } else {
                yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "d_batch", name: "run_tool_batch" };
                yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "d_batch", argsFragment: '{"calls":[{"name":"mem_commit_tool","args":{}}]}' };
                yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "d_batch" };
              }
              yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
              return;
            }
            yield { type: "turn_start", frameSeq: 1 };
            yield { type: "text_delta", frameSeq: 2, text: "done-d" };
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
          },
        },
      });
      const dh = await dEng.open(
        `r18-dispatch-fault-${mode}`,
        {
          target: DEFAULT_TARGET,
          input: "commit",
          tools: [
            {
              ...leafTool,
              execute: async () => {
                dispatchFaultExecs += 1;
                return "should-not-run";
              },
            },
          ],
          governance: { policyGate: gate },
          ...(mode === "nested"
            ? { toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: gate }) }
            : {}),
        },
        `in-df-${mode}`,
      );
      await dh.waitForTerminal();
      expect(dFired()).toBe(true);
      expect(dispatchFaultExecs).toBe(0);
    }
  });

  it("R19: enforces atomic natural-seal invalidation on concurrent input, failed-seal recovery & admission gate, and non-destructive pending-cancel hold/resume for pure_read tools", async () => {
    // 1a. Natural completion vs concurrent `waiter` input:
    //   - Control (seal append succeeds): `waiter` receives `run_closed`, 1 model call.
    //   - Fault (1st natural `run_terminal` append rejects once): `waiter` wins (`accepted_in_run`),
    //     invalidates stale empty-inbox read, runs Step 2 (`modelCalls === 2`), consumes `waiter`!
    for (const shouldRejectSeal of [false, true] as const) {
      const inner = new MemoryJournal();
      let sealEntered!: () => void;
      const sealEnteredP = new Promise<void>((r) => {
        sealEntered = r;
      });
      let releaseSeal!: () => void;
      const releaseSealP = new Promise<void>((r) => {
        releaseSeal = r;
      });
      let firstSealHandled = false;
      const journal: JournalPort = {
        get isDurable() {
          return inner.isDurable;
        },
        listUnverifiedWritersInDomain: inner.listUnverifiedWritersInDomain.bind(inner),
        admitStart: inner.admitStart.bind(inner),
      openRun: (input) => inner.openRun(input),
        append: async (runId, expectedVersion, writerEpoch, entries) => {
          if (
            !firstSealHandled &&
            entries.some((e) => e.kind === "fact" && e.event.type === "run_terminal")
          ) {
            firstSealHandled = true;
            sealEntered();
            await releaseSealP;
            if (shouldRejectSeal) {
              throw new Error("injected_natural_seal_reject");
            }
          }
          return inner.append(runId, expectedVersion, writerEpoch, entries);
        },
        commitMultiRun: (ops) => inner.commitMultiRun(ops),
        read: (runId, fromVersion) => inner.read(runId, fromVersion),
        snapshot: (runId) => inner.snapshot(runId),
      };

      let modelCalls = 0;
      let sawWaiterInStep2 = false;
      const eng = createAgentEngine({
        journal,
        modelPort: {
          canContinue: () => false,
          async *stream(req) {
            modelCalls += 1;
            if (modelCalls === 2 && JSON.stringify(req.messages).includes("WAITER_PAYLOAD")) {
              sawWaiterInStep2 = true;
            }
            yield { type: "turn_start", frameSeq: 1 };
            yield { type: "text_delta", frameSeq: 2, text: `step-${modelCalls}` };
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
          },
        },
      });

      const h = await eng.open(
        `r19-1a-${shouldRejectSeal ? "fault" : "control"}`,
        { target: DEFAULT_TARGET, input: "first" },
        "in-1a",
      );
      await sealEnteredP;
      const waiterP = eng.submit(h, "waiter", {
        type: "append_input",
        parts: [{ type: "text", text: "WAITER_PAYLOAD" }],
      });
      await Promise.resolve();
      releaseSeal();

      const [waiterReceipt, term] = await Promise.all([waiterP, h.waitForTerminal()]);
      expect(term.status).toBe("completed");
      expect(term.unconsumedInputs).toEqual([]);
      if (!shouldRejectSeal) {
        expect(waiterReceipt.status).toBe("run_closed");
        expect(waiterReceipt.terminalSeq).toBe(term.terminalSeq);
        expect(modelCalls).toBe(1);
      } else {
        expect(waiterReceipt.status).toBe("accepted_in_run");
        expect(modelCalls).toBe(2);
        expect(sawWaiterInStep2).toBe(true);
        expect(term.finalOutputText).toBe("step-2");
        const snap = (await h.getSnapshot())!;
        expect(snap.items.some((i) => i.kind === "user_input" && i.commandId === "waiter")).toBe(true);
        const recheck = await eng.submit(h, "waiter", {
          type: "append_input",
          parts: [{ type: "text", text: "WAITER_PAYLOAD" }],
        });
        expect(recheck.status).toBe("consumed");
      }
    }

    // 1b. Failed terminal append itself rejects once (and sustained multi-fault outage recovery):
    //   - Single-fault reject on `failed` `run_terminal` auto-recovers -> `waitForTerminal()` resolves
    //     to `failed`, same-key `open()` returns same `failed` terminal, `submit()` returns `run_closed`.
    //   - Sustained outage (exhausts retries so `waitForTerminal()` rejects) -> once journal recovers,
    //     `submit()` completes pending irrevocable seal and returns `run_closed` (NEVER `accepted_in_run`)!
    for (const [rejectCount, firstRecovery] of [[1, "automatic"], [4, "submit"], [4, "open"], [4, "resume"], [4, "open-ack"]] as const) {
      const inner = new MemoryJournal();
      let terminalRejectsLeft: number = rejectCount;
      let terminalAttempts = 0;
      let lostAck = false;
      const journal: JournalPort = {
        get isDurable() {
          return inner.isDurable;
        },
        listUnverifiedWritersInDomain: inner.listUnverifiedWritersInDomain.bind(inner),
        admitStart: inner.admitStart.bind(inner),
      openRun: (input) => inner.openRun(input),
        append: async (runId, expectedVersion, writerEpoch, entries) => {
          if (entries.some((e) => e.kind === "fact" && e.event.type === "run_terminal")) {
            terminalAttempts += 1;
            if (terminalRejectsLeft > 0) {
              terminalRejectsLeft -= 1;
              throw new Error("injected_failed_seal_reject");
            }
            if (firstRecovery === "open-ack" && !lostAck) {
              await inner.append(runId, expectedVersion, writerEpoch, entries);
              lostAck = true;
              throw new Error("injected_committed_seal_ack_loss");
            }
          }
          return inner.append(runId, expectedVersion, writerEpoch, entries);
        },
        commitMultiRun: (ops) => inner.commitMultiRun(ops),
        read: (runId, fromVersion) => inner.read(runId, fromVersion),
        snapshot: (runId) => inner.snapshot(runId),
      };

      const eng = createAgentEngine({
        journal,
        modelPort: {
          canContinue: () => false,
          async *stream() {
            yield { type: "turn_start", frameSeq: 1 };
            yield { type: "text_delta", frameSeq: 2, text: "unreachable" };
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
          },
        },
      });
      const spec: EngineRunSpec = {
        target: DEFAULT_TARGET,
        input: "fail-transform",
        contextTransform: {
          id: "r19-boom-transform",
          beforeModelStep: async () => {
            throw new Error("r19_transform_boom");
          },
        },
      };
      const runId = `r19-1b-rejects-${rejectCount}`;
      const h = await eng.open(runId, spec, "in-1b");

      if (rejectCount === 1) {
        const term = await h.waitForTerminal();
        expect(terminalAttempts).toBe(2);
        expect(term.status).toBe("failed");
        expect(term.error?.message).toContain("r19_transform_boom");
        const snap = (await h.getSnapshot())!;
        expect(snap.terminal?.status).toBe("failed");
        expect(snap.facts.filter((f) => f.type === "run_terminal")).toHaveLength(1);

        const hSame = await eng.open(runId, spec, "in-1b");
        expect(hSame.created).toBe(false);
        expect((await hSame.waitForTerminal()).terminalSeq).toBe(term.terminalSeq);

        const lateSub = await eng.submit(h, "late-after-fail", {
          type: "append_input",
          parts: [{ type: "text", text: "NOPE" }],
        });
        expect(lateSub.status).toBe("run_closed");
        expect(lateSub.terminalSeq).toBe(term.terminalSeq);
      } else {
        await expect(h.waitForTerminal()).rejects.toThrow("injected_failed_seal_reject");
        // Recover journal completely now: driver has exited, yet `submit()` MUST seal & return `run_closed`!
        terminalRejectsLeft = 0;
        if (firstRecovery !== "submit") {
          const recovered = firstRecovery === "resume" ? await eng.resume(runId) : await eng.open(runId, spec, "in-1b");
          const committed = (await recovered.getSnapshot())!.terminal;
          expect(committed?.status).toBe("failed");
          expect(await recovered.waitForTerminal()).toEqual(committed);
          expect(lostAck).toBe(firstRecovery === "open-ack");
        }
        const lateSub = await eng.submit(h, "late-after-outage", {
          type: "append_input",
          parts: [{ type: "text", text: "NEVER_ADMIT" }],
        });
        expect(lateSub.status).toBe("run_closed");
        expect(lateSub.terminalSeq).toBeDefined();

        const snap = (await h.getSnapshot())!;
        expect(snap.terminal?.status).toBe("failed");
        expect(snap.facts.filter((f) => f.type === "run_terminal")).toHaveLength(1);
        const hSame = await eng.open(runId, spec, "in-1b");
        expect(hSame.created).toBe(false);
        expect((await hSame.waitForTerminal()).status).toBe("failed");
      }
    }

    // 2. Pending `cancel_accepted` append while model closes an early-dispatchable `pure_read` tool:
    //   - Control (cancel append succeeds): 0 starts while pending, 0 executions, `cancelled` terminal + 1 cancel fact.
    //   - Fault (cancel append rejects once, NOT retried): 0 starts while pending, `submit(cancel)` rejects,
    //     `pure_read` resumes, re-verifies gates, executes ONCE (`status: "ok"`), run finishes `completed` (`cancelAccepted: false`, 0 cancel facts).
    for (const shouldRejectCancel of [false, true] as const) {
      const inner = new MemoryJournal();
      let cancelAppendEntered!: () => void;
      const cancelAppendEnteredP = new Promise<void>((r) => {
        cancelAppendEntered = r;
      });
      let releaseCancelAppend!: () => void;
      const releaseCancelAppendP = new Promise<void>((r) => {
        releaseCancelAppend = r;
      });
      let cancelFaultUsed = false;
      const journal: JournalPort = {
        get isDurable() {
          return inner.isDurable;
        },
        listUnverifiedWritersInDomain: inner.listUnverifiedWritersInDomain.bind(inner),
        admitStart: inner.admitStart.bind(inner),
      openRun: (input) => inner.openRun(input),
        append: async (runId, expectedVersion, writerEpoch, entries) => {
          if (
            !cancelFaultUsed &&
            entries.some((e) => e.kind === "fact" && e.event.type === "cancel_accepted")
          ) {
            cancelFaultUsed = true;
            cancelAppendEntered();
            await releaseCancelAppendP;
            if (shouldRejectCancel) {
              throw new Error("injected_cancel_append_reject");
            }
          }
          return inner.append(runId, expectedVersion, writerEpoch, entries);
        },
        commitMultiRun: (ops) => inner.commitMultiRun(ops),
        read: (runId, fromVersion) => inner.read(runId, fromVersion),
        snapshot: (runId) => inner.snapshot(runId),
      };

      let streamStarted!: () => void;
      const streamStartedP = new Promise<void>((r) => {
        streamStarted = r;
      });
      let allowToolClose!: () => void;
      const allowToolCloseP = new Promise<void>((r) => {
        allowToolClose = r;
      });
      let toolClosed!: () => void;
      const toolClosedP = new Promise<void>((r) => {
        toolClosed = r;
      });
      let allowTurnEnd!: () => void;
      const allowTurnEndP = new Promise<void>((r) => {
        allowTurnEnd = r;
      });
      let readExecCount = 0;
      const fastReadTool: EngineToolSpec = {
        name: "r19_fast_read",
        schema: { type: "object", properties: {} },
        effectClass: "pure_read",
        execute: async () => {
          readExecCount += 1;
          return "r19-read-ok";
        },
      };

      let step = 0;
      const eng = createAgentEngine({
        journal,
        modelPort: {
          canContinue: () => false,
          async *stream(req) {
            step += 1;
            if (step === 1) {
              yield { type: "turn_start", frameSeq: 1 };
              streamStarted();
              await allowToolCloseP;
              yield {
                type: "tool_call_start",
                frameSeq: 2,
                sourceIndex: 0,
                providerCallId: "pr19",
                name: "r19_fast_read",
              };
              yield {
                type: "tool_call_delta",
                frameSeq: 3,
                sourceIndex: 0,
                providerCallId: "pr19",
                argsFragment: "{}",
              };
              yield {
                type: "tool_call_end",
                frameSeq: 4,
                sourceIndex: 0,
                providerCallId: "pr19",
              };
              toolClosed();
              await Promise.race([
                allowTurnEndP,
                new Promise<void>((resolve) => {
                  if (req.abortSignal.aborted) {
                    resolve();
                  } else {
                    req.abortSignal.addEventListener("abort", () => resolve(), { once: true });
                  }
                }),
              ]);
              if (req.abortSignal.aborted) return;
              yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
              return;
            }
            yield { type: "turn_start", frameSeq: 1 };
            yield { type: "text_delta", frameSeq: 2, text: "r19-completed-after-read" };
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
          },
        },
      });

      const h = await eng.open(
        `r19-2-cancel-${shouldRejectCancel ? "reject" : "commit"}`,
        { target: DEFAULT_TARGET, input: "read-it", tools: [fastReadTool] },
        "in-r19-2",
      );
      await streamStartedP;

      const cancelP = eng.submit(h, "c-r19", { type: "cancel", reason: "user_stop" });
      await cancelAppendEnteredP;

      // Close the early-dispatchable `pure_read` call WHILE `cancel_accepted` is undecided!
      allowToolClose();
      await toolClosedP;
      await new Promise((r) => setTimeout(r, 15));
      expect(readExecCount).toBe(0);

      // Now settle the pending `cancel_accepted` append.
      releaseCancelAppend();
      if (!shouldRejectCancel) {
        const cRec = await cancelP;
        expect(cRec.status).toBe("consumed");
        allowTurnEnd();
        const term = await h.waitForTerminal();
        expect(term.status).toBe("cancelled");
        expect(term.cancelAccepted).toBe(true);
        expect(readExecCount).toBe(0);
        const snap = (await h.getSnapshot())!;
        expect(snap.facts.filter((f) => f.type === "cancel_accepted")).toHaveLength(1);
      } else {
        await expect(cancelP).rejects.toThrow("injected_cancel_append_reject");
        allowTurnEnd();
        const term = await h.waitForTerminal();
        expect(term.status).toBe("completed");
        expect(term.cancelAccepted).toBe(false);
        expect(term.finalOutputText).toBe("r19-completed-after-read");
        expect(readExecCount).toBe(1);
        expect(term.settlements).toHaveLength(1);
        expect(term.settlements[0]!.toolName).toBe("r19_fast_read");
        expect(term.settlements[0]!.status).toBe("ok");
        const snap = (await h.getSnapshot())!;
        expect(snap.facts.filter((f) => f.type === "cancel_accepted")).toHaveLength(0);
      }
    }
  });

  it("R20: recovers pending seal via idempotent same-command submit(x) alone and eliminates microtask pending-cancel race before standalone CausalToolScheduler spec.execute()", async () => {
    // 1. After sustained terminal-append failures cause driver exit, retrying ONLY the original
    //    commandId `x` (same payload) must complete the pending seal, preserve 1 unconsumed input
    //    & 0 duplicate model deliveries, and return `sealed_unconsumed` (while conflicting payload still throws).
    {
      const inner = new MemoryJournal();
      let blockTerminal = true;
      let successfulTerminalAppends = 0;
      const journal: JournalPort = {
        get isDurable() {
          return inner.isDurable;
        },
        listUnverifiedWritersInDomain: inner.listUnverifiedWritersInDomain.bind(inner),
        admitStart: inner.admitStart.bind(inner),
      openRun: (input) => inner.openRun(input),
        append: async (runId, expectedVersion, writerEpoch, entries) => {
          if (entries.some((e) => e.kind === "fact" && e.event.type === "run_terminal")) {
            if (blockTerminal) {
              throw new Error("injected_r20_sustained_terminal_reject");
            }
            successfulTerminalAppends += 1;
          }
          return inner.append(runId, expectedVersion, writerEpoch, entries);
        },
        commitMultiRun: (ops) => inner.commitMultiRun(ops),
        read: (runId, fromVersion) => inner.read(runId, fromVersion),
        snapshot: (runId) => inner.snapshot(runId),
      };

      let step1Started!: () => void;
      const step1StartedP = new Promise<void>((r) => {
        step1Started = r;
      });
      let modelCalls = 0;
      const eng = createAgentEngine({
        journal,
        modelPort: {
          canContinue: () => false,
          async *stream(req) {
            modelCalls += 1;
            yield { type: "turn_start", frameSeq: 1 };
            step1Started();
            await new Promise<void>((resolve) => {
              if (req.abortSignal.aborted) resolve();
              else req.abortSignal.addEventListener("abort", () => resolve(), { once: true });
            });
          },
        },
      });

      const h = await eng.open("r20-1-same-cmd-recover", { target: DEFAULT_TARGET, input: "init" }, "in-r20-1");
      await step1StartedP;

      const xCmd = { type: "append_input" as const, parts: [{ type: "text" as const, text: "PENDING_X" }] };
      const acc = await eng.submit(h, "x", xCmd);
      expect(acc.status).toBe("accepted_in_run");
      const cRec = await eng.submit(h, "c-r20", { type: "cancel", reason: "stop" });
      expect(cRec.status).toBe("consumed");
      await expect(h.waitForTerminal()).rejects.toThrow("injected_r20_sustained_terminal_reject");

      const snapBefore = (await h.getSnapshot())!;
      expect(snapBefore.terminal).toBeUndefined();
      expect(successfulTerminalAppends).toBe(0);

      // Recover journal: now ONLY retry the original commandId "x" (no new command, no open, no resume).
      blockTerminal = false;
      await expect(
        eng.submit(h, "x", { type: "append_input", parts: [{ type: "text", text: "DIFFERENT_X" }] }),
      ).rejects.toThrow(IdempotencyConflictError);

      const rec1 = await eng.submit(h, "x", xCmd);
      expect(rec1.status).toBe("sealed_unconsumed");
      expect(rec1.terminalSeq).toBeDefined();
      expect(successfulTerminalAppends).toBe(1);

      const rec2 = await eng.submit(h, "x", xCmd);
      expect(rec2.status).toBe("sealed_unconsumed");
      expect(rec2.terminalSeq).toBe(rec1.terminalSeq);
      expect(successfulTerminalAppends).toBe(1);

      const snapAfter = (await h.getSnapshot())!;
      expect(snapAfter.terminal?.status).toBe("cancelled");
      expect(snapAfter.facts.filter((f) => f.type === "run_terminal")).toHaveLength(1);
      expect(snapAfter.terminal?.unconsumedInputs.map((u) => u.commandId)).toEqual(["x"]);
      expect(modelCalls).toBe(1);
    }

    // 2. Standalone package-root `CausalToolScheduler` 17-microtask sweep across ALL pre-invocation
    //    ticks (0..16): `spec.execute()` NEVER observes `isCancelPending() === true`; confirmed cancel
    //    yields 0 executions when pending arrives before entry, rejected cancel executes once (`ok`).
    for (const confirmCancel of [true, false] as const) {
      for (let tick = 0; tick <= 16; tick++) {
        let cancelPending = false;
        let cancelConfirmed = false;
        let resolvePendingWaiter: (() => void) | undefined;
        let pendingWaiterP: Promise<void> | undefined;
        const abortController = new AbortController();
        const sawPendingAtExecute: boolean[] = [];
        let execCount = 0;

        const scheduler = new CausalToolScheduler({
      admitStart: (_request, begin) => begin(),
          runId: `r20-2-${confirmCancel ? "confirm" : "reject"}-t${tick}`,
          attemptId: `att-t${tick}`,
          writerEpoch: 1,
          isDurableJournal: false,
          catalogByName: new Map([
            [
              "fast_mem_read",
              {
                name: "fast_mem_read",
                schema: { type: "object", properties: {} },
                effectClass: "pure_read",
                execute: async () => {
                  sawPendingAtExecute.push(cancelPending);
                  execCount += 1;
                  return "mem-ok";
                },
              },
            ],
          ]),
          isDispatchFenced: () => cancelConfirmed,
          isCancelPending: () => cancelPending,
          waitForPendingCancel: () => pendingWaiterP ?? Promise.resolve(),
          policyGate: new DefaultPolicyGate({ allowedTools: ["fast_mem_read"] }),
          lockCoordinator: new ResourceLockCoordinator(),
          slotLimiter: new ExecutionSlotLimiter(2),
          abortSignal: abortController.signal,
          nextSeq: (() => {
            let s = 0;
            return () => {
              s += 1;
              return s;
            };
          })(),
          onToolDispatched: async () => {
            await Promise.resolve();
          },
        });

        scheduler.onToolCallStart(0, "p20", "fast_mem_read");
        scheduler.onToolCallDelta(0, "p20", "{}");
        const endP = scheduler.onToolCallEnd(0, "p20");

        // Advance exactly `tick` microtasks, then flip cancelPending=true and hold across a macrotask!
        for (let i = 0; i < tick; i++) {
          await Promise.resolve();
        }
        const alreadyExecutedBeforePending = execCount > 0;
        cancelPending = true;
        pendingWaiterP = new Promise<void>((r) => {
          resolvePendingWaiter = r;
        });

        await new Promise((r) => setTimeout(r, 5));
        if (!alreadyExecutedBeforePending) {
          expect(execCount).toBe(0);
        }

        if (confirmCancel) {
          cancelConfirmed = true;
          abortController.abort(new DOMException("Cancelled", "AbortError"));
        }
        cancelPending = false;
        resolvePendingWaiter?.();

        await endP;
        const outcome = await scheduler.finalizeStep(true);
        expect(sawPendingAtExecute.every((v) => v === false)).toBe(true);
        if (confirmCancel) {
          if (!alreadyExecutedBeforePending) {
            expect(execCount).toBe(0);
            expect(outcome.settlements).toHaveLength(1);
            expect(outcome.settlements[0]!.status).toBe("cancelled");
            expect(outcome.settlements[0]!.notStartedReason).toBe("cancelled_before_dispatch");
          } else {
            expect(execCount).toBe(1);
            expect(sawPendingAtExecute).toEqual([false]);
          }
        } else {
          expect(execCount).toBe(1);
          expect(sawPendingAtExecute).toEqual([false]);
          expect(outcome.settlements).toHaveLength(1);
          expect(outcome.settlements[0]!.status).toBe("ok");
        }
      }
    }
  });

  it("R21: enforces pair-wise CausalSchedulerContext pending-cancel contract and recovers mid-stream without unhandledRejection when waitForPendingCancel rejects", async () => {
    // 1. Pair-wise constructor validation: half-configured host throws deterministically before accepting any tool calls.
    let halfExecCount = 0;
    const baseCtx = {
      runId: "r21-pair",
      attemptId: "att-1",
      writerEpoch: 1,
      isDurableJournal: false,
      catalogByName: new Map([
        [
          "r21_read",
          {
            name: "r21_read",
            schema: { type: "object" as const, properties: {} },
            execute: async () => {
              halfExecCount += 1;
              return "ok";
            },
          },
        ],
      ]),
      policyGate: new DefaultPolicyGate({ allowedTools: ["r21_read"] }),
      lockCoordinator: new ResourceLockCoordinator(),
      slotLimiter: new ExecutionSlotLimiter(2),
      abortSignal: new AbortController().signal,
      nextSeq: () => 1,
    };

    expect(
      () =>
        new CausalToolScheduler({
      admitStart: (_request, begin) => begin(),
          ...baseCtx,
          isCancelPending: () => true,
        }),
    ).toThrow(/isCancelPending.*waitForPendingCancel/);

    expect(
      () =>
        new CausalToolScheduler({
      admitStart: (_request, begin) => begin(),
          ...baseCtx,
          waitForPendingCancel: () => Promise.resolve(),
        }),
    ).toThrow(/isCancelPending.*waitForPendingCancel/);
    expect(halfExecCount).toBe(0);

    // 2. Rejected `waitForPendingCancel()` on rolled-back cancel:
    //    - Case A: `pure_read` closes while `pending === true` and stream stays open (`finalizeStep` NOT called yet) ->
    //      host clears `pending = false` and rejects waiter Promise -> executes ONCE BEFORE `finalizeStep`, 0 unhandledRejections!
    //    - Case B: `pure_read` becomes `pending === true` during `onToolDispatched` while stream stays open ->
    //      host clears `pending = false` and rejects waiter Promise -> executes ONCE BEFORE `finalizeStep`, 0 unhandledRejections!
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      // Case A: pre-close pending hold + rejected wakeup while stream stays open
      {
        let pending = true;
        let rejectWaiter!: (err: Error) => void;
        const waiterP = new Promise<void>((_, reject) => {
          rejectWaiter = reject;
        });
        let execCount = 0;
        const sawPending: boolean[] = [];
        let execDone!: () => void;
        const execDoneP = new Promise<void>((r) => {
          execDone = r;
        });

        const sched = new CausalToolScheduler({
      admitStart: (_request, begin) => begin(),
          ...baseCtx,
          runId: "r21-case-a",
          isDispatchFenced: () => false,
          isCancelPending: () => pending,
          waitForPendingCancel: () => waiterP,
          catalogByName: new Map([
            [
              "r21_read",
              {
                name: "r21_read",
                schema: { type: "object", properties: {} },
                effectClass: "pure_read",
                execute: async () => {
                  sawPending.push(pending);
                  execCount += 1;
                  execDone();
                  return "a-ok";
                },
              },
            ],
          ]),
        });

        sched.onToolCallStart(0, "p21a", "r21_read");
        sched.onToolCallDelta(0, "p21a", "{}");
        await sched.onToolCallEnd(0, "p21a");
        await new Promise((r) => setTimeout(r, 10));
        expect(execCount).toBe(0);

        // Host rolls back cancel: clears pending and rejects the waiter Promise while stream stays open!
        pending = false;
        rejectWaiter(new Error("cancel_append_rejected"));
        await Promise.race([execDoneP, new Promise((r) => setTimeout(r, 200))]);
        await new Promise((r) => setTimeout(r, 15));

        expect(execCount).toBe(1);
        expect(sawPending).toEqual([false]);
        expect(unhandled).toEqual([]);

        const out = await sched.finalizeStep(true);
        expect(out.settlements).toHaveLength(1);
        expect(out.settlements[0]!.status).toBe("ok");
      }

      // Case B: in-flight `onToolDispatched` enters pending + rejected wakeup while stream stays open
      {
        let pending = false;
        let rejectWaiter!: (err: Error) => void;
        let waiterP: Promise<void> = Promise.resolve();
        let dispatchEntered!: () => void;
        const dispatchEnteredP = new Promise<void>((r) => {
          dispatchEntered = r;
        });
        let releaseDispatch!: () => void;
        const releaseDispatchP = new Promise<void>((r) => {
          releaseDispatch = r;
        });
        let execCount = 0;
        const sawPending: boolean[] = [];
        let execDone!: () => void;
        const execDoneP = new Promise<void>((r) => {
          execDone = r;
        });

        const sched = new CausalToolScheduler({
      admitStart: (_request, begin) => begin(),
          ...baseCtx,
          runId: "r21-case-b",
          isDispatchFenced: () => false,
          isCancelPending: () => pending,
          waitForPendingCancel: () => waiterP,
          onToolDispatched: async () => {
            dispatchEntered();
            await releaseDispatchP;
          },
          catalogByName: new Map([
            [
              "r21_read",
              {
                name: "r21_read",
                schema: { type: "object", properties: {} },
                effectClass: "pure_read",
                execute: async () => {
                  sawPending.push(pending);
                  execCount += 1;
                  execDone();
                  return "b-ok";
                },
              },
            ],
          ]),
        });

        sched.onToolCallStart(0, "p21b", "r21_read");
        sched.onToolCallDelta(0, "p21b", "{}");
        await sched.onToolCallEnd(0, "p21b");
        await dispatchEnteredP;

        pending = true;
        waiterP = new Promise<void>((_, reject) => {
          rejectWaiter = reject;
        });
        releaseDispatch();
        await new Promise((r) => setTimeout(r, 15));
        expect(execCount).toBe(0);

        pending = false;
        rejectWaiter(new Error("cancel_append_rejected_b"));
        await Promise.race([execDoneP, new Promise((r) => setTimeout(r, 200))]);
        await new Promise((r) => setTimeout(r, 15));

        expect(execCount).toBe(1);
        expect(sawPending).toEqual([false]);
        expect(unhandled).toEqual([]);

        const out = await sched.finalizeStep(true);
        expect(out.settlements).toHaveLength(1);
        expect(out.settlements[0]!.status).toBe("ok");
      }
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
