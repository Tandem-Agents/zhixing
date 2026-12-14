import { describe, expect, it } from "vitest";
import type { SegmentMeta } from "@zhixing-ai/core/conversation";
import { createEventBus, type AgentEventMap } from "@zhixing-ai/core";
import type {
  AssignmentMutationOverlayRecord,
  AssignmentMutationPort,
} from "@zhixing-ai/core/contracts";
import { TaskListService } from "@zhixing-ai/core/conversation/application";
import { runContextStorage } from "@zhixing-ai/orchestrator/runtime";
import { InMemoryTaskListStore } from "../task-list-stores.js";
import {
  createSessionSegmentDeps,
  createTaskListReaderFromService,
} from "../../serve/segment-deps.js";

function makeTaskListService(): TaskListService {
  return new TaskListService(new InMemoryTaskListStore());
}

const SAMPLE_META: SegmentMeta = {
  segmentId: "seg-abc",
  timestamp: "2026-05-11T10:00:00Z",
  tokensBefore: 100,
  tokensAfter: 10,
};

// ─── TaskListReader 适配 ───

describe("createTaskListReaderFromService", () => {
  it("service 无任务 → hasInProgress 返 false", async () => {
    const service = makeTaskListService();
    const reader = createTaskListReaderFromService(service);

    await expect(reader.hasInProgress("conv-1")).resolves.toBe(false);
  });

  it("service 含 pending + completed（无 in_progress）→ false", async () => {
    const service = makeTaskListService();
    await service.set("conv-1", [
      { id: "t1", content: "等待", status: "pending" },
      { id: "t2", content: "已完成", status: "completed" },
    ]);
    const reader = createTaskListReaderFromService(service);

    await expect(reader.hasInProgress("conv-1")).resolves.toBe(false);
  });

  it("service 含 in_progress → true", async () => {
    const service = makeTaskListService();
    await service.set("conv-1", [
      { id: "t1", content: "执行中", status: "in_progress" },
    ]);
    const reader = createTaskListReaderFromService(service);

    await expect(reader.hasInProgress("conv-1")).resolves.toBe(true);
  });

  it("跨 conversationId 隔离 —— 一个 conv 有 in_progress 不影响另一个", async () => {
    const service = makeTaskListService();
    await service.set("conv-A", [
      { id: "a", content: "执行中", status: "in_progress" },
    ]);
    await service.set("conv-B", [
      { id: "b", content: "等待", status: "pending" },
    ]);
    const reader = createTaskListReaderFromService(service);

    await expect(reader.hasInProgress("conv-A")).resolves.toBe(true);
    await expect(reader.hasInProgress("conv-B")).resolves.toBe(false);
    await expect(reader.hasInProgress("conv-never-set")).resolves.toBe(false);
  });

  it("段切换判据优先读取当前 assignment 的 task-list overlay", async () => {
    const service = makeTaskListService();
    const overlay: AssignmentMutationOverlayRecord[] = [
      {
        recordSeq: 1,
        domain: "session",
        requestId: "task-list:tool-call-1",
        mutationDigest: "digest-task-list",
        mutation: {
          kind: "task-list-op",
          op: {
            op: "set",
            state: {
              items: [{ id: "active", content: "运行中", status: "in_progress" }],
            },
          },
        },
      },
    ];
    const assignmentMutations = {
      assignmentId: "assignment-1",
      execution: "conversation",
      readOverlay: async () => overlay,
    } as AssignmentMutationPort;

    const result = await runContextStorage.run(
      {
        bus: createEventBus<AgentEventMap>({ lineage: "main" }),
        lineage: "main",
        assignmentMutations,
      },
      () => createTaskListReaderFromService(service).hasInProgress("conv-1"),
    );

    expect(result).toBe(true);
    expect(service.getInProgressTasks("conv-1")).toEqual([]);
  });
});

// ─── 持久化 Segment 依赖装配 ───

describe("createSessionSegmentDeps", () => {
  it("返回 taskListReader + persistence 两个抽象", () => {
    const deps = createSessionSegmentDeps({
      taskListService: makeTaskListService(),
    });

    expect(deps.taskListReader).toBeDefined();
    expect(deps.persistence).toBeDefined();
    expect(typeof deps.taskListReader.hasInProgress).toBe("function");
    expect(typeof deps.persistence.appendSegment).toBe("function");
    // 不再暴露 writeMarker —— marker 走事件流，不走 persistence 接口
    expect((deps.persistence as Record<string, unknown>).writeMarker).toBeUndefined();
  });

  it("taskListReader 接 service 单例 —— 测试时 set 后立即反映", async () => {
    const service = makeTaskListService();
    const deps = createSessionSegmentDeps({
      taskListService: service,
    });

    await expect(deps.taskListReader.hasInProgress("conv-Z")).resolves.toBe(false);
    await service.set("conv-Z", [
      { id: "x", content: "running", status: "in_progress" },
    ]);
    await expect(deps.taskListReader.hasInProgress("conv-Z")).resolves.toBe(true);
  });

  it("run 内 segment 写只进入 assignment overlay，权威 repository 提交前不变", async () => {
    const deps = createSessionSegmentDeps({
      taskListService: makeTaskListService(),
    });
    const staged: AssignmentMutationOverlayRecord[] = [];
    const mutations: AssignmentMutationPort = {
      assignmentId: "assignment-1",
      execution: "conversation",
      async stage(input) {
        const record: AssignmentMutationOverlayRecord = {
          recordSeq: staged.length + 1,
          domain: input.domain,
          mutation: input.mutation,
          requestId: input.operationId,
          mutationDigest: `digest-${staged.length + 1}`,
        };
        staged.push(record);
        return {
          kind: "assignment-mutation-staged",
          requestId: record.requestId,
          recordSeq: record.recordSeq,
          mutationDigest: record.mutationDigest,
        };
      },
      async readOverlay() {
        return staged;
      },
    };

    await runContextStorage.run(
      {
        bus: createEventBus<AgentEventMap>({ lineage: "main" }),
        lineage: "main",
        assignmentMutations: mutations,
      },
      () => deps.persistence.appendSegment("conv-Y", SAMPLE_META),
    );

    await runContextStorage.run(
      {
        bus: createEventBus<AgentEventMap>({ lineage: "main" }),
        lineage: "main", conversationId: "conv-X", assignmentMutations: mutations,
      },
      () => expect(deps.persistence.appendSegment("conv-Y", SAMPLE_META)).rejects.toThrow("another conversation"),
    );
    expect(staged).toHaveLength(1);
    expect(staged[0]).toMatchObject({
      domain: "session",
      requestId: "segment:seg-abc",
      mutation: { kind: "segment-append", segment: SAMPLE_META },
    });
  });

  it("assignment 外保持瞬态 no-op，taskListReader 与 REPL 同源", async () => {
    const service = makeTaskListService();
    const deps = createSessionSegmentDeps({ taskListService: service });

    // in-progress 守卫与 REPL 装配同一适配器语义
    await expect(deps.taskListReader.hasInProgress("conv-x")).resolves.toBe(false);
    // no-op persistence：不抛、无副作用 —— serve segmentMeta 暂不落盘
    await expect(
      deps.persistence.appendSegment("conv-x", {
        segmentId: "seg-1",
        timestamp: new Date().toISOString(),
        tokensBefore: 100,
        tokensAfter: 10,
      }),
    ).resolves.toBeUndefined();
  });
});
