import type { SegmentPersistence, TaskListReader } from "@zhixing-ai/core/context";
import type { TaskListService } from "@zhixing-ai/core/conversation/application";
import { runContextStorage } from "@zhixing-ai/orchestrator/runtime";
import { canReadLiveContext, stagedTasks } from "../runtime/turn-context-providers.js";

/** Only a conversation assignment can publish a segment through its mutation batch. */
export function createSessionSegmentDeps(input?: {
  readonly taskListService: TaskListService;
}): { taskListReader: TaskListReader; persistence: SegmentPersistence } {
  return {
    taskListReader: createTaskListReaderFromService(input?.taskListService),
    persistence: {
      async appendSegment(conversationId, segment) {
        const run = runContextStorage.getStore();
        if (run?.assignmentMutations?.execution !== "conversation") return;
        if (run.conversationId && run.conversationId !== conversationId) throw Error("Segment belongs to another conversation");
        await run.assignmentMutations.stage({
          domain: "session",
          mutation: { kind: "segment-append", segment },
          operationId: `segment:${segment.segmentId}`,
        });
      },
    },
  };
}

export function createTaskListReaderFromService(
  service?: TaskListService,
): TaskListReader {
  return {
    async hasInProgress(conversationId) {
      const run = runContextStorage.getStore();
      if (run?.conversationId && run.conversationId !== conversationId) return false;
      const items = await stagedTasks();
      if (items) return items.some(item => item.status === "in_progress");
      if (!service || !canReadLiveContext(run)) return run?.ownerContext?.inProgress ?? false;
      await service.prime(conversationId);
      return service.getInProgressTasks(conversationId).length > 0;
    },
  };
}
