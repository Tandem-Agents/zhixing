import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  ConfirmationBroker,
  type IConfirmationBroker,
} from "@zhixing-ai/core/confirmation";
import type {
  AgentYield,
  RunResult,
} from "@zhixing-ai/core/types";
import type {
  Message,
} from "@zhixing-ai/core/types";
import {
  SnapshotAnchorInvariantError,
  TranscriptOutcomeUnknownError,
  type TranscriptRunRecord,
} from "@zhixing-ai/core/transcript";
import { ConfirmationHub } from "@zhixing-ai/owner-kernel/confirmation-hub";
import {
  ConversationManager,
  WorksceneBusyError,
} from "@zhixing-ai/owner-kernel/conversation-manager";
import { type DurableConversationTurnExecutor } from "@zhixing-ai/owner-kernel/run-turn";
import { type SessionRuntime, type RuntimeFactory } from "@zhixing-ai/owner-kernel/types";

// ─── Mock Runtime ───

function createMockRuntime(sessionId: string): SessionRuntime {
  let messages: Message[] = [];
  let aborted = false;

  return {
    sessionId,
    async *run(text): AsyncGenerator<AgentYield, RunResult> {
      const userMsg: Message = {
        role: "user",
        content: [{ type: "text", text: typeof text === "string" ? text : "" }],
      };
      const assistantMsg: Message = {
        role: "assistant",
        content: [{ type: "text", text: `echo: ${text}` }],
      };
      // 新协议：run 输入瞬态构造，内部状态只经 acceptRun 前进
      yield { type: "text_delta", text: `echo: ${text}` };
      return {
        agentResult: {
          reason: "completed",
          message: assistantMsg,
          usage: { inputTokens: 0, outputTokens: 0 },
        },
        runRecord: {
          timestamp: new Date().toISOString(),
          messages: [userMsg, assistantMsg],
          usage: { inputTokens: 0, outputTokens: 0 },
        },
        newMessages: [assistantMsg],
        durationMs: 0,
      };
    },
    getHistory(limit) {
      return limit ? messages.slice(-limit) : messages;
    },
    acceptRun(input) {
      // 接受协议的窗口侧最小模拟：追加 [首条, 末条] 蒸馏对
      messages.push(
        input.runMessages[0]!,
        input.runMessages[input.runMessages.length - 1]!,
      );
      return {};
    },
    abort(): boolean {
      aborted = true;
      return true;
    },
    dispose() {
      messages.length = 0;
    },
    get _aborted() {
      return aborted;
    },
  } as SessionRuntime & { _aborted: boolean };
}

function createMockFactory(): RuntimeFactory {
  return {
    async create(sessionId) {
      return createMockRuntime(sessionId);
    },
  };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

// ─── Tests ───

describe("ConversationManager", () => {
  let manager: ConversationManager;

  beforeEach(() => {
    vi.useFakeTimers();
    manager = new ConversationManager(createMockFactory(), {
      graceTimeoutMs: 60_000,
      idleTimeoutMs: 30 * 60_000,
      idleCheckIntervalMs: 60_000,
    });
  });

  afterEach(async () => {
    await manager.disposeAll();
    vi.useRealTimers();
  });

  // ─── 基本生命周期（与 RuntimeRegistry 兼容） ───

  it("refreshes an idle runtime without replacing session/window/observer identity", async () => {
    const session = await manager.getOrCreate("refresh-idle");
    const oldRuntime = session.runtime;
    const window = session.window;
    const observers = session.observers;
    manager.invalidateRuntimeProjections();
    const refreshed = await manager.getOrCreate("refresh-idle");
    expect(refreshed).toBe(session);
    expect(refreshed.runtime).not.toBe(oldRuntime);
    expect(refreshed.window).toBe(window);
    expect(refreshed.observers).toBe(observers);
    const runtime = refreshed.runtime;
    expect((await manager.getOrCreate("refresh-idle")).runtime).toBe(runtime);
  });

  it("leaves busy runtime frozen, then refreshes the same captured session before its next turn", async () => {
    const session = await manager.getOrCreate("refresh-busy");
    session.busy = true;
    const oldRuntime = session.runtime;
    manager.invalidateRuntimeProjections();
    expect((await manager.getOrCreate("refresh-busy")).runtime).toBe(oldRuntime);
    await manager.prepareRuntimeProjectionForTurn("refresh-busy");
    expect(session.runtime).not.toBe(oldRuntime);
    const refreshed = session.runtime;
    await manager.prepareRuntimeProjectionForTurn("refresh-busy");
    expect(session.runtime).toBe(refreshed);
    session.busy = false;
  });

  describe("basic lifecycle", () => {
    it("creates a new session when no id provided", async () => {
      const session = await manager.getOrCreate();
      expect(session.conversationId).toMatch(/^conv_/);
      expect(manager.list()).toHaveLength(1);
    });

    it("returns existing session when id matches", async () => {
      const s1 = await manager.getOrCreate("test-conv");
      const s2 = await manager.getOrCreate("test-conv");
      expect(s1).toBe(s2);
      expect(manager.list()).toHaveLength(1);
    });

    it("projects a committed run into the active read path exactly once", async () => {
      await manager.disposeAll();
      let persisted: TranscriptRunRecord | undefined;
      manager = new ConversationManager(
        createMockFactory(),
        {
          graceTimeoutMs: 60_000,
          idleTimeoutMs: 30 * 60_000,
          idleCheckIntervalMs: 60_000,
        },
        {
          appendCommittedRun: async (_conversationId, input) => {
            if (persisted) {
              expect(input).toEqual(persisted);
              return { runIndex: input.runIndex, shardId: "000001", appended: false };
            }
            persisted = structuredClone(input);
            return { runIndex: input.runIndex, shardId: "000001", appended: true };
          },
        },
      );
      const session = await manager.getOrCreate("committed-conversation");
      const runRecord: TranscriptRunRecord = {
        type: "run",
        runId: "run-1",
        runIndex: 0,
        timestamp: "2026-07-14T00:00:00.000Z",
        messages: [
          { role: "user", content: [{ type: "text", text: "hello" }] },
          { role: "assistant", content: [{ type: "text", text: "done" }] },
        ],
      };
      const projection = {
        assignmentId: "assignment-1",
        conversationId: session.conversationId,
        commitRevision: 1,
        digest: `sha256:${"0".repeat(64)}`,
        runRecord,
        contentAssets: [],
      };

      await manager.project(projection);
      await manager.project(projection);

      expect(session.window.getMessages()).toEqual(runRecord.messages);
      expect(session.turnCount).toBe(1);
      expect(persisted).toEqual(runRecord);
    });

    it("concurrent getOrCreate with same id creates only one runtime", async () => {
      let createCount = 0;
      const slowFactory: RuntimeFactory = {
        async create(sessionId) {
          createCount++;
          await new Promise((r) => setTimeout(r, 10));
          return createMockRuntime(sessionId);
        },
      };
      const mgr = new ConversationManager(slowFactory, {
        graceTimeoutMs: 60_000,
        idleTimeoutMs: 30 * 60_000,
        idleCheckIntervalMs: 999_999,
      });

      const p = Promise.all([
        mgr.getOrCreate("race"),
        mgr.getOrCreate("race"),
      ]);
      await vi.advanceTimersByTimeAsync(20);
      const [s1, s2] = await p;

      expect(s1).toBe(s2);
      expect(createCount).toBe(1);
      expect(mgr.list()).toHaveLength(1);
      await mgr.disposeAll();
    });

    it("calls initTranscript for new conversations (no history)", async () => {
      const inited: string[] = [];
      const mgr = new ConversationManager(createMockFactory(), {
        graceTimeoutMs: 60_000,
        idleTimeoutMs: 30 * 60_000,
        idleCheckIntervalMs: 999_999,
      }, {
        initTranscript: async (id) => { inited.push(id); },
        appendRun: async () => ({ runIndex: 0, shardId: "000001" }), // 配置守卫：有持久化意图必须带 appendRun
      });

      await mgr.getOrCreate("new-conv");
      expect(inited).toEqual(["new-conv"]);
      await mgr.disposeAll();
    });

    it("does NOT call initTranscript when loadHistory returns messages", async () => {
      const inited: string[] = [];
      const mgr = new ConversationManager(createMockFactory(), {
        graceTimeoutMs: 60_000,
        idleTimeoutMs: 30 * 60_000,
        idleCheckIntervalMs: 999_999,
      }, {
        loadHistory: async () => ({
          bootstrap: [
            { role: "user" as const, content: [{ type: "text" as const, text: "〔装填〕" }] },
            { role: "assistant" as const, content: [{ type: "text" as const, text: "已接续" }] },
          ] as const,
          turnCount: 1,
        }),
        initTranscript: async (id) => { inited.push(id); },
        appendRun: async () => ({ runIndex: 0, shardId: "000001" }), // 配置守卫：有持久化意图必须带 appendRun
      });

      const session = await mgr.getOrCreate("existing");
      expect(inited).toEqual([]);
      expect(session.turnCount).toBe(1);
      await mgr.disposeAll();
    });

    it("calls ensureConversation for persistent sessions even when history exists", async () => {
      const ensured: string[] = [];
      const inited: string[] = [];
      const mgr = new ConversationManager(createMockFactory(), {
        graceTimeoutMs: 60_000,
        idleTimeoutMs: 30 * 60_000,
        idleCheckIntervalMs: 999_999,
      }, {
        loadHistory: async () => ({ bootstrap: null, turnCount: 1 }),
        ensureConversation: async (id) => { ensured.push(id); },
        initTranscript: async (id) => { inited.push(id); },
        appendRun: async () => ({ runIndex: 0, shardId: "000001" }),
      });

      const session = await mgr.getOrCreate("dm:test-ch:user-1");
      expect(ensured).toEqual(["dm:test-ch:user-1"]);
      expect(inited).toEqual([]);
      expect(session.turnCount).toBe(1);
      await mgr.disposeAll();
    });

    it("initializes turnCount from loaded history", async () => {
      const mgr = new ConversationManager(createMockFactory(), {
        graceTimeoutMs: 60_000,
        idleTimeoutMs: 30 * 60_000,
        idleCheckIntervalMs: 999_999,
      }, {
        loadHistory: async () => ({ bootstrap: null, turnCount: 2 }),
        appendRun: async () => ({ runIndex: 0, shardId: "000001" }), // 配置守卫：有持久化意图必须带 appendRun
      });

      const session = await mgr.getOrCreate("restored");
      expect(session.turnCount).toBe(2);
      await mgr.disposeAll();
    });

    it("creates session with specified id when not present", async () => {
      const session = await manager.getOrCreate("my-conversation");
      expect(session.conversationId).toBe("my-conversation");
      expect(session.runtime.sessionId).toBe("my-conversation");
    });

    it("list() returns metadata for all sessions", async () => {
      await manager.getOrCreate("a");
      await manager.getOrCreate("b");
      const list = manager.list();
      expect(list).toHaveLength(2);
      expect(list.map((s) => s.conversationId).sort()).toEqual(["a", "b"]);
      for (const info of list) {
        expect(info.busy).toBe(false);
        expect(info.messageCount).toBe(0);
        expect(info.observerCount).toBe(0);
      }
    });

    it("list() includes sessionId for backward compat", async () => {
      await manager.getOrCreate("a");
      const list = manager.list();
      expect(list[0]!.sessionId).toBe("a");
    });

    it("setBusy reflects in list()", async () => {
      await manager.getOrCreate("a");
      manager.setBusy("a", true);
      expect(manager.list()[0]!.busy).toBe(true);
      manager.setBusy("a", false);
      expect(manager.list()[0]!.busy).toBe(false);
    });

    it("get() returns the raw SessionRuntime", async () => {
      const session = await manager.getOrCreate("a");
      expect(manager.get("a")).toBe(session.runtime);
    });

    it("getSession() returns the ManagedSession", async () => {
      const session = await manager.getOrCreate("a");
      expect(manager.getSession("a")).toBe(session);
    });

    it("has() checks existence", async () => {
      expect(manager.has("a")).toBe(false);
      await manager.getOrCreate("a");
      expect(manager.has("a")).toBe(true);
    });

    it("abort() invokes runtime.abort() 并返双维度 AbortResult", async () => {
      const session = await manager.getOrCreate("a");
      const result = manager.abort("a");
      expect(result).toEqual({ abortedInFlight: true, cancelledPending: 0 });
      expect((session.runtime as SessionRuntime & { _aborted: boolean })._aborted).toBe(true);
    });

    it("abort() 不存在的 conversation → 双零(不抛)", () => {
      expect(manager.abort("nope")).toEqual({
        abortedInFlight: false,
        cancelledPending: 0,
      });
    });

    it("delete() removes session and disposes runtime", async () => {
      await manager.getOrCreate("a");
      expect(await manager.delete("a")).toBe(true);
      expect(manager.has("a")).toBe(false);
      expect(manager.list()).toHaveLength(0);
    });

    it("delete() returns false for unknown id", async () => {
      expect(await manager.delete("nope")).toBe(false);
    });

    it("disposeAll() clears everything", async () => {
      await manager.getOrCreate("a");
      await manager.getOrCreate("b");
      await manager.disposeAll();
      expect(manager.list()).toHaveLength(0);
    });

    it("getOrCreate updates lastActiveAt on existing session", async () => {
      const s = await manager.getOrCreate("a");
      const initialLast = s.lastActiveAt;
      await vi.advanceTimersByTimeAsync(100);
      await manager.getOrCreate("a");
      expect(s.lastActiveAt > initialLast).toBe(true);
    });
  });

  // ─── Observer 跟踪 ───

  describe("observer tracking", () => {
    it("addObserver increases observer count", async () => {
      await manager.getOrCreate("a");
      manager.addObserver("a", "conn-1");
      expect(manager.getObserverCount("a")).toBe(1);
      manager.addObserver("a", "conn-2");
      expect(manager.getObserverCount("a")).toBe(2);
    });

    it("addObserver returns false for unknown session", () => {
      expect(manager.addObserver("nope", "conn-1")).toBe(false);
    });

    it("allowInactive observer lives outside active session and cleans up on disconnect", () => {
      expect(
        manager.addObserver("idle-conv", "conn-1", { allowInactive: true }),
      ).toBe(true);
      expect(manager.getObserverCount("idle-conv")).toBe(1);
      expect([...manager.getObserverConnectionIds("idle-conv")]).toEqual([
        "conn-1",
      ]);

      manager.removeObserverFromAll("conn-1");
      expect(manager.getObserverCount("idle-conv")).toBe(0);
      expect([...manager.getObserverConnectionIds("idle-conv")]).toEqual([]);
    });

    it("addObserver is idempotent for same connectionId", async () => {
      await manager.getOrCreate("a");
      manager.addObserver("a", "conn-1");
      manager.addObserver("a", "conn-1");
      expect(manager.getObserverCount("a")).toBe(1);
    });

    it("removeObserver decreases observer count", async () => {
      await manager.getOrCreate("a");
      manager.addObserver("a", "conn-1");
      manager.addObserver("a", "conn-2");
      manager.removeObserver("a", "conn-1");
      expect(manager.getObserverCount("a")).toBe(1);
    });

    it("removeObserverFromAll cleans up across sessions", async () => {
      await manager.getOrCreate("a");
      await manager.getOrCreate("b");
      manager.addObserver("a", "conn-1");
      manager.addObserver("b", "conn-1");
      manager.addObserver("b", "conn-2");

      manager.removeObserverFromAll("conn-1");
      expect(manager.getObserverCount("a")).toBe(0);
      expect(manager.getObserverCount("b")).toBe(1);
    });

    it("list() includes observerCount", async () => {
      await manager.getOrCreate("a");
      manager.addObserver("a", "conn-1");
      manager.addObserver("a", "conn-2");
      expect(manager.list()[0]!.observerCount).toBe(2);
    });
  });

  // ─── Grace Period (60s) ───

  describe("grace period", () => {
    it("releases session 60s after last observer disconnects", async () => {
      await manager.getOrCreate("a");
      manager.addObserver("a", "conn-1");
      manager.removeObserver("a", "conn-1");

      expect(manager.has("a")).toBe(true);
      await vi.advanceTimersByTimeAsync(59_999);
      expect(manager.has("a")).toBe(true);
      await vi.advanceTimersByTimeAsync(2);
      expect(manager.has("a")).toBe(false);
    });

    it("cancels grace timer when new observer joins", async () => {
      await manager.getOrCreate("a");
      manager.addObserver("a", "conn-1");
      manager.removeObserver("a", "conn-1");

      await vi.advanceTimersByTimeAsync(30_000);
      manager.addObserver("a", "conn-2");

      await vi.advanceTimersByTimeAsync(60_000);
      expect(manager.has("a")).toBe(true);
    });

    it("cancels grace timer when getOrCreate is called", async () => {
      await manager.getOrCreate("a");
      manager.addObserver("a", "conn-1");
      manager.removeObserver("a", "conn-1");

      await vi.advanceTimersByTimeAsync(30_000);
      await manager.getOrCreate("a");

      await vi.advanceTimersByTimeAsync(60_000);
      expect(manager.has("a")).toBe(true);
    });

    it("does not start grace timer while busy", async () => {
      await manager.getOrCreate("a");
      manager.addObserver("a", "conn-1");
      manager.setBusy("a", true);
      manager.removeObserver("a", "conn-1");

      await vi.advanceTimersByTimeAsync(120_000);
      expect(manager.has("a")).toBe(true);
    });

    it("starts grace timer when setBusy(false) with no observers", async () => {
      await manager.getOrCreate("a");
      manager.setBusy("a", true);

      manager.setBusy("a", false);
      await vi.advanceTimersByTimeAsync(60_001);
      expect(manager.has("a")).toBe(false);
    });

    it("fires onRelease callback with 'grace' reason", async () => {
      const released: Array<[string, string]> = [];
      const mgr = new ConversationManager(
        createMockFactory(),
        { graceTimeoutMs: 100, idleTimeoutMs: 999_999, idleCheckIntervalMs: 999_999 },
        (id, reason) => released.push([id, reason]),
      );

      await mgr.getOrCreate("a");
      mgr.addObserver("a", "conn-1");
      mgr.removeObserver("a", "conn-1");

      await vi.advanceTimersByTimeAsync(101);
      expect(released).toEqual([["a", "grace"]]);
      await mgr.disposeAll();
    });
  });

  // ─── Idle Timeout (30min) ───

  describe("idle timeout", () => {
    it("releases idle session after 30 minutes", async () => {
      await manager.getOrCreate("a");

      await vi.advanceTimersByTimeAsync(30 * 60_000 + 60_001);
      expect(manager.has("a")).toBe(false);
    });

    it("does not release busy session", async () => {
      await manager.getOrCreate("a");
      manager.setBusy("a", true);

      await vi.advanceTimersByTimeAsync(30 * 60_000 + 60_001);
      expect(manager.has("a")).toBe(true);
    });

    it("resets idle timer on activity", async () => {
      await manager.getOrCreate("a");
      manager.addObserver("a", "conn-1");

      await vi.advanceTimersByTimeAsync(20 * 60_000);
      manager.setBusy("a", true);
      manager.setBusy("a", false);

      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect(manager.has("a")).toBe(true);

      await vi.advanceTimersByTimeAsync(11 * 60_000);
      expect(manager.has("a")).toBe(false);
    });

    it("fires onRelease callback with 'idle' reason", async () => {
      const released: Array<[string, string]> = [];
      const mgr = new ConversationManager(
        createMockFactory(),
        { graceTimeoutMs: 999_999, idleTimeoutMs: 1000, idleCheckIntervalMs: 500 },
        (id, reason) => released.push([id, reason]),
      );

      await mgr.getOrCreate("a");
      await vi.advanceTimersByTimeAsync(1501);
      expect(released).toEqual([["a", "idle"]]);
      await mgr.disposeAll();
    });
  });

  // ─── setBusy 与 grace 的交互 ───

  describe("busy and grace interaction", () => {
    it("setBusy(true) clears pending grace timer", async () => {
      await manager.getOrCreate("a");
      manager.addObserver("a", "conn-1");
      manager.removeObserver("a", "conn-1");

      await vi.advanceTimersByTimeAsync(30_000);
      manager.setBusy("a", true);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(manager.has("a")).toBe(true);
    });
  });

  // ─── Pending Queue (§4.5) ───

  describe("pending queue", () => {
    it("returns 'immediate' when session is not busy", async () => {
      await manager.getOrCreate("a");
      const executed: string[] = [];
      const status = manager.enqueue("a", {
        execute: async () => { executed.push("task"); },
        cancel: () => {},
      });
      expect(status).toBe("immediate");
      expect(executed).toHaveLength(0);
    });

    it("returns 'queued' when session is busy", async () => {
      await manager.getOrCreate("a");
      manager.setBusy("a", true);
      const status = manager.enqueue("a", {
        execute: async () => {},
        cancel: () => {},
      });
      expect(status).toBe("queued");
      expect(manager.pendingCount("a")).toBe(1);
    });

    it("returns 'full' when queue reaches maxPending", async () => {
      const mgr = new ConversationManager(createMockFactory(), {
        maxPending: 2,
        graceTimeoutMs: 60_000,
        idleTimeoutMs: 30 * 60_000,
        idleCheckIntervalMs: 999_999,
      });
      await mgr.getOrCreate("a");
      mgr.setBusy("a", true);

      expect(mgr.enqueue("a", { execute: async () => {}, cancel: () => {} })).toBe("queued");
      expect(mgr.enqueue("a", { execute: async () => {}, cancel: () => {} })).toBe("queued");
      expect(mgr.enqueue("a", { execute: async () => {}, cancel: () => {} })).toBe("full");
      await mgr.disposeAll();
    });

    it("requeues already durable work without consuming admission capacity twice", async () => {
      const mgr = new ConversationManager(createMockFactory(), {
        maxPending: 0,
        graceTimeoutMs: 60_000,
        idleTimeoutMs: 30 * 60_000,
        idleCheckIntervalMs: 999_999,
      });
      await mgr.getOrCreate("a");
      mgr.setBusy("a", true);

      expect(
        mgr.enqueue(
          "a",
          { source: "channel", execute: async () => {}, cancel: () => {} },
          { capacityReserved: true },
        ),
      ).toBe("queued");
      expect(mgr.pendingCount("a")).toBe(1);

      await mgr.disposeAll();
    });

    it("hands an accepted run back to durable recovery when local task construction fails", async () => {
      await manager.getOrCreate("a");
      const deferred = vi.fn();
      const cancelled = vi.fn();

      const admission = await manager.admitTurn({
        conversationId: "a",
        beforeEnqueue: async () => ({
          shouldEnqueue: true,
          runId: "run-deferred",
          onDeferred: deferred,
          onCancelled: cancelled,
        }),
        makeTask: () => {
          throw new Error("local scheduler construction failed");
        },
      });

      expect(admission).toMatchObject({
        status: "replayed",
        runId: "run-deferred",
      });
      expect(deferred).toHaveBeenCalledOnce();
      expect(cancelled).not.toHaveBeenCalled();
      expect(manager.list().find((entry) => entry.conversationId === "a")?.busy).toBe(
        false,
      );
    });

    it("advancement pending 不占用户 pending 上限，但仍进入同一串行队列", async () => {
      const mgr = new ConversationManager(createMockFactory(), {
        maxPending: 1,
        graceTimeoutMs: 60_000,
        idleTimeoutMs: 30 * 60_000,
        idleCheckIntervalMs: 999_999,
      });
      await mgr.getOrCreate("a");
      mgr.setBusy("a", true, "channel");

      expect(
        mgr.enqueue("a", { source: "channel", execute: async () => {}, cancel: () => {} }),
      ).toBe("queued");
      expect(
        mgr.enqueue("a", {
          source: "advancement",
          execute: async () => {},
          cancel: () => {},
        }),
      ).toBe("queued");
      expect(
        mgr.enqueue("a", { source: "channel", execute: async () => {}, cancel: () => {} }),
      ).toBe("full");
      expect(mgr.pendingCount("a")).toBe(2);

      await mgr.disposeAll();
    });

    it("dequeues next task when setBusy(false)", async () => {
      await manager.getOrCreate("a");
      manager.setBusy("a", true);

      const executed: string[] = [];
      manager.enqueue("a", {
        execute: async () => { executed.push("task-1"); },
        cancel: () => {},
      });
      manager.enqueue("a", {
        execute: async () => { executed.push("task-2"); },
        cancel: () => {},
      });

      expect(manager.pendingCount("a")).toBe(2);

      manager.setBusy("a", false);
      await vi.advanceTimersByTimeAsync(0);
      expect(executed).toEqual(["task-1"]);
      expect(manager.pendingCount("a")).toBe(1);

      manager.setBusy("a", false);
      await vi.advanceTimersByTimeAsync(0);
      expect(executed).toEqual(["task-1", "task-2"]);
      expect(manager.pendingCount("a")).toBe(0);
    });

    it("可以按来源取消 pending，不影响其它来源任务", async () => {
      await manager.getOrCreate("a");
      manager.setBusy("a", true, "channel");

      const cancelled: string[] = [];
      const executed: string[] = [];
      manager.enqueue("a", {
        source: "advancement",
        execute: async () => { executed.push("proxy"); },
        cancel: () => { cancelled.push("proxy"); },
      });
      manager.enqueue("a", {
        source: "channel",
        execute: async () => { executed.push("user"); },
        cancel: () => { cancelled.push("user"); },
      });

      await expect(manager.cancelPendingBySource("a", "advancement")).resolves.toBe(1);
      expect(cancelled).toEqual(["proxy"]);
      expect(manager.pendingCount("a")).toBe(1);

      manager.setBusy("a", false);
      await vi.advanceTimersByTimeAsync(0);
      expect(executed).toEqual(["user"]);
    });

    it("keeps queued work claimed until durable cancellation succeeds", async () => {
      await manager.getOrCreate("a");
      manager.setBusy("a", true, "channel");
      const local: string[] = [];
      manager.enqueue("a", {
        source: "advancement",
        execute: async () => {},
        cancel: () => local.push("fallback"),
        cancelLocally: () => local.push("local"),
        cancelDurably: async () => {
          throw new Error("durable cancellation unavailable");
        },
      });

      await expect(manager.cancelPendingBySource("a", "advancement")).rejects.toThrow(
        "durable cancellation unavailable",
      );
      expect(manager.pendingCount("a")).toBe(1);
      expect(local).toEqual([]);
    });

    it("abortInFlight 只中止当前运行，不清理 pending queue", async () => {
      await manager.getOrCreate("a");
      manager.setBusy("a", true, "advancement");

      const cancelled: string[] = [];
      const executed: string[] = [];
      manager.enqueue("a", {
        source: "channel",
        execute: async () => { executed.push("user"); },
        cancel: () => { cancelled.push("user"); },
      });

      expect(manager.abortInFlight("a", { kind: "user-cancel", source: "rpc" }))
        .toBe(true);
      expect(cancelled).toEqual([]);
      expect(manager.pendingCount("a")).toBe(1);

      manager.setBusy("a", false);
      await vi.advanceTimersByTimeAsync(0);
      expect(executed).toEqual(["user"]);
    });

    it("does not start grace timer while queue has pending tasks", async () => {
      await manager.getOrCreate("a");
      manager.setBusy("a", true);

      manager.enqueue("a", {
        execute: async () => {},
        cancel: () => {},
      });

      manager.setBusy("a", false);
      await vi.advanceTimersByTimeAsync(60_001);
      expect(manager.has("a")).toBe(true);
    });

    it("starts grace timer after queue drains with no observers", async () => {
      await manager.getOrCreate("a");
      manager.setBusy("a", true);

      manager.enqueue("a", {
        execute: async () => {},
        cancel: () => {},
      });

      manager.setBusy("a", false);
      await vi.advanceTimersByTimeAsync(0);

      manager.setBusy("a", false);
      await vi.advanceTimersByTimeAsync(60_001);
      expect(manager.has("a")).toBe(false);
    });

    it("delete in-flight 会话(busy)被拒返回 busy;pending 不被 delete 取消(取消是 abort 的职责)", async () => {
      await manager.getOrCreate("a");
      manager.setBusy("a", true);

      const cancelled: string[] = [];
      manager.enqueue("a", {
        execute: async () => {},
        cancel: () => { cancelled.push("task-1"); },
      });
      manager.enqueue("a", {
        execute: async () => {},
        cancel: () => { cancelled.push("task-2"); },
      });

      // 不可拔掉在飞会话——delete 返回 busy,pending 原样保留(否则 in-flight
      // turn 的 complete 组播到删后空名册,发起端永等不到)
      expect(await manager.delete("a")).toBe("busy");
      expect(cancelled).toEqual([]);
      expect(manager.pendingCount("a")).toBe(2);

      // 取消由 abort 承担(与"先 abort 再删"的纪律一致)
      manager.abort("a");
      expect(cancelled).toEqual(["task-1", "task-2"]);
    });

    it("cancels all pending tasks on disposeAll", async () => {
      await manager.getOrCreate("a");
      manager.setBusy("a", true);

      const cancelled: string[] = [];
      manager.enqueue("a", {
        execute: async () => {},
        cancel: () => { cancelled.push("task-1"); },
      });

      await manager.disposeAll();
      expect(cancelled).toEqual(["task-1"]);
    });

    it("list() includes pendingCount", async () => {
      await manager.getOrCreate("a");
      manager.setBusy("a", true);
      manager.enqueue("a", { execute: async () => {}, cancel: () => {} });

      const list = manager.list();
      expect(list[0]!.pendingCount).toBe(1);
    });

    it("returns 'full' for unknown conversation", async () => {
      const status = manager.enqueue("nope", {
        execute: async () => {},
        cancel: () => {},
      });
      expect(status).toBe("full");
    });

    it("abort 期间的 pending 被清空 + 各 cancel hook 被调,后续 setBusy(false) 不再 dequeue", async () => {
      // 反映 spec:abort = 用户说"停",pending(已发未跑)也是用户期待 abort 的目标。
      // 旧实现"abort 不清 pending,后续仍 dequeue 跑"违背语义,新实现纠正。
      await manager.getOrCreate("a");
      manager.setBusy("a", true);

      const executed: string[] = [];
      const cancelled: string[] = [];
      manager.enqueue("a", {
        execute: async () => { executed.push("queued-task"); },
        cancel: () => { cancelled.push("queued-task"); },
      });

      const result = manager.abort("a");
      manager.setBusy("a", false);
      await vi.advanceTimersByTimeAsync(0);

      expect(result.abortedInFlight).toBe(true);
      expect(result.cancelledPending).toBe(1);
      expect(cancelled).toEqual(["queued-task"]);
      expect(executed).toEqual([]);
      expect(manager.pendingCount("a")).toBe(0);
    });

    it("applies a durable run cancellation without removing sibling runs", async () => {
      await manager.getOrCreate("a");
      manager.setBusy("a", true);
      const cancelled: string[] = [];
      const duplicateDurableCancels: string[] = [];
      manager.enqueue("a", {
        durableRunId: "run-1",
        execute: async () => {},
        cancel: () => duplicateDurableCancels.push("run-1"),
        cancelLocally: () => cancelled.push("run-1"),
      });
      manager.enqueue("a", {
        durableRunId: "run-2",
        execute: async () => {},
        cancel: () => duplicateDurableCancels.push("run-2"),
        cancelLocally: () => cancelled.push("run-2"),
      });

      const result = manager.applyDurableCancellation("a", "run-1", {
        kind: "user-cancel",
        source: "rpc",
      });

      expect(result).toEqual({ abortedInFlight: false, cancelledPending: 1 });
      expect(cancelled).toEqual(["run-1"]);
      expect(duplicateDurableCancels).toEqual([]);
      expect(manager.pendingCount("a")).toBe(1);
    });

    it("applies an exact durable cancellation only to the matching active run", async () => {
      await manager.getOrCreate("a");
      const aborted: string[] = [];
      const duplicateDurableCancels: string[] = [];
      const admission = await manager.admitTurn({
        conversationId: "a",
        beforeEnqueue: async () => ({
          shouldEnqueue: true,
          runId: "run-active",
          onCancelled: () => duplicateDurableCancels.push("run-active"),
        }),
        makeTask: () => ({
          execute: async () => {},
          cancel: () => duplicateDurableCancels.push("local"),
          abort: () => {
            aborted.push("run-active");
            return true;
          },
        }),
      });
      expect(admission.status).toBe("immediate");

      expect(
        manager.applyDurableCancellation("a", "run-sibling", {
          kind: "user-cancel",
          source: "rpc",
        }),
      ).toEqual({ abortedInFlight: false, cancelledPending: 0 });
      expect(aborted).toEqual([]);

      expect(
        manager.applyDurableCancellation("a", "run-active", {
          kind: "user-cancel",
          source: "rpc",
        }),
      ).toMatchObject({ abortedInFlight: true, cancelledPending: 0 });
      expect(aborted).toEqual(["run-active"]);
      expect(duplicateDurableCancels).toEqual([]);
    });
  });

  // ─── AbortResult 双维度 + abortAll/abortAllAndWait ───

  describe("abort 双维度 + abortAll", () => {
    it("纯 idle session(无 in-flight 无 pending)→ 双零", async () => {
      await manager.getOrCreate("a");
      // session 创建后 busy=false,无 pending → abort 应该是 nooop 维度
      // mock runtime.abort() 永返 true,但实际应:in-flight 维度仅在 in-flight 时返 true
      // 真实 SessionRuntime 在 idle 时返 false;此 mock 简化,本测试覆盖 ConversationManager
      // 自身的 pending 维度
      const result = manager.abort("a");
      expect(result.cancelledPending).toBe(0);
    });

    it("pending only(无 in-flight,有 pending)→ pending 全清 + cancel hook 全调", async () => {
      await manager.getOrCreate("a");
      manager.setBusy("a", true);
      const cancelled: number[] = [];
      manager.enqueue("a", { execute: async () => {}, cancel: () => cancelled.push(1) });
      manager.enqueue("a", { execute: async () => {}, cancel: () => cancelled.push(2) });
      manager.enqueue("a", { execute: async () => {}, cancel: () => cancelled.push(3) });

      const result = manager.abort("a");
      expect(result.cancelledPending).toBe(3);
      expect(cancelled).toEqual([1, 2, 3]);
      expect(manager.pendingCount("a")).toBe(0);
    });

    it("一个 task.cancel hook 抛错不影响其它 task 被 cancel", async () => {
      await manager.getOrCreate("a");
      manager.setBusy("a", true);
      const cancelled: number[] = [];
      manager.enqueue("a", { execute: async () => {}, cancel: () => cancelled.push(1) });
      manager.enqueue("a", {
        execute: async () => {},
        cancel: () => { throw new Error("hook failure"); },
      });
      manager.enqueue("a", { execute: async () => {}, cancel: () => cancelled.push(3) });

      const result = manager.abort("a");
      expect(result.cancelledPending).toBe(3);
      expect(cancelled).toEqual([1, 3]);
    });

    it("session 不存在 → 双零,不抛", () => {
      const result = manager.abort("ghost");
      expect(result).toEqual({ abortedInFlight: false, cancelledPending: 0 });
    });

    it("abortAll 与单 session abort 行为对称:in-flight 全 fire + 各 pending 全清", async () => {
      await manager.getOrCreate("a");
      await manager.getOrCreate("b");
      await manager.getOrCreate("c");

      manager.setBusy("a", true);
      manager.setBusy("c", true);
      const cancelledA: string[] = [];
      const cancelledC: string[] = [];
      manager.enqueue("a", { execute: async () => {}, cancel: () => cancelledA.push("a1") });
      manager.enqueue("c", { execute: async () => {}, cancel: () => cancelledC.push("c1") });
      manager.enqueue("c", { execute: async () => {}, cancel: () => cancelledC.push("c2") });

      const aborted = manager.abortAll({ kind: "external", origin: "scheduler-shutdown" });

      // mock runtime.abort 永返 true → 3 个 session 都被算作 in-flight aborted
      expect(aborted).toBe(3);
      expect(cancelledA).toEqual(["a1"]);
      expect(cancelledC).toEqual(["c1", "c2"]);
      expect(manager.pendingCount("a")).toBe(0);
      expect(manager.pendingCount("c")).toBe(0);
    });
  });

  describe("abortAllAndWait — event-driven drain", () => {
    it("全 idle 时立即返回(走 fast path)", async () => {
      await manager.getOrCreate("a");
      const aborted = await manager.abortAllAndWait({
        kind: "external",
        origin: "scheduler-shutdown",
      });
      expect(aborted).toBeGreaterThanOrEqual(0);
    });

    it("does not release queued durable work when shutdown cancellation fails", async () => {
      await manager.getOrCreate("a");
      manager.setBusy("a", true);
      const cancelLocally = vi.fn();
      manager.enqueue("a", {
        source: "interactive",
        execute: async () => {},
        cancel: cancelLocally,
        cancelLocally,
        cancelDurably: async () => {
          throw new Error("durable shutdown cancellation failed");
        },
      });

      await expect(
        manager.abortAllAndWait({ kind: "external", origin: "scheduler-shutdown" }),
      ).rejects.toThrow("durable shutdown cancellation failed");
      expect(manager.pendingCount("a")).toBe(1);
      expect(cancelLocally).not.toHaveBeenCalled();
    });

    it("applies one total shutdown budget when durable cancellation never settles", async () => {
      vi.useRealTimers();
      try {
        const mgr = new ConversationManager(createMockFactory(), {
          graceTimeoutMs: 60_000,
          idleTimeoutMs: 30 * 60_000,
          idleCheckIntervalMs: 60_000,
        });
        try {
          await mgr.getOrCreate("a");
          mgr.setBusy("a", true);
          const cancelLocally = vi.fn();
          mgr.enqueue("a", {
            source: "interactive",
            execute: async () => {},
            cancel: cancelLocally,
            cancelLocally,
            cancelDurably: () => new Promise<void>(() => {}),
          });

          const startedAt = Date.now();
          await expect(
            mgr.abortAllAndWait(
              { kind: "external", origin: "scheduler-shutdown" },
              40,
            ),
          ).resolves.toBe(1);
          expect(Date.now() - startedAt).toBeLessThan(500);
          expect(mgr.pendingCount("a")).toBe(1);
          expect(cancelLocally).not.toHaveBeenCalled();
        } finally {
          await mgr.disposeAll();
        }
      } finally {
        vi.useFakeTimers();
      }
    });

    it("applies a durable cancellation that settles after the shutdown budget", async () => {
      vi.useRealTimers();
      try {
        const mgr = new ConversationManager(createMockFactory(), {
          graceTimeoutMs: 60_000,
          idleTimeoutMs: 30 * 60_000,
          idleCheckIntervalMs: 60_000,
        });
        try {
          await mgr.getOrCreate("a");
          mgr.setBusy("a", true);
          let settle!: () => void;
          const durable = new Promise<void>((resolve) => {
            settle = resolve;
          });
          const cancelLocally = vi.fn();
          mgr.enqueue("a", {
            source: "interactive",
            execute: async () => {},
            cancel: cancelLocally,
            cancelLocally,
            cancelDurably: () => durable,
          });

          await expect(
            mgr.abortAllAndWait(
              { kind: "external", origin: "scheduler-shutdown" },
              20,
            ),
          ).resolves.toBe(1);
          expect(mgr.pendingCount("a")).toBe(1);
          expect(cancelLocally).not.toHaveBeenCalled();

          settle();
          await vi.waitFor(() => {
            expect(cancelLocally).toHaveBeenCalledOnce();
            expect(mgr.pendingCount("a")).toBe(0);
          });
        } finally {
          await mgr.disposeAll();
        }
      } finally {
        vi.useFakeTimers();
      }
    });

    it("stops a timed-out queued run even if it starts before durable cancellation settles", async () => {
      vi.useRealTimers();
      try {
        const mgr = new ConversationManager(createMockFactory(), {
          graceTimeoutMs: 60_000,
          idleTimeoutMs: 30 * 60_000,
          idleCheckIntervalMs: 60_000,
        });
        try {
          await mgr.getOrCreate("a");
          mgr.setBusy("a", true);
          let settle!: () => void;
          const durable = new Promise<void>((resolve) => {
            settle = resolve;
          });
          let started!: () => void;
          const startedGate = new Promise<void>((resolve) => {
            started = resolve;
          });
          let finish!: () => void;
          const executionGate = new Promise<void>((resolve) => {
            finish = resolve;
          });
          const abort = vi.fn(() => true);
          const cancelLocally = vi.fn();
          mgr.enqueue("a", {
            source: "interactive",
            durableRunId: "run-late",
            execute: async () => {
              started();
              await executionGate;
              mgr.setBusy("a", false);
            },
            abort,
            cancel: cancelLocally,
            cancelLocally,
            cancelDurably: () => durable,
          });

          await expect(
            mgr.abortAllAndWait(
              { kind: "external", origin: "scheduler-shutdown" },
              20,
            ),
          ).resolves.toBe(1);
          mgr.setBusy("a", false);
          await startedGate;
          settle();
          await vi.waitFor(() => {
            expect(abort).toHaveBeenCalledOnce();
            expect(cancelLocally).toHaveBeenCalledOnce();
          });
          finish();
          await vi.waitFor(() => expect(mgr.getSession("a")?.busy).toBe(false));
        } finally {
          await mgr.disposeAll();
        }
      } finally {
        vi.useFakeTimers();
      }
    });

    it("有 busy session → setBusy(false) 触发 drain resolve(无需轮询)", async () => {
      vi.useRealTimers();
      try {
        const mgr = new ConversationManager(createMockFactory(), {
          graceTimeoutMs: 60_000,
          idleTimeoutMs: 30 * 60_000,
          idleCheckIntervalMs: 60_000,
        });
        try {
          await mgr.getOrCreate("a");
          mgr.setBusy("a", true);

          const drainPromise = mgr.abortAllAndWait(
            { kind: "external", origin: "scheduler-shutdown" },
            5_000,
          );

          // 等待短暂时间确认 drain 还没 resolve
          await new Promise((r) => setTimeout(r, 30));
          let drained = false;
          drainPromise.then(() => { drained = true; });
          await new Promise((r) => setTimeout(r, 10));
          expect(drained).toBe(false);

          // 触发 setBusy(false) → drainResolver 应被调
          mgr.setBusy("a", false);

          const aborted = await drainPromise;
          expect(aborted).toBe(1);
        } finally {
          await mgr.disposeAll();
        }
      } finally {
        vi.useFakeTimers();
      }
    });

    it("超时直接返回不抛(避免 grace 类工具 hang 关停链)", async () => {
      vi.useRealTimers();
      try {
        const mgr = new ConversationManager(createMockFactory(), {
          graceTimeoutMs: 60_000,
          idleTimeoutMs: 30 * 60_000,
          idleCheckIntervalMs: 60_000,
        });
        try {
          await mgr.getOrCreate("a");
          mgr.setBusy("a", true);

          const aborted = await mgr.abortAllAndWait(
            { kind: "external", origin: "scheduler-shutdown" },
            50, // 50ms 超时
          );

          expect(aborted).toBe(1);
          // session 仍 busy,但 abortAllAndWait 不抛
          expect(mgr.list()[0]!.busy).toBe(true);
        } finally {
          await mgr.disposeAll();
        }
      } finally {
        vi.useFakeTimers();
      }
    });
  });

  // ─── Prefix quiesce ───

  describe("quiescePrefix", () => {
    it("释放匹配前缀的 idle 会话并持闸到 disposer 调用", async () => {
      const disposed: string[] = [];
      const mgr = new ConversationManager(
        {
          async create(sessionId) {
            const runtime = createMockRuntime(sessionId);
            return {
              ...runtime,
              async dispose() {
                disposed.push(sessionId);
                await runtime.dispose?.();
              },
            } as SessionRuntime;
          },
        },
        {
          graceTimeoutMs: 60_000,
          idleTimeoutMs: 30 * 60_000,
          idleCheckIntervalMs: 999_999,
        },
      );

      await mgr.getOrCreate("ws:scene-a:one");
      await mgr.getOrCreate("ws:scene-a:two");
      await mgr.getOrCreate("ws:scene-b:one");

      const release = await mgr.quiescePrefix("ws:scene-a:");

      expect(disposed.sort()).toEqual(["ws:scene-a:one", "ws:scene-a:two"]);
      expect(mgr.has("ws:scene-a:one")).toBe(false);
      expect(mgr.has("ws:scene-a:two")).toBe(false);
      expect(mgr.has("ws:scene-b:one")).toBe(true);

      await expect(mgr.getOrCreate("ws:scene-a:new")).rejects.toBeInstanceOf(
        WorksceneBusyError,
      );
      expect(
        mgr.enqueue("ws:scene-a:new", {
          execute: async () => {},
          cancel: () => {},
        }),
      ).toBe("busy");
      await expect(mgr.quiescePrefix("ws:scene-a:")).rejects.toBeInstanceOf(
        WorksceneBusyError,
      );

      release();
      await expect(mgr.getOrCreate("ws:scene-a:new")).resolves.toBeDefined();
      await mgr.disposeAll();
    });

    it("dispose 抛错仍完成 quiesce 释放并继续释放同前缀其它 idle 会话", async () => {
      const disposed: string[] = [];
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const mgr = new ConversationManager(
        {
          async create(sessionId) {
            const runtime = createMockRuntime(sessionId);
            return {
              ...runtime,
              async dispose() {
                disposed.push(sessionId);
                if (sessionId === "ws:scene-a:bad-dispose") {
                  throw new Error("flush failed");
                }
                await runtime.dispose?.();
              },
            } as SessionRuntime;
          },
        },
        {
          graceTimeoutMs: 60_000,
          idleTimeoutMs: 30 * 60_000,
          idleCheckIntervalMs: 999_999,
        },
      );

      try {
        await mgr.getOrCreate("ws:scene-a:bad-dispose");
        await mgr.getOrCreate("ws:scene-a:good-dispose");

        const release = await mgr.quiescePrefix("ws:scene-a:");

        expect(disposed.sort()).toEqual([
          "ws:scene-a:bad-dispose",
          "ws:scene-a:good-dispose",
        ]);
        expect(mgr.has("ws:scene-a:bad-dispose")).toBe(false);
        expect(mgr.has("ws:scene-a:good-dispose")).toBe(false);
        expect(errorSpy).toHaveBeenCalledWith(
          "[ConversationManager.quiescePrefix] runtime.dispose failed:",
          expect.any(Error),
        );
        await expect(mgr.getOrCreate("ws:scene-a:new")).rejects.toBeInstanceOf(
          WorksceneBusyError,
        );

        release();
        await expect(mgr.getOrCreate("ws:scene-a:new")).resolves.toBeDefined();
      } finally {
        await mgr.disposeAll();
        errorSpy.mockRestore();
      }
    });

    it("creating 命中前缀时直接 BUSY,不会等待旧运行体创建完成", async () => {
      const gate = deferred();
      const mgr = new ConversationManager(
        {
          async create(sessionId) {
            await gate.promise;
            return createMockRuntime(sessionId);
          },
        },
        {
          graceTimeoutMs: 60_000,
          idleTimeoutMs: 30 * 60_000,
          idleCheckIntervalMs: 999_999,
        },
      );

      const creating = mgr.getOrCreate("ws:scene-a:creating");
      await Promise.resolve();

      await expect(mgr.quiescePrefix("ws:scene-a:")).rejects.toBeInstanceOf(
        WorksceneBusyError,
      );

      gate.resolve();
      await expect(creating).resolves.toBeDefined();
      await mgr.disposeAll();
    });

    it("无活跃会话但存在 observer 时直接 BUSY", async () => {
      const mgr = new ConversationManager(createMockFactory(), {
        graceTimeoutMs: 60_000,
        idleTimeoutMs: 30 * 60_000,
        idleCheckIntervalMs: 999_999,
      });

      expect(
        mgr.addObserver("ws:scene-a:idle", "conn-1", { allowInactive: true }),
      ).toBe(true);

      await expect(mgr.quiescePrefix("ws:scene-a:")).rejects.toBeInstanceOf(
        WorksceneBusyError,
      );
      expect(mgr.getObserverCount("ws:scene-a:idle")).toBe(1);
      await mgr.disposeAll();
    });

    it("active busy 会话命中前缀时直接 BUSY", async () => {
      const mgr = new ConversationManager(createMockFactory(), {
        graceTimeoutMs: 60_000,
        idleTimeoutMs: 30 * 60_000,
        idleCheckIntervalMs: 999_999,
      });

      await mgr.getOrCreate("ws:scene-a:busy");
      mgr.setBusy("ws:scene-a:busy", true);

      await expect(mgr.quiescePrefix("ws:scene-a:")).rejects.toBeInstanceOf(
        WorksceneBusyError,
      );

      expect(mgr.has("ws:scene-a:busy")).toBe(true);
      expect(mgr.pendingCount("ws:scene-a:busy")).toBe(0);
      mgr.setBusy("ws:scene-a:busy", false);
      await mgr.disposeAll();
    });

    it("pending queue 命中前缀时直接 BUSY,不丢弃排队输入", async () => {
      const mgr = new ConversationManager(createMockFactory(), {
        graceTimeoutMs: 60_000,
        idleTimeoutMs: 30 * 60_000,
        idleCheckIntervalMs: 999_999,
      });
      const session = await mgr.getOrCreate("ws:scene-a:pending");
      mgr.setBusy("ws:scene-a:pending", true);
      const cancelled: string[] = [];
      expect(
        mgr.enqueue("ws:scene-a:pending", {
          execute: async () => {},
          cancel: () => {
            cancelled.push("pending");
          },
        }),
      ).toBe("queued");
      session.busy = false;

      await expect(mgr.quiescePrefix("ws:scene-a:")).rejects.toBeInstanceOf(
        WorksceneBusyError,
      );

      expect(mgr.pendingCount("ws:scene-a:pending")).toBe(1);
      expect(cancelled).toEqual([]);
      await mgr.disposeAll();
    });

    it("等待所有 idle 会话 dispose 完成后才返回 disposer", async () => {
      const gate = deferred();
      const disposed: string[] = [];
      const mgr = new ConversationManager(
        {
          async create(sessionId) {
            const runtime = createMockRuntime(sessionId);
            return {
              ...runtime,
              async dispose() {
                disposed.push(sessionId);
                await gate.promise;
                await runtime.dispose?.();
              },
            } as SessionRuntime;
          },
        },
        {
          graceTimeoutMs: 60_000,
          idleTimeoutMs: 30 * 60_000,
          idleCheckIntervalMs: 999_999,
        },
      );
      await mgr.getOrCreate("ws:scene-a:slow-dispose");

      let completed = false;
      const quiesce = mgr.quiescePrefix("ws:scene-a:").then((release) => {
        completed = true;
        return release;
      });
      await Promise.resolve();

      expect(disposed).toEqual(["ws:scene-a:slow-dispose"]);
      expect(completed).toBe(false);
      gate.resolve();
      const release = await quiesce;
      expect(completed).toBe(true);
      release();
      await mgr.disposeAll();
    });

    it("闸持有期间拦截 admitTurn 与 observer 注册", async () => {
      const mgr = new ConversationManager(createMockFactory(), {
        graceTimeoutMs: 60_000,
        idleTimeoutMs: 30 * 60_000,
        idleCheckIntervalMs: 999_999,
      });

      const release = await mgr.quiescePrefix("ws:scene-a:");

      await expect(
        mgr.admitTurn({
          conversationId: "ws:scene-a:turn",
          exists: async () => true,
          makeTask: () => ({
            execute: async () => {},
            cancel: () => {},
          }),
        }),
      ).rejects.toBeInstanceOf(WorksceneBusyError);
      expect(
        mgr.addObserver("ws:scene-a:turn", "conn-1", { allowInactive: true }),
      ).toBe(false);

      release();
      await mgr.disposeAll();
    });
  });

  // ─── Ephemeral + recordTurn + promote ───

  describe("ephemeral sessions", () => {
    it("creates ephemeral session that skips persistence callbacks", async () => {
      const loaded: string[] = [];
      const inited: string[] = [];
      const ensured: string[] = [];
      const mgr = new ConversationManager(createMockFactory(), {
        graceTimeoutMs: 60_000,
        idleTimeoutMs: 30 * 60_000,
        idleCheckIntervalMs: 999_999,
      }, {
        loadHistory: async (id) => { loaded.push(id); return undefined; },
        initTranscript: async (id) => { inited.push(id); },
        ensureConversation: async (id) => { ensured.push(id); },
        // 构造守卫要求：有持久化意图必须配 appendRun。
        // 本测试只验证 ephemeral 隔离行为，appendRun 是 no-op 占位。
        appendRun: async () => ({ runIndex: 0, shardId: "000001" }),
      });

      const session = await mgr.getOrCreate(undefined, { ephemeral: true });
      expect(session.ephemeral).toBe(true);
      expect(loaded).toEqual([]);
      expect(inited).toEqual([]);
      expect(ensured).toEqual([]);
      await mgr.disposeAll();
    });

    it("ephemeral session accumulates pendingRuns instead of persisting", async () => {
      const persisted: unknown[] = [];
      const mgr = new ConversationManager(createMockFactory(), {
        graceTimeoutMs: 60_000,
        idleTimeoutMs: 30 * 60_000,
        idleCheckIntervalMs: 999_999,
      }, {
        appendRun: async (_cid, record) => {
          persisted.push(record);
          return { runIndex: persisted.length - 1, shardId: "000001" };
        },
      });

      const session = await mgr.getOrCreate("eph-1", { ephemeral: true });
      const mockRecord = {
        timestamp: new Date().toISOString(),
        messages: [
          { role: "user" as const, content: [{ type: "text" as const, text: "hi" }] },
          { role: "assistant" as const, content: [{ type: "text" as const, text: "hello" }] },
        ],
        usage: { inputTokens: 1, outputTokens: 1 },
      };

      await mgr.recordTurn("eph-1", mockRecord);

      expect(persisted).toHaveLength(0);
      expect(session.pendingRuns.size).toBe(1);
      expect(session.turnCount).toBe(1);
      await mgr.disposeAll();
    });

    it("promote 把队首的 provisionalRunIndex 作为 expectedRunIndex 传给存储（重试的稳定身份）", async () => {
      const options: unknown[] = [];
      let next = 0;
      const mgr = new ConversationManager(createMockFactory(), {
        graceTimeoutMs: 60_000,
        idleTimeoutMs: 30 * 60_000,
        idleCheckIntervalMs: 999_999,
      }, {
        appendRun: async (_cid, _record, opts) => {
          options.push(opts);
          return { runIndex: next++, shardId: "000001" };
        },
      });
      await mgr.getOrCreate("eph-expected", { ephemeral: true });
      const record = (text: string) => ({
        timestamp: new Date().toISOString(),
        messages: [{ role: "user" as const, content: [{ type: "text" as const, text }] }],
      });
      await mgr.recordTurn("eph-expected", record("a"));
      await mgr.recordTurn("eph-expected", record("b"));
      expect(options).toEqual([{ expectedRunIndex: 0 }, { expectedRunIndex: 1 }]);
      await mgr.disposeAll();
    });

    it("持久会话 recordTurn 结果未知 → 下一轮开始前从已发布状态重建窗口，运行体保留", async () => {
      let loads = 0;
      const mgr = new ConversationManager(createMockFactory(), {
        graceTimeoutMs: 60_000,
        idleTimeoutMs: 30 * 60_000,
        idleCheckIntervalMs: 999_999,
      }, {
        loadHistory: async () => { loads++; return loads === 1 ? undefined : { bootstrap: null, turnCount: 7 }; },
        appendRun: async () => { throw new TranscriptOutcomeUnknownError("unknown"); },
      });
      const session = await mgr.getOrCreate("persist-unknown");
      const runtime = session.runtime;
      const windowBefore = session.window;
      await expect(mgr.recordTurn("persist-unknown", {
        timestamp: new Date().toISOString(),
        messages: [{ role: "user" as const, content: [{ type: "text" as const, text: "q" }] }],
      })).rejects.toBeInstanceOf(TranscriptOutcomeUnknownError);
      expect(session.viewStale).toBe(true);
      await mgr.prepareRuntimeProjectionForTurn("persist-unknown");
      expect(loads).toBe(2);
      expect(session.viewStale).toBe(false);
      expect(session.window).not.toBe(windowBefore);
      expect(session.turnCount).toBe(7);
      expect(session.runtime).toBe(runtime);
      await mgr.disposeAll();
    });

    it("ephemeral acceptRun 携 provisional runIndex（pending 队列序号），promote 对账一致时静默", async () => {
      const runtime = createMockRuntime("eph-prov");
      const factory: RuntimeFactory = { create: async () => runtime };

      let next = 0;
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const mgr = new ConversationManager(factory, {
          graceTimeoutMs: 60_000,
          idleTimeoutMs: 30 * 60_000,
          idleCheckIntervalMs: 999_999,
        }, {
          // 全新 transcript：store 从 0 顺序分配 —— 与 provisional 必然一致
          appendRun: async () => ({ runIndex: next++, shardId: "000001" }),
        });

        const session = await mgr.getOrCreate("eph-prov", { ephemeral: true });
        // 窗口归 manager：经真窗口的 acceptRun 观测接受协议携带的 runIndex
        const accepted: Array<number | undefined> = [];
        const origAccept = session.window.acceptRun.bind(session.window);
        vi.spyOn(session.window, "acceptRun").mockImplementation((input) => {
          accepted.push(input.runIndex);
          return origAccept(input);
        });
        const makeRecord = (idx: number) => ({
          timestamp: new Date().toISOString(),
          messages: [
            { role: "user" as const, content: [{ type: "text" as const, text: `q${idx}` }] },
            { role: "assistant" as const, content: [{ type: "text" as const, text: `a${idx}` }] },
          ],
        });
        await mgr.recordTurn("eph-prov", makeRecord(0));
        await mgr.recordTurn("eph-prov", makeRecord(1)); // 触发 auto-promote

        // 窗口配对恒有 runIndex（折叠覆盖锚点在 ephemeral 期就成立）
        expect(accepted).toEqual([0, 1]);
        // FIFO flush 到全新 transcript：对账一致，零告警
        expect(warnSpy).not.toHaveBeenCalled();
        await mgr.disposeAll();
      } finally {
        warnSpy.mockRestore();
      }
    });

    it("promote 对账不一致（transcript 非全新）→ warn 暴露窗口锚与持久化错位", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        let next = 5; // 模拟同 id 旧 transcript 已有 5 条 —— store 从 5 继续分配
        const mgr = new ConversationManager(createMockFactory(), {
          graceTimeoutMs: 60_000,
          idleTimeoutMs: 30 * 60_000,
          idleCheckIntervalMs: 999_999,
        }, {
          appendRun: async () => ({ runIndex: next++, shardId: "000001" }),
        });

        const session = await mgr.getOrCreate("eph-stale", { ephemeral: true });
        const mockRecord = {
          timestamp: new Date().toISOString(),
          messages: [
            { role: "user" as const, content: [{ type: "text" as const, text: "hi" }] },
            { role: "assistant" as const, content: [{ type: "text" as const, text: "yo" }] },
          ],
        };
        session.pendingRuns.enqueue(mockRecord); // 缓冲定格 provisional = 0

        await mgr.promote("eph-stale");
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(String(warnSpy.mock.calls[0]![0])).toContain("对账不一致");
        await mgr.disposeAll();
      } finally {
        warnSpy.mockRestore();
      }
    });

    it("auto-promotes ephemeral session on 2nd turn", async () => {
      const persisted: Array<{ cid: string; record: unknown }> = [];
      const inited: string[] = [];
      const mgr = new ConversationManager(createMockFactory(), {
        graceTimeoutMs: 60_000,
        idleTimeoutMs: 30 * 60_000,
        idleCheckIntervalMs: 999_999,
      }, {
        appendRun: async (cid, record) => {
          persisted.push({ cid, record });
          return { runIndex: persisted.length - 1, shardId: "000001" };
        },
        initTranscript: async (id) => { inited.push(id); },
      });

      const session = await mgr.getOrCreate("eph-auto", { ephemeral: true });
      const makeRecord = (idx: number) => ({
        timestamp: new Date().toISOString(),
        messages: [
          { role: "user" as const, content: [{ type: "text" as const, text: `q${idx}` }] },
          { role: "assistant" as const, content: [{ type: "text" as const, text: `a${idx}` }] },
        ],
        usage: { inputTokens: 1, outputTokens: 1 },
      });

      await mgr.recordTurn("eph-auto", makeRecord(0));
      expect(session.ephemeral).toBe(true);
      expect(inited).toEqual([]);

      await mgr.recordTurn("eph-auto", makeRecord(1));
      expect(session.ephemeral).toBe(false);
      expect(inited).toEqual(["eph-auto"]);
      expect(persisted).toHaveLength(2);
      expect(session.pendingRuns.size).toBe(0);
      expect(session.turnCount).toBe(2);
      await mgr.disposeAll();
    });

    it("promote() flushes pendingRuns and calls initTranscript", async () => {
      const persisted: unknown[] = [];
      const inited: string[] = [];
      const mgr = new ConversationManager(createMockFactory(), {
        graceTimeoutMs: 60_000,
        idleTimeoutMs: 30 * 60_000,
        idleCheckIntervalMs: 999_999,
      }, {
        appendRun: async (_cid, record) => {
          persisted.push(record);
          return { runIndex: persisted.length - 1, shardId: "000001" };
        },
        initTranscript: async (id) => { inited.push(id); },
      });

      const session = await mgr.getOrCreate("eph-promote", { ephemeral: true });
      const mockRecord = {
        timestamp: new Date().toISOString(),
        messages: [
          { role: "user" as const, content: [{ type: "text" as const, text: "hi" }] },
          { role: "assistant" as const, content: [{ type: "text" as const, text: "hello" }] },
        ],
        usage: { inputTokens: 1, outputTokens: 1 },
      };
      session.pendingRuns.enqueue(mockRecord);

      const result = await mgr.promote("eph-promote");
      expect(result).toBe(true);
      expect(session.ephemeral).toBe(false);
      expect(inited).toEqual(["eph-promote"]);
      expect(persisted).toHaveLength(1);
      expect(session.pendingRuns.size).toBe(0);
      await mgr.disposeAll();
    });

    it("promote() ensures persistent identity before flushing when directory hook exists", async () => {
      const calls: string[] = [];
      const mgr = new ConversationManager(createMockFactory(), {
        graceTimeoutMs: 60_000,
        idleTimeoutMs: 30 * 60_000,
        idleCheckIntervalMs: 999_999,
      }, {
        ensureConversation: async (id) => { calls.push(`ensure:${id}`); },
        initTranscript: async (id) => { calls.push(`init:${id}`); },
        appendRun: async (_cid, record) => {
          const first = record.messages[0]!.content[0]!;
          calls.push(first.type === "text" ? `append:${first.text}` : "append:?");
          return { runIndex: calls.filter((c) => c.startsWith("append:")).length - 1, shardId: "000001" };
        },
      });

      const session = await mgr.getOrCreate("eph-ensure", { ephemeral: true });
      session.pendingRuns.enqueue({
        timestamp: new Date().toISOString(),
        messages: [
          { role: "user" as const, content: [{ type: "text" as const, text: "q0" }] },
          { role: "assistant" as const, content: [{ type: "text" as const, text: "a0" }] },
        ],
      });

      await mgr.promote("eph-ensure");

      expect(calls).toEqual(["ensure:eph-ensure", "append:q0"]);
      expect(session.ephemeral).toBe(false);
      await mgr.disposeAll();
    });

    it("promote() returns false for non-ephemeral session", async () => {
      const result = await manager.promote("nope");
      expect(result).toBe(false);

      await manager.getOrCreate("persistent");
      const result2 = await manager.promote("persistent");
      expect(result2).toBe(false);
    });

    it("persistent session persists run immediately via recordTurn", async () => {
      const persisted: Array<{ cid: string; record: unknown }> = [];
      const mgr = new ConversationManager(createMockFactory(), {
        graceTimeoutMs: 60_000,
        idleTimeoutMs: 30 * 60_000,
        idleCheckIntervalMs: 999_999,
      }, {
        appendRun: async (cid, record) => {
          persisted.push({ cid, record });
          return { runIndex: persisted.length - 1, shardId: "000001" };
        },
      });

      await mgr.getOrCreate("persist-1");
      const mockRecord = {
        timestamp: new Date().toISOString(),
        messages: [
          { role: "user" as const, content: [{ type: "text" as const, text: "hi" }] },
          { role: "assistant" as const, content: [{ type: "text" as const, text: "hello" }] },
        ],
        usage: { inputTokens: 1, outputTokens: 1 },
      };

      await mgr.recordTurn("persist-1", mockRecord);
      expect(persisted).toHaveLength(1);
      expect(persisted[0]!.cid).toBe("persist-1");

      const session = mgr.getSession("persist-1")!;
      expect(session.turnCount).toBe(1);
      await mgr.disposeAll();
    });

    it("list() includes ephemeral field", async () => {
      const mgr = new ConversationManager(createMockFactory(), {
        graceTimeoutMs: 60_000,
        idleTimeoutMs: 30 * 60_000,
        idleCheckIntervalMs: 999_999,
      });

      await mgr.getOrCreate("pers");
      await mgr.getOrCreate("eph", { ephemeral: true });

      const list = mgr.list();
      const pers = list.find(s => s.conversationId === "pers")!;
      const eph = list.find(s => s.conversationId === "eph")!;
      expect(pers.ephemeral).toBe(false);
      expect(eph.ephemeral).toBe(true);
      await mgr.disposeAll();
    });

    it("promote() is idempotent — partial failure + retry does not duplicate init or turns", async () => {
      let persistCallCount = 0;
      const inited: string[] = [];
      const persisted: string[] = [];

      const mgr = new ConversationManager(createMockFactory(), {
        graceTimeoutMs: 60_000,
        idleTimeoutMs: 30 * 60_000,
        idleCheckIntervalMs: 999_999,
      }, {
        initTranscript: async (id) => { inited.push(id); },
        appendRun: async (_cid, record) => {
          persistCallCount++;
          if (persistCallCount === 2) {
            throw new Error("disk full");
          }
          const first = record.messages[0]!.content[0]!;
          persisted.push(first.type === "text" ? first.text : "?");
          // runIndex 按"已成功落盘数"分配 —— 与真实 store 语义一致（失败
          // 调用不占号），重试路径对账才不误告警
          return { runIndex: persisted.length - 1, shardId: "000001" };
        },
      });

      const session = await mgr.getOrCreate("eph-retry", { ephemeral: true });
      const makeRecord = (idx: number) => ({
        timestamp: new Date().toISOString(),
        messages: [
          { role: "user" as const, content: [{ type: "text" as const, text: `q${idx}` }] },
          { role: "assistant" as const, content: [{ type: "text" as const, text: `a${idx}` }] },
        ],
        usage: { inputTokens: 1, outputTokens: 1 },
      });

      session.pendingRuns.enqueue(makeRecord(0));
      session.pendingRuns.enqueue(makeRecord(1));

      // First promote: r0 persists, r1 throws
      await expect(mgr.promote("eph-retry")).rejects.toThrow("disk full");
      expect(inited).toEqual(["eph-retry"]);
      expect(persisted).toEqual(["q0"]);
      expect(session.pendingRuns.size).toBe(1); // r1 still pending
      expect(session.ephemeral).toBe(true);
      expect(session.transcriptInited).toBe(true);

      // Retry promote: should NOT re-init, should only persist r1
      await mgr.promote("eph-retry");
      expect(inited).toEqual(["eph-retry"]); // NOT called again
      expect(persisted).toEqual(["q0", "q1"]);
      expect(session.pendingRuns.size).toBe(0);
      expect(session.ephemeral).toBe(false);

      await mgr.disposeAll();
    });
  });

  // ─── 派生摘要快照写入 ───

  describe("snapshot 写入", () => {
    const structuredCompact = {
      summary: "摘要",
      structuredSummary: { facts: "f", state: "s", active: "a" },
      pairsCompacted: 1,
      tokensBefore: 1000,
      tokensAfter: 100,
    };
    const makeRecord = (text: string) => ({
      timestamp: new Date().toISOString(),
      messages: [
        { role: "user" as const, content: [{ type: "text" as const, text }] },
        { role: "assistant" as const, content: [{ type: "text" as const, text: `re:${text}` }] },
      ],
    });

    /** 纯执行体 runtime stub——窗口归 manager,折叠锚经 spy 真窗口控制 */
    function foldingRuntime(sessionId: string): SessionRuntime {
      return {
        sessionId,
        run: vi.fn(),
        abort: () => false,
        dispose: async () => {},
      } as unknown as SessionRuntime;
    }

    /** 让会话真窗口在携 windowCompact 折叠时交出锚(快照写入的前提条件) */
    function stubFoldAnchor(session: { window: { acceptRun: (i: never) => unknown } }): void {
      vi.spyOn(session.window, "acceptRun").mockImplementation(
        ((input: { windowCompact?: unknown }) =>
          input.windowCompact ? { coveredThroughRunIndex: 0 } : {}) as never,
      );
    }

    it("persistent 折叠携结构化摘要 + 锚可得 → 写快照（载荷取折叠交出与指令）", async () => {
      const writeSnapshot = vi.fn(async () => {});
      const runtime = foldingRuntime("snap-1");
      const mgr = new ConversationManager(
        { create: async () => runtime },
        { graceTimeoutMs: 60_000, idleTimeoutMs: 30 * 60_000, idleCheckIntervalMs: 999_999 },
        {
          appendRun: async () => ({ runIndex: 0, shardId: "000001" }),
          writeSnapshot,
        },
      );

      const session = await mgr.getOrCreate("snap-1");
      stubFoldAnchor(session);
      await mgr.recordTurn("snap-1", makeRecord("hi"), structuredCompact);

      expect(writeSnapshot).toHaveBeenCalledTimes(1);
      expect(writeSnapshot).toHaveBeenCalledWith("snap-1", {
        coveredThroughRunIndex: 0,
        structuredSummary: structuredCompact.structuredSummary,
        tokensBefore: 1000,
        tokensAfter: 100,
      });
      await mgr.disposeAll();
    });

    it("无结构化摘要 / 无折叠锚 → 不写；快照写失败只 warn 不影响 recordTurn", async () => {
      const writeSnapshot = vi.fn(async () => {
        throw new Error("disk full");
      });
      const runtime = foldingRuntime("snap-2");
      const mgr = new ConversationManager(
        { create: async () => runtime },
        { graceTimeoutMs: 60_000, idleTimeoutMs: 30 * 60_000, idleCheckIntervalMs: 999_999 },
        {
          appendRun: async () => ({ runIndex: 0, shardId: "000001" }),
          writeSnapshot,
        },
      );
      const snap2 = await mgr.getOrCreate("snap-2");
      stubFoldAnchor(snap2);

      // 无 windowCompact → 不写
      await mgr.recordTurn("snap-2", makeRecord("a"));
      expect(writeSnapshot).not.toHaveBeenCalled();

      // 折叠 + 结构化摘要 → 写（失败被吞成 warn，recordTurn 不抛）
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await expect(
          mgr.recordTurn("snap-2", makeRecord("b"), structuredCompact),
        ).resolves.toBeUndefined();
        expect(writeSnapshot).toHaveBeenCalledTimes(1);
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(String(warnSpy.mock.calls[0]![0])).toContain("快照写入失败");
      } finally {
        warnSpy.mockRestore();
      }
      const session = mgr.getSession("snap-2")!;
      expect(session.turnCount).toBe(2); // recordTurn 主流程不受影响
      expect(session.snapshotAnchorsTrusted).toBe(true); // 普通写失败不改变锚的可信
      await mgr.disposeAll();
    });

    it("promote 对账不一致 → 锚不可信，该会话快照降级停写", async () => {
      const writeSnapshot = vi.fn(async () => {});
      const runtime = foldingRuntime("snap-3");
      let next = 5; // 模拟撞旧 transcript：store 从 5 续号
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const mgr = new ConversationManager(
          { create: async () => runtime },
          { graceTimeoutMs: 60_000, idleTimeoutMs: 30 * 60_000, idleCheckIntervalMs: 999_999 },
          {
            appendRun: async () => ({ runIndex: next++, shardId: "000001" }),
            writeSnapshot,
          },
        );

        const session = await mgr.getOrCreate("snap-3", { ephemeral: true });
        await mgr.recordTurn("snap-3", makeRecord("q0"));
        await mgr.recordTurn("snap-3", makeRecord("q1")); // auto-promote → 对账不一致
        expect(session.snapshotAnchorsTrusted).toBe(false);

        // persistent 化后的折叠：锚不可信 → 不写快照
        await mgr.recordTurn("snap-3", makeRecord("q2"), structuredCompact);
        expect(writeSnapshot).not.toHaveBeenCalled();
        await mgr.disposeAll();
      } finally {
        warnSpy.mockRestore();
      }
    });

    it("快照存储报覆盖边界没有前进 → 锚不可信，该会话停写", async () => {
      const writeSnapshot = vi.fn(async () => {
        throw new SnapshotAnchorInvariantError("coverage does not advance");
      });
      const runtime = foldingRuntime("snap-4");
      let next = 0;
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const mgr = new ConversationManager(
          { create: async () => runtime },
          { graceTimeoutMs: 60_000, idleTimeoutMs: 30 * 60_000, idleCheckIntervalMs: 999_999 },
          {
            appendRun: async () => ({ runIndex: next++, shardId: "000001" }),
            writeSnapshot,
          },
        );
        const session = await mgr.getOrCreate("snap-4");
        stubFoldAnchor(session);
        await mgr.recordTurn("snap-4", makeRecord("a"), structuredCompact);
        expect(writeSnapshot).toHaveBeenCalledTimes(1);
        expect(session.snapshotAnchorsTrusted).toBe(false);
        await mgr.recordTurn("snap-4", makeRecord("b"), structuredCompact);
        expect(writeSnapshot).toHaveBeenCalledTimes(1);
        expect(String(warnSpy.mock.calls[0]![0])).toContain("快照写入失败");
        await mgr.disposeAll();
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  // ─── 配置守卫 ───
  //
  // "persistent 分支无路可走 / promote 错误晋升" 两类配置错误的根源都是
  // appendRun 是 optional。这组测试保证：
  //   1. 构造时部分配置（有持久化回调但无 appendRun）→ throw
  //   2. 运行时 persistent 分支无 cb → throw（defense-in-depth）
  //   3. 运行时 promote 无 cb → return false 保持 ephemeral 状态

  describe("durable protocol absence is fail-closed", () => {
    const legacyManager = () =>
      new ConversationManager(createMockFactory(), {
        graceTimeoutMs: 60_000,
        idleTimeoutMs: 30 * 60_000,
        idleCheckIntervalMs: 999_999,
      });

    it("缺 executor 时耐久控制一律拒绝,而非空成功", async () => {
      const manager = legacyManager();
      const principal = {
        surfacePrincipal: "surface:user-1",
        deviceId: "device-1",
        connectionId: "conn-1",
      };
      await expect(
        manager.cancelDurableRuns({
          conversationId: "c1",
          requestId: "cancel-legacy",
          principal,
        }),
      ).rejects.toThrow("cancellation is not available");
      await expect(
        manager.findDurableRunByIngress("c1", "ingress-1", "advancement"),
      ).rejects.toThrow("ingress ownership lookup is not available");
      expect(() =>
        manager.durableControlPrincipal({
          surfacePrincipal: "surface:user-1",
          connectionId: "conn-1",
        }),
      ).toThrow("control identity is not available");
      await manager.disposeAll();
    });

    it("legacy 的 preadmission 与 final 发布保持既有语义", async () => {
      const manager = legacyManager();
      await expect(
        manager.admitDurableTurn({
          conversationId: "c1",
          input: { parts: [{ type: "text", text: "hi" }] },
          invocation: { kind: "agent", source: "interactive" },
        }),
      ).resolves.toEqual({ shouldEnqueue: true });
      await expect(manager.publishPendingFinals("c1")).resolves.toBe(0);
      await manager.disposeAll();
    });

    it("loadHistory 抛错向调用面传播且会话保持未激活", async () => {
      const manager = new ConversationManager(createMockFactory(), {
        graceTimeoutMs: 60_000,
        idleTimeoutMs: 30 * 60_000,
        idleCheckIntervalMs: 999_999,
      }, {
        loadHistory: async () => {
          throw new Error("transcript shard is corrupt");
        },
        appendRun: async () => ({ runIndex: 0, shardId: "shard-0" }),
      });
      await expect(manager.getOrCreate("c-broken")).rejects.toThrow(
        "transcript shard is corrupt",
      );
      expect(manager.has("c-broken")).toBe(false);
      await manager.disposeAll();
    });
  });

  describe("configuration guards", () => {
    it("constructor throws if loadHistory is provided without appendRun", () => {
      expect(
        () =>
          new ConversationManager(createMockFactory(), {
            graceTimeoutMs: 60_000,
            idleTimeoutMs: 30 * 60_000,
            idleCheckIntervalMs: 999_999,
          }, {
            loadHistory: async () => undefined,
            // appendRun 故意缺失
          }),
      ).toThrow(/appendRun.*required/i);
    });

    it("constructor throws if initTranscript is provided without appendRun", () => {
      expect(
        () =>
          new ConversationManager(createMockFactory(), {
            graceTimeoutMs: 60_000,
            idleTimeoutMs: 30 * 60_000,
            idleCheckIntervalMs: 999_999,
          }, {
            initTranscript: async () => {},
            // appendRun 故意缺失
          }),
      ).toThrow(/appendRun.*required/i);
    });

    it("constructor throws if ensureConversation is provided without appendRun", () => {
      expect(
        () =>
          new ConversationManager(createMockFactory(), {
            graceTimeoutMs: 60_000,
            idleTimeoutMs: 30 * 60_000,
            idleCheckIntervalMs: 999_999,
          }, {
            ensureConversation: async () => {},
          }),
      ).toThrow(/appendRun.*required/i);
    });

    it("constructor allows pure ephemeral-only manager (no persistence callbacks)", () => {
      expect(
        () =>
          new ConversationManager(createMockFactory(), {
            graceTimeoutMs: 60_000,
            idleTimeoutMs: 30 * 60_000,
            idleCheckIntervalMs: 999_999,
          }),
      ).not.toThrow();
    });

    it("constructor allows full persistent config", () => {
      expect(
        () =>
          new ConversationManager(createMockFactory(), {
            graceTimeoutMs: 60_000,
            idleTimeoutMs: 30 * 60_000,
            idleCheckIntervalMs: 999_999,
          }, {
            loadHistory: async () => undefined,
            initTranscript: async () => {},
            appendRun: async () => ({ runIndex: 0, shardId: "000001" }),
          }),
      ).not.toThrow();
    });

    it("promote() returns false when appendRun is missing (preserves ephemeral state)", async () => {
      // 纯 ephemeral-only manager —— 构造合法（三个 callback 都无）
      const mgr = new ConversationManager(createMockFactory(), {
        graceTimeoutMs: 60_000,
        idleTimeoutMs: 30 * 60_000,
        idleCheckIntervalMs: 999_999,
      });

      const session = await mgr.getOrCreate("eph-no-cb", { ephemeral: true });
      const mockRecord = {
        timestamp: new Date().toISOString(),
        messages: [
          { role: "user" as const, content: [{ type: "text" as const, text: "hi" }] },
          { role: "assistant" as const, content: [{ type: "text" as const, text: "hello" }] },
        ],
        usage: { inputTokens: 1, outputTokens: 1 },
      };
      session.pendingRuns.enqueue(mockRecord);

      // promote 必须 return false、不变 ephemeral 标志、不丢 pendingRuns
      const ok = await mgr.promote("eph-no-cb");
      expect(ok).toBe(false);
      expect(session.ephemeral).toBe(true);
      expect(session.pendingRuns.size).toBe(1);

      await mgr.disposeAll();
    });
  });

  // ─── ConfirmationHub 集成（PR-3 M2b + Fix-1 P0 回归守卫） ───
  //
  // 验证 getOrCreate 后 broker 真正挂到 Hub，四条 dispose 路径正确 detach。
  // 这是 P0-1（session-adapter 漏 broker）只在单元测试全绿但线上失效的
  // 直接原因——缺少"manager + hub + 真实 SessionRuntime 带 broker"的集成测试。

  describe("confirmationHub integration", () => {
    function createRuntimeWithBroker(
      sessionId: string,
    ): SessionRuntime & { confirmationBroker: IConfirmationBroker } {
      const base = createMockRuntime(sessionId);
      return Object.assign(base, {
        confirmationBroker: new ConfirmationBroker(),
      });
    }

    function factoryWithBroker(): RuntimeFactory {
      return {
        async create(sessionId) {
          return createRuntimeWithBroker(sessionId);
        },
      };
    }

    it("getOrCreate 后 hub 能按 conversationId 反查到 broker", async () => {
      const hub = new ConfirmationHub();
      const mgr = new ConversationManager(
        factoryWithBroker(),
        { graceTimeoutMs: 60_000, idleTimeoutMs: 30 * 60_000, idleCheckIntervalMs: 999_999 },
        { confirmationHub: hub },
      );

      const session = await mgr.getOrCreate("conv-A");
      const found = hub.findBrokerByConversation("conv-A");
      expect(found).toBe(session.runtime.confirmationBroker);

      await mgr.disposeAll();
    });

    it("runtime 无 confirmationBroker 时 attachToHub 是 no-op（不抛错）", async () => {
      const hub = new ConfirmationHub();
      // 使用默认 factory——createMockRuntime 返回的 SessionRuntime 无 broker
      const mgr = new ConversationManager(
        createMockFactory(),
        { graceTimeoutMs: 60_000, idleTimeoutMs: 30 * 60_000, idleCheckIntervalMs: 999_999 },
        { confirmationHub: hub },
      );

      await mgr.getOrCreate("conv-no-broker");
      expect(hub.findBrokerByConversation("conv-no-broker")).toBeUndefined();
      expect(hub.snapshot().brokers).toHaveLength(0);

      await mgr.disposeAll();
    });

    it("delete 触发 detach，hub 反查返 undefined", async () => {
      const hub = new ConfirmationHub();
      const mgr = new ConversationManager(
        factoryWithBroker(),
        { graceTimeoutMs: 60_000, idleTimeoutMs: 30 * 60_000, idleCheckIntervalMs: 999_999 },
        { confirmationHub: hub },
      );

      await mgr.getOrCreate("conv-A");
      expect(hub.findBrokerByConversation("conv-A")).toBeDefined();

      await mgr.delete("conv-A");
      expect(hub.findBrokerByConversation("conv-A")).toBeUndefined();
    });

    it("grace timeout 释放会话 → detach 发生", async () => {
      const hub = new ConfirmationHub();
      const mgr = new ConversationManager(
        factoryWithBroker(),
        { graceTimeoutMs: 1_000, idleTimeoutMs: 30 * 60_000, idleCheckIntervalMs: 999_999 },
        { confirmationHub: hub },
      );

      await mgr.getOrCreate("conv-A");
      mgr.addObserver("conv-A", "conn-1");
      mgr.removeObserver("conv-A", "conn-1");
      expect(hub.findBrokerByConversation("conv-A")).toBeDefined();

      await vi.advanceTimersByTimeAsync(1_001);
      expect(hub.findBrokerByConversation("conv-A")).toBeUndefined();

      await mgr.disposeAll();
    });

    it("disposeAll → 所有会话的 broker 均 detach", async () => {
      const hub = new ConfirmationHub();
      const mgr = new ConversationManager(
        factoryWithBroker(),
        { graceTimeoutMs: 60_000, idleTimeoutMs: 30 * 60_000, idleCheckIntervalMs: 999_999 },
        { confirmationHub: hub },
      );

      await mgr.getOrCreate("conv-A");
      await mgr.getOrCreate("conv-B");
      expect(hub.snapshot().brokers).toHaveLength(2);

      await mgr.disposeAll();
      expect(hub.snapshot().brokers).toHaveLength(0);
    });

    it("重新 getOrCreate 同一 conversationId → INV-H1 不冲突", async () => {
      const hub = new ConfirmationHub();
      const mgr = new ConversationManager(
        factoryWithBroker(),
        { graceTimeoutMs: 60_000, idleTimeoutMs: 30 * 60_000, idleCheckIntervalMs: 999_999 },
        { confirmationHub: hub },
      );

      await mgr.getOrCreate("conv-A");
      await mgr.delete("conv-A");
      // 立即重建应无 INV-H1 冲突
      await expect(mgr.getOrCreate("conv-A")).resolves.toBeDefined();

      await mgr.disposeAll();
    });
  });

  // ─── 会话命令执行体(run 外窗口操作)与 turn 后维护钩子 ───

  describe("clear / compact / onTurnCommitted", () => {
    /** 带持久化回调的 manager(persistent 路径)+ 可注入运行体能力 */
    function makePersistentManager(opts?: {
      runtimeExtras?: Partial<SessionRuntime>;
      onTurnCommitted?: (info: import("../conversation-manager.js").TurnCommittedInfo) => void;
    }) {
      let nextRunIndex = 0;
      const factory: RuntimeFactory = {
        async create(sessionId) {
          return {
            ...createMockRuntime(sessionId),
            ...opts?.runtimeExtras,
          } as SessionRuntime;
        },
      };
      return new ConversationManager(
        factory,
        { graceTimeoutMs: 60_000, idleTimeoutMs: 30 * 60_000, idleCheckIntervalMs: 999_999 },
        {
          loadHistory: async () => undefined,
          initTranscript: async () => {},
          appendRun: async () => ({
            runIndex: nextRunIndex++,
            shardId: "000001",
          }),
          onTurnCommitted: opts?.onTurnCommitted,
        },
      );
    }

    const runRecord = (text: string) => ({
      timestamp: new Date().toISOString(),
      messages: [
        { role: "user" as const, content: [{ type: "text" as const, text }] },
        { role: "assistant" as const, content: [{ type: "text" as const, text: `echo:${text}` }] },
      ],
      usage: { inputTokens: 0, outputTokens: 0 },
    });

    it("requires an immutable committed-turn listener for durable execution only", async () => {
      const durableTurnExecutor = {} as DurableConversationTurnExecutor;
      expect(
        () => new ConversationManager(createMockFactory(), undefined, {
          durableTurnExecutor,
        }),
      ).toThrow(
        "`onTurnCommitted` callback is required when `durableTurnExecutor` is provided",
      );

      const listener = vi.fn();
      const durable = new ConversationManager(createMockFactory(), undefined, {
        durableTurnExecutor,
        onTurnCommitted: listener,
      });
      expect(ConversationManager.prototype).not.toHaveProperty(
        "bindTurnCommittedListener",
      );
      expect(ConversationManager.prototype).not.toHaveProperty(
        "assertTurnCommittedListenerBound",
      );
      await durable.disposeAll();

      const ephemeral = makePersistentManager();
      await ephemeral.disposeAll();
    });

    it("clear:窗口+turnCount 归零、换窗钩子被调、持久层 persistClear 在临界区调;busy 拒绝;不活跃 persist 即 cleared-inactive", async () => {
      const windowChangeSpy = vi.fn(async () => {});
      const mgr = makePersistentManager({
        runtimeExtras: {
          onAttentionWindowChange: windowChangeSpy,
        },
      });
      const persist = vi.fn(async () => true);

      const session = await mgr.getOrCreate("conv-clear");
      await mgr.recordTurn("conv-clear", runRecord("你好"));
      expect(session.window.getMessages().length).toBeGreaterThan(0);
      expect(session.turnCount).toBe(1);

      expect(await mgr.clear("conv-clear", persist)).toBe("cleared");
      expect(persist).toHaveBeenCalledOnce();
      expect(session.window.getMessages()).toHaveLength(0);
      expect(session.turnCount).toBe(0);
      expect(session.busy).toBe(false); // 释放后串行点归还
      expect(windowChangeSpy).toHaveBeenCalledWith("clear");

      // busy 拒绝且 persist 绝不被调(盘不被动)
      mgr.setBusy("conv-clear", true);
      const persistDuringBusy = vi.fn(async () => true);
      expect(await mgr.clear("conv-clear", persistDuringBusy)).toBe("busy");
      expect(persistDuringBusy).not.toHaveBeenCalled();
      mgr.setBusy("conv-clear", false);

      // 不活跃:无内存窗口,persist 成功即 cleared-inactive;persist 报无即 not-found
      expect(await mgr.clear("conv-nonexistent", async () => true)).toBe(
        "cleared-inactive",
      );
      expect(await mgr.clear("conv-nonexistent", async () => false)).toBe(
        "not-found",
      );
      await mgr.disposeAll();
    });

    it("clear 原子性:persistClear 延迟期间并发 send 排队(不在旧窗口起 turn),清空后在空窗口 dequeue（回归锚）", async () => {
      const mgr = makePersistentManager();
      const session = await mgr.getOrCreate("conv-race");
      await mgr.recordTurn("conv-race", runRecord("旧历史"));
      expect(session.window.getMessages().length).toBeGreaterThan(0);

      // 慢 persistClear 模拟"写盘边界"在途;期间发并发 send
      let releasePersist!: () => void;
      const persistGate = new Promise<void>((r) => {
        releasePersist = r;
      });
      const clearPromise = mgr.clear("conv-race", async () => {
        await persistGate;
        return true;
      });

      // persist 在途时 clear 已同步占用串行点——此刻 send 的 enqueue 必见 busy
      // 而排队(不会拿到"不忙"在旧窗口上立即起一个 turn)
      let ranOnMessages: number | null = null;
      const status = mgr.enqueue("conv-race", {
        execute: async () => {
          ranOnMessages = session.window.getMessages().length;
        },
        cancel: () => {},
      });
      expect(status).toBe("queued");

      // 放行清空 → 窗口重置 → 释放 → 排队的 send 在空窗口上 dequeue 执行
      releasePersist();
      expect(await clearPromise).toBe("cleared");
      await Promise.resolve();
      await Promise.resolve();
      // 关键断言:并发 send 跑在 clear 后的空窗口上(0),而非 clear 前旧历史
      expect(ranOnMessages).toBe(0);

      await mgr.disposeAll();
    });

    it("runMaintenance 与 send 共用 owner 串行点:维护在途时 send 排队,忙碌时拒绝维护", async () => {
      const mgr = makePersistentManager();
      await mgr.getOrCreate("conv-maint");

      let releaseMaintenance!: () => void;
      const maintenanceGate = new Promise<void>((r) => {
        releaseMaintenance = r;
      });
      const maintenance = mgr.runMaintenance("conv-maint", async () => {
        await maintenanceGate;
        return "done";
      });

      let ran = false;
      const status = mgr.enqueue("conv-maint", {
        execute: async () => {
          ran = true;
        },
        cancel: () => {},
      });
      expect(status).toBe("queued");
      expect(ran).toBe(false);

      releaseMaintenance();
      expect(await maintenance).toEqual({ status: "done", value: "done" });
      await Promise.resolve();
      await Promise.resolve();
      expect(ran).toBe(true);

      mgr.setBusy("conv-maint", true);
      let calledWhileBusy = false;
      expect(
        await mgr.runMaintenance("conv-maint", async () => {
          calledWhileBusy = true;
        }),
      ).toEqual({ status: "busy" });
      expect(calledWhileBusy).toBe(false);
      mgr.setBusy("conv-maint", false);

      await mgr.disposeAll();
    });

    it("admitTurn 对活跃 idle 会话同步占位:同一调用栈内 delete 只能看到 busy", async () => {
      const mgr = makePersistentManager();
      await mgr.getOrCreate("conv-admit");

      const admissionPromise = mgr.admitTurn({
        conversationId: "conv-admit",
        connectionId: "conn-1",
        makeTask: () => ({
          execute: async () => {},
          cancel: () => {},
        }),
      });

      expect(mgr.list()[0]!.busy).toBe(true);
      expect(await mgr.delete("conv-admit")).toBe("busy");
      const admission = await admissionPromise;
      expect(admission.status).toBe("immediate");

      mgr.setBusy("conv-admit", false);
      await mgr.disposeAll();
    });

    it("clear 原子性(非活跃):persistClear 延迟期间并发 getOrCreate 经 id 门等待,激活时 loadHistory 看到清空后的盘、不读旧历史（回归锚）", async () => {
      // 可变"盘":persistClear 内置真后 loadHistory 返回空(清空后事实流)
      let diskCleared = false;
      // 激活时 loadHistory 看到的盘状态——id 门生效则必为 true(等到 clear 后)
      let loadSawClearedDisk: boolean | null = null;
      let releasePersist!: () => void;
      const persistGate = new Promise<void>((r) => {
        releasePersist = r;
      });

      const mgr = new ConversationManager(
        createMockFactory(),
        {
          graceTimeoutMs: 60_000,
          idleTimeoutMs: 30 * 60_000,
          idleCheckIntervalMs: 999_999,
        },
        {
          loadHistory: async () => {
            loadSawClearedDisk = diskCleared;
            return diskCleared
              ? undefined
              : {
                  bootstrap: [
                    { role: "user", content: [{ type: "text", text: "旧问" }] },
                    {
                      role: "assistant",
                      content: [{ type: "text", text: "旧答" }],
                    },
                  ] as const,
                  turnCount: 1,
                };
          },
          initTranscript: async () => {},
          appendRun: async () => ({ runIndex: 0 }),
        },
      );

      // 对话未激活。clear 的 persistClear 慢(等 gate),其内部清盘。
      const clearPromise = mgr.clear("conv-inactive", async () => {
        await persistGate;
        diskCleared = true;
        return true;
      });
      // clear 在途(持 id 门)时并发激活——必须排在 clear 之后
      const activatePromise = mgr.getOrCreate("conv-inactive");

      releasePersist();
      expect(await clearPromise).toBe("cleared-inactive");
      const session = await activatePromise;

      // 关键:激活的 loadHistory 跑在 clear 之后(看到清空后的盘),装入空窗
      expect(loadSawClearedDisk).toBe(true);
      expect(session.window.getMessages()).toHaveLength(0);

      await mgr.disposeAll();
    });

    it("delete 终结态排他:active idle 会话 dispose 延迟期间并发 send 不能启动新 turn(排队后取消、发起端收 complete)（回归锚）", async () => {
      let releaseDispose!: () => void;
      const disposeGate = new Promise<void>((r) => {
        releaseDispose = r;
      });
      const mgr = makePersistentManager({
        runtimeExtras: {
          dispose: async () => {
            await disposeGate;
          },
        },
      });
      await mgr.getOrCreate("conv-del3"); // 活跃但 idle(not busy)

      const deletePromise = mgr.delete("conv-del3"); // dispose 卡在 gate

      // delete 已同步占 busy → 并发 send 的 enqueue 必排队,绝不 immediate 起 turn
      let turnStarted = false;
      let cancelled = false;
      const status = mgr.enqueue("conv-del3", {
        execute: async () => {
          turnStarted = true;
        },
        cancel: () => {
          cancelled = true;
        },
      });
      expect(status).toBe("queued");

      releaseDispose();
      expect(await deletePromise).toBe(true);

      // 会话已删:排队的 send 被 clearPendingQueue 取消(cancel 钩子=发起端收
      // complete error),绝不在半死会话上启动 turn
      expect(turnStarted).toBe(false);
      expect(cancelled).toBe(true);

      await mgr.disposeAll();
    });

    it("delete 失败原子性:removeDisk 抛错时保留 active 会话、释放 busy、排队 turn 继续", async () => {
      let releaseRemove!: () => void;
      let removeEntered!: () => void;
      const removeStarted = new Promise<void>((r) => {
        removeEntered = r;
      });
      const removeGate = new Promise<void>((r) => {
        releaseRemove = r;
      });
      let disposed = false;
      const mgr = makePersistentManager({
        runtimeExtras: {
          dispose: async () => {
            disposed = true;
          },
        },
      });
      const session = await mgr.getOrCreate("conv-del-fail");

      const deletePromise = mgr.delete("conv-del-fail", {
        removeDisk: async () => {
          removeEntered();
          await removeGate;
          throw new Error("disk failed");
        },
      });
      await removeStarted;

      const executed: string[] = [];
      const status = mgr.enqueue("conv-del-fail", {
        execute: async () => {
          executed.push("run");
          mgr.setBusy("conv-del-fail", false);
        },
        cancel: () => {
          executed.push("cancel");
        },
      });
      expect(status).toBe("queued");

      releaseRemove();
      await expect(deletePromise).rejects.toThrow("disk failed");
      await Promise.resolve();
      await Promise.resolve();

      expect(disposed).toBe(false);
      expect(mgr.has("conv-del-fail")).toBe(true);
      expect(session.busy).toBe(false);
      expect(mgr.pendingCount("conv-del-fail")).toBe(0);
      expect(executed).toEqual(["run"]);

      await mgr.disposeAll();
    });

    it("delete 后置钩子失败不改变已提交的删除事实", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const mgr = makePersistentManager();
      await mgr.getOrCreate("conv-del-hook");

      try {
        const result = await mgr.delete("conv-del-hook", {
          removeDisk: async () => true,
          onDeleted: () => {
            throw new Error("hook failed");
          },
        });

        expect(result).toBe(true);
        expect(mgr.has("conv-del-hook")).toBe(false);
        expect(errorSpy).toHaveBeenCalledWith(
          "[ConversationManager.delete] onDeleted failed:",
          expect.any(Error),
        );
      } finally {
        errorSpy.mockRestore();
        await mgr.disposeAll();
      }
    });

    it("admitTurn 显式 id 的存在性检查在 id 门内:delete 在途时不会删除后复活", async () => {
      let diskExists = true;
      let releaseRemove!: () => void;
      const removeGate = new Promise<void>((r) => {
        releaseRemove = r;
      });
      let createCalls = 0;

      const mgr = new ConversationManager(
        {
          async create(sessionId) {
            createCalls++;
            return createMockRuntime(sessionId);
          },
        },
        {
          graceTimeoutMs: 60_000,
          idleTimeoutMs: 30 * 60_000,
          idleCheckIntervalMs: 999_999,
        },
        {
          loadHistory: async () => undefined,
          initTranscript: async () => {},
          appendRun: async () => ({ runIndex: 0 }),
        },
      );

      const deletePromise = mgr.delete("conv-admit-race", {
        removeDisk: async () => {
          await removeGate;
          diskExists = false;
          return true;
        },
      });
      const admissionPromise = mgr.admitTurn({
        conversationId: "conv-admit-race",
        exists: async () => diskExists,
        connectionId: "conn-1",
        makeTask: () => ({
          execute: async () => {},
          cancel: () => {},
        }),
      });

      releaseRemove();
      expect(await deletePromise).toBe(true);
      expect(await admissionPromise).toEqual({
        status: "not-found",
        conversationId: "conv-admit-race",
      });
      expect(createCalls).toBe(0);

      await mgr.disposeAll();
    });

    it("compactExisting 显式 id 的存在性检查在 id 门内:delete 在途时不激活运行体", async () => {
      let diskExists = true;
      let releaseRemove!: () => void;
      const removeGate = new Promise<void>((r) => {
        releaseRemove = r;
      });
      let createCalls = 0;

      const mgr = new ConversationManager(
        {
          async create(sessionId) {
            createCalls++;
            return {
              ...createMockRuntime(sessionId),
              forceCompact: async () => ({ modified: false }),
            } as SessionRuntime;
          },
        },
        {
          graceTimeoutMs: 60_000,
          idleTimeoutMs: 30 * 60_000,
          idleCheckIntervalMs: 999_999,
        },
        {
          loadHistory: async () => undefined,
          initTranscript: async () => {},
          appendRun: async () => ({ runIndex: 0 }),
        },
      );

      const deletePromise = mgr.delete("conv-compact-race", {
        removeDisk: async () => {
          await removeGate;
          diskExists = false;
          return true;
        },
      });
      const compactPromise = mgr.compactExisting(
        "conv-compact-race",
        async () => diskExists,
      );

      releaseRemove();
      expect(await deletePromise).toBe(true);
      expect(await compactPromise).toEqual({ status: "not-found" });
      expect(createCalls).toBe(0);

      await mgr.disposeAll();
    });

    it("delete 原子性:创建中会话被删除时,刚创建出的运行体也被终结且排队 turn 被取消（回归锚）", async () => {
      let releaseFactory!: () => void;
      const factoryGate = new Promise<void>((r) => {
        releaseFactory = r;
      });
      let releaseDispose!: () => void;
      const disposeGate = new Promise<void>((r) => {
        releaseDispose = r;
      });
      const disposed: string[] = [];

      const mgr = new ConversationManager(
        {
          async create(sessionId) {
            await factoryGate;
            const runtime = createMockRuntime(sessionId);
            return {
              ...runtime,
              async dispose() {
                disposed.push(sessionId);
                await disposeGate;
                await runtime.dispose?.();
              },
            } as SessionRuntime;
          },
        },
        {
          graceTimeoutMs: 60_000,
          idleTimeoutMs: 30 * 60_000,
          idleCheckIntervalMs: 999_999,
        },
      );

      const createPromise = mgr.getOrCreate("conv-del-creating");
      await Promise.resolve(); // 让 doCreate 进入 factory.create 并卡在 gate
      const deletePromise = mgr.delete("conv-del-creating", {
        removeDisk: async () => true,
      });

      releaseFactory();
      const created = await createPromise;
      expect(created.busy).toBe(true);

      let turnStarted = false;
      let cancelled = false;
      expect(
        mgr.enqueue("conv-del-creating", {
          execute: async () => {
            turnStarted = true;
          },
          cancel: () => {
            cancelled = true;
          },
        }),
      ).toBe("queued");

      releaseDispose();
      expect(await deletePromise).toBe(true);

      expect(disposed).toEqual(["conv-del-creating"]);
      expect(mgr.has("conv-del-creating")).toBe(false);
      expect(turnStarted).toBe(false);
      expect(cancelled).toBe(true);

      await mgr.disposeAll();
    });

    it("delete 原子性:removeDisk 延迟期间并发 getOrCreate 经 id 门等待,激活时 loadHistory 看到删除后的盘（回归锚）", async () => {
      let diskRemoved = false;
      let loadSawRemovedDisk: boolean | null = null;
      let releaseRemove!: () => void;
      const removeGate = new Promise<void>((r) => {
        releaseRemove = r;
      });

      const mgr = new ConversationManager(
        createMockFactory(),
        {
          graceTimeoutMs: 60_000,
          idleTimeoutMs: 30 * 60_000,
          idleCheckIntervalMs: 999_999,
        },
        {
          loadHistory: async () => {
            loadSawRemovedDisk = diskRemoved;
            return diskRemoved
              ? undefined
              : {
                  bootstrap: [
                    { role: "user", content: [{ type: "text", text: "旧问" }] },
                    {
                      role: "assistant",
                      content: [{ type: "text", text: "旧答" }],
                    },
                  ] as const,
                  turnCount: 1,
                };
          },
          initTranscript: async () => {},
          appendRun: async () => ({ runIndex: 0 }),
        },
      );

      // 非活跃对话,delete 的 removeDisk 慢(持 id 门)
      const deletePromise = mgr.delete("conv-del2", {
        removeDisk: async () => {
          await removeGate;
          diskRemoved = true;
          return true;
        },
      });
      // delete 在途时并发激活——必须排在 delete 之后
      const activatePromise = mgr.getOrCreate("conv-del2");

      releaseRemove();
      expect(await deletePromise).toBe(true);
      const session = await activatePromise;

      // 激活的 loadHistory 跑在 delete 之后(看到删除后的盘),装入空窗
      expect(loadSawRemovedDisk).toBe(true);
      expect(session.window.getMessages()).toHaveLength(0);

      await mgr.disposeAll();
    });

    it("compact:运行体折叠指令应用到窗口;无 forceCompact 能力返回 unsupported", async () => {
      const mgr = makePersistentManager({
        runtimeExtras: {
          forceCompact: async () => ({
            modified: true,
            windowCompact: {
              summary: "压缩摘要",
              pairsCompacted: 2,
              tokensBefore: 1000,
              tokensAfter: 100,
            },
          }),
        },
      });

      const session = await mgr.getOrCreate("conv-compact");
      await mgr.recordTurn("conv-compact", runRecord("一"));
      await mgr.recordTurn("conv-compact", runRecord("二"));
      const before = session.window.getMessages().length;

      const result = await mgr.compact("conv-compact");
      expect(result.status).toBe("done");
      if (result.status === "done") {
        expect(result.outcome.windowCompact?.tokensAfter).toBe(100);
      }
      // 两配对折叠为一个摘要对——窗口条目数应少于折叠前
      expect(session.window.getMessages().length).toBeLessThan(before);

      const noCap = makePersistentManager();
      await noCap.getOrCreate("conv-nocap");
      expect((await noCap.compact("conv-nocap")).status).toBe("unsupported");

      await mgr.disposeAll();
      await noCap.disposeAll();
    });

    it("recordTurn 持久化成功后触发 onTurnCommitted(turnCount / runMessages / runtime);钩子抛错不影响落定", async () => {
      const committed: Array<{
        conversationId: string;
        turnId: string;
        turnCount: number;
        runIndex: number;
        runRecordRef: { shardId: string; runIndex: number } | undefined;
      }> = [];
      const mgr = makePersistentManager({
        onTurnCommitted: (info) => {
          committed.push({
            conversationId: info.conversationId,
            turnId: info.turnId,
            turnCount: info.turnCount,
            runIndex: info.runIndex,
            runRecordRef: info.runRecordRef,
          });
          throw new Error("维护钩子崩了");
        },
      });

      const session = await mgr.getOrCreate("conv-hook");
      await mgr.recordTurn("conv-hook", runRecord("首轮"), undefined, {
        turnId: "turn-1",
      });
      // 钩子抛错被吞:turn 照常落定(窗口前进 + turnCount 推进)
      expect(session.turnCount).toBe(1);
      expect(session.window.getMessages().length).toBeGreaterThan(0);
      expect(committed).toEqual([
        {
          conversationId: "conv-hook",
          turnId: "turn-1",
          turnCount: 1,
          runIndex: 0,
          runRecordRef: { shardId: "000001", runIndex: 0 },
        },
      ]);

      await mgr.recordTurn("conv-hook", runRecord("次轮"), undefined, {
        turnId: "turn-2",
      });
      expect(committed).toHaveLength(2);
      expect(committed[1]?.turnCount).toBe(2);
      expect(committed[1]?.runIndex).toBe(1);
      expect(committed[1]?.runRecordRef).toEqual({
        shardId: "000001",
        runIndex: 1,
      });

      await mgr.disposeAll();
    });
  });
});
