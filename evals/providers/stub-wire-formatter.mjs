import { randomUUID } from "node:crypto";

/**
 * Wire-Protocol Response Synthesizer for `$0` Deterministic Stub Mode (`Anthropic /messages`, `OpenAI /responses`, `OpenAI /chat/completions`).
 * Pure protocol formatting — contains ZERO task prompts or task ground-truth logic.
 */

export function defaultStubResponder() {
  return { text: "OK", toolCalls: [], zeroCost: true };
}

/**
 * @param {string} urlPath
 * @param {Record<string, any>} parsed
 * @param {Record<string, any>} stubResult
 * @param {{ inputTokens: number, outputTokens: number }} usage
 */
export function formatProtocolResponse(urlPath, parsed, stubResult, usage) {
  const toolCalls = stubResult.toolCalls ?? [];
  const text = stubResult.text ?? "";

  if (urlPath.includes("/messages")) {
    /** @type {Array<Record<string, any>>} */
    const content = [];
    if (text) content.push({ type: "text", text });
    for (const tc of toolCalls) {
      content.push({
        type: "tool_use",
        id: tc.id || `toolu_${randomUUID().slice(0, 12)}`,
        name: tc.name,
        input: tc.argumentsObj ?? JSON.parse(tc.arguments || "{}"),
      });
    }
    const stopReason = toolCalls.length > 0 ? "tool_use" : "end_turn";
    const msgId = `msg_${randomUUID().slice(0, 12)}`;
    const json = {
      id: msgId,
      type: "message",
      role: "assistant",
      model: parsed.model || "eval-stub-v1",
      content,
      stop_reason: stopReason,
      stop_sequence: null,
      usage: { input_tokens: usage.inputTokens, output_tokens: usage.outputTokens },
    };
    if (!parsed.stream) return { json };
    const sseChunks = [
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { ...json, content: [], stop_reason: null, usage: { input_tokens: usage.inputTokens, output_tokens: 0 } } })}\n\n`,
    ];
    content.forEach((block, idx) => {
      if (block.type === "text") {
        sseChunks.push(
          `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: idx, content_block: { type: "text", text: "" } })}\n\n`,
        );
        sseChunks.push(
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: idx, delta: { type: "text_delta", text: block.text } })}\n\n`,
        );
        sseChunks.push(`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: idx })}\n\n`);
      } else {
        sseChunks.push(
          `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: idx, content_block: { type: "tool_use", id: block.id, name: block.name, input: {} } })}\n\n`,
        );
        sseChunks.push(
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: idx, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } })}\n\n`,
        );
        sseChunks.push(`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: idx })}\n\n`);
      }
    });
    sseChunks.push(
      `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: usage.outputTokens } })}\n\n`,
    );
    sseChunks.push(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
    return { json, sseChunks };
  }

  if (urlPath.includes("/responses")) {
    /** @type {Array<Record<string, any>>} */
    const output = [];
    if (text) {
      output.push({
        id: `msg_${randomUUID().slice(0, 10)}`,
        type: "message",
        status: "completed",
        role: "assistant",
        content: [{ type: "output_text", text, annotations: [] }],
      });
    }
    for (const tc of toolCalls) {
      output.push({
        id: `fc_${randomUUID().slice(0, 10)}`,
        type: "function_call",
        status: "completed",
        call_id: tc.id || `call_${randomUUID().slice(0, 10)}`,
        name: tc.name,
        arguments: typeof tc.arguments === "string" ? tc.arguments : JSON.stringify(tc.argumentsObj ?? {}),
      });
    }
    const respObj = {
      id: `resp_${randomUUID().slice(0, 12)}`,
      object: "response",
      status: "completed",
      model: parsed.model || "eval-stub-v1",
      output,
      usage: {
        input_tokens: usage.inputTokens,
        output_tokens: usage.outputTokens,
        total_tokens: usage.inputTokens + usage.outputTokens,
      },
    };
    const sseChunks = [
      `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { ...respObj, output: [], status: "in_progress" } })}\n\n`,
      ...output.map(
        (item, outputIndex) =>
          `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: outputIndex, item })}\n\n`,
      ),
      `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: respObj })}\n\n`,
    ];
    return { json: respObj, sseChunks };
  }

  const formattedTools = toolCalls.map((/** @type {any} */ tc, /** @type {number} */ idx) => ({
    id: tc.id || `call_${randomUUID().slice(0, 12)}_${idx}`,
    type: "function",
    function: {
      name: tc.name,
      arguments: typeof tc.arguments === "string" ? tc.arguments : JSON.stringify(tc.argumentsObj ?? {}),
    },
  }));
  const finishReason = formattedTools.length > 0 ? "tool_calls" : "stop";
  const id = `chatcmpl_${randomUUID().slice(0, 12)}`;
  const json = {
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: parsed.model || "eval-stub-v1",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: text || (formattedTools.length > 0 ? null : ""),
          ...(formattedTools.length > 0 ? { tool_calls: formattedTools } : {}),
        },
        finish_reason: finishReason,
      },
    ],
    usage: {
      prompt_tokens: usage.inputTokens,
      completion_tokens: usage.outputTokens,
      total_tokens: usage.inputTokens + usage.outputTokens,
    },
  };
  const sseChunks = [];
  if (text) {
    sseChunks.push(
      `data: ${JSON.stringify({ id, object: "chat.completion.chunk", model: json.model, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n`,
    );
  }
  if (formattedTools.length > 0) {
    sseChunks.push(
      `data: ${JSON.stringify({
        id,
        object: "chat.completion.chunk",
        model: json.model,
        choices: [
          {
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: formattedTools.map((/** @type {any} */ tc, /** @type {number} */ i) => ({
                index: i,
                id: tc.id,
                type: "function",
                function: tc.function,
              })),
            },
            finish_reason: null,
          },
        ],
      })}\n\n`,
    );
  }
  sseChunks.push(
    `data: ${JSON.stringify({ id, object: "chat.completion.chunk", model: json.model, choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage: json.usage })}\n\n`,
  );
  sseChunks.push("data: [DONE]\n\n");
  return { json, sseChunks };
}
