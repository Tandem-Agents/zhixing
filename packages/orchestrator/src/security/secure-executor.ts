/**
 * 安全执行包装器
 *
 * 把 SecurityPipeline 接到 agent loop 的 executeTool 注入点。每次工具调用先
 * 走 `pipeline.evaluate()`,根据结果决定:
 *
 *   1. block → 通知 onBlocked,抛 SecurityBlockError
 *   2. requiresConfirmation → 走 broker:构造 ConfirmationRequest →
 *      broker.requestConfirmation → 翻译 decision
 *   3. allow → 调用原始 executeTool(应用 pipeline 计算的执行约束)
 *
 * UI 渲染通过可选回调注入(onBlocked / onUserDenied)——主 agent 路径(cli)
 * 注入终端渲染器;子 agent 路径不传,自动静默(子 agent 输出对用户不可见,
 * 失败信息由 tool_result 回流给父 LLM 处理)。
 */

import {
  SecurityAuditor,
  truncateOutput,
  wrapWithConstraints,
  type DurableToolExecutionAuthorizer,
  type ExecutionConstraints,
  type SecurityMiddlewareResult,
  type SecurityPipeline,
  type SessionType,
  type RiskLevel,
} from "@zhixing-ai/core/security";
import type { AgentIdentity } from "@zhixing-ai/core/identity";
import { buildConfirmationRequest } from "@zhixing-ai/core/confirmation";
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

// ─── 错误类型 ───

/**
 * 安全拦截错误 —— 用户拒绝、策略阻止、确认超时等场景都抛这个。
 *
 * 实现 `UserFacingError` 契约:`userFacing = true` 告知 core 的 tool-executor
 * 本错误的 `message` 已经是 user/model-friendly 的文本,不要再加
 * `"Tool execution failed: "` 前缀 —— 让用户的拒绝反馈原样回流到模型。
 *
 * 拒绝不是终点,是一次纠错。
 */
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
// ─── Executor type ───

type ExecuteToolFn = (
  tool: ToolDefinition,
  input: Record<string, unknown>,
  context: ToolExecutionContext,
) => Promise<ToolResult>;

// ─── UI 通知回调(渲染层注入,runtime 层不知 UI) ───

/**
 * 工具被 SecurityPipeline 阻止时的通知钩子。
 * cli 路径注入终端渲染器;子 agent 路径不传,静默处理。
 */
export type OnBlockedFn = (
  toolName: string,
  input: Record<string, unknown>,
  result: SecurityMiddlewareResult,
) => void;

/**
 * 用户在 confirmation 面板选择拒绝时的通知钩子。
 * cli 路径注入终端渲染器(显示"用户拒绝");子 agent 路径不传。
 */
export type OnUserDeniedFn = (
  toolName: string,
  input: Record<string, unknown>,
  reason: string | undefined,
) => void;

// ─── 构造器 ───

export interface SecureExecuteToolOptions {
  readonly agentIdentity?: AgentIdentity;
  pipeline: SecurityPipeline;
  /** Finite Security approval effect; product Trust remains outside the Kernel. */
  securityApproval: KernelSecurityApprovalPort;
  /** 原始 executeTool 实现(通常是 (tool, input, ctx) => tool.call(input, ctx)) */
  originalExecute: ExecuteToolFn;
  /**
   * Confirmation broker —— 必填。
   * 由 createAgentRuntime 构造并持久化于整个会话;主路径渲染器在 REPL 侧 attach,
   * 子 agent 路径用独立 broker(默认 failToDenyResolver,无 listener 自动 deny)。
   */
  broker: IConfirmationBroker;
  /**
   * 会话类型 —— 传入 ConfirmationRequest.sessionType。
   * 默认根据 stdin.isTTY 推断(ci / interactive)。
   */
  sessionType?: SessionType;
  /**
   * 确认请求超时后的降级策略。
   * - `deny`(默认):按拒绝处理
   * - `auto-approve-safe`:observe / internal 放行,external / critical 拒绝
   */
  confirmationFallback?: ConfirmationFallbackStrategy;
  /**
   * 当前 turn 的上下文 —— 由调用方从 KernelRunEnvelope.identity.turnContext 透传。
   *
   * 包装函数入口会把其中的 `turnId` / `emissionTarget` / `commitToUser` /
   * `turnOrigin` 一次性展开到 ToolExecutionContext,保证:
   *   1. `pipeline.evaluate` 能感知 turn 层元信息
   *   2. `handleBrokerPath` 把 `turnOrigin` 填入 ConfirmationRequest
   *      (远程确认的回程地址由此打通)
   *   3. `tool.call` 也能读到这些字段(commitToUser 等)
   *
   * REPL / 一次性命令下为 undefined —— 所有字段退化为 undefined。
   */
  turnContext?: TurnContext;
  /** 工具被策略阻止时的 UI 通知;不传则静默 */
  onBlocked?: OnBlockedFn;
  /** 用户在 confirmation 面板选择拒绝时的 UI 通知;不传则静默 */
  onUserDenied?: OnUserDeniedFn;
  /**
   * Per-run 事件总线 —— 启用安全审计事件发射。
   * 传入则 secure-executor 构造 SecurityAuditor，将 pipeline 决策评估与管家
   * 三态裁决发射成统一的 security:* 事件流；不传则不发射（向后兼容）。
   */
  eventBus?: IEventBus<AgentEventMap>;
  /** Durable execution authority; failure prevents policy evaluation and tool effects. */
  authorizeToolExecution?: DurableToolExecutionAuthorizer;
}

export function createSecureExecuteTool(
  opts: SecureExecuteToolOptions,
): ExecuteToolFn {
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

  return async (tool, input, context) => {
    const observation = runContextStorage.getStore();
    const refs = [
      ...(context.toolCallId ? [{ kind: "toolCall", id: context.toolCallId }] : []),
      ...(observation?.childTaskId ? [{ kind: "task", id: observation.childTaskId }] : []),
    ];
    const records = withLogRefs(observation?.logPorts?.kernel, refs);
    let confirmation: string | undefined;
    try {
    const assertCapability = () => {
      const ceiling = runContextStorage.getStore()?.toolExecutionCeiling;
      if (ceiling && !ceiling.permits(tool)) throw new SecurityBlockError("此受限运行只能使用获准的日志查询能力", tool.name, "运行能力上限不允许此工具");
    };
    assertCapability();
    const permissionRules = await authorizeToolExecution?.({
      toolName: tool.name,
      toolInput: input,
    });
    // ── 入口就把 turn-level 字段展开到 context ──
    //
    // 为什么在这里展开而不是在 originalExecute 里:
    //   handleBrokerPath 在 originalExecute 之前触发;pipeline.evaluate 也早于它。
    //   如果只在 originalExecute 里展开,`context.turnOrigin` 在 handleBrokerPath
    //   看来是 undefined → ConfirmationRequest.turnOrigin 缺失 → 远程确认消息
    //   找不到 target。
    // 统一在入口展开后,pipeline.evaluate / handleBrokerPath / 工具调用 三者
    // 共享同一增强 context,turnOrigin 透传路径贯通。
    //
    // 设计意图(forward-compat):`...context` spread 是有意的"包装器透传" ——
    // 把所有上游字段(含未来可能新增的 ctx.llm / ctx.tools 等)原样保留下去,
    // 仅显式覆盖 turn-level 字段。如果改成显式列字段,每加一个新 ToolExecutionContext
    // 字段都需要在此处补一行透传,极易遗漏导致工具收到的 ctx 字段悄悄丢失。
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
      permissionRules === undefined ? {} : { permissionRules },
    );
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

    // 1. block → 通知 UI 并抛错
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

    // 2. 需要确认 —— 灰色 external 可先经 AI 安全管家研判;逐次拍板工具必须直达 broker
    if (needsConfirmation) {
      let confirmationDisplayInput = input;
      if (tool.prepareConfirmation) {
        const prep = await tool.prepareConfirmation(input, augmentedContext);
        if (prep.earlyReturn) {
          records?.record(() => ({
            event: "permission",
            result: "refused",
            data: { tool: tool.name, phase: "prepare-confirmation-early-return" },
          }));
          return prep.earlyReturn;
        }
        if (prep.displayInput) {
          confirmationDisplayInput = prep.displayInput;
        }
      }
      const verdict = requiresExplicitConfirmation
        ? undefined
        : await consultSteward({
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
        // needs-confirm / 未触发管家 → broker（非交互由其 fail-to-deny 兜底）
        await handleBrokerPath({
          observeDecision: (kind) => { confirmation = kind; },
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
      } else {
        // 管家放行 → 喂信任沉淀（累计达阈值后免管家），跳过 broker、落到下方执行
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
      }
    }

    // 3. 执行实际工具 —— 应用 pipeline 计算的执行约束
    // Policy evaluation or user confirmation may outlive the lease; fence again
    // at the actual side-effect boundary instead of trusting the earlier snapshot load.
    await authorizeToolExecution?.({
      toolName: tool.name,
      toolInput: input,
    });
    assertCapability();
    records?.record(() => ({ event: "permission", result: "success", data: { tool: tool.name, phase: "admitted", decision: confirmation ?? "policy" } }));
    return runWithConstraints({
      tool,
      input,
      context: augmentedContext,
      constraints: result.executionConstraints,
      originalExecute,
    });
    } catch (error) {
      records?.record(() => ({ event: "permission", result: confirmation === "cancelled" || context.abortSignal?.aborted ? "cancelled" : "refused", data: { tool: tool.name, phase: "not-admitted", decision: confirmation, error: error instanceof Error ? error.message : "权限准入未完成" } }));
      throw error;
    }
  };
}

// ─── AI 安全管家路径 ───

/**
 * 灰色 external 操作交 AI 安全管家研判。仅 "external + 无用户规则 + 无 bypassImmune
 * 命中 + 有 LLM" 才触发；critical / bypassImmune / 无 LLM 返回 undefined → 走 broker。
 */
async function consultSteward(params: {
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
  return steward.review({
    userIntent: turnContext?.userIntent,
    operation,
    trustLevel: result.trustLevel ?? "global",
  });
}

// ─── Broker 路径 ───

async function handleBrokerPath(params: {
  readonly observeDecision?: (kind: string) => void;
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
}): Promise<void> {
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
  params.observeDecision?.(decision.kind);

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
          return; // 放行，调用方继续执行工具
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
        return;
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
      return;

    case "edit-then-allow":
      throw new SecurityBlockError(
        `edit-then-allow 尚未实现`,
        toolName,
        "not-implemented",
      );
  }
}

async function requestConfirmationWithAbort(
  broker: IConfirmationBroker,
  request: ReturnType<typeof buildConfirmationRequest>,
  signal: AbortSignal | undefined,
): Promise<ConfirmationDecision> {
  const pending = broker.requestConfirmation(request);
  if (!signal) return pending;

  if (signal.aborted) {
    broker.cancel(request.id, "aborted");
    return { kind: "cancelled", cause: "aborted" };
  }

  const onAbort = () => {
    broker.cancel(request.id, "aborted");
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await pending;
  } finally {
    signal.removeEventListener("abort", onAbort);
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

// ─── 应用执行约束 ───

interface RunWithConstraintsParams {
  tool: ToolDefinition;
  input: Record<string, unknown>;
  context: ToolExecutionContext;
  constraints?: ExecutionConstraints;
  originalExecute: ExecuteToolFn;
}

async function runWithConstraints(
  params: RunWithConstraintsParams,
): Promise<ToolResult> {
  const { tool, input, context, constraints, originalExecute } = params;

  if (!constraints) {
    return originalExecute(tool, input, context);
  }

  // 用 wrapWithConstraints 应用 timeout(即使工具不配合 abort 也能强制超时)
  // 同时合并 pipeline 的 abort signal 与调用方已有的 signal
  const rawResult = await wrapWithConstraints(async (pipelineSignal) => {
    const combinedSignal = combineSignals(pipelineSignal, context.abortSignal);
    return originalExecute(tool, input, {
      ...context,
      abortSignal: combinedSignal,
    });
  }, constraints);

  // 输出超出限制时截断 + 追加提示
  if (typeof rawResult.content === "string") {
    const truncated = truncateOutput(rawResult.content, constraints.maxOutputBytes);
    if (truncated.truncated) {
      return {
        ...rawResult,
        content:
          truncated.content +
          `\n\n[输出被截断: 原始 ${formatBytes(truncated.originalBytes)}, 截断到 ${formatBytes(constraints.maxOutputBytes)}]`,
      };
    }
  }

  return rawResult;
}

/**
 * 合并多个 AbortSignal —— 任一触发则结果信号触发。
 * Node 20.3+ 有原生 AbortSignal.any,此处兼容旧 Node。
 */
function combineSignals(
  ...signals: (AbortSignal | undefined)[]
): AbortSignal {
  const valid = signals.filter((s): s is AbortSignal => s !== undefined);
  if (valid.length === 0) return new AbortController().signal;
  if (valid.length === 1) return valid[0]!;

  // 优先使用原生实现
  const native = (AbortSignal as unknown as { any?: (s: AbortSignal[]) => AbortSignal }).any;
  if (typeof native === "function") return native(valid);

  // fallback:手动转发
  const controller = new AbortController();
  for (const sig of valid) {
    if (sig.aborted) {
      controller.abort();
      return controller.signal;
    }
    sig.addEventListener("abort", () => controller.abort(), { once: true });
  }
  return controller.signal;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

// ─── 信任沉淀 ───

/**
 * 把一次放行喂给信任机制：累计达阈值则自动沉淀为持久 allow 规则（contributors 完整
 * 时间线 + scope=context 绑当前上下文，可在 /trust 面板撤销）。
 *
 * bypassImmune 永不沉淀（禁区底线）；critical 由领域阈值 -1 自动排除。
 *
 * 沉淀产出规则的 contextId 由 pipeline 当前上下文决定（PermissionContextId
 * discriminated union），永远非空。global 规则**不**由自动沉淀产出 —— 仅在用户
 * confirm 弹窗显式选 allow-global 时建立。
 */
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

// ─── Broker decision 的副作用 ───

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
