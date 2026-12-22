import { expect, it, vi } from "vitest";
import * as providerFactory from "../create-provider.js";
import { verifyModelGeneration } from "../discovery/generation-verify.js";

it("derives the generation preview from the same ordered response as the completion", async () => {
  const provider = vi.spyOn(providerFactory, "createProviderFromResolved").mockReturnValue({
    id: "local", models: [],
    async *chat() {
      yield { type: "text_delta", outputIndex: 1, text: "c" };
      yield { type: "text_delta", outputIndex: 0, text: "ab" };
      yield { type: "message_end", stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } };
    },
  });
  try {
    const receipt = await verifyModelGeneration({
      connectionId: "local", adapter: "openai-responses", modelId: "test", userConfirmed: true,
      endpoint: "https://unit.invalid", auth: { mode: "none" }, network: { proxy: "direct", allowPrivateOrigin: false },
    });
    expect(receipt).toMatchObject({ status: "verified", previewText: "abc" });
    expect(provider).toHaveBeenCalledOnce();
  } finally { provider.mockRestore(); }
});
