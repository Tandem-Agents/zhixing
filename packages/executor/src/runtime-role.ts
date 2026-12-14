import type { RuntimeFactory, SessionRuntime } from "@zhixing-ai/owner-kernel/types";
import {
  createAssignmentRuntimeAdapter,
  createOwnerRuntimeAdapter,
} from "@zhixing-ai/runtime-host/session-adapter";

type AgentRuntime = Parameters<typeof createOwnerRuntimeAdapter>[1];

export interface ExecutorRoleOptions {
  readonly engineAuthority?: import("@zhixing-ai/core/contracts").AssignmentEngineAuthority;
  readonly createAgentRuntime: (
    sessionId: string,
    environment?: Parameters<RuntimeFactory["create"]>[1],
  ) => Promise<AgentRuntime>;
}

/** 执行角色只持运行能力；权威状态、监听器和部署拓扑均由组合根负责。 */
export interface ExecutorRole {
  readonly engineAuthority?: import("@zhixing-ai/core/contracts").AssignmentEngineAuthority;
  createSessionRuntime(
    sessionId: string,
    environment?: Parameters<RuntimeFactory["create"]>[1],
  ): Promise<SessionRuntime>;
  createAssignmentRuntime(
    sessionId: string,
    environment?: Parameters<RuntimeFactory["create"]>[1],
  ): Promise<SessionRuntime>;
}

export function createExecutorRole(options: ExecutorRoleOptions): ExecutorRole {
  return {
    get engineAuthority() { return options.engineAuthority; },
    async createSessionRuntime(sessionId, environment) {
      const runtime = await options.createAgentRuntime(sessionId, environment);
      return createOwnerRuntimeAdapter(sessionId, runtime);
    },
    async createAssignmentRuntime(sessionId, environment) {
      const runtime = await options.createAgentRuntime(sessionId, environment);
      return createAssignmentRuntimeAdapter(sessionId, runtime);
    },
  };
}

/** Assignment adapter: the runtime is retired when the assignment settles. */
export function createInProcessAssignmentRuntimeFactory(
  executor: ExecutorRole,
): RuntimeFactory {
  return {
    get engineAuthority() { return executor.engineAuthority; },
    create(sessionId, environment) {
      return executor.createAssignmentRuntime(sessionId, environment);
    },
  };
}

/** 单机拓扑 adapter：与未来远程 adapter 共用 owner-kernel 的 RuntimeFactory 合同。 */
export function createInProcessRuntimeFactory(
  executor: ExecutorRole,
): RuntimeFactory {
  return {
    get engineAuthority() { return executor.engineAuthority; },
    create(sessionId, environment) {
      return executor.createSessionRuntime(sessionId, environment);
    },
  };
}
