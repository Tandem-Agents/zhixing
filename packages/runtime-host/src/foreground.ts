import {
  type EngineToolSpec,
  type ForegroundResult,
  type FactEvent,
  type RunHandle,
  ExecutionStartRefusedError,
} from "@zhixing-ai/agent-engine";
import { type RuntimeInvocation } from "@zhixing-ai/orchestrator/runtime";
import {
  childId,
  formatChildResultAsToolResult,
  TASK_TOOL_CAPABILITY_DESCRIPTOR,
} from "@zhixing-ai/orchestrator/tools";
import { asUsage } from "./engine-transcript.js";
import { idleTimeout, modelError } from "./engine-session.js";
import type { ToolResult } from "@zhixing-ai/core/types";

type Task = NonNullable<RuntimeInvocation["task"]>;
export const taskName = TASK_TOOL_CAPABILITY_DESCRIPTOR.name;

/** Child-only implementations are never visible or callable in the main run. */
export function foregroundTool(
  spec: EngineToolSpec,
  task: Task,
  show: (id: string, view: ToolResult) => void,
): EngineToolSpec {
  const budget = task.budget;
  return {
    ...spec,
    executionMode: "foreground",
    foregroundSystemPrompt: task.systemPrompt,
    async execute(args, ctx) {
      const value = await spec.execute(args, ctx);
      if (
        typeof value === "string" ||
        value.kind !== "completed" ||
        value.isError ||
        value.outputTruncated
      ) {
        const message =
          typeof value !== "string" && value.kind === "completed" && typeof value.content === "string"
            ? value.content
            : "委托输入无效";
        throw new ExecutionStartRefusedError("invalid_task", "denied", message);
      }
      const input =
        typeof value.content === "string"
          ? value.content
          : value.content.map((part) => (part.type === "text" ? part.text : "")).join("");
      const { allowedTools, error } = task.plan(input, args.logOnly === true);
      if (!allowedTools.length)
        throw new ExecutionStartRefusedError("empty_scope", "denied", "未装配所需的子任务工具");
      if (error) throw new ExecutionStartRefusedError("context_overflow", "denied", "sub_agent_context_overflow: " + error);
      return {
        kind: "delegate",
        input,
        allowedTools,
        budgetSlice: { maxTotalTokens: budget.maxTokens },
        limits: {
          maxSteps: budget.maxTurns,
          softMaxInputTokensPerAttempt: task.riskMaxTokens,
          deadlineMs: budget.wallClockTimeoutMs,
          modelIdleTimeoutMs: budget.llmIdleTimeoutMs,
          maxModelRetriesPerStep: 0,
        },
      };
    },
    projectForegroundResult(value: ForegroundResult) {
      const idle = value.status === "limit_exceeded" ? idleTimeout(value.error) : undefined;
      const status =
        value.status === "completed" && value.finalOutputText.trim()
          ? "completed"
          : value.status === "cancelled" || idle
            ? "aborted"
            : "failed";
      const result = formatChildResultAsToolResult(
        {
          status,
          subAgentId: childId(value.runId),
          usage: asUsage(value.usage),
          finalAssistantText: value.finalOutputText,
          toolUses: value.toolUses,
          durationMs: value.durationMs ?? 0,
          ...(idle && { abortReason: idle }),
          ...(status !== "completed" && { partial: value.finalOutputText || undefined }),
          ...(status === "failed" && {
            error: task.limitError(value.error?.code) ?? {
              type: value.error?.code === "model_error" ? modelError(value.error)
                : value.status === "completed" ? "empty_output" : "unknown_error",
              message: value.error?.message ?? (value.status === "completed" ? "sub-agent completed without an assistant answer" : value.status),
            },
          }),
        },
        String(value.args.description ?? "Task"),
        value.providerCallId,
      );
      show(value.providerCallId, result);
      task.leave(value.runId);
      return value.status === "completed" && result.isError ? { text: result.content, isError: true as const } : result.content;
    },
  };
}

/** Project only committed parent/child links. Observing a child never starts it. */
export async function observeTask(
  task: Task,
  event: Extract<FactEvent, { type: "subrun_spawned" | "tool_settled" }>,
  handle: RunHandle,
  view?: ToolResult["presentation"],
) {
  const key = event.type === "subrun_spawned" ? event.parentCallKey : event.settlement.callKey;
  if (!key) return;
  const state = await handle.getSnapshot();
  if (!state) return;
  const link = event.type === "subrun_spawned" ? event
    : state.facts.findLast(f => f.type === "subrun_spawned" && f.parentCallKey === key);
  if (link?.type !== "subrun_spawned") return;
  const child = task.enter(link.childRunId);
  const source = { childAgentId: child.childTaskId!, childLineage: child.lineage };
  if (event.type === "subrun_spawned") {
    const dispatch = state.facts.findLast(f => f.type === "tool_dispatched" && f.callKey === key);
    if (dispatch?.type !== "tool_dispatched" || !dispatch.foreground) return;
    const turn = state.items.findLast(item => item.kind === "assistant_turn" && item.attemptId === dispatch.attemptId);
    const blocks = turn?.kind === "assistant_turn" ? turn.blocks : state.inFlightTurn?.assistantBlocks;
    const call = blocks?.find(block => block.type === "tool_call" && block.callKey === key);
    const parentToolCallId = dispatch.providerCallId ?? (call?.type === "tool_call" ? call.providerCallId : undefined);
    const label = call?.type === "tool_call" && typeof call.args.description === "string" ? call.args.description : taskName;
    if (parentToolCallId) await child.bus.emit("tool:child_start", { ...source, parentToolCallId, label });
  } else {
    const result = view?.kind === "sub-agent-result" && view.subAgentId === source.childAgentId ? view : undefined;
    await child.bus.emit("tool:child_end", {
      ...source,
      parentToolCallId: event.settlement.providerCallId,
      duration: result?.durationMs ?? 0,
      status: result?.status ?? (event.settlement.status === "cancelled" ? "aborted" : event.settlement.isError ? "failed" : "succeeded"),
    });
  }
}
