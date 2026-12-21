import {
  createInterruptController,
  type AbortReason,
  type WatchdogPolicy,
} from "@zhixing-ai/core/interrupt";
import {
  type AgentErrorType,
  type AgentEventMap,
  type LLMProvider,
  type LLMRoles,
  type Message,
  type ResolvedRoleThinking,
  type ThinkingConfig,
  type TokenUsage,
  type ToolDefinition,
  type AgentResult,
} from "@zhixing-ai/core/types";
import { type EventBus } from "@zhixing-ai/core/events";
import { type IConfirmationBroker } from "@zhixing-ai/core/confirmation";
import { type SecurityPipeline } from "@zhixing-ai/core/security";
import type { KernelSecurityApprovalPort } from "../runtime/kernel-security-execution.js";
import { createToolSecurity } from "../security/secure-executor.js";
import type { DurableToolExecutionAuthorizer, RunContext } from "../runtime/run-context.js";
import { governToolExecution } from "../runtime/governed-agent-runtime.js";
import type { RuntimeExecution } from "../runtime/invocation.js";
import { childLimitKind, type BudgetExceededKind } from "./budget.js";
export interface ChildOutcome {
  messages: Message[];
  usage: TokenUsage;
  budgetExceededKind?: BudgetExceededKind;
  toolUseCount: number;
  reason: AgentResult["reason"];
  abortReason?: AbortReason;
  error?: { type: AgentErrorType; message: string };
}
export type ChildModelSettings = Pick<import("../runtime/invocation.js").RuntimeInvocation,
  "contextWindow" | "maxOutputTokens" | "prepareModelRequest">;

export interface ChildRequest {
  modelSettings?: ChildModelSettings;
  metering?: RunContext["modelCallMetering"];
  readonly execution: RuntimeExecution;
  systemPrompt: string;
  messages: Message[];
  tools: readonly ToolDefinition[];
  provider: LLMProvider;
  model: string;
  loopThinking?: ThinkingConfig;
  roleThinking?: ResolvedRoleThinking;
  llmRoles: LLMRoles;
  securityPipeline: SecurityPipeline;
  securityApproval: KernelSecurityApprovalPort;
  readonly agentIdentity?: import("@zhixing-ai/core/identity").AgentIdentity;
  confirmationBroker: IConfirmationBroker;
  eventBus: EventBus<AgentEventMap>;
  parentSignal: AbortSignal;
  maxTurns: number;
  maxTokens: number;
  riskMaxTokens: number;
  watchdog: WatchdogPolicy;
  wallClockTimeoutMs: number;
  workingDirectory?: string;
  userIntent?: string;
  authorizeToolExecution?: DurableToolExecutionAuthorizer;
  orchestrationCapacity?: RunContext["orchestrationCapacity"];
  exemptSubAgentTaskMessageIndex?: number;
}

/** The caller owns branch identity, permissions and the existing reservation. */
export async function executeChild(opts: ChildRequest): Promise<ChildOutcome> {
  const invoke: import("../security/secure-executor.js").ToolSecurityOptions["originalExecute"] = (
    tool,
    args,
    ctx,
  ) => tool.call(args, ctx);
  const security = createToolSecurity({
    pipeline: opts.securityPipeline,
    agentIdentity: opts.agentIdentity,
    securityApproval: opts.securityApproval,
    broker: opts.confirmationBroker,
    sessionType: "ci",
    eventBus: opts.eventBus,
    authorizeToolExecution: opts.authorizeToolExecution,
    turnContext: { userIntent: opts.userIntent },
    originalExecute: opts.orchestrationCapacity
      ? governToolExecution(invoke, {
          ...opts.orchestrationCapacity,
          serviceClass: "workload-orchestration",
        })
      : invoke,
  });
  using child = createInterruptController({ parent: opts.parentSignal });
  const out = await opts.execution.run({
    envelope: {
      modelInput: { messages: opts.messages },
      identity: { turnIndex: 0 },
      control: { abortSignal: child.signal, watchdog: opts.watchdog, modelCallResourceMeter: opts.metering?.meter },
      correctness: { authorizeToolExecution: opts.authorizeToolExecution },
      observation: {},
    },
    provider: opts.provider,
    model: opts.model,
    thinking: opts.loopThinking,
    ...opts.modelSettings,
    maxTurns: opts.maxTurns,
    maxRetries: 0,
    maxTokens: opts.maxTokens,
    attention: opts.riskMaxTokens,
    deadlineMs: opts.wallClockTimeoutMs,
    exemptTaskIndex: opts.exemptSubAgentTaskMessageIndex,
    tools: opts.tools,
    messages: opts.messages,
    systemPrompt: () => opts.systemPrompt,
    eventBus: opts.eventBus,
    security,
    toolContext: {
      workingDirectory: opts.workingDirectory ?? process.cwd(),
      llm: opts.llmRoles,
      roleThinking: opts.roleThinking,
      abortSignal: child.signal,
    },
  });
  const result = out.agentResult;
  const kind = result.reason === "error" ? childLimitKind(out.engineTerminal?.code) : undefined;
  const limit = kind && kind !== "max_turns" ? kind : null;
  const reason = limit ? "aborted" : result.reason;
  const origin =
    limit === "max_tokens"
      ? "subagent-max-tokens-exceeded"
      : limit === "wall_clock"
        ? "subagent-wall-clock-timeout"
        : "subagent-context-overflow";
  return {
    messages: [...opts.messages, ...out.newMessages],
    usage: result.usage,
    toolUseCount: out.engineTerminal?.toolCalls ?? 0,
    reason,
    budgetExceededKind: deriveBudgetExceededKind(reason, limit),
    abortReason: limit
      ? { kind: "external", origin }
      : result.reason === "aborted"
        ? result.abortReason
        : undefined,
    error:
      !limit && result.reason === "error"
        ? { type: result.error.type, message: result.error.message }
        : undefined,
  };
}

export function deriveBudgetExceededKind(
  reason: AgentResult["reason"],
  abortBudgetKind: "max_tokens" | "wall_clock" | "context_overflow" | null,
): BudgetExceededKind | undefined {
  if (reason === "max_turns") return "max_turns";
  if (reason === "aborted" && abortBudgetKind !== null) return abortBudgetKind;
  return undefined;
}
