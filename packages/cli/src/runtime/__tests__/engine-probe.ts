import { createEventBus, type IEventBus } from "@zhixing-ai/core/events";
import { createInterruptController, type WatchdogPolicy } from "@zhixing-ai/core/interrupt";
import {
  type AgentEventMap,
  type AgentResult,
  type AgentYield,
  type Message,
  type ToolDefinition,
  type ChatRequest,
  type LLMProvider,
  type LLMRoles,
  type ModelInputCapabilities,
  type RunInputPort,
  type ResolvedRoleThinking,
  type ThinkingConfig,
  type ToolExecutionContext,
  type ToolResult,
  type ToolSideEffectObserver,
  copyProviderMetadata,
  resolveModelInputCapabilities,
  toToolSpec,
} from "@zhixing-ai/core/types";
import {
  createModelWindow,
  createAppendOnlyTurnContextState,
  type ModelWindowOptions as View,
} from "@zhixing-ai/core/context";
import { projectAgentResultToKernelTerminal, type AgentRuntime } from "@zhixing-ai/orchestrator/runtime";
import { createOwnerRuntimeAdapter } from "@zhixing-ai/runtime-host/session-adapter";
import { bindHostExecution } from "../engine-adapters.js";

export function gate<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(ready => { resolve = ready; });
  return { promise, resolve };
}

export interface Probe {
  report?: (run: import("@zhixing-ai/core/types").RunResult) => void;
  provider: LLMProvider;
  model: string;
  messages: readonly Message[];
  tools?: readonly ToolDefinition[];
  workingDirectory?: string;
  eventBus?: IEventBus<AgentEventMap>;
  parentSignal?: AbortSignal;
  abortSignal?: AbortSignal;
  maxTurns?: number;
  maxRetries?: number;
  maxTokens?: number;
  contextWindow?: number;
  deadlineMs?: number;
  thinking?: ThinkingConfig;
  inputCapabilities?: ModelInputCapabilities;
  inputPort?: RunInputPort;
  systemPrompt?: string;
  getSystemPrompt?: () => string;
  getMessagePrefix?: () => readonly Message[];
  conversationId?: string;
  windowLifecycle?: View["lifecycle"];
  tokenEstimator?: View["estimator"];
  turnContextInjector?: View["injector"];
  prefixProjectionState?: View["prefixState"];
  segmentManager?: View["segmentManager"];
  watchdog?: WatchdogPolicy;
  toolSideEffectObserver?: ToolSideEffectObserver;
  enabledExclusiveControls?: Set<string>;
  roleThinking?: ResolvedRoleThinking;
  llmRoles?: LLMRoles;
  deps?: {
    callLLM?: (request: ChatRequest) => ReturnType<LLMProvider["chat"]>;
    executeTool?: (
      tool: ToolDefinition,
      args: Record<string, unknown>,
      context: ToolExecutionContext,
    ) => Promise<ToolResult>;
  };
}

/** Convert synthetic provider inputs to the production composition. No step, retry or scheduling logic. */
export async function* openSession(params: Probe): AsyncGenerator<AgentYield, AgentResult> {
  const execution = bindHostExecution();
  const source = params.provider;
  const provider: LLMProvider = {
    id: source.id,
    models: source.models ?? [],
    ...copyProviderMetadata(source),
    ...(!source.protocol && {
      protocol: "openai-compatible" as const,
      sourceConnectionId: source.id,
      sourceOriginKey: "openai-compatible@local",
    }),
    chat: params.deps?.callLLM ?? source.chat.bind(source),
  };
  const messages = params.messages;
  const tools = (params.tools ?? []).map((tool) => ({
    ...tool,
    ...(params.deps?.executeTool
      ? {
          call: (args: Record<string, unknown>, ctx: ToolExecutionContext) =>
            params.deps!.executeTool!(tool, args, ctx),
        }
      : {}),
  }));
  const systemPrompt = params.getSystemPrompt ?? (() => params.systemPrompt ?? "");
  const signal = params.parentSignal;
  const eventBus = params.eventBus ?? createEventBus<AgentEventMap>({ lineage: "main" });
  const runtime = {
    async run(envelope) {
      const window = createModelWindow({
        messages,
        eventBus,
        prefixState:
          params.prefixProjectionState ??
          (source.appendOnlyTurnContext ? createAppendOnlyTurnContextState(messages) : undefined),
        lifecycle: params.windowLifecycle,
        segmentManager: params.segmentManager,
        conversationId: params.conversationId,
        abortSignal: envelope.control.abortSignal,
        systemPrompt,
        tools: tools.map(toToolSpec),
        estimator: params.tokenEstimator,
        injector: params.turnContextInjector,
        prefix: params.getMessagePrefix,
      });
      const out = await execution.run({
        ...window,
        envelope: {
          ...envelope,
          control: {
            ...envelope.control,
            watchdog: params.watchdog,
            abortSignal: params.abortSignal
              ? createInterruptController({
                  externalSignals: [params.abortSignal, envelope.control.abortSignal!],
                }).signal
              : envelope.control.abortSignal,
          },
        },
        provider,
        model: params.model,
        thinking: params.thinking,
        systemPrompt,
        tools,
        messages,
        eventBus,
        inputCapabilities:
          params.inputCapabilities ??
          resolveModelInputCapabilities({ model: params.model, providerModels: provider.models }),
        maxTurns: params.maxTurns,
        maxRetries: params.maxRetries ?? 0,
        maxOutputTokens: params.maxTokens,
        contextWindow: params.contextWindow, deadlineMs: params.deadlineMs,
        toolContext: {
          workingDirectory: params.workingDirectory ?? process.cwd(),
          llm: params.llmRoles,
          roleThinking: params.roleThinking,
        },
      });
      return { terminal: projectAgentResultToKernelTerminal(out.agentResult), artifacts: out };
    },
    async dispose() {},
  } as Pick<AgentRuntime, "run" | "dispose">;
  const session = createOwnerRuntimeAdapter(params.conversationId ?? "test", runtime as AgentRuntime);
  try {
    const result = yield* session.run(messages, {
      inputPort: params.inputPort,
      toolSideEffectObserver: params.toolSideEffectObserver,
      abortSignal: signal,
      ...(params.enabledExclusiveControls && {
        turnContext: {
          turnId: "one",
          turnOrigin: {
            channel: "rpc",
            triggeredBy: "owner",
            enabledControls: [...params.enabledExclusiveControls],
          },
        },
      }),
    });
    params.report?.(result);
    return result.agentResult;
  } finally {
    await session.dispose();
  }
}

export async function exerciseSession(params: Probe) {
  const stream = openSession(params);
  const yields: AgentYield[] = [];
  for (;;) {
    const next = await stream.next();
    if (next.done) return { result: next.value, yields };
    yields.push(next.value);
  }
}
