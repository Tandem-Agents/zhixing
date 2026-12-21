import {
  assertModelRequest, collectModelCompletion, isSameTrustedThinkingSource,
  type ChatRequest, type LLMProvider, type StreamEvent,
} from "../../types/llm.js";
import type { ContentBlock, Message } from "../../types/messages.js";
import type { SegmentSummarizeLLMFn } from "./types.js";

export type SegmentStreamFactory = (request: ChatRequest) => AsyncIterable<StreamEvent>;

/** Keep the visible history and pair order. Only the original model can replay private blocks. */
function summaryMessage(message: Message, model: string, provider?: LLMProvider): Message {
  if (!message.content.some(block => block.type === "thinking" || (block.type === "text" && block.protocolState)))
    return message;
  const content: ContentBlock[] = [];
  for (const block of message.content) {
    if (block.type === "thinking" || block.type === "text" && block.protocolState) {
      const state = block.protocolState;
      if (state?.sourceModel !== model || !provider || !isSameTrustedThinkingSource(state, provider)) {
        if (block.type === "text") {
          const { protocolState: _foreign, ...visible } = block;
          content.push(visible);
        }
        continue;
      }
    }
    content.push(block);
  }
  return { ...message, content };
}

export function createSegmentSummarizeFn(
  streamFactory: SegmentStreamFactory,
  model: string,
  provider?: LLMProvider,
): SegmentSummarizeLLMFn {
  return async req => {
    const request = {
      model, systemPrompt: req.systemPrompt, tools: [...req.tools], messages: [...req.messages],
      includeStreamMetadata: true, abortSignal: req.abortSignal,
    };
    assertModelRequest(request, provider);
    request.messages = request.messages.map(message => summaryMessage(message, model, provider))
      .filter((message, index) => message.content.length > 0 || req.messages[index]!.content.length === 0);
    return (await collectModelCompletion(abortSignal => streamFactory({ ...request, abortSignal }), req.abortSignal)).text;
  };
}
