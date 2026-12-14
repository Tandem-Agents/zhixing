/**
 * Per-run / per-spawn 上下文存储 —— 通过 AsyncLocalStorage 在嵌套异步链路中
 * 隐式传递 EventBus 与 lineage,供子 agent 派生 / Task 工具 closure 取用。
 *
 * 为什么要 ALS:
 *   - Task 工具 closure 在 createAgentRuntime 装配期 capture 父级共享服务
 *     (provider / pipeline / tools / broker 等),但 EventBus 与 lineage
 *     是**每次 run() 独立的**,closure 不可能 capture
 *   - 把 bus / lineage 显式塞进 ToolExecutionContext 会污染 ToolDefinition
 *     接口,且每个工具都得透传 —— 与 Task 工具是少数派的现实不符
 *   - ALS 走 node:async_hooks,在 Promise / async 链路自动透传上下文,
 *     工具内部 `runContextStorage.getStore()` 即可拿到当前 run 的 bus / lineage
 *
 * 使用契约:
 *   - 主 agent run() 入口包 `runContextStorage.run({ bus, lineage: "main" }, ...)`
 *   - 子 agent runChildAgent 内部包 `runContextStorage.run({ bus: childBus, lineage: childLineage }, ...)`
 *   - 工具 / 任意嵌套 helper 通过 `runContextStorage.getStore()` 读取
 *     (返回 undefined 时退化:无 bus 可用,工具只能走最基础路径)
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { AgentEventMap, ModelProviderPhases, PostTurnControlIntent, ToolDefinition, TurnOrigin } from "@zhixing-ai/core/types";
import type { DurableToolExecutionAuthorizer } from "@zhixing-ai/core/security";
import type { EventBus } from "@zhixing-ai/core/events";
import type {
  AssignmentGlobalQueryPort,
  AssignmentMutationPort,
  AuthorityCallContext,
  ModelCallResourceMeter,
  ResourceReservationPort,
  ResourceLease,
} from "@zhixing-ai/core/contracts";
import type {
  DeviceCapacityArbiterPort,
  DeviceCapacityBudget,
} from "@zhixing-ai/core/resources";

export type { DurableToolExecutionAuthorizer } from "@zhixing-ai/core/security";

/**
 * Per-run/per-spawn 上下文 —— 跨嵌套异步链路传递的最小集合。
 *
 * 字段刻意精简:
 *   - bus 走具体类 EventBus 而非接口 IEventBus,与 createEventBus 返回值
 *     / RunChildAgentOptions.parentBus 类型链统一(子若再 spawn 孙子时
 *     直接拿此 bus 当 parentBus 透传)
 *   - lineage 必填(不是 optional 的 string | undefined),保证下游派生
 *     子 lineage 时必有前缀,EventBus 构造时不会因 parent 有 lineage / 子无
 *     而触发不变量违反
 */
export interface RunContext {
  /** Scope transient business requests to the tool that emitted them. */
  readonly toolCallKey?: string;
  /** Runtime kind for runtime_inspect & execution observability. */
  readonly runtimeKind?: "conversation" | "ephemeral" | "sub-agent" | "orchestration-node";
  /** Effective role lineage & primary role active in this runtime scope. */
  readonly lineageRole?: "main" | "light" | "power";
  readonly effectivePrimaryRole?: "main" | "light" | "power";
  /** Whether an authorized workspace is attached (never inferred from cwd). */
  readonly hasAuthorizedWorkspace?: boolean;
  /** Tool names mounted in this runtime scope. */
  readonly toolNames?: readonly string[];
  /** MCP server IDs active in this runtime scope's mounted tools. */
  readonly mountedMcpServers?: readonly string[];
  /** Issued child identity, never inferred from arbitrary lineage labels. */
  childTaskId?: string;
  readonly logPorts?: import("./logging.js").KernelLogPorts;
  /** Trusted capability ceiling, inherited by descendants; normal approval cannot expand it. */
  readonly toolExecutionCeiling?: import("@zhixing-ai/core/security").ToolExecutionCeiling;
  bus: EventBus<AgentEventMap>;
  lineage: string;
  /**
   * 当前 conversation id —— 工具按需取（用于在持久化会话中区分写入目标 / 读取上下文）。
   *
   * 可选：ephemeral / 一次性 run（定时任务 / 单测 fixture）
   * 没有 conversation 上下文，工具应在 undefined 时显式分支处理（拒绝执行 /
   * graceful degrade），不要兜底编造。
   */
  conversationId?: string;
  /**
   * 当前 turn 的来源入口。对话身份不再承载外部 App 来源；需要回源投递、
   * 远程确认或通知目标时从这里读取明确目标。
   */
  turnOrigin?: TurnOrigin;
  ownerContext?: import("@zhixing-ai/core/types").TurnContext["ownerContext"];
  worksceneTasks?: readonly import("@zhixing-ai/core/workscene/application").WorksceneTaskReference[];
  /** Assignment-scoped authority inherited by every descendant tool executor. */
  authorizeToolExecution?: DurableToolExecutionAuthorizer;
  /** One shared metering sequence for every provider attempt in this durable run tree. */
  modelCallMetering?: {
    readonly meter: ModelCallResourceMeter;
    readonly nextCallIndex?: () => number;
  };
  /**
   * 主循环模型调用阶段回调：只在运行主循环发起 provider 调用的同步入口期间存在，由角色通道包装层当场取走；
   * 子 Agent、段摘要等辅助调用的上下文里没有它。
   */
  modelProviderPhases?: ModelProviderPhases;
  /** Unified assignment-local staged write and read-own-writes overlay. */
  assignmentMutations?: AssignmentMutationPort;
  /** Read-only global authority view bound to this assignment. */
  globalQuery?: AssignmentGlobalQueryPort;
  /** Durable assignment issue time used by idempotent staged records. */
  assignmentIssuedAt?: string;
  /** Parent assignment root used to issue stable, bounded child leases. */
  resourceReservation?: {
    readonly port: ResourceReservationPort;
    readonly parentLease: ResourceLease;
    readonly contextFor: (requestId: string) => AuthorityCallContext;
  };
  /** Physical capacity class used only around child local execution batches. */
  orchestrationCapacity?: {
    readonly arbiter: DeviceCapacityArbiterPort;
    readonly atomic: DeviceCapacityBudget;
    readonly preferred: DeviceCapacityBudget;
    readonly maxWaitMs: number;
  };
}

export const runContextStorage = new AsyncLocalStorage<RunContext>();

/** Extract sorted unique MCP server IDs (`mcp__<serverId>__<tool>`) from mounted tools. */
export function extractMountedMcpServers(tools: readonly ToolDefinition[]): readonly string[] {
  const serverIds = new Set<string>();
  for (const tool of tools) {
    if (!tool.name.startsWith("mcp__")) continue;
    const sep = tool.name.indexOf("__", 5);
    if (sep > 5) {
      serverIds.add(tool.name.slice(5, sep));
    }
  }
  return Object.freeze([...serverIds].sort());
}

/**
 * 判断当前 turn 发起接入面是否声明了 post-turn 控制消费能力。工具必须先
 * 通过此门再 emit，避免没有真实 consumer 的接入面收到"本轮后切换"假承诺。
 */
export function hasPostTurnControlCapability(): boolean {
  return (
    runContextStorage.getStore()?.turnOrigin?.surface?.capabilities
      ?.postTurnControl === true
  );
}

/** Emit a request. Only a successful settlement can carry it into the business commit. */
export function emitPostTurnControlIntent(intent: PostTurnControlIntent): void {
  runContextStorage.getStore()?.bus.emit("post_turn_control:requested", intent);
}
