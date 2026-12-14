import { describe, expect, it, vi } from "vitest";
import type {
  AgentYield,
  RunResult,
} from "@zhixing-ai/core/types";
import type {
  Message,
} from "@zhixing-ai/core/types";
import type {
  RunRecordInput,
} from "@zhixing-ai/core/transcript";
import { ConversationManager } from "@zhixing-ai/owner-kernel/conversation-manager";
import { type RuntimeFactory, type SessionRuntime } from "@zhixing-ai/owner-kernel/types";
import { projectSessionTurn } from "@zhixing-ai/rpc";
import { stubDurableTurnExecutor } from "../../__tests__/durable-turn-executor-stub.js";

function createRuntime(yields: readonly AgentYield[]): SessionRuntime {
  return {
    sessionId: "c1",
    async *run(messages): AsyncGenerator<AgentYield, RunResult> {
      for (const event of yields) yield event;
      const userMessage = messages[messages.length - 1]!;
      const assistantMessage: Message = {
        role: "assistant",
        content: [{ type: "text", text: "done" }],
      };
      const usage = { inputTokens: 0, outputTokens: 0 };
      const runRecord: RunRecordInput = {
        timestamp: new Date().toISOString(),
        messages: [userMessage, assistantMessage],
        usage,
      };
      return {
        agentResult: {
          reason: "completed",
          message: assistantMessage,
          usage,
        },
        runRecord,
        newMessages: [assistantMessage],
        durationMs: 0,
      };
    },
    abort() {
      return false;
    },
    async dispose() {},
  };
}

function createFactory(yields: readonly AgentYield[]): RuntimeFactory {
  return {
    async create() {
      return createRuntime(yields);
    },
  };
}

describe("projectSessionTurn", () => {
  it.each([undefined, "server-bounded"] as const)("keeps explicit Server presentation separate from default (%s)", async presentation => {
    const manager = new ConversationManager(
      createFactory([
        {
          type: "tool_end",
          id: "edit-1",
          name: "edit",
          duration: 3,
          result: {
            content: "Replaced text",
            presentation: {
              kind: "file-diff",
              path: "a.ts",
              operation: "modified",
              changeStats: { kind: "exact", addedLines: 1, removedLines: 1 },
              hunks: [],
            },
          },
        },
      ]),
      {
        graceTimeoutMs: 60_000,
        idleTimeoutMs: 30 * 60_000,
        idleCheckIntervalMs: 999_999,
      },
      {
        appendRun: vi.fn(async () => ({ runIndex: 0, shardId: "000001" })),
      },
    );
    const managed = await manager.getOrCreate("c1");
    const notifications: Array<{ method: string; params: unknown }> = [];

    await projectSessionTurn({
      manager,
      managed,
      text: "change file",
      turnId: "turn-1",
      presentation,
      notify: (method, params) => notifications.push({ method, params }),
    });

    const delta = notifications.find((n) => n.method === "session.delta");
    expect(JSON.stringify(delta?.params)).toContain("Replaced text");
    if (presentation) expect(JSON.stringify(delta?.params)).toContain("file-diff");
    else expect(JSON.stringify(delta?.params)).not.toContain("file-diff");
    await manager.disposeAll();
  });

  it("publishes the durable final only after the committed completion notification", async () => {
    const order: string[] = [];
    const result: RunResult = {
      agentResult: {
        reason: "completed",
        message: { role: "assistant", content: [{ type: "text", text: "done" }] },
        usage: { inputTokens: 1, outputTokens: 1 },
      },
      runRecord: {
        timestamp: "2026-07-18T00:00:00.000Z",
        messages: [
          { role: "user", content: [{ type: "text", text: "hello" }] },
          { role: "assistant", content: [{ type: "text", text: "done" }] },
        ],
        usage: { inputTokens: 1, outputTokens: 1 },
      },
      newMessages: [
        { role: "assistant", content: [{ type: "text", text: "done" }] },
      ],
      durationMs: 1,
    };
    const manager = new ConversationManager(createFactory([]), undefined, {
      onTurnCommitted: () => {},
      durableTurnExecutor: stubDurableTurnExecutor({
        async *run(): AsyncGenerator<AgentYield, RunResult> {
          return result;
        },
        async publishPendingFinals() {
          order.push("final");
          return 1;
        },
      }),
    });
    const managed = await manager.getOrCreate("c1");

    await projectSessionTurn({
      manager,
      managed,
      text: "hello",
      turnId: "turn-durable",
      notify: (method) => order.push(method),
    });

    expect(order).toEqual(["session.complete", "final"]);
  });

  it("keeps a committed turn settled when final publication is deferred for recovery", async () => {
    const publishError = new Error("observer unavailable");
    const onFinalPublishFailure = vi.fn();
    const notifications: string[] = [];
    const manager = new ConversationManager(createFactory([]), undefined, {
      onTurnCommitted: () => {},
      durableTurnExecutor: stubDurableTurnExecutor({
        async *run(): AsyncGenerator<AgentYield, RunResult> {
          return {
            agentResult: {
              reason: "completed",
              message: { role: "assistant", content: [{ type: "text", text: "done" }] },
              usage: { inputTokens: 1, outputTokens: 1 },
            },
            runRecord: {
              timestamp: "2026-07-18T00:00:00.000Z",
              messages: [
                { role: "user", content: [{ type: "text", text: "hello" }] },
                { role: "assistant", content: [{ type: "text", text: "done" }] },
              ],
              usage: { inputTokens: 1, outputTokens: 1 },
            },
            newMessages: [
              { role: "assistant", content: [{ type: "text", text: "done" }] },
            ],
            durationMs: 1,
          };
        },
        async publishPendingFinals() {
          throw publishError;
        },
      }),
    });
    const managed = await manager.getOrCreate("c1");

    const projected = await projectSessionTurn({
      manager,
      managed,
      text: "hello",
      turnId: "turn-recover-final",
      hooks: { onFinalPublishFailure },
      notify: (method) => notifications.push(method),
    });

    expect(projected.kind).toBe("settled");
    expect(notifications).toEqual(["session.complete"]);
    expect(onFinalPublishFailure).toHaveBeenCalledWith(
      publishError,
      expect.objectContaining({ agentResult: expect.objectContaining({ reason: "completed" }) }),
    );
  });

  it("surfaces publishConflicts on session.complete when committed global mutations conflict", async () => {
    const payloads: Array<{ method: string; params: unknown }> = [];
    const manager = new ConversationManager(createFactory([]), undefined, {
      onTurnCommitted: () => {},
      durableTurnExecutor: stubDurableTurnExecutor({
        async *run(): AsyncGenerator<AgentYield, RunResult> {
          return {
            agentResult: {
              reason: "completed",
              message: { role: "assistant", content: [{ type: "text", text: "staged" }] },
              usage: { inputTokens: 1, outputTokens: 1 },
            },
            runRecord: {
              timestamp: "2026-07-18T00:00:00.000Z",
              messages: [
                { role: "user", content: [{ type: "text", text: "save skill" }] },
                { role: "assistant", content: [{ type: "text", text: "staged" }] },
              ],
              usage: { inputTokens: 1, outputTokens: 1 },
            },
            newMessages: [
              { role: "assistant", content: [{ type: "text", text: "staged" }] },
            ],
            durationMs: 1,
            publishConflicts: 1,
          };
        },
        async publishPendingFinals() {
          payloads.push({ method: "final", params: null });
          return 1;
        },
      }),
    });
    const managed = await manager.getOrCreate("c1");

    await projectSessionTurn({
      manager,
      managed,
      text: "save skill",
      turnId: "turn-conflict",
      notify: (method, params) => payloads.push({ method, params }),
    });

    expect(payloads.map((p) => p.method)).toEqual(["session.complete", "final"]);
    expect(payloads[0]?.params).toMatchObject({
      conversationId: "c1",
      turnId: "turn-conflict",
      publishConflicts: 1,
      result: { reason: "completed" },
    });
  });
});
