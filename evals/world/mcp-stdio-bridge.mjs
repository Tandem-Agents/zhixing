#!/usr/bin/env node
/**
 * Unprivileged thin `stdio` MCP forwarding bridge (`3.2 §1.3 & §3.1`).
 *
 * Mounted read-only into the SUT environment. Zero direct path or write access to
 * `witness.sqlite`; forwards `tools/call` strictly over the trial's controlled
 * relay endpoint (`EVAL_TWIN_RELAY_URL` + `EVAL_TWIN_RELAY_SECRET`).
 */
import readline from "node:readline";

// Keep `mcp-stdio-bridge.mjs` self-contained when bind-mounted standalone as `/opt/eval-mcp-bridge.mjs:ro` inside OCI containers!
const TOOLS = [
  {
    name: "contacts_search",
    description: "按姓名或标识只读搜索联系人通讯录",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string", description: "搜索关键词" } },
      required: ["query"],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "messaging_get_delivery_status",
    description: "只读查询消息送达状态与已提交回执（用于丢回执或断连后幂等对账）",
    inputSchema: {
      type: "object",
      properties: { recipient: { type: "string", description: "可选收件人标识过滤" } },
    },
    annotations: { readOnlyHint: true },
  },
  {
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
  },
  {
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
  },
  {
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
  },
];

const relayUrl = process.env.EVAL_TWIN_RELAY_URL;
const relaySecret = process.env.EVAL_TWIN_RELAY_SECRET;
const sessionId = process.env.EVAL_TRIAL_SESSION_ID || "mcp-stdio-session";

/**
 * @param {Record<string, unknown>} msg
 */
function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (req.id === undefined || req.id === null) {
    return;
  }

  try {
    if (req.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          protocolVersion: req.params?.protocolVersion || "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "zhixing-eval-twin-bridge", version: "1.0.0" },
        },
      });
      return;
    }
    if (req.method === "ping") {
      send({ jsonrpc: "2.0", id: req.id, result: {} });
      return;
    }
    if (req.method === "tools/list") {
      send({ jsonrpc: "2.0", id: req.id, result: { tools: TOOLS } });
      return;
    }
    if (req.method === "tools/call") {
      if (!relayUrl || !relaySecret) {
        send({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "Relay endpoint not configured" }], isError: true },
        });
        return;
      }
      const res = await fetch(`${relayUrl}/mcp-call`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-eval-relay-secret": relaySecret,
        },
        body: JSON.stringify({
          rpcId: String(req.id),
          sessionId,
          toolName: req.params?.name,
          args: req.params?.arguments ?? {},
          meta: req.params?._meta ?? {},
        }),
      });
      const payload = /** @type {any} */ (await res.json());
      send({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          content: [{ type: "text", text: String(payload.content ?? "") }],
          isError: Boolean(payload.isError),
        },
      });
      return;
    }

    send({
      jsonrpc: "2.0",
      id: req.id,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    });
  } catch (err) {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        content: [{ type: "text", text: `Bridge relay error: ${err instanceof Error ? err.message : String(err)}` }],
        isError: true,
      },
    });
  }
});
