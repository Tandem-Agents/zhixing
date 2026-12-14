import { createTempDir } from "@zhixing-ai/test-utils";
import { expect, it, vi } from "vitest";
import {
  type BudgetLease, createAgentEngine, FileTransactionalJournal, MemoryJournal, type ModelPort,
} from "../durable.js";

const target = { provider: "test", model: "m", authDomain: "test", endpoint: "local", protocol: "openai-responses" };
const spec = { target, input: "go", maxOutputTokens: 2 };
const usage = { totalInputTokens: 3, uncachedInputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0,
  outputTokens: 2, authoritative: true };
const note = (text: string, type: "steer" | "append_input" = "steer") => ({
  type, parts: [{ type: "text", text }],
} as const);
const labels = (messages: unknown) => JSON.stringify(messages).match(/(?:steer|append)-\d/g) ?? [];

it.each(["private", "same", "durable"])("uses post-tool directions immediately and appends one per turn (%s)", async mode => {
  const journal = mode === "private" ? undefined : mode === "same" ? new MemoryJournal() :
    new FileTransactionalJournal({ rootDir: await createTempDir("direction") });
  const seen: string[][] = [], steps: number[] = [], read = vi.fn(async () => "read");
  const modelPort: ModelPort = {
    canContinue: () => false,
    async *stream(req) {
      if (seen.push(labels(req.messages)) === 1) {
        const call = { sourceIndex: 0, providerCallId: "read" };
        yield { type: "tool_call_start", ...call, name: "read" };
        yield { type: "tool_call_delta", ...call, argsFragment: "{}" };
        yield { type: "tool_call_end", ...call };
        yield { type: "turn_end", stopReason: "tool_use", usage };
      } else {
        yield { type: "text_delta", text: "ok" };
        yield { type: "turn_end", stopReason: "end_turn", usage };
      }
    },
  };
  const owner = createAgentEngine({ journal, modelPort });
  let current = owner;
  const contextTransform = { id: "inbox", async beforeModelStep({ step }: { step: number }) {
    steps.push(step);
    if (step !== 2) return;
    if (mode === "same") await owner.resume("r", { writerEpoch: 2 });
    if (mode === "durable" && current === owner) {
      current = createAgentEngine({ journal, modelPort });
      resumed = await current.resume("r", { tools, contextTransform });
      return;
    }
    for (const key of ["append-1", "steer-1", "append-2", "steer-2"]) {
      await current.submit("r", key, note(key, key.startsWith("append") ? "append_input" : "steer"));
    }
  } };
  const tools = [{ name: "read", version: "1", effectClass: "pure_read" as const, schema: { type: "object" as const }, execute: read }];
  let resumed: Awaited<ReturnType<typeof owner.resume>> | undefined;
  const original = await owner.open("r", { ...spec, tools, contextTransform }, "i");
  const result = await original.waitForTerminal();
  expect(result.status).toBe("completed");
  if (mode === "durable") expect((await resumed?.waitForTerminal())?.status).toBe("completed");
  expect(read).toHaveBeenCalledTimes(1);
  expect(steps).toEqual(mode === "durable" ? [1, 2, 2, 3, 4] : [1, 2, 3, 4]);
  const steer = ["steer-1", "steer-2"];
  expect(seen).toEqual([[], steer, [...steer, "append-1"], [...steer, "append-1", "append-2"]]);
  expect(result.unconsumedInputs).toEqual([]);
  for (const key of steer) {
    expect(await current.submit("r", key, note(key))).toMatchObject({ status: "consumed", seenAtStep: 2 });
  }
  expect(result.usage.totalInputTokens).toBe(12);
}, 12000);

it.each(["count", "reserve", "admission", "claim", "peer", "release", "append", "cancel"])(
  "a queued retry reaches the port only with the current direction (%s)", async cut => {
    const journal = new MemoryJournal(), admit = journal.admitStart.bind(journal);
    const held: string[] = [], paid: string[] = [], released: string[] = [], calls: string[] = [];
    const metered: string[][] = [], sent: string[][] = [], steerInFlight = vi.fn(async () => true);
    const command = cut === "append" ? note("append-1", "append_input") : note("steer-1");
    let accepted = false, releaseUnavailable = cut === "release";
    async function accept() {
      if (accepted || !calls.length) return;
      accepted = true;
      if (cut === "claim") await owner.resume("r", { writerEpoch: 2 });
      await sender.submit("r", "msg", command);
      if (cut === "cancel") await sender.submit("r", "cancel", { type: "cancel" });
    }
    journal.admitStart = async (request, begin) => {
      if (request.kind === "model" && !["count", "reserve"].includes(cut)) await accept();
      return admit(request, begin);
    };
    const budgetLease: BudgetLease = {
      authorityId: "payer",
      async reserve(req) {
        held.push(req.attemptId);
        if (cut === "reserve") await accept();
        return { granted: true, reservedTokens: 5 };
      },
      settle(req) { paid.push(req.attemptId); },
      releaseUndelivered(id) {
        if (releaseUnavailable && id === held[1]) throw new Error("release unavailable");
        released.push(id);
      },
      snapshot: () => ({ hardBudget: false, consumedTokens: 0, consumedCostMicros: 0,
        reservedPendingTokens: 0, reservedPendingCostMicros: 0 }),
    };
    const modelPort: ModelPort = {
      canContinue: () => false, steerInFlight,
      async countInputTokensUpperBound(req) {
        metered.push(labels(req.messages));
        if (cut === "count") await accept();
        return 3;
      },
      async *stream(req) {
        sent.push(labels(req.messages));
        if (calls.push(req.attemptId) === 1) {
          yield { type: "stream_error", error: new Error("retry"), retryable: true, undelivered: true };
        } else {
          yield { type: "text_delta", text: "ok" };
          yield { type: "turn_end", stopReason: "end_turn", usage };
        }
      },
    };
    const owner = createAgentEngine({ journal, modelPort });
    const sender = cut === "peer" ? createAgentEngine({ journal, modelPort }) : owner;
    const run = await owner.open("r", { ...spec, governance: { budgetLease },
      limits: { maxModelRetriesPerStep: 1, retryBaseDelayMs: 1, retryMaxDelayMs: 1 },
    }, "i");
    const result = await run.waitForTerminal();
    const cancel = cut === "cancel", append = cut === "append";
    expect(accepted).toBe(true);
    expect(result.status).toBe(cancel ? "cancelled" : "completed");
    expect(steerInFlight).not.toHaveBeenCalled();
    expect(sent).toEqual(cancel ? [[]] : append ? [[], [], ["append-1"]] : [[], ["steer-1"]]);
    expect(metered).toEqual(cancel ? [[], []] : append ? sent : [[], [], ["steer-1"]]);
    if (releaseUnavailable) {
      const id = held[1]!;
      const hold = async () => (await journal.snapshot("r"))!.budgetIntents![id]!;
      expect(await hold()).toMatchObject({ status: "reserved", undelivered: true });
      releaseUnavailable = false;
      const peer = createAgentEngine({ journal, modelPort });
      expect(await (await peer.resume("r", { governance: { budgetLease } })).waitForTerminal()).toEqual(result);
      expect((await hold()).status).toBe("released");
    }
    expect(paid).toEqual(calls.slice(1));
    expect(released).toEqual(held.filter(id => !paid.includes(id)));
    expect(result.usage.totalInputTokens).toBe(paid.length * 3);
    expect(result.unconsumedInputs.map(e => e.commandId)).toEqual(cancel ? ["msg"] : []);
    expect(await sender.submit("r", "msg", command)).toMatchObject(cancel ?
      { status: "sealed_unconsumed" } : { status: "consumed", seenAtStep: append ? 2 : 1 });
  },
);
