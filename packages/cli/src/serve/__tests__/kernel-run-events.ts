import type { KernelRunEvent } from "@zhixing-ai/orchestrator/runtime";

/** Mutable inputs exercise the isolation boundary of each product binding. */
const variants = {
  text_delta: { type: "text_delta", text: "second", reply: 0, offset: 5 },
  progress_gap: { type: "progress_gap" },
  thinking_block_start: { type: "thinking_block_start" },
  thinking_delta: { type: "thinking_delta", thinking: "reason" },
  thinking_block_end: { type: "thinking_block_end" },
  assistant_message: {
    type: "assistant_message", reply: 0,
    message: { role: "assistant", content: [{ type: "text", text: "firstsecond" }] },
  },
  tool_start: { type: "tool_start", id: "t1", name: "read", input: { path: "a" } },
  tool_end: { type: "tool_end", id: "t1", name: "read", result: { content: "ok" }, duration: 1 },
  turn_complete: { type: "turn_complete", turnCount: 1, usage: { inputTokens: 2, outputTokens: 3 } },
} satisfies { [K in KernelRunEvent["type"]]: Extract<KernelRunEvent, { type: K }> };

export const KERNEL_EVENT_EXACT_SET: readonly KernelRunEvent[] = [
  { type: "text_delta", text: "first" },
  ...Object.values(variants),
];
