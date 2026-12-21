/**
 * parseTaskUsageFromMessages —— 从会话消息中解析 Task 工具的 <usage> trailer。
 *
 * Task trailer 是 orchestrator 侧 Task 工具生产的文本协议，解析也必须留在
 * 运行体侧。server 只接收结构化结果，CLI / 飞书等接入面只做展示，避免多
 * 接入面各自理解工具私有格式。
 */

import { deriveToolCalls, type Message } from "@zhixing-ai/core/types";

export interface TaskUsageEntry {
  /** Task 工具调用顺序索引(1-based,按消息中出现顺序)。 */
  readonly index: number;
  /** Task 工具入参 description；缺失时为空串。 */
  readonly description: string;
  /** 子 agent 总 token(input + output,不含 cache 维度)。 */
  readonly tokens: number;
  /** 子工具调用数，成功、失败、中止三态都有。 */
  readonly toolUses: number;
  /** 子 dispatch 持续时间(ms)。 */
  readonly durationMs?: number;
  /** 子 agent id 前缀，供审计追踪。 */
  readonly subId?: string;
  readonly status: "succeeded" | "failed" | "aborted";
}

const USAGE_REGEX =
  /<usage>status:\s*(succeeded|failed|aborted),\s*tokens:\s*(\d+),\s*tool_uses:\s*(\d+),\s*duration_ms:\s*(\d+),\s*sub_id:\s*([0-9a-f]+)<\/usage>\s*$/;

export function parseTaskUsageFromMessages(
  messages: readonly Message[],
): TaskUsageEntry[] {
  const entries: TaskUsageEntry[] = [];
  let index = 0;
  for (const call of deriveToolCalls(messages)) {
    if (call.name !== "Task") continue;
    index++;
    const usage = USAGE_REGEX.exec(call.result);
    if (usage) entries.push({
      index,
      description: typeof call.input.description === "string" ? call.input.description : "",
      tokens: Number.parseInt(usage[2]!, 10),
      toolUses: Number.parseInt(usage[3]!, 10),
      durationMs: Number.parseInt(usage[4]!, 10),
      subId: usage[5],
      status: usage[1] as TaskUsageEntry["status"],
    });
  }
  return entries;
}
