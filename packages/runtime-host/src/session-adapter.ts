import { createRunStream } from "./run-stream.js";
import {
  AgentError,
  type Message,
} from "@zhixing-ai/core/types";
import {
  abortWithReason,
  createInterruptController,
  type AbortReason,
} from "@zhixing-ai/core/interrupt";
import type {
  AgentResult,
  AgentYield,
  RunResult,
} from "@zhixing-ai/core/types";
import type {
  RunTurnOptions,
  RuntimeDisposeReason,
  SessionRuntime,
} from "@zhixing-ai/owner-kernel/types";
import {
  toRunEvent,
  assertKernelTerminal,
  type AgentRuntime,
  type KernelRunCompletion,
  type KernelTerminal,
} from "@zhixing-ai/orchestrator/runtime";

function unhandledConversationKernelTerminal(terminal: never): never {
  throw new TypeError(
    `Unhandled conversation Kernel terminal: ${String(terminal)}`,
  );
}

/** Kernel terminal → Conversation product terminal projection. */
function projectKernelTerminalToConversationAgentResult(
  terminal: KernelTerminal,
): AgentResult {
  assertKernelTerminal(terminal);
  switch (terminal.reason) {
    case "completed":
      return {
        reason: "completed",
        message: terminal.message,
        usage: terminal.usage,
      };
    case "max_turns":
      return {
        reason: "max_turns",
        maxTurns: terminal.maxTurns,
        usage: terminal.usage,
      };
    case "aborted":
      return {
        reason: "aborted",
        usage: terminal.usage,
        ...(terminal.abortReason
          ? { abortReason: terminal.abortReason }
          : {}),
        ...(terminal.exitDelayMs === undefined
          ? {}
          : { exitDelayMs: terminal.exitDelayMs }),
      };
    case "error":
      return {
        reason: "error",
        error: new AgentError(
          terminal.error.message,
          terminal.error.type,
          terminal.error.recoverable,
        ),
        usage: terminal.usage,
      };
    default:
      return unhandledConversationKernelTerminal(terminal);
  }
}

/** Kernel completion → existing Conversation persistence/result contract. */
function projectKernelCompletionToConversationRunResult(
  completion: KernelRunCompletion,
  continuation?: import("@zhixing-ai/core").TurnOrigin["worksceneContinuation"],
): RunResult {
  const artifacts = completion.artifacts;
  return {
    agentResult: projectKernelTerminalToConversationAgentResult(
      completion.terminal,
    ),
    runRecord: {
      ...artifacts.runRecord,
      ...(continuation ? { worksceneContinuation: continuation } : {}),
      ...(completion.terminal.reason === "completed" && artifacts.pendingPostTurnControl
        ? { postTurnControl: artifacts.pendingPostTurnControl }
        : {}),
    },
    // Conversation's legacy RunResult exposes a mutable array. Transfer the
    // Kernel-owned messages by reference and copy only this small container;
    // message/tool/image payloads remain the single artifact object graph.
    newMessages: [...artifacts.newMessages],
    durationMs: artifacts.durationMs,
    ...(artifacts.engineTerminal ? { engineTerminal: artifacts.engineTerminal } : {}),
    ...(artifacts.windowCompact
      ? { windowCompact: artifacts.windowCompact }
      : {}),
    ...(artifacts.pendingPostTurnControl
      ? {
          pendingPostTurnControl: artifacts.pendingPostTurnControl,
        }
      : {}),
  };
}
export function createOwnerRuntimeAdapter(
  sessionId: string,
  agentRuntime: AgentRuntime,
  defaultDisposeReason: RuntimeDisposeReason = "session-dispose",
): SessionRuntime {
  let currentController: AbortController | null = null;
  const activeRuns = new Set<() => Promise<void>>();

  return {
    sessionId,
    engineAuthority: agentRuntime.engineAuthority,

    // 透传 AgentRuntime 的 broker——让 ConversationManager.attachToHub 能
    // 把 broker 挂到 ConfirmationHub，远程确认链路才完整。broker 是
    // per-AgentRuntime 单例；adapter 只是协议适配，不包装/不复制 broker 身份。
    confirmationBroker: agentRuntime.confirmationBroker,
    drainLifecycleDiagnostics() {
      return agentRuntime.drainLifecycleDiagnostics();
    },

    async *run(
      messages: readonly Message[],
      options?: RunTurnOptions,
    ): AsyncGenerator<AgentYield, RunResult> {
      const controller = createInterruptController({
        parent: options?.abortSignal,
      });
      currentController = controller;

      const stream = createRunStream(async emit => {
        using active = controller;
        return await agentRuntime.run({
          modelInput: { messages },
          identity: {
            turnIndex: options?.turnIndex ?? 0,
            source: options?.source,
            advancement: options?.advancement,
            turnContext: options?.turnContext,
            // sessionId 即 conversationId（ConversationManager 中是同一标识），
            // 透传到 RunContext 让按需取 conversationId 的工具可用（持久化会话上下文）。
            conversationId: sessionId,
            runId: options?.runId,
            assignmentId: options?.assignmentId,
          },
          control: {
            abortSignal: active.signal,
            engineRun: options?.engineRun,
            surfacePrincipal: options?.surfacePrincipal,
            modelCallResourceMeter: options?.modelCallResourceMeter,
            modelProviderPhases: options?.modelProviderPhases,
          },
          correctness: {
            inputPort: options?.inputPort,
            toolSideEffectObserver: options?.toolSideEffectObserver,
            authorizeToolExecution: options?.authorizeToolExecution,
            assignmentMutations: options?.assignmentMutations,
            globalQuery: options?.globalQuery,
            assignmentIssuedAt: options?.assignmentIssuedAt,
            resourceReservation: options?.resourceReservation,
          },
          observation: {
            onEvent: (event) => emit(toRunEvent(event)),
            onProtocolEvent: options?.onProtocolEvent,
          },
        });
      }, () => {
        if (!controller.signal.aborted)
          abortWithReason(controller, { kind: "external", origin: "session-runtime-consumer-closed" });
      });
      activeRuns.add(stream.close);
      try {
        const result = yield* stream.read();
        return projectKernelCompletionToConversationRunResult(result, options?.turnContext?.turnOrigin?.worksceneContinuation);
      } finally {
        activeRuns.delete(stream.close);
        if (currentController === controller) currentController = null;
      }
    },
    abort(reason?: AbortReason): boolean {
      const ctrl = currentController;
      if (!ctrl || ctrl.signal.aborted) return false;
      abortWithReason(
        ctrl,
        reason ?? { kind: "external", origin: "session-runtime-abort" },
      );
      return true;
    },

    // ─── 会话命令执行体能力透传(/clear /compact 与 turn 后维护) ───
    // 适配器只做协议适配:窗口操作的应用归 ConversationManager,此处原样透出
    // 底层运行体的能力,返回结构与 owner-kernel 的结构形声明天然兼容。

    async forceCompact(messages, turnCount, metering) {
      const result = await agentRuntime.forceCompact([...messages], turnCount, metering);
      return {
        modified: result.modified,
        windowCompact: result.windowCompact,
        emergencyFloor: result.emergencyFloor,
        // 摘要失败且未达风险线：窗口不折叠，失败原因须带到接入面（与“无可压缩内容”区分）
        ...(result.failure ? { failure: result.failure } : {}),
      };
    },

    onAttentionWindowChange(reason) {
      return agentRuntime.onAttentionWindowChange(reason);
    },

    withRunObservation(identity, work) {
      return agentRuntime.withRunObservation ? agentRuntime.withRunObservation(identity, work) : work();
    },

    callText(prompt, role, opts) {
      return agentRuntime.callText(prompt, role, opts);
    },

    callTextWithUsage(prompt, role, opts) {
      return agentRuntime.callTextWithUsage(prompt, role, opts);
    },

    runOrchestrationV1(params) {
      return agentRuntime.runOrchestrationV1(params);
    },

    estimateConversationRequestBudget(messages) {
      return agentRuntime.estimateConversationRequestBudget(messages);
    },

    estimateMessagesTokens(messages) {
      return agentRuntime.estimateMessagesTokens(messages);
    },

    subAgentUsages(messages) {
      return agentRuntime.subAgentUsages(messages);
    },

    securitySnapshot() {
      return agentRuntime.securitySnapshot();
    },

    executionPermissionRules(scope) {
      return agentRuntime.executionPermissionRules(scope);
    },

    executionProfile() {
      return agentRuntime.executionProfile();
    },

    get calibrationFactor() {
      return agentRuntime.calibrationFactor;
    },

    async dispose(reason = defaultDisposeReason) {
      // 透传底层运行体末窗 onWindowClose —— 每个会话经 assembleSession
      // 建 main runtime（首窗 onWindowOpen 已触发）,销毁须触发其末窗。
      await Promise.all([...activeRuns].map((close) => close()));
      await agentRuntime.dispose(reason);
    },
  };
}

/** Adapter for a runtime whose lifetime is exactly one durable assignment. */
export function createAssignmentRuntimeAdapter(
  sessionId: string,
  agentRuntime: AgentRuntime,
): SessionRuntime {
  return createOwnerRuntimeAdapter(
    sessionId,
    agentRuntime,
    "assignment-dispose",
  );
}
