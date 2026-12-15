/**
 * 内置 RPC 方法注册器
 *
 * 把所有 buildXxxMethod 集中到一处，便于：
 * - 一键注册所有方法（startServer 调用）
 * - 后续阶段按需追加（session、schedule、background、monitor 等）
 */

import { HandlerRegistry } from "../handlers.js";
import { buildMcpPendingMethod, buildMcpStatusV2Method } from "./mcp.js";
import { buildExtensionMethods } from "./extensions.js";
import { buildLogMethods } from "./logs.js";
import { buildAuthMethod } from "./auth.js";
import { buildHealthMethod } from "./health.js";
import { buildSessionStatusHistoryMethod, buildSessionToolOutputMethod } from "./conversation-status.js";
export { parseConversationStatusRequest, parseConversationRecoveryRequest, parseToolOutputRequest, readSessionToolOutput } from "./conversation-status.js";
import {
  buildSessionSendMethod,
  buildSessionInputReceiptMethod,
  buildSessionAdvancementConfirmMethod,
  buildSessionAdvancementDetailMethod,
  buildSessionAdvancementReviseMethod,
  buildSessionAdvancementCancelMethod,
  buildSessionAdvancementRedraftMethod,
  buildSessionListMethod,
  buildSessionHistoryMethod,
  buildSessionAbortMethod,
  buildSessionResolveMethod,
  buildSessionDeleteMethod,
  buildSessionSubscribeMethod,
  buildSessionUnsubscribeMethod,
  buildSessionRenameMethod,
  buildSessionGetModelSelectionMethod,
  buildSessionSetModelSelectionMethod,
  buildSessionPrepareAfterUsableMethod,
  buildSessionClearMethod,
  buildSessionCompactMethod,
  buildSessionContextBudgetMethod,
  buildSessionUsageMethod,
  buildSessionSecurityMethod,
  buildSessionNewMethod,
  buildSessionResumeMethod,
  buildSessionTaskListUpdateMethod,
  buildSessionTaskListMethod,
} from "./session.js";
import {
  buildWorksceneListMethod,
  buildWorksceneTasksMethod,
  buildWorksceneTaskStopMethod,
  buildWorksceneCreateMethod,
  buildWorksceneRenameMethod,
  buildWorksceneSetWorkdirMethod,
  buildWorksceneDeleteMethod,
  buildWorksceneEnterMethod,
  buildWorksceneExitMethod,
} from "./workscene.js";
import {
  buildScheduleListMethod,
  buildScheduleCreateMethod,
  buildScheduleUpdateMethod,
  buildScheduleDeleteMethod,
  buildScheduleRunMethod,
  buildScheduleAbortRunMethod,
  buildScheduleVerifyWriterStopMethod,
} from "./schedule.js";
import {
  buildServerShutdownMethod,
  buildServerInfoMethod,
  buildDeliveryResolveMethod,
  buildDutyMigrationTargetsMethod,
  buildDutyMigrationPrepareMethod,
  buildDutyMigrationCommitMethod,
  buildDutyMigrationCancelMethod,
  buildDeviceListMethod,
  buildDeviceRemoveMethod,
  buildDeviceContinueMethod,
  buildDeviceStatusMethod,
  buildAnchorUninstallPreflightMethod,
  buildAnchorUninstallBeginMethod,
  buildAnchorUninstallContinueMethod,
  buildAnchorUninstallCancelMethod,
  buildAnchorUninstallStatusMethod,
  buildLlmCompleteMethod,
  buildLlmCancelMethod,
  buildServerApplyModelConfigurationMethod,
  buildServerModelCatalogMethod,
} from "./server.js";
import { buildTrustListMethod, buildTrustRevokeMethod } from "./trust.js";
import {
  buildSkillListMethod,
  buildSkillListV2Method,
  buildSkillSetStateMethod,
  buildSkillSetVisibilityMethod,
  buildSkillArchiveMethod,
} from "./skill.js";
import {
  buildConfirmationListMethod,
  buildConfirmationResolveMethod,
} from "./confirmation.js";
import { buildProgramConversationMethods } from "./program-conversation.js";
export { mapProgramConversationRpcError } from "./program-conversation.js";

export interface BuiltinMethodsOptions {
  /** 后续阶段会注入更多依赖（scheduler 等） */
}

/**
 * 构建包含所有内置方法的 HandlerRegistry。
 * 调用方可继续 register 自定义方法。
 *
 * 注意：session.* 方法需要 ctx.server.conversation 被注入；scheduler.* 同理。
 * 注册方法本身不要求依赖存在——运行时缺失依赖才报错。
 */
export function buildBuiltinRegistry(_opts: BuiltinMethodsOptions = {}): HandlerRegistry {
  const registry = new HandlerRegistry();
  registry.registerAll([
    buildAuthMethod(),
    buildHealthMethod(),
    buildMcpPendingMethod(),
    buildMcpStatusV2Method(),
    ...buildExtensionMethods(),
    ...buildLogMethods(),
    // session.*
    buildSessionSendMethod(),
    buildSessionInputReceiptMethod(),
    buildSessionAdvancementConfirmMethod(),
    buildSessionAdvancementDetailMethod(),
    buildSessionAdvancementReviseMethod(),
    buildSessionAdvancementCancelMethod(),
    buildSessionAdvancementRedraftMethod(),
    buildSessionListMethod(),
    buildSessionHistoryMethod(),
    buildSessionStatusHistoryMethod(),
    buildSessionToolOutputMethod(),
    buildSessionAbortMethod(),
    buildSessionResolveMethod(),
    buildSessionDeleteMethod(),
    buildSessionSubscribeMethod(),
    buildSessionUnsubscribeMethod(),
    buildSessionRenameMethod(),
    buildSessionGetModelSelectionMethod(),
    buildSessionSetModelSelectionMethod(),
    buildSessionPrepareAfterUsableMethod(),
    // session 命令执行体(cli 命令 handler 变薄后的宿主侧执行)
    buildSessionClearMethod(),
    buildSessionCompactMethod(),
    buildSessionContextBudgetMethod(),
    buildSessionUsageMethod(),
    buildSessionSecurityMethod(),
    buildSessionNewMethod(),
    buildSessionResumeMethod(),
    buildSessionTaskListUpdateMethod(),
    buildSessionTaskListMethod(),
    // workscene.*（场景管理面 + 进出执行体）
    buildWorksceneListMethod(),
    buildWorksceneTasksMethod(),
    buildWorksceneTaskStopMethod(),
    buildWorksceneCreateMethod(),
    buildWorksceneRenameMethod(),
    buildWorksceneSetWorkdirMethod(),
    buildWorksceneDeleteMethod(),
    buildWorksceneEnterMethod(),
    buildWorksceneExitMethod(),
    // schedule.*
    buildScheduleListMethod(),
    buildScheduleCreateMethod(),
    buildScheduleUpdateMethod(),
    buildScheduleDeleteMethod(),
    buildScheduleRunMethod(),
    buildScheduleAbortRunMethod(),
    buildScheduleVerifyWriterStopMethod(),
    // server.*（控制面：shutdown / info）+ llm 轻推理通道(可信面)
    buildServerShutdownMethod(),
    buildServerInfoMethod(),
    buildDeliveryResolveMethod(),
    buildDutyMigrationTargetsMethod(),
    buildDutyMigrationPrepareMethod(),
    buildDutyMigrationCommitMethod(),
    buildDutyMigrationCancelMethod(),
    buildDeviceListMethod(),
    buildDeviceRemoveMethod(),
    buildDeviceContinueMethod(),
    buildDeviceStatusMethod(),
    buildAnchorUninstallPreflightMethod(),
    buildAnchorUninstallBeginMethod(),
    buildAnchorUninstallContinueMethod(),
    buildAnchorUninstallCancelMethod(),
    buildAnchorUninstallStatusMethod(),
    buildLlmCompleteMethod(),
    buildLlmCancelMethod(),
    buildServerApplyModelConfigurationMethod(),
    buildServerModelCatalogMethod(),
    // trust.*（信任规则管理面）
    buildTrustListMethod(),
    buildTrustRevokeMethod(),
    // skill.*（技能库管理面 + 补全候选源,写后广播 skill.changed）
    buildSkillListMethod(),
    buildSkillListV2Method(),
    buildSkillSetStateMethod(),
    buildSkillSetVisibilityMethod(),
    buildSkillArchiveMethod(),
    // confirmation.*（远程权限确认：list / resolve —— RPC 客户端用；pending/resolved 推送由 ConfirmationBridge 处理）
    buildConfirmationListMethod(),
    buildConfirmationResolveMethod(),
    // conversation.program.*（本机外部程序/智能体窄对话接收口，仅回环连接可调）
    ...buildProgramConversationMethods(),
  ]);
  return registry;
}

/** Canonical serializable registry view used by both production drift checks and golden generation. */
export function captureBuiltinRegistryDescriptor(): readonly {
  readonly name: string;
  readonly requiresAuth: boolean;
}[] {
  return buildBuiltinRegistry()
    .list()
    .map(({ name, requiresAuth = true }) => ({ name, requiresAuth }))
    .sort((left, right) => left.name.localeCompare(right.name, "en-US"));
}

export const DEVICE_LOCAL_RPC_METHODS = Object.freeze([
  "logs.search", "logs.read", "logs.status", "logs.apply-policy",
  "auth",
  "health",
  "mcp.pending",
  "mcp.statusV2",
  "extensions.list",
  "extensions.set-enabled",
  "extensions.refresh",
  "extensions.apply-configuration",
  "server.shutdown",
  "server.apply-model-configuration",
  "server.model-catalog",
  "server.uninstall.preflight",
  "server.uninstall.begin",
  "server.uninstall.continue",
  "server.uninstall.cancel",
  "server.uninstall.status",
  "conversation.program.list",
  "conversation.program.new",
  "conversation.program.read",
  "conversation.program.send",
  "conversation.program.result",
] as const);

/** Canonical finite authority surface relayed to the current duty device. */
export function captureCurrentAnchorRelayMethods(): readonly string[] {
  const local = new Set<string>(DEVICE_LOCAL_RPC_METHODS);
  return Object.freeze(
    captureBuiltinRegistryDescriptor()
      .map(({ name }) => name)
      .filter((name) => !local.has(name)),
  );
}
