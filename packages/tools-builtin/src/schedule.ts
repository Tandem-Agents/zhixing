/**
 * Schedule 工具 — AI 可调用的定时任务管理
 *
 * 让 AI 能够为用户创建、查看、修改、删除和手动触发定时任务。
 * 用户用自然语言描述需求，AI 将其转化为 schedule 工具调用。
 *
 * 示例对话：
 * - "每天早上 8 点提醒我喝水" → create, cron "0 8 * * *"
 * - "每 30 分钟检查一下邮件" → create, interval 1800000
 * - "明天下午 3 点提醒我开会" → create, once "2026-04-17T15:00:00"
 * - "看看我有哪些定时任务" → list
 * - "删掉喝水提醒" → delete (by name match)
 *
 * 设计要点：
 * - Scheduler 实例通过闭包注入（不是全局变量）
 * - needsPermission: false — 任务管理不涉及文件系统或外部操作
 * - isReadOnly: false — create/update/delete 会修改持久化状态
 */

import type { ToolDefinition, ToolExecutionContext, ToolResult } from "@zhixing-ai/core";
import { UnconfirmedAssignmentMutationError } from "@zhixing-ai/core/contracts";
import type { SchedulerFacade, ScheduledTask, TaskSchedule } from "@zhixing-ai/core/scheduler";
import { ScheduleManagementApplicationError } from "@zhixing-ai/core/scheduler/application";

const SCHEDULE_SYSTEM_PROMPT_HINTS: readonly string[] = [
  "- Use `schedule` to create, list, update, delete, or run scheduled tasks",
  "- For reminders, periodic checks, or timed notifications, translate the user's timing into once / interval / cron parameters",
  "- For cron expressions, default timezone to Asia/Shanghai unless the user specifies otherwise",
  "- Confirm the schedule with the user before creating it",
];

// 架构演化记：
//   ADR-007 Phase 2 引入了 `commitToUser` API + COMMITMENT_SIGNAL，让工具在
//   创建完 task 后主动发一条确认消息，配合系统提示抑制 LLM 叙述——用来防止
//   "LLM 叙述晚于 task fire"的顺序倒转。
//
//   Phase 3 的 Outbox Turn Slot 上线后，顺序由结构性 slot 阻塞保证（task fire
//   必等 turn 完成才发），Phase 2 的 commitment 机制失去核心价值：
//     - 保顺序的职责已被 Phase 3 接管
//     - 抑制 LLM 叙述依赖模型合规（小模型常失效），反而引入冗余消息
//     - 用户 UX：commit "⏰ 已安排..." + LLM "好的，5 秒后见" + task "时间到了"
//       三条消息里前两条语义重复
//
//   所以 schedule 工具在 ADR-007 完整落地后不再主动调 commitToUser——回归
//   "工具返回 ToolResult，LLM 根据结果自然叙述，Phase 3 slot 保证 task fire
//   排在 LLM 回复之后"的干净路径。用户收到 2 条消息：LLM 回复 + task fire。
//
//   `commitToUser` / `committedToUser` / `COMMITMENT_SIGNAL` 依然保留——
//   作为可选增强预留给未来需要"工具即时确认"的场景（如耗时工具的阶段性反馈）。

/**
 * 创建 schedule 工具。
 *
 * 接受 Scheduler 实例或惰性 getter。惰性模式用于解决
 * CLI 中 session/scheduler 的循环初始化依赖：
 * tool 在 session 创建时注入，scheduler 在 session 之后创建。
 */
export function createScheduleTool(
  getFacade: () => SchedulerFacade,
): ToolDefinition {
  return {
    name: "schedule",
    effectClass: "external", conflictDomain: "schedule",
    // The scheduler journals manual admission and runs the job under its own resource claims.
    // Holding a catalog or workspace lock until completion would block the very job we await.
    operations: { argument: "action", pureReads: ["list"], ownerSerialized: ["run"] },
    description:
      "Manage scheduled tasks on once, interval, or cron schedules (`create` / `list` / `update` / `delete` / `run`). " +
      "Examples: '0 8 * * *' = daily 8am, '*/30 * * * *' = every 30 min, '0 9 * * 1' = Mon 9am.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["create", "list", "update", "delete", "run"],
          description: "The action to perform",
        },
        // ─── create 参数 ───
        name: {
          type: "string",
          description: "Task name (required for create)",
        },
        description: {
          type: "string",
          description: "Task description (optional)",
        },
        prompt: {
          type: "string",
          description:
            "The prompt to execute when the task fires (required for create). " +
            "Write a self-contained instruction that produces the desired output directly. " +
            "Good: '向用户发送提醒：时间到了，该开会了！' Bad: '提醒用户开会'",
        },
        schedule_kind: {
          type: "string",
          enum: ["once", "interval", "cron"],
          description:
            "Schedule type: once (single future time, e.g. 'remind me in 5 seconds'), " +
            "interval (repeating, minimum 60s, e.g. 'check every 30 min'), " +
            "cron (cron expression, e.g. 'daily at 8am'). " +
            "IMPORTANT: Use 'once' for one-time reminders/delays, NOT 'interval'.",
        },
        schedule_at: {
          type: "string",
          description: "ISO 8601 datetime for 'once' schedule (e.g. '2026-04-17T15:00:00+08:00')",
        },
        schedule_every_ms: {
          type: "number",
          description: "Interval in milliseconds for 'interval' schedule. Minimum 60000 (60s). Example: 1800000 for 30 min",
        },
        schedule_cron: {
          type: "string",
          description: "Cron expression for 'cron' schedule (e.g. '0 8 * * *' for daily 8am)",
        },
        schedule_tz: {
          type: "string",
          description: "Timezone for cron schedule (e.g. 'Asia/Shanghai'). Default: system timezone",
        },
        priority: {
          type: "string",
          enum: ["low", "normal", "high", "urgent"],
          description: "Task priority. Default: normal",
        },
        // ─── update/delete/run 参数 ───
        id: {
          type: "string",
          description: "Task ID (required for update, delete, run)",
        },
        task_revision: {
          type: "number",
          description: "Authority revision returned by list/create/update (required for update/delete unless observed in this client)",
        },
        // ─── update 参数 ───
        enabled: {
          type: "boolean",
          description: "Enable or disable a task (for update)",
        },
      },
      required: ["action"],
    },

    isReadOnly: false,
    isParallelSafe: false,
    needsPermission: false,
    // 定时任务是知行应用本地状态：写本地数据、无外部副作用 →
    // 经 app-state 边界判 internal（自动放行）。
    boundaries: [{ boundaryType: "app-state", access: "write", dynamic: false }],
    systemPromptHints: SCHEDULE_SYSTEM_PROMPT_HINTS,

    async call(input, context): Promise<ToolResult> {
      const action = input.action as string;
      console.log(`[tool:schedule] action=${action}${input.name ? ` name="${input.name}"` : ""}${input.schedule_kind ? ` kind=${input.schedule_kind}` : ""}`);

      let facade: SchedulerFacade;
      try {
        facade = getFacade();
      } catch (error) {
        return { content: String(error), isError: true };
      }
      try {
        switch (action) {
          case "create":
            return await handleCreate(facade, input, context);
          case "list":
            return await handleList(facade);
          case "update":
            return await handleUpdate(facade, input, context);
          case "delete":
            return await handleDelete(facade, input, context);
          case "run":
            return await handleRun(facade, input, context);
          default:
            return { content: `Unknown action: ${action}`, isError: true };
        }
      } catch (err: unknown) {
        if (err instanceof UnconfirmedAssignmentMutationError) throw err;
        const message = err instanceof Error ? err.message : String(err);
        return { content: `Error: ${message}`, isError: true,
          ...(action !== "list" && !(err instanceof ScheduleManagementApplicationError && err.beforeSubmission) && {
            executionEvidence: { writerStopped: false, effectFailedCleanly: false },
          }),
        };
      }
    },
  };
}

// ─── Action Handlers ───

async function handleCreate(
  facade: SchedulerFacade,
  input: Record<string, unknown>,
  context?: ToolExecutionContext,
): Promise<ToolResult> {
  const name = input.name as string;
  const prompt = input.prompt as string;
  const scheduleKind = input.schedule_kind as string;

  if (!name) return { content: "Missing required parameter: name", isError: true };
  if (!prompt) return { content: "Missing required parameter: prompt", isError: true };
  if (!scheduleKind) return { content: "Missing required parameter: schedule_kind", isError: true };

  const schedule = buildSchedule(scheduleKind, input);
  if (!schedule) {
    return { content: `Invalid schedule: missing parameters for kind '${scheduleKind}'`, isError: true };
  }

  const task = await facade.create({
    name,
    description: (input.description as string) ?? undefined,
    ...(input.priority !== undefined
      ? { priority: input.priority as ScheduledTask["priority"] }
      : {}),
    schedule,
    action: { kind: "agent-turn", prompt },
  }, scheduleMutationContext(context));

  // ADR-007 Phase 3 之后不再主动调 commitToUser——详见文件顶部的演化记。
  // LLM 根据此 ToolResult 自然叙述"任务已创建"，Phase 3 slot 保证 task fire
  // 排在该叙述之后送达，用户体验：LLM 回复 + task fire = 2 条语义不重复的消息。
  return {
    content: formatTask(task, "Task created successfully"),
  };
}

async function handleList(facade: SchedulerFacade): Promise<ToolResult> {
  const tasks = await facade.list();

  if (tasks.length === 0) {
    return { content: "No scheduled tasks." };
  }

  const lines = tasks.map((t) => formatTaskBrief(t));
  return { content: `${tasks.length} task(s):\n\n${lines.join("\n\n")}` };
}

async function handleUpdate(
  facade: SchedulerFacade,
  input: Record<string, unknown>,
  context?: ToolExecutionContext,
): Promise<ToolResult> {
  const id = input.id as string;
  if (!id) return { content: "Missing required parameter: id", isError: true };

  const patch: Record<string, unknown> = {};
  if (input.name !== undefined) patch.name = input.name;
  if (input.description !== undefined) patch.description = input.description;
  if (input.priority !== undefined) patch.priority = input.priority;
  if (input.enabled !== undefined) patch.enabled = input.enabled;

  if (input.schedule_kind) {
    const schedule = buildSchedule(input.schedule_kind as string, input);
    if (schedule) patch.schedule = schedule;
  }

  const task = await facade.update(id, patch, scheduleMutationContext(context, input));
  return { content: formatTask(task, "Task updated successfully") };
}

async function handleDelete(
  facade: SchedulerFacade,
  input: Record<string, unknown>,
  context?: ToolExecutionContext,
): Promise<ToolResult> {
  const id = input.id as string;
  if (!id) return { content: "Missing required parameter: id", isError: true };

  await facade.delete(id, scheduleMutationContext(context, input));
  return { content: `Task ${id} deleted.` };
}

async function handleRun(
  facade: SchedulerFacade,
  input: Record<string, unknown>,
  context?: ToolExecutionContext,
): Promise<ToolResult> {
  const id = input.id as string;
  if (!id) return { content: "Missing required parameter: id", isError: true };

  const result = await facade.run(id, scheduleMutationContext(context));
  if (result.uncertain) return { content: result.error ?? "Job outcome unconfirmed.", isError: true,
    executionEvidence: { writerStopped: false, effectFailedCleanly: false } };
  return {
    content: `Task executed: ${result.status}\nDuration: ${result.durationMs}ms${result.output ? `\nOutput: ${result.output}` : ""}${result.error ? `\nError: ${result.error}` : ""}`,
  };
}

// ─── Helpers ───

function buildSchedule(
  kind: string,
  input: Record<string, unknown>,
): TaskSchedule | null {
  switch (kind) {
    case "once": {
      const at = input.schedule_at as string;
      // Public input accepts ISO 8601 with an explicit timezone; persistence
      // uses canonical UTC. Never silently interpret an unzoned local time.
      if (typeof at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/u.test(at)) return null;
      const instant = new Date(at);
      if (!Number.isFinite(instant.getTime())) return null;
      const [year, month, day] = at.slice(0, 10).split('-').map(Number);
      const leap = year! % 4 === 0 && (year! % 100 !== 0 || year! % 400 === 0);
      const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
      if (month! < 1 || month! > 12 || day! < 1 || day! > days[month! - 1]!) return null;
      return { kind: "once", at: instant.toISOString() };
    }
    case "interval": {
      const everyMs = input.schedule_every_ms as number;
      if (!everyMs || everyMs <= 0) return null;
      if (everyMs < 60_000) return null;
      return { kind: "interval", everyMs };
    }
    case "cron": {
      const expr = input.schedule_cron as string;
      if (!expr) return null;
      return { kind: "cron", expr, tz: (input.schedule_tz as string) ?? undefined };
    }
    default:
      return null;
  }
}

function scheduleMutationContext(
  context: ToolExecutionContext | undefined,
  input?: Record<string, unknown>,
): { operationId?: string; taskRevision?: number } | undefined {
  const taskRevision = input?.task_revision;
  const validRevision = Number.isSafeInteger(taskRevision) && (taskRevision as number) > 0
    ? taskRevision as number
    : undefined;
  if (!context?.toolCallId && !validRevision) return undefined;
  return {
    ...(context?.toolCallId ? { operationId: context.toolCallId } : {}),
    ...(validRevision ? { taskRevision: validRevision } : {}),
  };
}

function formatTask(task: ScheduledTask, header: string): string {
  const lines = [
    header,
    `  ID: ${task.id}`,
    `  Revision: ${task.taskRevision ?? "N/A"}`,
    `  Name: ${task.name}`,
    `  Schedule: ${formatSchedule(task.schedule)}`,
    `  Priority: ${task.priority}`,
    `  Enabled: ${task.enabled}`,
    `  Next run: ${task.state.nextRunAt ? withLocalTime(task.state.nextRunAt) : "N/A"}`,
  ];
  if (task.description) lines.push(`  Description: ${task.description}`);
  return lines.join("\n");
}

function formatTaskBrief(task: ScheduledTask): string {
  const status = task.enabled ? "✓" : "✗";
  const lastRun = task.state.lastRunAt
    ? `last: ${task.state.lastStatus ?? "?"} at ${task.state.lastRunAt}`
    : "never run";
  return `[${status}] ${task.name} (${task.id}, revision ${task.taskRevision ?? "N/A"})\n    ${formatSchedule(task.schedule)} | ${task.priority} | ${lastRun}\n    Next: ${task.state.nextRunAt ? withLocalTime(task.state.nextRunAt) : "N/A"}`;
}

/** UTC 时刻附上本机时间与时区偏移：模型据此转述、用户读到原文也不会把 UTC 当本地时间。 */
function withLocalTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (value: number) => String(value).padStart(2, "0");
  const offset = -date.getTimezoneOffset();
  const zone = `UTC${offset >= 0 ? "+" : "-"}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
  return `${iso} (local ${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())} ${zone})`;
}

function formatSchedule(schedule: TaskSchedule): string {
  switch (schedule.kind) {
    case "once":
      return `once at ${withLocalTime(schedule.at)}`;
    case "interval":
      return `every ${humanDuration(schedule.everyMs)}`;
    case "cron":
      return `cron "${schedule.expr}"${schedule.tz ? ` (${schedule.tz})` : ""}`;
    default:
      return "unknown";
  }
}

function humanDuration(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}min`;
  return `${Math.round(ms / 3_600_000)}h`;
}
