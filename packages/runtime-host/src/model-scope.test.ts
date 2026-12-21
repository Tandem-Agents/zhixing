import { expect, it } from "vitest";
import { createTempDir } from "@zhixing-ai/test-utils";
import { createAgentEngine, FileTransactionalJournal, InMemoryBudgetLease, MemoryJournal } from "@zhixing-ai/agent-engine/durable";
import { collectModelCompletion, type StreamEvent } from "@zhixing-ai/core/types";
import { meteredProviderCall } from "@zhixing-ai/orchestrator/runtime";
import { assignmentBudget, scopedMeter } from "./engine-session.js";

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { open, wait };
}

it.each(["before", "after", "duplicate", "conflict"])(
  "charges the actual auxiliary reading when cancellation outruns stream cleanup (%s)", async mode => {
    const ready = gate(), release = gate(), closed = gate();
    const sent: string[] = [];
    const journal = new MemoryJournal();
    const budgetLease = new InMemoryBudgetLease({ maxTotalTokens: 2_000 });
    const engine = createAgentEngine({ journal, modelPort: {
      canContinue: () => false,
      countInputTokensUpperBound: () => 3,
      async *stream() { sent.push("main"); yield { type: "turn_end", stopReason: "end_turn" }; },
    } });
    const handle = await engine.open("r", {
      target: { provider: "local", endpoint: "local", authDomain: "local", model: "m", protocol: "openai-compatible" },
      input: "task", maxOutputTokens: 10, governance: { budgetLease },
      contextTransform: { id: "window", async beforeModelStep(ctx) {
        const run = meteredProviderCall({ meter: scopedMeter(ctx.modelCharges!), defaultMaxOutputTokens: 10,
          async *call() {
            sent.push("aux");
            const end = { type: "message_end", frameSeq: 2, stopReason: "end_turn",
              usage: { inputTokens: 601, outputTokens: 3, cacheReadTokens: 100 } } as const;
            try {
              if (mode !== "before") yield end;
              if (mode === "duplicate") yield { ...end };
              if (mode === "conflict") yield { ...end, usage: { inputTokens: 7, outputTokens: 3 } };
              ready.open();
              await release.wait;
              yield { ...end, frameSeq: 3, usage: { inputTokens: 900, outputTokens: 5 } };
            } finally { closed.open(); }
          } });
        await collectModelCompletion(abortSignal => run({ model: "light", messages: [], abortSignal }), ctx.abortSignal);
      } },
    }, "input");
    try {
      const terminal = handle.waitForTerminal();
      await Promise.race([ready.wait, terminal.then(() => { throw new Error("missed the billing cut"); })]);
      await engine.submit("r", "stop", { type: "cancel" });
      const result = await terminal;
      expect(result.status).toBe("cancelled");
      expect(sent).toEqual(["aux"]);
      expect(result.usage.totalInputTokens + result.usage.outputTokens).toBe(mode === "before" ? 0 : 604);
      const charges = Object.values((await journal.snapshot("r"))!.budgetIntents!);
      expect(charges).toHaveLength(1);
      const [charge] = charges;
      expect(charge!.attemptId).toMatch(/^aux:/);
      if (mode === "before") expect(charge!.reservedTokens).toBeGreaterThan(0);
      else if (mode === "conflict") expect(charge!.reservedTokens).toBe(604);
      else expect(charge!.actualTokens).toBe(604);
      release.open();
      await closed.wait;
      expect((await journal.snapshot("r"))!.terminal).toEqual(result);
    } finally { release.open(); }
  });

const target = { provider: "local", endpoint: "local", authDomain: "local", model: "m", protocol: "openai-compatible" };
const reading = (n: number) => ({
  totalInputTokens: n - 4, uncachedInputTokens: n - 34, cacheReadTokens: 30, cacheWriteTokens: 0,
  outputTokens: 4, authoritative: true,
});

it.each(["message_end", "usage", "error"].flatMap(type =>
  ["first", "second", "repriced"].flatMap(pull => [true, false].map(won => ({ type, pull, won })))))
  ("closes the $pull physical pull only after the $type race (reply won=$won)", async ({ type, pull, won }) => {
    const sent: string[] = [], exposed: number[] = [];
    const journal = new MemoryJournal(), abort = new AbortController(), waiting = gate();
    const budgetLease = new InMemoryBudgetLease({ maxTotalTokens: 500 });
    let reply!: (value: IteratorResult<StreamEvent, void>) => void;
    const pending = new Promise<IteratorResult<StreamEvent, void>>(resolve => { reply = resolve; });
    const engine = createAgentEngine({ journal, modelPort: {
      canContinue: () => false, countInputTokensUpperBound: () => 2,
      async *stream() { sent.push("main"); yield { type: "turn_end", stopReason: "end_turn" }; },
    } });
    const handle = await engine.open("r", { target, input: "task", maxOutputTokens: 4, governance: { budgetLease },
      contextTransform: { id: "meter", async beforeModelStep(ctx) {
        const run = meteredProviderCall({
          meter: scopedMeter(ctx.modelCharges!), defaultMaxOutputTokens: 5, call() {
            sent.push("aux");
            const source = (async function* (): AsyncGenerator<StreamEvent, void, undefined> {
              if (pull === "repriced") yield { type: "usage", frameSeq: 1, usage: reading(603) };
              else yield { type: "text_delta", frameSeq: 1, text: "ok" };
            })();
            const next = source.next.bind(source);
            let index = 0;
            source.next = () => {
              if (!index++ && pull !== "first") return next();
              waiting.open();
              return pending;
            };
            return source;
          },
        });
        try {
          for await (const event of run({ model: "light", messages: [], abortSignal: abort.signal }))
            exposed.push(event.frameSeq!);
        } catch (error) { if (!abort.signal.aborted) throw error; }
      } },
    }, "i");
    const terminal = handle.waitForTerminal();
    await Promise.race([waiting.wait, terminal.then(() => { throw Error("missed the outstanding pull"); })]);
    const value: StreamEvent = type === "message_end"
      ? { type, frameSeq: 2, stopReason: "end_turn", usage: { inputTokens: 600, outputTokens: 4, cacheReadTokens: 30 } }
      : type === "usage" ? { type, frameSeq: 2, usage: reading(604) }
      : { type: "error", frameSeq: 2, error: Error("lost"), attemptUsage: reading(604) };
    if (!won) abort.abort();
    reply({ done: false, value });
    if (won) abort.abort();
    const result = await terminal;
    const attempts = Object.values((await journal.snapshot("r"))!.budgetIntents!).filter(b => b.attemptId.startsWith("aux:"));
    expect(attempts).toHaveLength(1);
    const charge = attempts[0]!;
    expect(exposed).toEqual([...(pull === "first" ? [] : [1]), ...won ? [2] : []]);
    expect(charge.actualTokens ?? charge.reservedTokens).toBe(won ? 604 : pull === "repriced" ? 603 : 100);
    expect(sent).toEqual(won || pull === "repriced" ? ["aux"] : ["aux", "main"]);
    expect(result.usage.totalInputTokens + result.usage.outputTokens).toBe(won ? 604 : pull === "repriced" ? 603 : 0);
  });

it.each(["auxiliary", "delegated"].flatMap(source => [100, 103].map(tokens => ({ source, tokens }))))(
  "uses the same live allocation for $source and the main run at $tokens", async ({ source, tokens }) => {
    const rootDir = await createTempDir("shared-auxiliary");
    const openJournal = () => new FileTransactionalJournal({ rootDir });
    const journal = openJournal(), ready = gate(), release = gate(), sent: string[] = [];
    const account = () => new InMemoryBudgetLease({ leaseId: "root", maxTotalTokens: 105 });
    const first = await createAgentEngine({ journal, modelPort: {
      canContinue: () => false, countInputTokensUpperBound: () => 3,
      async *stream() { sent.push("main"); yield { type: "turn_end", stopReason: "end_turn" }; },
    } }).open("r", { target, input: "task", governance: { budgetLease: account() }, maxOutputTokens: 2,
      contextTransform: { id: "meter", async beforeModelStep(ctx) {
        const meter = scopedMeter(ctx.modelCharges!);
        if (source === "auxiliary") {
          const run = meteredProviderCall({ meter, defaultMaxOutputTokens: 5, async *call() {
            sent.push(source);
            yield { type: "message_end", stopReason: "end_turn", usage: { inputTokens: tokens - 4, outputTokens: 4 } };
            ready.open(); await release.wait;
          } });
          await collectModelCompletion(run({ model: "light", messages: [] }));
        } else {
          const child = createAgentEngine({ modelPort: {
            canContinue: () => false, countInputTokensUpperBound: () => 95,
            async *stream() {
              sent.push(source);
              yield { type: "turn_end", stopReason: "end_turn", usage: reading(tokens) };
              ready.open(); await release.wait;
            },
          } });
          await child.run({ target, input: "work", maxOutputTokens: 5,
            governance: { budgetLease: assignmentBudget({ modelCallResourceMeter: meter }) } });
        }
      } },
    }, "i");
    const terminal = first.waitForTerminal();
    try {
      await Promise.race([ready.wait, terminal.then(() => { throw Error("missed auxiliary reading"); })]);
      const peer = await createAgentEngine({ journal: openJournal(), modelPort: {
        canContinue: () => false, countInputTokensUpperBound: () => 3,
        async *stream() { sent.push("peer"); yield { type: "turn_end", stopReason: "end_turn" }; },
      } }).open("peer", { target, input: "work", maxOutputTokens: 2, governance: { budgetLease: account() } }, "j");
      expect((await peer.waitForTerminal()).status).toBe(tokens === 100 ? "completed" : "limit_exceeded");
    } finally { release.open(); await terminal; }
    expect(sent).toEqual(tokens === 100 ? [source, "peer"] : [source]);
    await journal.compactRun("r");
    const state = (await openJournal().snapshot("r"))!;
    expect(state.terminal).toEqual(await terminal);
    expect(Object.values(state.budgetIntents!).filter(b => b.attemptId.startsWith("aux:")))
      .toEqual([expect.objectContaining({ actualTokens: tokens })]);
  }, 12_000);
