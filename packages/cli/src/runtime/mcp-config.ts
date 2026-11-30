/**
 * config.mcp → McpServerSpec[] 的装配层桥接。
 *
 * 配置 schema 归 providers、MCP 连接能力归 @zhixing-ai/mcp，二者由装配层（cli）桥接 ——
 * 与 setupChannels 读 config.messaging 装配 channel 实例同款分工，能力包不反向依赖
 * 配置层。
 *
 * 跳过两类 server：显式 enabled:false（用户停用）、serverId 不合法（含 `__` 等会破坏
 * `mcp__<server>__<tool>` 三段解析的字符）—— 后者从源头挡掉命名错位（fail-safe）。
 */

import { pickMcpExplicitConfirmPolicy } from "@zhixing-ai/core/mcp-management";
import { isValidServerId, type McpServerSpec } from "@zhixing-ai/mcp";
import type {
  McpCredentialProjection,
  McpConfig,
  McpServerConfigEntry,
} from "@zhixing-ai/providers";

/**
 * config.mcp（决策层）+ credentials.mcp（内容层）→ 连接规格。
 *
 * 凭证按 server 的 transport 注入：http → 请求头（如 Authorization）、stdio → 环境
 * 变量。当前阶段直接把 credentials.mcp.<id> 的字段作为 header / env 键值对（用户 / 接入
 * 引导填写正确的 key），系统不解释字段语义。
 */
export function parseServerSpecs(
  mcp: McpConfig | undefined,
  credentials?: McpCredentialProjection["mcp"],
): McpServerSpec[] {
  const servers = mcp?.servers;
  if (!servers) return [];

  const specs: McpServerSpec[] = [];
  for (const [serverId, entry] of Object.entries(servers)) {
    if (entry.enabled === false) continue;
    if (!isValidServerId(serverId)) continue;
    specs.push(toServerSpec(serverId, entry, credentials?.[serverId]));
  }
  return specs;
}

/**
 * 单个 server 的 config 条目（+ 可选凭证）→ 连接规格。
 *
 * 凭证按 transport 注入：http → 请求头、stdio → 环境变量（系统不解释字段语义，用户 / 引导
 * 填的 key 即注入 key）。enabled / serverId 合法性的过滤是 parseServerSpecs 的装载策略，
 * 不在此处——接入引导验证一个候选时直接调本函数、不受装载过滤影响。
 */
export function toServerSpec(
  serverId: string,
  entry: McpServerConfigEntry,
  secrets?: Record<string, string>,
): McpServerSpec {
  const transport = entry.type ?? "stdio";
  const spec: McpServerSpec = {
    serverId,
    transport,
    ...pickMcpExplicitConfirmPolicy(entry),
  };
  if (entry.command !== undefined) spec.command = entry.command;
  if (entry.args !== undefined) spec.args = entry.args;
  if (entry.url !== undefined) spec.url = entry.url;

  if (secrets && Object.keys(secrets).length > 0) {
    if (transport === "http") {
      spec.headers = secrets;
    } else {
      spec.env = secrets;
    }
  }
  return spec;
}
