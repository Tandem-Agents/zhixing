import {
  SecurityAuditor,
  type DurableToolExecutionAuthorizer,
  type SecurityMiddlewareResult,
  type SecurityPipeline,
  type SessionType,
  type RiskLevel,
} from "@zhixing-ai/core/security";
import type { AgentIdentity } from "@zhixing-ai/core/identity";
import { buildConfirmationRequest, requestConfirmationWithAbort } from "@zhixing-ai/core/confirmation";
import {
  type AgentEventMap,
  type ToolDefinition,
  type ToolExecutionContext,
  type ToolResult,
  type TurnContext,
} from "@zhixing-ai/core/types";
import {
  type ConfirmationDecision,
  type ConfirmationFallbackStrategy,
  type IConfirmationBroker,
} from "@zhixing-ai/core/confirmation";
import { type IEventBus } from "@zhixing-ai/core/events";
import type { KernelSecurityApprovalPort } from "../runtime/kernel-security-execution.js";
import { AISecuritySteward } from "./ai-steward.js";
import type { StewardOperation, StewardVerdict } from "./ai-steward.js";
import { runContextStorage } from "../runtime/run-context.js";
import { withLogRefs } from "@zhixing-ai/core/logging";


/** Display policy denials verbatim to the caller and the model. */
export class SecurityBlockError extends Error {
  readonly userFacing = true as const;

  constructor(
    message: string,
    public readonly toolName: string,
    public readonly reason: string,
  ) {
    super(message);
    this.name = "SecurityBlockError";
  }
}

type ExecuteToolFn = (
  tool: ToolDefinition,
  input: Record<string, unknown>,
  context: ToolExecutionContext,
) => Promise<ToolResult>;

export type OnBlockedFn = (
  toolName: string,
  input: Record<string, unknown>,
  result: SecurityMiddlewareResult,
) => void;

export type OnUserDeniedFn = (
  toolName: string,
  input: Record<string, unknown>,
  reason: string | undefined,
) => void;


export interface ToolSecurityOptions {
  readonly agentIdentity?: AgentIdentity;
  pipeline: SecurityPipeline;
  securityApproval: KernelSecurityApprovalPort;
  originalExecute: ExecuteToolFn;
  broker: IConfirmationBroker;
  sessionType?: SessionType;
  confirmationFallback?: ConfirmationFallbackStrategy;
  turnContext?: TurnContext;
  onBlocked?: OnBlockedFn;
  onUserDenied?: OnUserDeniedFn;
  eventBus?: IEventBus<AgentEventMap>;
  authorizeToolExecution?: DurableToolExecutionAuthorizer;
}

export interface PromptIdentity {
  readonly requestId: string;
  readonly requestedAtMs: number;
  readonly deadlineMs: number;
}

export interface ToolInspection {
  readonly needsConfirmation: boolean;
  /** The authority of an approval covers this policy and these arguments only. */
  readonly scope: string;
  confirm(ticket: PromptIdentity): Promise<ConfirmationDecision | "steward">;
  execute(context: ToolExecutionContext, onRefusal?: (cause: unknown) => never,
    authorizeEntry?: () => Promise<void | (() => void)>): Promise<ToolResult>;
}

export type ToolSecurity = ReturnType<typeof createToolSecurity>;

/** Inspect at admission and again when the engine reacquires the effect boundary.
 * Only the approval handler may wait for a person. Only execute spends capacity. */
export function createToolSecurity(opts: ToolSecurityOptions) {
  const {
    pipeline,
    securityApproval,
    originalExecute,
    broker,
    turnContext,
    onBlocked,
    onUserDenied,
    eventBus,
    authorizeToolExecution,
  } = opts;
  // run 级审计发射器——传入 eventBus 时启用，发射 pipeline 安全事件与管家三态裁决事件
  const auditor = eventBus ? new SecurityAuditor(eventBus) : null;
  const sessionType: SessionType =
    opts.sessionType ?? (process.stdin.isTTY ? "interactive" : "ci");
  const fallbackStrategy: ConfirmationFallbackStrategy =
    opts.confirmationFallback ?? "deny";
  const guard = pipeline.getExecutionGuard();
  const inspect = async (tool: ToolDefinition, input: Record<string, unknown>, context: ToolExecutionContext,
    audit = true): Promise<ToolInspection> => {
    const observation = runContextStorage.getStore();
    const refs = [
      ...(context.toolCallId ? [{ kind: "toolCall", id: context.toolCallId }] : []),
      ...(observation?.childTaskId ? [{ kind: "task", id: observation.childTaskId }] : []),
    ];
    const records = withLogRefs(observation?.logPorts?.kernel, refs);
    const assertCapability = () => {
      const ceiling = runContextStorage.getStore()?.toolExecutionCeiling;
      if (ceiling && !ceiling.permits(tool)) throw new SecurityBlockError("此受限运行只能使用获准的日志查询能力", tool.name, "运行能力上限不允许此工具");
    };
    assertCapability();
    const permissionRules = await authorizeToolExecution?.({
      toolName: tool.name,
      toolInput: input,
    });
    const augmentedContext: ToolExecutionContext = {
      ...context,
      processRecords: withLogRefs(observation?.logPorts?.process, refs),
      mcpRecords: withLogRefs(observation?.logPorts?.mcp, refs),
      turnId: turnContext?.turnId ?? context.turnId,
      emissionTarget: turnContext?.emissionTarget ?? context.emissionTarget,
      commitToUser: turnContext?.commitToUser
        ? (content) => turnContext.commitToUser!(content, { toolName: tool.name })
        : context.commitToUser,
      turnOrigin: turnContext?.turnOrigin ?? context.turnOrigin,
      // userIntent 沿 ToolExecutionContext 透传——子 agent（Task → runChildAgent →
      // loop-runner）的工具调用时管家仍按顶层用户意图研判，子 agent 不能借助
      // 自身收到的指令伪装意图来绕过管家
      userIntent: turnContext?.userIntent ?? context.userIntent,
      authorizeFileAccess: async ({ path: targetPath, access }) => {
        const fileRes = await pipeline.evaluateNormalizedFileAccess({
          toolName: tool.name,
          path: targetPath,
          access,
          workingDirectory: context.workingDirectory,
          ...(permissionRules === undefined ? {} : { permissionRules }),
        });
        if (!fileRes.allowed) {
          onBlocked?.(tool.name, { ...input, path: targetPath }, fileRes);
          throw new SecurityBlockError(
            `操作被阻止:${fileRes.reason ?? "安全策略拦截"}`,
            tool.name,
            fileRes.reason ?? "",
          );
        }
      },
    };

    const evalStart = performance.now();
    const result = await pipeline.evaluate(
      tool.name,
      input,
      augmentedContext.workingDirectory,
      { preview: true, permissionRules },
    );
    if (audit) {
    if (auditor) {
      await auditor.auditEvaluation({
        toolName: tool.name,
        toolInput: input,
        result,
        trust: pipeline.getTrust(),
        cwd: augmentedContext.workingDirectory,
        durationMs: performance.now() - evalStart,
      });
    }

    // 本次评价选出的持久用户规则记一次匹配（含随后被阻止或仍需确认的情形）。统计不改变
    // 授权结论；记录失败只留诊断，不阻断本次工具，也不当作统计完整
    const matchedRule = result.matchedPermissionRule;
    if (matchedRule && (matchedRule.scope === "context" || matchedRule.scope === "global") &&
      securityApproval.recordRuleHit) {
      await securityApproval.recordRuleHit({ ruleId: matchedRule.id, scope: matchedRule.scope }).catch((error: unknown) => {
        records?.record(() => ({ event: "permission", result: "failure", data: { tool: tool.name, phase: "rule-hit-not-recorded",
          error: error instanceof Error ? error.message : "规则匹配未记录" } }));
      });
    }
    }
    if (!result.allowed) {
      onBlocked?.(tool.name, input, result);
      throw new SecurityBlockError(
        `操作被阻止:${result.reason ?? "安全策略拦截"}`,
        tool.name,
        result.reason ?? "",
      );
    }

    const requiresExplicitConfirmation =
      tool.requiresExplicitConfirmation === true;
    const needsConfirmation =
      result.requiresConfirmation === true || requiresExplicitConfirmation;
    const scope = JSON.stringify([securityApproval.contextId, result.operationClass, result.decision?.riskLevel,
      result.decision?.matchedRules.map(r => [r.id, r.bypassImmune]), result.matchedPermissionRule?.id,
      result.resolvedPaths, requiresExplicitConfirmation]);
    return {
      needsConfirmation, scope,
      async confirm(ticket) {
        if (!needsConfirmation) throw new Error("A prompt requires a policy challenge");
      let confirmationDisplayInput = input;
      if (tool.prepareConfirmation) {
        const prep = await tool.prepareConfirmation(input, augmentedContext);
        if (prep.earlyReturn) {
          records?.record(() => ({
            event: "permission",
            result: "refused",
            data: { tool: tool.name, phase: "prepare-confirmation-early-return" },
          }));
          throw new SecurityBlockError(prep.earlyReturn.content, tool.name, "preflight");
        }
        if (prep.displayInput) {
          confirmationDisplayInput = prep.displayInput;
        }
      }
      const verdict = requiresExplicitConfirmation
        ? undefined
        : await consultSteward({
          deadlineMs: ticket.deadlineMs,
            result,
            context: augmentedContext,
            turnContext,
            toolName: tool.name,
            input,
          });
      if (verdict && auditor) {
        await auditor.auditStewardReview({
          toolName: tool.name,
          toolInput: input,
          decision: verdict.decision,
          reason: verdict.reason,
          confidence: verdict.confidence,
        });
      }
      if (verdict?.decision === "escalate") {
        onBlocked?.(tool.name, input, result);
        throw new SecurityBlockError(
          `操作被安全助理拦截：${verdict.reason}`,
          tool.name,
          verdict.reason,
        );
      }
        if (verdict?.decision !== "safe") {
          return handleBrokerPath({
            ticket, records,
          agentIdentity: opts.agentIdentity,
          broker,
          securityApproval,
          toolName: tool.name,
          input: confirmationDisplayInput,
          context: augmentedContext,
          result,
          sessionType,
          fallbackStrategy,
          onUserDenied,
          auditor,
          // needs-confirm 时管家给出了研判理由；未触发管家或管家没能完成判断时为 undefined（诊断原因已入审计）
          stewardReason: verdict && !verdict.unassessed ? verdict.reason : undefined,
          requiresExplicitConfirmation,
          confirmationDisplayContext: tool.confirmationDisplayContext,
        });
        }
        await recordTrustApproval({
          securityApproval,
          operation: { tool: tool.name, arguments: input },
          riskLevel: result.decision?.riskLevel ?? "medium",
          origin: "steward",
          bypassImmune: false,
          toolName: tool.name,
          toolInput: input,
          auditor,
        });
        return "steward";
      },
      async execute(live, onRefusal, authorizeEntry) {
        let entered = false;
        try {
          live.abortSignal?.throwIfAborted();
          return await originalExecute({
            ...tool,
            async call(args, ctx) {
              // A queued operation still belongs to the original assignment.
              const check = authorizeEntry && await authorizeEntry();
              if (!authorizeEntry && authorizeToolExecution) await authorizeToolExecution({ toolName: tool.name, toolInput: input });
              const invoke = () => {
                check?.();
                ctx.abortSignal?.throwIfAborted();
                assertCapability();
                guard.consume(tool.name);
                entered = true;
                records?.record(() => ({ event: "permission", result: "success", data: { tool: tool.name, phase: "admitted" } }));
                return tool.call(args, ctx);
              };
              return ctx.atStart ? ctx.atStart(invoke) : invoke();
            },
          }, input, { ...augmentedContext, ...live, authorizeFileAccess: augmentedContext.authorizeFileAccess });
        } catch (error) {
          if (!entered) onRefusal?.(error);
          throw error;
        }
      },
    };
  };
  return { inspect, limits: (tool: string) => guard.profile(tool) };
}

async function consultSteward(params: {
  deadlineMs: number;
  result: SecurityMiddlewareResult;
  context: ToolExecutionContext;
  turnContext: TurnContext | undefined;
  toolName: string;
  input: Record<string, unknown>;
}): Promise<StewardVerdict | undefined> {
  const { result, context, turnContext, toolName, input } = params;
  if (result.operationClass !== "external") return undefined;
  if (result.matchedPermissionRule) return undefined;
  if (result.decision?.matchedRules.some((r) => r.bypassImmune)) return undefined;
  const main = context.llm?.main;
  if (!main) return undefined;

  const operation: StewardOperation = { tool: toolName };
  if (result.resolvedPaths && result.resolvedPaths.length > 0) {
    operation.resolvedPaths = result.resolvedPaths;
  }
  const command = input["command"];
  if (typeof command === "string") operation.command = command;

  const steward = new AISecuritySteward(main);
  const remaining = params.deadlineMs - Date.now();
  if (remaining <= 0) throw new SecurityBlockError("审批已到期", toolName, "expired");
  const deadline = AbortSignal.timeout(Math.min(remaining, 2_147_483_647));
  const signal = context.abortSignal ? AbortSignal.any([context.abortSignal, deadline]) : deadline;
  try {
    return await steward.review({
    userIntent: turnContext?.userIntent,
    operation,
    trustLevel: result.trustLevel ?? "global",
    }, signal);
  } catch (error) {
    context.abortSignal?.throwIfAborted();
    if (deadline.aborted) throw new SecurityBlockError("审批已到期", toolName, "expired");
    throw error;
  }
}


async function handleBrokerPath(params: {
  readonly records: ReturnType<typeof withLogRefs>;
  readonly ticket: PromptIdentity;
  readonly agentIdentity?: AgentIdentity;
  broker: IConfirmationBroker;
  securityApproval: KernelSecurityApprovalPort;
  toolName: string;
  input: Record<string, unknown>;
  context: ToolExecutionContext;
  result: SecurityMiddlewareResult;
  sessionType: SessionType;
  fallbackStrategy: ConfirmationFallbackStrategy;
  onUserDenied?: OnUserDeniedFn;
  /** run 级审计发射器 —— 自动沉淀时发射 security:rule_sedimented */
  auditor: SecurityAuditor | null;
  /** AI 安全助理的研判理由 —— needs-confirm 经管家时透传给确认请求 */
  stewardReason?: string;
  /** 工具要求逐次拍板时,broker 决策只对本次调用生效。 */
  requiresExplicitConfirmation?: boolean;
  /** 工具定义时已知的同步展示上下文。 */
  confirmationDisplayContext?: ToolDefinition["confirmationDisplayContext"];
}): Promise<ConfirmationDecision> {
  const {
    broker,
    securityApproval,
    toolName,
    input,
    context,
    result,
    sessionType,
    fallbackStrategy,
    onUserDenied,
    auditor,
    stewardReason,
    requiresExplicitConfirmation,
    confirmationDisplayContext,
  } = params;

  const request = buildConfirmationRequest({
    id: params.ticket.requestId,
    now: params.ticket.requestedAtMs,
    timeoutMs: params.ticket.deadlineMs - params.ticket.requestedAtMs,
    agentIdentity: params.agentIdentity,
    toolName,
    input,
    workingDirectory: context.workingDirectory,
    result,
    contextId: securityApproval.contextId,
    sessionType,
    // 远程确认回程地址透传：AgentRuntime → ToolExecutionContext.turnOrigin
    //   → ConfirmationRequest.turnOrigin → Hub / Renderer / Bridge
    turnOrigin: context.turnOrigin,
    stewardReason,
    requiresExplicitConfirmation,
    ...(securityApproval.persistentApprovals ? {} : { persistentApprovals: false }),
    confirmationDisplayContext,
  });

  const decision = await requestConfirmationWithAbort(
    broker,
    request,
    context.abortSignal,
  );
  const expired = Date.now() >= params.ticket.deadlineMs;
  if (expired || decision.kind === "deny" || decision.kind === "cancelled" || decision.kind === "expired") {
    params.records?.record(() => ({ event: "permission", result: decision.kind === "cancelled" ? "cancelled" : "refused",
      data:{ tool:toolName, phase:"confirmation" } }));
  }
  if (expired) throw new SecurityBlockError("审批已过期", toolName, "expired");
  switch (decision.kind) {
    case "deny": {
      // `reason` 可选：
      //   - 有 reason → 自由文本拒绝（来自远程通道 / terminal 的"拒绝并说明原因"选项）
      //   - 无 reason → 结构化拒绝（词集匹配到拒绝词 / 用户直接点"拒绝"）
      // 两种都把 reason 原样作为 tool_result.content 回流到 LLM —— 让模型理解"为什么被拒绝"。
      const reason = decision.reason;
      const reasonText = reason
        ? `用户拒绝了这次工具调用。用户的反馈：${reason}。请根据该反馈调整方案。`
        : `用户拒绝了这次工具调用。`;
      // 通知 UI（主路径触发终端"用户拒绝"渲染；子 agent 路径不传 callback）
      onUserDenied?.(toolName, input, reason);
      throw new SecurityBlockError(
        reasonText,
        toolName,
        reason ?? "user declined",
      );
    }

    case "cancelled": {
      // 原因码只放结构化字段（第三个参数），文字给用户和模型看
      const label = cancelLabel(decision.cause);
      throw new SecurityBlockError(
        `确认${label}。`,
        toolName,
        decision.cause,
      );
    }

    case "expired":
      // 超时降级：
      //   - 要求本人逐次拍板的工具（requiresExplicitConfirmation）严禁超时自动放行
      //   - deny（默认）：严格拒绝
      //   - auto-approve-safe：observe / internal 放行（低风险工具）；
      //                       external / critical 仍然拒绝
      if (!requiresExplicitConfirmation && fallbackStrategy === "auto-approve-safe") {
        const opClass = result.operationClass;
        if (opClass === "observe" || opClass === "internal") {
          return { kind: "allow-once" };
        }
      }
      throw new SecurityBlockError(
        `确认超时：${toolName}`,
        toolName,
        "expired",
      );

    case "allow-once":
    case "allow-session":
    case "allow-context":
    case "allow-global":
      if (requiresExplicitConfirmation) {
        return decision;
      }
      await applyBrokerDecision({
        decision,
        requestId: request.id,
        securityApproval,
        toolName,
        input,
        riskLevel: result.decision?.riskLevel ?? "medium",
        bypassImmune:
          result.decision?.matchedRules.some((r) => r.bypassImmune) ?? false,
        auditor,
      });
      return decision;

    case "edit-then-allow":
      return decision;
  }
}

function cancelLabel(cause: string): string {
  switch (cause) {
    case "user-ctrl-c":
      return "被用户中断";
    case "user-ctrl-d":
      return "被用户退出";
    case "session-end":
      return "因会话结束被清场";
    case "aborted":
      return "已中止";
    case "backpressure":
      return "因队列过载被拒绝";
    default:
      return "被取消";
  }
}


async function recordTrustApproval(params: {
  securityApproval: KernelSecurityApprovalPort;
  operation: { readonly tool: string; readonly arguments: Readonly<Record<string, unknown>> };
  riskLevel: RiskLevel;
  origin: "user" | "steward";
  bypassImmune: boolean;
  toolName: string;
  toolInput: Record<string, unknown>;
  auditor: SecurityAuditor | null;
  requestId?: string;
}): Promise<void> {
  const {
    securityApproval,
    operation,
    riskLevel,
    origin,
    bypassImmune,
    toolName,
    toolInput,
    auditor,
    requestId,
  } = params;
  const outcome = await securityApproval.recordApproval({
    kind: "allow-once",
    operation,
    riskLevel,
    origin,
    bypassImmune,
    ...(requestId ? { requestId } : {}),
  });
  if (outcome.kind === "rule-sedimented" && auditor) {
    const context = outcome.rule.contextId;
    if (!context) {
      throw new TypeError("Sedimented Trust rule must be context-bound");
    }
    await auditor.auditRuleSedimented({
      toolName,
      toolInput,
      pattern: { ...outcome.rule.pattern },
      scope: "context",
      contextId: context,
      ruleId: outcome.rule.id,
      contributors: outcome.rule.contributors?.map((entry) => ({ ...entry })) ?? [],
    });
  }
}


async function applyBrokerDecision(params: {
  decision: Extract<
    ConfirmationDecision,
    {
      kind:
        | "allow-once"
        | "allow-session"
        | "allow-context"
        | "allow-global";
    }
  >;
  requestId: string;
  securityApproval: KernelSecurityApprovalPort;
  toolName: string;
  input: Record<string, unknown>;
  riskLevel: RiskLevel;
  bypassImmune: boolean;
  auditor: SecurityAuditor | null;
}): Promise<void> {
  const {
    decision,
    requestId,
    securityApproval,
    toolName,
    input,
    riskLevel,
    bypassImmune,
    auditor,
  } = params;

  switch (decision.kind) {
    case "allow-once":
      await recordTrustApproval({
        securityApproval,
        operation: { tool: toolName, arguments: input },
        riskLevel,
        origin: "user",
        bypassImmune,
        toolName,
        toolInput: input,
        auditor,
        requestId,
      });
      return;

    case "allow-session":
      await securityApproval.recordApproval({
        kind: "allow-session",
        pattern: decision.pattern,
      });
      return;

    case "allow-context":
    case "allow-global":
      // 显式持久批准的效果在决定生命周期上落地（接纳前失败已让决定回到待确认）；
      // 这里读取本请求的结果，没有耐久生命周期的运行由端口直接发布
      await securityApproval.recordApproval({
        kind: decision.kind,
        pattern: decision.pattern,
        requestId,
      });
      return;
  }
}
