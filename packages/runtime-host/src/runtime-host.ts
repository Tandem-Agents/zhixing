/**
 * RuntimeHost —— 宿主侧 runtime 装配点:共享装配资产单一持有,按消费者发放实例。
 *
 * 两层结构:
 * - 资产层(构造注入):模型、环境、段切换依赖、渲染装饰与安全回调钩子——全部实例共享,
 *   是配置换代的单位。
 * - 实例层(按需发放):每个对话一个 runtime 实例——AgentRuntime 闭包持有窗口级
 *   状态,设计假定是服务单一对话的窗口序列,跨对话共享即互相践踏;定时任务路径
 *   发放 ephemeral 实例,同享资产层。实例所有权归调用方(会话适配层 / 任务执行
 *   器负责 dispose),host 只管装配。
 *
 * turnContextProviders 是资产层的固定 provider 工厂:每次发放先取得只读投影，
 * 再作为 assembleSession 装配输入同步注册，运行体对外可见后不再二次装配。
 */

import {
  assertKernelWindowPromptProjectionPort,
  assembleSession,
  type AgentRuntime,
  type RuntimeExecution,
  type AgentRuntimeCapacityBinding,
  type AgentRuntimeLifecycle,
  type SessionServicesOptions,
  type KernelModelProviderFactory,
  type KernelRuntimeEnvironmentFactory,
  type RuntimeKind,
} from "@zhixing-ai/orchestrator/runtime";
import type {
  IConfirmationBroker,
} from "@zhixing-ai/core/confirmation";
import type { SessionModelSelection } from "@zhixing-ai/core/types";
import {
  assertConversationRuntimeProjection,
  assertRuntimeProductProjection,
  assertRuntimeToolProjection,
  type ConversationRuntimeProjection,
  type RuntimeProductProjection,
  type RuntimeToolProjection,
} from "./conversation-runtime-projection.js";

/** 从 assembleSession 公共契约推导类型——避免依赖 orchestrator 内部路径 */
type DecorateRunBusFn = NonNullable<SessionServicesOptions["decorateRunBus"]>;
type OnSecurityBlockedFn = NonNullable<
  SessionServicesOptions["onSecurityBlocked"]
>;
type SegmentDepsOption = SessionServicesOptions["segmentDeps"];
type ConfirmationLifecycleObserverOption =
  SessionServicesOptions["confirmationLifecycleObserver"];
type TurnContextProvidersOption = NonNullable<
  SessionServicesOptions["turnContextProviders"]
>;

export interface JobAgentRuntimeOptions {
  /** Only a workspace-bound job may use the executor's configured workspace. */
  readonly hasWorkspace?: boolean;
  readonly confirmationBroker: IConfirmationBroker;
  readonly profile: NonNullable<SessionServicesOptions["profile"]>;
  readonly runtimeTools: RuntimeToolProjection;
  readonly windowPrompt: RuntimeProductProjection["windowPrompt"];
  readonly securityExecution: RuntimeProductProjection["securityExecution"];
  readonly primaryRole?: "main" | "light" | "power";
  readonly modelSelection?: SessionModelSelection;
  readonly primaryRoleOverrides?: import("@zhixing-ai/orchestrator/runtime").KernelPrimaryRoleOverrides;
  readonly modelOverride?: string;
}

export interface RuntimeHostOptions {
  readonly execution: RuntimeExecution;
  readonly createLogRecords?: SessionServicesOptions["createLogRecords"];
  /** Host-owned concrete Provider adapter; RuntimeHost only requests a finite binding. */
  readonly modelProvider: KernelModelProviderFactory;
  /** Host-owned configuration/workspace projection; no source object enters the Kernel. */
  readonly runtimeEnvironment: KernelRuntimeEnvironmentFactory;
  /** Durable interaction observer shared by all conversation runtime trees. */
  confirmationLifecycleObserver?: ConfirmationLifecycleObserverOption;
  /** 产品组合根持有的本机秘密路径，逐实例注入安全管线且不可由用户授权覆盖。 */
  systemProtectedPaths: readonly string[];
  /** 段切换外部依赖——注意力窗口的段保护对一切运行体生效 */
  segmentDeps: SegmentDepsOption;
  /** 设备唯一容量裁决器派生的可信 workload 准入；生产组合根必须提供。 */
  deviceCapacity?: {
    readonly interactive: AgentRuntimeCapacityBinding;
    readonly scheduler: AgentRuntimeCapacityBinding;
    readonly orchestration: AgentRuntimeCapacityBinding;
  };
  /** per-run 渲染装饰钩子(无 TTY 宿主传日志 / 转发实现) */
  decorateRunBus: DecorateRunBusFn;
  onSecurityBlocked: OnSecurityBlockedFn;
  /** 每个实例发布前取得一份固定、有序的宿主 turn-context provider 投影。 */
  readonly turnContextProviders?: () => TurnContextProvidersOption;
  /** 生命周期订阅者集合(资产层共享)——随每个发放实例下发,实例内恒定。 */
  lifecycle?: readonly AgentRuntimeLifecycle[];
  /** Host-injected sub-agent supplemental tools (e.g. system-only skill_read / runtime_inspect). */
  readonly subAgentSupplementalTools?: SessionServicesOptions["subAgentSupplementalTools"];
  /** Pre-rendered read-only system skill index injected into regular sub-agents. */
  readonly subAgentSkillIndex?: string | null;
}

export class RuntimeHost {
  constructor(private readonly opts: RuntimeHostOptions) {}

  get engineAuthority() { return this.opts.execution.authority; }

  /** 发放一个已由产品组合边界完整裁决的 conversation runtime 实例。 */
  async createConversationRuntime(
    projection: ConversationRuntimeProjection,
  ): Promise<AgentRuntime> {
    assertConversationRuntimeProjection(projection);
    return this.assemble({
      conversation: projection,
      runtimeKind: "conversation",
    });
  }

  /**
   * 发放一个 ephemeral runtime 实例(定时任务执行体)——任务 AI 自创建的
   * 子任务非用户发起、无渠道投递目标,origin 恒 null;无模式语义,不装
   * workmode 工具组。
   */
  async createEphemeralRuntime(
    projection: RuntimeProductProjection,
  ): Promise<AgentRuntime> {
    assertRuntimeProductProjection(projection);
    return this.assemble({ runtimeKind: "ephemeral", product: projection });
  }

  /**
   * 发放 executor-owned job runtime。模型、工具与确认 broker 均来自已验
   * assignment；不继承会话身份、工作场景或渠道接入面状态。
   */
  async createJobRuntime(options: JobAgentRuntimeOptions): Promise<AgentRuntime> {
    assertRuntimeToolProjection(options.runtimeTools);
    assertKernelWindowPromptProjectionPort(options.windowPrompt);
    assertRuntimeProfileProjection(options.profile);
    return this.assemble({
      runtimeKind: "ephemeral",
      job: options,
      product: options,
    });
  }

  private async assemble(
    opts?: {
      conversation?: ConversationRuntimeProjection;
      runtimeKind?: RuntimeKind;
      job?: JobAgentRuntimeOptions;
      product?: RuntimeProductProjection;
    },
  ): Promise<AgentRuntime> {
    const conversation = opts?.conversation;
    const job = opts?.job;
    const product = conversation ?? opts?.product;
    if (!product) {
      throw new TypeError(
        "Runtime product projection is required before runtime issuance",
      );
    }
    const runtimeTools = product.runtimeTools;
    const profile = job?.profile ?? conversation?.profile;
    const primaryRole = job?.primaryRole ?? conversation?.primaryRole ?? "main";
    // 临时运行时按调度类计费,常驻会话按交互类:两者的公平份额不同,且容量
    // 绑定必须在构造时就位——工具执行的注入点在运行时内部,事后包装拿不到。
    const capacityBinding =
      opts?.runtimeKind === "ephemeral"
        ? this.opts.deviceCapacity?.scheduler
        : this.opts.deviceCapacity?.interactive;
    // 先取得完整装配输入；factory 抛错时 assembleSession 尚未开始，绝不发布
    // 缺少部分 provider 的运行体。assembleSession 再同步捕获只读序列。
    const sessionOverride = job?.modelSelection ?? conversation?.modelSelection;
    const primaryRoleOverrides =
      job?.primaryRoleOverrides ?? conversation?.primaryRoleOverrides;
    const modelProvider = this.opts.modelProvider.create({
      primaryRole,
      ...(sessionOverride === undefined ? {} : { sessionOverride }),
      ...(primaryRoleOverrides === undefined ? {} : { primaryRoleOverrides }),
      ...(job?.modelOverride === undefined
        ? {}
        : { mainModelOverride: job.modelOverride }),
    });
    const runtimeEnvironment = this.opts.runtimeEnvironment.create({
      ...(conversation && Object.hasOwn(conversation, "workspace")
        ? { workspace: conversation.workspace }
        : {}),
      ...(job && !job.hasWorkspace && { workspace: null }),
    });
    const turnContextProviders = this.opts.turnContextProviders?.();
    return assembleSession({
      execution: this.opts.execution,
      createLogRecords: this.opts.createLogRecords,
      ...(capacityBinding ? { deviceCapacity: capacityBinding } : {}),
      ...(this.opts.deviceCapacity
        ? { orchestrationCapacity: this.opts.deviceCapacity.orchestration }
        : {}),
      modelProvider,
      runtimeEnvironment,
      toolImplementation: runtimeTools.implementation,
      windowPrompt: product.windowPrompt,
      securityExecution: product.securityExecution,
      systemProtectedPaths: this.opts.systemProtectedPaths,
      primaryRole,
      profile,
      extraTools: [...runtimeTools.extraTools],
      ...(this.opts.subAgentSupplementalTools
        ? { subAgentSupplementalTools: this.opts.subAgentSupplementalTools }
        : {}),
      ...(this.opts.subAgentSkillIndex !== undefined
        ? { subAgentSkillIndex: this.opts.subAgentSkillIndex }
        : {}),
      ...(turnContextProviders ? { turnContextProviders } : {}),
      executionMcpServers: runtimeTools.executionMcpServers,
      decorateRunBus: this.opts.decorateRunBus,
      onSecurityBlocked: this.opts.onSecurityBlocked,
      segmentDeps: this.opts.segmentDeps,
      runtimeKind: opts?.runtimeKind ?? "conversation",
      ...(job ? { confirmationBroker: job.confirmationBroker } : {}),
      ...(opts?.runtimeKind !== "ephemeral" && this.opts.confirmationLifecycleObserver
        ? { confirmationLifecycleObserver: this.opts.confirmationLifecycleObserver }
        : {}),
      ...(this.opts.lifecycle || conversation?.lifecycle
        ? {
            lifecycle: [
              ...(this.opts.lifecycle ?? []),
              ...(conversation?.lifecycle ?? []),
            ],
          }
        : {}),
    });
  }
}

function assertRuntimeProfileProjection(
  profile: NonNullable<SessionServicesOptions["profile"]>,
): void {
  if (
    !profile ||
    !Array.isArray(profile.constraints) ||
    !Array.isArray(profile.enabledTools) ||
    !Object.isFrozen(profile) ||
    !Object.isFrozen(profile.constraints) ||
    !Object.isFrozen(profile.enabledTools) ||
    (profile.capabilities !== undefined &&
      !Object.isFrozen(profile.capabilities))
  ) {
    throw new TypeError("Runtime profile projection must be immutable");
  }
}
