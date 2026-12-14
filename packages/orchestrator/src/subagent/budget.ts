import { TokenEstimator } from "@zhixing-ai/core/context";
import { toToolSpec, type Message, type ToolDefinition } from "@zhixing-ai/core/types";

export const SUB_AGENT_CONTEXT_ERROR =
  "sub-task too large for reliable attention. Split the task into smaller, more focused sub-tasks.";

/** A conservative estimate can refuse a clearly oversized prompt. The engine
 * still enforces the actual, cache-inclusive input of every attempt. */
export function exceedsInitialContext(input: {
  systemPrompt: string;
  initialMessages: readonly Message[];
  childTools: readonly ToolDefinition[];
  riskMaxTokens: number;
}): boolean {
  if (!Number.isFinite(input.riskMaxTokens) || input.riskMaxTokens <= 0) return false;
  try {
    const estimator = new TokenEstimator();
    const estimated =
      estimator.estimateText(input.systemPrompt) +
      estimator.estimateMessages(input.initialMessages) +
      estimator.estimateTools(input.childTools.map(toToolSpec));
    return estimated > input.riskMaxTokens * 1.1;
  } catch {
    return false;
  }
}

export type SubAgentConfirmationPolicy = "inherit-or-deny";

/** The engine distinguishes model attempts, cumulative spend, wall time and
 * the input of a single attempt. An idle response is a separate interruption. */
export type BudgetExceededKind =
  | "max_turns"
  | "max_tokens"
  | "wall_clock"
  | "context_overflow";

export const CHILD_LIMIT_FAILURES = {
  max_turns: { type: "max_turns_exceeded", message: "sub-agent reached max turns budget" },
  max_tokens: { type: "max_tokens_exceeded", message: "sub-agent reached max tokens budget" },
  wall_clock: { type: "wall_clock_timeout", message: "sub-agent wall-clock timeout" },
  context_overflow: { type: "sub_agent_context_overflow", message: SUB_AGENT_CONTEXT_ERROR },
} as const;

export function childLimitKind(code?: string): BudgetExceededKind | undefined {
  switch (code) {
    case "step_limit_exceeded": return "max_turns";
    case "budget_exceeded": return "max_tokens";
    case "deadline_exceeded": return "wall_clock";
    case "context_overflow": return "context_overflow";
    default: return undefined;
  }
}

export interface SubAgentBudget {
  /** 子运行的工具步上限。 */
  maxTurns?: number;
  /**
   * 单子 agent 累计 token 软上限。
   * 触发时机:每次 LLM call 完成后检查,超则下一次 call 前停 (graceful,不 mid-call kill);
   * partial assistant 文本作为 finalAssistantText 返回。
   */
  maxTokens?: number;
  /** 子 LLM 流 idle 超时 (ms),走主模块 idle watchdog 协议 */
  llmIdleTimeoutMs?: number;
  /** 子运行总时限，单位毫秒。 */
  wallClockTimeoutMs?: number;
  /** confirmation 决策策略,缺省 "inherit-or-deny" */
  confirmationPolicy?: SubAgentConfirmationPolicy;
}

// ─── 默认值 ───

/** 子专注短链,主默认 100;子调研任务通常 < 10 turn 完成,20 是安全余量 */
export const DEFAULT_SUB_MAX_TURNS = 20;

/** 50K 软上限对应约 ~50 次 read+grep + 几次 LLM 思考,覆盖 95% 调研任务 */
export const DEFAULT_SUB_MAX_TOKENS = 50_000;

/** 与主模块 watchdog 默认一致 (60s),保持调试预期一致;子任务静默时长不应短于主 */
export const DEFAULT_SUB_IDLE_TIMEOUT_MS = 60_000;

/** 10 分钟兜底,长调研 (大文件 grep / 多步 web fetch) 也够用 */
export const DEFAULT_SUB_WALL_CLOCK_MS = 600_000;

/** 默认确认策略 —— 安全为先,broker 无 listener 时 fail-deny */
export const DEFAULT_SUB_CONFIRMATION_POLICY: SubAgentConfirmationPolicy =
  "inherit-or-deny";

// ─── resolver helper ───

/**
 * 把 SubAgentBudget (可能稀疏) 投影成全字段 Required<>,缺省字段填默认值。
 *
 * 每个子运行用 resolveSubAgentBudget(budget) 拿到的对象保证字段
 * 完备,内部代码不需要再写 `?? DEFAULT_*` 散落各处。
 */
export interface ResolvedSubAgentBudget {
  readonly maxTurns: number;
  readonly maxTokens: number;
  readonly llmIdleTimeoutMs: number;
  readonly wallClockTimeoutMs: number;
  readonly confirmationPolicy: SubAgentConfirmationPolicy;
}

export function resolveSubAgentBudget(
  budget: SubAgentBudget | undefined,
): ResolvedSubAgentBudget {
  return {
    maxTurns: budget?.maxTurns ?? DEFAULT_SUB_MAX_TURNS,
    maxTokens: budget?.maxTokens ?? DEFAULT_SUB_MAX_TOKENS,
    llmIdleTimeoutMs: budget?.llmIdleTimeoutMs ?? DEFAULT_SUB_IDLE_TIMEOUT_MS,
    wallClockTimeoutMs:
      budget?.wallClockTimeoutMs ?? DEFAULT_SUB_WALL_CLOCK_MS,
    confirmationPolicy:
      budget?.confirmationPolicy ?? DEFAULT_SUB_CONFIRMATION_POLICY,
  };
}
