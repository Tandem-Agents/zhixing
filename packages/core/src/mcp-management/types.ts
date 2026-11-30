export interface McpExplicitConfirmPolicyInput {
  readonly requireExplicitConfirmation?: boolean;
  readonly explicitConfirmTools?: readonly string[];
}

export interface McpExplicitConfirmPolicy {
  requireExplicitConfirmation?: boolean;
  explicitConfirmTools?: string[];
}

/** MCP 接入决策；凭据只由秘密提供者保存，不属于此合同。 */
export interface McpServerConfigEntry extends McpExplicitConfirmPolicy {
  type?: "stdio" | "http";
  command?: string;
  args?: string[];
  url?: string;
  enabled?: boolean;
  tools?: { include?: string[]; exclude?: string[] };
}

/**
 * 投影并独立拷贝 MCP 逐次显式确认策略字段，保持既有扁平 JSON/规格形态：
 * 省略字段保持省略（不产生值为 undefined 的键），false 与空数组按原值无损保留并复制数组。
 */
export function pickMcpExplicitConfirmPolicy(
  source: McpExplicitConfirmPolicyInput | undefined,
): McpExplicitConfirmPolicy {
  if (!source) return {};
  return {
    ...(source.requireExplicitConfirmation !== undefined
      ? { requireExplicitConfirmation: source.requireExplicitConfirmation }
      : {}),
    ...(source.explicitConfirmTools !== undefined
      ? { explicitConfirmTools: [...source.explicitConfirmTools] }
      : {}),
  };
}

/** Reserves enough of the 64-character tool name budget for each server's tools. */
export function isValidMcpServerId(id: string): boolean {
  return id.length <= 40 && !id.includes("__") && /^[a-zA-Z0-9](?:[a-zA-Z0-9_-]*[a-zA-Z0-9])?$/.test(id);
}
