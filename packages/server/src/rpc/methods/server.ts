/**
 * server.* RPC 命名空间 —— 应用层控制面
 *
 * 作用：
 * 1. 提供跨平台 graceful shutdown 通道（Windows SIGTERM 等价 force-kill，
 *    必须走应用层 RPC 才能真正优雅）
 * 2. 承载 server.info / server.reload 等控制方法
 *
 * `server.shutdown` 先耐久 accepted 并完成安全收束，再触发进程清理；
 * RPC 响应只确认可重放的 ready-to-stop，不会把后台失败吞掉。
 */

import { isDeliveryItemId } from "@zhixing-ai/core/delivery";
import { DELIVERY_RESOLVE_UNCERTAIN_COMMAND } from "@zhixing-ai/core/delivery/application";
import { createDeliveryResolutionFence } from "@zhixing-ai/owner-kernel/delivery";
import {
  DeviceAdministrationApplicationError,
  DEVICE_ADMINISTRATION_BEGIN_CURRENT_REMOVAL_COMMAND,
  DEVICE_ADMINISTRATION_BEGIN_REMOVAL_COMMAND,
  DEVICE_ADMINISTRATION_CANCEL_CURRENT_REMOVAL_COMMAND,
  DEVICE_ADMINISTRATION_CANCEL_DUTY_MIGRATION_COMMAND,
  DEVICE_ADMINISTRATION_COMMIT_DUTY_MIGRATION_COMMAND,
  DEVICE_ADMINISTRATION_CONTINUE_CURRENT_REMOVAL_COMMAND,
  DEVICE_ADMINISTRATION_CONTINUE_REMOVAL_COMMAND,
  DEVICE_ADMINISTRATION_CURRENT_REMOVAL_PREFLIGHT_QUERY,
  DEVICE_ADMINISTRATION_CURRENT_REMOVAL_STATUS_QUERY,
  DEVICE_ADMINISTRATION_DUTY_MIGRATION_TARGETS_QUERY,
  DEVICE_ADMINISTRATION_LIST_QUERY,
  DEVICE_ADMINISTRATION_PREPARE_DUTY_MIGRATION_COMMAND,
  DEVICE_ADMINISTRATION_STATUS_QUERY,
} from "@zhixing-ai/core/device-administration/application";
import { SCHEDULE_RUNTIME_STATUS_QUERY } from "@zhixing-ai/core/scheduler/application";
import { isProtocolIdentifier } from "@zhixing-ai/core/protocol";
import type { ExecutionStatusNotice } from "@zhixing-ai/core/contracts";
import { SESSION_NOTIFICATIONS } from "@zhixing-ai/rpc";
import { RpcAppError, RpcErrors, type MethodEntry } from "../handlers.js";
import {
  PROTOCOL_VERSION,
  RPC_ERROR_CODES,
  SUPPORTED_PROTOCOL_RANGE,
} from "../protocol.js";
import type { ServerShutdownStrategy } from "../../context.js";
import { requireRpcSurfacePrincipal } from "../surface-identity.js";

export interface ServerShutdownParams {
  requestId: string;
  reason?: string;
  timeoutMs?: number;
  strategy?: ServerShutdownStrategy;
}

export interface ServerShutdownResult {
  accepted: true;
  requestId: string;
  phase: "ready-to-stop";
  strategy: ServerShutdownStrategy;
  /** ISO timestamp；仅参考，实际完成时机取决于清理链 */
  estimatedCompleteAt: string;
}

interface ServerInfoWorkItem {
  id: string;
  kind: "conversation" | "scheduler" | "delivery" | "schedule";
  label: string;
  count: number;
}

interface ServerInfoWorkSnapshot {
  accessSurfaces: {
    rpcConnections: number;
    currentConnectionId?: number;
    otherRpcConnections: number;
    channels: unknown[];
    liveChannels: unknown[];
  };
  activeWork: {
    count: number;
    cancellableCount: number;
    drainOnlyCount: number;
    cancellableWork: ServerInfoWorkItem[];
    drainOnlyWork: ServerInfoWorkItem[];
  };
  deferredWork: ServerInfoWorkItem[];
  keepAliveWork: ServerInfoWorkItem[];
}

/**
 * server.shutdown — 请求优雅停机。
 *
 * 需要认证（防止无凭据 RPC 踢掉服务）。
 */
export function buildServerShutdownMethod(): MethodEntry {
  return {
    name: "server.shutdown",
    requiresAuth: true,
    async handler(params, ctx): Promise<ServerShutdownResult> {
      if (!ctx.connection.loopback) {
        throw RpcErrors.invalidParams("server.shutdown 只能在当前设备本机执行");
      }
      const p = asRecord(params, "server.shutdown");
      const hasReason = Object.prototype.hasOwnProperty.call(p, "reason");
      const hasStrategy = Object.prototype.hasOwnProperty.call(p, "strategy");
      const hasTimeout = Object.prototype.hasOwnProperty.call(p, "timeoutMs");
      assertExactRecord(
        p,
        [
          "requestId",
          ...(hasReason ? ["reason"] : []),
          ...(hasStrategy ? ["strategy"] : []),
          ...(hasTimeout ? ["timeoutMs"] : []),
        ],
        "server.shutdown",
      );
      if (!isProtocolIdentifier(p.requestId)) {
        throw RpcErrors.invalidParams("server.shutdown requires a stable requestId");
      }
      const requestId = p.requestId;
      const reason = hasReason ? stableText(p.reason, "server.shutdown reason") : "rpc.server.shutdown";
      const timeoutMs = hasTimeout ? shutdownTimeoutMs(p.timeoutMs) : 30_000;
      const strategy = normalizeShutdownStrategy(p.strategy);
      const estimatedCompleteAt = shutdownEstimatedCompleteAt(timeoutMs);

      const trigger = ctx.server.requestShutdown;
      const lifecycle = ctx.server.lifecycleShutdown;
      if (!trigger || !lifecycle) {
        // startServer 未正常 resolve 时才可能——等价于 server 没启动成功
        throw RpcErrors.internal("server shutdown not wired yet");
      }

      const prepared = await (async () => {
        try {
          return await lifecycle.prepare({
            requestId,
            reason,
            strategy,
            timeoutMs,
          });
        } catch (error) {
          if (error instanceof RpcAppError) throw error;
          throw new RpcAppError(
            RPC_ERROR_CODES.INTERNAL_ERROR,
            "安全停机未完成",
            { action: "retry-same-request" },
          );
        }
      })();
      queueMicrotask(() => trigger(`${reason}:${strategy}`));

      return {
        accepted: true,
        requestId: prepared.requestId,
        phase: prepared.phase,
        strategy,
        estimatedCompleteAt,
      };
    },
  };
}

/**
 * server.info — 宿主状态权威视图(/status 与版本握手的数据源)。
 *
 * 使用 ctx 内建数据（startedAt / listenAddr / version / 活跃会话 / 连接数 /
 * 内存基线 / 工作区 / 日志路径），不读文件—— vs serve status 读文件可能
 * stale。protocol 供接入面做协议兼容判定(与 auth 握手同源)。
 */
export function buildServerInfoMethod(): MethodEntry {
  const finalityByConnection = new Map<
    number,
    { readonly close: () => void; readonly removeCloseListener: () => void }
  >();
  return {
    name: "server.info",
    // 状态视图含 workspace 路径 / 会话规模等运维信息——要求认证;
    // 握手前的协议兼容判定由 auth 响应自带的 protocol / version 覆盖。
    requiresAuth: true,
    async handler(params, ctx) {
      if (params && typeof params === 'object' && 'projection' in params) {
        if (params.projection === 'scheduler-notices') {
          // 接入面按自己的游标补读定时通知：只读源端有界的一页，不读其他状态
          const keys = Object.keys(params);
          const { schedulerNoticeAfter: after, schedulerNoticeSkip: skip = 0, schedulerNoticeSource: cursorSource } =
            params as { schedulerNoticeAfter?: unknown; schedulerNoticeSkip?: unknown; schedulerNoticeSource?: unknown };
          if (!keys.includes('schedulerNoticeAfter') || keys.some(key => !['projection', 'schedulerNoticeAfter', 'schedulerNoticeSkip', 'schedulerNoticeSource'].includes(key)) ||
              !Number.isSafeInteger(after) || (after as number) < 0 || !Number.isSafeInteger(skip) || (skip as number) < 0 ||
              (cursorSource !== undefined && (typeof cursorSource !== 'string' || cursorSource.length === 0 || cursorSource.length > 256))) {
            throw RpcErrors.invalidParams('server.info scheduler-notices projection');
          }
          // 游标的代际与位置一起交给源端：先认代际，属于另一代时源端从这一代起点读并标明换代
          const page = await ctx.server.serverInfoRuntime?.schedulerNotices?.(after as number, skip as number, cursorSource as string | undefined);
          return {
            notices: page?.notices ?? [],
            next: page?.nextRevision ?? after,
            ...(page?.nextSkip ? { skip: page.nextSkip } : {}),
            more: page?.more === true,
            ...(page?.source ? { source: page.source } : {}),
            ...(page?.reset ? { reset: true } : {}),
          };
        }
        if (Object.keys(params).length !== 1 || params.projection !== 'description') throw RpcErrors.invalidParams('server.info projection');
        // Welcome/workspace consumers do not open finality streams or read work,
        // scheduler and backup projections. Full status retains its own contract.
        return { workspace: ctx.server.hostInfo?.workspace ?? null };
      }
      const conversations = ctx.server.conversation?.list() ?? [];
      const serverInfoWork = await buildServerInfoWorkSnapshot(ctx);
      const statusAfter = parseStatusAfter(params);
      let deliveryStatus: ExecutionStatusNotice[] = [];
      let conversationStatus: ExecutionStatusNotice[] = [];
      let jobStatus: ExecutionStatusNotice[] = [];
      let deliveryStatusNext = statusAfter.delivery;
      let conversationStatusNext = statusAfter.conversations;
      let jobStatusNext = statusAfter.jobs;
      const schedulerNoticePage =
        (await ctx.server.serverInfoRuntime?.schedulerNotices?.(
          statusAfter.scheduler,
        )) ??
        { notices: [], nextRevision: statusAfter.scheduler };
      // 全局发现只在调用方请求时读一页；当前 uncertain 是待处理事项，每次都给出（有上限的一页）
      const deliveryNoticePage = statusAfter.deliveryNotice === undefined
        ? undefined
        : await ctx.server.serverInfoRuntime?.deliveryNotices?.(statusAfter.deliveryNotice ?? undefined);
      const deliveryUncertainPage = await ctx.server.serverInfoRuntime?.deliveryUncertain?.(statusAfter.deliveryUncertain);
      const recoveryBackup = await ctx.server.recoveryBackupStatus?.();
      const openFinality = ctx.server.serverInfoRuntime?.openFirstPartyFinality;
      const hasStatusCursors =
        Object.keys(statusAfter.delivery).length > 0 ||
        statusAfter.conversations.length > 0 ||
        statusAfter.jobs.length > 0;
      if (openFinality && hasStatusCursors) {
        const current = finalityByConnection.get(ctx.connection.id);
        current?.removeCloseListener();
        current?.close();
        let live = false;
        const historical: ExecutionStatusNotice[] = [];
        const opened = await openFinality({
          lastSeen: [
            ...Object.entries(statusAfter.delivery).map(
              ([itemId, afterStatusRevision]) => ({
                subject: { execution: "delivery" as const, itemId },
                afterStatusRevision,
              }),
            ),
            ...statusAfter.conversations.map((cursor) => ({
              subject: {
                execution: "conversation" as const,
                conversationId: cursor.conversationId,
                runId: cursor.runId,
              },
              afterStatusRevision: cursor.afterStatusRevision,
            })),
            ...statusAfter.jobs.map((cursor) => ({
              subject: {
                execution: "job" as const,
                taskId: cursor.taskId,
                jobRunId: cursor.jobRunId,
              },
              afterStatusRevision: cursor.afterStatusRevision,
            })),
          ],
          onStatus: (notice) => {
            if (!live) {
              historical.push(notice);
              return;
            }
            const method = statusNotificationMethod(notice);
            if (ctx.connection.tryNotify) {
              if (!ctx.connection.tryNotify(method, notice)) {
                throw new Error(
                  "Authenticated finality connection cannot accept notifications",
                );
              }
              return;
            }
            if (ctx.connection.closed) {
              throw new Error(
                "Authenticated finality connection is already closed",
              );
            }
            ctx.connection.notify(method, notice);
          },
          onResyncRequired: () => {
            ctx.connection.close(1012, "finality-resync-required");
          },
        });
        live = true;
        const removeCloseListener = ctx.connection.onClose(() => {
          if (finalityByConnection.get(ctx.connection.id)?.close === opened.close) {
            finalityByConnection.delete(ctx.connection.id);
          }
          opened.close();
        });
        finalityByConnection.set(ctx.connection.id, {
          close: opened.close,
          removeCloseListener,
        });
        deliveryStatus = historical.filter(
          (notice) => notice.ref.execution === "delivery",
        );
        conversationStatus = historical.filter(
          (notice) => notice.ref.execution === "conversation",
        );
        jobStatus = historical.filter(
          (notice) => notice.ref.execution === "job",
        );
        deliveryStatusNext = Object.fromEntries(
          opened.next.flatMap((cursor) =>
            cursor.subject.execution === "delivery"
              ? [[cursor.subject.itemId, cursor.afterStatusRevision]]
              : [],
          ),
        );
        conversationStatusNext = opened.next.flatMap((cursor) =>
          cursor.subject.execution === "conversation"
            ? [{
                conversationId: cursor.subject.conversationId,
                runId: cursor.subject.runId,
                afterStatusRevision: cursor.afterStatusRevision,
              }]
            : [],
        );
        jobStatusNext = opened.next.flatMap((cursor) =>
          cursor.subject.execution === "job"
            ? [{
                taskId: cursor.subject.taskId,
                jobRunId: cursor.subject.jobRunId,
                afterStatusRevision: cursor.afterStatusRevision,
              }]
            : [],
        );
      } else {
        // 按主体精确补读：只读调用方列出的条目，不读未列出的条目
        const deliveryCursors = Object.entries(statusAfter.delivery).map(
          ([itemId, afterStatusRevision]) => ({ itemId, afterStatusRevision }),
        );
        if (deliveryCursors.length > 0) {
          const deliveryPage =
            (await ctx.server.serverInfoRuntime?.deliveryStatus?.(deliveryCursors)) ??
            { notices: [], next: deliveryCursors };
          deliveryStatus = [...deliveryPage.notices];
          deliveryStatusNext = Object.fromEntries(
            deliveryPage.next.map((cursor) => [cursor.itemId, cursor.afterStatusRevision]),
          );
        }
        const conversationPage =
          (await ctx.server.serverInfoRuntime?.conversationStatus?.(
            statusAfter.conversations,
          )) ?? { notices: [], next: [] };
        const jobPage =
          (await ctx.server.serverInfoRuntime?.jobStatus?.(
            statusAfter.jobs,
          )) ?? { notices: [], next: [] };
        conversationStatus = [...conversationPage.notices];
        conversationStatusNext = conversationPage.next;
        jobStatus = [...jobPage.notices];
        jobStatusNext = jobPage.next;
      }
      return {
        version: ctx.server.version,
        protocol: PROTOCOL_VERSION,
        protocolRange: SUPPORTED_PROTOCOL_RANGE,
        pid: process.pid,
        port: ctx.server.listenAddr?.port ?? ctx.server.config.port,
        host: ctx.server.listenAddr?.host ?? ctx.server.config.host,
        startedAt: new Date(ctx.server.startedAt).toISOString(),
        uptimeSec: Math.floor((Date.now() - ctx.server.startedAt) / 1000),
        shutdownAvailable: !!ctx.server.requestShutdown,
        // 运维观测——占用红线的可见面(活跃会话 / 接入面连接 / 内存基线)
        activeConversations: conversations.length,
        busyConversations: conversations.filter((c) => c.busy).length,
        connectionCount: ctx.server.connectionCount?.() ?? 0,
        memoryRssBytes: process.memoryUsage().rss,
        // 宿主单点解析的工作区——接入面的 @ 补全 root 与路径展示取此值
        workspace: ctx.server.hostInfo?.workspace,
        logPath: ctx.server.hostInfo?.logPath,
        ...(recoveryBackup ? { recoveryBackup } : {}),
        // MCP 连接状态快照——/mcp 管理器的状态显示数据面(未装配为空)
        mcpServers: ctx.server.mcpStatuses?.() ?? [],
        // 社交通道状态快照——核心 ready 与外部通道 ready 分离，接入面据此给出真实反馈。
        channels: ctx.server.channelStatuses?.() ?? [],
        accessSurfaces: serverInfoWork.accessSurfaces,
        activeWork: serverInfoWork.activeWork,
        deferredWork: serverInfoWork.deferredWork,
        keepAliveWork: serverInfoWork.keepAliveWork,
        deliveryStatus,
        deliveryStatusNext,
        ...(deliveryNoticePage
          ? {
              deliveryNotices: deliveryNoticePage.notices,
              deliveryNoticeNext: deliveryNoticePage.next,
              deliveryNoticeMore: deliveryNoticePage.more,
              deliveryNoticeReset: deliveryNoticePage.reset,
            }
          : {}),
        // 当前 uncertain 是待处理事项：每次都给出一页，带续读游标与是否还有下一页
        deliveryUncertain: deliveryUncertainPage?.notices ?? [],
        ...(deliveryUncertainPage
          ? {
              deliveryUncertainNext: deliveryUncertainPage.next,
              deliveryUncertainMore: deliveryUncertainPage.more,
              deliveryUncertainReset: deliveryUncertainPage.reset,
            }
          : {}),
        conversationStatus,
        conversationStatusNext,
        jobStatus,
        jobStatusNext,
        schedulerNotices: schedulerNoticePage.notices,
        schedulerNoticeNext: schedulerNoticePage.nextRevision,
      };
    },
  };
}

export function buildDeliveryResolveMethod(): MethodEntry {
  return {
    name: "delivery.resolve",
    requiresAuth: true,
    async handler(rawParams, ctx) {
      const params = parseDeliveryResolveParams(rawParams);
      const productApi = ctx.server.productApi;
      if (!productApi?.supports(DELIVERY_RESOLVE_UNCERTAIN_COMMAND)) {
        throw RpcErrors.internal("delivery resolution is not available");
      }
      const surfacePrincipal = requireRpcSurfacePrincipal(ctx.connection);
      const connectionId = String(ctx.connection.id);
      if (
        !isProtocolIdentifier(surfacePrincipal) ||
        !isProtocolIdentifier(connectionId)
      ) {
        throw RpcErrors.invalidParams("authenticated delivery identity is invalid");
      }
      const principal = ctx.server.conversation?.durablePrincipal({
        surfacePrincipal,
        connectionId,
      });
      if (!principal) {
        throw RpcErrors.internal("durable control identity is not available");
      }
      const dispatch = await productApi.command(DELIVERY_RESOLVE_UNCERTAIN_COMMAND, {
        requestId: params.requestId,
        itemId: params.itemId,
        attempt: params.attempt,
        resolutionFence: createDeliveryResolutionFence(params.anchorEpoch),
        openFactDigest: params.openFactDigest,
        decision: params.decision,
        principal,
      });
      return dispatch.result;
    },
  };
}

export function buildDutyMigrationTargetsMethod(): MethodEntry {
  return {
    name: "dutyMigration.targets",
    requiresAuth: true,
    async handler(params, ctx) {
      parseEmptyParams(params, "dutyMigration.targets");
      const productApi = ctx.server.productApi;
      if (!productApi?.supports(DEVICE_ADMINISTRATION_DUTY_MIGRATION_TARGETS_QUERY)) {
        throw RpcErrors.internal("值班设备迁移当前不可用");
      }
      return runDutyMigrationOperation("targets", () =>
        productApi.query(DEVICE_ADMINISTRATION_DUTY_MIGRATION_TARGETS_QUERY, {
          kind: "list-duty-migration-targets",
        }));
    },
  };
}

export function buildDutyMigrationPrepareMethod(): MethodEntry {
  return {
    name: "dutyMigration.prepare",
    requiresAuth: true,
    async handler(params, ctx) {
      const productApi = ctx.server.productApi;
      if (!productApi?.supports(DEVICE_ADMINISTRATION_PREPARE_DUTY_MIGRATION_COMMAND)) {
        throw RpcErrors.internal("值班设备迁移当前不可用");
      }
      const input = parseDutyMigrationParams(params, true);
      return runDutyMigrationOperation("prepare", async () =>
        (await productApi.command(DEVICE_ADMINISTRATION_PREPARE_DUTY_MIGRATION_COMMAND, {
          kind: "prepare-duty-migration",
          ...input,
        })).result);
    },
  };
}

export function buildDutyMigrationCommitMethod(): MethodEntry {
  return {
    name: "dutyMigration.commit",
    requiresAuth: true,
    async handler(params, ctx) {
      const productApi = ctx.server.productApi;
      if (!productApi?.supports(DEVICE_ADMINISTRATION_COMMIT_DUTY_MIGRATION_COMMAND)) {
        throw RpcErrors.internal("值班设备迁移当前不可用");
      }
      const input = parseDutyMigrationParams(params, false);
      return runDutyMigrationOperation("commit", async () =>
        (await productApi.command(DEVICE_ADMINISTRATION_COMMIT_DUTY_MIGRATION_COMMAND, {
          kind: "commit-duty-migration",
          ...input,
        })).result);
    },
  };
}

export function buildDutyMigrationCancelMethod(): MethodEntry {
  return {
    name: "dutyMigration.cancel",
    requiresAuth: true,
    async handler(params, ctx) {
      const productApi = ctx.server.productApi;
      if (!productApi?.supports(DEVICE_ADMINISTRATION_CANCEL_DUTY_MIGRATION_COMMAND)) {
        throw RpcErrors.internal("值班设备迁移当前不可用");
      }
      const input = parseDutyMigrationParams(params, false);
      return runDutyMigrationOperation("cancel", async () =>
        (await productApi.command(DEVICE_ADMINISTRATION_CANCEL_DUTY_MIGRATION_COMMAND, {
          kind: "cancel-duty-migration",
          ...input,
        })).result);
    },
  };
}

export function buildDeviceListMethod(): MethodEntry {
  return {
    name: "device.list",
    requiresAuth: true,
    async handler(params, ctx) {
      parseEmptyParams(params, "device.list");
      const productApi = ctx.server.productApi;
      if (!productApi?.supports(DEVICE_ADMINISTRATION_LIST_QUERY)) {
        throw RpcErrors.internal("设备管理当前不可用");
      }
      return productApi.query(DEVICE_ADMINISTRATION_LIST_QUERY, {
        kind: "list-device-relationships",
      });
    },
  };
}

export function buildDeviceRemoveMethod(): MethodEntry {
  return {
    name: "device.remove",
    requiresAuth: true,
    async handler(params, ctx) {
      const productApi = ctx.server.productApi;
      if (!productApi?.supports(DEVICE_ADMINISTRATION_BEGIN_REMOVAL_COMMAND)) {
        throw RpcErrors.internal("设备管理当前不可用");
      }
      const input = parseDeviceRemovalStart(params);
      return runDeviceLifecycleOperation(async () =>
        (await productApi.command(DEVICE_ADMINISTRATION_BEGIN_REMOVAL_COMMAND, {
          kind: "begin-device-removal",
          ...input,
        })).result);
    },
  };
}

export function buildDeviceContinueMethod(): MethodEntry {
  return {
    name: "device.continue",
    requiresAuth: true,
    async handler(params, ctx) {
      const productApi = ctx.server.productApi;
      if (!productApi?.supports(DEVICE_ADMINISTRATION_CONTINUE_REMOVAL_COMMAND)) {
        throw RpcErrors.internal("设备管理当前不可用");
      }
      const input = parseDeviceRemovalContinue(params);
      return runDeviceLifecycleOperation(async () =>
        (await productApi.command(DEVICE_ADMINISTRATION_CONTINUE_REMOVAL_COMMAND, {
          kind: "continue-device-removal",
          ...input,
        })).result);
    },
  };
}

export function buildDeviceStatusMethod(): MethodEntry {
  return {
    name: "device.status",
    requiresAuth: true,
    async handler(params, ctx) {
      const productApi = ctx.server.productApi;
      if (!productApi?.supports(DEVICE_ADMINISTRATION_STATUS_QUERY)) {
        throw RpcErrors.internal("设备管理当前不可用");
      }
      const input = parseDeviceRemovalIdentity(params);
      return productApi.query(DEVICE_ADMINISTRATION_STATUS_QUERY, {
        kind: "read-device-removal-state",
        targetName: input.targetName,
      });
    },
  };
}

export function buildAnchorUninstallPreflightMethod(): MethodEntry {
  return localAnchorUninstallMethod(
    "server.uninstall.preflight",
    DEVICE_ADMINISTRATION_CURRENT_REMOVAL_PREFLIGHT_QUERY,
    async (params, productApi) => {
      assertExactRecord(
        asRecord(params, "server.uninstall.preflight"),
        [],
        "server.uninstall.preflight",
      );
      return productApi.query(DEVICE_ADMINISTRATION_CURRENT_REMOVAL_PREFLIGHT_QUERY, {
        kind: "preflight-current-device-removal",
      });
    },
  );
}

export function buildAnchorUninstallBeginMethod(): MethodEntry {
  return localAnchorUninstallMethod(
    "server.uninstall.begin",
    DEVICE_ADMINISTRATION_BEGIN_CURRENT_REMOVAL_COMMAND,
    async (params, productApi) => {
      const value = asRecord(params, "server.uninstall.begin");
      const requestId = stableText(value.requestId, "uninstall requestId");
      const operationId = stableText(value.operationId, "uninstall operationId");
      if (value.path === "migration") {
        assertExactRecord(
          value,
          ["operationId", "path", "requestId", "targetName", "transferId"],
          "server.uninstall.begin migration",
        );
        return (await productApi.command(DEVICE_ADMINISTRATION_BEGIN_CURRENT_REMOVAL_COMMAND, {
          kind: "begin-current-device-removal",
          path: "migration",
          requestId,
          operationId,
          transferId: stableText(value.transferId, "uninstall transferId"),
          targetName: stableText(value.targetName, "duty device name"),
        })).result;
      }
      if (value.path === "recovery-backup") {
        assertExactRecord(
          value,
          ["operationId", "path", "recoveryPackage", "requestId"],
          "server.uninstall.begin recovery backup",
        );
        return (await productApi.command(DEVICE_ADMINISTRATION_BEGIN_CURRENT_REMOVAL_COMMAND, {
          kind: "begin-current-device-removal",
          path: "recovery-backup",
          requestId,
          operationId,
          recoveryPackage: recoveryPackageText(value.recoveryPackage),
        })).result;
      }
      throw RpcErrors.invalidParams("永久卸载路径必须是 migration 或 recovery-backup");
    },
  );
}

export function buildAnchorUninstallContinueMethod(): MethodEntry {
  return localAnchorUninstallMethod(
    "server.uninstall.continue",
    DEVICE_ADMINISTRATION_CONTINUE_CURRENT_REMOVAL_COMMAND,
    async (params, productApi) => {
      const value = asRecord(params, "server.uninstall.continue");
      assertExactRecord(
        value,
        ["confirmBackup", "operationId", "recoveryPackage"],
        "server.uninstall.continue",
      );
      if (value.confirmBackup !== true) {
        throw RpcErrors.invalidParams("恢复备份卸载需要显式确认");
      }
      return (await productApi.command(DEVICE_ADMINISTRATION_CONTINUE_CURRENT_REMOVAL_COMMAND, {
        kind: "continue-current-device-removal",
        operationId: stableText(value.operationId, "uninstall operationId"),
        confirmBackup: true,
        recoveryPackage: recoveryPackageText(value.recoveryPackage),
      })).result;
    },
  );
}

export function buildAnchorUninstallCancelMethod(): MethodEntry {
  return localAnchorUninstallMethod(
    "server.uninstall.cancel",
    DEVICE_ADMINISTRATION_CANCEL_CURRENT_REMOVAL_COMMAND,
    async (params, productApi) => {
      const value = asRecord(params, "server.uninstall.cancel");
      assertExactRecord(value, ["operationId"], "server.uninstall.cancel");
      return (await productApi.command(DEVICE_ADMINISTRATION_CANCEL_CURRENT_REMOVAL_COMMAND, {
        kind: "cancel-current-device-removal",
        operationId: stableText(value.operationId, "uninstall operationId"),
      })).result;
    },
  );
}

export function buildAnchorUninstallStatusMethod(): MethodEntry {
  return localAnchorUninstallMethod(
    "server.uninstall.status",
    DEVICE_ADMINISTRATION_CURRENT_REMOVAL_STATUS_QUERY,
    async (params, productApi) => {
      const value = asRecord(params, "server.uninstall.status");
      assertExactRecord(value, ["operationId"], "server.uninstall.status");
      return productApi.query(DEVICE_ADMINISTRATION_CURRENT_REMOVAL_STATUS_QUERY, {
        kind: "read-current-device-removal-status",
        operationId: stableText(value.operationId, "uninstall operationId"),
      });
    },
  );
}

function localAnchorUninstallMethod(
  name: string,
  descriptor: import("@zhixing-ai/core/product-api").ProductApiOperationDescriptor,
  operation: (
    params: unknown,
    productApi: NonNullable<import("../../context.js").ServerContext["productApi"]>,
  ) => Promise<unknown>,
): MethodEntry {
  return {
    name,
    requiresAuth: true,
    async handler(params, ctx) {
      if (!ctx.connection.loopback) {
        throw RpcErrors.invalidParams("永久卸载只能在当前设备本机执行");
      }
      const productApi = ctx.server.productApi;
      if (!productApi?.supports(descriptor)) {
        throw RpcErrors.internal("当前设备不支持永久卸载");
      }
      try {
        return await operation(params, productApi);
      } catch (error) {
        if (error instanceof RpcAppError) throw error;
        if (
          error instanceof DeviceAdministrationApplicationError &&
          error.kind === "current-device-removal-unavailable"
        ) {
          throw RpcErrors.internal("当前设备不支持永久卸载");
        }
        const detail = error instanceof Error ? error.message.toLowerCase() : "";
        if (/confirm|backup|target|ready/u.test(detail)) {
          throw RpcErrors.internal("请先选择可用的值班设备，或验证恢复备份后再继续");
        }
        if (/removal|busy|another/u.test(detail)) {
          throw RpcErrors.busy("请先完成正在进行的设备移除或卸载操作");
        }
        throw RpcErrors.internal("永久卸载尚未完成；安全进度已保留，请使用同一操作继续");
      }
    },
  };
}

function parseDeviceRemovalStart(params: unknown): {
  readonly requestId: string;
  readonly operationId: string;
  readonly targetName: string;
} {
  const value = asRecord(params, "device.remove");
  assertExactRecord(value, ["operationId", "requestId", "targetName"], "device.remove");
  return {
    targetName: stableText(value.targetName, "device name"),
    operationId: stableText(value.operationId, "device removal operationId"),
    requestId: stableText(value.requestId, "device removal requestId"),
  };
}

function parseDeviceRemovalIdentity(params: unknown): {
  readonly targetName: string;
} {
  const value = asRecord(params, "device lifecycle");
  assertExactRecord(value, ["targetName"], "device.status");
  return {
    targetName: stableText(value.targetName, "device name"),
  };
}

function parseDeviceRemovalContinue(params: unknown): {
  readonly targetName: string;
  readonly mode: "transfer" | "destroy" | "lost" | "cancel";
  readonly operationId?: string;
} {
  const value = asRecord(params, "device.continue");
  const identity = { targetName: stableText(value.targetName, "device name") };
  if (
    value.mode !== "transfer" && value.mode !== "destroy" &&
    value.mode !== "lost" && value.mode !== "cancel"
  ) {
    throw RpcErrors.invalidParams("设备移除方式必须是 transfer、destroy、lost 或 cancel");
  }
  if (value.mode === "cancel" && value.operationId !== undefined) {
    assertExactRecord(value, ["mode", "operationId", "targetName"], "device.continue exact cancel");
    return {
      ...identity,
      mode: "cancel",
      operationId: stableText(value.operationId, "device removal operationId"),
    };
  }
  assertExactRecord(value, ["mode", "targetName"], "device.continue");
  return { ...identity, mode: value.mode };
}

async function runDeviceLifecycleOperation<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof RpcAppError) throw error;
    const detail = error instanceof Error ? error.message.toLowerCase() : "";
    if (/another|already|busy|owns/u.test(detail)) {
      throw RpcErrors.busy("已有设备移除正在进行，请继续或查询原操作");
    }
    if (/offline|unavailable|reconnect/u.test(detail)) {
      throw RpcErrors.internal("目标设备当前离线：可以等待它重新上线，或明确按失控设备撤销");
    }
    if (/conversation|authority/u.test(detail)) {
      throw RpcErrors.internal("目标设备仍有本地对话，需要先选择收编到值班设备或永久删除");
    }
    throw RpcErrors.internal("设备移除尚未完成；系统已保留安全进度，请使用同一操作继续");
  }
}

function asRecord(input: unknown, label: string): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw RpcErrors.invalidParams(`${label} 参数必须是对象`);
  }
  return input as Record<string, unknown>;
}

function assertExactRecord(
  input: Record<string, unknown>,
  expected: readonly string[],
  label: string,
): void {
  const actual = Object.keys(input).sort();
  const required = [...expected].sort();
  if (
    actual.length !== required.length ||
    actual.some((key, index) => key !== required[index])
  ) {
    throw RpcErrors.invalidParams(`${label} 参数包含缺失或未知字段`);
  }
}

function stableText(input: unknown, label: string): string {
  if (typeof input !== "string" || input.trim().length === 0 || input.length > 480) {
    throw RpcErrors.invalidParams(`${label} 无效`);
  }
  return input.trim();
}

function recoveryPackageText(input: unknown): string {
  if (typeof input !== "string" || input.length === 0 || input.length > 16 * 1024 * 1024) {
    throw RpcErrors.invalidParams("恢复包无效");
  }
  return input;
}

type DutyMigrationOperation = "targets" | "prepare" | "commit" | "cancel";

async function runDutyMigrationOperation<T>(
  operation: DutyMigrationOperation,
  action: () => Promise<T>,
): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof RpcAppError) throw error;
    const detail = error instanceof Error ? error.message.toLowerCase() : "";
    if (/another|already.*progress|busy/u.test(detail)) {
      throw RpcErrors.busy("已有一项值班设备迁移正在进行，请先继续或取消现有迁移");
    }
    if (operation === "prepare") {
      if (/credential|secret|unlock/u.test(detail)) {
        throw RpcErrors.internal(
          "目标设备的本地配置尚未解锁，请先在目标设备启动知行并完成配置",
        );
      }
      if (/connect|offline|unavailable|timeout/u.test(detail)) {
        throw RpcErrors.internal(
          "暂时联系不上目标设备，请确认它在线且已与当前设备配对后重试",
        );
      }
      throw RpcErrors.internal(
        "目标设备尚未准备好，请确认它在线、已配对并完成值班配置后重试",
      );
    }
    if (operation === "commit") {
      throw RpcErrors.internal(
        "迁移暂时未完成。系统会保持安全状态，请确认两台设备在线后使用同一迁移编号继续",
      );
    }
    if (operation === "cancel") {
      if (/commit|install|tombstone|abort.*reject/u.test(detail)) {
        throw RpcErrors.invalidParams(
          "设备接管已经开始，不能取消；请继续完成本次迁移，之后可再次迁移",
        );
      }
      throw RpcErrors.internal(
        "取消结果暂时无法确认，请使用同一迁移编号重试；确认取消前不要重新发起迁移",
      );
    }
    throw RpcErrors.internal(
      "暂时无法读取可迁移设备，请确认当前值班设备运行正常后重试",
    );
  }
}

function parseDutyMigrationParams(
  raw: unknown,
  withTarget: true,
): { requestId: string; transferId: string; targetDeviceId: string };
function parseDutyMigrationParams(
  raw: unknown,
  withTarget: false,
): { requestId: string; transferId: string };
function parseDutyMigrationParams(raw: unknown, withTarget: boolean) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw RpcErrors.invalidParams("值班设备迁移参数必须是对象");
  }
  const value = raw as Record<string, unknown>;
  const fields = withTarget
    ? ["requestId", "transferId", "targetDeviceId"]
    : ["requestId", "transferId"];
  if (
    Object.keys(value).length !== fields.length ||
    fields.some((field) => !isProtocolIdentifier(value[field]))
  ) {
    throw RpcErrors.invalidParams("值班设备迁移参数无效");
  }
  return withTarget
    ? {
        requestId: value.requestId as string,
        transferId: value.transferId as string,
        targetDeviceId: value.targetDeviceId as string,
      }
    : { requestId: value.requestId as string, transferId: value.transferId as string };
}

function parseEmptyParams(raw: unknown, method: string): void {
  if (raw === undefined || raw === null) return;
  if (typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).length > 0) {
    throw RpcErrors.invalidParams(`${method} params must be empty`);
  }
}

function parseDeliveryResolveParams(raw: unknown): {
  requestId: string;
  itemId: string;
  attempt: number;
  anchorEpoch: number;
  openFactDigest: string;
  decision: "user-verified-sent" | "abandon" | "retry-risk-ack";
} {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw RpcErrors.invalidParams("delivery.resolve params must be an object");
  }
  const value = raw as Record<string, unknown>;
  const fields = [
    "requestId",
    "itemId",
    "attempt",
    "anchorEpoch",
    "openFactDigest",
    "decision",
  ];
  if (
    Object.keys(value).some((key) => !fields.includes(key)) ||
    fields.some((key) => !(key in value)) ||
    !isProtocolIdentifier(value.requestId) ||
    !isDeliveryItemId(value.itemId) ||
    !Number.isSafeInteger(value.attempt) ||
    (value.attempt as number) <= 0 ||
    !Number.isSafeInteger(value.anchorEpoch) ||
    (value.anchorEpoch as number) <= 0 ||
    typeof value.openFactDigest !== "string" ||
    !/^sha256:[a-f0-9]{64}$/u.test(value.openFactDigest) ||
    !new Set(["user-verified-sent", "abandon", "retry-risk-ack"]).has(
      String(value.decision),
    )
  ) {
    throw RpcErrors.invalidParams("delivery.resolve params are invalid");
  }
  return value as ReturnType<typeof parseDeliveryResolveParams>;
}

function parseStatusAfter(
  params: unknown,
): {
  readonly delivery: Readonly<Record<string, number>>;
  /** 全局发现：undefined 表示本次不读，null 表示从头读，字符串是不透明游标。 */
  readonly deliveryNotice: string | null | undefined;
  /** 当前 uncertain 续读：省略或 null 从头读，字符串是不透明游标。 */
  readonly deliveryUncertain: string | undefined;
  readonly conversations: readonly {
    readonly conversationId: string;
    readonly runId: string;
    readonly afterStatusRevision: number;
  }[];
  readonly jobs: readonly {
    readonly taskId: string;
    readonly jobRunId: string;
    readonly afterStatusRevision: number;
  }[];
  readonly scheduler: number;
} {
  if (params === undefined || params === null) {
    return { delivery: {}, deliveryNotice: undefined, deliveryUncertain: undefined, conversations: [], jobs: [], scheduler: 0 };
  }
  if (typeof params !== "object" || Array.isArray(params)) {
    throw RpcErrors.invalidParams("server.info params must be an object");
  }
  const value = params as Record<string, unknown>;
  if (
    Object.keys(value).some(
      (key) =>
        key !== "deliveryStatusAfter" &&
        key !== "deliveryNoticeAfter" &&
        key !== "deliveryUncertainAfter" &&
        key !== "conversationStatusAfter" &&
        key !== "jobStatusAfter" &&
        key !== "schedulerNoticeAfter",
    )
  ) {
    throw RpcErrors.invalidParams("server.info params contain unknown fields");
  }
  const delivery: Record<string, number> = {};
  const scheduler = value.schedulerNoticeAfter === undefined
    ? 0
    : value.schedulerNoticeAfter;
  if (!Number.isSafeInteger(scheduler) || (scheduler as number) < 0) {
    throw RpcErrors.invalidParams("schedulerNoticeAfter is invalid");
  }
  if (value.deliveryStatusAfter !== undefined) {
    if (
      value.deliveryStatusAfter === null ||
      typeof value.deliveryStatusAfter !== "object" ||
      Array.isArray(value.deliveryStatusAfter)
    ) {
      throw RpcErrors.invalidParams("deliveryStatusAfter must be an object");
    }
    // 只携带调用方显式跟踪的主体；全局发现走 deliveryNoticeAfter，不再用全部条目的游标表
    if (Object.keys(value.deliveryStatusAfter).length > 64) {
      throw RpcErrors.invalidParams("deliveryStatusAfter exceeds 64 cursors");
    }
    for (const [itemId, revision] of Object.entries(
      value.deliveryStatusAfter as Record<string, unknown>,
    )) {
      if (
        !isDeliveryItemId(itemId) ||
        !Number.isSafeInteger(revision) ||
        (revision as number) < 0
      ) {
        throw RpcErrors.invalidParams("deliveryStatusAfter is invalid");
      }
      delivery[itemId] = revision as number;
    }
  }
  const deliveryNotice = value.deliveryNoticeAfter;
  if (
    deliveryNotice !== undefined && deliveryNotice !== null &&
    (typeof deliveryNotice !== "string" || deliveryNotice.length === 0 || deliveryNotice.length > 512)
  ) {
    throw RpcErrors.invalidParams("deliveryNoticeAfter is invalid");
  }
  const deliveryUncertain = value.deliveryUncertainAfter;
  if (
    deliveryUncertain !== undefined && deliveryUncertain !== null &&
    (typeof deliveryUncertain !== "string" || deliveryUncertain.length === 0 || deliveryUncertain.length > 512)
  ) {
    throw RpcErrors.invalidParams("deliveryUncertainAfter is invalid");
  }
  const conversations: Array<{
    conversationId: string;
    runId: string;
    afterStatusRevision: number;
  }> = [];
  if (value.conversationStatusAfter !== undefined) {
    if (!Array.isArray(value.conversationStatusAfter)) {
      throw RpcErrors.invalidParams("conversationStatusAfter must be an array");
    }
    if (value.conversationStatusAfter.length > 64) {
      throw RpcErrors.invalidParams("conversationStatusAfter exceeds 64 cursors");
    }
    const seen = new Set<string>();
    for (const entry of value.conversationStatusAfter) {
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
        throw RpcErrors.invalidParams("conversationStatusAfter is invalid");
      }
      const cursor = entry as Record<string, unknown>;
      if (
        Object.keys(cursor).length !== 3 ||
        !isProtocolIdentifier(cursor.conversationId) ||
        !isProtocolIdentifier(cursor.runId) ||
        !Number.isSafeInteger(cursor.afterStatusRevision) ||
        (cursor.afterStatusRevision as number) < 0
      ) {
        throw RpcErrors.invalidParams("conversationStatusAfter is invalid");
      }
      const key = JSON.stringify([cursor.conversationId, cursor.runId]);
      if (seen.has(key)) {
        throw RpcErrors.invalidParams("conversationStatusAfter contains duplicate cursors");
      }
      seen.add(key);
      conversations.push({
        conversationId: cursor.conversationId as string,
        runId: cursor.runId as string,
        afterStatusRevision: cursor.afterStatusRevision as number,
      });
    }
  }
  const jobs: Array<{
    taskId: string;
    jobRunId: string;
    afterStatusRevision: number;
  }> = [];
  if (value.jobStatusAfter !== undefined) {
    if (!Array.isArray(value.jobStatusAfter)) {
      throw RpcErrors.invalidParams("jobStatusAfter must be an array");
    }
    if (value.jobStatusAfter.length > 64) {
      throw RpcErrors.invalidParams("jobStatusAfter exceeds 64 cursors");
    }
    const seen = new Set<string>();
    for (const entry of value.jobStatusAfter) {
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
        throw RpcErrors.invalidParams("jobStatusAfter is invalid");
      }
      const cursor = entry as Record<string, unknown>;
      if (
        Object.keys(cursor).length !== 3 ||
        !isProtocolIdentifier(cursor.taskId) ||
        !isProtocolIdentifier(cursor.jobRunId) ||
        !Number.isSafeInteger(cursor.afterStatusRevision) ||
        (cursor.afterStatusRevision as number) < 0
      ) {
        throw RpcErrors.invalidParams("jobStatusAfter is invalid");
      }
      const key = JSON.stringify([cursor.taskId, cursor.jobRunId]);
      if (seen.has(key)) {
        throw RpcErrors.invalidParams("jobStatusAfter contains duplicate cursors");
      }
      seen.add(key);
      jobs.push({
        taskId: cursor.taskId as string,
        jobRunId: cursor.jobRunId as string,
        afterStatusRevision: cursor.afterStatusRevision as number,
      });
    }
  }
  return {
    delivery,
    deliveryNotice: deliveryNotice as string | null | undefined,
    deliveryUncertain: (deliveryUncertain as string | null | undefined) ?? undefined,
    conversations,
    jobs,
    scheduler: scheduler as number,
  };
}

function statusNotificationMethod(notice: ExecutionStatusNotice): string {
  switch (notice.ref.execution) {
    case "conversation":
      return SESSION_NOTIFICATIONS.status;
    case "job":
      return "job.status";
    case "delivery":
      return "delivery.status";
  }
}

function normalizeShutdownStrategy(value: unknown): ServerShutdownStrategy {
  if (value === undefined) return "immediate";
  if (value === "immediate" || value === "drain" || value === "cancel") return value;
  throw RpcErrors.invalidParams(
    'server.shutdown strategy must be "immediate", "drain", or "cancel"',
  );
}

function shutdownTimeoutMs(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw RpcErrors.invalidParams("server.shutdown timeoutMs must be a finite positive number");
  }
  return value;
}

function shutdownEstimatedCompleteAt(timeoutMs: number): string {
  const estimated = new Date(Date.now() + timeoutMs);
  if (!Number.isFinite(estimated.getTime())) {
    throw RpcErrors.invalidParams("server.shutdown timeoutMs cannot be represented as an ETA");
  }
  return estimated.toISOString();
}

async function buildServerInfoWorkSnapshot(
  ctx: Parameters<NonNullable<MethodEntry["handler"]>>[1],
): Promise<ServerInfoWorkSnapshot> {
  const channels = [...(ctx.server.channelStatuses?.() ?? [])];
  const liveChannels = channels.filter(
    (s) => s.state === "connected" || s.state === "connecting",
  );
  const rpcConnections = ctx.server.connectionCount?.() ?? 0;
  const currentConnectionId =
    typeof ctx.connection.id === "number" ? ctx.connection.id : undefined;
  const otherRpcConnections =
    currentConnectionId === undefined ? rpcConnections : Math.max(0, rpcConnections - 1);

  const cancellableWork: ServerInfoWorkItem[] = [];
  for (const conversation of ctx.server.conversation?.list() ?? []) {
    const pendingCount = Number(conversation.pendingCount ?? 0);
    const count = (conversation.busy ? 1 : 0) + pendingCount;
    if (count <= 0) continue;
    cancellableWork.push({
      id: `conversation:${conversation.conversationId}`,
      kind: "conversation",
      label: conversation.conversationId,
      count,
    });
  }

  const scheduleStatus = ctx.server.productApi?.supports(SCHEDULE_RUNTIME_STATUS_QUERY)
    ? await ctx.server.productApi.query(SCHEDULE_RUNTIME_STATUS_QUERY, {
        kind: "runtime-status",
      })
    : { activeRunCount: 0, enabledUserTaskCount: 0 };
  const runCount = scheduleStatus.activeRunCount;
  if (runCount > 0) {
    cancellableWork.push({
      id: "scheduler:runs",
      kind: "scheduler",
      label: "正在执行的定时任务",
      count: runCount,
    });
  }

  const deferredWork: ServerInfoWorkItem[] = [];
  const deliveryStats = await ctx.server.serverInfoRuntime?.deliveryStats?.();
  const deferredCount = deliveryStats === undefined ? 0 : Math.max(0, deliveryStats.pending);
  if (deferredCount > 0) {
    deferredWork.push({
      id: "delivery:queue",
      kind: "delivery",
      label: "待投递消息",
      count: deferredCount,
    });
  }

  const keepAliveTaskCount = scheduleStatus.enabledUserTaskCount;
  const keepAliveWork =
    keepAliveTaskCount > 0
      ? [
          {
            id: "scheduler:enabled",
            kind: "schedule" as const,
            label: "已启用定时任务",
            count: keepAliveTaskCount,
          },
        ]
      : [];

  const cancellableCount = sumCounts(cancellableWork);
  const drainOnlyWork: ServerInfoWorkItem[] = [];
  const drainOnlyCount = sumCounts(drainOnlyWork);

  return {
    accessSurfaces: {
      rpcConnections,
      currentConnectionId,
      otherRpcConnections,
      channels,
      liveChannels,
    },
    activeWork: {
      count: cancellableCount + drainOnlyCount,
      cancellableCount,
      drainOnlyCount,
      cancellableWork,
      drainOnlyWork,
    },
    deferredWork,
    keepAliveWork,
  };
}

function sumCounts(items: readonly ServerInfoWorkItem[]): number {
  return items.reduce((sum, item) => sum + item.count, 0);
}

// ─── llm.complete ───

const completions = new WeakMap<object, Map<string, AbortController>>();

export function buildLlmCancelMethod(): MethodEntry {
  return {
    name: "llm.cancel", requiresAuth: true,
    handler(raw, { connection }) {
      const id = (raw as { callId?: unknown } | null)?.callId;
      if (!connection.authenticated || !connection.loopback || typeof id !== "string")
        throw RpcErrors.invalidParams("需要同一受信连接上的调用标识");
      const pending = completions.get(connection)?.get(id);
      pending?.abort();
      return { cancelled: !!pending };
    },
  };
}

interface LlmCompleteParams {
  callId?: string;
  prompt?: string;
  role?: unknown;
}

/**
 * llm.complete — 接入面的轻推理通道(单发文本,无对话历史)。
 *
 * 服务管理流程的小段推理(/mcp 接入向导的源解析 / 提取等),不是对话面——
 * 对话经 session.send。仅可信面(authenticated + loopback)可用:LLM 调用
 * 消耗用户配额,与 confirmation 持久授权同一信任判据。
 */
export function buildLlmCompleteMethod(): MethodEntry {
  return {
    name: "llm.complete",
    requiresAuth: true,
    async handler(rawParams, ctx): Promise<{ text: string }> {
      if (!(ctx.connection.authenticated && ctx.connection.loopback)) {
        throw RpcErrors.invalidParams(
          "llm.complete is only available to trusted (loopback) surfaces",
        );
      }
      const params = (rawParams ?? {}) as LlmCompleteParams;
      if (typeof params.prompt !== "string" || params.prompt.length === 0) {
        throw RpcErrors.invalidParams("llm.complete requires non-empty 'prompt'");
      }
      if (
        params.role !== undefined &&
        params.role !== "main" &&
        params.role !== "light"
      ) {
        throw RpcErrors.invalidParams(
          "llm.complete 'role' must be \"main\" or \"light\"",
        );
      }
      const complete = ctx.server.llmComplete;
      if (!complete) {
        throw new RpcAppError(
          RPC_ERROR_CODES.INTERNAL_ERROR,
          "LLM completion channel not configured on server",
        );
      }
      const { callId } = params;
      const calls = completions.get(ctx.connection) ?? new Map<string, AbortController>();
      if (callId !== undefined && (typeof callId !== "string" || !callId || callId.length > 128 || calls.has(callId)))
        throw RpcErrors.invalidParams("无效或重复的调用标识");
      const controller = new AbortController();
      const remove = ctx.connection.onClose(() => controller.abort());
      if (callId) calls.set(callId, controller);
      completions.set(ctx.connection, calls);
      try {
        const text = await complete(params.prompt, params.role, { abortSignal: controller.signal });
        controller.signal.throwIfAborted();
        return { text };
      } finally {
        if (callId) calls.delete(callId);
        remove();
      }
    },
  };
}

/**
 * server.apply-model-configuration — 仅本机可信回环触发的模型域窄生效入口。
 *
 * 参数只传递非秘密操作标识与显式撤权/中止目标；宿主自行从本地权威配置与 SecretStore
 * 重读并原子换代 ModelRuntimePort，绝不通过 RPC 传输明文凭据。
 */
export function buildServerApplyModelConfigurationMethod(): MethodEntry {
  return {
    name: "server.apply-model-configuration",
    requiresAuth: true,
    async handler(rawParams, ctx) {
      if (!(ctx.connection.authenticated && ctx.connection.loopback)) {
        throw RpcErrors.invalidParams(
          "server.apply-model-configuration 只能在当前设备本机执行",
        );
      }
      const p = rawParams === undefined ? {} : asRecord(rawParams, "server.apply-model-configuration");
      const allowedKeys = Object.keys(p).filter(
        (key) =>
          key === "operationId" ||
          key === "revokedSecretRefs" ||
          key === "abortConnectionIds" ||
          key === "revokeOnly",
      );
      if (allowedKeys.length !== Object.keys(p).length) {
        throw RpcErrors.invalidParams(
          "server.apply-model-configuration contains unsupported fields",
        );
      }
      let operationId: string | undefined;
      if (p.operationId !== undefined) {
        if (typeof p.operationId !== "string" || p.operationId.trim().length === 0) {
          throw RpcErrors.invalidParams(
            "server.apply-model-configuration 'operationId' must be non-empty text",
          );
        }
        operationId = p.operationId;
      }
      let revokeOnly: boolean | undefined;
      if (p.revokeOnly !== undefined) {
        if (typeof p.revokeOnly !== "boolean") {
          throw RpcErrors.invalidParams(
            "server.apply-model-configuration 'revokeOnly' must be a boolean",
          );
        }
        revokeOnly = p.revokeOnly;
      }
      const parseStringArray = (value: unknown, field: string): readonly string[] | undefined => {
        if (value === undefined) return undefined;
        if (
          !Array.isArray(value) ||
          value.some((item) => typeof item !== "string" || item.trim().length === 0)
        ) {
          throw RpcErrors.invalidParams(
            `server.apply-model-configuration '${field}' must be an array of non-empty strings`,
          );
        }
        return value as string[];
      };
      const revokedSecretRefs = parseStringArray(p.revokedSecretRefs, "revokedSecretRefs");
      const abortConnectionIds = parseStringArray(p.abortConnectionIds, "abortConnectionIds");
      const apply = ctx.server.applyModelConfiguration;
      if (!apply) {
        throw new RpcAppError(
          RPC_ERROR_CODES.INTERNAL_ERROR,
          "Model configuration narrow activation is not configured on server",
        );
      }
      return await apply({
        ...(operationId ? { operationId } : {}),
        ...(revokedSecretRefs ? { revokedSecretRefs } : {}),
        ...(abortConnectionIds ? { abortConnectionIds } : {}),
        ...(revokeOnly !== undefined ? { revokeOnly } : {}),
      });
    },
  };
}

/**
 * server.model-catalog — 本机宿主单写模型目录管理入口（状态查询 / 手动或按需刷新 / 自动检查开关）。
 *
 * 关闭前端页面不会中断宿主已接纳的刷新操作；刷新完成自动推进 ModelRuntimePort 修订并退役空闲实例。
 */
export function buildServerModelCatalogMethod(): MethodEntry {
  return {
    name: "server.model-catalog",
    requiresAuth: true,
    async handler(rawParams, ctx) {
      if (!(ctx.connection.authenticated && ctx.connection.loopback)) {
        throw RpcErrors.invalidParams("server.model-catalog 只能在当前设备本机执行");
      }
      const p = rawParams === undefined ? { action: "status" } : asRecord(rawParams, "server.model-catalog");
      const allowedKeys = Object.keys(p).filter(
        (key) => key === "action" || key === "force" || key === "autoCheckEnabled",
      );
      if (allowedKeys.length !== Object.keys(p).length) {
        throw RpcErrors.invalidParams("server.model-catalog contains unsupported fields");
      }
      const action = p.action ?? "status";
      if (action !== "status" && action !== "refresh" && action !== "set-auto-check") {
        throw RpcErrors.invalidParams(
          'server.model-catalog \'action\' must be "status" | "refresh" | "set-auto-check"',
        );
      }
      let force: boolean | undefined;
      if (p.force !== undefined) {
        if (typeof p.force !== "boolean") {
          throw RpcErrors.invalidParams("server.model-catalog 'force' must be a boolean");
        }
        force = p.force;
      }
      let autoCheckEnabled: boolean | undefined;
      if (p.autoCheckEnabled !== undefined) {
        if (typeof p.autoCheckEnabled !== "boolean") {
          throw RpcErrors.invalidParams("server.model-catalog 'autoCheckEnabled' must be a boolean");
        }
        autoCheckEnabled = p.autoCheckEnabled;
      }
      if (action === "set-auto-check" && autoCheckEnabled === undefined) {
        throw RpcErrors.invalidParams(
          "server.model-catalog action 'set-auto-check' requires boolean 'autoCheckEnabled'",
        );
      }
      const handler = ctx.server.modelCatalog;
      if (!handler) {
        throw new RpcAppError(
          RPC_ERROR_CODES.INTERNAL_ERROR,
          "Model catalog coordinator is not configured on server",
        );
      }
      return await handler({
        action,
        ...(force !== undefined ? { force } : {}),
        ...(autoCheckEnabled !== undefined ? { autoCheckEnabled } : {}),
      });
    },
  };
}
