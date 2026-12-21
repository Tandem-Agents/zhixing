import type { ToolDefinition, ToolExecutionContext } from "@zhixing-ai/core";
import { OperationNotSubmitted, unconfirmedOperation } from "./operation-receipt.js";
import { isProtocolIdentifier, protocolDigest } from "@zhixing-ai/core/protocol";
import {
  ConversationApplicationError,
  conversationMessageId,
  type ConversationMessageStatus,
  validateConversationCommunicationRequest,
  type ConversationCommunicationRequest,
} from "@zhixing-ai/core/conversation/application";
import { runContextStorage } from "@zhixing-ai/orchestrator/runtime";

/** 工具只绑定真实运行身份；不持有目标状态，也不编排协作。 */
export interface ConversationCommunicationTransport {
  invoke(sourceConversationId: string, request: ConversationCommunicationRequest): Promise<unknown>;
}

export function communicationRejected(error: unknown) {
  return error instanceof OperationNotSubmitted || (error instanceof ConversationApplicationError && (
    error.reason === "turn-conversation-not-found" || error.reason === "turn-queue-full" ||
    error.reason === "turn-lifecycle-busy" || error.reason === "turn-identity-invalid"
  ));
}

const expectedMessage = (source: string, target: string, operationId: string) =>
  conversationMessageId({ kind: "conversation", conversationId: source }, "conversation:" + source, target, operationId);

export function createConversationTool(
  transport: ConversationCommunicationTransport,
): ToolDefinition {
  const operation = (context: Pick<ToolExecutionContext, "turnId" | "toolCallId">, lineage: string) => {
    const { toolCallId, turnId } = context;
    if (!toolCallId || !turnId) throw new Error("对话写操作缺少稳定的运行与工具调用身份");
    return protocolDigest("ConversationTool", 1, { turnId, lineage, toolCallId });
  };
  const receipt = async (source: string, target: string, operationId: string, input: string) => {
    const messageId = expectedMessage(source, target, operationId);
    const status = await transport.invoke(source, { action: "observe", conversationId: target, messageId }) as ConversationMessageStatus | null;
    const identity = status?.message?.inputIdentity;
    if (identity?.id !== messageId || identity.source.kind !== "conversation" || identity.source.conversationId !== source ||
        !isProtocolIdentifier(status?.runId) || status.message.role !== "user" || status.message.content.length !== 1 ||
        status.message.content[0]?.type !== "text" || status.message.content[0].text !== input) return;
    return JSON.stringify({ conversationId: target, messageId, runId: status.runId, accepted: true });
  };
  return {
    name: "conversation",
    effectClass: "external", conflictDomain: "conversations",
    operations: { argument: "action", pureReads: ["discover", "read", "observe"] },
    resolveResourceKeys(input) {
      const target = input.conversationId ?? (input.action === "read" ? runContextStorage.getStore()?.conversationId : undefined);
      return typeof target === "string" && target && (input.action === "send" || input.action === "read" || input.action === "observe")
        ? ["conversations:" + encodeURIComponent(target)] : ["domain:conversations:*"];
    },
    async readReceipt(input, context) {
      const run = runContextStorage.getStore();
      if (!run?.conversationId || input.action !== "send" || typeof input.input !== "string" ||
          typeof input.conversationId !== "string" || !context.turnId || !context.toolCallId) return;
      return receipt(run.conversationId, input.conversationId, operation(context, run.lineage), input.input);
    },
    description:
      "发现、读取其他对话，发送消息或查询接纳与处理状态。使用前可加载“对话通信”技能；发送不会切换当前对话，回信仍用发送。",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["discover", "new", "read", "send", "observe"] },
        conversationId: { type: "string", description: "目标对话标识；读取时省略表示当前对话" },
        input: { type: "string", description: "发送的消息正文" },
        messageId: { type: "string", description: "观察时使用发送回执中的消息标识" },
        query: { type: "string", description: "发现时按 ID、标题或场景名筛选" },
        scope: {
          type: "string",
          enum: ["all", "main", "workscene", "channel", "local"],
          description: "发现时按作用域筛选",
        },
        cursor: { type: "string", description: "发现时翻下一页的不透明游标" },
        name: { type: "string", description: "新建用户域主对话时的可选标题（与 sceneId 互斥）" },
        sceneId: { type: "string", description: "按精确工作场景 ID 幂等准备 ws:<sceneId>:primary（与 name 互斥）" },
        limit: { type: "integer", description: "分页大小（discover 为 1..100，read 为 1..200）" },
        before: {
          type: "object",
          properties: { shardId: { type: "string" }, runIndex: { type: "integer" } },
          required: ["shardId", "runIndex"],
          additionalProperties: false,
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
    isReadOnly: false,
    isParallelSafe: false,
    needsPermission: false,
    boundaries: [{ boundaryType: "app-state", access: "write", dynamic: false }],
    async call(input, context) {
      const run = runContextStorage.getStore();
      if (!run?.conversationId)
        return { content: "当前运行没有对话身份，无法使用对话通信。", isError: true };
      let request: ConversationCommunicationRequest | undefined;
      try {
        if (
          Object.keys(input).some(
            (key) =>
              ![
                "action",
                "conversationId",
                "input",
                "messageId",
                "limit",
                "before",
                "query",
                "scope",
                "cursor",
                "name",
                "sceneId",
              ].includes(key),
          )
        )
          throw new Error("对话通信不接受额外参数或自报身份");
        // 发送与新建身份来自本轮工具调用，模型不能自行填写来源或重试标识。
        const { action, ...parameters } = input;
        context.abortSignal?.throwIfAborted();
        request = validateConversationCommunicationRequest({
          action,
          ...parameters,
          ...(action === "read" && parameters.conversationId === undefined
            ? { conversationId: run.conversationId }
            : {}),
          ...(action === "send" || action === "new"
            ? { operationId: operation(context, run.lineage) }
            : {}),
        });
        const result = await transport.invoke(run.conversationId, request) as Record<string, unknown> | null;
        if (request.action === "send" && (result?.accepted !== true || result.conversationId !== request.conversationId ||
            result.messageId !== expectedMessage(run.conversationId, request.conversationId, request.operationId) ||
            !isProtocolIdentifier(result.runId)))
          throw new Error("对话接纳回执无效");
        if (request.action === "new" && (!isProtocolIdentifier(result?.conversationId) ||
            result.scope !== (request.sceneId ? "workscene" : "main") || result.sceneId !== request.sceneId ||
            typeof result.created !== "boolean")) throw new Error("新建对话回执无效");
        return { content: JSON.stringify(result ?? null), isError: false };
      } catch (error) {
        if (!communicationRejected(error) && (request?.action === "send" || request?.action === "new")) {
          if (request.action === "send" && typeof request.input === "string") {
            const content = await receipt(run.conversationId, request.conversationId, request.operationId, request.input)
              .catch(() => undefined);
            if (content) return { content, isError: false };
          }
          return unconfirmedOperation(error);
        }
        return { content: error instanceof Error ? error.message : "对话通信失败", isError: true };
      }
    },
  };
}

/** 只在启动时连接一次；运行期直接使用已绑定的有限通信端口。 */
export function createConversationCommunicationAssemblyHandle() {
  let target: ConversationCommunicationTransport | undefined;
  return {
    port: Object.freeze({
      invoke: (source: string, request: ConversationCommunicationRequest) => {
        if (!target) throw new OperationNotSubmitted("对话通信尚未就绪");
        return target.invoke(source, request);
      },
    }),
    bind(value: ConversationCommunicationTransport) {
      if (target) throw new Error("对话通信不能重复装配");
      target = value;
    },
  };
}
