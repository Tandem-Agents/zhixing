import { createHash } from "node:crypto";
import type { BoundaryCrossing } from "@zhixing-ai/core/security";
import { conversationLogScope, restrictLogQueryTools } from "@zhixing-ai/core/logging/application";
import {
  getTotalInputTokens, userMessage,
  type JsonSchema, type SubAgentResultPresentationArtifact, type ToolDefinition, type ToolResult,
} from "@zhixing-ai/core/types";
import { createEventBus } from "@zhixing-ai/core/events";
import { formatAbortReasonForLLM } from "../subagent/abort-format.js";
import type { ChildAgentResult } from "../subagent/factory.js";
import { deriveChildLineage } from "../subagent/lineage.js";
import { CHILD_LIMIT_FAILURES, childLimitKind, exceedsInitialContext, resolveSubAgentBudget, SUB_AGENT_CONTEXT_ERROR } from "../subagent/budget.js";
import { subAgentProfile } from "../profile/default-profiles.js";
import { buildSystemPrompt, SUB_AGENT_SEGMENTS } from "../runtime/system-prompt.js";
import { runContextStorage, type RunContext } from "../runtime/run-context.js";


export const TASK_TOOL_CAPABILITY_DESCRIPTOR = {
  name: "Task",
  authorityWrite: true,
} as const;

export interface TaskToolEnv {
  readonly workspace: string | null;
  readonly workspaceSource?: string;
  readonly globalConfigPath?: string;
  readonly delegationInstructions?: string;
  readonly childToolNames: readonly string[];
  readonly subAgentSkillIndex?: string | null;
  readonly riskMaxTokens: number;
}


export const TASK_DESCRIPTION_MAX_CHARS = 160;
export const TASK_ERROR_REASON_MAX_CHARS = 2_000;
export const TASK_RESULT_TEXT_MAX_CHARS = 20_000;

/**
 * Task 输入仅接收描述、任务和可选的日志权限收窄，不接受身份或范围自报。
 *
 * 不加 `subagent_type`:v1 单一子 role,无 researcher/critic 等具体角色,
 * 让 LLM 不必学习这字段;v2+ 引入 RoleTask 时再扩(`oneOf` 拆字段或 enum 加白名单)。
 *
 * 不加 `model` / `run_in_background` / `isolation` / `cwd`:
 *   - model:子复用父 model
 *   - run_in_background:走独立 background 工具(后续 step 引入)
 *   - isolation:不做 worktree / remote
 *   - cwd:子共享父工作目录
 */
export const TASK_INPUT_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    logOnly: { type: "boolean", description: "仅查当前会话的运行日志；子任务不获得文件、代码或外部工具权限。需要真实会话上下文。" },
    description: {
      type: "string",
      description: "A short (3-5 word) summary of the task, shown in status bar.",
      maxLength: TASK_DESCRIPTION_MAX_CHARS,
    },
    prompt: {
      type: "string",
      description:
        "Detailed task for the sub-agent. This is the only place the task is described — do not repeat it in any other field.",
    },
  },
  required: ["description", "prompt"],
  additionalProperties: false,
};

/**
 * Task 工具的 SecurityPipeline 边界声明 —— 让 BoundaryImpactClassifier
 * 把 Task 分类为 internal(进程内副作用)而非 critical(默认 fail-closed)。
 *
 * 语义解释:派 Task = 派生子 agent 在同进程内跑 LLM + 工具,本身不直接触发
 * 外部副作用(子 agent 内部具体工具的 boundary 由子工具自己声明并被
 * SecurityPipeline 独立评估)。
 *
 * 不声明的代价:工具未声明 boundaries 会被分类为 critical → 每次 Task 调用
 * 都触发 confirmation,UX 极差(还会被子 agent 的 fail-to-deny resolver 直接拒)。
 */
export const TASK_TOOL_BOUNDARIES: readonly BoundaryCrossing[] = [
  // dynamic: false —— Task 每次调用都派生子 agent,边界确定性触发,
  // 不需要运行时解析(对比 BashTool 的 filesystem.write 需要解析命令才知道)
  { boundaryType: "process", access: "exec", dynamic: false },
];

/**
 * Task 工具给 LLM 的描述文本。
 *
 * 写作哲学:
 *   - When to use / When NOT to use 对称给出,让 LLM 学习决策边界
 *   - 显式声明并发上限(3)与递归禁令(子不能再派子)
 *   - 失败处理强制约定 —— LLM 必须在 final response 中暴露 Task 失败,不可静默吞掉
 *   - 输出协议:tool_result.content 是 sub final text,主 agent 需自己综合形成对用户的回答
 */
const LOCAL_CHILD_TOOL_DISPLAY = {
  read: "Read",
  glob: "Glob",
  grep: "Grep",
} as const;

function localChildToolNames(childToolNames: readonly string[]): Array<keyof typeof LOCAL_CHILD_TOOL_DISPLAY> {
  return childToolNames.filter((name): name is keyof typeof LOCAL_CHILD_TOOL_DISPLAY =>
    Object.prototype.hasOwnProperty.call(LOCAL_CHILD_TOOL_DISPLAY, name),
  );
}

function formatToolList(names: readonly (keyof typeof LOCAL_CHILD_TOOL_DISPLAY)[]): string {
  return names.map((name) => LOCAL_CHILD_TOOL_DISPLAY[name]).join("/");
}

export function buildTaskToolPrompt(childToolNames: readonly string[]): string {
  const availableTools = childToolNames.length > 0
    ? childToolNames.join(", ")
    : "none";
  const localTools = localChildToolNames(childToolNames);
  const hasLocalTools = localTools.length > 0;
  const hasWebFetch = childToolNames.includes("web_fetch");
  const localLabel = hasLocalTools ? formatToolList(localTools) : "";
  const whenToUse = [
    hasLocalTools
      ? `- Researching project content across multiple ${localLabel} rounds — intermediate results stay in the sub-agent's context.`
      : null,
    hasWebFetch
      ? `- Fetching and reading a URL or known web page${hasLocalTools ? ", combined with local reading" : ""}.`
      : null,
    "- Comparing alternatives (A vs B vs C) — dispatch parallel Tasks, then synthesize.",
    "- Multi-perspective analysis (e.g. security / performance / readability review) — dispatch parallel Tasks with different prompts.",
  ].filter((line): line is string => line !== null);
  const whenNotToUse = [
    hasLocalTools
      ? `- Single-file ${localLabel} — use those tools directly. Task is overhead.`
      : null,
    "- Simple yes/no factual questions — answer directly.",
    "- When the user asked something that needs your direct response — sub-agent output is internal, you must still synthesize and respond.",
  ].filter((line): line is string => line !== null);

  return `Launch a sub-agent to perform a research-style sub-task with isolated context.

Available sub-agent tools: ${availableTools}.

When to use:
${whenToUse.join("\n")}

When NOT to use:
${whenNotToUse.join("\n")}

Concurrency: You may launch up to 3 Tasks in a single turn. They run in parallel.

Recursion: Sub-agents do not have access to the Task tool — they cannot dispatch further sub-agents.

Failure handling: If a Task fails, you will receive a tool_result with \`is_error: true\`. You MUST acknowledge the failure in your final response (e.g. "Task#X failed; the following is based on other sources") — do not pretend it succeeded or omit it silently.

Output format: The sub-agent's final response is returned as the tool_result content. Use it to inform your synthesis. The user does not see the sub-agent's intermediate steps.

Each Task is stateless — you cannot send follow-up messages to a running Task.`;
}

export const TASK_TOOL_PROMPT = buildTaskToolPrompt(["read", "glob", "grep", "web_fetch"]);

const TASK_MAX_CALLS_PER_TURN = 3;

// ─── 三态格式化(纯函数) ───

/**
 * 把 ChildAgentResult 折成给主 LLM 的 ToolResult。
 *
 * 三态映射:
 *   - completed: content = finalText + <usage> trailer; isError 省略(默认 false)
 *   - failed:    content = "[Task \"<desc>\" failed: <msg>]" + (partial?) + <usage>; isError = true
 *   - aborted:   content = "[Task \"<desc>\" aborted: <reason>]" + (partial?) + <usage>; isError = true
 *
 * 设计取舍:
 *   - <usage> trailer 用 XML-like 标签而非 JSON —— LLM 解析 inline 标签更稳,
 *     且对 token 预算更友好(JSON 引号 / braces 都是 token)
 *   - sub_id 截断到前 6 字符(完整 UUID 36 字符占用过多 token,前缀已足够审计追溯)
 *   - partial 仅在 failed/aborted 才拼接 —— completed 时 finalText 即完整答案,
 *     重复出现的"中段输出"反而污染上下文
 *   - failed/aborted 文本保持稳定英文前缀，便于主 LLM 理解失败边界
 */
export function formatChildResultAsToolResult(
  result: ChildAgentResult,
  description: string,
  toolCallId = "unknown",
): ToolResult {
  const usageTag = formatUsageTag(result);
  const boundedDescription = boundTaskDescription(description);
  const errorOrAbortReason = resultErrorOrAbortReason(result);
  const presentation = buildSubAgentPresentation(
    result,
    boundedDescription,
    toolCallId,
    errorOrAbortReason,
  );

  switch (result.status) {
    case "completed":
      return {
        content: `${truncateTaskText(result.finalAssistantText)}\n\n${usageTag}`,
        isError: false,
        presentation,
      };

    case "failed": {
      const errMsg = errorOrAbortReason ?? "unknown error";
      // type tag 让主 LLM 拿到结构化 error 分类(SubAgentErrorType),据此自主决策:
      //   provider_error / rate_limit → 重试 / 等待
      //   context_overflow / sub_agent_context_overflow → 切片子任务
      //   max_turns_exceeded → 调高 budget 或拆任务
      //   auth → 提示用户检查配置
      // 比文本前缀("failed:")更可解析,且避免主 LLM 对 message 做 substring 匹配。
      // 缺失场景理论不可达(deriveErrorMeta 总返 type),保留兜底兼容历史结果。
      const typeTag = result.error?.type ? ` (${result.error.type})` : "";
      const safeDescription = formatDescriptionForPrefix(boundedDescription);
      const partialBlock = result.partial
        ? `Partial output:\n${truncateTaskText(result.partial)}\n\n`
        : "";
      return {
        content: `[Task "${safeDescription}" failed${typeTag}: ${errMsg}]\n\n${partialBlock}${usageTag}`,
        isError: true,
        presentation,
      };
    }

    case "aborted": {
      const reasonStr = errorOrAbortReason ?? "unknown abort reason";
      const safeDescription = formatDescriptionForPrefix(boundedDescription);
      const partialBlock = result.partial
        ? `Partial output:\n${truncateTaskText(result.partial)}\n\n`
        : "";
      return {
        content: `[Task "${safeDescription}" aborted: ${reasonStr}]\n\n${partialBlock}${usageTag}`,
        isError: true,
        presentation,
      };
    }
  }
}

/**
 * 拼接 <usage> 标签 —— 把子 agent 的资源消耗以紧凑可解析格式暴露给主 LLM。
 *
 * 三态共用同一 helper 保证字段顺序 / 命名一致,主 LLM 学习成本一次性。
 * 三态都携带 tool_uses / duration_ms，失败和中止同样可审计成本。
 *
 * tokens 字段语义 —— 取 input + output 之和:
 *   - 这是"主 LLM 决策需要的总成本视角"的单值,避免主 LLM 在 tool_result 文本里
 *     自己做加法或被 4 个分项字段名混淆
 *   - 不含 cacheReadTokens / cacheWriteTokens 是有意为之:
 *       cacheRead 是父之前已花的钱(子复用),不算子本次额外消耗;
 *       cacheWrite 在 Anthropic 计费里独立维度(贵 1.25x),要细分需要独立列字段,
 *       但单 LLM 决策维度不该被这种细节噪声占用
 *   - 需要 cache 维度细分的场景(成本审计 / token budget 软上限)走 EventBus 的
 *     llm:end 事件原始 TokenUsage,由独立的 token 可观察性模块呈现,不通过工具
 *     描述层重复 —— 单一真相源原则
 */
function formatUsageTag(result: ChildAgentResult): string {
  const totalTokens = getTotalInputTokens(result.usage) + result.usage.outputTokens;
  const status = result.status === "completed" ? "succeeded" : result.status;
  const fields: string[] = [`status: ${status}`, `tokens: ${totalTokens}`];
  fields.push(`tool_uses: ${result.toolUses}`);
  fields.push(`duration_ms: ${result.durationMs}`);
  fields.push(`sub_id: ${result.subAgentId.slice(0, 6)}`);
  return `<usage>${fields.join(", ")}</usage>`;
}

function buildSubAgentPresentation(
  result: ChildAgentResult,
  description: string,
  toolCallId: string,
  errorOrAbortReason: string | undefined,
): SubAgentResultPresentationArtifact {
  const status = result.status === "completed" ? "succeeded" : result.status;
  return {
    kind: "sub-agent-result",
    toolCallId,
    subAgentId: result.subAgentId,
    description,
    status,
    durationMs: result.durationMs,
    usage: {
      inputTokens: getTotalInputTokens(result.usage),
      outputTokens: result.usage.outputTokens,
    },
    toolUses: result.toolUses,
    ...(errorOrAbortReason !== undefined && { errorOrAbortReason }),
  };
}

function truncateTaskText(text: string): string {
  return truncateBoundedText(
    text,
    TASK_RESULT_TEXT_MAX_CHARS,
    "\n\n[truncated]",
  );
}

function formatDescriptionForPrefix(description: string): string {
  return truncateBoundedText(
    description.replace(/"/g, "'"),
    TASK_DESCRIPTION_MAX_CHARS,
    "…",
  );
}

function resultErrorOrAbortReason(result: ChildAgentResult): string | undefined {
  if (result.status === "failed") {
    return truncateBoundedText(
      result.error?.message ?? "unknown error",
      TASK_ERROR_REASON_MAX_CHARS,
      "\n[truncated]",
    );
  }
  if (result.status === "aborted") {
    const reason = result.abortReason
      ? formatAbortReasonForLLM(result.abortReason)
      : "unknown abort reason";
    return truncateBoundedText(
      reason,
      TASK_ERROR_REASON_MAX_CHARS,
      "\n[truncated]",
    );
  }
  return undefined;
}

function boundTaskDescription(description: string): string {
  const normalized = description
    .replace(/[\u0000-\u001f\u007f-\u009f\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return truncateBoundedText(
    normalized || "(unnamed)",
    TASK_DESCRIPTION_MAX_CHARS,
    "…",
  );
}

function truncateBoundedText(
  text: string,
  maxChars: number,
  truncationSuffix: string,
): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  const suffix = Array.from(truncationSuffix);
  if (suffix.length >= maxChars) return suffix.slice(0, maxChars).join("");
  return `${chars.slice(0, maxChars - suffix.length).join("")}${truncationSuffix}`;
}


type ParseTaskInputResult =
  | { ok: true; description: string; prompt: string }
  | { ok: false; message: string };

function parseTaskInput(input: Record<string, unknown>): ParseTaskInputResult {
  if (input.logOnly !== undefined && typeof input.logOnly !== "boolean") return { ok: false, message: "Task 的 logOnly 必须是布尔值" };
  const allowed = new Set(["description", "prompt", "logOnly"]);
  const extra = Object.keys(input).filter((key) => !allowed.has(key));
  if (extra.length > 0) {
    return {
      ok: false,
      message: `Task tool input error: unsupported field(s): ${extra.join(", ")}`,
    };
  }

  if (typeof input.description !== "string") {
    return {
      ok: false,
      message: "Task tool input error: 'description' must be a string.",
    };
  }
  if (typeof input.prompt !== "string") {
    return {
      ok: false,
      message: "Task tool input error: 'prompt' must be a string.",
    };
  }

  const rawDescription = input.description.trim();
  if (!rawDescription) {
    return {
      ok: false,
      message: "Task tool input error: 'description' must be a non-empty string.",
    };
  }
  if (Array.from(rawDescription).length > TASK_DESCRIPTION_MAX_CHARS) {
    return {
      ok: false,
      message: `Task tool input error: 'description' must contain at most ${TASK_DESCRIPTION_MAX_CHARS} characters.`,
    };
  }
  const description = boundTaskDescription(rawDescription);
  const prompt = input.prompt.trim();
  if (!prompt) {
    return {
      ok: false,
      message: "Task tool input error: 'prompt' must be a non-empty string.",
    };
  }

  return { ok: true, description, prompt };
}

/** Task produces a bounded request. The run tree executes it after releasing the parent slot. */
export function createTaskTool(env: TaskToolEnv): ToolDefinition {
  return {
    name: TASK_TOOL_CAPABILITY_DESCRIPTOR.name,
    description: buildTaskToolPrompt(env.childToolNames),
    inputSchema: TASK_INPUT_SCHEMA,
    // The child catalog is narrowed by the frozen parent. Its targets are
    // resolved at leaf admission, never against a fictitious Task resource.
    effectClass: "stateful_local", isReadOnly: false, isParallelSafe: true,
    maxCallsPerTurn: TASK_MAX_CALLS_PER_TURN, needsPermission: false,
    interruptBehavior: "cancel", boundaries: [...TASK_TOOL_BOUNDARIES],
    async call(input, ctx) {
      const parsed = parseTaskInput(input);
      if (!parsed.ok) return { content: parsed.message, isError: true };
      const run = runContextStorage.getStore();
      if (!run) throw new Error("Task tool called outside an agent run context");
      if (!ctx.abortSignal) throw new Error("Task tool requires ctx.abortSignal");
      ctx.abortSignal.throwIfAborted();
      if (input.logOnly === true && (!run.conversationId || !ctx.toolCallId)) {
        return { isError: true, content: "仅查日志的委派需要当前会话和真实工具调用身份" };
      }
      const { description, prompt } = parsed;
      return { content: JSON.stringify({ kind: "sub_agent_task", description, prompt }), isError: false };
    },
  };
}

export function childId(runId: string): string {
  return createHash("sha256").update(runId).digest("hex").slice(0, 24);
}

export function bindTask(env: TaskToolEnv, tools: readonly ToolDefinition[], parent: RunContext) {
  const profile = subAgentProfile({ subAgentId: "worker", delegationInstructions: env.delegationInstructions });
  const enabled = new Set(env.childToolNames);
  const candidates = tools.filter(tool => enabled.has(tool.name));
  const logs = candidates.filter(t => t.name === "log_search" || t.name === "log_read");
  const children = candidates.filter(t => !logs.includes(t));
  if (parent.conversationId && logs.length === 2) {
    children.push(...restrictLogQueryTools(logs, {
      scope: conversationLogScope(parent.conversationId), subject: "task:" + parent.conversationId,
      revision: "conversation-only-v1",
      assertActive: () => { if (runContextStorage.getStore()?.conversationId !== parent.conversationId) throw new Error("日志子任务已结束"); },
    }));
  }
  const prompt = (allowed: readonly ToolDefinition[], skillIndex?: string | null) => buildSystemPrompt({
    profile, tools: [...allowed], segments: SUB_AGENT_SEGMENTS, cwd: process.cwd(),
    workspace: env.workspace, workspaceSource: env.workspaceSource, globalConfigPath: env.globalConfigPath, skillIndex,
  });
  const logNames = children.filter(t=>logs.some(log=>log.name===t.name)).map(t => t.name);
  const systemPrompt = prompt(children, env.subAgentSkillIndex);
  const logsPrompt = prompt(logs, null);
  const promptFor = (tools: readonly { name: string }[]) =>
    tools.length && tools.every(tool => logNames.includes(tool.name)) ? logsPrompt : systemPrompt;
  const plan = (input: string, logOnly: boolean) => {
    const selected = logOnly ? children.filter(tool => logNames.includes(tool.name)) : children;
    const overflow = exceedsInitialContext({
      systemPrompt: promptFor(selected), initialMessages: [userMessage(input)],
      childTools: selected, riskMaxTokens: env.riskMaxTokens,
    });
    return {
      allowedTools: selected.map(tool => tool.name),
      ...(overflow && { error: SUB_AGENT_CONTEXT_ERROR }),
    };
  };
  const childrenById = new Map<string, RunContext>();
  const enter = (runId: string, names?: readonly string[]) => {
    const stored = childrenById.get(runId);
    if (stored) return stored;
    const id = childId(runId);
    const lineage = deriveChildLineage(parent.lineage, id);
    const bus = createEventBus<import("@zhixing-ai/core/types").AgentEventMap>({ parent: parent.bus, lineage });
    const scope: RunContext = {
      ...parent, runtimeKind: "sub-agent", lineage, childTaskId: id, bus,
      toolNames: Object.freeze(names ? [...names] : children.map(t => t.name)),
      mountedMcpServers: [], ownerContext: undefined,
    };
    // Only an actual child model request can bind the granted tool list.
    if (names) childrenById.set(runId, scope);
    return scope;
  };
  return {
    tools: children, systemPrompt, promptFor, plan, budget: resolveSubAgentBudget(undefined),
    riskMaxTokens: env.riskMaxTokens,
    limitError(code?: string) {
      const kind = childLimitKind(code);
      if (kind) return CHILD_LIMIT_FAILURES[kind];
    },
    enter, leave(runId: string) { childrenById.delete(runId); },
  };
}
export type TaskBinding = ReturnType<typeof bindTask>;
