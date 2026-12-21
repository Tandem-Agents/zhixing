import { expect, it, vi } from "vitest";
import { createAgentEngine, InMemoryBudgetLease } from "@zhixing-ai/agent-engine";
import type { ChatRequest, LLMProvider, StreamEvent } from "@zhixing-ai/core/types";
import { createProviderModelPort } from "../model-port.js";

const protocols = ["openai-compatible", "openai-responses", "anthropic-messages", "google-interactions"] as const;
const usage = { inputTokens: 7, outputTokens: 2 };

it.each(protocols.flatMap(protocol => ["once", "start", "delta", "end", "distinct", "without sequence", "conflict"].map(
  mode => ({ protocol, mode }))))("preserves the signed reasoning in the next $protocol request ($mode)", async ({ protocol, mode }) => {
  const requests: ChatRequest[] = [];
  let starts = 0;
  const provider: LLMProvider = {
    id: "unit", protocol, sourceConnectionId: "unit", sourceOriginKey: protocol + "@local", models: [],
    async *chat(request) {
      requests.push(request);
      if (requests.length > 1) {
        yield { type: "text_delta", text: "done" };
        yield { type: "message_end", stopReason: "end_turn", usage };
        return;
      }
      yield { type: "message_start", frameSeq: 0 };
      const start = { type: "thinking_block_start", frameSeq: 1 } as const;
      const delta: StreamEvent = { type: "thinking_delta", thinking: "a",
        ...(mode !== "without sequence" && { frameSeq: 2 }) };
      const end = { type: "thinking_block_end", signature: "synthetic", frameSeq: 4 } as const;
      yield start;
      yield delta;
      if (mode === "start") yield { ...start };
      if (mode === "delta" || mode === "without sequence") yield { ...delta };
      if (mode === "distinct") yield { ...delta, frameSeq: 3 };
      if (mode === "conflict") yield { ...delta, thinking: "different" };
      yield end;
      if (mode === "end") yield { ...end };
      yield { type: "tool_call_start", name: "read", sourceIndex: 0, id: "q", frameSeq: 5 };
      yield { type: "tool_call_delta", sourceIndex: 0, id: "q", argsFragment: "{}", frameSeq: 6 };
      yield { type: "tool_call_end", sourceIndex: 0, id: "q", frameSeq: 7 };
      yield { type: "message_end", frameSeq: 8, stopReason: "tool_use", usage };
    },
  };
  const engine = createAgentEngine({ modelPort: createProviderModelPort(provider) });
  const handle = await engine.open("r", {
    target: { provider: "unit", authDomain: "unit", endpoint: "local", model: "synthetic", protocol },
    input: "go", tools: [{ name: "read", effectClass: "pure_read", schema: { type: "object" },
      async execute() { starts++; return "read"; } }],
  }, "i");
  const terminal = await handle.waitForTerminal();
  if (mode === "conflict") {
    expect(starts).toBe(0);
    expect(terminal.status).not.toBe("completed");
    return;
  }
  expect(terminal.status).toBe("completed");
  expect(starts).toBe(1);
  expect(requests).toHaveLength(2);
  const turn = (await handle.getSnapshot())!.items.find(item => item.kind === "assistant_turn");
  const summary = mode === "distinct" || mode === "without sequence" ? "aa" : "a";
  expect(turn?.blocks.filter(b => b.type === "reasoning")).toMatchObject([{ summaryText: summary, signature: "synthetic" }]);
  expect(requests[1]!.messages.flatMap(m => m.content).filter(b => b.type === "thinking"))
    .toMatchObject([{ thinking: summary }]);
});

it.each(["disabled", "enabled", "provider-disabled", "override", "unsupported-url"] as const)(
  "checks the actual projected image before contact and reservation (%s)", async mode => {
    let contacts = 0;
    const protocol = mode === "unsupported-url" ? "anthropic-messages" : "openai-compatible";
    const raw: LLMProvider = {
      id: "unit", protocol,
      models: [{ id: "m", name: "fixture", maxOutputTokens: 32, contextWindow: 4096,
        supportsImages: mode !== "provider-disabled" && mode !== "override" }],
      ...(mode === "override" && { modelInputCapabilities: { m: { images: true } } }),
      async *chat(request) {
        contacts++;
        expect(request.messages.at(-1)?.content[0]?.type).toBe("image");
        yield { type: "message_end", stopReason: "end_turn", usage };
      },
    };
    const port = createProviderModelPort(raw, { project: request => ({ ...request,
      messages: [...request.messages, { role: "user", content: [{ type: "image", source: mode === "unsupported-url"
        ? { type: "url", url: "https://fixture.invalid/image" }
        : { type: "base64", mediaType: "image/png", data: "YWJj" } }] }],
    }) });
    const budgetLease = new InMemoryBudgetLease({ maxTotalTokens: 5000 });
    const reserve = vi.spyOn(budgetLease, "reserve");
    const terminal = await createAgentEngine({ modelPort: port }).run({
      target: { provider: "unit", endpoint: "local", model: "m", protocol, authDomain: "unit", contextWindow: 4096,
        supportedModalities: mode === "disabled" ? [] : ["image"] },
      input: "go", maxOutputTokens: 32, governance: { budgetLease },
    });
    const ok = mode === "enabled" || mode === "override";
    expect(contacts).toBe(ok ? 1 : 0);
    expect(reserve).toHaveBeenCalledTimes(ok ? 1 : 0);
    if (ok) expect(terminal.status).toBe("completed");
    else expect(terminal.error?.code).toBe("capability_mismatch");
  });

it.each(["bound", "legacy"] as const)("requires plain and private response evidence to agree (%s)", async binding => {
  const target = { provider: "unit", authDomain: "unit", endpoint: "local", model: "mock", protocol: "openai-responses" };
  for (const mode of ["normal", "identity", "open", "filter", "mismatch"] as const) {
    const provider: LLMProvider = {
      id: "unit", models: [], ...(binding === "bound" && { protocol: "openai-responses" as const,
        sourceConnectionId: "unit", sourceOriginKey: target.protocol + "@local" }),
      async *chat() {
        yield { type: "message_start", messageId: "req" };
        yield { type: "thinking_block_start", outputIndex: 0 };
        yield { type: "thinking_delta", outputIndex: 0, thinking: "private" };
        if (mode !== "open") yield { type: "thinking_block_end", outputIndex: 0 };
        yield { type: "text_delta", text: "use", outputIndex: 1 };
        yield { type: "message_end", usage, responseId: mode === "identity" ? "other" : "req",
          stopReason: mode === "mismatch" ? "max_tokens" : "end_turn",
          rawStopReason: mode === "filter" ? "content_filter" : "end_turn" };
      },
    };
    const engine = createAgentEngine({ modelPort: createProviderModelPort(provider) });
    const handle = await engine.open("reply", { input: "go", target }, "input");
    const result = await handle.waitForTerminal();
    if (mode === "normal") {
      const reply = (await handle.getSnapshot())?.items.find(item => item.kind === "assistant_turn");
      expect(reply?.blocks.some(block => block.type === "reasoning")).toBe(binding === "bound");
      if (binding === "legacy") expect(reply?.continuationToken).toBeUndefined();
    }
    expect.soft(result.status, mode).toBe(mode === "normal" ? "completed" : "failed");
  }
});
