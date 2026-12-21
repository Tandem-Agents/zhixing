import { describe, expect, it } from "vitest";
import { collectModelCompletion, type ChatRequest, type StreamEvent } from "@zhixing-ai/core/types";
import type { ModelCallResourceMeter } from "@zhixing-ai/core/contracts";
import { markRequestUndelivered } from "@zhixing-ai/core/resilience";
import { meteredProviderCall } from "../session-services.js";

const REQUEST: ChatRequest = { model: "test-model", messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }] };
const coded = (code: string) => Object.assign(new Error(`connect ${code}`), { code });
const unmarked = (code: string) => Object.assign(new Error("Connection error."), { cause: Object.assign(new TypeError("fetch failed"), { cause: coded(code) }) });
/** 受控传输已证明整次调用都没送达的错误（真实传输的证明见 cli 回环用例） */
const connectionError = (code: string) => { const error = unmarked(code); markRequestUndelivered(error); return error; };

function fixture(call: (request: ChatRequest) => AsyncGenerator<StreamEvent, void, undefined>) {
  const consumed: { usageId: string; tokens: number }[] = [];
  let index = 0;
  const meter: ModelCallResourceMeter = {
    reserve: async ({ callIndex }) => ({ usageId: `usage:${callIndex}` }),
    consume: async (usage) => { consumed.push(usage); },
  };
  const run = async () => {
    const events: StreamEvent[] = [];
    try {
      for await (const event of meteredProviderCall({ call, meter, nextCallIndex: () => ++index, defaultMaxOutputTokens: 100 })(REQUEST)) events.push(event);
    } catch (error) { return { events, error }; }
    return { events };
  };
  return { consumed, run };
}

describe("meteredProviderCall · 失败尝试的预占收束", () => {
  it("拒绝连接、只有适配器在发请求前产出的 message_start：请求未发出，按 0 token 收束本次预占", async () => {
    // 两个真实适配器都在发请求之前先产出 message_start（9840 真机上曾因此一次都没收束）
    const { consumed, run } = fixture(async function* () {
      yield { type: "message_start" };
      yield { type: "error", error: connectionError("ECONNREFUSED") };
    });
    const { events } = await run();
    expect(events.map((event) => event.type)).toEqual(["message_start", "error"]);
    expect(consumed).toEqual([{ usageId: "usage:1", tokens: 0 }]);
  });

  it("一个事件都没有就拒绝连接同样收束", async () => {
    const { consumed, run } = fixture(async function* () { yield { type: "error", error: connectionError("ECONNREFUSED") }; });
    await run();
    expect(consumed).toEqual([{ usageId: "usage:1", tokens: 0 }]);
  });

  it("以异常抛出的未发出失败同样收束", async () => {
    const { consumed, run } = fixture(async function* () { throw connectionError("ENOTFOUND"); });
    const { error } = await run();
    expect((error as Error).message).toBe("Connection error.");
    expect(consumed).toEqual([{ usageId: "usage:1", tokens: 0 }]);
  });

  it("发出后中断（连接重置）不收束：保留预占", async () => {
    const { consumed, run } = fixture(async function* () { yield { type: "error", error: unmarked("ECONNRESET") }; });
    await run();
    expect(consumed).toEqual([]);
  });

  it("没有传输证明的拒连（如首跳已收到请求、跟随跳转后才被拒）不收束", async () => {
    const { consumed, run } = fixture(async function* () {
      yield { type: "message_start" };
      yield { type: "error", error: unmarked("ECONNREFUSED") };
    });
    await run();
    expect(consumed).toEqual([]);
  });

  it("已收到服务端内容后才失败：即使是拒绝连接也不收束", async () => {
    const { consumed, run } = fixture(async function* () {
      yield { type: "message_start" };
      yield { type: "text_delta", text: "partial" };
      yield { type: "error", error: connectionError("ECONNREFUSED") };
    });
    await run();
    expect(consumed).toEqual([]);
  });

  it("收束失败不盖住原始失败", async () => {
    let index = 0;
    const events: StreamEvent[] = [];
    const meter: ModelCallResourceMeter = { reserve: async () => ({ usageId: "u" }), consume: async () => { throw new Error("governor unavailable"); } };
    for await (const event of meteredProviderCall({ call: async function* () { yield { type: "error", error: connectionError("ECONNREFUSED") }; }, meter, nextCallIndex: () => ++index, defaultMaxOutputTokens: 100 })(REQUEST)) events.push(event);
    expect((events.at(-1) as Extract<StreamEvent, { type: "error" }>).error.message).toBe("Connection error.");
  });

  it("辅助调用重建后使用不同联系身份，缺报不按零归还，输出按同一上限发出", async () => {
    const reserved: {attemptId?:string;tokenUpperBound:number}[] = [];
    const consumed: {usageId:string;tokens:number}[] = [];
    const emitted: number[] = [];
    for (const known of [false, true]) {
      const send = meteredProviderCall({
        defaultMaxOutputTokens: 1000,
        contextWindow: 400,
        meter: {
          reserve: async input => { reserved.push(input);return { usageId:input.attemptId! }; },
          consume: async input => { consumed.push(input); },
        },
        async *call(request) {
          emitted.push(request.maxTokens!);
          yield {type:"message_end",stopReason:"end_turn",usageAuthoritative:known,
            usage:{inputTokens:known ? 3 : 0, outputTokens:known ? 2 : 0}};
        },
      });
      for await (const frame of send(REQUEST)) expect(frame.type).toBe("message_end");
    }
    expect(reserved).toHaveLength(2);
    expect(new Set(reserved.map(r => r.attemptId)).size).toBe(2);
    expect(emitted[0]).toBeLessThan(400);
    expect(emitted[0]).toBe(emitted[1]);
    expect(reserved[0]!.tokenUpperBound).toBeGreaterThan(emitted[0]!);
    expect(reserved[0]!.tokenUpperBound).toBeLessThan(1000);
    expect(consumed).toEqual([{usageId:reserved[1]!.attemptId,tokens:5}]);
  });

  it("sends the request metered before an asynchronous reservation, with the original live signal", async () => {
    const source = structuredClone(REQUEST);
    const controller = new AbortController();
    const sent: ChatRequest[] = [];
    const run = meteredProviderCall({
      async *call(request) {
        sent.push(request);
        yield { type: "message_end", stopReason: "end_turn", usage: { inputTokens: 3, outputTokens: 2 } };
      },
      defaultMaxOutputTokens: 37,
      meter: {
        async reserve() {
          source.messages[0]!.content[0] = { type: "text", text: "more".repeat(200) };
          source.messages.push(source.messages[0]!);
          return { usageId: "paid", maxOutputTokens: 11 };
        },
        async consume() {},
      },
    });
    for await (const frame of run({ ...source, abortSignal: controller.signal })) expect(frame.type).toBe("message_end");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.messages).toEqual(REQUEST.messages);
    expect(sent[0]!.maxTokens).toBe(11);
    expect(sent[0]!.abortSignal?.aborted).toBe(false);
    controller.abort(Error("cancelled"));
    expect(sent[0]!.abortSignal?.reason).toBe(controller.signal.reason);
  });

  it.each([12, 545])("keeps the higher commitment on an error reading of %i tokens", async amount => {
    const { consumed, run } = fixture(async function* () {
      yield { type: "error", error: connectionError("ECONNREFUSED"), attemptUsage: {
        totalInputTokens: amount, uncachedInputTokens: amount - 5, cacheReadTokens: 5,
        cacheWriteTokens: 0, outputTokens: 0, authoritative: true,
      } };
    });
    const { events } = await run();
    expect(events[0]?.type).toBe("error");
    expect(consumed.map(bill => bill.tokens)).toEqual(amount === 12 ? [] : [545]);
  });

  it("成功调用照旧按实际用量收束一次", async () => {
    const { consumed, run } = fixture(async function* () {
      yield { type: "message_start" };
      yield { type: "message_end", stopReason: "end_turn", usage: { inputTokens: 3, outputTokens: 4 } };
    });
    await run();
    expect(consumed).toEqual([{ usageId: "usage:1", tokens: 7 }]);
  });
});

it.each(["replay", "aligned", "decrease", "dispute", "conflict"])(
  "uses the same evidence for the auxiliary answer and its payment on %s", async mode => {
    const usage = { totalInputTokens: 3, uncachedInputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0,
      outputTokens: 1, reasoningTokens: 1, authoritative: false };
    const first = { type: "usage", frameSeq: 1, usage: { ...usage, outputTokens: 0, reasoningTokens: 0 } } as const;
    const known = mode === "replay" || mode === "aligned";
    const consumed: number[] = [];
    const call = meteredProviderCall({
      defaultMaxOutputTokens: 8, meter: {
        async reserve() { return { usageId: "u" }; },
        async consume({ tokens }) { consumed.push(tokens); },
      },
      async *call() {
        yield first;
        yield { type: "usage", frameSeq: 2, usage };
        if (mode === "dispute") yield first;
        if (mode === "decrease") yield { ...first, frameSeq: 3 };
        yield { type: "text_delta", frameSeq: 4, text: "ok" };
        yield { type: "message_end", frameSeq: 5, stopReason: "end_turn", usage: {
          inputTokens: 3, outputTokens: 1, reasoningTokens: known ? 1 : 0,
        } };
        if (mode === "replay") yield structuredClone(first);
        if (mode === "conflict") yield { ...first, usage: { ...usage, outputTokens: 9000 } };
      },
    });
    const answer = collectModelCompletion(call(REQUEST));
    if (mode === "conflict") await expect(answer).rejects.toThrow();
    else {
      const result = await answer;
      expect(result.text).toBe("ok");
      expect(result.usage).toEqual(known ? { inputTokens: 3, outputTokens: 1, reasoningTokens: 1 } : undefined);
    }
    expect(consumed).toEqual(mode === "conflict" ? [9003] : known ? [4] : []);
  });

it.each(["reserve", "enter", "entered", "first", "trailer", "consume"])(
  "settles the original request once on cancellation during %s", async cut => {
    const gate = () => {
      let resolve!: () => void;
      const promise = new Promise<void>(open => { resolve = open; });
      return { resolve, promise };
    };
    const stop = new AbortController(), reached = gate(), release = gate();
    const charges: [string, number][] = [];
    let calls = 0;
    const wait = async () => { reached.resolve(); await release.promise; };
    const request = meteredProviderCall({
      defaultMaxOutputTokens: 5,
      meter: {
        async reserve() {
          if (cut === "reserve") await wait();
          return { usageId: "bill", async enter(begin) {
            if (cut === "enter") await wait();
            const result = await begin();
            if (cut === "entered") await wait();
            return result;
          }, observer: { async observe() {
            if (cut === "first" || cut === "trailer") await wait();
          } } };
        },
        async consume(bill) { charges.push([bill.usageId, bill.tokens]); if (cut === "consume") await wait(); },
      },
      async *call() {
        calls++;
        if (cut === "trailer") yield { type: "text_delta", text: "visible" };
        yield { type: "message_end", stopReason: "end_turn",
          usage: { inputTokens: 600, cacheReadTokens: 100, outputTokens: 4 } };
      },
    });
    const done = (async () => {
      for await (const _event of request({ ...REQUEST, abortSignal: stop.signal })) { /* drain */ }
    })();
    try {
      await Promise.race([reached.promise, done.then(() => { throw Error("missed receipt"); })]);
      stop.abort();
      await expect(done).rejects.toBe(stop.signal.reason);
      const sent = cut !== "reserve" && cut !== "enter";
      release.resolve();
      await new Promise(resolve => setImmediate(resolve));
      expect(calls).toBe(Number(sent));
      expect(charges).toEqual([["bill", sent ? 604 : 0]]);
    } finally { release.resolve(); }
  });

it("retains the numbered transport error and its usage even with a live cause", async () => {
  const error = new Error("interrupted", { cause: { close() {} } });
  const { run, consumed } = fixture(async function* () {
    yield { type: "error", frameSeq: 9, error, attemptUsage: {
      totalInputTokens: 3, uncachedInputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0,
      outputTokens: 9000, authoritative: false,
    } };
  });
  const { events } = await run();
  expect(events).toMatchObject([{ type: "error", error }]);
  expect(consumed.map(bill => bill.tokens)).toEqual([9003]);
});
