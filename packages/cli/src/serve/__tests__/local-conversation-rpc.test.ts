import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from 'node:events';
import { createRpcConnection } from '../../../../server/src/rpc/connection.js';
import { projectProcessYield } from '@zhixing-ai/rpc/session-wire';
import { localConversationId, type TaskListState } from "@zhixing-ai/core/conversation";
import { RPC_ERROR_CODES, RpcAppError } from "@zhixing-ai/server";
import { parseConversationResolutionFence } from "@zhixing-ai/owner-kernel/conversation-control";
import {
  ExecutorFirstPartyRpcRouter,
  LocalConversationRpcRouter,
} from "../local-conversation-rpc.js";
import { assignedNote,mockReadiness,noteTool } from "./engine-issuance.js";
import { createLocalOwnerAssemblyFixture, FIXTURE_EXECUTOR_READINESS } from "./local-owner-assembly-fixture.js";
import { checkPublishedPages } from "./tool-output-proof.js";
import { CurrentAnchorFirstPartyRpcRouter } from "../first-party-conversation-mesh.js";
import type { LocalConversationOwnerPort } from "../local-conversation-owner.js";

const DEVICE_ID = "device-abcdef";
const CONVERSATION_ID = localConversationId(
  DEVICE_ID,
  "01ARZ3NDEKTSV4RRFFQ69G5FAV",
);

describe("LocalConversationRpcRouter", () => {
  it.each(["executor-only","anchor-executor"] as const)("pages a signed %s device-local result with the anchor offline",async profile=>{
    let note!:ReturnType<typeof assignedNote>;
    let runId: string | undefined;
    const fixture = await createLocalOwnerAssemblyFixture({
      profile, execution:{
        onRunStatus(notice) {runId=notice.ref.runId;},
        readiness:{...FIXTURE_EXECUTOR_READINESS,...mockReadiness,tools:[noteTool]},
        create(home,interactions){
          note=assignedNote(home,"uninterrupted",interactions);
          return note.conversation;
        },
      },
    });
    const { port:owner,assembly,authority } = fixture;
    const {deviceId} = authority;
    const remoteFor=vi.fn(():never=>{throw new Error("offline");});
    const anchor= new CurrentAnchorFirstPartyRpcRouter({deviceId,
      currentAnchorDeviceId:()=> "standby-elsewhere",remoteFor,
      localOwner:owner,
    });
    const router = profile==="anchor-executor"?anchor:new ExecutorFirstPartyRpcRouter({
      local:new LocalConversationRpcRouter({ deviceId,owner,remoteFor }),currentAnchor:anchor,
    });
    try {
      await assembly.start();
      const conversationId=await owner.createConversation();
      const turn=await fixture.runTurn({conversationId,text:"write the note",turnId:"publish-one"});
      if(turn.kind==="error") throw turn.error;
      if(turn.kind!=="settled") throw Error("Local conversation did not commit");
      if (!runId) throw Error("Missing signed local run");
      const page=await owner.statusHistory([{conversationId,runId,afterStatusRevision:0}]);
      const ref=page.notices[0]?.ref;
      if(!ref || ref.execution!=="conversation")throw Error("Missing device-local run");
      await checkPublishedPages(ref,undefined,note.expire,router);
      expect(remoteFor).not.toHaveBeenCalled();
      expect(await note.inspect()).toEqual({writes:1,confirmations:1,models:2,cutCount:0,note:"checked"});
    }finally{await assembly.close();await authority.stopStorageMaintenance();}
  },60000);

  it('negotiates real connection presentation and projects owner notifications through the shared egress', async () => {
    const port = ownerPort();
    const router = new LocalConversationRpcRouter({ deviceId: DEVICE_ID, owner: port, remoteFor: () => { throw new Error('not remote'); } });
    const plain = presentationConnection(), enhanced = presentationConnection();
    const subscribe = (connection: typeof plain.connection, presentation?: 'default' | 'bounded-v1') => router.dispatch({
      method: 'session.subscribe', params: { conversationId: CONVERSATION_ID, replayFinals: false, ...(presentation ? { presentation } : {}) }, connection,
    });
    expect(await subscribe(plain.connection)).toMatchObject({ result: { subscribed: true, presentation: 'default' } });
    expect(await subscribe(enhanced.connection, 'bounded-v1')).toMatchObject({ result: { subscribed: true, presentation: 'bounded-v1' } });
    await router.dispatch({ method: 'session.send', params: { conversationId: CONVERSATION_ID, turnId: 'turn-1', text: 'edit', acceptLimitedCapabilities: true }, connection: plain.connection });
    const turnNotify = vi.mocked(port.createAgentTurnExecution).mock.calls[0]![0].notify;
    plain.notifications.length = 0;
    enhanced.notifications.length = 0;
    const publish = vi.mocked(port.subscribeRunNotifications).mock.calls[0]![0];
    const delta = { type: 'tool_end' as const, id: 'edit', name: 'edit', duration: 0, result: { content: 'saved', presentation: presentationDiff() } };
    const value = projectProcessYield({ conversationId: CONVERSATION_ID, runId: 'run-1', assignmentId: 'assignment-1', streamEpoch: 1, sourceSeq: 1, observedAt: performance.now() }, delta);
    publish({ conversationId: CONVERSATION_ID, method: 'session.process', params: value });
    turnNotify('session.delta', { conversationId: CONVERSATION_ID, turnId: 'turn-1', delta });
    turnNotify('session.assignmentStream', { ref: 'canonical-private' });
    expect(plain.notifications).toHaveLength(2);
    expect(enhanced.notifications).toHaveLength(2);
    expect(JSON.stringify(plain.notifications)).not.toMatch(/file-diff|presentation|"ref"/u);
    expect(JSON.stringify(enhanced.notifications)).toContain('file-diff');
    await subscribe(enhanced.connection, 'default');
    publish({ conversationId: CONVERSATION_ID, method: 'session.process', params: value });
    expect(JSON.stringify(enhanced.notifications.at(-1))).not.toContain('file-diff');
    await subscribe(enhanced.connection, 'bounded-v1');
    publish({ conversationId: CONVERSATION_ID, method: 'session.process', params: value });
    expect(JSON.stringify(enhanced.notifications.at(-1))).not.toContain('file-diff');
    publish({ conversationId: CONVERSATION_ID, method: 'session.process', params: { ...value, source: { ...value.source, sourceSeq: 2, observedAt: performance.now() } } });
    expect(JSON.stringify(enhanced.notifications.at(-1))).toContain('file-diff');
    await router.dispatch({ method: 'session.unsubscribe', params: { conversationId: CONVERSATION_ID }, connection: enhanced.connection });
    const count = enhanced.notifications.length;
    publish({ conversationId: CONVERSATION_ID, method: 'session.process', params: value });
    expect(enhanced.notifications).toHaveLength(count);
    expect(enhanced.connection.presentationProfile!(CONVERSATION_ID)).toBe('default');
    plain.connection.close();
    const plainCount = plain.notifications.length;
    turnNotify('session.complete', { conversationId: CONVERSATION_ID });
    expect(plain.notifications).toHaveLength(plainCount);
    const replacement = presentationConnection();
    await subscribe(replacement.connection);
    publish({ conversationId: CONVERSATION_ID, method: 'session.process', params: value });
    expect(JSON.stringify(replacement.notifications)).not.toContain('file-diff');
  });

  it.each(['pause', 'resubscribe', 'close'] as const)('keeps replay bound to observation lifetime across %s', async action => {
    const port = ownerPort();
    let release!: (value: Awaited<ReturnType<typeof port.finalHistory>>) => void;
    let entered!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    vi.mocked(port.finalHistory).mockImplementationOnce(() => { entered(); return new Promise(resolve => { release = resolve; }); });
    const router = new LocalConversationRpcRouter({ deviceId: DEVICE_ID, owner: port, remoteFor: () => { throw new Error('not remote'); } });
    const { connection, notifications } = presentationConnection();
    const pending = router.dispatch({ method: 'session.subscribe', params: { conversationId: CONVERSATION_ID, presentation: 'bounded-v1' }, connection });
    await waiting;
    const revision = connection.observationRevision!(CONVERSATION_ID);
    if (action === 'close') connection.close();
    else {
      if (action === 'resubscribe') await router.dispatch({ method: 'session.unsubscribe', params: { conversationId: CONVERSATION_ID }, connection });
      await router.dispatch({ method: 'session.subscribe', params: { conversationId: CONVERSATION_ID, presentation: 'default', replayFinals: false }, connection });
    }
    release([{ frame: { conversationId: CONVERSATION_ID, runId: 'run-final', commitRevision: 4 }, publishResults: [{ conversationId: CONVERSATION_ID, runId: 'run-final', seq: 1, assignmentId: 'assignment-1' }] }] as never);
    await pending;
    if (action === 'pause') {
      expect(connection.observationRevision!(CONVERSATION_ID)).toBe(revision);
      expect(notifications.map(item => item.method)).toEqual(['session.final', 'session.event']);
      expect(notifications[1]).toMatchObject({ params: { scope: 'control', event: 'publish:result' } });
    } else expect(notifications).toEqual([]);
  });

  it('bounds real connection observations and rejects invalid presentation without consuming capacity', async () => {
    const port = ownerPort();
    const router = new LocalConversationRpcRouter({ deviceId: DEVICE_ID, owner: port, remoteFor: () => { throw new Error('not remote'); } });
    const { connection } = presentationConnection();
    for (const presentation of ['unbounded', null, true, {}]) {
      await expect(router.dispatch({ method: 'session.subscribe', params: { conversationId: CONVERSATION_ID, presentation }, connection })).rejects.toMatchObject({ code: RPC_ERROR_CODES.INVALID_PARAMS });
    }
    expect(connection.observationRevision!(CONVERSATION_ID)).toBe(-1);
    for (let n = 0; n < 128; n++) expect(connection.setPresentationProfile!('reserved-' + n, 'default')).toBe(true);
    await expect(router.dispatch({ method: 'session.subscribe', params: { conversationId: CONVERSATION_ID }, connection })).rejects.toMatchObject({ code: RPC_ERROR_CODES.INVALID_PARAMS });
    connection.dropPresentationProfile!('reserved-0');
    expect(await router.dispatch({ method: 'session.subscribe', params: { conversationId: CONVERSATION_ID }, connection })).toMatchObject({ result: { subscribed: true } });
    connection.close();
    expect(connection.setPresentationProfile!('closed', 'bounded-v1')).toBe(false);
  });

  it("status history follows the current owner and refuses reads during takeover", async () => {
    const owner = ownerPort();
    const request = { method: "session.statusHistory", params: { conversationId: CONVERSATION_ID, cursors: [{ runId: "run-b", afterStatusRevision: 2 }] }, connection: fakeConnection() };
    const remote = { dispatch: vi.fn(async () => ({ notices: [], next: [] })) };
    const router = new LocalConversationRpcRouter({ deviceId: DEVICE_ID, owner, remoteFor: () => remote as never });
    await router.dispatch(request);
    expect(owner.statusHistory).toHaveBeenCalledExactlyOnceWith([{ conversationId: CONVERSATION_ID, runId: "run-b", afterStatusRevision: 2 }]);
    vi.mocked(owner.currentAuthority).mockResolvedValue(fencedRoute(CONVERSATION_ID, "new-owner", 2).authority);
    await router.dispatch(request);
    expect(remote.dispatch).toHaveBeenCalledExactlyOnceWith(request.method, request.params, request.connection);
    for (const state of ["frozen", "importing"] as const) {
      vi.mocked(owner.currentAuthority).mockResolvedValue({ ...fencedRoute(CONVERSATION_ID, "new-owner", 2).authority, state });
      await expect(router.dispatch(request)).rejects.toMatchObject({ code: RPC_ERROR_CODES.BUSY });
    }
    expect(owner.statusHistory).toHaveBeenCalledOnce();
    expect(remote.dispatch).toHaveBeenCalledOnce();
  });
  it("replays owner finals from the requested subscription revision and rejects invalid cursors", async () => {
    const port = ownerPort();
    const router = new LocalConversationRpcRouter({ deviceId: DEVICE_ID, owner: port, remoteFor: () => { throw new Error("not remote"); } });
    const connection = fakeConnection();
    const frame = { conversationId: CONVERSATION_ID, runId: "run-final", commitRevision: 4 };
    vi.mocked(port.finalHistory).mockResolvedValue([{ frame, publishResults: [] }] as never);
    await router.dispatch({ method: "session.subscribe", params: { conversationId: CONVERSATION_ID, afterCommitRevision: 3 }, connection });
    expect(port.finalHistory).toHaveBeenCalledExactlyOnceWith(CONVERSATION_ID, 3);
    expect(connection.notify).toHaveBeenCalledWith("session.final", frame);
    for (const revision of [-1, 1.5, "3", null]) {
      await expect(router.dispatch({ method: "session.subscribe", params: { conversationId: CONVERSATION_ID, afterCommitRevision: revision }, connection })).rejects.toMatchObject({ code: RPC_ERROR_CODES.INVALID_PARAMS });
    }
    expect(port.finalHistory).toHaveBeenCalledOnce();
  });

  it("公开受限能力并在明确接受前拒绝全部变更入口", async () => {
    const owner = ownerPort();
    const router = new LocalConversationRpcRouter({
      deviceId: DEVICE_ID,
      owner,
      remoteFor: () => { throw new Error("unexpected remote route"); },
    });
    const connection = fakeConnection();

    await expect(
      router.dispatch({ method: "session.list", params: {}, connection }),
    ).resolves.toMatchObject({
      handled: true,
      result: {
        conversations: [{ conversationId: CONVERSATION_ID }],
        availability: {
          capabilitySet: "limited",
          continuationConfirmation: "required",
        },
      },
    });
    for (const method of [
      "session.new",
      "session.resume",
      "session.send",
      "session.abort",
      "session.rename",
      "session.clear",
      "session.delete",
      "session.compact",
      "session.taskListUpdate",
    ]) {
      await expect(
        router.dispatch({ method, params: {}, connection }),
      ).rejects.toMatchObject({
        code: RPC_ERROR_CODES.INVALID_PARAMS,
        message: "继续前请先明确接受当前会话能力限制。",
      });
    }
    await expect(
      router.dispatch({
        method: "session.new",
        params: { acceptLimitedCapabilities: "true" },
        connection,
      }),
    ).rejects.toMatchObject({ code: RPC_ERROR_CODES.INVALID_PARAMS });
    expect(owner.createConversation).not.toHaveBeenCalled();
    expect(owner.agentTurnAdmission.admit).not.toHaveBeenCalled();
    expect(owner.taskLists.maintain).not.toHaveBeenCalled();
  });

  it("仅允许本机身份并复用 session wire 推送 turn", async () => {
    const port = ownerPort();
    const router = new LocalConversationRpcRouter({
      deviceId: DEVICE_ID,
      owner: port,
      remoteFor: () => { throw new Error("unexpected remote route"); },
    });
    const connection = fakeConnection();

    await router.dispatch({
      method: "session.subscribe",
      params: { conversationId: CONVERSATION_ID },
      connection,
    });
    const result = await router.dispatch({
      method: "session.send",
      params: {
        conversationId: CONVERSATION_ID,
        turnId: "turn-local-1",
        text: "继续工作",
        acceptLimitedCapabilities: true,
      },
      connection,
    });

    expect(result).toMatchObject({
      handled: true,
      result: {
        conversationId: CONVERSATION_ID,
        turnId: "turn-local-1",
        runId: "run-local-1",
      },
    });
    expect(connection.notify).toHaveBeenCalledWith(
      "session.complete",
      expect.objectContaining({ conversationId: CONVERSATION_ID }),
    );

    await expect(
      router.dispatch({
        method: "session.send",
        params: {
          conversationId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
          turnId: "turn-old-1",
          text: "旧对话",
          acceptLimitedCapabilities: true,
        },
        connection,
      }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof RpcAppError &&
        error.message ===
          "这个对话当前不可修改，请从列表中重新选择或在完整能力恢复后重试。",
    );
  });

  it("task-list 查询与更新只经 Conversation 应用并投影一次 committed fact", async () => {
    const port = ownerPort();
    const router = new LocalConversationRpcRouter({
      deviceId: DEVICE_ID,
      owner: port,
      remoteFor: () => { throw new Error("unexpected remote route"); },
    });
    const connection = fakeConnection();
    await router.dispatch({
      method: "session.subscribe",
      params: { conversationId: CONVERSATION_ID },
      connection,
    });

    await expect(router.dispatch({
      method: "session.taskList",
      params: { conversationId: CONVERSATION_ID },
      connection,
    })).resolves.toEqual({
      handled: true,
      result: { taskList: { items: [] } },
    });
    await expect(router.dispatch({
      method: "session.taskListUpdate",
      params: {
        conversationId: CONVERSATION_ID,
        requestId: "task-operation-1",
        action: { kind: "add", content: "写周报" },
        acceptLimitedCapabilities: true,
      },
      connection,
    })).resolves.toEqual({
      handled: true,
      result: {
        ok: true,
        message: '✓ 添加：“写周报”',
        taskList: {
          items: [{ id: "task-operation-1-task", content: "写周报", status: "pending" }],
        },
      },
    });

    expect(port.taskLists.maintain).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: CONVERSATION_ID,
        operationId: "task-operation-1",
      }),
    );
    expect(port.mutateSession).not.toHaveBeenCalled();
    expect(port.sessionState.readTaskList).not.toHaveBeenCalled();
    expect(connection.notify).toHaveBeenCalledTimes(1);
    expect(connection.notify).toHaveBeenCalledWith(
      "session.changed",
      expect.objectContaining({
        conversationId: CONVERSATION_ID,
        change: "taskList",
      }),
    );

    await expect(router.dispatch({
      method: "session.taskListUpdate",
      params: {
        conversationId: CONVERSATION_ID,
        requestId: "task-operation-2",
        action: { kind: "done", token: "missing" },
        acceptLimitedCapabilities: true,
      },
      connection,
    })).resolves.toEqual({
      handled: true,
      result: {
        ok: false,
        message: expect.any(String),
        taskList: {
          items: [{ id: "task-operation-1-task", content: "写周报", status: "pending" }],
        },
      },
    });
    expect(connection.notify).toHaveBeenCalledTimes(1);
  });

  it("task-list owner busy/not-found 由同一应用拒绝且不投影 fact", async () => {
    const port = ownerPort();
    const router = new LocalConversationRpcRouter({
      deviceId: DEVICE_ID,
      owner: port,
      remoteFor: () => { throw new Error("unexpected remote route"); },
    });
    const connection = fakeConnection();
    vi.mocked(port.taskLists.maintain)
      .mockResolvedValueOnce({ status: "busy" })
      .mockResolvedValueOnce({ status: "not-found" });

    const update = (requestId: string) => router.dispatch({
      method: "session.taskListUpdate",
      params: {
        conversationId: CONVERSATION_ID,
        requestId,
        action: { kind: "add", content: "写周报" },
        acceptLimitedCapabilities: true,
      },
      connection,
    });
    await expect(update("task-operation-busy")).rejects.toMatchObject({
      code: RPC_ERROR_CODES.BUSY,
      message: "当前对话仍在收尾或处理其他操作，本次未更新任务列表；请稍后再试。",
      data: { reason: "task-list-busy" },
    });
    await expect(update("task-operation-missing")).rejects.toMatchObject({
      code: RPC_ERROR_CODES.NOT_FOUND,
      message: "当前可用会话中没有这个对话，请从列表中重新选择。",
      data: { reason: "task-list-conversation-not-found" },
    });
    expect(connection.notify).not.toHaveBeenCalled();
    expect(port.mutateSession).not.toHaveBeenCalled();
    expect(port.sessionState.readTaskList).not.toHaveBeenCalled();
  });

  it("session.compact 经同一 Conversation 应用保持能力受限 BUSY 终态", async () => {
    const port = ownerPort();
    const router = new LocalConversationRpcRouter({
      deviceId: DEVICE_ID,
      owner: port,
      remoteFor: () => { throw new Error("unexpected remote route"); },
    });

    await expect(router.dispatch({
      method: "session.compact",
      params: {
        conversationId: CONVERSATION_ID,
        acceptLimitedCapabilities: true,
      },
      connection: fakeConnection(),
    })).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof RpcAppError &&
        error.code === RPC_ERROR_CODES.BUSY &&
        (error.data as { reason?: string } | undefined)?.reason === "compact-unavailable" &&
        error.message ===
          "这项查看或维护暂不可用；你仍可继续当前对话，完整能力恢复后再试。",
    );
    expect(port.mutateSession).not.toHaveBeenCalled();
    expect(port.sessionState.readTranscriptTail).not.toHaveBeenCalled();
  });

  it("contextBudget、usage 与 security 经同一 Conversation 应用保持能力受限 BUSY 终态", async () => {
    const port = ownerPort();
    const router = new LocalConversationRpcRouter({
      deviceId: DEVICE_ID,
      owner: port,
      remoteFor: () => { throw new Error("unexpected remote route"); },
    });
    for (const method of [
      "session.contextBudget",
      "session.usage",
      "session.security",
    ] as const) {
      await expect(router.dispatch({
        method,
        params: { conversationId: CONVERSATION_ID },
        connection: fakeConnection(),
      })).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof RpcAppError &&
          error.code === RPC_ERROR_CODES.BUSY &&
          error.message ===
            "这项查看或维护暂不可用；你仍可继续当前对话，完整能力恢复后再试。",
      );
    }
    expect(port.mutateSession).not.toHaveBeenCalled();
    expect(port.sessionState.readTranscriptTail).not.toHaveBeenCalled();
  });

  it("resume 经 Conversation 应用恢复本机身份并保持缺失终态", async () => {
    const owner = ownerPort();
    const router = new LocalConversationRpcRouter({
      deviceId: DEVICE_ID,
      owner,
      remoteFor: () => {
        throw new Error("unexpected remote route");
      },
    });
    const connection = fakeConnection();

    await expect(
      router.dispatch({
        method: "session.resume",
        params: {
          conversationId: CONVERSATION_ID,
          acceptLimitedCapabilities: true,
        },
        connection,
      }),
    ).resolves.toEqual({
      handled: true,
      result: {
        conversationId: CONVERSATION_ID,
        name: "本机对话",
        active: false,
        busy: false,
      },
    });
    expect(owner.listConversations).toHaveBeenCalled();
    expect(owner.sessionState.readSessionMeta).toHaveBeenCalledWith(
      CONVERSATION_ID,
      expect.objectContaining({
        principal: {
          kind: "host",
          component: "local-conversation-product-api",
        },
      }),
    );

    const missingOwner = ownerPort();
    missingOwner.listConversations = vi.fn(async () => []);
    const missingRouter = new LocalConversationRpcRouter({
      deviceId: DEVICE_ID,
      owner: missingOwner,
      remoteFor: () => {
        throw new Error("unexpected remote route");
      },
    });
    const missingConnection = fakeConnection();
    await expect(
      missingRouter.dispatch({
        method: "session.resume",
        params: {
          conversationId: CONVERSATION_ID,
          acceptLimitedCapabilities: true,
        },
        connection: missingConnection,
      }),
    ).rejects.toMatchObject({
      message: "当前可用会话中没有这个对话，请从列表中重新选择。",
    });
    await missingOwner.commitConversationClear({
      conversationId: CONVERSATION_ID,
      operationId: "probe-missing-resume-observer",
      caller: { kind: "host", component: "test" },
    });
    expect(missingConnection.notify).not.toHaveBeenCalled();
  });

  it("clear 经领域应用重放同一耐久操作且只投影一次通知", async () => {
    const port = ownerPort();
    const router = new LocalConversationRpcRouter({
      deviceId: DEVICE_ID,
      owner: port,
      remoteFor: () => { throw new Error("unexpected remote route"); },
    });
    const connection = fakeConnection();
    await router.dispatch({
      method: "session.subscribe",
      params: { conversationId: CONVERSATION_ID },
      connection,
    });
    const request = {
      method: "session.clear",
      params: {
        conversationId: CONVERSATION_ID,
        requestId: "clear-local-1",
        acceptLimitedCapabilities: true,
      },
      connection,
    };
    await expect(router.dispatch(request)).resolves.toMatchObject({
      handled: true,
      result: { cleared: true },
    });
    await expect(router.dispatch(request)).resolves.toMatchObject({
      handled: true,
      result: { cleared: true },
    });
    expect(port.commitConversationClear).toHaveBeenCalledTimes(2);
    expect(connection.notify).toHaveBeenCalledTimes(1);
    expect(connection.notify).toHaveBeenCalledWith("session.changed", {
      conversationId: CONVERSATION_ID,
      change: "cleared",
    });
    expect(port.mutateSession).not.toHaveBeenCalled();
  });

  it("delete 经同一领域操作重放且只投影一次删除通知", async () => {
    const port = ownerPort();
    const router = new LocalConversationRpcRouter({
      deviceId: DEVICE_ID,
      owner: port,
      remoteFor: () => { throw new Error("unexpected remote route"); },
    });
    const connection = fakeConnection();
    await router.dispatch({
      method: "session.subscribe",
      params: { conversationId: CONVERSATION_ID },
      connection,
    });
    const request = {
      method: "session.delete",
      params: {
        conversationId: CONVERSATION_ID,
        requestId: "delete-local-1",
        acceptLimitedCapabilities: true,
      },
      connection,
    };
    await expect(router.dispatch(request)).resolves.toMatchObject({
      handled: true,
    });
    await expect(router.dispatch(request)).resolves.toMatchObject({
      handled: true,
    });
    expect(port.commitConversationDelete).toHaveBeenCalledTimes(2);
    expect(connection.notify).toHaveBeenCalledTimes(1);
    expect(connection.notify).toHaveBeenCalledWith("session.changed", {
      conversationId: CONVERSATION_ID,
      change: "deleted",
    });
    expect(port.mutateSession).not.toHaveBeenCalled();
  });

  it("全局确认能力返回可行动产品语言且不泄漏内部术语", async () => {
    const router = new LocalConversationRpcRouter({
      deviceId: DEVICE_ID,
      owner: ownerPort(),
      remoteFor: () => { throw new Error("unexpected remote route"); },
    });
    const connection = fakeConnection();
    const promise = router.dispatch({
      method: "session.advancementConfirm",
      params: { conversationId: CONVERSATION_ID },
      connection,
    });
    await expect(promise).rejects.toMatchObject({
      message: "这项确认当前暂不可处理；当前对话已保留，完整能力恢复后可继续。",
    });
    await expect(promise).rejects.not.toThrow(/anchor|owner|epoch|intent|CAS|stream/iu);
  });

  it("本机 current-owner 确认只调用同一 canonical handler", async () => {
    const router = new LocalConversationRpcRouter({
      deviceId: DEVICE_ID,
      owner: ownerPort(),
      remoteFor: () => { throw new Error("unexpected remote route"); },
    });
    const dispatchCanonical = vi.fn(async () => ({
      items: [{ requestId: "confirm-local", conversationId: CONVERSATION_ID }],
    }));

    await expect(router.dispatch({
      method: "confirmation.list",
      params: { conversationId: CONVERSATION_ID },
      connection: fakeConnection(),
      dispatchCanonical,
    })).resolves.toMatchObject({
      handled: true,
      result: { items: [{ requestId: "confirm-local" }] },
    });
    expect(dispatchCanonical).toHaveBeenCalledTimes(1);
  });

  it("以同质目录条目合并本机与多个远端 owner 并按 authority 过滤", async () => {
    const owner = ownerPort();
    const remoteDeviceA = "device-remote-a";
    const remoteDeviceB = "device-remote-b";
    const remoteA = localConversationId(
      DEVICE_ID,
      "01ARZ3NDEKTSV4RRFFQ69G5FB0",
    );
    const remoteASecond = localConversationId(
      DEVICE_ID,
      "01ARZ3NDEKTSV4RRFFQ69G5FB1",
    );
    const remoteB = localConversationId(
      DEVICE_ID,
      "01ARZ3NDEKTSV4RRFFQ69G5FB2",
    );
    const notRouted = localConversationId(
      DEVICE_ID,
      "01ARZ3NDEKTSV4RRFFQ69G5FB3",
    );
    owner.listConversationAuthorities = vi.fn(async () => [
      fencedRoute(remoteA, remoteDeviceA, 2),
      fencedRoute(remoteASecond, remoteDeviceA, 2),
      fencedRoute(remoteB, remoteDeviceB, 3),
      {
        conversationId: notRouted,
        authority: {
          deviceId: "device-transitioning",
          ownerEpoch: 4,
          transferId: "xfer-transitioning",
          state: "importing" as const,
        },
      },
    ]);
    const dispatchA = vi.fn(async () => ({
      conversations: [
        wireEntry(remoteASecond, "2026-08-08T00:00:00.000Z"),
        wireEntry(notRouted, "2026-08-10T00:00:00.000Z"),
        wireEntry(remoteA, "2026-08-08T00:00:00.000Z"),
      ],
      availability: {
        capabilitySet: "complete",
        continuationConfirmation: "not-required",
      },
    }));
    const dispatchB = vi.fn(async () => ({
      conversations: [wireEntry(remoteB, "2026-08-09T00:00:00.000Z")],
    }));
    const remoteFor = vi.fn((deviceId: string) => ({
      dispatch: deviceId === remoteDeviceA ? dispatchA : dispatchB,
      close: vi.fn(),
    }) as never);
    const router = new LocalConversationRpcRouter({
      deviceId: DEVICE_ID,
      owner,
      remoteFor,
    });

    await expect(router.dispatch({
      method: "session.list",
      params: {},
      connection: fakeConnection(),
    })).resolves.toEqual({
      handled: true,
      result: {
        conversations: [
          expect.objectContaining({ conversationId: remoteB }),
          expect.objectContaining({ conversationId: remoteA }),
          expect.objectContaining({ conversationId: remoteASecond }),
          expect.objectContaining({ conversationId: CONVERSATION_ID }),
        ],
        availability: {
          capabilitySet: "limited",
          continuationConfirmation: "required",
          unavailableCapabilities: [
            "排程暂不可用",
            "当前列表中的部分既有对话暂不可修改",
            "任务推进确认暂不可处理",
          ],
        },
      },
    });
    expect(remoteFor).toHaveBeenCalledTimes(2);
    expect(remoteFor).toHaveBeenCalledWith(remoteDeviceA);
    expect(remoteFor).toHaveBeenCalledWith(remoteDeviceB);
    expect(dispatchA).toHaveBeenCalledOnce();
    expect(dispatchB).toHaveBeenCalledOnce();
    expect(dispatchA).toHaveBeenCalledWith("session.list", {}, expect.any(Object));
    expect(dispatchB).toHaveBeenCalledWith("session.list", {}, expect.any(Object));
  });

  it("按耐久 current owner 转发会话与会话绑定确认", async () => {
    const remoteDeviceId = "device-anchor";
    const owner = ownerPort();
    owner.listConversations = vi.fn(async () => []);
    owner.listConversationAuthorities = vi.fn(async () => [{
      conversationId: CONVERSATION_ID,
      authority: {
        deviceId: remoteDeviceId,
        ownerEpoch: 2,
        transferId: "xfer-01ARZ3NDEKTSV4RRFFQ69G5FAV",
        state: "fenced",
      },
    }]);
    owner.currentAuthority = vi.fn(async () => ({
      deviceId: remoteDeviceId,
      ownerEpoch: 2,
      transferId: "xfer-01ARZ3NDEKTSV4RRFFQ69G5FAV",
      state: "fenced",
    }));
    const dispatch = vi.fn(async (method: string) => {
      if (method === "session.list") {
        return {
          conversations: [{
            conversationId: CONVERSATION_ID,
            name: "已收编对话",
            createdAt: "2026-08-07T00:00:00.000Z",
            lastActiveAt: "2026-08-08T00:00:00.000Z",
            active: false,
            busy: false,
            observerCount: 0,
            pendingCount: 1,
          }],
        };
      }
      if (method === "confirmation.list") {
        return { items: [{ requestId: "confirm-1", conversationId: CONVERSATION_ID }] };
      }
      return { conversationId: CONVERSATION_ID };
    });
    const router = new LocalConversationRpcRouter({
      deviceId: DEVICE_ID,
      owner,
      remoteFor: () => ({ dispatch, close: vi.fn() }) as never,
    });
    const connection = fakeConnection();

    await expect(router.dispatch({
      method: "session.list",
      params: {},
      connection,
    })).resolves.toMatchObject({
      handled: true,
      result: { conversations: [{ conversationId: CONVERSATION_ID }] },
    });
    await router.dispatch({
      method: "session.resume",
      params: { conversationId: CONVERSATION_ID },
      connection,
    });
    const dispatchCanonical = vi.fn(async () => ({
      items: [{ requestId: "confirm-local", conversationId: "local-current" }],
    }));
    await expect(router.dispatch({
      method: "confirmation.list",
      params: {},
      connection,
      dispatchCanonical,
    })).resolves.toMatchObject({
      result: {
        items: expect.arrayContaining([
          { requestId: "confirm-local", conversationId: "local-current" },
          { requestId: "confirm-1", conversationId: CONVERSATION_ID },
        ]),
      },
    });
    await router.dispatch({
      method: "confirmation.resolve",
      params: {
        conversationId: CONVERSATION_ID,
        requestId: "confirm-1",
        decision: "allow",
      },
      connection,
    });

    expect(dispatch).toHaveBeenCalledWith(
      "confirmation.list",
      { conversationId: CONVERSATION_ID },
      connection,
    );
    expect(dispatchCanonical).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith(
      "confirmation.resolve",
      expect.objectContaining({ conversationId: CONVERSATION_ID }),
      connection,
    );
  });

  it("本机取消经同一领域应用提交且空 disposition 仍保持既有成功语义", async () => {
    const owner = ownerPort();
    owner.cancelConversationRuns = vi.fn(async () => ({
      matchedDurableRuns: 0,
      abortedInFlight: false,
      cancelledPending: 0,
    }));
    const router = new LocalConversationRpcRouter({
      deviceId: DEVICE_ID,
      owner,
      remoteFor: () => { throw new Error("unexpected remote route"); },
    });

    await expect(router.dispatch({
      method: "session.abort",
      params: {
        conversationId: CONVERSATION_ID,
        requestId: "cancel-request-1",
        acceptLimitedCapabilities: true,
      },
      connection: fakeConnection(),
    })).resolves.toEqual({ handled: true, result: undefined });
    expect(owner.cancelConversationRuns).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: CONVERSATION_ID,
        operationId: "cancel-request-1",
        caller: {
          kind: "surface",
          surfacePrincipal: "rpc:test",
          connectionId: "7",
        },
      }),
    );
  });

  it("在本机 owner 上以同一 surface identity 解析 durable uncertain run", async () => {
    const owner = ownerPort();
    const router = new LocalConversationRpcRouter({
      deviceId: DEVICE_ID,
      owner,
      remoteFor: () => { throw new Error("unexpected remote route"); },
    });
    const input = {
      requestId: "resolve-request-1",
      conversationId: CONVERSATION_ID,
      runId: "run-local-1",
      ownerEpoch: 1,
      openFactDigest: `sha256:${"a".repeat(64)}`,
      decision: "user-abandoned" as const,
    };

    await expect(router.dispatch({
      method: "session.resolve",
      params: input,
      connection: fakeConnection(),
    })).resolves.toMatchObject({
      handled: true,
      result: { state: "cancelled" },
    });
    expect(owner.resolveConversationUncertain).toHaveBeenCalledWith({
      conversationId: input.conversationId,
      runId: input.runId,
      operationId: input.requestId,
      resolutionFence: expect.any(String),
      openFactDigest: input.openFactDigest,
      decision: input.decision,
      caller: {
        kind: "surface",
        surfacePrincipal: "rpc:test",
        connectionId: "7",
      },
    });
    const resolvedInput = vi.mocked(owner.resolveConversationUncertain).mock.calls[0]?.[0];
    expect(parseConversationResolutionFence(resolvedInput!.resolutionFence)).toBe(
      input.ownerEpoch,
    );
    expect(resolvedInput).not.toHaveProperty("ownerEpoch");
  });

  it("executor-only 按 method ownership 二选一且 local false 不串到 current anchor", async () => {
    const local = { dispatch: vi.fn(async () => ({ handled: false as const })) };
    const currentAnchor = {
      dispatch: vi.fn(async () => ({ handled: true as const, result: "remote" })),
    };
    const router = new ExecutorFirstPartyRpcRouter({ local, currentAnchor });
    const connection = fakeConnection();

    await expect(router.dispatch({
      method: "session.new",
      params: {},
      connection,
    })).resolves.toEqual({ handled: false });
    expect(local.dispatch).toHaveBeenCalledTimes(1);
    expect(currentAnchor.dispatch).not.toHaveBeenCalled();

    await expect(router.dispatch({
      method: "schedule.list",
      params: {},
      connection,
    })).resolves.toEqual({ handled: true, result: "remote" });
    expect(currentAnchor.dispatch).toHaveBeenCalledTimes(1);

    await expect(router.dispatch({
      method: "health",
      params: {},
      connection,
    })).resolves.toEqual({ handled: false });
    await expect(router.dispatch({
      method: "unknown.method",
      params: {},
      connection,
    })).resolves.toEqual({ handled: false });
    expect(local.dispatch).toHaveBeenCalledTimes(1);
    expect(currentAnchor.dispatch).toHaveBeenCalledTimes(1);
  });
});

function fencedRoute(conversationId: string, deviceId: string, ownerEpoch: number) {
  return {
    conversationId,
    authority: {
      deviceId,
      ownerEpoch,
      transferId: `xfer-${conversationId}`,
      state: "fenced" as const,
    },
  };
}

function wireEntry(conversationId: string, lastActiveAt: string) {
  return {
    conversationId,
    name: conversationId,
    createdAt: lastActiveAt,
    lastActiveAt,
    active: false,
    busy: false,
    observerCount: 0,
    pendingCount: 0,
  };
}

function ownerPort(): LocalConversationOwnerPort {
  const factListeners = new Set<
    Parameters<LocalConversationOwnerPort["subscribeConversationFacts"]>[0]
  >();
  const projectedClearOperations = new Set<string>();
  const projectedDeleteOperations = new Set<string>();
  let taskList: TaskListState = { items: [] };
  return {
    createConversation: vi.fn(async () => CONVERSATION_ID),
    ensureSession: vi.fn(async () => {}),
    listConversations: vi.fn(async () => [CONVERSATION_ID]),
    runtimeState: vi.fn(() => ({ active: false, busy: false, pendingCount: 0 })),
    communicationMessages: { inspect: vi.fn(async () => undefined), inputsOutsideHistory: vi.fn(async () => ({ inputs: [], truncated: false })) },
    listConversationAuthorities: vi.fn(async () => [{
      conversationId: CONVERSATION_ID,
      authority: { deviceId: DEVICE_ID, ownerEpoch: 1, state: "current" },
    }]),
    currentAuthority: vi.fn(async () => ({
      deviceId: DEVICE_ID,
      ownerEpoch: 1,
      state: "current",
    })),
    commitConversationClear: vi.fn(async ({ conversationId, operationId }) => {
      const fact = {
        kind: "conversation-cleared" as const,
        conversationId,
        operationId,
      };
      if (!projectedClearOperations.has(operationId)) {
        projectedClearOperations.add(operationId);
        for (const listener of factListeners) listener(fact);
      }
      return { status: "cleared" };
    }),
    commitConversationDelete: vi.fn(async ({ conversationId, operationId }) => {
      const fact = {
        kind: "conversation-deleted" as const,
        conversationId,
        operationId,
      };
      if (!projectedDeleteOperations.has(operationId)) {
        projectedDeleteOperations.add(operationId);
        for (const listener of factListeners) listener(fact);
      }
      return { status: "deleted" };
    }),
    subscribeConversationFacts: vi.fn((listener) => {
      factListeners.add(listener);
      return () => factListeners.delete(listener);
    }),
    subscribeRunNotifications: vi.fn(() => () => {}),
    mutateSession: vi.fn(async () => ({ revision: 1 })),
    cancelConversationRuns: vi.fn(async () => ({
      matchedDurableRuns: 1,
      abortedInFlight: true,
      cancelledPending: 0,
    })),
    resolveConversationUncertain: vi.fn(async () => ({
      state: "cancelled",
      factDigest: `sha256:${"b".repeat(64)}`,
    })),
    agentTurnAdmission: {
      requiresStableTurnIdentity: true,
      createTurnIdentity: () => {
        throw new Error("stable turn identity required");
      },
      admit: vi.fn(async (input) => ({
        status: "immediate" as const,
        conversationId:
          input.identity.kind === "existing"
            ? input.identity.conversationId
            : await input.identity.create(),
        runId: "run-local-1",
        start: async () =>
          input.execution.execute({
            conversationId:
              input.identity.kind === "existing"
                ? input.identity.conversationId
                : "local-created",
            turnId: input.turnId,
          }),
      })),
    },
    taskLists: {
      requiresStableOperationIdentity: true,
      createOperationIdentity: () => {
        throw new Error("stable task-list operation identity required");
      },
      createTaskIdentity: ({ operationId }) => `${operationId}-task`,
      read: vi.fn(async () => taskList),
      maintain: vi.fn(async (input) => {
        const decision = input.decide(taskList);
        if ("next" in decision) taskList = decision.next;
        return { status: "done" as const, decision, taskList };
      }),
    },
    createAgentTurnExecution: vi.fn((input) => ({
      execution: {
        execute: async ({ conversationId, turnId }) => {
          input.notify("session.complete", {
            conversationId,
            sessionId: conversationId,
            turnId,
            result: {
              reason: "stop",
              usage: { inputTokens: 1, outputTokens: 1 },
            },
          });
        },
        cancelPending: () => {},
      },
      outcome: Promise.resolve({ kind: "aborted" as const }),
    })),
    answerInteractionWithTicket: vi.fn(async () => {}),
    resolveNoInteractiveSurface: vi.fn(async () => {}),
    deferSchedule: vi.fn(),
    listDeferredIntents: vi.fn(async () => []),
    discardDeferredIntent: vi.fn(async () => {}),
    sessionState: {
      readSessionMeta: vi.fn(async () => ({
        conversationId: CONVERSATION_ID,
        ownerEpoch: 1,
        baseRevision: 1,
        name: "本机对话",
        turnCount: 0,
        lastActiveAt: "2026-08-07T00:00:00.000Z",
      })),
      readTranscriptTail: vi.fn(async () => ({ records: [] })),
      readTaskList: vi.fn(async () => ({ items: [] })),
      readAdvancementState: vi.fn(async () => null),
    },
    readToolOutput: vi.fn(async () => {throw Error("no submitted output");}),
    statusHistory: vi.fn(async (after) => ({ notices: [], next: after })),
    finalHistory: vi.fn(async () => []),
    pendingInteractions: vi.fn(() => []),
    rubricCatalog: {
      listForMatching: vi.fn(async () => []),
      load: vi.fn(async () => undefined),
    },
  };
}

function fakeConnection() {
  return {
    id: 7,
    closed: false,
    authenticated: true,
    loopback: true,
    clientInfo: { id: "test", version: "1" },
    surfacePrincipal: "rpc:test",
    surfaceGeneration: 1,
    notify: vi.fn(),
    onClose: vi.fn(() => () => {}),
  };
}

function presentationConnection() {
  const notifications: Array<{ method: string; params: unknown }> = [];
  const socket = Object.assign(new EventEmitter(), { OPEN: 1, readyState: 1,
    send: (wire: string) => { notifications.push(JSON.parse(wire)); },
    close: () => { socket.readyState = 3; socket.emit('close'); },
  });
  const connection = createRpcConnection(socket as never, { loopback: true });
  connection.authenticated = true;
  connection.surfacePrincipal = 'rpc:test';
  connection.surfaceGeneration = 1;
  return { connection, notifications };
}
function presentationDiff() {
  return { kind: 'file-diff' as const, path: 'file.ts', operation: 'modified' as const,
    changeStats: { kind: 'exact' as const, addedLines: 1, removedLines: 0 },
    hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: [{ type: 'added' as const, newLineNumber: 1, content: 'new' }] }] };
}
