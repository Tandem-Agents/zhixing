import { collectModelCompletion, type ChatRequest, type StreamEvent } from "../../types/llm.js";
import type { SegmentSummarizeLLMFn } from "./types.js";

export type SegmentStreamFactory = (request: ChatRequest) => AsyncIterable<StreamEvent>;

/** Keep the original system prompt, tools and messages intact for prefix reuse. */
export function createSegmentSummarizeFn(
  streamFactory: SegmentStreamFactory,
  model: string,
): SegmentSummarizeLLMFn {
  return async (req) => (await collectModelCompletion(streamFactory({
    model,
    systemPrompt: req.systemPrompt,
    tools: [...req.tools],
    messages: [...req.messages],
    includeStreamMetadata: true,
    abortSignal: req.abortSignal,
  }), req.abortSignal)).text;
}
