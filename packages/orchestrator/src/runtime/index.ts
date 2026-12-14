/**
 * @zhixing-ai/orchestrator/runtime — 公共 API barrel。
 *
 * 仅导出真正面向消费者的契约,避免 internal helper 误入公共 API 表面。
 *
 * **公共 API 分类**:
 *
 * 1. 核心入口与类型
 *    - `assembleSession` + `AgentRuntime` / `SessionServicesOptions` /
 *      `KernelRunEnvelope` / `KernelRunEvent` / `KernelTerminal` / `KernelRunCompletion` /
 *      `RunBusContext` / `DecorateRunBusFn` /
 *      `ForceCompactResult`
 *
 * 2. M2 子 agent 实现需要的 system prompt 装配能力
 *    - `buildSystemPrompt` / `MAIN_AGENT_SEGMENTS` / `SUB_AGENT_SEGMENTS` /
 *      `CACHE_BOUNDARY` / `renderIdentity` / 相关类型
 *
 * 3. 宿主装配可复用的单发文本调用
 *    - `createMainCallLLM` / `createLightCallLLM`
 *    - `createMainCallLLMWithUsage` / `createLightCallLLMWithUsage`
 *
 * **不导出**(internal helper,仅 assembleSession 内部装配使用):
 *   - `prependContextBlock`(onBeforeRun 注入拼装,内部装配使用)
 *
 * 这些 helper 同包测试通过 `import "../X.js"` 直接消费 sub-module 文件,
 * 不依赖 barrel 暴露。未来如确实需要外部消费,在此处显式追加导出 +
 * 同步标注公共 API 契约。
 */

export { createKernelLogFactory, type KernelLogFactory } from "./logging.js";
export {
  buildSystemPrompt,
  buildSystemPromptParts,
  CACHE_BOUNDARY,
  MAIN_AGENT_SEGMENTS,
  SUB_AGENT_SEGMENTS,
  renderIdentity,
  type PromptBuildContext,
  type SystemPromptParts,
  type SystemPromptSegment,
} from "./system-prompt.js";
export {
  createLightCallLLM,
  createLightCallLLMWithUsage,
  createMainCallLLM,
  createMainCallLLMWithUsage,
} from "./call-llm.js";
export {
  coordinateContextWindowMaxTokens,
  assembleSession,
  meteredProviderCall,
  type AgentRuntime,
  type SessionServicesOptions,
  type DecorateRunBusFn,
  type ForceCompactResult,
  type RunBusContext,
  type RunOrchestrationV1Params,
  type TextCallOptions,
} from "./session-services.js";
export {
  assertKernelModelProviderBinding,
  createKernelModelProviderBinding,
  type KernelModelAttentionCapability,
  type KernelModelProviderBinding,
  type KernelModelProviderFactory,
  type KernelPrimaryModelRole,
  type KernelPrimaryRoleOverrides,
} from "./kernel-model-provider.js";
export {
  assertKernelRuntimeEnvironment,
  createKernelRuntimeEnvironment,
  type KernelRuntimeEnvironment,
  type KernelRuntimeEnvironmentFactory,
  type KernelWorkspaceSource,
} from "./kernel-runtime-environment.js";
export {
  assembleKernelToolImplementation,
  type KernelToolImplementationAssembly,
  type KernelToolImplementationPort,
  type KernelToolImplementationRequest,
  type KernelToolPermissionRuleSet,
} from "./kernel-tool-implementation.js";
export {
  assembleKernelSecurityExecution,
  type KernelSecurityApproval,
  type KernelSecurityApprovalPort,
  type KernelSecurityApprovalResult,
  type KernelSecurityExecution,
  type KernelSecurityExecutionFactory,
  type KernelSecurityExecutionRequest,
  type KernelSecurityUserSnapshot,
} from "./kernel-security-execution.js";
export {
  assertKernelWindowPromptProjection,
  assertKernelWindowPromptProjectionPort,
  createKernelWindowPromptProjection,
  type KernelWindowPromptProjection,
  type KernelWindowPromptProjectionPort,
} from "./kernel-window-prompt.js";
export type { KernelRunEnvelope } from "./kernel-run-envelope.js";
export {
  assertKernelRunEvent,
  toRunEvent,
  projectAgentYieldToKernelRunEvent,
  type KernelRunEvent,
} from "./kernel-run-event.js";
export {
  assertKernelTerminal,
  projectAgentResultToKernelTerminal,
  type KernelRunArtifacts,
  type KernelRunCompletion,
  type KernelTerminal,
} from "./kernel-terminal.js";
export {
  createControlCompletionPort,
  type ControlCompletionPortOptions,
} from "./control-completion-port.js";
export {
  governToolExecution,
  type AgentRuntimeCapacityBinding,
} from "./governed-agent-runtime.js";
export { mergePostTurnControl } from "./post-turn-control-accumulator.js";
export {
  runContextStorage,
  emitPostTurnControlIntent,
  hasPostTurnControlCapability,
  type RunContext,
} from "./run-context.js";
export {
  AGENT_RUNTIME_LIFECYCLE_PHASES,
  type AgentRuntimeLifecycle,
  type DataDrivenSegment,
  type MessagePrefixContribution,
  type RuntimeKind,
  type LifecycleContextBase,
  type LifecycleWindowOpenContext,
  type LifecycleBeforeRunContext,
  type LifecycleAfterRunContext,
  type UserContextContribution,
  type LifecycleWindowCloseContext,
  type WindowOpenReason,
  type WindowCloseReason,
  type DisposeReason,
  type AttentionWindowChangeReason,
} from "./lifecycle.js";

export type { RuntimeInvocation, RuntimeExecution } from "./invocation.js";
