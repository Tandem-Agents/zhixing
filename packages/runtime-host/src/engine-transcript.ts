import { createHash } from "node:crypto";
import {
  canonicalJsonStringify,
  type AssistantBlock,
  type AssistantTurnItem,
  type CanonicalItem,
  type InputPart,
  type ModelOrigin,
  type ModelTargetDescriptor,
  type NormalizedTokenUsage,
  type ToolCallItem,
  type ToolSettlementItem,
} from "@zhixing-ai/agent-engine";
import {
  type ContentBlock,
  type LLMProvider,
  type Message,
  type TextProtocolState,
  type ThinkingProtocolState,
  type TokenUsage,
  type ToolResultBlock,
  projectMessagesForSendView,
} from "@zhixing-ai/core/types";

export function digest(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export function modelTarget(
  provider: LLMProvider,
  model: string,
  contextWindow?: number,
): ModelTargetDescriptor {
  const protocol = provider.protocol ?? "local";
  const connection = provider.sourceConnectionId ?? provider.id;
  const key = provider.sourceOriginKey;
  const endpoint = key?.startsWith(protocol + "@") ? key.slice(protocol.length + 1) : "local";
  return { provider: connection, endpoint, protocol, authDomain: connection, model, contextWindow };
}

function originOf(state: ThinkingProtocolState | TextProtocolState): ModelOrigin {
  return {
    protocol: state.protocol,
    model: state.sourceModel,
    provider: state.sourceConnectionId,
    endpoint: state.sourceOriginKey.slice(state.protocol.length + 1),
    authDomain: state.sourceConnectionId,
  };
}

export function asUsage(usage: NormalizedTokenUsage): TokenUsage {
  return {
    inputTokens: usage.uncachedInputTokens,
    outputTokens: usage.outputTokens,
    ...(usage.reasoningTokens !== undefined ? { reasoningTokens: usage.reasoningTokens } : {}),
    ...(usage.totalInputTokens !== usage.uncachedInputTokens
      ? { totalInputTokens: usage.totalInputTokens }
      : {}),
    ...(usage.cacheReadTokens ? { cacheReadTokens: usage.cacheReadTokens } : {}),
    ...(usage.cacheWriteTokens ? { cacheWriteTokens: usage.cacheWriteTokens } : {}),
  };
}

type AddressedInput = { readonly commandId: string; readonly metadata?: Readonly<Record<string, unknown>> };
function inputMessages(item: AddressedInput) {
  return item.metadata?.messages as readonly Message[] | undefined;
}

export function inputIds(item: AddressedInput): string[] {
  const ids = inputMessages(item)?.flatMap((message) =>
    message.inputIdentity ? [message.inputIdentity.id] : [],
  );
  return ids?.length ? ids : [item.commandId];
}

export function inputParts(message: Message): InputPart[] {
  return message.content.map((block) => {
    if (block.type === "text") return { type: "text", text: block.text };
    if (block.type !== "image") throw new Error("模型输入包含不受支持的内容");
    const source = block.source;
    const data = source.type === "url" ? Buffer.from(source.url) : Buffer.from(source.data, "base64");
    const sha256 = digest(data);
    return {
      type: "media",
      modality: "image",
      media: {
        mediaId: sha256,
        sha256,
        byteLength: data.byteLength,
        ...(source.type === "url"
          ? { url: source.url, mediaType: "image/*" }
          : { inlineDataBase64: source.data, mediaType: source.mediaType }),
      },
    };
  });
}

function contentPart(part: InputPart): ContentBlock {
  if (part.type === "text") return { type: "text", text: part.text };
  if (part.modality !== "image") throw new Error("无法还原非图片附件");
  if (part.media.inlineDataBase64)
    return {
      type: "image",
      source: { type: "base64", data: part.media.inlineDataBase64, mediaType: part.media.mediaType },
    };
  if (part.media.url) return { type: "image", source: { type: "url", url: part.media.url } };
  throw new Error("图片缺少可读取的来源");
}

function historyTurn(message: Message, seq: number, target: ModelTargetDescriptor): AssistantTurnItem {
  const attemptId = `history:${seq}`;
  let sourceIndex = 0;
  const blocks: AssistantBlock[] = [];
  for (const block of message.content) {
    if (block.type === "text") {
      const state = block.protocolState;
      blocks.push({
        type: "text",
        text: block.text,
        ...(state && { phase: state.phase, itemId: state.itemId, origin: originOf(state) }),
      });
    } else if (block.type === "thinking") {
      // Legacy unsigned thinking has no transferable provenance.
      const state = block.protocolState;
      if (state)
        blocks.push({
          type: "reasoning",
          origin: originOf(state),
          summaryText: block.thinking,
          signature: state.signature ?? block.signature,
          encryptedContent: state.encryptedContent,
          opaqueStep: state.opaqueStep,
        });
    } else if (block.type === "tool_use") {
      const callKey = `${attemptId}:${sourceIndex}`;
      blocks.push({
        type: "tool_call",
        callKey,
        sourceIndex: sourceIndex++,
        providerCallId: block.id,
        name: block.name,
        args: block.input,
        argsDigest: digest(canonicalJsonStringify(block.input)),
        effectIdempotencyKey: callKey,
      });
    } else throw new Error("不支持的历史模型内容");
  }
  return {
    kind: "assistant_turn",
    seq,
    attemptId,
    origin: target,
    blocks,
    stopReason: sourceIndex > 0 ? "tool_use" : "end_turn",
  };
}

/** Import already paired conversation history. It can never authorize another dispatch. */
export function openingMessages(
  messages: readonly Message[],
  target: ModelTargetDescriptor,
  exemptTaskIndex?: number,
) {
  const projected = projectMessagesForSendView(messages, {
    exemptSubAgentTaskMessageIndex: exemptTaskIndex,
  });
  const history: CanonicalItem[] = [];
  const calls = new Map<string, ToolCallItem>();
  for (const message of projected.slice(0, -1)) {
    const seq = history.length + 1;
    if (message.role === "assistant") {
      const item = historyTurn(message, seq, target);
      history.push(item);
      for (const block of item.blocks)
        if (block.type === "tool_call") calls.set(block.providerCallId, block);
      continue;
    }
    const input: ContentBlock[] = [];
    for (const block of message.content) {
      if (block.type !== "tool_result") {
        input.push(block);
        continue;
      }
      const call = calls.get(block.toolUseId);
      if (!call) throw new Error("历史工具结果缺少对应的调用身份");
      calls.delete(block.toolUseId);
      history.push({
        kind: "tool_settlement",
        seq: history.length + 1,
        providerCallId: block.toolUseId,
        callKey: call.callKey,
        toolName: call.name,
        status: block.isError ? "error" : "ok",
        isError: !!block.isError,
        content: [{ type: "text", text: block.content }],
      });
    }
    if (input.length)
      history.push({
        kind: "user_input",
        seq: history.length + 1,
        commandId: `history:${seq}`,
        parts: inputParts({ role: "user", content: input }),
      });
  }
  const input = projected.at(-1);
  if (!input || input.role !== "user") throw new Error("委托缺少本轮用户输入");
  return { history, parts: inputParts(input) };
}

function provenance(origin: ModelOrigin) {
  return {
    sourceConnectionId: origin.provider,
    sourceOriginKey: origin.protocol + "@" + origin.endpoint,
    sourceModel: origin.model,
  };
}

export function assistantMessage(item: AssistantTurnItem): Message {
  const content: ContentBlock[] = item.blocks.map((block) => {
    if (block.type === "text") {
      const state: TextProtocolState | undefined =
        block.origin?.protocol === "openai-responses" && (block.itemId || block.phase)
          ? {
              protocol: "openai-responses",
              ...provenance(block.origin),
              ...(block.phase && { phase: block.phase }),
              ...(block.itemId && { itemId: block.itemId }),
            }
          : undefined;
      return { type: "text", text: block.text, ...(state && { protocolState: state }) };
    }
    if (block.type === "tool_call")
      return { type: "tool_use", id: block.providerCallId, name: block.name, input: { ...block.args } };
    const protocol = block.origin.protocol;
    const state: ThinkingProtocolState | undefined =
      protocol === "openai-responses" ||
      protocol === "openai-compatible" ||
      protocol === "anthropic-messages" ||
      protocol === "google-interactions"
        ? {
            protocol,
            ...provenance(block.origin),
            payloadVersion: 1,
            ...(block.signature && { signature: block.signature }),
            ...(block.encryptedContent && { encryptedContent: block.encryptedContent }),
            ...(block.opaqueStep && { opaqueStep: block.opaqueStep }),
          }
        : undefined;
    return {
      type: "thinking",
      thinking: block.summaryText ?? "",
      ...(block.signature && { signature: block.signature }),
      ...(state && { protocolState: state }),
    };
  });
  return { role: "assistant", content };
}

/** Only the engine's actual terminating settlement identifies an exclusive batch. */
export function exclusiveSelection(
  items: readonly CanonicalItem[],
  start: number,
  enabled?: readonly string[],
) {
  if (!enabled?.length) return;
  for (let i = start; i < items.length; i++) {
    const item = items[i]!;
    if (item.kind !== "tool_settlement") break;
    if (
      !item.nested &&
      item.executionStarted &&
      (item.triggeredTerminateAfterCall || item.terminateCallFailed) &&
      enabled.includes(item.toolName)
    )
      return item.toolName;
  }
}

export function settlementBlock(item: ToolSettlementItem, selected?: string): ToolResultBlock {
  return {
    ...(selected &&
      !item.executionStarted &&
      (item.status === "denied" || item.notStartedReason === "terminated_by_peer_call") && {
        disposition: { kind: "not-started", reason: "exclusive-control", selectedTool: selected },
      }),
    type: "tool_result",
    toolUseId: item.providerCallId,
    ...(item.spillRef && { spillRef: {
      callKey: item.callKey, sha256: item.spillRef.sha256,
      totalBytes: item.spillRef.totalBytes, inlineBytes: item.spillRef.inlineBytes,
    } }),
    ...((item.isError || (item.notStartedReason === "terminated_by_peer_call" && selected)) && {
      isError: true,
    }),
    content: item.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
  };
}

export function runMessages(items: readonly CanonicalItem[], enabled?: readonly string[]): Message[] {
  const out: Message[] = [];
  let selected: string | undefined;
  for (const [i, item] of items.entries()) {
    switch (item.kind) {
      case "assistant_turn":
        selected = exclusiveSelection(items, i + 1, enabled);
        out.push(assistantMessage(item));
        break;
      case "tool_settlement": {
        if (item.nested) continue;
        const tail = out.at(-1);
        const message: Message =
          tail?.role === "user" && tail.content[0]?.type === "tool_result"
            ? tail
            : { role: "user", content: [] };
        if (message !== tail) out.push(message);
        message.content.push(settlementBlock(item, selected));
        for (const part of item.content) if (part.type === "media") message.content.push(contentPart(part));
        break;
      }
      case "user_input": {
        const source = inputMessages(item);
        if (source) out.push(...structuredClone(source));
        else out.push({ role: "user", content: item.parts.map(contentPart) });
        break;
      }
    }
  }
  return out;
}
