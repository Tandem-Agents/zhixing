import { createTempDir } from "@zhixing-ai/test-utils";
import { describe, expect, it } from "vitest";
import type {
  BudgetLease, ContextTransformPort, EngineToolSpec, JournalPort, ModelPort, ModelStreamFrame, PolicyGate,
} from "../contracts.js";
import { FileTransactionalJournal } from "../durable-journal.js";
import { InMemoryBudgetLease } from "../retry-and-budget.js";
import { createContextTransformPipeline } from "../strategies.js";
import { createAgentEngine } from "../engine.js";

const target = {
  provider: "test", endpoint: "local", authDomain: "test", model: "fixture",
  protocol: "openai-responses", maxOutputTokens: 32,
} as const;
const usage = {
  totalInputTokens: 3, uncachedInputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0,
  outputTokens: 2, authoritative: true,
} as const;

function* call(sourceIndex: number, name: string, argsFragment: string): Generator<ModelStreamFrame> {
  const id = { sourceIndex, providerCallId: "call-" + sourceIndex };
  yield { type: "tool_call_start", name, ...id };
  yield { type: "tool_call_delta", argsFragment, ...id };
  yield { type: "tool_call_end", ...id };
}

function barrier() {
  let release!: () => void;
  const reached = new Promise<void>(resolve => { release = resolve; });
  return { release, reached };
}

describe("One recorded turn across execution and recovery", () => {
  it.each(["hot", "park", "edit", "handoff", "preseal", "repair", "invalid"])(
    "keeps model input, ordered pairs and the full visible answer (%s)", async mode => {
      const rootDir = await createTempDir("r69-turn");
      const base = new FileTransactionalJournal({ rootDir });
      const pause = barrier(), release = barrier();
      const parked = mode === "park" || mode === "edit";
      const repair = mode === "repair";
      let attempts = 0, proposals = 0;
      const starts: unknown[] = [];
      const modelPort: ModelPort = {
        canContinue: () => false,
        async *stream(): AsyncIterable<ModelStreamFrame> {
          if (++attempts > 1) throw new Error("Unexpected extra model request");
          yield { type: "text_delta", blockId: "a", text: "first|" };
          if (!repair) yield* call(0, "verify", '{"n":"bad"}');
          yield { type: "text_delta", blockId: "b", text: "second" };
          if (mode === "invalid") {
            yield* call(1, "unknown", '{"x":42}');
            yield* call(2, "verify", '["not an object"]');
            yield* call(3, "verify", '{"broken":');
          }
          if (!repair) yield* call(mode === "invalid" ? 4 : 1, "finish", '{"n":2}');
          yield { type: "turn_end", stopReason: repair ? "end_turn" : "tool_use", usage, responseId: "original" };
        },
      };
      const contextTransform: ContextTransformPort | undefined = repair ? {
        id: "repair",
        afterTextOnlyTurn({ text }) {
          proposals++;
          expect(text).toBe("first|second");
          return [{ name: "finish", args: { n: 2 } }];
        },
      } : undefined;
      const tools: EngineToolSpec[] = ["verify", "finish"].map((name): EngineToolSpec => ({
        name, version: "1", effectClass: "external", conflictDomain: "report",
        resolveResources: () => ["report:A"],
        schema: { type: "object", required: ["n"], properties: { n: { type: "integer" } } },
        async execute(args) {
          starts.push({ name, args });
          if (mode === "preseal") throw Object.assign(new Error("stopped"), { writerStopped: true, effectNotStarted: true });
          return "ok";
        },
      }));
      const allow = { decision: "allow", policyRev: "1", terminateAfterCall: true } as const;
      const policyGate: PolicyGate = {
        authorityId: "fixture",
        authorize: c => !parked || c.args.n === 9 ? allow : {
          decision: "require_approval", policyRev: "1", terminateAfterCall: true,
          ticket: {
            requestId: "approve", toolName: c.toolName, toolVersion: c.toolVersion,
            argsDigest: c.argsDigest, targetResources: c.targetResources, effectClass: c.effectClass,
            deadlineMs: Date.now() + 60_000,
          },
        },
        reauthorizeOnAcquire: () => allow,
      };
      const append: JournalPort["append"] = async (...args) => {
        const result = await base.append(...args);
        if (args[0] === "turn" && args[3].some(e =>
          mode === "preseal" ? e.kind === "pending_terminal_after_turn" && e.state?.reason === "terminate_after_call"
            : e.kind === "in_flight_turn" && e.state?.mutationsUnlocked && (mode === "handoff" || repair))) {
          pause.release();
          await release.reached;
        }
        return result;
      };
      const journal = new Proxy(base, {
        get(instance, key) {
          if (key === "append") return append;
          const property = Reflect.get(instance, key);
          return typeof property === "function" ? property.bind(instance) : property;
        },
      });
      const spec = { tools, governance: { policyGate }, contextTransform };
      const first = createAgentEngine({ journal, modelPort, autoResumeParked: false });
      const handle = await first.open("turn", { ...spec, input: "go", target }, "input");
      const old = handle.waitForTerminal().catch(() => undefined);
      try {
        let current = handle;
        if (parked) {
          await expect.poll(async () => (await base.snapshot("turn"))?.parked).toBe(true);
          await first.submit("turn", "approve-command", {
            type: "approval_decision", requestId: "approve", approved: true,
            ...(mode === "edit" ? { editedArgs: { n: 9 } } : {}),
          });
        } else if (mode === "handoff" || mode === "preseal" || repair) {
          await pause.reached;
        }
        if (parked || mode === "handoff" || mode === "preseal" || repair) {
          const cold = createAgentEngine({ journal: new FileTransactionalJournal({ rootDir }), modelPort, autoResumeParked: false });
          current = await cold.resume("turn", spec);
          release.release();
        }
        const terminal = await current.waitForTerminal();
        const snap = await base.snapshot("turn");
        const turns = snap!.items.filter(item => item.kind === "assistant_turn");
        expect(turns).toHaveLength(1);
        const calls = turns[0]!.blocks.filter(b => b.type === "tool_call");
        expect(terminal).toMatchObject({ status: mode === "preseal" ? "failed" : "completed", finalOutputText: "first|second" });
        expect([attempts, proposals]).toEqual([1, repair ? 1 : 0]);
        expect(starts).toEqual([{ name: "finish", args: { n: mode === "edit" ? 9 : 2 } }]);
        expect(calls.at(-1)?.args).toEqual({ n: 2 });
        if (!repair) expect(calls[0]?.args).toEqual({ n: "bad" });
        if (mode === "invalid") {
          expect(calls[1]?.args).toEqual({ x: 42 });
          expect(calls[2]?.invalidArgsJson).toBe('["not an object"]');
          expect(calls[3]?.invalidArgsJson).toBe('{"broken":');
        }
        if (repair) {
          expect(calls[0]?.repairedFromText).toBe(true);
          expect(turns[0]!.continuationToken).toBeUndefined();
        }
        expect(terminal.settlements.map(s => s.callKey)).toEqual(calls.map(c => c.callKey));
        expect(terminal.settlements.map(s => s.status)).toEqual([
          ...Array(mode === "invalid" ? 4 : repair ? 0 : 1).fill("error"), mode === "preseal" ? "error" : "ok",
        ]);
        const records = await base.read("turn", 0);
        const closed = records.flatMap(({ entry }) =>
          entry.kind === "in_flight_turn" && entry.state ? [entry.state] : []).at(-1);
        expect(closed?.assistantBlocks).toEqual(turns[0]!.blocks);
        if (mode === "edit") {
          const intents = records.flatMap(({ entry }) => entry.kind === "dispatch_intent" ? [entry.args] : []);
          expect(intents).toEqual([{ n: 9 }]);
        }
      } finally {
        release.release();
        if (!parked) await old;
      }
    }, 15_000,
  );
});

it.each(["repair", "missing", "native", "cancel", "truncated", "disabled", "refusal"])(
  "requires a valid native boundary before repair across a payer handoff (%s)", async mode => {
    const rootDir = await createTempDir("repair-handoff");
    const paid = barrier(), release = barrier();
    const ledger = new InMemoryBudgetLease({ leaseId: "memory", maxTotalTokens: 5000 });
    const bills: string[] = [], starts: unknown[] = [], contacts: string[] = [];
    const budgetLease: BudgetLease = {
      authorityId: "fixture", reserve: r => ledger.reserve(r), snapshot: () => ledger.snapshot(),
      releaseUndelivered: id => ledger.releaseUndelivered(id),
      async settle(req) {
        bills.push(req.attemptId);
        if (bills.length === 1) { paid.release(); await release.reached; }
        return ledger.settle(req);
      },
    };
    const stopReason = mode === "native" || mode === "missing" ? "tool_use" : mode === "truncated" ? "max_tokens" : "end_turn";
    const modelPort: ModelPort = {
      canContinue: () => false, countInputTokensUpperBound: () => 3,
      async *stream({ attemptId }): AsyncIterable<ModelStreamFrame> {
        contacts.push(attemptId);
        if (contacts.length > 1) { yield { type: "turn_end", stopReason: "end_turn", usage }; return; }
        yield { type: "text_delta", text: '```tool_call\n{"name":"save","arguments":{"n":2}}\n```',
          ...(mode === "refusal" && { refusal: true as const }) };
        if (mode === "native") yield* call(0, "save", '{"n":1}');
        yield { type: "turn_end", stopReason, usage };
      },
    };
    const tools: EngineToolSpec[] = [{ name: "save", version: "1", schema: { type: "object" }, effectClass: "external",
      async execute(args) { starts.push(args.n); return "saved"; } }];
    const spec = { tools, governance: { budgetLease }, contextTransform: createContextTransformPipeline({
      weakModelTextToolRepair: { enabled: mode !== "disabled" },
    }) };
    const open = () => createAgentEngine({ modelPort, journal: new FileTransactionalJournal({ rootDir }), autoResumeParked: false });
    const first = await open().open("receipt", { ...spec, target, input: "go", maxOutputTokens: 32 }, "in");
    try {
      await paid.reached;
      const peer = open();
      const before = await first.getSnapshot();
      expect(before?.inFlightTurn).toMatchObject({ stopReason, budgetSettled: false, attemptId: contacts[0] });
      expect(starts).toHaveLength(0);
      if (mode === "cancel") await peer.submit("receipt", "cancel", { type: "cancel" });
      const restored = await peer.resume("receipt", spec);
      release.release();
      const result = await restored.waitForTerminal();
      const written = mode === "repair" || mode === "native";
      expect(starts).toEqual(written ? [mode === "native" ? 1 : 2] : []);
      expect(result.status).toBe(mode === "cancel" ? "cancelled" :
        mode === "missing" || mode === "truncated" ? "failed" : "completed");
      expect(contacts).toHaveLength(written ? 2 : 1);
      expect([...new Set(bills)]).toEqual(contacts);
      const calls = (await restored.getSnapshot())!.items.flatMap(item => item.kind === "assistant_turn"
        ? item.blocks.filter(b => b.type === "tool_call") : []);
      expect(calls.map(b => !!b.repairedFromText)).toEqual(written ? [mode === "repair"] : []);
    } finally {
      release.release();
      await first.waitForTerminal();
    }
  }, 15_000);
