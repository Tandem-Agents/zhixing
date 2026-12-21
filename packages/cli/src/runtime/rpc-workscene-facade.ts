/**
 * RpcWorksceneFacade —— cli 经 RPC 接入核心宿主的工作场景方法门面。
 *
 * 与 RpcConversationFacade 同模式:方法域封装、不持连接。场景态在宿主侧是
 * 对话的静态属性(无状态机、无 status 方法)——enter 返回场景当前对话的
 * 全域键,接入面据此切自己的当前对话指针;exit 仅 touch,切回 main 是接入面
 * 指针行为。"当前在哪个场景"是连接级 UI 态,宿主与 facade 都零知识。
 */

import { randomUUID } from "node:crypto";
import { waitForRead } from "@zhixing-ai/core/interrupt";
import { OperationNotSubmitted } from "../serve/operation-receipt.js";
import type {
  WorksceneEnterResult,
  WorksceneListResult,
  WorksceneSummary,
} from "@zhixing-ai/rpc";
import type { CoreHostRpcLink } from "./core-host-connection.js";

export class RpcWorksceneFacade {
  constructor(private readonly link: CoreHostRpcLink) {}

  async tasks(conversationId: string): Promise<readonly import("@zhixing-ai/core/workscene/application").WorksceneTaskReference[]> {
    const client = await this.link.getClient();
    return client.request("workscene.tasks", { conversationId });
  }

  async stopTask(conversationId: string, target: { conversationId: string; runId: string }, requestId: string): Promise<void> {
    const client = await this.link.getClient();
    await client.request("workscene.stopTask", { conversationId, targetConversationId: target.conversationId, runId: target.runId, requestId });
  }

  /** 场景候选列表(/work 选择器数据源)。 */
  async list(signal?: AbortSignal): Promise<WorksceneSummary[]> {
    const client = await waitForRead(signal, () => this.link.getClient());
    signal?.throwIfAborted();
    const result = await client.request<WorksceneListResult>("workscene.list", undefined, signal && { signal });
    return result.scenes;
  }

  /** 登记新场景；普通控制面只携设备域 workspace 引用。 */
  async create(
    name: string,
    workspace?: { deviceId: string; bindingRef: string },
    requestId = `workscene-create:${randomUUID()}`,
    signal?: AbortSignal,
  ): Promise<WorksceneSummary> {
    // Only connection setup is disposable. Once sent, the original receipt still matters.
    let client;
    try {
      client = await waitForRead(signal, () => this.link.getClient());
      signal?.throwIfAborted();
    } catch (error) {
      // With a workspace the preceding authorization may already have committed.
      if (!workspace && signal?.aborted) throw new OperationNotSubmitted("已取消创建工作场景");
      throw error;
    }
    return client.request<WorksceneSummary>("workscene.create", {
      name,
      ...(workspace ? { workspace } : {}),
      requestId,
    });
  }

  async rename(sceneId: string, name: string): Promise<WorksceneSummary> {
    const client = await this.link.getClient();
    return client.request<WorksceneSummary>("workscene.rename", {
      sceneId,
      name,
      requestId: `workscene-rename:${randomUUID()}`,
    });
  }

  async setWorkdir(
    sceneId: string,
    workspace: { deviceId: string; bindingRef: string } | null,
  ): Promise<WorksceneSummary> {
    const client = await this.link.getClient();
    return client.request<WorksceneSummary>("workscene.setWorkdir", {
      sceneId,
      workspace,
      requestId: `workscene-set-workdir:${randomUUID()}`,
    });
  }

  /** 删除场景登记;场景有活跃会话时宿主拒绝(BUSY)。 */
  async delete(sceneId: string): Promise<void> {
    const client = await this.link.getClient();
    await client.request("workscene.delete", {
      sceneId,
      requestId: `workscene-delete:${randomUUID()}`,
    });
  }

  /** 取 / 建场景当前对话(宿主原子查询创建),返回全域键 + 场景信息。 */
  async enter(sceneId: string): Promise<WorksceneEnterResult> {
    const client = await this.link.getClient();
    return client.request<WorksceneEnterResult>("workscene.enter", {
      sceneId,
      requestId: `workscene-enter:${randomUUID()}`,
    });
  }

  /** 退出场景——宿主侧仅 touch(最近使用);切回 main 由调用方自己完成。 */
  async exit(sceneId: string, conversationId: string): Promise<void> {
    const client = await this.link.getClient();
    await client.request("workscene.exit", {
      sceneId,
      conversationId,
      requestId: `workscene-exit:${randomUUID()}`,
    });
  }
}
