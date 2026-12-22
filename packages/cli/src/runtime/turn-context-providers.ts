import { SchedulerProvider, TaskListProvider, type TurnContextProvider } from "@zhixing-ai/core/context";
import type { TaskStatusSummary } from "@zhixing-ai/core/scheduler";
import { runContextStorage, type RunContext } from "@zhixing-ai/orchestrator/runtime";
import type { TaskListService } from "@zhixing-ai/core/conversation/application";

export const EMPTY_TASK_STATUS_SUMMARY: TaskStatusSummary = Object.freeze({
  active: Object.freeze([]), recentlyCompleted: Object.freeze([]), recentlyFailed: Object.freeze([]),
});

export interface BuiltinTurnContextDeps {
  getSchedulerStatus: () => TaskStatusSummary;
  taskListService: TaskListService;
}

/** Assigned work only sees the owner's material and its own staged changes. */
export function canReadLiveContext(run: RunContext | undefined): boolean {
  return !run?.assignmentMutations && !run?.ownerContext;
}

/** A replacement belongs to this assignment, including a replacement with an empty list. */
export async function stagedTasks() {
  const run = runContextStorage.getStore();
  if (run?.assignmentMutations?.execution !== "conversation" || run.runtimeKind === "sub-agent") return;
  const records = await run.assignmentMutations.readOverlay();
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i]!;
    if (record.domain === "session" && record.mutation.kind === "task-list-op") return record.mutation.op.state.items;
  }
}

class SessionSchedule extends SchedulerProvider {
  override shouldInject() {
    return !!runContextStorage.getStore()?.ownerContext?.scheduler || super.shouldInject();
  }
  override render() {
    return runContextStorage.getStore()?.ownerContext?.scheduler ?? super.render();
  }
}

class SessionTasks extends TaskListProvider {
  override shouldInject() {
    return !!runContextStorage.getStore()?.ownerContext?.tasks || super.shouldInject();
  }
  override render() {
    return runContextStorage.getStore()?.ownerContext?.tasks ?? super.render();
  }

  async capture() {
    const items = await stagedTasks();
    if (items) return items.length ? new TaskListProvider(() => items).render() : undefined;
    return this.shouldInject() ? this.render() : undefined;
  }
}

export function createCliTurnContextProviders(deps?: BuiltinTurnContextDeps): readonly TurnContextProvider[] {
  return Object.freeze([
    new SessionSchedule(() => deps && canReadLiveContext(runContextStorage.getStore())
      ? deps.getSchedulerStatus() : EMPTY_TASK_STATUS_SUMMARY),
    new SessionTasks(() => {
      const run = runContextStorage.getStore();
      return deps && run?.conversationId && canReadLiveContext(run)
        ? deps.taskListService.getAllTasks(run.conversationId) : [];
    }),
  ]);
}
