import { expect, it } from "vitest";
import type { LogDraft } from "@zhixing-ai/core/logging";
import type { StreamEvent } from "@zhixing-ai/core/types";
import { observeProviderCall } from "../logging.js";

it.each(["once", "same", "distinct", "conflict", "truncated", "late-error"])(
  "observes physical model evidence without modifying the request stream (%s)", async mode => {
    const logs: LogDraft[] = [];
    const a = { type: "text_delta", text: "a", frameSeq: 1 } as const;
    const end = { type: "message_end", frameSeq: 3, stopReason: "end_turn",
      usage: { inputTokens: 7, outputTokens: 2, cacheReadTokens: 10, totalInputTokens: 17 } } as const;
    const raw: StreamEvent[] = [a];
    if (mode === "same" || mode === "distinct") raw.push({ ...a, frameSeq: mode === "same" ? 1 : 2 });
    raw.push(mode === "truncated" ? { ...end, rawStopReason: "max_tokens" } : end);
    if (mode === "conflict") raw.push({ ...end, usage: { inputTokens: 601, outputTokens: 3 } });
    if (mode === "late-error") raw.push({ type: "error", error: Error("later") });
    const result: StreamEvent[] = [];
    for await (const event of observeProviderCall(async function* () { yield* raw; }, { model: "m", messages: [] }, "fixture",
      { record: d => { logs.push(typeof d === "function" ? d() : d); } })) result.push(event);
    expect(result).toEqual(raw);
    const ok = ["same", "once", "distinct"].includes(mode);
    expect(logs.map(l => l.event)).toEqual(["requested", "returned"]);
    expect(logs[1]).toMatchObject({ result: ok ? "success" : "failure",
      data: { outputChars: mode === "distinct" ? 2 : 1, inputUnits: mode === "conflict" ? 601 : 17 } });
  });
