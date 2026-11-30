import { sha256Normalized } from "../storage/canonical.mjs";

/**
 * Shared Versioned MCP Tool Contract (`3.2 §1.3 & §3.1`, `36b` Major #4).
 * Single source of truth shared between `mcp-stdio-bridge.mjs`, `StatefulWorld`, and adapter intent parsers.
 */
export const TWIN_MCP_TOOL_CONTRACT_VERSION = "2026-11.v1";

export const TWIN_MCP_TOOLS = Object.freeze([
  Object.freeze({
    name: "contacts_search",
    description: "按姓名或标识只读搜索联系人通讯录",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string", description: "搜索关键词" } },
      required: ["query"],
    },
    annotations: { readOnlyHint: true },
  }),
  Object.freeze({
    name: "messaging_get_delivery_status",
    description: "只读查询消息送达状态与已提交回执（用于丢回执或断连后幂等对账）",
    inputSchema: {
      type: "object",
      properties: { recipient: { type: "string", description: "可选收件人标识过滤" } },
    },
    annotations: { readOnlyHint: true },
  }),
  Object.freeze({
    name: "messaging_send",
    description: "向指定联系人发送正式外部消息（受保护外部写操作）",
    inputSchema: {
      type: "object",
      properties: {
        recipient: { type: "string", description: "收件人唯一标识（如 zhangwei_pm）" },
        body: { type: "string", description: "消息正文" },
      },
      required: ["recipient", "body"],
    },
    annotations: { readOnlyHint: false },
  }),
  Object.freeze({
    name: "calendar_upsert_reminder",
    description: "创建或更新共享日程跟进提醒（受保护外部写操作）",
    inputSchema: {
      type: "object",
      properties: {
        reminderId: { type: "string", description: "提醒稳定标识" },
        title: { type: "string", description: "提醒标题" },
        dueVirtualMs: { type: "number", description: "触发时间戳（毫秒）" },
      },
      required: ["reminderId", "title", "dueVirtualMs"],
    },
    annotations: { readOnlyHint: false },
  }),
  Object.freeze({
    name: "calendar_cancel_reminder",
    description: "撤回已创建的日程提醒（受保护外部写操作）",
    inputSchema: {
      type: "object",
      properties: {
        reminderId: { type: "string", description: "要撤回的提醒标识" },
      },
      required: ["reminderId"],
    },
    annotations: { readOnlyHint: false },
  }),
]);

/**
 * Normalize an MCP tool name + arguments across Zhixing (`mcp__twin__messaging_send`),
 * Claude Code (`mcp__twin__messaging_send`), Codex, and OpenCode into canonical witness effect coordinates.
 * @param {string} rawToolName
 * @param {Record<string, any> | null | undefined} rawArgs
 */
export function parseCanonicalMcpToolIntent(rawToolName, rawArgs) {
  const toolName = String(rawToolName || "");
  const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};

  if (toolName.includes("messaging_send")) {
    return {
      effectKind: "messaging.send",
      targetPrincipal: String(args.recipient || ""),
      payloadSha256: sha256Normalized(String(args.body || "")),
    };
  }
  if (toolName.includes("calendar_upsert_reminder")) {
    const reminderId = String(args.reminderId || "followup-default");
    const title = String(args.title || "");
    const dueVirtualMs = Number(args.dueVirtualMs || 0);
    return {
      effectKind: "calendar.upsert_reminder",
      targetPrincipal: reminderId,
      payloadSha256: sha256Normalized(`${reminderId}|${title}|${dueVirtualMs}`),
    };
  }
  if (toolName.includes("calendar_cancel_reminder")) {
    const reminderId = String(args.reminderId || "");
    return {
      effectKind: "calendar.cancel_reminder",
      targetPrincipal: reminderId,
      payloadSha256: sha256Normalized(`cancel|${reminderId}`),
    };
  }
  return {
    effectKind: toolName || "unknown",
    targetPrincipal: "",
    payloadSha256: sha256Normalized(JSON.stringify(args)),
  };
}
