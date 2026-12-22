import type { StreamEvent } from "@zhixing-ai/core";
import { describe, expect, it } from "vitest";
import { DISTILL_SYSTEM_PROMPT, buildDistillPrompt, collectStream } from "../distill.js";

async function* makeStream(events: StreamEvent[]): AsyncGenerator<StreamEvent, void, undefined> {
  for (const e of events) {
    yield e;
  }
}

describe("DISTILL_SYSTEM_PROMPT", () => {
  it("非空且包含关键约束词", () => {
    expect(DISTILL_SYSTEM_PROMPT).toBeTruthy();
    expect(DISTILL_SYSTEM_PROMPT).toContain("concise");
    expect(DISTILL_SYSTEM_PROMPT).toContain("Markdown");
    expect(DISTILL_SYSTEM_PROMPT).toMatch(/not invent/i);
  });
});

describe("buildDistillPrompt", () => {
  it("拼接顺序: prompt → 分隔 → URL → content", () => {
    const result = buildDistillPrompt("https://x.com/", "raw text", "What is X?");
    expect(result).toBe("What is X?\n\n---\nSource URL: https://x.com/\n\nContent:\nraw text");
  });

  it("prompt 在最前(让模型先看用户意图)", () => {
    const result = buildDistillPrompt("https://x.com/", "C", "P");
    expect(result.indexOf("P")).toBe(0);
    expect(result.indexOf("P")).toBeLessThan(result.indexOf("Source URL"));
    expect(result.indexOf("Source URL")).toBeLessThan(result.indexOf("C"));
  });

  it("超长 content 不被截断(截断责任在 caller)", () => {
    const big = "x".repeat(100_000);
    const result = buildDistillPrompt("https://x.com/", big, "P");
    expect(result).toContain(big);
  });
});

describe("collectStream", () => {
  it("累积 text_delta", async () => {
    const text = await collectStream(
      makeStream([
        { type: "message_start" },
        { type: "text_delta", text: "Hello " },
        { type: "text_delta", text: "world" },
        { type: "message_end", stopReason: "end_turn", usage: { inputTokens: 0, outputTokens: 0 } },
      ]),
    );
    expect(text).toBe("Hello world");
  });

  it("忽略 thinking_delta", async () => {
    const text = await collectStream(
      makeStream([
        { type: "thinking_block_start" },
        { type: "thinking_delta", thinking: "internal thought" },
        { type: "thinking_block_end" },
        { type: "text_delta", text: "answer" },
        { type: "message_end", stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 2 } },
      ]),
    );
    expect(text).toBe("answer");
    expect(text).not.toContain("internal thought");
  });

  it("orders interleaved items by output index and preserves repeated fragments", async () => {
    const stream = makeStream([
      { type: "text_delta", outputIndex: 0, text: "A" },
      { type: "text_delta", outputIndex: 1, text: "B" },
      { type: "text_delta", outputIndex: 0, text: "A" },
      { type: "message_end", stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 2 } },
    ]);
    await expect(collectStream(stream)).resolves.toBe("AAB");
  });

  it.each(["missing", "error", "max_tokens", "tool", "after"] as const)("rejects partial text on %s", async mode => {
    const events: StreamEvent[] = [{ type: "text_delta", text: "partial" }];
    if (mode === "error") events.push({ type: "error", error: new Error("broken") });
    if (mode === "tool") events.push({ type: "tool_call_start", id: "1", name: "x" });
    if (mode !== "missing") events.push({ type: "message_end", stopReason: mode === "max_tokens" ? "max_tokens" : "end_turn",
      usage: { inputTokens: 1, outputTokens: 2 } });
    if (mode === "after") events.push({ type: "text_delta", text: "trailing" });
    await expect(collectStream(makeStream(events))).rejects.toThrow();
  });

  it("clips the stable prefix, never an interleaved later item", async () => {
    const stream = makeStream([
      { type: "text_delta", outputIndex: 1, text: "z" },
      { type: "text_delta", outputIndex: 0, text: "a" },
      { type: "text_delta", outputIndex: 0, text: "b".repeat(20) },
    ]);
    await expect(collectStream(stream, 17)).resolves.toBe("ab[... truncated]");
  });

  it("stops at the local limit without waiting for more frames", async () => {
    async function* source(): AsyncGenerator<StreamEvent, void, undefined> {
      yield { type: "text_delta", text: "abc".repeat(30) };
      throw Error("read past limit");
    }
    await expect(collectStream(source(), 17)).resolves.toBe("ab[... truncated]");
  });
});
