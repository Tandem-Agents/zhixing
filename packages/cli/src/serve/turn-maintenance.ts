/**
 * 宿主侧 turn 后维护 —— ConversationManager.onTurnCommitted 的装配实现。
 *
 * 所有入口(RPC / 渠道)的 turn 持久化成功后经唯一汇聚点触发:
 * 首轮(turnCount === 1)后用轻量 LLM 给 name 仍为 id 的用户对话起名，
 * 改名成功经 onRenamed 通知接入面(session.changed renamed 组播挂点)。
 * 场景对话(ws: 前缀)与 ephemeral 对话不参与 main 列表命名；维护调用
 * fire-and-forget 且静默兜错，不影响用户主路径。
 */

import { buildConversationNamerPrompt, parseConversationId, sanitizeConversationName, type Conversation } from "@zhixing-ai/core/conversation";
import { extractText } from "@zhixing-ai/core";
import { userMessageOf } from "@zhixing-ai/core/types";
import type { TurnCommittedInfo } from "@zhixing-ai/owner-kernel/conversation-manager";

/** 自动命名所需的 meta 仓窄面 */
export interface NamerConversationRepo {
  get(id: string): Promise<Conversation | null>;
  rename(id: string, name: string): Promise<Conversation>;
}
export interface TurnMaintenanceDeps {
  convRepo: NamerConversationRepo;
  /** 自动命名成功后的通知挂点(组播 session.changed renamed) */
  onRenamed?: (conversationId: string, name: string) => void;
  /**
   * control 治理包装——后台维护的每次外调经资源治理准入计量；
   * 生产装配必须注入，缺省直通仅供未装配治理面的测试组合根
   */
  governCallText?: (
    call: (
      prompt: string,
      role?: "main" | "light",
    ) => Promise<string>,
  ) => (prompt: string, role?: "main" | "light") => Promise<string>;
}

export function createTurnMaintenance(
  deps: TurnMaintenanceDeps,
): (info: TurnCommittedInfo) => void {
  return (info) => {
    if (info.ephemeral) return;
    if (parseConversationId(info.conversationId).scope.kind !== "user") return;
    const runtime = info.runtime;
    const callText = runtime.callText
      ? deps.governCallText
        ? deps.governCallText(runtime.callText.bind(runtime))
        : runtime.callText.bind(runtime)
      : undefined;

    if (info.turnCount === 1 && callText) {
      void autoNameFirstTurn(deps, info, callText).catch(() => {});
    }
  };
}

/**
 * 首轮自动命名——双查守卫(infer 前后 name 仍为 id 才改)防与用户手动改名竞争;
 * 渠道对话在持久会话建立时已有 meta,因此与 CLI 对话共用同一命名路径。
 */
async function autoNameFirstTurn(
  deps: TurnMaintenanceDeps,
  info: TurnCommittedInfo,
  callText: (prompt: string, role?: "main" | "light") => Promise<string>,
): Promise<void> {
  const userMsg = userMessageOf(info.runMessages);
  if (!userMsg) return;
  const text = extractText(userMsg).trim();
  if (!text) return;

  const conv = await deps.convRepo.get(info.conversationId);
  if (!conv || conv.name !== conv.id) return;

  const raw = await callText(buildConversationNamerPrompt(text));
  const name = sanitizeConversationName(raw);
  if (!name) return;

  const latest = await deps.convRepo.get(info.conversationId);
  if (!latest || latest.name !== latest.id) return;

  await deps.convRepo.rename(info.conversationId, name);
  deps.onRenamed?.(info.conversationId, name);
}
