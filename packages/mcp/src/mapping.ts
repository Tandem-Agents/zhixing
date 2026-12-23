/**
 * 映射层 —— 把已发现的 MCP 工具物化成知行 ToolDefinition。
 *
 * 映射后的 MCP 工具由 assembleSession 通过 extraTools 装配，
 * 与内置工具共用安全检查和引擎调度。
 *
 * 纯函数：调用通道（McpCallFn）由 hub 注入，映射层不依赖任何连接 / SDK，可独立单测。
 * 命名规则（消毒 / 长度 / 去重）委托 naming 模块，本层只做字段映射。
 */

import type { JsonSchema, ToolDefinition, ToolResult } from "@zhixing-ai/core";
import { assertSupportedToolSchema } from "@zhixing-ai/agent-engine/schema";
import { makeUniqueToolName, parseToolName } from "./naming.js";
import type { McpCallFn, McpServerContext, McpToolDescriptor } from "./types.js";

/** 工具端口按此值限制成功结果的内联字符数。 */
const MAX_RESULT_CHARS = 100_000;
/** 工具描述上限 —— 防巨描述灌爆 system prompt。 */
const MAX_DESCRIPTION_CHARS = 2048;

/**
 * 把一个 server 的工具描述列表映射成 ToolDefinition[]。
 *
 * server 级信息（id / transport）由 `server` 一次性提供，工具描述只含工具自身属性 ——
 * 故同批必属同一 server，不存在跨 server 混入。工具名的消毒、长度约束、同 server
 * 去重全部由 makeUniqueToolName 保证。
 */
export function mapServerTools(
  server: McpServerContext,
  descriptors: readonly McpToolDescriptor[],
  callTool: McpCallFn,
): ToolDefinition[] {
  const usedNames = new Set<string>();
  const tools: ToolDefinition[] = [];

  for (const descriptor of descriptors) {
    const toolName = makeUniqueToolName(
      server.serverId,
      descriptor.name,
      usedNames,
    );
    // Reserve the original name even for unavailable declarations, so a sibling cannot inherit it.
    const inputSchema = supportedSchema(descriptor);
    if (inputSchema) tools.push(mapOne(server, descriptor, toolName, callTool, inputSchema));
  }

  return tools;
}

function mapOne(
  server: McpServerContext,
  descriptor: McpToolDescriptor,
  toolName: string,
  callTool: McpCallFn,
  inputSchema: JsonSchema,
): ToolDefinition {
  const readOnly = descriptor.readOnlyHint === true;
  const explicitConfirm =
    server.requireExplicitConfirmation === true ||
    Boolean(server.explicitConfirmTools?.includes(descriptor.name));
  // 确认面的可读名与终端过程行同一规则（反解析三段名）：“工具（服务）”
  const parsed = parseToolName(toolName);

  return {
    name: toolName,
    description: truncate(descriptor.description ?? "", MAX_DESCRIPTION_CHARS),
    inputSchema,
    ...(parsed ? { confirmationDisplayContext: { toolDisplayName: `${parsed.tool}（${parsed.serverId}）` } } : {}),
    // readOnlyHint 用于权限分类和提示。未声明 effectClass 时，引擎按 external 调度。
    isReadOnly: readOnly,
    isParallelSafe: readOnly,
    needsPermission: true,
    ...(explicitConfirm ? { requiresExplicitConfirmation: true } : {}),
    // 权限规则匹配的主参数：取 inputSchema.required 中第一个 string 字段（比
    // 依赖 Object.values 顺序的默认启发式稳定）；无合适字段则留空、回退启发式。
    permissionArgumentKey: inferPermissionArgumentKey(inputSchema),
    // MCP 在知行里属"外部服务"类。未声明逐次显式确认的读类 access 归 observe 放行；
    // 非只读或显式要求逐次确认的工具均归 invoke（external），防止 auto-approve-safe 超时旁路。
    boundaries: [
      {
        boundaryType: "external-service",
        access: readOnly && !explicitConfirm ? "query" : "invoke",
        dynamic: false,
      },
    ],
    maxResultChars: MAX_RESULT_CHARS,
    // stdio server 持有子进程，中断需优雅停止；http 直接取消请求即可。
    interruptBehavior: server.transport === "stdio" ? "grace" : "cancel",

    async call(input, context): Promise<ToolResult> {
      try {
        // 转发用 MCP 原始工具名（descriptor.name），而非消毒后的知行名。
        return await callTool(server.serverId, descriptor.name, input, {
          declaration: descriptor,
          signal: context.abortSignal,
          records: context.mcpRecords,
          toolCallId: context.toolCallId,
        });
      } catch (err) {
        // 取消交给引擎按调用身份和执行证据结算。
        if (context.abortSignal?.aborted) throw err;
        // 其余意外异常作防御性兜底（hub 约定不抛），转 isError 不污染主 loop。
        const reason = err instanceof Error ? err.message : String(err);
        return { content: `${toolName} failed: ${reason}`, isError: true,
          executionEvidence: { writerStopped: false, effectFailedCleanly: false } };
      }
    },
  };
}

/** Check the exact object that the tool adapter will register. Never remove constraints to make it fit. */
export function supportedSchema({ inputSchema: raw }: McpToolDescriptor): JsonSchema | undefined {
  const schema = typeof raw === "object" && raw !== null && "type" in raw && raw.type === "object"
    ? raw as JsonSchema : { type: "object" } as const;
  try {
    assertSupportedToolSchema(schema as Parameters<typeof assertSupportedToolSchema>[0]);
    return schema;
  } catch {
    return undefined;
  }
}

/** 从 inputSchema.required 推断权限匹配主参数：第一个 type:"string" 的 required 字段。 */
function inferPermissionArgumentKey(schema: JsonSchema): string | undefined {
  const required = schema.required;
  if (!required || required.length === 0) return undefined;
  for (const key of required) {
    if (schema.properties?.[key]?.type === "string") return key;
  }
  return undefined;
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max);
}
