/**
 * RpcConversationFacade —— 方法 → RPC (method, params) 映射与返回还原、
 * 通知订阅还原(payload 原样、含 conversationId 供调用方过滤)。
 */

import { describe, it, expect, vi } from "vitest";
import {
  RPC_ERROR_CODES,
  RpcClientClosedError,
  RpcClientError,
} from "@zhixing-ai/server";
import type {
  SessionDeltaPayload,
  SessionChangedPayload,
  SessionActivityPayload,
} from "@zhixing-ai/rpc";
import { RpcConversationFacade } from "../rpc-conversation-facade.js";
import { makeFakeHostLink } from "./fake-host-link.js";

describe("RpcConversationFacade · 方法域", () => {
  it('projects a prepared send receipt inside its consumer before any draft wait', async () => {
    const fake = makeFakeHostLink(), client = await fake.link.getClient();
    const source = { byteLength: 2, open: vi.fn(), dispose: vi.fn(async () => {}) };
    client.maximumRequestSourceBytes = () => 1000;
    client.prepareRequestSource = async producer => ({ source: await producer(new AbortController().signal), deadline: Date.now() + 1000 });
    client.requestEncoded = vi.fn(); let inside = false;
    client.consumeEncoded = async (_method, _source, consume) => {
      inside = true;
      try { return await consume({ status: 'awaiting-rubric-confirmation', rubricDraft: { text: 'synthetic'.repeat(10000) }, turnId: 'turn' } as any); }
      finally { inside = false; }
    };
    const facade = new RpcConversationFacade(fake.link);
    const receipt = await facade.sendPrepared(async () => source, 'conversation', 'turn', undefined, result => {
      expect(inside).toBe(true); return { turnId: result.turnId };
    });
    expect(receipt).toEqual({ turnId: 'turn' }); expect(inside).toBe(false);
    expect(client.requestEncoded).not.toHaveBeenCalled(); expect(source.dispose).toHaveBeenCalledOnce();
  });
  it('recovers a lost prepared receipt by read-only query without replaying the source', async () => {
    const fake = makeFakeHostLink(), client = await fake.link.getClient();
    const source = { byteLength: 2, open: vi.fn(), dispose: vi.fn(async () => {}) };
    const prepare = vi.fn(async () => source), abort = new AbortController();
    client.maximumRequestSourceBytes = () => 1000;
    client.prepareRequestSource = async producer => ({ source: await producer(abort.signal), deadline: Date.now() + 2000 });
    client.requestEncoded = vi.fn().mockRejectedValue(new RpcClientClosedError());
    let checks = 0;
    fake.setResponder((method, params) => {
      expect(method).toBe('session.inputReceipt'); expect(params).toEqual({ conversationId: 'conversation', turnId: 'turn' });
      expect(source.dispose).toHaveBeenCalledOnce();
      return checks++ === 0 ? { status: 'unknown' } : { status: 'accepted', conversationId: 'conversation', turnId: 'turn', runId: 'run-1' };
    });
    const pending = vi.fn(), retry = vi.fn();
    const result = await new RpcConversationFacade(fake.link).sendPrepared(prepare, 'conversation', 'turn', abort.signal, undefined, { pending, waitForRetry: retry });
    expect(result).toEqual({ conversationId: 'conversation', sessionId: 'conversation', turnId: 'turn', runId: 'run-1' });
    expect(prepare).toHaveBeenCalledOnce(); expect(client.requestEncoded).toHaveBeenCalledOnce(); expect(retry).not.toHaveBeenCalled();
    expect(checks).toBe(2); expect(source.dispose).toHaveBeenCalledOnce();
  });

  it('stops automatic queries at the finite budget and preserves unknown until manual recheck', async () => {
    const fake = makeFakeHostLink(), client = await fake.link.getClient(), abort = new AbortController();
    client.maximumRequestSourceBytes = () => 1000;
    client.prepareRequestSource = async producer => ({ source: await producer(abort.signal), deadline: Date.now() + 1000 });
    client.requestEncoded = vi.fn().mockRejectedValue(new RpcClientClosedError());
    const gate = Promise.withResolvers<void>(), stopped = Promise.withResolvers<void>(); let ready = false;
    fake.setResponder(() => { if (!ready) throw new RpcClientClosedError(); return { status: 'accepted', conversationId: 'conv', turnId: 'turn', runId: 'run' }; });
    const pending = vi.fn((_error, automatic) => { if (!automatic) stopped.resolve(); });
    const work = new RpcConversationFacade(fake.link).sendPrepared(async () => ({ byteLength: 2, open: vi.fn(), dispose: vi.fn(async () => {}) }), 'conv', 'turn', abort.signal, undefined,
      { pending, waitForRetry: () => gate.promise });
    await stopped.promise; expect(fake.requests).toHaveLength(3); expect(client.requestEncoded).toHaveBeenCalledOnce();
    await Promise.resolve(); expect(fake.requests).toHaveLength(3);
    ready = true; gate.resolve(); expect(await work).toMatchObject({ runId: 'run' }); expect(fake.requests).toHaveLength(4);
  });

  it('does not replay unpublished preparation failure or retract acceptance after cleanup uncertainty', async () => {
    const fake = makeFakeHostLink(), client = await fake.link.getClient();
    client.maximumRequestSourceBytes = () => 1000;
    client.prepareRequestSource = async producer => ({ source: await producer(new AbortController().signal), deadline: Date.now() + 1000 });
    const request = vi.fn().mockResolvedValue({ status: 'accepted', turnId: 'turn' }); client.requestEncoded = request;
    const facade = new RpcConversationFacade(fake.link), failed = vi.fn(async () => { throw Error('preparation interrupted'); });
    await expect(facade.sendPrepared(failed, 'conversation', 'turn')).rejects.toThrow('preparation interrupted');
    expect(failed).toHaveBeenCalledOnce(); expect(request).not.toHaveBeenCalled();
    expect(await facade.sendPrepared(async () => ({ byteLength: 2, open: vi.fn(), dispose: async () => { throw Error('delete unknown'); } }), 'conversation', 'turn')).toEqual({ status: 'accepted', turnId: 'turn' });
  });

  it('cleans a late published source after the preparation lease already rejected', async () => {
    const fake = makeFakeHostLink(), client = await fake.link.getClient();
    const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>(), abort = new AbortController();
    const dispose = vi.fn(async () => {}); let actual: Promise<unknown>;
    client.maximumRequestSourceBytes = () => 1000; client.requestEncoded = vi.fn();
    client.prepareRequestSource = async producer => {
      actual = producer(abort.signal); void actual.catch(() => {});
      await entered.promise; abort.abort(); throw Error('lease lost');
    };
    const facade = new RpcConversationFacade(fake.link);
    await expect(facade.sendPrepared(async () => { entered.resolve(); await finish.promise; return { byteLength: 2, open: vi.fn(), dispose }; }, 'conversation', 'turn')).rejects.toThrow('lease lost');
    finish.resolve(); await actual!.catch(() => {}); expect(dispose).toHaveBeenCalledOnce(); expect(client.requestEncoded).not.toHaveBeenCalled();
  });
  it("history retains the transport consumer through asynchronous display work", async () => {
    const fake = makeFakeHostLink();
    const client = await fake.link.getClient();
    const page = { runs: [], hasMore: false, inputsOutsideHistory: [], inputsOutsideHistoryTruncated: false };
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let consumed = false;
    client.consume = async (method, params, consumer) => {
      expect(method).toBe("session.history");
      expect(params).toEqual({ conversationId: "conv-1", limit: 4, before: undefined });
      const result = await consumer(page as never);
      consumed = true;
      return result;
    };
    const facade = new RpcConversationFacade(fake.link);
    const result = facade.consumeHistory("conv-1", { limit: 4 }, async received => {
      expect(received).toBe(page); entered.resolve(); await release.promise; return "displayed";
    });
    await entered.promise;
    expect(consumed).toBe(false);
    expect(fake.requests).toHaveLength(0);
    release.resolve();
    expect(await result).toBe("displayed");
    expect(consumed).toBe(true);
  });

  it("history preserves legacy ingress results without another request", async () => {
    const fake = makeFakeHostLink();
    const page = { runs: [], hasMore: false };
    fake.setResponder(() => page);
    const facade = new RpcConversationFacade(fake.link);
    expect(await facade.consumeHistory("conv-1", { limit: 4 }, async received => {
      expect(received).toBe(page); return "displayed";
    })).toBe("displayed");
    expect(fake.requests).toEqual([{ method: "session.history", params: {
      conversationId: "conv-1", limit: 4, before: undefined,
    } }]);
  });

  it.each(["original-saved", "revision-saved", "not-saved"])("awaiting 的 %s 与原任务/当前提交身份无损传递", async disposition => {
    const fake = makeFakeHostLink();
    const result = { conversationId: "conv-1", sessionId: "conv-1", turnId: "original", status: "awaiting-rubric-confirmation", submission: { turnId: "current", disposition }, rubricDraftId: "draft", rubricDraft: { originalTurnId: "original" }, advancementSessionId: "adv" };
    fake.setResponder(() => result);
    const facade = new RpcConversationFacade(fake.link);
    expect(await facade.send("本次输入", "conv-1", "current")).toBe(result);
  });
  it("replays uncertain resolution with the same request and observed fence after disconnect", async () => {
    const fake = makeFakeHostLink();
    let calls = 0;
    fake.setResponder(() => {
      if (calls++ === 0) throw new RpcClientClosedError("connection lost");
      return { state: "cancelled" };
    });
    const facade = new RpcConversationFacade(fake.link);
    await facade.resolveUncertain({ state: "uncertain", ref: { conversationId: "conv-1", runId: "run-1", ownerEpoch: 7 }, openFactDigest: "sha256:seen" } as never, "user-abandoned");
    expect(fake.requests).toHaveLength(2);
    expect(fake.requests[0]).toEqual(fake.requests[1]);
    expect(fake.requests[0]).toEqual({ method: "session.resolve", params: { requestId: expect.any(String), conversationId: "conv-1", runId: "run-1", ownerEpoch: 7, openFactDigest: "sha256:seen", decision: "user-abandoned" } });
  });
  it("send 携带 text / conversationId / turnId,返回宿主回显的 turn 身份", async () => {
    const fake = makeFakeHostLink();
    fake.setResponder(() => ({
      conversationId: "conv-1",
      sessionId: "conv-1",
      turnId: "turn-1",
    }));
    const facade = new RpcConversationFacade(fake.link);

    const result = await facade.send("你好", "conv-1", "turn-1");
    expect(result.conversationId).toBe("conv-1");
    expect(result.turnId).toBe("turn-1");
    expect(fake.requests).toEqual([
      {
        method: "session.send",
        params: {
          text: "你好",
          conversationId: "conv-1",
          turnId: "turn-1",
          surfaceCapabilities: { postTurnControl: true },
        },
      },
    ]);
  });

  it("send 可携带多视角 engage 意图", async () => {
    const fake = makeFakeHostLink();
    fake.setResponder(() => ({
      conversationId: "conv-1",
      sessionId: "conv-1",
      turnId: "turn-1",
    }));
    const facade = new RpcConversationFacade(fake.link);

    await facade.send("@ 审查方案", "conv-1", "turn-1", {
      engage: { kind: "perspectives", question: "审查方案" },
    });

    expect(fake.requests).toEqual([
      {
        method: "session.send",
        params: {
          text: "@ 审查方案",
          conversationId: "conv-1",
          turnId: "turn-1",
          surfaceCapabilities: { postTurnControl: true },
          engage: { kind: "perspectives", question: "审查方案" },
        },
      },
    ]);
  });


  it.each([false, true])("send response loss checks its receipt without replay (limited=%s)", async limited => {
    const fake = makeFakeHostLink(); let sends = 0;
    fake.setResponder((method, params) => {
      if (method === "session.list") return { conversations: [], availability: { capabilitySet: "limited", continuationConfirmation: "required", unavailableCapabilities: ["排程暂不可用"] } };
      if (method === "session.send") { sends++; throw new RpcClientClosedError("response lost"); }
      expect(method).toBe("session.inputReceipt"); expect(params).toEqual({ conversationId: "conv-1", turnId: "turn-stable" });
      return { status: "accepted", conversationId: "conv-1", turnId: "turn-stable", runId: "run-authority" };
    });
    const facade = new RpcConversationFacade(fake.link);
    if (limited) { await facade.list(); facade.confirmContinuation(); }
    expect(await facade.send("retry safely", "conv-1", "turn-stable")).toMatchObject({ runId: "run-authority" });
    expect(sends).toBe(1);
    if (limited) expect(fake.requests.find(r => r.method === "session.send")?.params).toMatchObject({ acceptLimitedCapabilities: true });
  });

  it("response loss reconnect reuses the exact durable abort identity", async () => {
    const fake = makeFakeHostLink();
    let attempt = 0;
    fake.setResponder(() => {
      attempt += 1;
      if (attempt <= 2) throw new RpcClientClosedError("response lost");
      return {};
    });
    const facade = new RpcConversationFacade(fake.link);

    await facade.abort("conv-1", "cancel-stable", "run-authority");

    expect(fake.requests).toHaveLength(3);
    expect(fake.requests[1]).toEqual(fake.requests[0]);
    expect(fake.requests[2]).toEqual(fake.requests[0]);
    expect(fake.requests[0]).toEqual({
      method: "session.abort",
      params: {
        conversationId: "conv-1",
        requestId: "cancel-stable",
        runId: "run-authority",
      },
    });
  });

  it.each([
    ["clear", "session.clear", (facade: RpcConversationFacade) => facade.clear("conv-1")],
    ["delete", "session.delete", (facade: RpcConversationFacade) => facade.delete("conv-1")],
  ] as const)(
    "response loss reconnect reuses the exact durable %s identity",
    async (_label, method, invoke) => {
      const fake = makeFakeHostLink();
      let attempt = 0;
      fake.setResponder(() => {
        attempt += 1;
        if (attempt <= 2) throw new RpcClientClosedError("response lost");
        return {};
      });
      const facade = new RpcConversationFacade(fake.link);

      await invoke(facade);

      expect(fake.requests).toHaveLength(3);
      expect(fake.requests[1]).toEqual(fake.requests[0]);
      expect(fake.requests[2]).toEqual(fake.requests[0]);
      expect(fake.requests[0]?.method).toBe(method);
      const params = fake.requests[0]?.params as { requestId?: string };
      expect(typeof params.requestId).toBe("string");
      expect(params.requestId?.length).toBeGreaterThan(0);
    },
  );

  it("list 还原 conversations 数组", async () => {
    const fake = makeFakeHostLink();
    const entry = {
      conversationId: "conv-1",
      name: "默认对话",
      createdAt: "2026-01-01T00:00:00.000Z",
      lastActiveAt: "2026-01-02T00:00:00.000Z",
      active: true,
      busy: false,
      observerCount: 1,
      pendingCount: 0,
    };
    fake.setResponder(() => ({ conversations: [entry] }));
    const facade = new RpcConversationFacade(fake.link);

    expect(await facade.list()).toEqual([entry]);
    expect(fake.requests[0]?.method).toBe("session.list");
  });

  it("能力受限投影只在明确接受后为全部变更请求附加稳定决定", async () => {
    const fake = makeFakeHostLink();
    let complete = false;
    let unavailableCapabilities = ["排程暂不可用"];
    fake.setResponder((method) => {
      if (method === "session.list") {
        return {
          conversations: [],
          availability: complete
            ? {
                capabilitySet: "complete",
                continuationConfirmation: "not-required",
              }
            : {
                capabilitySet: "limited",
                continuationConfirmation: "required",
                unavailableCapabilities,
              },
        };
      }
      if (method === "session.send") {
        return {
          conversationId: "conv-1",
          sessionId: "conv-1",
          turnId: "turn-1",
        };
      }
      if (method === "session.rename") {
        return { conversationId: "conv-1", name: "新名" };
      }
      if (method === "session.new") {
        return { conversationId: "conv-new", name: "新对话" };
      }
      if (method === "session.compact") {
        return { modified: false, tokensBefore: 0, tokensAfter: 0 };
      }
      if (method === "session.taskListUpdate") {
        return { ok: true, message: "ok", taskList: { items: [] } };
      }
      if (method === "session.resume") {
        return {
          conversationId: "conv-1",
          name: "默认对话",
          active: false,
          busy: false,
        };
      }
      return {};
    });
    const facade = new RpcConversationFacade(fake.link);

    await facade.list();
    expect(facade.pendingContinuationConfirmation()).toEqual([
      "排程暂不可用",
    ]);
    facade.confirmContinuation();
    expect(facade.pendingContinuationConfirmation()).toBeNull();

    await facade.send("继续", "conv-1", "turn-1");
    await facade.rename("conv-1", "新名");
    await facade.delete("conv-1");
    await facade.abort("conv-1", "abort-1");
    await facade.newConversation();
    await facade.clear("conv-1");
    await facade.compact("conv-1");
    await facade.taskListUpdate("conv-1", { kind: "add", content: "x" });
    await facade.resume("conv-1");

    expect(fake.requests.slice(1)).toHaveLength(9);
    for (const request of fake.requests.slice(1)) {
      expect(request.params).toMatchObject({ acceptLimitedCapabilities: true });
    }

    unavailableCapabilities = ["任务推进确认暂不可处理"];
    await facade.list();
    expect(facade.pendingContinuationConfirmation()).toEqual(
      unavailableCapabilities,
    );

    complete = true;
    await facade.list();
    expect(facade.pendingContinuationConfirmation()).toBeNull();
    await facade.newConversation();
    expect(fake.requests.at(-1)).toEqual({
      method: "session.new",
      params: {},
    });
  });

  it("history 透传 limit / before 游标", async () => {
    const fake = makeFakeHostLink();
    fake.setResponder(() => ({ runs: [], hasMore: false }));
    const facade = new RpcConversationFacade(fake.link);

    const page = await facade.history("conv-1", {
      limit: 5,
      before: { shardId: "s1", runIndex: 3 },
    });
    expect(page).toEqual({ runs: [], hasMore: false });
    expect(fake.requests).toEqual([
      {
        method: "session.history",
        params: {
          conversationId: "conv-1",
          limit: 5,
          before: { shardId: "s1", runIndex: 3 },
        },
      },
    ]);
  });

  it("statusHistory preserves the authority cursor and continuation", async () => {
    const fake = makeFakeHostLink();
    const cursor = {
      conversationId: "conv-1",
      runId: "run-1",
      afterStatusRevision: 4,
    };
    fake.setResponder(() => ({
      notices: [],
      next: [cursor],
    }));
    const facade = new RpcConversationFacade(fake.link);

    await expect(facade.statusHistory([cursor])).resolves.toEqual({
      notices: [],
      next: [cursor],
    });
    expect(fake.requests).toEqual([
      {
        method: "session.statusHistory",
        params: { conversationId: cursor.conversationId, cursors: [{ runId: cursor.runId, afterStatusRevision: cursor.afterStatusRevision }] },
      },
    ]);
  });

  it("statusHistory groups owners by conversation and bounds each request", async () => {
    const fake = makeFakeHostLink();
    fake.setResponder((_method, raw) => {
      const params = raw as { conversationId: string; cursors: { runId: string; afterStatusRevision: number }[] };
      return { notices: [], next: params.cursors.map(cursor => ({ conversationId: params.conversationId, ...cursor })) };
    });
    const cursors = Array.from({ length: 65 }, (_, index) => ({ conversationId: "a", runId: `r-${index}`, afterStatusRevision: 2 }));
    cursors.push({ conversationId: "b", runId: "r-b", afterStatusRevision: 3 });
    const facade = new RpcConversationFacade(fake.link);
    expect((await facade.statusHistory(cursors)).next).toEqual(cursors);
    expect(fake.requests.map(request => (request.params as { cursors: unknown[] }).cursors.length)).toEqual([64, 1, 1]);
    expect(fake.requests.every(request => request.method === "session.statusHistory")).toBe(true);
  });

  it("rename / delete / abort / taskList / subscribe / unsubscribe 的方法名与参数", async () => {
    const fake = makeFakeHostLink();
    fake.setResponder((method) =>
      method === "session.rename"
        ? { conversationId: "ws:scene-1:conv-9", name: "新名" }
        : method === "session.subscribe"
          ? { subscribed: true }
          : method === "session.taskList"
            ? { taskList: { items: [] } }
            : method === "session.taskListUpdate"
              ? { ok: true, message: "ok", taskList: { items: [] } }
              : {},
    );
    const facade = new RpcConversationFacade(fake.link);

    // rename 返回保持入参全域键(ws: 前缀)——宿主契约,facade 原样透传
    const renamed = await facade.rename("ws:scene-1:conv-9", "新名");
    expect(renamed.conversationId).toBe("ws:scene-1:conv-9");

    await facade.delete("conv-1");
    await facade.abort("conv-1", "abort-request-1");
    expect((await facade.taskList("conv-1")).taskList).toEqual({ items: [] });
    await facade.taskListUpdate("conv-1", { kind: "add", content: "x" });
    expect(await facade.subscribe("conv-1")).toBe(true);
    await facade.unsubscribe("conv-1");

    expect(fake.requests.map((r) => r.method)).toEqual([
      "session.rename",
      "session.delete",
      "session.abort",
      "session.taskList",
      "session.taskListUpdate",
      "session.subscribe",
      "session.unsubscribe",
    ]);
    expect(fake.requests[1]?.params).toEqual({
      conversationId: "conv-1",
      requestId: expect.stringMatching(/^delete:turn_/u),
    });
    expect(fake.requests[2]?.params).toEqual({
      conversationId: "conv-1",
      requestId: "abort-request-1",
    });
    expect(fake.requests[4]?.params).toEqual({
      conversationId: "conv-1",
      action: { kind: "add", content: "x" },
      requestId: expect.stringMatching(/^task-list:turn_/u),
    });
  });

  it("advancement confirm / revise / cancel 透传控制面方法与参数", async () => {
    const fake = makeFakeHostLink();
    fake.setResponder((method) =>
      method === "session.advancementConfirm"
        ? {
            conversationId: "conv-1",
            sessionId: "conv-1",
            turnId: "turn-1",
            status: "confirmed",
            advancementSessionId: "adv-1",
            runStatus: "immediate",
          }
        : method === "session.advancementRevise"
          ? {
              conversationId: "conv-1",
              sessionId: "conv-1",
              status: "revised",
              advancementSessionId: "adv-1",
              rubricDraftId: "draft-2",
              rubricDraft: { draftId: "draft-2" },
            }
        : {
            conversationId: "conv-1",
            sessionId: "conv-1",
            status: "cancelled",
            advancementSessionId: "adv-1",
          },
    );
    const facade = new RpcConversationFacade(fake.link);

    await expect(
      facade.confirmAdvancement("conv-1", "adv-1", "draft-1", {
        kind: "update-existing",
        rubricId: "rubric-nearby",
      }),
    ).resolves.toMatchObject({ status: "confirmed", turnId: "turn-1" });
    await expect(
      facade.reviseAdvancement("conv-1", "adv-1", "补充文档验收"),
    ).resolves.toMatchObject({ status: "revised", rubricDraftId: "draft-2" });
    await expect(
      facade.cancelAdvancement("conv-1", "adv-1", { executeOriginal: true }),
    ).resolves.toMatchObject({ status: "cancelled" });

    expect(fake.requests).toEqual([
      {
        method: "session.advancementConfirm",
        params: {
          submissionId: expect.stringMatching(/^turn_/u),
          conversationId: "conv-1",
          advancementSessionId: "adv-1",
          rubricDraftId: "draft-1",
          rubricPersistence: {
            kind: "update-existing",
            rubricId: "rubric-nearby",
          },
        },
      },
      {
        method: "session.advancementRevise",
        params: {
          submissionId: expect.stringMatching(/^turn_/u),
          conversationId: "conv-1",
          advancementSessionId: "adv-1",
          userFeedback: "补充文档验收",
        },
      },
      {
        method: "session.advancementCancel",
        params: {
          submissionId: expect.stringMatching(/^turn_/u),
          conversationId: "conv-1",
          advancementSessionId: "adv-1",
          executeOriginal: true,
        },
      },
    ]);
  });

  it("new / clear / compact / contextBudget / usage / resume 的方法名与参数", async () => {
    const fake = makeFakeHostLink();
    fake.setResponder((method) =>
      method === "session.new"
        ? { conversationId: "conv-new", name: "新对话" }
        : method === "session.compact"
          ? { modified: true, tokensBefore: 100, tokensAfter: 40 }
          : method === "session.contextBudget"
            ? {
                budget: {
                  contextWindow: 200_000,
                  effectiveWindow: 180_000,
                  currentTokens: 12_000,
                  usageRatio: 0.067,
                  status: "normal",
                },
                turnCount: 3,
                calibrationFactor: 1,
              }
            : method === "session.usage"
              ? {
                  budget: {
                    contextWindow: 200_000,
                    effectiveWindow: 180_000,
                    currentTokens: 12_000,
                    usageRatio: 0.067,
                    status: "normal",
                  },
                  turnCount: 3,
                  calibrationFactor: 1,
                  subUsages: [
                    {
                      index: 1,
                      description: "调研",
                      tokens: 100,
                      status: "succeeded",
                    },
                  ],
                }
            : method === "session.resume"
              ? {
                  conversationId: "conv-1",
                  name: "默认对话",
                  active: true,
                  busy: false,
                }
              : {},
    );
    const facade = new RpcConversationFacade(fake.link);

    expect(await facade.newConversation()).toEqual({
      conversationId: "conv-new",
      name: "新对话",
    });
    await facade.clear("conv-1");
    expect(await facade.compact("conv-1")).toMatchObject({
      modified: true,
      tokensAfter: 40,
    });
    expect((await facade.contextBudget("conv-1")).turnCount).toBe(3);
    expect((await facade.usage("conv-1")).subUsages).toHaveLength(1);
    const beforeResume = Date.now();
    expect(await facade.resume("conv-1")).toMatchObject({
      conversationId: "conv-1",
      active: true,
    });

    expect(fake.requests).toEqual([
      { method: "session.new", params: {} },
      {
        method: "session.clear",
        params: {
          conversationId: "conv-1",
          requestId: expect.stringMatching(/^clear:turn_/u),
        },
      },
      { method: "session.compact", params: { conversationId: "conv-1" } },
      { method: "session.contextBudget", params: { conversationId: "conv-1" } },
      { method: "session.usage", params: { conversationId: "conv-1" } },
      { method: "session.resume", params: { conversationId: "conv-1" }, options: { deadline: expect.any(Number) } },
    ]);
    const { deadline } = fake.requests.at(-1)!.options as { deadline: number };
    expect(deadline).toBeGreaterThanOrEqual(beforeResume + 15 * 60_000);
    expect(deadline).toBeLessThanOrEqual(Date.now() + 15 * 60_000);
  });

  it("resumeIfExists 只把 NOT_FOUND 翻译为 null,其它错误保持异常", async () => {
    const fake = makeFakeHostLink();
    const facade = new RpcConversationFacade(fake.link);

    fake.setResponder(() => {
      throw new RpcClientError(RPC_ERROR_CODES.NOT_FOUND, "Session not found");
    });
    await expect(facade.resumeIfExists("missing")).resolves.toBeNull();

    fake.setResponder(() => {
      throw new RpcClientError(RPC_ERROR_CODES.INTERNAL_ERROR, "boom");
    });
    await expect(facade.resumeIfExists("conv-1")).rejects.toMatchObject({
      code: RPC_ERROR_CODES.INTERNAL_ERROR,
    });
  });
});

describe("RpcConversationFacade · 通知还原", () => {
  it("all conversation notifications preserve their authority payload", () => {
    const fake = makeFakeHostLink();
    const facade = new RpcConversationFacade(fake.link);

    const deltas: SessionDeltaPayload[] = [];
    const changes: SessionChangedPayload[] = [];
    const activities: SessionActivityPayload[] = [];
    const completes: unknown[] = [];
    const finals: unknown[] = [];
    const statuses: unknown[] = [];
    const assignmentFrames: unknown[] = [];
    const intents: unknown[] = [];
    facade.onDelta((p) => deltas.push(p));
    facade.onComplete((p) => completes.push(p));
    facade.onFinal((p) => finals.push(p));
    facade.onStatus((p) => statuses.push(p));
    facade.onAssignmentStream((p) => assignmentFrames.push(p));
    facade.onChanged((p) => changes.push(p));
    facade.onActivity((p) => activities.push(p));
    facade.onPostTurnControlIntent((p) => intents.push(p));

    fake.notify("session.delta", {
      conversationId: "conv-1",
      sessionId: "conv-1",
      turnId: "turn-1",
      delta: { type: "text_delta", text: "hi" },
    });
    fake.notify("session.complete", {
      conversationId: "conv-1",
      sessionId: "conv-1",
      turnId: "turn-1",
      result: { reason: "completed" },
    });
    fake.notify("session.final", {
      v: 1,
      conversationId: "conv-1",
      runId: "run-1",
      commitRevision: 1,
      digest: `sha256:${"a".repeat(64)}`,
    });
    fake.notify("session.status", {
      v: 1,
      ref: { execution: "conversation", conversationId: "conv-1", runId: "run-1" },
      state: "running",
      statusRevision: 1,
      actions: [],
      at: "2026-07-18T00:00:00.000Z",
    });
    fake.notify("session.assignmentStream", {
      v: 1,
      assignmentId: "assignment-1",
      ref: {
        execution: "conversation",
        conversationId: "conv-1",
        runId: "run-1",
        ownerEpoch: 1,
      },
      seq: 1,
      previousDigest: null,
      digest: `sha256:${"b".repeat(64)}`,
      payload: {
        kind: "agent-yield",
        yield: { type: "text_delta", text: "hi" },
      },
    });
    fake.notify("session.changed", {
      conversationId: "conv-1",
      change: "renamed",
      name: "新名",
    });
    fake.notify("session.activity", {
      conversationId: "conv-other",
      source: "feishu",
      lastActiveAt: "2026-01-01T00:00:00.000Z",
      unreadHint: true,
      listInvalidated: true,
    });
    fake.notify("session.postTurnControlIntent", {
      conversationId: "conv-1",
      turnId: "turn-1",
      intent: { kind: "enter", sceneId: "scene-1" },
      conflict: { kindsSeen: ["exit", "enter"] },
    });

    expect(deltas).toHaveLength(1);
    expect(deltas[0]?.delta).toEqual({ type: "text_delta", text: "hi" });
    expect(completes).toHaveLength(1);
    expect(finals).toHaveLength(1);
    expect(statuses).toHaveLength(1);
    expect(assignmentFrames).toHaveLength(1);
    expect(changes[0]).toEqual({
      conversationId: "conv-1",
      change: "renamed",
      name: "新名",
    });
    expect(activities[0]).toEqual({
      conversationId: "conv-other",
      source: "feishu",
      lastActiveAt: "2026-01-01T00:00:00.000Z",
      unreadHint: true,
      listInvalidated: true,
    });
    expect(intents[0]).toEqual({
      conversationId: "conv-1",
      turnId: "turn-1",
      intent: { kind: "enter", sceneId: "scene-1" },
      conflict: { kindsSeen: ["exit", "enter"] },
    });
  });

  it("退订后不再触达", () => {
    const fake = makeFakeHostLink();
    const facade = new RpcConversationFacade(fake.link);

    const deltas: unknown[] = [];
    const off = facade.onDelta((p) => deltas.push(p));
    off();
    fake.notify("session.delta", {
      conversationId: "conv-1",
      sessionId: "conv-1",
      turnId: "turn-1",
      delta: { type: "text_delta", text: "hi" },
    });
    expect(deltas).toEqual([]);
    expect(fake.handlerCount("session.delta")).toBe(0);
  });
});


describe("Advancement response recovery", () => {
  it.each(["original-saved", "revision-saved", "not-saved", "cancelled", "contract-failed", "direct"] as const)("recovers %s without a second submission", async kind => {
    const fake = makeFakeHostLink(); let sends = 0;
    const base = { conversationId: "conv", sessionId: "conv", turnId: "current-input" };
    const result = kind === "direct" ? { ...base, turnId: "original-input", runId: "original-run" }
      : kind === "cancelled" ? { ...base, status: "cancelled", advancementSessionId: "adv" }
      : kind === "contract-failed" ? { ...base, status: "contract-failed", error: { message: "failed" } }
      : { ...base, turnId: "original-input", status: "awaiting-rubric-confirmation", advancementSessionId: "adv",
          rubricDraftId: "draft", rubricDraft: { draftId: "draft" }, submission: { turnId: "current-input", disposition: kind } };
    fake.setResponder(method => {
      if (method === "session.send") { sends++; throw new RpcClientClosedError(); }
      return { status: "settled", conversationId: "conv", turnId: "current-input", result };
    });
    expect(await new RpcConversationFacade(fake.link).send("control", "conv", "current-input")).toEqual(result);
    expect(sends).toBe(1);
  });

  it("keeps a button identity across the finite automatic budget and manual retry", async () => {
    const fake = makeFakeHostLink(); let sends = 0, savedId = "", ready = false;
    fake.setResponder((method, params: any) => {
      if (method === "session.advancementConfirm") { sends++; savedId = params.submissionId; throw new RpcClientClosedError(); }
      expect(params.turnId).toBe(savedId);
      if (!ready) throw new RpcClientClosedError();
      return { status: "settled", conversationId: "conv", turnId: savedId,
        result: { conversationId: "conv", sessionId: "conv", turnId: "original", runId: "run-original" } };
    });
    const facade = new RpcConversationFacade(fake.link);
    await expect(facade.confirmAdvancement("conv", "adv", "draft")).rejects.toThrow("只查询原结果");
    expect(fake.requests).toHaveLength(4);
    ready = true;
    expect(await facade.confirmAdvancement("conv", "adv", "draft")).toMatchObject({ status: "confirmed", turnId: "original", runId: "run-original" });
    expect(sends).toBe(1); expect(fake.requests).toHaveLength(5);
  });

  it("holds revision response ownership through projection and never recovers a consumer exception", async () => {
    const fake = makeFakeHostLink(), client = await fake.link.getClient();
    let held = false;
    client.consume = async (_method, _params, consumer) => { held = true; try { return await consumer({ status: "revised" } as any); } finally { held = false; } };
    const facade = new RpcConversationFacade(fake.link);
    await expect(facade.consumeReviseAdvancement("conv", "adv", "feedback", () => { expect(held).toBe(true); throw Error("projection failed"); }, "seen-draft")).rejects.toThrow("projection failed");
    expect(fake.requests).toHaveLength(0);
    expect(facade.hasPendingAdvancement("conv")).toBe(true);
    delete client.consume;
    fake.setResponder((_method, params:any) => ({status: "settled", conversationId: "conv", turnId: params.turnId,
      result: {status:"awaiting-rubric-confirmation", conversationId:"conv", turnId:"original", advancementSessionId:"adv",rubricDraftId:"new",rubricDraft:{draftId:"new"}}}));
    await expect(facade.consumePendingAdvancement("conv", result => (result as any).rubricDraftId)).resolves.toBe("new");
    expect(facade.hasPendingAdvancement("conv")).toBe(false);
  });
});

 it("releases a known rejected button before the next explicit action", async () => {
  const fake = makeFakeHostLink(); let sends = 0; const identities: string[] = [];
  fake.setResponder((method, params: any) => {
    if (method === "session.advancementConfirm") { sends++; identities.push(params.submissionId); if (sends === 1) throw new RpcClientClosedError(); return { status: "confirmed", conversationId: "conv", turnId: "original", runId: "run" }; }
    return { status: "rejected", code: "TURN_NOT_ADMITTED" };
  });
  const facade = new RpcConversationFacade(fake.link);
  await expect(facade.confirmAdvancement("conv", "adv", "draft")).rejects.toThrow("未被接纳");
  await expect(facade.confirmAdvancement("conv", "adv", "draft")).resolves.toMatchObject({ status: "confirmed" });
  expect(sends).toBe(2); expect(new Set(identities).size).toBe(2);
 });
