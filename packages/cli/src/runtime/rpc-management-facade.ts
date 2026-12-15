import { randomUUID } from "node:crypto";
/**
 * RpcManagementFacade —— cli 管理面命令(/trust /host)
 * 的 RPC 方法收口。
 *
 * 与会话 / 调度 facade 同纪律:方法域封装、不持连接;方法名字符串只在此一处,
 * 命令 handler 变薄后不散落 RPC 细节。各域返回形状以宿主方法实现为源,
 * 此处按消费面做最小结构声明。
 */

import type { ChannelStatus } from "@zhixing-ai/core/channels";
import type { BackupRecoveryPublicStatus } from "@zhixing-ai/core/backup-recovery/application";
import type {
  TrustAdministrationRule,
  TrustAdministrationRuleView,
  TrustAdministrationScopeGroup,
} from "@zhixing-ai/core/trust-administration";
import {
  RPC_ERROR_CODES,
  RpcClientError,
  type ServerShutdownParams,
} from "@zhixing-ai/server/client";
import type { SessionSecurityResult } from "@zhixing-ai/rpc";
import type { CoreHostRpcLink } from "./core-host-connection.js";
import { boundedControlProjection } from './control-projection.js';
import { LogRpcClient } from "@zhixing-ai/rpc/log-client";
import { serverShutdownRequest } from "./server-shutdown-request.js";

export type { ServerShutdownStrategy } from "@zhixing-ai/server";

export interface RuntimeControlWorkItem {
  id: string;
  kind: "conversation" | "scheduler" | "delivery" | "schedule";
  label: string;
  count: number;
}

export interface ServerAccessSurfaces {
  rpcConnections: number;
  currentConnectionId?: number;
  otherRpcConnections: number;
  channels: ChannelStatus[];
  liveChannels: ChannelStatus[];
}

export interface ServerActiveWork {
  count: number;
  cancellableCount: number;
  drainOnlyCount: number;
  cancellableWork: RuntimeControlWorkItem[];
  drainOnlyWork: RuntimeControlWorkItem[];
}

export interface ServerInfoResult {
  version: string;
  protocol: number;
  pid: number;
  port?: number;
  host?: string;
  startedAt: string;
  uptimeSec: number;
  activeConversations: number;
  busyConversations: number;
  connectionCount: number;
  memoryRssBytes: number;
  workspace?: string | null;
  logPath?: string;
  recoveryBackup?: BackupRecoveryPublicStatus;
  channels?: ChannelStatus[];
  accessSurfaces?: ServerAccessSurfaces;
  activeWork?: ServerActiveWork;
  deferredWork?: RuntimeControlWorkItem[];
  keepAliveWork?: RuntimeControlWorkItem[];
  /** MCP management adapter owns strict decoding of this server.info projection. */
  mcpServers?: unknown;
  [key: string]: unknown;
}

export interface ServerDescriptionResult { readonly workspace?: string | null }

export type ServerShutdownRequest = Omit<ServerShutdownParams, "requestId">;

export interface DutyMigrationTarget {
  deviceId: string;
  displayName: string;
  ready: boolean;
  code?: "unavailable";
}

export interface DeviceRemovalCandidate {
  displayName: string;
  reachable: boolean;
}

/** 不在可移除候选里的只读成员状态：待重新配对，或旧分支撤销/降权已在这里生效为限制。 */
export interface DeviceMemberStatus {
  displayName: string;
  status: "pending-reenroll" | "revoked-on-old-branch" | "demoted-on-old-branch";
}

export interface DeviceRemovalState {
  phase:
    | "waiting-for-device"
    | "needs-conversation-decision"
    | "moving-conversations"
    | "revoking-access"
    | "cleaning-device"
    | "removed"
    | "superseded"
    | "cancelled";
  conversations: string[];
  localData: "known" | "removed" | "unknown";
  credentialActions: string[];
}

export interface AnchorUninstallPreflight {
  currentDeviceName: string;
  migrationTargets: Array<{ displayName: string; ready: boolean }>;
  recoveryBackupReady: boolean;
}

export interface AnchorUninstallState {
  phase:
    | "choose-safe-path"
    | "moving-duty-device"
    | "backup-verified"
    | "retiring-device"
    | "ready-to-uninstall"
    | "uninstalled"
    | "cancelled";
  nextAction?: "choose-device" | "confirm-backup" | "continue";
}

export class RpcManagementFacade {
  constructor(private readonly link: CoreHostRpcLink) {}

  // ─── trust ───

  async trustList(conversationId?: string): Promise<TrustAdministrationRule[]> {
    const client = await this.link.getClient();
    const result = await client.request<{ rules: TrustAdministrationRule[] }>(
      "trust.list",
      { conversationId },
    );
    return result.rules;
  }

  /** 当前范围以外的其他范围（分页）；游标取自上一页结果。 */
  async trustOtherScopes(
    conversationId?: string,
    after?: string,
  ): Promise<NonNullable<TrustAdministrationRuleView["otherScopes"]>> {
    const client = await this.link.getClient();
    const result = await client.request<TrustAdministrationRuleView>("trust.list", {
      conversationId,
      otherScopes: after ? { after } : {},
    });
    return result.otherScopes ?? { groups: [] };
  }

  async trustRevoke(
    ruleId: string,
    conversationId?: string,
    context?: TrustAdministrationScopeGroup["context"],
  ): Promise<boolean> {
    const client = await this.link.getClient();
    try {
      const result = await client.request<{ revoked: boolean }>("trust.revoke", {
        ruleId,
        conversationId,
        ...(context ? { context } : {}),
      });
      return result.revoked;
    } catch (err) {
      if (err instanceof RpcClientError && err.code === RPC_ERROR_CODES.NOT_FOUND) {
        return false;
      }
      throw err;
    }
  }

  async securityStatus(conversationId: string): Promise<SessionSecurityResult> {
    const client = await this.link.getClient();
    return client.request<SessionSecurityResult>("session.security", {
      conversationId,
    });
  }

  // ─── server ───

  async serverInfo(): Promise<ServerInfoResult> {
    const client = await this.link.getClient();
    return client.request<ServerInfoResult>("server.info");
  }
  async serverDescription(): Promise<ServerDescriptionResult> {
    const client = await this.link.getClient();
    return client.request<ServerDescriptionResult>('server.info', { projection: 'description' });
  }

  async mcpPending(conversationId: string): Promise<readonly import("@zhixing-ai/core/mcp-management").McpPendingConnection[]> {
    const client = await this.link.getClient();
    return client.request("mcp.pending", { conversationId });
  }

  logs(): LogRpcClient { return new LogRpcClient(this.link); }

  async applyExtensionConfiguration(ids: readonly string[]): Promise<import("@zhixing-ai/core/extensions/contracts").ExtensionPublicSnapshot> {
    const client = await this.link.getClient();
    return client.request("extensions.apply-configuration", { ids });
  }

  async extensions(): Promise<import("@zhixing-ai/core/extensions/contracts").ExtensionPublicSnapshot> {
    const client = await this.link.getClient();
    return client.request("extensions.list");
  }
  async extensionLocalSetup(): Promise<Readonly<Record<string, string>>> {
    const client = await this.link.getClient();
    return client.request("extensions.local-setup");
  }

  /** 只读取当前已连接宿主状态；无连接时返回 null，不发现、不拉起。 */
  async serverInfoIfConnected(): Promise<ServerInfoResult | null> {
    const client = this.link.getConnectedClient?.();
    if (!client) return null;
    return client.request<ServerInfoResult>("server.info").catch(() => null);
  }

  async dutyMigrationTargets(): Promise<DutyMigrationTarget[]> {
    const client = await this.link.getClient();
    const result = await client.request<unknown>(
      "dutyMigration.targets",
    );
    return decodeDutyMigrationTargets(result);
  }

  async dutyMigrationPrepare(input: {
    requestId: string;
    transferId: string;
    targetDeviceId: string;
  }): Promise<{ stage: "ready" }> {
    const client = await this.link.getClient();
    return client.request<{ stage: "ready" }>("dutyMigration.prepare", input);
  }

  async dutyMigrationCommit(input: {
    requestId: string;
    transferId: string;
  }): Promise<{ stage: "completed" }> {
    const client = await this.link.getClient();
    return client.request<{ stage: "completed" }>("dutyMigration.commit", input);
  }

  async dutyMigrationCancel(input: {
    requestId: string;
    transferId: string;
  }): Promise<{ stage: "cancelled" }> {
    const client = await this.link.getClient();
    return client.request<{ stage: "cancelled" }>("dutyMigration.cancel", input);
  }

  /** 可移除候选：交互选择器只用它。 */
  async deviceList(): Promise<DeviceRemovalCandidate[]> {
    return (await this.deviceListView()).devices;
  }

  /** 设备列表的完整呈现：可移除候选，加只读成员状态（不可选择）。 */
  async deviceListView(): Promise<{ devices: DeviceRemovalCandidate[]; others: DeviceMemberStatus[] }> {
    const client = await this.link.getClient();
    return decodeDeviceList(await client.request<unknown>("device.list"));
  }

  async deviceRemove(input: {
    requestId: string;
    operationId: string;
    targetName: string;
  }): Promise<{ conversations: string[]; hasAcceptedWork: boolean }> {
    const client = await this.link.getClient();
    const result = await client.request<unknown>("device.remove", input);
    if (
      !isPlainRecord(result) ||
      !hasExactKeys(result, ["conversations", "hasAcceptedWork"]) ||
      !Array.isArray(result.conversations) ||
      result.conversations.some((value) => typeof value !== "string") ||
      typeof result.hasAcceptedWork !== "boolean"
    ) {
      throw new TypeError("Device removal preflight response is invalid");
    }
    return {
      conversations: result.conversations as string[],
      hasAcceptedWork: result.hasAcceptedWork,
    };
  }

  async deviceContinue(input:
    | {
        targetName: string;
        mode: "transfer" | "destroy" | "lost";
      }
    | {
        targetName: string;
        mode: "cancel";
        operationId?: string;
      }): Promise<DeviceRemovalState> {
    const client = await this.link.getClient();
    return decodeDeviceRemovalState(await client.request<unknown>("device.continue", input));
  }

  async deviceStatus(input: {
    targetName: string;
  }): Promise<DeviceRemovalState | null> {
    const client = await this.link.getClient();
    const result = await client.request<unknown>("device.status", input);
    if (!isPlainRecord(result) || !hasExactKeys(result, ["state"])) {
      throw new TypeError("Device removal status response is invalid");
    }
    return result.state === null ? null : decodeDeviceRemovalState(result.state);
  }

  async anchorUninstallPreflight(): Promise<AnchorUninstallPreflight> {
    const client = await this.link.getClient();
    return decodeAnchorUninstallPreflight(
      await client.request<unknown>("server.uninstall.preflight"),
    );
  }

  async anchorUninstallBegin(input:
    | {
        path: "migration";
        requestId: string;
        operationId: string;
        transferId: string;
        targetName: string;
      }
      | {
          path: "recovery-backup";
          requestId: string;
          operationId: string;
          recoveryPackage: string;
        }): Promise<AnchorUninstallState> {
    const client = await this.link.getClient();
    return decodeAnchorUninstallState(
      await client.request<unknown>("server.uninstall.begin", input),
    );
  }

  async anchorUninstallContinue(input: {
    operationId: string;
    confirmBackup: true;
    recoveryPackage: string;
  }): Promise<AnchorUninstallState> {
    const client = await this.link.getClient();
    return decodeAnchorUninstallState(
      await client.request<unknown>("server.uninstall.continue", input),
    );
  }

  async anchorUninstallCancel(operationId: string): Promise<AnchorUninstallState> {
    const client = await this.link.getClient();
    return decodeAnchorUninstallState(
      await client.request<unknown>("server.uninstall.cancel", { operationId }),
    );
  }

  /** 请求宿主优雅退出(flush 落盘)——/config 热重载与运行控制共用通道。 */
  async serverShutdown(request?: string | ServerShutdownRequest): Promise<void> {
    const client = await this.link.getClient();
    const input =
      typeof request === "string" || request === undefined
        ? { reason: request }
        : request;
    const target = await client.request<ServerInfoResult>("server.info");
    const params = serverShutdownRequest(target, input);
    await client.request("server.shutdown", params, {
      deadline: Date.now() + (params.timeoutMs ?? 30_000) + 5_000,
    });
  }

  /** 请求宿主对模型域配置/凭据执行窄生效（不重启、不断开未受影响通道）。 */
  async applyModelConfiguration(input?: {
    readonly operationId?: string;
    readonly revokedSecretRefs?: readonly string[];
    readonly abortConnectionIds?: readonly string[];
    readonly revokeOnly?: boolean;
  }): Promise<{
    readonly applied: boolean;
    readonly revision: string;
    readonly reason?: string;
    readonly deduplicated?: true;
    readonly abortedCalls?: number;
  }> {
    const client = await this.link.getClient();
    return await client.request("server.apply-model-configuration", input ?? {});
  }

  /** 本机宿主单写模型目录协调入口（查询状态 / 手动或按需刷新 / 自动检查开关）。 */
  async modelCatalog(input?: {
    readonly action: "status" | "refresh" | "set-auto-check";
    readonly force?: boolean;
    readonly autoCheckEnabled?: boolean;
  }): Promise<{
    readonly source: "bundled" | "trusted-remote" | "recovered-previous";
    readonly activeRevision: string;
    readonly publishedAt: string;
    readonly autoCheckEnabled: boolean;
    readonly repositoryConfigured: boolean;
    readonly repositoryMetadataUrl?: string;
    readonly lastCheckedAt?: string;
    readonly lastStatus: "idle" | "up-to-date" | "updated" | "offline" | "failed" | "disabled";
    readonly lastError?: string;
    readonly rootVersion?: number;
    readonly upgradeNotice?: import("@zhixing-ai/providers/configuration").CatalogUpgradeNotice;
    readonly runtimeRevision?: string;
    readonly changed?: boolean;
    readonly message?: string;
  }> {
    const client = await this.link.getClient();
    return await client.request("server.model-catalog", input ?? { action: "status" });
  }

  // ─── llm(可信面轻推理通道) ───

  /** 单发文本调用(无对话历史)——管理流程(/mcp 接入向导等)的小段推理。 */
  llmComplete(prompt: string, role?: "main" | "light", signal?: AbortSignal): Promise<string> {
    return this.#completion(prompt, result => result.text, role, signal);
  }

  llmConsume<T>(prompt: string, consume: (text: string) => T,
    role?: "main" | "light", signal?: AbortSignal): Promise<T> {
    return this.#completion(prompt, ({ text }) => boundedControlProjection(consume(text), 256 * 1024), role, signal);
  }

  async #completion<T>(prompt: string, read: (result: { text: string }) => T,
    role?: "main" | "light", signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const client = signal ? await abortable(this.link.getClient(), signal) : await this.link.getClient();
    signal?.throwIfAborted();
    const request = { prompt, role, callId: randomUUID() };
    let received = false;
    const project = (result: { text: string }) => {
      received = true;
      signal?.throwIfAborted();
      return read(result);
    };
    try {
      const result = client.consume
        ? client.consume<{ text: string }, T>("llm.complete", request, project, { signal })
        : client.request<{ text: string }>("llm.complete", request, { signal }).then(project);
      return await (signal ? abortable(result, signal) : result);
    } catch (error) {
      // RPC transport interruption retires its local request. Stop the original
      // producer on that connection too, including a lost or timed-out reply.
      if (!received && !(error instanceof RpcClientError))
        void Promise.resolve().then(() => client.request("llm.cancel", { callId: request.callId })).catch(() => {});
      throw error;
    }
  }
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(abortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("aborted");
}

function decodeDutyMigrationTargets(input: unknown): DutyMigrationTarget[] {
  if (!isPlainRecord(input) || !hasExactKeys(input, ["devices"]) || !Array.isArray(input.devices)) {
    throw new TypeError("Duty-device migration target response is invalid");
  }
  return input.devices.map((candidate) => {
    if (!isPlainRecord(candidate)) {
      throw new TypeError("Duty-device migration target must be an object");
    }
    const keys = candidate.code === undefined
      ? ["deviceId", "displayName", "ready"]
      : ["code", "deviceId", "displayName", "ready"];
    if (
      !hasExactKeys(candidate, keys) ||
      typeof candidate.deviceId !== "string" ||
      typeof candidate.displayName !== "string" ||
      typeof candidate.ready !== "boolean" ||
      (candidate.code !== undefined && candidate.code !== "unavailable")
    ) {
      throw new TypeError("Duty-device migration target fields are invalid");
    }
    return Object.freeze({
      deviceId: candidate.deviceId,
      displayName: candidate.displayName,
      ready: candidate.ready,
      ...(candidate.code === undefined ? {} : { code: candidate.code }),
    });
  });
}

function decodeDeviceList(input: unknown): { devices: DeviceRemovalCandidate[]; others: DeviceMemberStatus[] } {
  if (!isPlainRecord(input) || !Array.isArray(input.devices) ||
      !(hasExactKeys(input, ["devices"]) || (hasExactKeys(input, ["devices", "others"]) && Array.isArray(input.others)))) {
    throw new TypeError("Device list response is invalid");
  }
  const others = (Array.isArray(input.others) ? input.others : []).map((member) => {
    if (
      !isPlainRecord(member) ||
      !hasExactKeys(member, ["displayName", "status"]) ||
      typeof member.displayName !== "string" ||
      !["pending-reenroll", "revoked-on-old-branch", "demoted-on-old-branch"].includes(member.status as string)
    ) {
      throw new TypeError("Device list status entry is invalid");
    }
    return { displayName: member.displayName, status: member.status as DeviceMemberStatus["status"] };
  });
  return { devices: decodeDeviceRemovalCandidates({ devices: input.devices }), others };
}

function decodeDeviceRemovalCandidates(input: unknown): DeviceRemovalCandidate[] {
  if (!isPlainRecord(input) || !hasExactKeys(input, ["devices"]) || !Array.isArray(input.devices)) {
    throw new TypeError("Device list response is invalid");
  }
  return input.devices.map((candidate) => {
    if (
      !isPlainRecord(candidate) ||
      !hasExactKeys(candidate, ["displayName", "reachable"]) ||
      typeof candidate.displayName !== "string" ||
      typeof candidate.reachable !== "boolean"
    ) {
      throw new TypeError("Device list entry is invalid");
    }
    return { displayName: candidate.displayName, reachable: candidate.reachable };
  });
}

function decodeDeviceRemovalState(input: unknown): DeviceRemovalState {
  if (!isPlainRecord(input) || !hasExactKeys(input, [
    "conversations",
    "credentialActions",
    "localData",
    "phase",
  ])) {
    throw new TypeError("Device removal state is invalid");
  }
  const phases = new Set<DeviceRemovalState["phase"]>([
    "waiting-for-device",
    "needs-conversation-decision",
    "moving-conversations",
    "revoking-access",
    "cleaning-device",
    "removed",
    "superseded",
    "cancelled",
  ]);
  if (
    typeof input.phase !== "string" ||
    !phases.has(input.phase as DeviceRemovalState["phase"]) ||
    (input.localData !== "known" && input.localData !== "removed" && input.localData !== "unknown") ||
    !Array.isArray(input.conversations) ||
    input.conversations.some((value) => typeof value !== "string") ||
    !Array.isArray(input.credentialActions) ||
    input.credentialActions.some((value) => typeof value !== "string")
  ) {
    throw new TypeError("Device removal state fields are invalid");
  }
  return {
    phase: input.phase as DeviceRemovalState["phase"],
    conversations: input.conversations as string[],
    localData: input.localData,
    credentialActions: input.credentialActions as string[],
  };
}

function decodeAnchorUninstallPreflight(input: unknown): AnchorUninstallPreflight {
  if (
    !isPlainRecord(input) ||
    !hasExactKeys(input, ["currentDeviceName", "migrationTargets", "recoveryBackupReady"]) ||
    typeof input.currentDeviceName !== "string" ||
    input.currentDeviceName.trim().length === 0 ||
    typeof input.recoveryBackupReady !== "boolean" ||
    !Array.isArray(input.migrationTargets)
  ) {
    throw new TypeError("Uninstall preflight response is invalid");
  }
  const migrationTargets = input.migrationTargets.map((candidate) => {
    if (
      !isPlainRecord(candidate) ||
      !hasExactKeys(candidate, ["displayName", "ready"]) ||
      typeof candidate.displayName !== "string" ||
      typeof candidate.ready !== "boolean"
    ) {
      throw new TypeError("Uninstall migration target is invalid");
    }
    return { displayName: candidate.displayName, ready: candidate.ready };
  });
  return {
    currentDeviceName: input.currentDeviceName,
    migrationTargets,
    recoveryBackupReady: input.recoveryBackupReady,
  };
}

function decodeAnchorUninstallState(input: unknown): AnchorUninstallState {
  if (!isPlainRecord(input)) throw new TypeError("Uninstall state is invalid");
  const keys = input.nextAction === undefined ? ["phase"] : ["nextAction", "phase"];
  if (!hasExactKeys(input, keys)) throw new TypeError("Uninstall state shape is invalid");
  const phases = new Set<AnchorUninstallState["phase"]>([
    "choose-safe-path",
    "moving-duty-device",
    "backup-verified",
    "retiring-device",
    "ready-to-uninstall",
    "uninstalled",
    "cancelled",
  ]);
  if (typeof input.phase !== "string" || !phases.has(input.phase as AnchorUninstallState["phase"])) {
    throw new TypeError("Uninstall phase is invalid");
  }
  if (
    input.nextAction !== undefined &&
    input.nextAction !== "choose-device" &&
    input.nextAction !== "confirm-backup" &&
    input.nextAction !== "continue"
  ) {
    throw new TypeError("Uninstall next action is invalid");
  }
  return {
    phase: input.phase as AnchorUninstallState["phase"],
    ...(input.nextAction === undefined
      ? {}
      : { nextAction: input.nextAction as AnchorUninstallState["nextAction"] }),
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const sorted = [...expected].sort();
  return actual.length === sorted.length && actual.every((key, index) => key === sorted[index]);
}
