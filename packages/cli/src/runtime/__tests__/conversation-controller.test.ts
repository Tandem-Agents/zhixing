/**
 * ConversationController —— 当前对话指针 + turn 编排的行为锚。
 *
 * 锁住:
 *   - beginTurn/sendTurn:complete waiter 先于 send 挂上(loopback 下推送可先于
 *     request 响应到达);post-turn 控制意图暂存随 complete 带出;
 *     send 失败撤 waiter 不泄漏
 *   - 主通道按当前对话过滤喂 onYield(旁观其它对话的帧不进渲染)
 *   - 场景进出 / resume / new 的指针变化与模式派生
 */

import { describe, expect, it, vi } from "vitest";
import type { AgentYield } from "@zhixing-ai/core/types";
import type { ConversationControlCursor, ConversationControlPage, ConversationInputCursor, ConversationInputPage } from '@zhixing-ai/core/contracts';
import { RPC_ERROR_CODES, RpcClientError, RpcClientClosedError } from "@zhixing-ai/server";
import {
  ConversationController,
  AcceptedTurnOutcomeUnknownError,
  selectInitialConversation,
  type ActiveConversation,
} from "../conversation-controller.js";
import { RpcConversationFacade, PendingInputReceiptError } from "../rpc-conversation-facade.js";
import type { RpcWorksceneFacade } from "../rpc-workscene-facade.js";
import { createObservedTurnPresenter } from "../observed-turn-presenter.js";
import { TerminalOutputProjection } from '../../terminal/output.js';
import { presentRunActivity } from '../../terminal/run-activity.js';
import { createUserSubmission } from "../user-submission.js";
import { projectProcessYield } from '@zhixing-ai/rpc/session-wire';
import { advancementExecutionTurnId } from "@zhixing-ai/core/advancement/proposal-identity";

import { makeFakeHostLink } from "./fake-host-link.js";

type Handler<T> = (p: T) => void;

function makeFakes() {
  const handlers = {
    delta: [] as Handler<never>[],
    complete: [] as Handler<never>[],
    final: [] as Handler<never>[],
    status: [] as Handler<never>[],
    activity: [] as Handler<never>[],
    intent: [] as Handler<never>[],
    assignment: [] as Handler<never>[],
    process: [] as Handler<never>[],
  };
  const conversation = {
    send: vi.fn(async (_text: string, _id: string, turnId: string) => ({
      conversationId: "conv-1",
      sessionId: "conv-1",
      turnId,
      runId: `run:${turnId}`,
    })),
    confirmAdvancement: vi.fn(async (_id: string, _advancementSessionId: string) => ({
      conversationId: "conv-1",
      sessionId: "conv-1",
      turnId: "turn-confirmed",
      status: "confirmed",
      advancementSessionId: "adv-1",
      runStatus: "immediate",
    })),
    cancelAdvancement: vi.fn(
      async (
        _id: string,
        _advancementSessionId: string,
        opts: { executeOriginal?: boolean } = {},
      ) =>
        opts.executeOriginal
          ? {
              conversationId: "conv-1",
              sessionId: "conv-1",
              turnId: "turn-direct",
              status: "direct-execution",
              advancementSessionId: "adv-1",
              runStatus: "immediate",
            }
          : {
              conversationId: "conv-1",
              sessionId: "conv-1",
              status: "cancelled",
              advancementSessionId: "adv-1",
            },
    ),
    reviseAdvancement: vi.fn(
      async (_id: string, _advancementSessionId: string, _feedback: string) => ({
        conversationId: "conv-1",
        sessionId: "conv-1",
        status: "revised",
        advancementSessionId: "adv-1",
        rubricDraftId: "draft-revised",
        rubricDraft: {
          ...rubricDraft("turn-rubric"),
          draftId: "draft-revised",
          title: "修订后的推进准则",
        },
      }),
    ),
    onDelta: (h: Handler<never>) => {
      handlers.delta.push(h);
      return () => {};
    },
    onComplete: (h: Handler<never>) => {
      handlers.complete.push(h);
      return () => {};
    },
    onFinal: (h: Handler<never>) => {
      handlers.final.push(h);
      return () => {};
    },
    onAssignmentStream: (h: Handler<never>) => {
      handlers.assignment.push(h);
      return () => {};
    },
    onProcess: (h: Handler<never>) => {
      handlers.process.push(h);
      return () => {};
    },
    onStatus: (h: Handler<never>) => {
      handlers.status.push(h);
      return () => {};
    },
    onActivity: (h: Handler<never>) => {
      handlers.activity.push(h);
      return () => {};
    },
    onPostTurnControlIntent: (h: Handler<never>) => {
      handlers.intent.push(h);
      return () => {};
    },
    resume: vi.fn(async (id: string) => ({
      conversationId: id,
      name: id === "conv-1" ? "主对话" : `名-${id}`,
      active: false,
      busy: false,
    })),
    resumeIfExists: vi.fn(async (id: string) => conversation.resume(id)),
    list: vi.fn(async () => []),
    newConversation: vi.fn(async () => ({
      conversationId: "conv-new",
      name: "conv-new",
    })),
    subscribe: vi.fn(async () => true),
    unsubscribe: vi.fn(async () => {}),
    abort: vi.fn(async () => {}),
    history: vi.fn(async () => ({ runs: [], hasMore: false })),
    controlTargets: vi.fn(async () => ({ targets: [] } as import("@zhixing-ai/core/contracts").ConversationControlTargets)),
    statusHistory: vi.fn(async () => ({ notices: [], next: [] })),
    resolveUncertain: vi.fn(async () => ({ state: "cancelled" })),
  };
  const workscene = {
    tasks: vi.fn(async (_conversationId: string) => [] as Array<{ conversationId: string; runId: string; goal: string }>),
    stopTask: vi.fn(async (_conversationId: string, _target: { conversationId: string; runId: string }, _requestId: string) => {}),
    enter: vi.fn(async (sceneId: string) => ({
      conversationId: `ws:${sceneId}:conv-9`,
      scene: { sceneId, name: "写作场景" },
    })),
    setWorkdir: vi.fn(async (
      sceneId: string,
      workspace: { deviceId: string; bindingRef: string } | null,
    ) => ({
      sceneId,
      revision: 2,
      name: "写作场景",
      ...(workspace ? { workspace } : {}),
    })),
    exit: vi.fn(async () => {}),
  };
  const emit = {
    delta: (p: unknown) => handlers.delta.forEach((h) => h(p as never)),
    complete: (p: unknown) => handlers.complete.forEach((h) => h(p as never)),
    final: (p: unknown) => handlers.final.forEach((h) => h(p as never)),
    status: (p: unknown) => handlers.status.forEach((h) => h(p as never)),
    activity: (p: unknown) => handlers.activity.forEach((h) => h(p as never)),
    intent: (p: unknown) => handlers.intent.forEach((h) => h(p as never)),
    assignment: (p: unknown) => handlers.assignment.forEach((h) => h(p as never)),
    process: (p: unknown) => handlers.process.forEach((h) => h(p as never)),
  };
  return { conversation, workscene, emit };
}

describe('bounded authoritative recovery consumer', () => {
  const checkpoint = (lsn: number) => ({ logId: 'authority-test', lsn, frameEndOffset: lsn, prefixDigest: 'synthetic' });

  it.each(["before", "prefix", "full", "late"] as const)("recovers a paged reply by its assistant position (%s)", async cut => {
    const f = makeFakes(), conversationId = 'conv-1', text: string[] = [];
    const final = { v: 1 as const, conversationId, runId: 'reply-run', commitRevision: 1, digest: `sha256:${'a'.repeat(64)}` };
    let ready = false, release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const drained = vi.fn(async () => {});
    const controlPage = vi.fn(async (_: string, after?: ConversationControlCursor) => ({
      facts: ready && (after?.after.lsn ?? 0) < 2 ? [{ kind: 'final', frame: final }] : [],
      cursor: cursor(ready ? 2 : 1), hasMore: false, reset: false,
    }));
    const position = { conversationId, ownerEpoch: 1, revision: 1, message: 4, block: 0, offset: 0 };
    const bodyPage = vi.fn(async (_: string, at: typeof position | undefined, options: { finalReply?: true }) => {
      if (options.finalReply) {
        if (cut === "late") await held;
        return { fragments: [], cursor: position, reply: 1, hasMore: false, reset: false };
      }
      if (!at || at.message !== 4) throw Error("bad cursor");
      return { fragments: [{ role: "assistant", type: "text", text: at.block ? "乙" : "甲", block: at.block, cursor: at }],
        hasMore: !at.block, reset: false, cursor: { ...at, block: at.block + 1 } };
    });
    const completion = async () => ({ ...final, summary: { runIndex: 1, handedOff: false, conflict: false } });
    const controller = new ConversationController({ conversation: { ...f.conversation, controlPage, completion, bodyPage } as unknown as RpcConversationFacade,
      workscene: f.workscene as unknown as RpcWorksceneFacade, pagedRecovery: true, projectCommittedOutcome: x => x,
      onRecoveryDrain: drained, onYield: event => { if (event.type === "text_delta") text.push(event.text); } }, initial);
    let seq = 0;
    const send = (event: AgentYield) => f.emit.process(projectProcessYield({ conversationId, runId: final.runId, assignmentId: 'a', streamEpoch: 1, sourceSeq: ++seq }, event));
    const delta = (reply: number, offset: number, value: string) => send({ type: "text_delta", text: value, reply, offset });
    try {
      await controller.start();
      delta(0, 0, "甲");
      send({ type: "assistant_message", reply: 0, message: { role: "assistant", content: [{ type: "text", text: "甲" }] } });
      if (cut !== "before") delta(1, 0, "甲");
      if (cut === "full") delta(1, 1, "乙");
      ready = true; f.emit.final(final);
      if (cut === "late") {
        await vi.waitFor(() => expect(bodyPage).toHaveBeenCalled());
        delta(1, 1, "乙"); release();
      }
      await vi.waitFor(() => expect(drained).toHaveBeenCalledOnce());
      expect(text.join("")).toBe("甲甲乙");
      expect(bodyPage).toHaveBeenCalledWith(conversationId, undefined, { runId: final.runId, finalReply: true });
    } finally { release(); controller.dispose(); }
  });
  const cursor = (lsn: number): ConversationControlCursor => ({ conversationId: 'conv-1', ownerEpoch: 1, clearedThroughLsn: 0, baseItem: 0, upper: checkpoint(100), after: checkpoint(lsn), item: 0 });
  const inputCursor = (offset = 0): ConversationInputCursor => ({ conversationId: 'conv-1', runId: 'old-failed', ownerEpoch: 1, clearedThroughLsn: 0, upper: checkpoint(11), position: 1, part: 0, offset, contentOffset: offset });
  const notice = (revision: number) => ({ v: 1 as const, ref: { execution: 'conversation' as const, conversationId: 'conv-1', ownerEpoch: 1, runId: `run-${revision}` }, state: 'cancelled' as const, statusRevision: revision, actions: [] as [], at: '2026-10-05T00:00:00.000Z' });

  it.each(['interactive', 'communication', 'continuation', 'covered', 'history-input'] as const)('cold recovery classifies %s terminal facts by run identity and never repeats them', async origin => {
    for (let entry = 0; entry < 2; entry++) {
      const f = makeFakes(), rendered = vi.fn(), state = vi.fn();
      const facts = [1, 2].map(revision => ({ kind: 'status' as const, notice: notice(revision),
        communication: origin === 'communication' || origin === 'history-input', continuation: origin === 'continuation',
        ...(origin === 'history-input' ? { historyCovered: true } : {}),
        ...(origin === 'covered' ? { commitRevision: revision } : {}) }));
      const pages = vi.fn(async (): Promise<ConversationControlPage> => ({ facts,
        cursor: { ...cursor(100), historyThroughCommitRevision: 2 }, hasMore: false, reset: false }));
      const controller = new ConversationController({ conversation: { ...f.conversation, controlPage: pages } as unknown as RpcConversationFacade,
        workscene: f.workscene as unknown as RpcWorksceneFacade, pagedRecovery: true,
        onYield: () => {}, onRecoveryYield: rendered, onRecoveryState: state,
      }, { conversationId: 'conv-1', name: 'test', mode: { kind: 'main' } });
      try {
        await controller.start();
        await vi.waitFor(() => { expect(pages).toHaveBeenCalled(); expect(state).toHaveBeenLastCalledWith('idle'); });
        const expected = origin === 'communication' || origin === 'continuation' ? 2 : 0;
        expect(rendered).toHaveBeenCalledTimes(expected);
        if (expected) expect(rendered.mock.calls.map(call => call[1].runId)).toEqual(['run-1', 'run-2']);
        if (origin === 'continuation') expect(rendered.mock.calls[0]![0].text).toContain('任务续接已停止');
        if (origin === 'communication') expect(rendered.mock.calls[0]![0].text).toContain('来信处理已停止');
        const calls = pages.mock.calls.length; state.mockClear(); controller.retryRecovery();
        await vi.waitFor(() => { expect(pages.mock.calls.length).toBeGreaterThan(calls); expect(state).toHaveBeenLastCalledWith('idle'); });
        expect(rendered).toHaveBeenCalledTimes(expected);
      } finally { controller.dispose(); }
    }
  });

  it('settles an observed cancelled run through control metadata while body recovery is blocked', async () => {
    const f = makeFakes(), onRunTerminal = vi.fn(); let release!: () => void, terminal = false;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const pages = vi.fn(async (): Promise<ConversationControlPage> => ({
      facts: [{ kind: 'input', cursor: inputCursor() }, ...(terminal ? [{ kind: 'status' as const, notice: notice(12), communication: false }] : [])],
      cursor: cursor(terminal ? 12 : 11), hasMore: false, reset: false,
    }));
    const inputs = vi.fn(async () => { await blocked; throw Error('body unavailable'); });
    const controller = new ConversationController({ conversation: { ...f.conversation, controlPage: pages, consumeInputPage: inputs } as unknown as RpcConversationFacade,
      workscene: f.workscene as unknown as RpcWorksceneFacade, pagedRecovery: true, onYield: () => {}, onRunTerminal, projectCommittedOutcome: value => value,
    }, { conversationId: 'conv-1', name: 'test', mode: { kind: 'main' } });
    try {
      await controller.start(); await vi.waitFor(() => expect(inputs).toHaveBeenCalled());
      terminal = true; f.emit.status(notice(12));
      await vi.waitFor(() => expect(onRunTerminal).toHaveBeenCalledWith(expect.objectContaining({ runId: 'run-12' })));
    } finally { controller.dispose(); release(); }
  });

  it.each([false, true])('settles a committed run independently of blocked body reads (transient query failure: %s)', async transient => {
    const f = makeFakes(); let committed = false, failed = false, release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const final = { v: 1 as const, conversationId: 'conv-1', runId: 'latest', commitRevision: 2, digest: `sha256:${'a'.repeat(64)}` };
    const summary = { runIndex: 2, handedOff: false, conflict: false };
    const pages = vi.fn(async (_id: string, after?: ConversationControlCursor): Promise<ConversationControlPage> => {
      if (committed && transient && !failed) { failed = true; throw Error('temporary metadata read failure'); }
      return {
      facts: [...(!after ? [{ kind: 'input' as const, cursor: inputCursor() }] : []), ...(committed && (after?.after.lsn ?? 0) < 20 ? [{ kind: 'final' as const, frame: final }] : [])],
      cursor: cursor(committed ? 20 : 11), hasMore: false, reset: false,
    }; });
    const inputs = vi.fn(async () => { await blocked; throw Error('body storage unavailable'); });
    const completion = vi.fn(async () => ({ conversationId: 'conv-1', runId: 'latest', commitRevision: 2, ...(committed ? { summary } : {}) }));
    f.conversation.send.mockImplementation(async (_text, _id, turnId) => ({ conversationId: 'conv-1', sessionId: 'conv-1', turnId, runId: 'latest' }));
    const onRunTerminal = vi.fn(), project = vi.fn((value: unknown) => value);
    const controller = new ConversationController({ conversation: { ...f.conversation, controlPage: pages, consumeInputPage: inputs, completion } as unknown as RpcConversationFacade,
      workscene: f.workscene as unknown as RpcWorksceneFacade, pagedRecovery: true, onYield: () => {}, projectCommittedOutcome: project, onRunTerminal,
    }, { conversationId: 'conv-1', name: 'test', mode: { kind: 'main' } });
    try {
      await controller.start(); await vi.waitFor(() => expect(inputs).toHaveBeenCalledOnce());
      const turn = await controller.beginTurn('new request');
      const retained = (controller as unknown as { turnOutcomes: Map<string, unknown> }).turnOutcomes;
      expect(retained.size).toBe(1);
      committed = true;
      // No live Final: any fact notification must wake metadata reconciliation.
      f.emit.status({ ...notice(20), ref: { ...notice(20).ref, runId: 'latest' }, state: 'committed' });
      await expect(turn.outcome).resolves.toEqual(summary);
      expect(retained.size).toBe(0);
      expect(project).toHaveBeenCalledOnce(); expect(onRunTerminal).toHaveBeenCalledOnce();
      expect(inputs).toHaveBeenCalledOnce(); // The ordered body consumer is still waiting.
    } finally { controller.dispose(); release(); }
  });

  it('backs off unavailable recovery, wakes on a new fact, and stops retries after disposal', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const f = makeFakes(), pages = vi.fn().mockRejectedValue(Error('Owner is not durable yet'));
    const controller = new ConversationController({ conversation: { ...f.conversation, controlPage: pages } as unknown as RpcConversationFacade,
      workscene: f.workscene as unknown as RpcWorksceneFacade, pagedRecovery: true, onYield: () => {},
    }, { conversationId: 'conv-1', name: 'new', mode: { kind: 'main' } });
    const settle = () => new Promise<void>(resolve => setImmediate(resolve));
    try {
      f.emit.status(notice(1)); await settle(); expect(pages).toHaveBeenCalledTimes(1);
      for (const [index, delay] of [500, 1000].entries()) {
        await vi.advanceTimersByTimeAsync(delay - 1); expect(pages).toHaveBeenCalledTimes(index + 1);
        await vi.advanceTimersByTimeAsync(1); await settle(); expect(pages).toHaveBeenCalledTimes(index + 2);
      }
      await vi.advanceTimersByTimeAsync(20_000); expect(pages).toHaveBeenCalledTimes(3);
      pages.mockResolvedValue({ facts: [], cursor: cursor(0), hasMore: false, reset: false });
      controller.retryRecovery(); await settle(); expect(pages).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(20_000); expect(pages).toHaveBeenCalledTimes(4);
      pages.mockRejectedValue(Error('Temporary read failure'));
      f.emit.status(notice(3)); await settle();
      await vi.advanceTimersByTimeAsync(500); await settle(); expect(pages).toHaveBeenCalledTimes(6);
      controller.dispose(); await vi.advanceTimersByTimeAsync(20_000); expect(pages).toHaveBeenCalledTimes(6);
    } finally { controller.dispose(); vi.useRealTimers(); }
  });

  it('does not transfer an old conversation read failure into the next conversation retry delay', async () => {
    const f = makeFakes(); let failOld!: (error: Error) => void;
    const pages = vi.fn().mockImplementationOnce(() => new Promise((_, reject) => { failOld = reject; }))
      .mockResolvedValue({ facts: [], cursor: { ...cursor(0), conversationId: 'conv-2' }, hasMore: false, reset: false });
    const controller = new ConversationController({ conversation: { ...f.conversation, controlPage: pages } as unknown as RpcConversationFacade,
      workscene: f.workscene as unknown as RpcWorksceneFacade, pagedRecovery: true, onYield: () => {},
    }, { conversationId: 'conv-1', name: 'old', mode: { kind: 'main' } });
    try {
      // 控制页在本次唤醒的同步调用栈结束、合批封闭后才发出
      f.emit.status(notice(1)); await Promise.resolve(); expect(pages).toHaveBeenCalledOnce();
      controller.setActive({ conversationId: 'conv-2', name: 'new', mode: { kind: 'main' } });
      f.emit.status({ ...notice(2), ref: { ...notice(2).ref, conversationId: 'conv-2' } });
      failOld(Error('Old read failed'));
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(pages).toHaveBeenCalledTimes(2); expect(pages.mock.calls[1]?.[0]).toBe('conv-2');
    } finally { controller.dispose(); }
  });

  it('waits for the actual queued live prefix even when Final contains no missing tail', async () => {
    const f = makeFakes(), shown: string[] = [];
    const projection = new TerminalOutputProjection(async part => { shown.push(part.text); }, async () => {}, async () => {},
      { last: 0, work: action => action(), amend: async () => {}, seal: async () => {} });
    const release = projection.hold(); let ready = false, delivered = false, settled = false;
    f.conversation.send.mockImplementation(async (_text, _id, turnId) => ({ conversationId: 'conv-1', sessionId: 'conv-1', turnId, runId: 'full-live' }));
    const message = { role: 'assistant', content: [{ type: 'text', text: 'whole-answer' }] };
    f.conversation.history.mockResolvedValue({ runs: [{ shardId: 's', record: { type: 'run', runId: 'full-live', runIndex: 1, timestamp: '2026-10-05T00:00:00.000Z', messages: [message] } }], hasMore: false } as never);
    const final = { v: 1 as const, conversationId: 'conv-1', runId: 'full-live', commitRevision: 1, digest: `sha256:${'b'.repeat(64)}` };
    const pages = vi.fn(async (): Promise<ConversationControlPage> => {
      const facts = ready && !delivered ? [{ kind: 'final' as const, frame: final }] : [];
      if (facts.length) delivered = true;
      return { facts, cursor: cursor(delivered ? 100 : 0), hasMore: false, reset: false };
    });
    const drain = vi.fn(() => projection.drain()), recovery = vi.fn(async (event, source) => { projection.accept(event, source); await projection.drain(); });
    const controller = new ConversationController({ conversation: { ...f.conversation, controlPage: pages } as unknown as RpcConversationFacade,
      workscene: f.workscene as unknown as RpcWorksceneFacade, pagedRecovery: true,
      onYield: (event, source) => projection.accept(event, source!), onRecoveryYield: recovery, onRecoveryDrain: drain,
    }, { conversationId: 'conv-1', name: 'test', mode: { kind: 'main' } });
    try {
      const turn = await controller.beginTurn('original input'); void turn.outcome.then(() => { settled = true; });
      f.emit.delta({ conversationId: 'conv-1', turnId: turn.turnId, delta: { type: 'text_delta', text: 'whole-answer' } });
      ready = true; f.emit.complete({ conversationId: 'conv-1', turnId: turn.turnId, result: { reason: 'completed', message, usage: { inputTokens: 0, outputTokens: 0 } } });
      await vi.waitFor(() => expect(drain).toHaveBeenCalledOnce());
      expect(settled).toBe(false); expect(shown).toEqual([]); expect(recovery).not.toHaveBeenCalled();
      release(); await expect(turn.outcome).resolves.toMatchObject({ result: { reason: 'completed' } });
      expect(shown).toEqual(['whole-answer']);
    } finally { release(); controller.dispose(); await projection.close(); }
  });

  it.each([false, true])('binds an early completion to its receipt and settles after the actual Final consumer (already in history: %s)', async historyCovered => {
    const f = makeFakes(); let turnId = '', accept!: () => void, bodyDone!: () => void;
    f.conversation.send.mockImplementation((_text, _id, id) => {
      turnId = id;
      return new Promise(resolve => { accept = () => resolve({ conversationId: 'conv-1', sessionId: 'conv-1', turnId: id, runId: 'local-final' }); });
    });
    const final = { v: 1 as const, conversationId: 'conv-1', runId: 'local-final', commitRevision: 1, digest: `sha256:${'a'.repeat(64)}` };
    const pages = vi.fn(async (_id: string, after?: ConversationControlCursor): Promise<ConversationControlPage> => ({ facts: after ? [] : [{ kind: 'final', frame: final }], cursor: { ...cursor(100), historyThroughCommitRevision: historyCovered ? 1 : 0 }, hasMore: false, reset: false }));
    const message = { role: 'assistant', content: [{ type: 'text', text: 'shown prefix, recovered tail' }] };
    f.conversation.history.mockResolvedValue({ runs: [{ shardId: 's', record: { type: 'run', runId: 'local-final', runIndex: 1, timestamp: '2026-10-05T00:00:00.000Z', messages: [message] } }], hasMore: false } as never);
    const consume = vi.fn(async () => new Promise<void>(resolve => { bodyDone = resolve; }));
    const onYield = vi.fn(), onProcess = vi.fn();
    const controller = new ConversationController({ conversation: { ...f.conversation, controlPage: pages } as unknown as RpcConversationFacade,
      workscene: f.workscene as unknown as RpcWorksceneFacade, pagedRecovery: true, onYield, onProcess, onRecoveryYield: consume,
    }, { conversationId: 'conv-1', name: 'test', mode: { kind: 'main' } });
    try {
      const pending = controller.beginTurn('original input');
      await vi.waitFor(() => expect(turnId).not.toBe(''));
      f.emit.delta({ conversationId: 'conv-1', turnId, delta: { type: 'text_delta', text: 'shown prefix, ' } });
      f.emit.complete({ conversationId: 'conv-1', turnId, result: { reason: 'completed', message, usage: { inputTokens: 0, outputTokens: 0 } } });
      await vi.waitFor(() => expect(pages).toHaveBeenCalledOnce());
      expect(f.conversation.history).not.toHaveBeenCalled(); expect(consume).not.toHaveBeenCalled();
      accept(); const accepted = await pending;
      let settled = false; void accepted.outcome.then(() => { settled = true; });
      if (!historyCovered) {
        await vi.waitFor(() => expect(consume).toHaveBeenCalledOnce());
        expect(consume).toHaveBeenCalledWith({ type: 'text_delta', text: 'recovered tail' }, expect.objectContaining({ turnId, runId: 'local-final', kind: 'history' }));
        expect(settled).toBe(false); bodyDone();
      }
      await expect(accepted.outcome).resolves.toMatchObject({ result: { reason: 'completed' } });
      if (historyCovered) expect(consume).not.toHaveBeenCalled();
      onYield.mockClear();
      const source = { conversationId: 'conv-1', runId: 'local-final', assignmentId: 'late-assignment', streamEpoch: 1, sourceSeq: 1, observedAt: performance.now() };
      f.emit.process(projectProcessYield(source, { type: 'text_delta', text: 'shown prefix, recovered tail' }));
      const artifact = projectProcessYield({ ...source, sourceSeq: 2 }, { type: 'tool_end', id: 'edit', name: 'edit', duration: 0,
        result: { content: 'saved', presentation: { kind: 'file-diff', path: 'file.ts', operation: 'modified',
          changeStats: { kind: 'exact', addedLines: 1, removedLines: 0 },
          hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: [{ type: 'added', newLineNumber: 1, content: 'new' }] }] } } });
      f.emit.process(artifact);
      f.emit.process({ version: 1, source: { ...source, sourceSeq: 2 }, payload: { kind: 'closed' } });
      f.emit.process(artifact);
      expect(onYield).not.toHaveBeenCalled();
      expect(onProcess).toHaveBeenCalledTimes(3);
      expect(onProcess).toHaveBeenNthCalledWith(2, artifact);
      expect(onProcess).toHaveBeenLastCalledWith(expect.objectContaining({ payload: { kind: 'closed' } }));
    } finally { controller.dispose(); }
  });

  it.each(['thinking-cancel', 'text-cancel'] as const)('recovers a cold %s original once by identity without a fresh stop notice', async runId => {
    const f = makeFakes(), fragment = vi.fn(async () => {}), rendered = vi.fn(), state = vi.fn();
    const pages = vi.fn(async (_id: string, after?: ConversationControlCursor): Promise<ConversationControlPage> => ({
      facts: after ? [] : [{ kind: 'input', cursor: { ...inputCursor(), runId } },
        { kind: 'status', notice: { ...notice(12), ref: { ...notice(12).ref, runId } }, communication: false }],
      cursor: cursor(100), hasMore: false, reset: false,
    }));
    const consumeInputPage = vi.fn(async (_id: string, _run: string, _cursor: unknown, consume: (page: ConversationInputPage) => Promise<unknown>) => consume({
      input: { identity: { id: runId + '-input', source: { kind: 'user' } }, text: 'same original text', contentOffset: 0, final: true },
      cursor: { ...inputCursor(), runId }, hasMore: false, reset: false,
    }));
    const controller = new ConversationController({ conversation: { ...f.conversation, controlPage: pages, consumeInputPage } as unknown as RpcConversationFacade,
      workscene: f.workscene as unknown as RpcWorksceneFacade, pagedRecovery: true, onYield: () => {},
      onObservedInputFragment: fragment, onRecoveryYield: rendered, onRecoveryState: state }, initial);
    try {
      await controller.start(); await vi.waitFor(() => expect(fragment).toHaveBeenCalledOnce());
      await controller.reattachActiveObserver(); await vi.waitFor(() => expect(pages.mock.calls.length).toBeGreaterThan(1));
      expect(fragment).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ runId, text: 'same original text', identity: { id: runId + '-input', source: { kind: 'user' } } }));
      expect(rendered).not.toHaveBeenCalled();
    } finally { controller.dispose(); }
  });

  it('does not repeat an already displayed local original after its cancellation settles the waiter', async () => {
    const f = makeFakes(), fragment = vi.fn(async () => {}), state = vi.fn();
    let accepted: { runId?: string; turnId: string } | undefined;
    const pages = vi.fn(async (_id: string, after?: ConversationControlCursor): Promise<ConversationControlPage> => ({
      facts: accepted && after?.after.lsn !== 200 ? [{ kind: 'input', cursor: { ...inputCursor(), runId: accepted.runId! } }] : [],
      cursor: cursor(accepted ? 200 : 100), hasMore: false, reset: false,
    }));
    const consumeInputPage = vi.fn(async (_id: string, _run: string, _cursor: unknown, consume: (page: ConversationInputPage) => Promise<unknown>) => consume({
      input: { identity: { id: accepted!.turnId, source: { kind: 'user' } }, text: 'original', contentOffset: 0, final: true },
      cursor: inputCursor(), hasMore: false, reset: false,
    }));
    const controller = new ConversationController({ conversation: { ...f.conversation, controlPage: pages, consumeInputPage } as unknown as RpcConversationFacade,
      workscene: f.workscene as unknown as RpcWorksceneFacade, pagedRecovery: true, onYield: () => {}, onObservedInputFragment: fragment, onRecoveryState: state }, initial);
    try {
      const turn = await controller.beginTurn('original'); accepted = turn;
      f.emit.status({ ...notice(12), ref: { ...notice(12).ref, runId: turn.runId! } });
      await turn.outcome; await controller.reattachActiveObserver();
      await vi.waitFor(() => expect(consumeInputPage).toHaveBeenCalledOnce());
      expect(fragment).not.toHaveBeenCalled();
    } finally { controller.dispose(); }
  });

  it('keeps a committed local run with its turn when a late recovery reaches it after many other runs', async () => {
    // 慢宿主下恢复扫描滞后：本地回合已显示并结束的运行，在扫描为大量其他运行写过旁观记录之后才被扫到，
    // 仍只能归它自己的回合——不再作为来信重新显示它的输入，也不再另起一块重复它的正文。
    const f = makeFakes(), fragment = vi.fn(async () => {}), recovered = vi.fn(), state = vi.fn();
    let runId = '', turnId = '', committed = false, late = false;
    const text = '本地回合已经完整显示的正文';
    const message = { role: 'assistant' as const, content: [{ type: 'text' as const, text }] };
    const summary = { runIndex: 9, handedOff: false, conflict: false };
    const others = Array.from({ length: 70 }, (_, n) => ({ kind: 'status' as const, notice: notice(100 + n), communication: false }));
    const final = () => ({ kind: 'final' as const, frame: { v: 1 as const, conversationId: 'conv-1', runId, commitRevision: 9, digest: `sha256:${'b'.repeat(64)}` } });
    const pages = vi.fn(async (_id: string, after?: ConversationControlCursor): Promise<ConversationControlPage> => {
      const at = after?.after.lsn ?? 0, page = (lsn: number, facts: ConversationControlPage['facts']) =>
        ({ facts, cursor: { ...cursor(lsn), historyThroughCommitRevision: 0 }, hasMore: false, reset: false });
      if (late && at < 300) return page(300, [...others, { kind: 'input' as const, cursor: { ...inputCursor(), runId } }, final()]);
      if (committed && at < 200) return page(200, [final()]);
      return page(Math.max(at, 100), []);
    });
    const consumeInputPage = vi.fn(async (_id: string, _run: string, _cursor: unknown, consume: (page: ConversationInputPage) => Promise<unknown>) => consume({
      input: { identity: { id: turnId, source: { kind: 'user' } }, text: 'request', contentOffset: 0, final: true },
      cursor: { ...inputCursor(), runId }, hasMore: false, reset: false,
    }));
    const completion = vi.fn(async () => ({ conversationId: 'conv-1', runId, commitRevision: 9, ...(committed ? { summary } : {}) }));
    const fragmentCursor = { conversationId: 'conv-1', ownerEpoch: 1, revision: 9, message: 0, block: 0, offset: 0 };
    const bodyPage = vi.fn(async () => ({ reply: 0, cursor: fragmentCursor, fragments: [{ type: 'text', role: 'assistant', text, block: 0, message: 0, length: text.length, cursor: fragmentCursor }],
      hasMore: false, reset: false }));
    const controller = new ConversationController({ conversation: { ...f.conversation, controlPage: pages, consumeInputPage, completion, bodyPage } as unknown as RpcConversationFacade,
      workscene: f.workscene as unknown as RpcWorksceneFacade, pagedRecovery: true, onYield: () => {}, onObservedInputFragment: fragment,
      onRecoveryYield: recovered, onRecoveryState: state, projectCommittedOutcome: value => value }, initial);
    try {
      await controller.start();
      const turn = await controller.beginTurn('request'); runId = turn.runId!; turnId = turn.turnId;
      const source = { conversationId: 'conv-1', runId, assignmentId: 'a', streamEpoch: 1, sourceSeq: 0 };
      f.emit.process(projectProcessYield({ ...source, sourceSeq: ++source.sourceSeq }, { type: 'text_delta', text }));
      f.emit.process(projectProcessYield({ ...source, sourceSeq: ++source.sourceSeq }, { type: 'assistant_message', message }));
      committed = true;
      f.emit.status({ ...notice(20), ref: { ...notice(20).ref, runId }, state: 'committed' });
      await expect(turn.outcome).resolves.toEqual(summary);
      late = true; state.mockClear();
      await controller.reattachActiveObserver();
      await vi.waitFor(() => { expect(consumeInputPage).toHaveBeenCalled(); expect(state).toHaveBeenLastCalledWith('idle'); });
      expect(fragment).not.toHaveBeenCalled();
      expect(recovered.mock.calls.filter(([event, from]) => from.runId === runId && event.type === 'text_delta')).toEqual([]);
    } finally { controller.dispose(); }
  });

  it('does not advance past an unconsumed fragment or trust a later live revision during overflow and reconnect', async () => {
    const f = makeFakes();
    const pages = vi.fn(async (_id: string, after?: ConversationControlCursor): Promise<ConversationControlPage> => {
      if (!after) return { facts: [{ kind: 'input', cursor: inputCursor() }], cursor: cursor(11), hasMore: true, reset: false };
      if (after.after.lsn === 11) return { facts: [{ kind: 'status', notice: notice(12), communication: true }, { kind: 'status', notice: notice(100), communication: true }], cursor: cursor(100), hasMore: false, reset: false };
      return { facts: [], cursor: after, hasMore: false, reset: false };
    });
    let failSecond = true;
    const inputs = vi.fn(async (_id: string, _run: string, after: ConversationInputCursor | undefined, consume: (page: ConversationInputPage) => Promise<unknown>) => {
      const offset = after?.contentOffset ?? 0;
      if (offset === 3 && failSecond) { failSecond = false; throw Error('transient RPC disconnect'); }
      return consume({ input: { identity: { id: 'source-message', source: { kind: 'conversation', conversationId: 'origin' } }, text: offset ? 'second' : 'one', contentOffset: offset, final: !!offset }, cursor: inputCursor(offset ? 9 : 3), hasMore: true, reset: false });
    });
    let release!: () => void;
    const consumed: string[] = [], statusRevisions: number[] = [];
    const consumeInput = vi.fn(async (input: { text: string }) => {
      if (input.text === 'one') await new Promise<void>(resolve => { release = resolve; });
      consumed.push(input.text);
    });
    const controller = new ConversationController({ conversation: { ...f.conversation, controlPage: pages, consumeInputPage: inputs } as unknown as RpcConversationFacade,
      workscene: f.workscene as unknown as RpcWorksceneFacade, pagedRecovery: true, onYield: () => {}, onObservedInputFragment: consumeInput,
      onRecoveryYield: async (_event, source) => { if (source.kind === 'status') statusRevisions.push(source.notice.statusRevision); },
    }, { conversationId: 'conv-1', name: 'test', mode: { kind: 'main' } });
    try {
      await controller.start(); await vi.waitFor(() => expect(consumeInput).toHaveBeenCalledOnce());
      for (let revision = 100; revision > 20; revision--) f.emit.final({ conversationId: 'conv-1', commitRevision: revision, runId: `run-${revision}` });
      await controller.reattachActiveObserver();
      expect(f.conversation.subscribe).toHaveBeenLastCalledWith('conv-1', 0, false);
      expect(pages).toHaveBeenCalledOnce(); expect(consumed).toEqual([]);
      release();
      await vi.waitFor(() => expect(statusRevisions).toEqual([12, 100]));
      expect(consumed).toEqual(['one', 'second']); expect(inputs.mock.calls.map(call => call[2]?.contentOffset)).toEqual([0, 3, 3]);
      expect(pages.mock.calls[1]?.[1]?.after.lsn).toBe(11);
    } finally { controller.dispose(); }
  });

  it('discards an old generation after clear while its current consumer is still finishing', async () => {
    const f = makeFakes(); let oldDone!: () => void;
    const seen: number[] = [], display: string[] = [];
    const pages = vi.fn(async (_id: string, after?: ConversationControlCursor): Promise<ConversationControlPage> => {
      seen.push(after?.after.lsn ?? 0);
      if (seen.length === 1) return { facts: [{ kind: 'input', cursor: inputCursor() }], cursor: cursor(11), hasMore: true, reset: false };
      return { facts: [], cursor: { ...cursor(100), clearId: 'clear-new', clearedThroughLsn: 99 }, hasMore: false, reset: false };
    });
    const input = vi.fn(async (_id: string, _run: string, _cursor: unknown, consume: (page: ConversationInputPage) => Promise<unknown>) => consume({ input: { identity: { id: 'old', source: { kind: 'conversation', conversationId: 'origin' } }, text: 'old', contentOffset: 0, final: true }, cursor: inputCursor(3), hasMore: true, reset: false }));
    const fragment = vi.fn(async () => { await new Promise<void>(resolve => { oldDone = resolve; }); display.push('old-visible'); });
    const reset = vi.fn(async () => { display.length = 0; });
    const controller = new ConversationController({ conversation: { ...f.conversation, controlPage: pages, consumeInputPage: input } as unknown as RpcConversationFacade,
      workscene: f.workscene as unknown as RpcWorksceneFacade, onYield: () => {}, pagedRecovery: true, onObservedInputFragment: fragment, onRecoveryReset: reset,
    }, { conversationId: 'conv-1', name: 'test', mode: { kind: 'main' } });
    try {
      await controller.start(); await vi.waitFor(() => expect(fragment).toHaveBeenCalledOnce());
      controller.applySessionChanged({ conversationId: 'conv-1', change: 'cleared' } as never); oldDone();
      await vi.waitFor(() => expect(seen).toEqual([0, 0]));
      expect(reset).toHaveBeenCalledOnce(); expect(display).toEqual([]);
    } finally { controller.dispose(); }
  });

  it('ignores a late reset reply from an input request owned by the previous conversation', async () => {
    const f = makeFakes(); let reply!: () => void;
    const pages = vi.fn(async (id: string): Promise<ConversationControlPage> => ({ facts: id === 'conv-1' ? [{ kind: 'input', cursor: inputCursor() }] : [], cursor: { ...cursor(100), conversationId: id }, hasMore: false, reset: false }));
    const inputs = vi.fn(async (_id: string, _run: string, _cursor: unknown, consume: (page: ConversationInputPage) => Promise<unknown>) => {
      await new Promise<void>(resolve => { reply = resolve; });
      return consume({ cursor: inputCursor(), hasMore: false, reset: true });
    });
    const reset = vi.fn(async () => {});
    const controller = new ConversationController({ conversation: { ...f.conversation, controlPage: pages, consumeInputPage: inputs } as unknown as RpcConversationFacade,
      workscene: f.workscene as unknown as RpcWorksceneFacade, onYield: () => {}, pagedRecovery: true, onRecoveryReset: reset,
    }, { conversationId: 'conv-1', name: 'test', mode: { kind: 'main' } });
    try {
      await controller.start(); await vi.waitFor(() => expect(inputs).toHaveBeenCalledOnce());
      controller.setActive({ conversationId: 'conv-2', name: 'new', mode: { kind: 'main' } }); reply();
      await vi.waitFor(() => expect(pages.mock.calls.some(([id]) => id === 'conv-2')).toBe(true));
      expect(reset).toHaveBeenCalledOnce();
      expect(reset).toHaveBeenCalledWith('conv-2', expect.any(Function));
    } finally { controller.dispose(); }
  });
});

const initial: ActiveConversation = {
  conversationId: "conv-1",
  name: "主对话",
  mode: { kind: "main" },
};

function conversationEntry(
  conversationId: string,
  name = conversationId,
) {
  return {
    conversationId,
    name,
    createdAt: "2026-01-01T00:00:00.000Z",
    lastActiveAt: "2026-01-03T00:00:00.000Z",
    active: false,
    busy: false,
    observerCount: 0,
    pendingCount: 0,
  };
}

function rubricDraft(turnId: string) {
  return {
    draftId: "draft-1",
    originalTurnId: turnId,
    source: "generated" as const,
    candidateRubricIds: [],
    title: "代码审查",
    description: "确认开发结果是否满足需求。",
    content: {
      passCriteria: ["测试通过"],
      evidenceRequirements: [
        {
          id: "evidence-tests",
          kind: "test-result" as const,
          description: "测试结果",
          required: true,
        },
      ],
      failureHandling: [
        {
          id: "retry",
          scenario: "测试失败",
          reply: "请修复失败测试后继续。",
        },
      ],
    },
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

function statusNotice(
  runId: string,
  statusRevision: number,
  state: "running" | "failed",
) {
  return {
    v: 1 as const,
    ref: { execution: "conversation" as const, conversationId: "conv-1", runId },
    state,
    ...(state === "failed" ? { reason: "durable failure" } : {}),
    statusRevision,
    actions: [] as [],
    at: "2026-07-18T00:00:00.000Z",
  };
}

function makeController(
  f: ReturnType<typeof makeFakes>,
  onYield = vi.fn(),
  observed: {
    onObservedInputs?: import("../conversation-controller.js").ConversationControllerOptions["onObservedInputs"];
    onObservedTurnDelta?: (turn: {
      conversationId: string;
      turnId?: string;
    }) => void;
    onObservedTurnComplete?: (turn: {
      conversationId: string;
      turnId?: string;
    }) => void;
    onActivity?: (activity: unknown) => void;
  } = {},
) {
  const controller = new ConversationController(
    {
      conversation: f.conversation as unknown as RpcConversationFacade,
      workscene: f.workscene as unknown as RpcWorksceneFacade,
      onYield,
      ...observed,
    },
    initial,
  );
  return { controller, onYield };
}

describe('assignment display completion is independent from business completion', () => {
  it('recovers only the unseen tail after an explicitly omitted large assistant snapshot', async () => {
    const f = makeFakes(), prefix = '中文已显示'.repeat(20_000), onYield = vi.fn(), recovered = vi.fn();
    let runId = '', ready = false;
    const message = { role: 'assistant' as const, content: [{ type: 'text' as const, text: prefix + '最终尾部' }] };
    const checkpoint = { logId: 'snapshot-recovery', lsn: 1, frameEndOffset: 1, prefixDigest: 'synthetic' };
    const pages = vi.fn(async (_id: string, after?: ConversationControlCursor): Promise<ConversationControlPage> => ({
      facts: ready && (after?.after.lsn ?? 0) < 2 ? [{ kind: 'final', frame: { v: 1, conversationId: 'conv-1', runId, commitRevision: 1, digest: `sha256:${'a'.repeat(64)}` } }] : [],
      cursor: { conversationId: 'conv-1', ownerEpoch: 1, clearedThroughLsn: 0, baseItem: 0, upper: { ...checkpoint, lsn: 2 }, after: { ...checkpoint, lsn: ready ? 2 : 1 }, item: 0 },
      hasMore: false, reset: false,
    }));
    const controller = new ConversationController({ conversation: { ...f.conversation, controlPage: pages } as unknown as RpcConversationFacade,
      workscene: f.workscene as unknown as RpcWorksceneFacade, pagedRecovery: true, onYield, onRecoveryYield: recovered }, initial);
    try {
      const turn = await controller.beginTurn('request'); runId = turn.runId!;
      f.conversation.history.mockResolvedValue({ runs: [{ shardId: 's', record: { type: 'run', runId, runIndex: 1,
        timestamp: '2026-10-07T00:00:00.000Z', messages: [message] } }], hasMore: false } as never);
      const source = { conversationId: 'conv-1', runId, assignmentId: 'a', streamEpoch: 1, sourceSeq: 0 };
      for (let at = 0; at < prefix.length; at += 1000) f.emit.process(projectProcessYield({ ...source, sourceSeq: ++source.sourceSeq }, { type: 'text_delta', text: prefix.slice(at, at + 1000) }));
      f.emit.process(projectProcessYield({ ...source, sourceSeq: ++source.sourceSeq }, { type: 'assistant_message', message }));
      ready = true;
      f.emit.complete({ conversationId: 'conv-1', turnId: turn.turnId, result: { reason: 'completed', message, usage: { inputTokens: 1, outputTokens: 1 } } });
      await expect(turn.outcome).resolves.toMatchObject({ result: { reason: 'completed' } });
      expect(recovered).toHaveBeenCalledOnce();
      expect(recovered.mock.calls[0]![0]).toEqual({ type: 'text_delta', text: '最终尾部' });
    } finally { controller.dispose(); }
  });
  it('accepts display recovery only on a current subscribed bounded profile receipt', async () => {
    const f = makeFakes();
    const subscribePresentation = vi.fn(async () => ({ subscribed: true, presentation: 'default' as 'default' | 'bounded-v1' }));
    const controller = new ConversationController({ conversation: { ...f.conversation, subscribePresentation } as unknown as RpcConversationFacade,
      workscene: f.workscene as unknown as RpcWorksceneFacade, onYield: vi.fn() }, initial);
    try {
      await controller.start();
      await expect(controller.setPresentationProfile('bounded-v1')).resolves.toBe(false);
      subscribePresentation.mockResolvedValueOnce({ subscribed: false, presentation: 'bounded-v1' });
      await expect(controller.setPresentationProfile('bounded-v1')).resolves.toBe(false);
      subscribePresentation.mockResolvedValueOnce({ subscribed: true, presentation: 'bounded-v1' });
      await expect(controller.setPresentationProfile('bounded-v1')).resolves.toBe(true);
      let reply!: () => void;
      subscribePresentation.mockImplementationOnce(() => new Promise(resolve => { reply = () => resolve({ subscribed: true, presentation: 'bounded-v1' }); }));
      const old = controller.setPresentationProfile('bounded-v1');
      controller.setActive({ conversationId: 'conv-2', name: 'replacement', mode: { kind: 'main' } });
      reply(); await expect(old).resolves.toBe(false);
    } finally { controller.dispose(); }
  });
  const projection = (runId: string, seq: number, payload: unknown) => ({ version: 1,
    source: { conversationId: 'conv-1', runId, assignmentId: 'assignment-1', streamEpoch: 1, sourceSeq: seq }, payload });
  it('keeps verified process epoch advancement separate from display lifecycle replacement', () => {
    const f = makeFakes(), onProcess = vi.fn(), onYield = vi.fn();
    const controller = new ConversationController({ conversation: f.conversation as unknown as RpcConversationFacade,
      workscene: f.workscene as unknown as RpcWorksceneFacade, onProcess, onYield }, initial);
    const emit = (seq: number, epoch: number, payload: unknown) => {
      const value = projection('epoch-run', seq, payload);
      f.emit.process({ ...value, source: { ...value.source, streamEpoch: epoch } });
    };
    try {
      emit(1, 1, { kind: 'yield', delta: { type: 'text_delta', text: 'prefix' } });
      emit(1, 2, { kind: 'yield', delta: { type: 'text_delta', text: 'prefix' } });
      emit(4, 2, { kind: 'yield', delta: { type: 'text_delta', text: 'tail' } });
      emit(5, 1, { kind: 'yield', delta: { type: 'text_delta', text: 'stale' } });
      emit(4, 2, { kind: 'closed' });
      emit(6, 3, { kind: 'yield', delta: { type: 'text_delta', text: 'after close' } });
      expect(onProcess.mock.calls.map(call => call[0].payload.kind)).toEqual(['yield', 'yield', 'closed']);
      expect(onYield).toHaveBeenCalledTimes(2);
    } finally { controller.dispose(); }
  });
  it.each(['closed', 'gap'])('accepts a same-sequence %s once after the last yield', kind => {
    const f = makeFakes(), onProcess = vi.fn(), onYield = vi.fn(), onObservedTurnComplete = vi.fn();
    const controller = new ConversationController({ conversation: f.conversation as unknown as RpcConversationFacade,
      workscene: f.workscene as unknown as RpcWorksceneFacade, onProcess, onYield, onObservedTurnComplete }, initial);
    try {
      f.emit.process(projection('display-run', 7, { kind: 'yield', delta: { type: 'text_delta', text: 'visible' } }));
      const closing = projection('display-run', 7, kind === 'gap' ? { kind, reason: 'display gap' } : { kind });
      f.emit.process(closing); f.emit.process(closing);
      expect(onYield).toHaveBeenCalledOnce();
      expect(onProcess).toHaveBeenCalledTimes(2);
      expect(onObservedTurnComplete).toHaveBeenCalledOnce();
    } finally { controller.dispose(); }
  });
  it('settles the business waiter and retains the late display identity until closed', async () => {
    const f = makeFakes(), onProcess = vi.fn();
    const controller = new ConversationController({ conversation: f.conversation as unknown as RpcConversationFacade,
      workscene: f.workscene as unknown as RpcWorksceneFacade, onYield: vi.fn(), onProcess }, initial);
    try {
      const accepted = await controller.beginTurn('request');
      f.emit.process(projection(accepted.runId!, 1, { kind: 'yield', delta: { type: 'text_delta', text: 'answer' } }));
      f.emit.complete({ conversationId: 'conv-1', turnId: accepted.turnId, result: { reason: 'completed',
        message: { role: 'assistant', content: [{ type: 'text', text: 'answer' }] }, usage: { inputTokens: 1, outputTokens: 1 } } });
      await expect(accepted.outcome).resolves.toMatchObject({ result: { reason: 'completed' } });
      const late = projection(accepted.runId!, 2, { kind: 'yield', delta: { type: 'thinking_delta', thinking: 'tail' } });
      f.emit.process(late);
      expect(onProcess).toHaveBeenLastCalledWith(late);
      f.emit.process(projection(accepted.runId!, 2, { kind: 'closed' }));
      f.emit.process(projection(accepted.runId!, 3, { kind: 'yield', delta: { type: 'text_delta', text: 'stale' } }));
      expect(onProcess).toHaveBeenCalledTimes(3);
    } finally { controller.dispose(); }
  });
  const runStatus = (runId: string, state: string, statusRevision: number, extra: Record<string, unknown> = {}) => ({ v: 1,
    ref: { execution: 'conversation', conversationId: 'conv-1', ownerEpoch: 1, runId }, state, statusRevision, actions: [], at: '2026-11-06T00:00:00.000Z', ...extra });
  const attemptFrame = (runId: string, assignmentId: string, seq: number, text: string) => ({ version: 1,
    source: { conversationId: 'conv-1', runId, assignmentId, streamEpoch: 1, sourceSeq: seq }, payload: { kind: 'yield', delta: { type: 'text_delta', text } } });
  it('drops a stale attempt tail and shows the confirmed new attempt after a retry', () => {
    const f = makeFakes(), onProcess = vi.fn(), onProcessAttempt = vi.fn();
    const controller = new ConversationController({ conversation: f.conversation as unknown as RpcConversationFacade,
      workscene: f.workscene as unknown as RpcWorksceneFacade, onYield: vi.fn(), onProcess, onProcessAttempt } as never, initial);
    const digest = `sha256:${'1'.repeat(64)}`;
    try {
      f.emit.status(runStatus('retry-run', 'dispatched', 2, { assignmentId: 'assignment-A' }));
      f.emit.process(attemptFrame('retry-run', 'assignment-A', 1, 'a1'));
      f.emit.status(runStatus('retry-run', 'uncertain', 3, { actions: ['verify-side-effects', 'abandon', 'retry-risk-ack'], openFactDigest: digest }));
      f.emit.status(runStatus('retry-run', 'uncertain-closed', 4, { openFactDigest: digest, closedBy: 'user-retry-acknowledged', resultingState: 'queued' }));
      // 重新排队期间旧尝试的尾帧：生命周期不变，也不能被认作当前尝试
      f.emit.process(attemptFrame('retry-run', 'assignment-A', 2, 'a2'));
      f.emit.status(runStatus('retry-run', 'dispatched', 5, { assignmentId: 'assignment-B' }));
      // 新尝试已派发、首帧未到时，旧尝试的尾帧先到
      f.emit.process(attemptFrame('retry-run', 'assignment-A', 3, 'a3'));
      f.emit.process(attemptFrame('retry-run', 'assignment-B', 1, 'b1'));
      f.emit.process(attemptFrame('retry-run', 'assignment-B', 2, 'b2'));
      const shown = onProcess.mock.calls.map(([value]) => `${value.source.assignmentId}:${value.payload.kind === 'yield' ? value.payload.delta.text : value.payload.kind}`);
      expect(shown.filter(item => item.startsWith('assignment-B'))).toEqual(['assignment-B:b1', 'assignment-B:b2']);
      expect(shown).not.toContain('assignment-A:a3');
      expect(onProcessAttempt).toHaveBeenCalledWith({ conversationId: 'conv-1', runId: 'retry-run' });
      expect((controller as unknown as { runLifecycles(): Array<{ runId: string; state: string; assignmentId?: string }> }).runLifecycles())
        .toContainEqual(expect.objectContaining({ runId: 'retry-run', state: 'dispatched', assignmentId: 'assignment-B' }));
    } finally { controller.dispose(); }
  });
  it('keeps status revisions and commit revisions in separate counting domains', async () => {
    const f = makeFakes(), onRunLifecycle = vi.fn();
    const controller = new ConversationController({ conversation: f.conversation as unknown as RpcConversationFacade,
      workscene: f.workscene as unknown as RpcWorksceneFacade, onYield: vi.fn(), onRunLifecycle } as never, initial);
    const lifecycles = () => (controller as unknown as { runLifecycles(): Array<{ runId: string; state: string; local: boolean }> }).runLifecycles();
    try {
      const accepted = await controller.beginTurn('waiting request');
      // 回执只证明接纳：还没有状态事实时是“未知”
      expect(lifecycles()).toContainEqual(expect.objectContaining({ runId: accepted.runId, state: 'unknown', local: true }));
      f.emit.status(runStatus(accepted.runId!, 'queued', 1));
      expect(lifecycles()).toContainEqual(expect.objectContaining({ runId: accepted.runId, state: 'queued', local: true }));
      f.emit.status(runStatus('peer-run', 'running', 5, { assignmentId: 'assignment-peer' }));
      // 未查证的 final 通知不直接判终态（终态只记在查证过的提交处）
      f.emit.final({ v: 1, conversationId: 'conv-1', runId: 'peer-run', commitRevision: 1, digest: `sha256:${'0'.repeat(64)}` });
      expect(lifecycles()).toContainEqual(expect.objectContaining({ runId: 'peer-run', state: 'running' }));
      f.emit.status(runStatus('peer-run', 'cancelled', 6));
      expect(lifecycles()).toContainEqual(expect.objectContaining({ runId: 'peer-run', state: 'terminal' }));
      // 已确认的终态不被更晚的状态事实复活
      f.emit.status(runStatus('peer-run', 'running', 7, { assignmentId: 'assignment-peer' }));
      expect(lifecycles()).toContainEqual(expect.objectContaining({ runId: 'peer-run', state: 'terminal' }));
      expect(onRunLifecycle).toHaveBeenCalled();
    } finally { controller.dispose(); }
  });
  it('rejects old conversation display after the pointer changes', () => {
    const f = makeFakes(), onProcess = vi.fn();
    const controller = new ConversationController({ conversation: f.conversation as unknown as RpcConversationFacade,
      workscene: f.workscene as unknown as RpcWorksceneFacade, onYield: vi.fn(), onProcess }, initial);
    try {
      controller.setActive({ conversationId: 'conv-2', name: 'other', mode: { kind: 'main' } });
      f.emit.process(projection('old-run', 1, { kind: 'yield', delta: { type: 'text_delta', text: 'old' } }));
      expect(onProcess).not.toHaveBeenCalled();
    } finally { controller.dispose(); }
  });
});

describe("ConversationController", () => {
  it('projects an early complete before the send receipt can retain its full result', async () => {
    const f = makeFakes();
    let receipt!: () => void, sendingTurn = '';
    f.conversation.send.mockImplementation((_input, _conversation, turnId) => {
      sendingTurn = turnId;
      return new Promise(resolve => { receipt = () => resolve({ conversationId: 'conv-1', sessionId: 'conv-1', turnId, runId: 'early' }); });
    });
    const projectOutcome = vi.fn((outcome: import('../conversation-controller.js').TurnOutcome) => outcome.result.reason);
    const controller = new ConversationController({
      conversation: f.conversation as unknown as RpcConversationFacade,
      workscene: f.workscene as unknown as RpcWorksceneFacade, onYield: vi.fn(), projectOutcome,
    }, initial);
    try {
      const sending = controller.beginUserTurn('request');
      f.emit.complete({ conversationId: 'conv-1', turnId: sendingTurn, result: {
        reason: 'completed', usage: { inputTokens: 1, outputTokens: 2 },
        message: { role: 'assistant', content: [{ type: 'text', text: 'large answer'.repeat(10_000) }] },
      } });
      await Promise.resolve(); expect(projectOutcome).toHaveBeenCalledOnce();
      receipt(); const accepted = await sending;
      expect(accepted.kind).toBe('accepted');
      if (accepted.kind === 'accepted') await expect(accepted.turn.outcome).resolves.toBe('completed');
    } finally { controller.dispose(); }
  });

  it("releases the local waiter on uncertainty and points to explicit resolution", async () => {
    const f = makeFakes();
    const { controller } = makeController(f);
    await controller.start();
    try {
      const accepted = await controller.beginTurn("check");
      const notice = { ...statusNotice(accepted.runId!, 2, "running"), state: "uncertain", openFactDigest: "sha256:seen" };
      f.emit.status(notice);
      await expect(accepted.outcome).resolves.toMatchObject({ result: { reason: "error", error: { name: "RunUncertain", message: expect.stringContaining("/resolve") } } });
      expect(f.conversation.abort).not.toHaveBeenCalled();
      expect(f.conversation.resolveUncertain).not.toHaveBeenCalled();
    } finally { controller.dispose(); }
  });
  it("discovers ordinary uncertain input and retains only the latest authority fence", async () => {
    const f = makeFakes();
    const { controller } = makeController(f);
    f.conversation.history.mockResolvedValue({ runs: [], hasMore: false, inputsOutsideHistory: [{ runId: "run-1", state: "uncertain", message: { role: "user" } }, { runId: "run-2", state: "uncertain", message: { role: "user" } }] } as never);
    const notice = { ...statusNotice("run-1", 3, "running"), state: "uncertain", openFactDigest: "sha256:new", ref: { execution: "conversation", conversationId: "conv-1", runId: "run-1", ownerEpoch: 2 } };
    f.conversation.statusHistory.mockResolvedValue({ notices: [notice, { ...notice, statusRevision: 1, openFactDigest: "sha256:old" }, { ...statusNotice("run-2", 4, "failed") }], next: [] } as never);
    expect(await controller.uncertainRuns()).toEqual([notice]);
    await controller.resolveUncertain(notice as never, "user-abandoned");
    expect(f.conversation.resolveUncertain).toHaveBeenCalledWith(notice, "user-abandoned");
    await expect(controller.resolveUncertain({ ...notice, ref: { ...notice.ref, conversationId: "other" } } as never, "user-abandoned")).rejects.toThrow("对话已切换");
    controller.dispose();
  });
  it("all three status readers stop at unchanged durable watermarks and retain live delivery", async () => {
    const f = makeFakes();
    const { controller, onYield } = makeController(f);
    let calls = 0;
    const cursor = { conversationId: "conv-1", runId: "run-waiter", afterStatusRevision: 0 };
    f.conversation.send.mockResolvedValueOnce({ conversationId: "conv-1", sessionId: "conv-1", turnId: "turn-waiter", runId: cursor.runId });
    f.conversation.statusHistory.mockImplementation(async (...args: unknown[]) => {
      if (++calls > 3) throw new Error("unexpected repeated status request");
      return { notices: [], next: args[0] } as never;
    });
    try {
      await controller.start();
      const accepted = await controller.beginTurn("用户任务");
      await vi.waitFor(() => expect(f.conversation.statusHistory).toHaveBeenCalledOnce());
      f.conversation.history.mockResolvedValue({ runs: [], hasMore: false, inputsOutsideHistory: [{ runId: "run-observed", message: { role: "user", content: [{ type: "text", text: "通信任务" }], inputIdentity: { id: "m", source: { kind: "conversation", conversationId: "a" } } } }] } as never);
      await controller.reattachActiveObserver();
      expect(f.conversation.statusHistory).toHaveBeenCalledTimes(3);
      f.emit.status(statusNotice(cursor.runId, 1, "failed"));
      await expect(accepted.outcome).resolves.toMatchObject({ result: { reason: "error" } });
      f.emit.status(statusNotice("run-observed", 1, "failed"));
      await vi.waitFor(() => expect(JSON.stringify(onYield.mock.calls)).toContain("来信处理未完成：durable failure"));
    } finally { controller.dispose(); }
  });
  it.each(["failed", "cancelled", "expired"] as const)("reconnect reconciles %s communication with and without a previously observed frame", async state => {
    const f = makeFakes(), writer = { line: vi.fn(), ensureSegmentBreak: vi.fn() };
    const presenter = createObservedTurnPresenter({ writer, flushOutput: vi.fn(), isLocalTurn: () => false, width: () => 160 });
    const { controller, onYield } = makeController(f, vi.fn(), {
      onObservedInputs: value => presenter.onObservedInputs(value),
      onObservedTurnDelta: value => presenter.onObservedTurnDelta(value),
      onObservedTurnComplete: value => presenter.onObservedTurnComplete(value),
    });
    const identity = (id: string) => ({ id, source: { kind: "conversation", conversationId: id } });
    const frame = { v: 1, ref: { execution: "conversation", conversationId: "conv-1", runId: "seen", ownerEpoch: 1 }, assignmentId: "assignment", streamEpoch: 1, seq: 1,
      meta: { turnOrigin: { channel: "rpc", messageIdentity: identity("source-seen") } }, payload: { kind: "agent-event", event: { event: "agent:run_start", payload: { prompt: "已见的任务" } } } };
    const notices = ["seen", "offline"].map(runId => ({ ...statusNotice(runId, 3, state), reason: "offline terminal" }));
    f.conversation.history.mockResolvedValue({ runs: [], hasMore: false, inputsOutsideHistory: ["seen", "offline"].map(runId => ({ runId, state, consumed: true, disposition: "consumed",
      message: { role: "user", content: [{ type: "text", text: runId === "seen" ? "已见的任务" : "离线任务" }], inputIdentity: identity(`source-${runId}`) } })) } as never);
    f.conversation.statusHistory.mockResolvedValueOnce({ notices: [notices[0]], next: [{ conversationId: "conv-1", runId: "offline", afterStatusRevision: 1 }] } as never)
      .mockResolvedValueOnce({ notices: [notices[1]], next: [] } as never);
    try {
      await controller.start();
      f.emit.assignment(frame);
      await controller.reattachActiveObserver();
      await vi.waitFor(() => expect(onYield).toHaveBeenCalledTimes(2));
      expect(f.conversation.statusHistory).toHaveBeenNthCalledWith(1, [
        { conversationId: "conv-1", runId: "seen", afterStatusRevision: 0 },
        { conversationId: "conv-1", runId: "offline", afterStatusRevision: 0 },
      ]);
      expect(writer.line).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(writer.line.mock.calls)).toContain("source-offline");
      await controller.reattachActiveObserver();
      for (const notice of notices) f.emit.status(notice);
      f.emit.assignment({ ...frame, seq: 2, payload: { kind: "agent-yield", yield: { type: "text_delta", text: "迟到输出" } } });
      expect(f.conversation.statusHistory).toHaveBeenCalledTimes(2);
      expect(writer.line).toHaveBeenCalledTimes(2);
      expect(onYield).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(onYield.mock.calls)).not.toContain("迟到输出");
    } finally { controller.dispose(); }
  });

  it("does not reconcile another conversation after switching during reconnect history read", async () => {
    const f = makeFakes();
    let finish!: (value: never) => void;
    f.conversation.history.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const { controller, onYield } = makeController(f);
    try {
      const reconnect = controller.reattachActiveObserver();
      await vi.waitFor(() => expect(f.conversation.history).toHaveBeenCalled());
      controller.setActive({ conversationId: "other", name: "other", mode: { kind: "main" } });
      finish({ runs: [], hasMore: false, inputsOutsideHistory: [{ runId: "old-run", message: { inputIdentity: { source: { kind: "conversation", conversationId: "a" } } } }] } as never);
      await reconnect;
      expect(f.conversation.statusHistory).not.toHaveBeenCalled();
      expect(onYield).not.toHaveBeenCalled();
    } finally { controller.dispose(); }
  });

  it("coalesces replayed terminal input lookups but reads again for a new terminal during the query", async () => {
    const f = makeFakes();
    const { controller } = makeController(f);
    let finish!: (page: { runs: never[]; hasMore: boolean }) => void;
    f.conversation.history.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    f.emit.status(statusNotice("first", 1, "failed"));
    f.emit.status(statusNotice("second", 1, "failed"));
    await vi.waitFor(() => expect(f.conversation.history).toHaveBeenCalledTimes(1));
    f.emit.status(statusNotice("later", 1, "failed"));
    await vi.waitFor(() => expect(f.conversation.history).toHaveBeenCalledTimes(2));
    finish({ runs: [], hasMore: false });
    controller.dispose();
  });

  it.each(["failed", "cancelled", "expired"] as const)("terminal before stream: %s keeps source and terminal once across retries, old revisions and late frames", async (state) => {
    const f = makeFakes(), writer = { line: vi.fn(), ensureSegmentBreak: vi.fn() };
    const presenter = createObservedTurnPresenter({ writer, flushOutput: vi.fn(), isLocalTurn: () => false, width: () => 160 });
    const { controller, onYield } = makeController(f, vi.fn(), {
      onObservedInputs: value => presenter.onObservedInputs(value),
      onObservedTurnDelta: value => presenter.onObservedTurnDelta(value),
      onObservedTurnComplete: value => presenter.onObservedTurnComplete(value),
    });
    const identity = { id: "message", source: { kind: "conversation", conversationId: "source-a" } };
    f.conversation.history.mockRejectedValueOnce(new Error("temporary disconnect"));
    f.conversation.history.mockResolvedValue({ runs: [], hasMore: false, inputsOutsideHistory: [{ runId: "peer-run", state, message: { role: "user", content: [{ type: "text", text: "核实任务" }], inputIdentity: identity } }] } as never);
    const ref = { execution: "conversation", conversationId: "conv-1", runId: "peer-run", ownerEpoch: 1 };
    const notice = { v: 1, ref, state, reason: "fixture terminal", statusRevision: 3, at: "2026-09-16T00:00:00Z", actions: [] };
    f.emit.status(notice);
    f.emit.status({ ...notice, state: "running", statusRevision: 1 });
    f.emit.status({ ...notice, state: "cancelled", statusRevision: 2 });
    f.emit.status(notice);
    await vi.waitFor(() => expect(onYield).toHaveBeenCalledOnce());
    expect(f.conversation.history).toHaveBeenCalledTimes(2);
    expect(writer.line).toHaveBeenCalledOnce();
    expect(writer.line.mock.calls[0]?.[0]).toContain("来自对话 source-a: 核实任务");
    expect(onYield.mock.calls[0]?.[0].text).toContain(state === "cancelled" ? "已停止" : "未完成：fixture terminal");
    const base = { v: 1, ref, assignmentId: "assignment", streamEpoch: 1, meta: { turnOrigin: { channel: "rpc", messageIdentity: identity } } };
    f.emit.assignment({ ...base, seq: 1, payload: { kind: "agent-event", event: { event: "agent:run_start", payload: { prompt: "核实任务" } } } });
    f.emit.assignment({ ...base, seq: 2, payload: { kind: "agent-yield", yield: { type: "text_delta", text: "迟到输出" } } });
    f.emit.status(notice);
    expect(onYield).toHaveBeenCalledOnce(); expect(writer.line).toHaveBeenCalledOnce();
    controller.dispose();
  });

  it("a terminal status blocks late output even while its source read is unavailable and ignores other conversations", async () => {
    const f = makeFakes(), complete = vi.fn(), inputs = vi.fn();
    const { controller, onYield } = makeController(f, vi.fn(), { onObservedTurnComplete: complete, onObservedInputs: inputs });
    let read!: (value: never) => void;
    f.conversation.history.mockImplementation(() => new Promise(resolve => { read = resolve; }));
    const ref = { execution: "conversation", conversationId: "conv-1", runId: "peer-run", ownerEpoch: 1 };
    const notice = { v: 1, ref, state: "failed", statusRevision: 2, at: "2026-09-16T00:00:00Z", actions: [] };
    f.emit.status({ ...notice, ref: { ...ref, conversationId: "other" } });
    expect(f.conversation.history).not.toHaveBeenCalled();
    f.emit.status(notice);
    f.emit.assignment({ v: 1, ref, seq: 1, assignmentId: "assignment", streamEpoch: 1, meta: { turnOrigin: { channel: "rpc", messageIdentity: { id: "m", source: { kind: "conversation", conversationId: "source-a" } } } }, payload: { kind: "agent-yield", yield: { type: "text_delta", text: "不应显示" } } });
    expect(onYield).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(f.conversation.history).toHaveBeenCalledOnce());
    read({ runs: [], hasMore: false, inputsOutsideHistory: [] } as never);
    await vi.waitFor(() => expect(complete).toHaveBeenCalledOnce());
    expect(JSON.stringify(onYield.mock.calls)).not.toContain("不应显示");
    controller.dispose();
  });

  it.each(["user", "continuation"] as const)("mixed input terminal: %s recovers appended sources without repeating terminal output", async mode => {
    const f = makeFakes(), writer = { line: vi.fn(), ensureSegmentBreak: vi.fn() }, complete = vi.fn();
    const presenter = createObservedTurnPresenter({ writer, flushOutput: vi.fn(), isLocalTurn: () => mode === "user", width: () => 160 });
    const { controller, onYield } = makeController(f, vi.fn(), {
      onObservedInputs: value => presenter.onObservedInputs(value),
      onObservedTurnDelta: value => presenter.onObservedTurnDelta(value),
      onObservedTurnComplete: value => { complete(value); presenter.onObservedTurnComplete(value); },
    });
    try {
      const turn = mode === "user" ? await controller.beginTurn("用户要求") : undefined;
      const runId = turn?.runId ?? "continuation";
      const ref = { execution: "conversation", conversationId: "conv-1", runId, ownerEpoch: 1 };
      const origin = { channel: "rpc", worksceneContinuation: { kind: "result", conversationId: "ws:review:primary", runId: "child" } };
      if (!turn) f.emit.assignment({ v: 1, ref, assignmentId: "assignment", streamEpoch: 1, seq: 1, meta: { turnOrigin: origin }, payload: { kind: "agent-event", event: { event: "agent:run_start", payload: { prompt: "原任务续接" } } } });
      const identity = { id: "append-a", source: { kind: "conversation", conversationId: "source-a" } };
      f.conversation.history.mockRejectedValueOnce(new Error("temporary disconnect"));
      f.conversation.history.mockResolvedValue({ runs: [], hasMore: false, inputsOutsideHistory: [{ runId, state: "failed", message: { role: "user", content: [{ type: "text", text: "追加检查要求" }], inputIdentity: identity } }, { runId: "other-run", message: { role: "user", content: [{ type: "text", text: "别的任务" }], inputIdentity: { ...identity, id: "other" } } }] } as never);
      const notice = { v: 1, ref, state: "failed", reason: "fixture failure", statusRevision: 3, at: "2026-09-16T00:00:00Z", actions: [] };
      f.emit.status(notice);
      if (turn) expect((await turn.outcome).result.reason).toBe("error");
      // 终态不等待来源读取，来源瞬断后仍可独立补齐。
      expect(onYield).toHaveBeenCalledTimes(turn ? 0 : 1);
      await vi.waitFor(() => expect(writer.line).toHaveBeenCalledOnce());
      expect(writer.line.mock.calls[0]?.[0]).toContain("来自对话 source-a: 追加检查要求");
      const reads = f.conversation.history.mock.calls.length;
      f.emit.status(notice);
      f.emit.status({ ...notice, state: "running", statusRevision: 2 });
      f.emit.assignment({ v: 1, ref, assignmentId: "assignment", streamEpoch: 1, seq: 2, meta: { turnOrigin: origin }, payload: { kind: "agent-event", event: { event: "agent:input_received", payload: { inputs: [{ text: "追加检查要求", identity }] } } } });
      f.emit.assignment({ v: 1, ref, assignmentId: "assignment", streamEpoch: 1, seq: 3, meta: { turnOrigin: origin }, payload: { kind: "agent-yield", yield: { type: "text_delta", text: "迟到输出" } } });
      expect(writer.line).toHaveBeenCalledOnce();
      expect(f.conversation.history).toHaveBeenCalledTimes(reads);
      expect(onYield).toHaveBeenCalledTimes(turn ? 0 : 1);
      expect(complete).toHaveBeenCalledTimes(turn ? 0 : 1);
      if (!turn) expect(onYield.mock.calls[0]?.[0].text).toContain("任务续接未完成");
    } finally { controller.dispose(); }
  });

  it("does not repeat a local waiter's terminal as an observed communication Run", async () => {
    const f = makeFakes(), complete = vi.fn();
    const { controller, onYield } = makeController(f, vi.fn(), { onObservedTurnComplete: complete });
    const turn = await controller.beginTurn("用户输入");
    const notice = { v: 1, ref: { execution: "conversation", conversationId: "conv-1", runId: turn.runId, ownerEpoch: 1 }, state: "failed", statusRevision: 2, at: "2026-09-16T00:00:00Z", actions: [] };
    f.emit.status(notice);
    expect((await turn.outcome).result.reason).toBe("error");
    f.conversation.history.mockResolvedValue({ runs: [], hasMore: false, inputsOutsideHistory: [{ runId: turn.runId, state: "failed", message: { inputIdentity: { source: { kind: "conversation", conversationId: "source-a" } } } }] } as never);
    f.emit.status(notice);
    await Promise.resolve();
    expect(complete).not.toHaveBeenCalled(); expect(onYield).not.toHaveBeenCalled();
    controller.dispose();
  });
  it.each(["conv-1", "ws:review:primary"])("stops an incoming Run from owner facts without local waiter or stream: %s", async (conversationId) => {
    const f = makeFakes();
    const controller = new ConversationController({ conversation: f.conversation as never, workscene: f.workscene as never, onYield: vi.fn() }, { ...initial, conversationId });
    f.conversation.controlTargets.mockResolvedValue({ targets: [{ runId: "peer-run", state: "running" }] });
    await controller.abort();
    expect(f.conversation.abort).toHaveBeenCalledWith(conversationId, expect.stringMatching(/^cancel:/), "peer-run");
    expect(f.workscene.stopTask).not.toHaveBeenCalled();
    controller.dispose();
  });

  it("does not abort stale, uncertain or another conversation's work from historical inputs", async () => {
    const f = makeFakes(); const { controller } = makeController(f);
    for (const state of ["committed", "cancelled", "failed", "expired", "uncertain"]) {
      f.conversation.history.mockResolvedValue({ runs: [], hasMore: false, inputsOutsideHistory: [{ runId: "old", state, message: { inputIdentity: { source: { kind: "conversation", conversationId: "a" } } } }] } as never);
      expect(await controller.abortBackgroundTask()).toBe(false);
    }
    expect(f.conversation.abort).not.toHaveBeenCalled();
    controller.dispose();
  });

  it.each(["stream", "final-only", "user-run", "local-waiter", "no-final-text"])("projects every communication input through the canonical source path: %s", async (mode) => {
    const f = makeFakes(), inputs = vi.fn();
    const { controller, onYield } = makeController(f, vi.fn(), { onObservedInputs: inputs });
    const c = { id: "message-c", source: { kind: "conversation", conversationId: "c" } };
    const a = { id: "message-a", source: { kind: "conversation", conversationId: "a" } };
    const messages = [
      { role: "user", content: [{ type: "text", text: "原始要求" }], ...(mode === "user-run" || mode === "local-waiter" ? {} : { inputIdentity: c }) },
      { role: "user", content: [{ type: "text", text: "补充要求" }], inputIdentity: a },
      ...(mode === "no-final-text" ? [] : [{ role: "assistant", content: [{ type: "text", text: "完成" }] }]),
    ];
    let runId = "peer-run";
    let local: Awaited<ReturnType<ConversationController["beginTurn"]>> | undefined;
    if (mode === "local-waiter") { local = await controller.beginTurn("原始要求"); runId = local.runId!; }
    const frame = { v: 1, ref: { execution: "conversation", conversationId: "conv-1", runId }, assignmentId: "a", streamEpoch: 1, meta: { turnOrigin: { channel: "rpc", messageIdentity: c } } };
    if (mode === "stream") {
      f.emit.assignment({ ...frame, seq: 1, payload: { kind: "agent-event", event: { event: "agent:run_start", payload: { prompt: "原始要求" } } } });
      f.emit.assignment({ ...frame, seq: 2, payload: { kind: "agent-event", event: { event: "agent:input_received", payload: { inputs: [{ text: "补充要求", identity: a }] } } } });
      f.emit.assignment({ ...frame, seq: 3, payload: { kind: "agent-yield", yield: { type: "text_delta", text: "完成" } } });
    }
    f.conversation.history.mockResolvedValue({ runs: [{ shardId: "s", record: { type: "run", runId, runIndex: 1, messages } }], hasMore: false } as never);
    f.emit.final({ v: 1, conversationId: "conv-1", runId, commitRevision: 1, digest: `sha256:${"0".repeat(64)}` });
    await vi.waitFor(() => expect(inputs.mock.calls.flatMap(([value]) => value.inputs)).toContainEqual({ text: "补充要求", identity: a }));
    if (mode !== "user-run" && mode !== "local-waiter") expect(inputs.mock.calls.flatMap(([value]) => value.inputs)).toContainEqual({ text: "原始要求", identity: c });
    if (mode === "stream") expect(onYield.mock.calls.filter(([delta]) => delta.type === "text_delta").map(([delta]) => [delta])).toEqual([[{ type: "text_delta", text: "完成" }]]);
    if (local) await local.outcome;
    controller.dispose();
  });
  it.each(["tool", "follow-up", "tool-final"])("recovers only the missing final suffix after a %s turn", async mode => {
    const f = makeFakes(), complete = vi.fn();
    const { controller, onYield } = makeController(f, vi.fn(), { onObservedTurnComplete: complete });
    const origin = { channel: "rpc", worksceneContinuation: { kind: "result", conversationId: "ws:reports:primary", runId: "child" } };
    const frame = { v: 1, ref: { execution: "conversation", conversationId: "conv-1", runId: "continued" },
      assignmentId: "a", streamEpoch: 1, meta: { turnOrigin: origin } };
    let seq = 0;
    const send = (delta: unknown) => f.emit.assignment({ ...frame, seq: ++seq, payload: { kind: "agent-yield", yield: delta } });
    const message = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
    try {
      send({ type: "text_delta", text: "A" });
      if (mode !== "follow-up") send({ type: "tool_start", id: "k", name: "read", input: {} });
      send({ type: "text_delta", text: "B" });
      if (mode !== "follow-up") send({ type: "tool_end", id: "k", name: "read", duration: 1, result: { content: "ok" } });
      send({ type: "assistant_message", message: message("AB") });
      if (mode !== "follow-up") send({ type: "turn_complete", turnCount: 1, usage: { inputTokens: 1, outputTokens: 2 } });
      const closed = mode === "tool-final";
      if (!closed) send({ type: "text_delta", text: "C" });
      f.conversation.history.mockResolvedValue({ runs: [{ shardId: "s", record: { type: "run", runId: "continued", runIndex: 1,
        worksceneContinuation: origin.worksceneContinuation, messages: closed ? [message("AB")] : [message("AB"), message("CD")] } }], hasMore: false } as never);
      f.emit.final({ v: 1, conversationId: "conv-1", runId: "continued", commitRevision: 1, digest: `sha256:${"0".repeat(64)}` });
      await vi.waitFor(() => expect(complete).toHaveBeenCalledOnce());
      expect(onYield.mock.calls.map(([item]) => item.text ?? "").join("")).toBe(closed ? "AB" : "ABCD");
    } finally { controller.dispose(); }
  });
  it.each(["reference", "sequence-gap", "late-subscribe", "replacement-stream"])("restores a contiguous final without duplicated or out-of-order text after %s", async (gap) => {
    const f = makeFakes();
    const complete = vi.fn();
    const { controller, onYield } = makeController(f, vi.fn(), { onObservedTurnComplete: complete });
    const origin = { channel: "rpc", worksceneContinuation: { kind: "result", conversationId: "ws:reports:primary", runId: "child" } };
    f.conversation.history.mockResolvedValue({ runs: [{ shardId: "000001", record: { type: "run", runId: "gap", runIndex: 1, worksceneContinuation: origin.worksceneContinuation, timestamp: "2026-09-16T00:00:00Z", messages: [{ role: "assistant", content: [{ type: "text", text: "甲乙丙" }] }] } }], hasMore: false } as never);
    const frame = { v: 1, ref: { execution: "conversation", conversationId: "conv-1", runId: "gap" }, assignmentId: "a", streamEpoch: 1, seq: 1, meta: { turnOrigin: origin }, payload: { kind: "agent-yield", yield: { type: "text_delta", text: "甲" } } };
    if (gap !== "late-subscribe") f.emit.assignment(frame);
    if (gap === "reference") f.emit.assignment({ ...frame, seq: 2, payload: { kind: "agent-yield", yield: { ref: { digest: `sha256:${"1".repeat(64)}`, bytes: 3 } } } });
    f.emit.assignment({ ...frame, ...(gap === "replacement-stream" ? { streamEpoch: 2, seq: 1 } : { seq: 3 }), payload: { kind: "agent-yield", yield: { type: "text_delta", text: "丙" } } });
    const final = { v: 1, conversationId: "conv-1", runId: "gap", commitRevision: 1, digest: `sha256:${"0".repeat(64)}` };
    f.emit.final(final);
    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(1));
    f.emit.final(final);
    f.emit.assignment({ ...frame, seq: 4 });
    expect(onYield.mock.calls.map(([item]) => item.text ?? "").join("")).toBe("甲乙丙");
    expect(complete).toHaveBeenCalledTimes(1);
    controller.dispose();
  });
  it("stops the current delegated task after reconnect without a local waiter or any stream", async () => {
    const f = makeFakes();
    const task = { conversationId: "conv-1", runId: "source-run", goal: "交付报告" };
    f.workscene.tasks.mockResolvedValue([task]);
    const { controller } = makeController(f);
    await controller.start();
    await controller.reattachActiveObserver();
    await controller.abort();
    expect(f.workscene.stopTask).toHaveBeenCalledWith("conv-1", task, expect.stringMatching(/^stop-task:/));
    expect(f.conversation.abort).not.toHaveBeenCalled();
    f.workscene.tasks.mockResolvedValue([task, { ...task, runId: "unrelated" }]);
    await expect(controller.abort()).rejects.toThrow("多项委托");
    expect(f.workscene.stopTask).toHaveBeenCalledOnce();
    controller.dispose();
  });
  it("renders a communication Run without a local sender and recovers its final after missing the stream", async () => {
    const f = makeFakes();
    const complete = vi.fn();
    const observed = vi.fn();
    const { controller, onYield } = makeController(f, vi.fn(), { onObservedInputs: observed, onObservedTurnComplete: complete });
    const messageIdentity = { id: "message-a", source: { kind: "conversation", conversationId: "other-dialog" } };
    const record = { type: "run", runId: "communication", runIndex: 1, timestamp: "2026-09-16T00:00:00Z", messages: [
      { role: "user", content: [{ type: "text", text: "核实" }], inputIdentity: messageIdentity },
      { role: "assistant", content: [{ type: "text", text: "核实完成" }] },
    ] };
    f.conversation.history.mockResolvedValue({ runs: [{ shardId: "s", record }], hasMore: false } as never);
    f.emit.final({ v: 1, conversationId: "conv-1", runId: "communication", commitRevision: 1, digest: `sha256:${"0".repeat(64)}` });
    await vi.waitFor(() => expect(onYield).toHaveBeenCalledWith({ type: "text_delta", text: "核实完成" }, expect.objectContaining({ kind: "history", conversationId: "conv-1", runId: "communication", final: expect.objectContaining({ runId: "communication" }) })));
    expect(complete).toHaveBeenCalledOnce();
    expect(observed).toHaveBeenCalledWith({ conversationId: "conv-1", runId: "communication", inputs: [{ text: "核实", identity: messageIdentity }] });
    expect(controller.current.conversationId).toBe("conv-1");
    controller.dispose();
  });

  it("coalesces replayed Finals by history page while later facts require a fresh read", async () => {
    const f = makeFakes();
    const complete = vi.fn();
    const { controller } = makeController(f, vi.fn(), { onObservedTurnComplete: complete });
    let finishFirst!: (value: never) => void;
    const records = ["first", "second", "later"].map((runId, index) => ({ shardId: "s", record: {
      type: "run", runId, runIndex: index + 1, timestamp: "2026-09-16T00:00:00Z",
      worksceneContinuation: { kind: "result", conversationId: "ws:reports:primary", runId: "child" },
      messages: [{ role: "assistant", content: [{ type: "text", text: runId }] }],
    } }));
    f.conversation.history.mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve; }));
    f.conversation.history.mockResolvedValue({ runs: records, hasMore: false } as never);
    const final = (runId: string, commitRevision: number) => ({ v: 1, conversationId: "conv-1", runId, commitRevision, digest: `sha256:${"0".repeat(64)}` });
    f.emit.final(final("first", 1));
    f.emit.final(final("second", 2));
    await vi.waitFor(() => expect(f.conversation.history).toHaveBeenCalledOnce());
    f.emit.final(final("later", 3));
    await vi.waitFor(() => expect(f.conversation.history).toHaveBeenCalledTimes(2));
    finishFirst({ runs: records.slice(0, 2), hasMore: false } as never);
    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(3));
    controller.dispose();
  });

  it("renders automatic continuation streams once and closes them on durable final", async () => {
    const f = makeFakes();
    const complete = vi.fn();
    const { controller, onYield } = makeController(f, vi.fn(), { onObservedTurnComplete: complete });
    const frame = { v: 1, ref: { execution: "conversation", conversationId: "conv-1", runId: "auto-result" }, assignmentId: "assignment-return", streamEpoch: 1, seq: 1, payload: { kind: "agent-yield", yield: { type: "text_delta", text: "已核实报告，尚未发布。" } }, meta: { turnOrigin: { channel: "rpc", worksceneContinuation: { kind: "result", conversationId: "ws:reports:primary", runId: "child" } } } };
    f.emit.assignment({ ...frame, ref: { ...frame.ref, conversationId: "other" } });
    f.emit.assignment({ ...frame, meta: {} });
    f.emit.assignment(frame);
    f.emit.assignment(frame);
    expect(onYield).toHaveBeenCalledTimes(1);
    expect(onYield).toHaveBeenCalledWith(frame.payload.yield, { kind: "stream", conversationId: "conv-1", runId: "auto-result", frame });
    const final = { v: 1, conversationId: "conv-1", runId: "auto-result", commitRevision: 2, digest: `sha256:${"0".repeat(64)}` };
    f.conversation.history.mockResolvedValue({ runs: [{ shardId: "000001", record: { type: "run", runId: "auto-result", runIndex: 1, timestamp: "2026-09-15T00:00:00Z", messages: [{ role: "assistant", content: [{ type: "text", text: "已核实报告，尚未发布。" }] }] } }], hasMore: false } as never);
    f.emit.final(final);
    f.emit.final(final);
    f.emit.assignment({ ...frame, seq: 2 });
    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(1));
    expect(onYield).toHaveBeenCalledTimes(1);
    controller.dispose();
  });

  it.each(["reference-only", "partial-then-reference", "final-first", "final-only", "partial-final-late"])("loads the full durable continuation result: %s", async (order) => {
    const f = makeFakes();
    const complete = vi.fn();
    const { controller, onYield } = makeController(f, vi.fn(), { onObservedTurnComplete: complete });
    vi.mocked(f.conversation.history).mockResolvedValue({ runs: [{ shardId: "000001", record: { type: "run", runId: "auto-ref", worksceneContinuation: { kind: "result", conversationId: "ws:reports:primary", runId: "child" }, runIndex: 1, timestamp: "2026-09-15T00:00:00Z", messages: [{ role: "assistant", content: [{ type: "text", text: "完整的最终结果" }] }] } }], hasMore: false } as never);
    vi.mocked(f.conversation.history).mockRejectedValueOnce(new Error("暂时断线"));
    const final = { v: 1, conversationId: "conv-1", runId: "auto-ref", commitRevision: 1, digest: `sha256:${"0".repeat(64)}` };
    if (order === "final-first") f.emit.final(final);
    if (order === "partial-final-late") {
      const partial = { v: 1, ref: { execution: "conversation", conversationId: "conv-1", runId: "auto-ref" }, assignmentId: "a", streamEpoch: 1, seq: 1, payload: { kind: "agent-yield", yield: { type: "text_delta", text: "完整的" } }, meta: { turnOrigin: { channel: "rpc", worksceneContinuation: { kind: "result", conversationId: "ws:reports:primary", runId: "child" } } } };
      f.emit.assignment(partial);
      f.emit.final(final);
      f.emit.assignment({ ...partial, seq: 2, payload: { kind: "agent-yield", yield: { type: "text_delta", text: "最终结果" } } });
      await vi.waitFor(() => expect(complete).toHaveBeenCalledOnce());
      expect(onYield.mock.calls.map(([delta]) => delta.type === "text_delta" ? delta.text : "").join("")).toBe("完整的最终结果");
      controller.dispose();
      return;
    }
    if (order === "partial-then-reference") f.emit.assignment({ v: 1, ref: { execution: "conversation", conversationId: "conv-1", runId: "auto-ref" }, assignmentId: "a", streamEpoch: 1, seq: 1, payload: { kind: "agent-yield", yield: { type: "text_delta", text: "正在核对。" } }, meta: { turnOrigin: { channel: "rpc", worksceneContinuation: { kind: "result", conversationId: "ws:reports:primary", runId: "child" } } } });
    if (order !== "final-only") f.emit.assignment({ v: 1, ref: { execution: "conversation", conversationId: "conv-1", runId: "auto-ref" }, assignmentId: "a", streamEpoch: 1, seq: 2, payload: { kind: "agent-yield", yield: { ref: { digest: `sha256:${"0".repeat(64)}`, bytes: 20 } } }, meta: { turnOrigin: { channel: "rpc", worksceneContinuation: { kind: "result", conversationId: "ws:reports:primary", runId: "child" } } } });
    f.emit.final(final);
    await vi.waitFor(() => expect(onYield).toHaveBeenCalledWith({ type: "text_delta", text: "完整的最终结果" }, { kind: "history", conversationId: "conv-1", runId: "auto-ref", final }));
    expect(complete).toHaveBeenCalledTimes(1);
    controller.dispose();
  });

  it("selectInitialConversation:启动恢复跳过 list/resume 之间被删除的 stale 候选", async () => {
    const conversation = {
      list: vi.fn(async () => [
        conversationEntry("conv-stale", "刚被删的对话"),
        conversationEntry("conv-latest", "最近对话"),
      ]),
      resumeIfExists: vi.fn(async (id: string) =>
        id === "conv-latest"
          ? {
              conversationId: id,
              name: "最近对话",
              active: false,
              busy: false,
            }
          : null,
      ),
      newConversation: vi.fn(async () => ({
        conversationId: "conv-new",
        name: "新对话",
      })),
    };

    const selected = await selectInitialConversation(conversation);

    expect(selected).toEqual({
      active: {
        conversationId: "conv-latest",
        name: "最近对话",
        mode: { kind: "main" },
      },
      resumedConversationName: "最近对话",
    });
    expect(conversation.resumeIfExists).toHaveBeenCalledWith("conv-stale");
    expect(conversation.resumeIfExists).toHaveBeenCalledWith("conv-latest");
    expect(conversation.newConversation).not.toHaveBeenCalled();
  });

  it("selectInitialConversation:跳过工作场景候选;main 候选全失效时新建主对话", async () => {
    const conversation = {
      list: vi.fn(async () => [
        conversationEntry("ws:scene-1:conv-9", "写作场景对话"),
        conversationEntry("conv-stale", "刚被删的对话"),
      ]),
      resumeIfExists: vi.fn(async () => null),
      newConversation: vi.fn(async () => ({
        conversationId: "conv-new",
        name: "新对话",
      })),
    };

    await expect(selectInitialConversation(conversation)).resolves.toEqual({
      active: {
        conversationId: "conv-new",
        name: "新对话",
        mode: { kind: "main" },
      },
      resumedConversationName: null,
    });
    expect(conversation.resumeIfExists).toHaveBeenCalledTimes(1);
    expect(conversation.resumeIfExists).toHaveBeenCalledWith("conv-stale");
  });

  it("selectInitialConversation:能力受限时必须先取得一次明确同意", async () => {
    let enabled = false;
    const unavailableCapabilities = ["排程暂不可用"] as const;
    const conversation = {
      list: vi.fn(async () => []),
      pendingContinuationConfirmation: vi.fn(() =>
        enabled ? null : unavailableCapabilities,
      ),
      confirmContinuation: vi.fn(() => {
        enabled = true;
      }),
      resumeIfExists: vi.fn(async () => null),
      newConversation: vi.fn(async () => ({
        conversationId: "conv-local",
        name: "本机对话",
      })),
    };

    await expect(
      selectInitialConversation(conversation, {
        confirmContinuation: async (capabilities) => {
          expect(capabilities).toBe(unavailableCapabilities);
          return false;
        },
      }),
    ).rejects.toThrow("已取消使用受限会话能力");
    expect(conversation.newConversation).not.toHaveBeenCalled();

    await expect(
      selectInitialConversation(conversation, {
        confirmContinuation: async (capabilities) => {
          expect(capabilities).toBe(unavailableCapabilities);
          return true;
        },
      }),
    ).resolves.toMatchObject({
      active: { conversationId: "conv-local" },
    });
    expect(conversation.confirmContinuation).toHaveBeenCalledOnce();
    expect(conversation.newConversation).toHaveBeenCalledOnce();
  });

  it("start / resume / newConversation 维护当前对话 observer 订阅", async () => {
    const f = makeFakes();
    const { controller } = makeController(f);

    await controller.start();
    expect(f.conversation.subscribe).toHaveBeenCalledWith("conv-1", 0);

    await controller.resume("conv-2");
    expect(f.conversation.unsubscribe).toHaveBeenCalledWith("conv-1");
    expect(f.conversation.subscribe).toHaveBeenCalledWith("conv-2", 0);

    await controller.newConversation();
    expect(f.conversation.unsubscribe).toHaveBeenCalledWith("conv-2");
    expect(f.conversation.subscribe).toHaveBeenCalledWith("conv-new", 0);
  });

  it("reattachActiveObserver:宿主换代后强制重挂当前对话 observer", async () => {
    const f = makeFakes();
    const { controller } = makeController(f);

    await controller.start();
    await controller.reattachActiveObserver();

    expect(f.conversation.unsubscribe).not.toHaveBeenCalled();
    expect(f.conversation.subscribe).toHaveBeenCalledTimes(2);
    expect(f.conversation.subscribe).toHaveBeenNthCalledWith(1, "conv-1", 0);
    expect(f.conversation.subscribe).toHaveBeenNthCalledWith(2, "conv-1", 0);
  });

  it("uses the authority run id for an explicit durable abort", async () => {
    const f = makeFakes();
    f.conversation.send.mockImplementationOnce(
      async (_text: string, _id: string, turnId: string) => ({
        conversationId: "conv-1",
        sessionId: "conv-1",
        turnId,
        runId: "authority-run-1",
      }),
    );
    const { controller } = makeController(f);

    const accepted = await controller.beginTurn("long task");
    await controller.abort();

    expect(f.conversation.abort).toHaveBeenCalledWith(
      "conv-1",
      expect.stringMatching(/^cancel:turn_/u),
      "authority-run-1",
    );
    f.emit.complete({
      conversationId: "conv-1",
      sessionId: "conv-1",
      turnId: accepted.turnId,
      result: { reason: "aborted" },
    });
    await accepted.outcome;
  });

  it("defers abort until the send response supplies the authority run id", async () => {
    const f = makeFakes();
    let release!: () => void;
    const responseGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.conversation.send.mockImplementationOnce(
      async (_text: string, _id: string, turnId: string) => {
        await responseGate;
        return {
          conversationId: "conv-1",
          sessionId: "conv-1",
          turnId,
          runId: "authority-run-delayed",
        };
      },
    );
    const { controller } = makeController(f);

    const accepting = controller.beginTurn("cancel before response");
    await vi.waitFor(() => expect(f.conversation.send).toHaveBeenCalledOnce());
    const aborting = controller.abort();
    expect(f.conversation.abort).not.toHaveBeenCalled();

    release();
    const accepted = await accepting;
    await aborting;
    expect(f.conversation.abort).toHaveBeenCalledWith(
      "conv-1",
      expect.stringMatching(/^cancel:turn_/u),
      "authority-run-delayed",
    );

    f.emit.complete({
      conversationId: "conv-1",
      sessionId: "conv-1",
      turnId: accepted.turnId,
      result: { reason: "aborted" },
    });
    await accepted.outcome;
  });

  it("settles a queued abort when durable admission fails before returning a run id", async () => {
    const f = makeFakes();
    let rejectSend!: (error: unknown) => void;
    f.conversation.send.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectSend = reject;
        }),
    );
    const { controller } = makeController(f);

    const accepting = controller.beginTurn("admission fails");
    await vi.waitFor(() => expect(f.conversation.send).toHaveBeenCalledOnce());
    const aborting = controller.abort();
    rejectSend(new Error("admission rejected"));

    await expect(accepting).rejects.toThrow("admission rejected");
    await expect(aborting).resolves.toBeUndefined();
    expect(f.conversation.abort).not.toHaveBeenCalled();
  });

  it("binds a final received before the send response to the returned authority run", async () => {
    const f = makeFakes();
    let release!: () => void;
    const responseGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.conversation.send.mockImplementationOnce(
      async (_text: string, _id: string, turnId: string) => {
        await responseGate;
        return {
          conversationId: "conv-1",
          sessionId: "conv-1",
          turnId,
          runId: "authority-run-final",
        };
      },
    );
    f.conversation.history.mockResolvedValue({
      runs: [
        {
          shardId: "shard-1",
          record: {
            runId: "authority-run-final",
            runIndex: 1,
            timestamp: "2026-07-18T00:00:00.000Z",
            messages: [
              { role: "assistant", content: [{ type: "text", text: "durable final" }] },
            ],
            usage: { inputTokens: 2, outputTokens: 3 },
          },
        },
      ],
      hasMore: false,
    });
    const { controller } = makeController(f);

    const accepting = controller.beginTurn("response may be lost");
    await vi.waitFor(() => expect(f.conversation.send).toHaveBeenCalledOnce());
    f.emit.final({
      v: 1,
      conversationId: "conv-1",
      runId: "authority-run-final",
      commitRevision: 1,
      digest: `sha256:${"a".repeat(64)}`,
    });
    release();
    const accepted = await accepting;

    await expect(accepted.outcome).resolves.toMatchObject({
      result: {
        reason: "completed",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "durable final" }],
        },
        usage: { inputTokens: 2, outputTokens: 3 },
      },
    });
  });

  it("reconciles a replayed committed run even when its live final was missed", async () => {
    const f = makeFakes();
    f.conversation.send.mockImplementationOnce(
      async (_text: string, _id: string, turnId: string) => ({
        conversationId: "conv-1",
        sessionId: "conv-1",
        turnId,
        runId: "authority-run-replayed",
      }),
    );
    f.conversation.history.mockResolvedValue({
      runs: [
        {
          shardId: "shard-1",
          record: {
            runId: "authority-run-replayed",
            runIndex: 1,
            timestamp: "2026-07-18T00:00:00.000Z",
            messages: [
              { role: "assistant", content: [{ type: "text", text: "already committed" }] },
            ],
            usage: { inputTokens: 1, outputTokens: 2 },
          },
        },
      ],
      hasMore: false,
    });
    const { controller } = makeController(f);

    const accepted = await controller.beginTurn("retry after response loss");

    await expect(accepted.outcome).resolves.toMatchObject({
      result: {
        reason: "completed",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "already committed" }],
        },
      },
    });
  });

  it("retries final history after transient projection misses and link failure", async () => {
    const f = makeFakes();
    f.conversation.send.mockImplementationOnce(
      async (_text: string, _id: string, turnId: string) => ({
        conversationId: "conv-1",
        sessionId: "conv-1",
        turnId,
        runId: "authority-run-lagging-history",
      }),
    );
    f.conversation.history
      .mockRejectedValueOnce(new Error("projection unavailable"))
      .mockResolvedValueOnce({ runs: [], hasMore: false })
      .mockResolvedValueOnce({
        runs: [
          {
            shardId: "shard-1",
            record: {
              runId: "authority-run-lagging-history",
              runIndex: 1,
              timestamp: "2026-07-18T00:00:00.000Z",
              messages: [
                {
                  role: "assistant",
                  content: [{ type: "text", text: "projection caught up" }],
                },
              ],
              usage: { inputTokens: 1, outputTokens: 2 },
            },
          },
        ],
        hasMore: false,
      });
    const { controller } = makeController(f);

    const accepted = await controller.beginTurn("wait for projection");
    f.emit.final({
      v: 1,
      conversationId: "conv-1",
      runId: "authority-run-lagging-history",
      commitRevision: 1,
      digest: `sha256:${"b".repeat(64)}`,
    });

    await expect(accepted.outcome).resolves.toMatchObject({
      result: {
        reason: "completed",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "projection caught up" }],
        },
      },
    });
    expect(f.conversation.history).toHaveBeenCalledTimes(3);
  });

  it("consumes every paged status notice after reconnect", async () => {
    const f = makeFakes();
    f.conversation.send.mockImplementationOnce(
      async (_text: string, _id: string, turnId: string) => ({
        conversationId: "conv-1",
        sessionId: "conv-1",
        turnId,
        runId: "authority-run-status",
      }),
    );
    f.conversation.statusHistory
      .mockResolvedValueOnce({
        notices: [statusNotice("authority-run-status", 1, "running")],
        next: [
          {
            conversationId: "conv-1",
            runId: "authority-run-status",
            afterStatusRevision: 1,
          },
        ],
      })
      .mockResolvedValueOnce({
        notices: [statusNotice("authority-run-status", 2, "failed")],
        next: [],
      });
    const { controller } = makeController(f);
    const accepted = await controller.beginTurn("reconnect me");

    await controller.reattachActiveObserver();

    await expect(accepted.outcome).resolves.toMatchObject({
      result: { reason: "error", error: { name: "RunFailed" } },
    });
    expect(f.conversation.statusHistory).toHaveBeenCalledTimes(2);
  });

  it("sendTurn:等待该对话 complete 落定;意图先于 complete 到达、随 outcome 带出", async () => {
    const f = makeFakes();
    const { controller } = makeController(f);

    const turn = controller.sendTurn("帮我进写作场景");
    await Promise.resolve();
    const turnId = f.conversation.send.mock.calls[0]![2] as string;
    f.emit.intent({
      conversationId: "conv-1",
      turnId,
      intent: { kind: "enter", sceneId: "scene-1" },
      conflict: { kindsSeen: ["exit", "enter"] },
    });
    f.emit.complete({
      conversationId: "conv-1",
      sessionId: "conv-1",
      turnId,
      result: { reason: "completed" },
    });

    const outcome = await turn;
    expect(outcome.result.reason).toBe("completed");
    expect(outcome.postTurnControl).toEqual({
      intent: { kind: "enter", sceneId: "scene-1" },
      conflict: { kindsSeen: ["exit", "enter"] },
    });
    expect(f.conversation.send).toHaveBeenCalledWith(
      "帮我进写作场景",
      "conv-1",
      turnId,
    );
  });

  it("beginTurn:send 接受后返回 turn 边界;outcome 仍等待 complete 落定", async () => {
    const f = makeFakes();
    const { controller } = makeController(f);
    const onAccepted = vi.fn();

    const acceptedTurn = await controller.beginTurn("queued turn", {
      onAccepted,
    });
    const turnId = f.conversation.send.mock.calls[0]![2] as string;
    let settled = false;
    void acceptedTurn.outcome.then(() => {
      settled = true;
    });

    expect(acceptedTurn).toMatchObject({
      conversationId: "conv-1",
      turnId,
    });
    expect(onAccepted).toHaveBeenCalledExactlyOnceWith({
      conversationId: "conv-1",
      turnId,
    });
    expect(settled).toBe(false);
    f.emit.complete({
      conversationId: "conv-1",
      sessionId: "conv-1",
      turnId,
      result: { reason: "completed" },
    });
    await expect(acceptedTurn.outcome).resolves.toMatchObject({
      result: { reason: "completed" },
    });
  });

  it("beginUserTurn:多视角 engage 透传给宿主 send", async () => {
    const f = makeFakes();
    const { controller } = makeController(f);

    const result = await controller.beginUserTurn("@ 审查方案", {
      engage: { kind: "perspectives", question: "审查方案" },
    });

    expect(result.kind).toBe("accepted");
    const turnId = f.conversation.send.mock.calls[0]![2] as string;
    expect(f.conversation.send).toHaveBeenCalledWith(
      "@ 审查方案",
      "conv-1",
      turnId,
      { engage: { kind: "perspectives", question: "审查方案" } },
    );
  });

  it.each([
    ["original-saved", true, "原任务已保存"],
    ["revision-saved", true, "准则修订已保存"],
    ["not-saved", false, "本次新输入未保存"],
    [undefined, false, "无法确认"],
    ["wrong-submission", false, "无法确认"],
    // T04：说明生成失败的原因并保留输入
    ["contract-failed", false, "推进准则生成失败：draft failed；输入已保留，可修改后重试。"],
    ["cancelled", true, undefined],
    ["accepted", true, undefined],
  ] as const)("旧输入结清消费当前提交事实：%s", async (disposition, committed, notice) => {
    const f = makeFakes();
    const { controller } = makeController(f);
    const draft = { commit: vi.fn(), reject: vi.fn() };
    const submission = createUserSubmission(draft);
    f.conversation.send.mockImplementationOnce(async (_text, _id, turnId) => ({
      conversationId: "conv-1", sessionId: "conv-1", turnId: "turn-original",
      ...(disposition === "accepted" ? { turnId } : {
        status: disposition === "contract-failed" || disposition === "cancelled" ? disposition : "awaiting-rubric-confirmation",
        advancementSessionId: "adv-1", rubricDraftId: "draft-1", rubricDraft: rubricDraft("turn-original"),
        error: { message: "draft failed" },
        ...(disposition ? { submission: {
          turnId: disposition === "wrong-submission" ? "previous-submission" : turnId,
          disposition: disposition === "wrong-submission" ? "original-saved" : disposition,
        } } : {}),
      }),
    }));
    const result = await controller.beginUserTurn("本次文字", { onAccepted: submission.accept });
    const message = submission.settle(result);
    if (notice) expect(message).toContain(notice);
    else expect(message).toBeUndefined();
    expect(draft.commit).toHaveBeenCalledTimes(committed ? 1 : 0);
    expect(draft.reject).toHaveBeenCalledTimes(committed ? 0 : 1);
    // 结清带上同一份说明，输入框所在页面直接显示
    if (notice) expect((committed ? draft.commit : draft.reject).mock.calls[0]?.[0]).toBe(message);
    if (result.kind === "awaiting-rubric-confirmation") {
      expect(result.turnId).toBe("turn-original");
      expect(result.submission?.turnId).toBe(f.conversation.send.mock.calls[0]![2]);
      expect(result.submission?.turnId).not.toBe(result.turnId);
    }
    controller.dispose();
  });

  it('starts a fresh query for a fact emitted inside an older page consumer', async () => {
    const f = makeFakes(); let controller!: ConversationController;
    const consumed: string[] = [];
    const setup = makeController(f, vi.fn(), { onObservedInputs: turn => {
      consumed.push(turn.runId!);
      if (turn.runId === 'first') f.emit.status(statusNotice('during-consume', 1, 'failed'));
    } });
    controller = setup.controller;
    const input = (runId: string) => ({ runId, state: 'failed', message: { role: 'user', content: [{ type: 'text', text: runId }], inputIdentity: { id: runId, source: { kind: 'conversation', conversationId: 'origin' } } } });
    f.conversation.history.mockResolvedValueOnce({ runs: [], hasMore: false, inputsOutsideHistory: [input('first')] } as never)
      .mockResolvedValueOnce({ runs: [], hasMore: false, inputsOutsideHistory: [input('during-consume')] } as never);
    try {
      f.emit.status(statusNotice('first', 1, 'failed'));
      await vi.waitFor(() => expect(consumed).toEqual(['first', 'during-consume']));
      expect(f.conversation.history).toHaveBeenCalledTimes(2);
    } finally { controller.dispose(); }
  });

  it("uses a current control query and never opens historical bodies before a background abort", async () => {
    const f = makeFakes();
    f.conversation.history.mockRejectedValue(Error('History must not enter the control path'));
    f.conversation.controlTargets.mockResolvedValue({ targets: [{ runId: 'remote-running', state: 'running' }] });
    const { controller } = makeController(f);
    try {
      expect(await controller.abortBackgroundTask()).toBe(true);
      expect(f.conversation.controlTargets).toHaveBeenCalledExactlyOnceWith('conv-1');
      expect(f.conversation.history).not.toHaveBeenCalled();
      expect(f.conversation.abort).toHaveBeenCalledWith('conv-1', expect.stringMatching(/^cancel:/), 'remote-running');
    } finally { controller.dispose(); }
  });

  it('uses complete owner control targets when the bounded display page omits an active remote run', async () => {
    const f = makeFakes(), { controller } = makeController(f);
    f.conversation.controlTargets.mockResolvedValue({ targets: [{ runId: 'outside-display', state: 'running' }] });
    try {
      expect(await controller.abortBackgroundTask()).toBe(true);
      expect(f.conversation.abort).toHaveBeenCalledWith('conv-1', expect.stringMatching(/^cancel:/), 'outside-display');
      f.conversation.controlTargets.mockResolvedValue({ targets: [{ runId: 'one', state: 'queued' }, { runId: 'two', state: 'queued' }] });
      await expect(controller.abortBackgroundTask()).rejects.toThrow('多个待处理运行');
      expect(f.conversation.abort).toHaveBeenCalledOnce();
    } finally { controller.dispose(); }
  });

  it.each(["delta", "complete"] as const)("matching %s 先接纳，晚到 send 错误不恢复已交付草稿", async (kind) => {
    const f = makeFakes();
    const { controller } = makeController(f);
    const draft = { commit: vi.fn(), reject: vi.fn() };
    const submission = createUserSubmission(draft);
    f.conversation.send.mockImplementationOnce(async (_text, _id, turnId) => {
      const payload = { conversationId: "conv-1", turnId, delta: { type: "text_delta", text: "已受理" }, result: { reason: "completed" } };
      f.emit[kind](payload);
      f.emit[kind](payload);
      throw new Error("late response error");
    });
    if (kind === 'delta') {
      // Acceptance is not a known terminal result: do not create an unbounded
      // outcome wait after losing the receipt/run identity. The draft stays committed.
      const failure = await controller.beginUserTurn('本次文字', { onAccepted: submission.accept }).catch(error => error);
      expect(failure).toBeInstanceOf(AcceptedTurnOutcomeUnknownError);
      expect(failure.message).toContain('输入已接纳');
      expect(failure.message).toContain('最终结果未知');
      expect(failure.message).toContain('/resume conv-1');
      expect(failure.cause.message).toBe('late response error');
    } else {
      const result = await controller.beginUserTurn('本次文字', { onAccepted: submission.accept });
      if (result.kind !== 'accepted') throw Error('matching completion lost');
      await expect(result.turn.outcome).resolves.toMatchObject({ result: { reason: 'completed' } });
    }
    expect(f.conversation.send).toHaveBeenCalledOnce();
    submission.reject();
    expect(draft.commit).toHaveBeenCalledOnce();
    expect(draft.reject).not.toHaveBeenCalled();
    controller.dispose();
  });

  it("直接执行原任务的返回身份及响应前 Final 沿原 run 收敛", async () => {
    const f = makeFakes();
    const { controller } = makeController(f);
    f.conversation.history.mockResolvedValue({ runs: [{ shardId: "s", record: { type: "run", runId: "run-original", runIndex: 1, messages: [{ role: "assistant", content: [{ type: "text", text: "原任务完成" }] }] } }], hasMore: false } as never);
    f.conversation.send.mockImplementationOnce(async () => {
      f.emit.final({ v: 1, conversationId: "conv-1", runId: "run-original", commitRevision: 1, digest: "sha256:original" });
      return { conversationId: "conv-1", sessionId: "conv-1", turnId: "turn-original", runId: "run-original" };
    });
    const result = await controller.beginUserTurn("直接执行");
    if (result.kind !== "accepted") throw new Error("expected original execution");
    expect(result.turn.turnId).toBe("turn-original");
    expect(result.turn.turnId).not.toBe(f.conversation.send.mock.calls[0]![2]);
    await expect(result.turn.outcome).resolves.toMatchObject({ result: { reason: "completed" } });
    controller.dispose();
  });

  it.each([
    { name: "same-before", original: false, before: true, failed: false },
    { name: "original-before", original: true, before: true, failed: false },
    { name: "original-after", original: true, before: false, failed: false },
    { name: "original-before-error", original: true, before: true, failed: true },
  ])("执行身份落定后恰好下发中止并按回执结清：$name", async ({ original, before, failed }) => {
    const f = makeFakes();
    const { controller } = makeController(f);
    const response = Promise.withResolvers<void>();
    const abortResult = Promise.withResolvers<void>();
    f.conversation.send.mockImplementationOnce(async (_text, _id, turnId) => {
      await response.promise;
      return { conversationId: "conv-1", sessionId: "conv-1", turnId: original ? "turn-original" : turnId, runId: "run-original" };
    });
    f.conversation.abort.mockImplementationOnce(() => abortResult.promise);
    const starting = controller.beginUserTurn("直接执行");
    let aborting = before ? controller.abort() : undefined;
    if (before) expect(f.conversation.abort).not.toHaveBeenCalled();
    response.resolve();
    const result = await starting;
    if (result.kind !== "accepted") throw new Error("expected accepted execution");
    aborting ??= controller.abort();
    let settled = false;
    const cancellation = aborting.then(() => { settled = true; }, error => { settled = true; return error; });
    await Promise.resolve();
    expect(f.conversation.abort).toHaveBeenCalledExactlyOnceWith("conv-1", expect.stringMatching(/^cancel:/), "run-original");
    expect(settled).toBe(false);
    const error = new Error("synthetic abort failure");
    if (failed) abortResult.reject(error);
    else abortResult.resolve();
    expect(await cancellation).toBe(failed ? error : undefined);
    f.emit.complete({ conversationId: "conv-1", turnId: result.turn.turnId, result: { reason: "aborted" } });
    await result.turn.outcome;
    controller.dispose();
  });

  it.each(['prepared', 'referenced', 'confirm', 'direct'] as const)('retains completed %s execution when its receipt throws, without an acceptance callback', async kind => {
    const f = makeFakes(); const { controller } = makeController(f);
    const pending = { conversationId: 'conv-1', turnId: 'original', advancementSessionId: 'adv-1', rubricDraftId: 'draft-1', rubricDraft: rubricDraft('original'), kind: 'awaiting-rubric-confirmation' as const };
    const completeThenThrow = (_id: string, turnId: string): never => {
      f.emit.complete({ conversationId: 'conv-1', turnId, result: { reason: 'completed' } });
      throw Error('late receipt');
    };
    f.conversation.confirmAdvancement.mockImplementationOnce(async () => completeThenThrow('conv-1', advancementExecutionTurnId('original', 'advancement', 'draft-1')));
    f.conversation.cancelAdvancement.mockImplementationOnce(async () => completeThenThrow('conv-1', advancementExecutionTurnId('original', 'direct')));
    try {
      const result = kind === 'prepared' ? await controller.beginPreparedUserTurn(completeThenThrow)
        : kind === 'referenced' ? await controller.beginReferencedUserTurn(completeThenThrow)
          : kind === 'confirm' ? { kind: 'accepted', turn: await controller.confirmRubricContract(pending) }
            : await controller.cancelRubricContract(pending, { executeOriginal: true });
      if (!('turn' in result)) throw Error('execution evidence lost');
      await expect(result.turn.outcome).resolves.toMatchObject({ result: { reason: 'completed' } });
      expect(f.conversation.send).not.toHaveBeenCalled();
    } finally { controller.dispose(); }
  });

  it.each(['prepared', 'referenced', 'confirm', 'direct'] as const)('reports accepted but unknown %s outcome without waiting or resending', async kind => {
    const f = makeFakes(); const { controller } = makeController(f);
    const pending = { conversationId: 'conv-1', turnId: 'original', advancementSessionId: 'adv-1', rubricDraftId: 'draft-1', rubricDraft: rubricDraft('original'), kind: 'awaiting-rubric-confirmation' as const };
    const original = Error('lost receipt');
    const acceptedThenThrow = (_id: string, turnId: string): never => {
      f.emit.delta({ conversationId: 'conv-1', turnId, delta: { type: 'text_delta', text: 'accepted output' } });
      throw original;
    };
    f.conversation.confirmAdvancement.mockImplementationOnce(async () => acceptedThenThrow('conv-1', advancementExecutionTurnId('original', 'advancement', 'draft-1')));
    f.conversation.cancelAdvancement.mockImplementationOnce(async () => acceptedThenThrow('conv-1', advancementExecutionTurnId('original', 'direct')));
    try {
      const result = kind === 'prepared' ? controller.beginPreparedUserTurn(acceptedThenThrow)
        : kind === 'referenced' ? controller.beginReferencedUserTurn(acceptedThenThrow)
          : kind === 'confirm' ? controller.confirmRubricContract(pending)
            : controller.cancelRubricContract(pending, { executeOriginal: true });
      const failure = await result.catch(error => error);
      expect(failure).toBeInstanceOf(AcceptedTurnOutcomeUnknownError);
      expect(failure).toMatchObject({ conversationId: 'conv-1', cause: original });
      expect(failure.message).toContain('最终结果未知');
      expect(f.conversation.send).not.toHaveBeenCalled();
    } finally { controller.dispose(); }
  });

  it.each(['delta', 'complete'] as const)("其它 conversation 的同 turnId %s 不能接纳当前提交", async kind => {
    const f = makeFakes();
    const { controller } = makeController(f);
    const accepted = vi.fn();
    f.conversation.send.mockImplementationOnce(async (_text, _id, turnId) => {
      f.emit[kind]({ conversationId: "different", turnId, delta: { type: 'text_delta', text: 'not ours' }, result: { reason: "completed" } });
      expect(accepted).not.toHaveBeenCalled();
      throw new Error("not accepted");
    });
    const error = await controller.beginUserTurn("本次文字", { onAccepted: accepted }).catch(error => error);
    expect(error.message).toBe('not accepted');
    expect(error).not.toBeInstanceOf(AcceptedTurnOutcomeUnknownError);
    expect(accepted).not.toHaveBeenCalled();
    controller.dispose();
  });

  it("beginUserTurn:Rubric 待确认是控制面结果,不等待 complete", async () => {
    const f = makeFakes();
    const onAccepted = vi.fn();
    f.conversation.send.mockImplementationOnce(
      async (_text: string, _id: string, turnId: string) => ({
        conversationId: "conv-1",
        sessionId: "conv-1",
        turnId,
        status: "awaiting-rubric-confirmation",
        advancementSessionId: "adv-1",
        rubricDraftId: "draft-1",
        rubricDraft: rubricDraft(turnId),
      }),
    );
    const { controller } = makeController(f);

    const result = await controller.beginUserTurn("审查开发结果", {
      onAccepted,
    });

    expect(result).toMatchObject({
      kind: "awaiting-rubric-confirmation",
      conversationId: "conv-1",
      advancementSessionId: "adv-1",
      rubricDraftId: "draft-1",
    });
    expect(onAccepted).not.toHaveBeenCalled();
  });

  it.each(["kept", "supplemented"] as const)("beginUserTurn:提议阶段的输入（%s）是已结算提交,不挂运行等待", async (disposition) => {
    const f = makeFakes();
    f.conversation.send.mockImplementationOnce(
      async (_text: string, _id: string, turnId: string) => ({
        conversationId: "conv-1",
        sessionId: "conv-1",
        turnId,
        status: "advancement-proposal",
        advancementSessionId: "adv-1",
        disposition,
        message: "宿主给出的推进文案",
      }),
    );
    const { controller } = makeController(f);

    const result = await controller.beginUserTurn("进度怎么样了？");

    expect(result).toMatchObject({
      kind: "submission-settled",
      conversationId: "conv-1",
      submission: { disposition: disposition === "supplemented" ? "revision-saved" : "not-saved" },
      message: "宿主给出的推进文案",
    });
    expect((controller as unknown as { turnOutcomes: Map<string, unknown> }).turnOutcomes.size).toBe(0);
    controller.dispose();
  });

  it("beginUserTurn:Rubric 草案失败是受控结果,不等待 complete", async () => {
    const f = makeFakes();
    f.conversation.send.mockImplementationOnce(
      async (_text: string, _id: string, turnId: string) => ({
        conversationId: "conv-1",
        sessionId: "conv-1",
        turnId,
        status: "contract-failed",
        error: { message: "草案生成失败" },
      }),
    );
    const { controller } = makeController(f);

    await expect(controller.beginUserTurn("审查开发结果")).resolves.toEqual(
      expect.objectContaining({
        kind: "contract-failed",
        error: { message: "草案生成失败" },
      }),
    );
  });

  it("confirmRubricContract:确认后用派生执行身份等待执行 complete", async () => {
    const f = makeFakes();
    const { controller } = makeController(f);
    const onAccepted = vi.fn();
    const pending = {
      kind: "awaiting-rubric-confirmation" as const,
      conversationId: "conv-1",
      turnId: "turn-rubric",
      advancementSessionId: "adv-1",
      rubricDraftId: "draft-1",
      rubricDraft: rubricDraft("turn-rubric"),
    };
    const executionTurnId = advancementExecutionTurnId("turn-rubric", "advancement", "draft-1");
    f.conversation.confirmAdvancement.mockResolvedValueOnce({
      conversationId: "conv-1",
      sessionId: "conv-1",
      turnId: executionTurnId,
      status: "confirmed",
      advancementSessionId: "adv-1",
      runStatus: "immediate",
      rubricPublicationMessage: "已用于本任务，连接值班设备后保存",
    });

    const acceptedTurn = await controller.confirmRubricContract(pending, {
      onAccepted,
    });
    let settled = false;
    void acceptedTurn.outcome.then(() => {
      settled = true;
    });

    // 携带发起端所见草案版本——宿主据此拒绝「确认到没看过的修订」
    expect(f.conversation.confirmAdvancement).toHaveBeenCalledWith(
      "conv-1",
      "adv-1",
      "draft-1",
      undefined,
    );
    expect(onAccepted).toHaveBeenCalledExactlyOnceWith({
      conversationId: "conv-1",
      turnId: executionTurnId,
    });
    expect(settled).toBe(false);
    expect(acceptedTurn.rubricPublicationMessage).toBe(
      "已用于本任务，连接值班设备后保存",
    );

    f.emit.complete({
      conversationId: "conv-1",
      sessionId: "conv-1",
      turnId: executionTurnId,
      result: { reason: "completed" },
    });
    await expect(acceptedTurn.outcome).resolves.toMatchObject({
      result: { reason: "completed" },
    });
  });

  it("cancelRubricContract:降级直接执行时用派生执行身份等待 complete", async () => {
    const f = makeFakes();
    const { controller } = makeController(f);
    const pending = {
      kind: "awaiting-rubric-confirmation" as const,
      conversationId: "conv-1",
      turnId: "turn-rubric",
      advancementSessionId: "adv-1",
      rubricDraftId: "draft-1",
      rubricDraft: rubricDraft("turn-rubric"),
    };
    const executionTurnId = advancementExecutionTurnId("turn-rubric", "direct");
    f.conversation.cancelAdvancement.mockResolvedValueOnce({
      conversationId: "conv-1",
      sessionId: "conv-1",
      turnId: executionTurnId,
      status: "direct-execution",
      advancementSessionId: "adv-1",
      runStatus: "immediate",
    });

    const result = await controller.cancelRubricContract(pending, {
      executeOriginal: true,
    });

    expect(f.conversation.cancelAdvancement).toHaveBeenCalledWith(
      "conv-1",
      "adv-1",
      { executeOriginal: true, rubricDraftId: pending.rubricDraftId },
    );
    expect(result.kind).toBe("direct-execution");
    if (result.kind !== "direct-execution") throw new Error("unexpected result");
    f.emit.complete({
      conversationId: "conv-1",
      sessionId: "conv-1",
      turnId: executionTurnId,
      result: { reason: "completed" },
    });
    await expect(result.turn.outcome).resolves.toMatchObject({
      result: { reason: "completed" },
    });
  });

  it("reviseRubricContract:按用户反馈取得新版待确认草案", async () => {
    const f = makeFakes();
    const { controller } = makeController(f);
    const pending = {
      kind: "awaiting-rubric-confirmation" as const,
      conversationId: "conv-1",
      turnId: "turn-rubric",
      advancementSessionId: "adv-1",
      rubricDraftId: "draft-1",
      rubricDraft: rubricDraft("turn-rubric"),
    };

    const revised = await controller.reviseRubricContract(
      pending,
      "请增加文档验收",
    );

    expect(f.conversation.reviseAdvancement).toHaveBeenCalledWith(
      "conv-1",
      "adv-1",
      "请增加文档验收",
    );
    expect(revised).toMatchObject({
      kind: "awaiting-rubric-confirmation",
      turnId: "turn-rubric",
      rubricDraftId: "draft-revised",
      rubricDraft: { title: "修订后的推进准则" },
    });
  });

  it("reviseRubricContract:拒绝服务端返回不匹配的原始 turn", async () => {
    const f = makeFakes();
    f.conversation.reviseAdvancement.mockResolvedValueOnce({
      conversationId: "conv-1",
      sessionId: "conv-1",
      status: "revised",
      advancementSessionId: "adv-1",
      rubricDraftId: "draft-revised",
      rubricDraft: {
        ...rubricDraft("turn-other"),
        draftId: "draft-revised",
      },
    });
    const { controller } = makeController(f);

    await expect(
      controller.reviseRubricContract(
        {
          kind: "awaiting-rubric-confirmation",
          conversationId: "conv-1",
          turnId: "turn-rubric",
          advancementSessionId: "adv-1",
          rubricDraftId: "draft-1",
          rubricDraft: rubricDraft("turn-rubric"),
        },
        "请增加文档验收",
      ),
    ).rejects.toThrow("unexpected turnId");
  });

  it("beginTurn:本地 delta 早于 send 响应时先触发 accepted 再交给渲染", async () => {
    const f = makeFakes();
    let releaseSend = () => {
      throw new Error("send 未开始");
    };
    f.conversation.send.mockImplementationOnce(
      async (_text: string, _id: string, turnId: string) => {
        await new Promise<void>((resolve) => {
          releaseSend = resolve;
        });
        return {
          conversationId: "conv-1",
          sessionId: "conv-1",
          turnId,
        };
      },
    );
    const order: string[] = [];
    const onAccepted = vi.fn(() => {
      order.push("accepted");
    });
    const onYield = vi.fn(() => {
      order.push("yield");
    });
    const { controller } = makeController(f, onYield);

    const acceptedPromise = controller.beginTurn("queued turn", { onAccepted });
    await Promise.resolve();
    const turnId = f.conversation.send.mock.calls[0]![2] as string;
    const frame: AgentYield = { type: "text_delta", text: "hi" };
    f.emit.delta({
      conversationId: "conv-1",
      turnId,
      delta: frame,
    });

    expect(order).toEqual(["accepted", "yield"]);
    expect(onAccepted).toHaveBeenCalledExactlyOnceWith({
      conversationId: "conv-1",
      turnId,
    });
    expect(onYield).toHaveBeenCalledWith(frame, expect.objectContaining({ kind: "delta", conversationId: "conv-1", notification: expect.objectContaining({ delta: frame }) }));

    releaseSend();
    const acceptedTurn = await acceptedPromise;
    expect(acceptedTurn.turnId).toBe(turnId);
    f.emit.complete({
      conversationId: "conv-1",
      sessionId: "conv-1",
      turnId,
      result: { reason: "completed" },
    });
    await expect(acceptedTurn.outcome).resolves.toMatchObject({
      result: { reason: "completed" },
    });
    expect(onAccepted).toHaveBeenCalledTimes(1);
  });

  it("sendTurn:同一对话的其它 turn complete 不会误唤醒本地等待", async () => {
    const f = makeFakes();
    const { controller } = makeController(f);

    const turn = controller.sendTurn("queued turn");
    await Promise.resolve();
    const turnId = f.conversation.send.mock.calls[0]![2] as string;
    let settled = false;
    void turn.then(() => {
      settled = true;
    });

    f.emit.complete({
      conversationId: "conv-1",
      sessionId: "conv-1",
      turnId: "turn_previous",
      result: { reason: "completed" },
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    f.emit.complete({
      conversationId: "conv-1",
      sessionId: "conv-1",
      turnId,
      result: { reason: "completed" },
    });
    await expect(turn).resolves.toMatchObject({
      result: { reason: "completed" },
    });
  });

  it("send 失败(BUSY 等):waiter 撤除并原样抛出", async () => {
    const f = makeFakes();
    f.conversation.send.mockRejectedValueOnce(new Error("BUSY"));
    const { controller } = makeController(f);

    await expect(controller.sendTurn("hi")).rejects.toThrow("BUSY");
    // 后续 complete 不该 resolve 任何东西(waiter 已撤)——不抛即可
    f.emit.complete({
      conversationId: "conv-1",
      turnId: "turn-ignored",
      result: { reason: "completed" },
    });
  });

  it("主通道按当前对话过滤喂 onYield;旁观其它对话的帧不进渲染", () => {
    const f = makeFakes();
    const onYield = vi.fn();
    makeController(f, onYield);

    const frame: AgentYield = { type: "text_delta", text: "hi" };
    f.emit.delta({
      conversationId: "conv-1",
      turnId: "turn-observed",
      delta: frame,
    });
    f.emit.delta({
      conversationId: "conv-other",
      turnId: "turn-other",
      delta: frame,
    });

    expect(onYield).toHaveBeenCalledTimes(1);
    expect(onYield).toHaveBeenCalledWith(frame, expect.objectContaining({ kind: "delta", conversationId: "conv-1", notification: expect.objectContaining({ delta: frame }) }));
  });

  it("activity 只通知非当前对话,不进入主渲染", () => {
    const f = makeFakes();
    const onYield = vi.fn();
    const onActivity = vi.fn();
    makeController(f, onYield, { onActivity });

    f.emit.activity({
      conversationId: "conv-1",
      source: "feishu",
      lastActiveAt: "2026-01-01T00:00:00.000Z",
      unreadHint: true,
      listInvalidated: true,
    });
    f.emit.activity({
      conversationId: "conv-other",
      source: "feishu",
      lastActiveAt: "2026-01-01T00:00:00.000Z",
      unreadHint: true,
      listInvalidated: true,
    });

    expect(onYield).not.toHaveBeenCalled();
    expect(onActivity).toHaveBeenCalledTimes(1);
    expect(onActivity).toHaveBeenCalledWith({
      conversationId: "conv-other",
      source: "feishu",
      lastActiveAt: "2026-01-01T00:00:00.000Z",
      unreadHint: true,
      listInvalidated: true,
    });
  });

  it("同一当前对话的非本地 turn 会标记为旁观 turn", () => {
    const f = makeFakes();
    const onYield = vi.fn();
    const onObservedTurnDelta = vi.fn();
    const onObservedTurnComplete = vi.fn();
    makeController(f, onYield, {
      onObservedTurnDelta,
      onObservedTurnComplete,
    });

    const frame: AgentYield = { type: "text_delta", text: "remote" };
    f.emit.delta({
      conversationId: "conv-1",
      turnId: "turn-remote",
      delta: frame,
    });
    f.emit.complete({
      conversationId: "conv-1",
      sessionId: "conv-1",
      turnId: "turn-remote",
      result: { reason: "completed" },
    });

    expect(onYield).toHaveBeenCalledWith(frame, expect.objectContaining({ kind: "delta", conversationId: "conv-1", notification: expect.objectContaining({ delta: frame }) }));
    expect(onObservedTurnDelta).toHaveBeenCalledWith({
      conversationId: "conv-1",
      turnId: "turn-remote",
    });
    expect(onObservedTurnComplete).toHaveBeenCalledWith({
      conversationId: "conv-1",
      turnId: "turn-remote",
    });
  });

  it("本地 turn 不触发旁观 turn 通知", async () => {
    const f = makeFakes();
    const onObservedTurnDelta = vi.fn();
    const onObservedTurnComplete = vi.fn();
    const { controller } = makeController(f, vi.fn(), {
      onObservedTurnDelta,
      onObservedTurnComplete,
    });

    const turn = controller.sendTurn("local turn");
    await Promise.resolve();
    const turnId = f.conversation.send.mock.calls[0]![2] as string;

    f.emit.delta({
      conversationId: "conv-1",
      turnId,
      delta: { type: "text_delta", text: "own" },
    });
    f.emit.complete({
      conversationId: "conv-1",
      sessionId: "conv-1",
      turnId,
      result: { reason: "completed" },
    });

    await turn;
    expect(onObservedTurnDelta).not.toHaveBeenCalled();
    expect(onObservedTurnComplete).not.toHaveBeenCalled();
  });

  it("sendTurn:本地等待期间只渲染本 turn 的 delta,不混入同对话上一轮输出", async () => {
    const f = makeFakes();
    const onYield = vi.fn();
    const { controller } = makeController(f, onYield);

    const turn = controller.sendTurn("queued turn");
    await Promise.resolve();
    const turnId = f.conversation.send.mock.calls[0]![2] as string;
    const previousFrame: AgentYield = { type: "text_delta", text: "old" };
    const ownFrame: AgentYield = { type: "text_delta", text: "own" };

    f.emit.delta({
      conversationId: "conv-1",
      turnId: "turn_previous",
      delta: previousFrame,
    });
    f.emit.delta({ conversationId: "conv-1", turnId, delta: ownFrame });
    f.emit.complete({
      conversationId: "conv-1",
      sessionId: "conv-1",
      turnId,
      result: { reason: "completed" },
    });

    await turn;
    expect(onYield).toHaveBeenCalledTimes(1);
    expect(onYield).toHaveBeenCalledWith(ownFrame, expect.objectContaining({ kind: "delta", conversationId: "conv-1", notification: expect.objectContaining({ delta: ownFrame }) }));
  });

  it("enterScene 切指针到场景对话(模式由全域键派生);exitScene 经宿主确认后切回 main 目标", async () => {
    const f = makeFakes();
    const { controller } = makeController(f);

    const entered = await controller.enterScene("scene-1");
    expect(entered.active.conversationId).toBe("ws:scene-1:conv-9");
    expect(entered.active.mode).toEqual({
      kind: "workscene",
      sceneId: "scene-1",
      sceneName: "写作场景",
    });
    expect(controller.current).toBe(entered.active);

    const exited = await controller.exitScene(initial);
    expect(exited).toEqual({ kind: "returned", active: initial });
    expect(f.conversation.resumeIfExists).toHaveBeenCalledWith("conv-1");
    expect(f.workscene.exit).toHaveBeenCalledWith(
      "scene-1",
      "ws:scene-1:conv-9",
    );
    expect(controller.current).toEqual(initial);
  });

  it("setCurrentSceneWorkdirAndReenter:撤 observer 后落盘并按新工作区重进", async () => {
    const f = makeFakes();
    const { controller } = makeController(f);

    await controller.start();
    await controller.enterScene("scene-1");
    f.conversation.unsubscribe.mockClear();
    f.conversation.subscribe.mockClear();

    const result = await controller.setCurrentSceneWorkdirAndReenter(
      "scene-1",
      { deviceId: "device-a", bindingRef: "binding-a" },
    );

    expect(result.kind).toBe("reentered");
    expect(f.conversation.unsubscribe).toHaveBeenCalledWith("ws:scene-1:conv-9");
    expect(f.workscene.setWorkdir).toHaveBeenCalledWith(
      "scene-1",
      { deviceId: "device-a", bindingRef: "binding-a" },
    );
    expect(f.workscene.enter).toHaveBeenLastCalledWith("scene-1");
    expect(controller.current.mode).toEqual({
      kind: "workscene",
      sceneId: "scene-1",
      sceneName: "写作场景",
    });
  });

  it("setCurrentSceneWorkdirAndReenter:setWorkdir 失败时重挂原 observer，不切指针", async () => {
    const f = makeFakes();
    const { controller } = makeController(f);

    await controller.start();
    await controller.enterScene("scene-1");
    f.workscene.setWorkdir.mockRejectedValueOnce(new Error("BUSY"));
    f.conversation.unsubscribe.mockClear();
    f.conversation.subscribe.mockClear();

    const result = await controller.setCurrentSceneWorkdirAndReenter(
      "scene-1",
      null,
    );

    expect(result.kind).toBe("set-failed");
    expect(f.conversation.unsubscribe).toHaveBeenCalledWith("ws:scene-1:conv-9");
    expect(f.conversation.subscribe).toHaveBeenCalledWith("ws:scene-1:conv-9", 0);
    expect(controller.current.conversationId).toBe("ws:scene-1:conv-9");
  });

  it("setCurrentSceneWorkdirAndReenter:场景并发删除时不重挂旧 observer，交给接入面回主对话", async () => {
    const f = makeFakes();
    const { controller } = makeController(f);

    await controller.start();
    await controller.enterScene("scene-1");
    f.workscene.setWorkdir.mockRejectedValueOnce(
      new RpcClientError(RPC_ERROR_CODES.NOT_FOUND, "Workscene not found"),
    );
    f.conversation.unsubscribe.mockClear();
    f.conversation.subscribe.mockClear();

    const result = await controller.setCurrentSceneWorkdirAndReenter(
      "scene-1",
      { deviceId: "device-a", bindingRef: "binding-a" },
    );

    expect(result.kind).toBe("scene-missing");
    expect(f.conversation.unsubscribe).toHaveBeenCalledWith("ws:scene-1:conv-9");
    expect(f.conversation.subscribe).not.toHaveBeenCalled();
    expect(controller.current.conversationId).toBe("ws:scene-1:conv-9");
  });

  it("exitScene:进场前主对话已被其它接入面删除时,跳过 stale 候选并回退到宿主最新 main 对话", async () => {
    const f = makeFakes();
    f.conversation.resumeIfExists
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);
    f.conversation.list.mockResolvedValueOnce([
      {
        conversationId: "conv-stale",
        name: "刚被删的主对话",
        createdAt: "2026-01-01T00:00:00.000Z",
        lastActiveAt: "2026-01-03T00:00:00.000Z",
        active: false,
        busy: false,
        observerCount: 0,
        pendingCount: 0,
      },
      {
        conversationId: "ws:scene-2:conv-scene",
        name: "另一个工作场景",
        createdAt: "2026-01-01T00:00:00.000Z",
        lastActiveAt: "2026-01-02T12:00:00.000Z",
        active: false,
        busy: false,
        observerCount: 0,
        pendingCount: 0,
      },
      {
        conversationId: "conv-latest",
        name: "最近主对话",
        createdAt: "2026-01-01T00:00:00.000Z",
        lastActiveAt: "2026-01-02T00:00:00.000Z",
        active: false,
        busy: false,
        observerCount: 0,
        pendingCount: 0,
      },
    ]);
    const { controller } = makeController(f);

    await controller.enterScene("scene-1");
    const exited = await controller.exitScene(initial);

    expect(exited.kind).toBe("fallback-latest");
    expect(controller.current).toEqual({
      conversationId: "conv-latest",
      name: "名-conv-latest",
      mode: { kind: "main" },
    });
    expect(f.conversation.resumeIfExists).toHaveBeenCalledWith("conv-stale");
    expect(f.conversation.resumeIfExists).not.toHaveBeenCalledWith(
      "ws:scene-2:conv-scene",
    );
    expect(f.conversation.resumeIfExists).toHaveBeenCalledWith("conv-latest");
    expect(f.conversation.resume).toHaveBeenCalledWith("conv-latest");
    expect(f.conversation.subscribe).toHaveBeenCalledWith("conv-latest", 0);
  });

  it("exitScene:无可用 main 对话时新建一个,不保留悬挂返回指针", async () => {
    const f = makeFakes();
    f.conversation.resumeIfExists.mockResolvedValueOnce(null);
    f.conversation.list.mockResolvedValueOnce([]);
    const { controller } = makeController(f);

    await controller.enterScene("scene-1");
    const exited = await controller.exitScene(initial);

    expect(exited.kind).toBe("fallback-new");
    expect(controller.current).toEqual({
      conversationId: "conv-new",
      name: "conv-new",
      mode: { kind: "main" },
    });
    expect(f.conversation.newConversation).toHaveBeenCalled();
    expect(f.conversation.subscribe).toHaveBeenCalledWith("conv-new", 0);
  });

  it("isWatching 在切换型 RPC 期间放行目标对话，完成后收敛回当前对话", async () => {
    const f = makeFakes();
    const { controller } = makeController(f);
    expect(controller.isWatching("conv-1")).toBe(true);
    expect(controller.isWatching("conv-2")).toBe(false);

    // resume 期间：恢复事件的通知帧先于 RPC 响应到达，目标对话必须放行
    let observedDuringSwitch: boolean | undefined;
    f.conversation.resume.mockImplementationOnce(async (id: string) => {
      observedDuringSwitch = controller.isWatching(id);
      return { conversationId: id, name: `名-${id}`, mode: { kind: "main" } };
    });
    await controller.resume("conv-2");
    expect(observedDuringSwitch).toBe(true);
    expect(controller.isWatching("conv-2")).toBe(true); // 已是 current
    expect(controller.isWatching("conv-1")).toBe(false); // 切换窗口已关闭

    // enterScene 期间：目标 id 由宿主决定，按场景全域键前缀放行
    let scenePrefixWatched: boolean | undefined;
    f.workscene.enter.mockImplementationOnce(async (sceneId: string) => {
      scenePrefixWatched = controller.isWatching(`ws:${sceneId}:conv_main`);
      return {
        conversationId: `ws:${sceneId}:conv_main`,
        scene: { sceneId, name: "场景", createdAt: "t", lastActiveAt: "t" },
      };
    });
    await controller.enterScene("scene-9");
    expect(scenePrefixWatched).toBe(true);

    // 切换失败也要收敛：finally 清除切换窗口
    f.conversation.resume.mockRejectedValueOnce(new Error("down"));
    await expect(controller.resume("conv-ghost")).rejects.toThrow("down");
    expect(controller.isWatching("conv-ghost")).toBe(false);

    // exitScene 期间：窗口收敛到当次精确目标，不按整个 main 域放行
    let exitTargetWatched: boolean | undefined;
    let exitOtherMainWatched: boolean | undefined;
    f.conversation.resumeIfExists.mockImplementationOnce(async (id: string) => {
      exitTargetWatched = controller.isWatching(id);
      exitOtherMainWatched = controller.isWatching("conv-unrelated-main");
      return { conversationId: id, name: `名-${id}`, mode: { kind: "main" } };
    });
    const exited = await controller.exitScene({
      conversationId: "conv-2",
      name: "名-conv-2",
      mode: { kind: "main" },
    });
    expect(exited.kind).toBe("returned");
    expect(exitTargetWatched).toBe(true);
    expect(exitOtherMainWatched).toBe(false);
  });

  it("resume / newConversation 移动指针并返回新身份", async () => {
    const f = makeFakes();
    const { controller } = makeController(f);

    const resumed = await controller.resume("conv-2");
    expect(resumed.active.name).toBe("名-conv-2");
    expect(controller.current.conversationId).toBe("conv-2");

    const created = await controller.newConversation();
    expect(created.conversationId).toBe("conv-new");
    expect(controller.current.mode).toEqual({ kind: "main" });
  });

  it("applySessionChanged 只响应当前对话的 renamed / cleared / deleted", () => {
    const f = makeFakes();
    const { controller } = makeController(f);

    expect(
      controller.applySessionChanged({
        conversationId: "conv-other",
        change: "deleted",
      }),
    ).toEqual({ kind: "ignored" });
    expect(
      controller.applySessionChanged({
        conversationId: "conv-1",
        change: "taskList",
        taskList: null,
      }),
    ).toEqual({ kind: "ignored" });

    expect(
      controller.applySessionChanged({
        conversationId: "conv-1",
        change: "renamed",
        name: "新名字",
      }),
    ).toEqual({ kind: "renamed", name: "新名字" });
    expect(controller.current.name).toBe("新名字");

    expect(
      controller.applySessionChanged({
        conversationId: "conv-1",
        change: "cleared",
      }),
    ).toEqual({ kind: "cleared" });
    expect(
      controller.applySessionChanged({
        conversationId: "conv-1",
        change: "deleted",
      }),
    ).toEqual({ kind: "deleted" });
  });
});


it.each(["confirm", "direct", "confirm-save"] as const)("preserves Ctrl+C through %s receipt budget, changed action and manual recovery", async kind => {
  const transport = makeFakeHostLink(), f = makeFakes();
  let ready = false, submitted = "", mutationCount = 0;
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const facade = new RpcConversationFacade(transport.link);
  const controller = new ConversationController({ conversation: facade, workscene: f.workscene as unknown as RpcWorksceneFacade, onYield: () => {} }, initial);
  const pending = { kind: "awaiting-rubric-confirmation" as const, conversationId: "conv-1", turnId: "original-turn", advancementSessionId: "adv-1", rubricDraftId: "draft-1", rubricDraft: rubricDraft("original-turn") };
  // 宿主按原始输入派生执行身份：确认带被确认的草案，降级只看原始输入
  const executionTurnId = kind === "direct" ? advancementExecutionTurnId("original-turn", "direct") : advancementExecutionTurnId("original-turn", "advancement", "draft-1");
  transport.setResponder(async (method, raw: any) => {
    if (method === "session.advancementConfirm" || method === "session.advancementCancel") {
      mutationCount++; submitted = raw.submissionId; entered.resolve(); await release.promise; throw new RpcClientClosedError();
    }
    if (method === "session.inputReceipt") {
      expect(raw.turnId).toBe(submitted);
      if (!ready) throw new RpcClientClosedError();
      return { status: "settled", conversationId: "conv-1", turnId: submitted, result: { conversationId: "conv-1", sessionId: "conv-1", turnId: executionTurnId, runId: "original-run" } };
    }
    return {};
  });
  const execute = () => kind === "direct" ? controller.cancelRubricContract(pending, { executeOriginal: true }) : controller.confirmRubricContract(pending);
  try {
    const first = execute(); const failed = expect(first).rejects.toBeInstanceOf(PendingInputReceiptError);
    await entered.promise;
    let cancelled = false;
    const cancellation = controller.abort().then(() => { cancelled = true; });
    release.resolve(); await failed;
    expect(cancelled).toBe(false);
    ready = true;
    const changed = kind === "direct" ? controller.confirmRubricContract(pending)
      : kind === "confirm-save" ? controller.confirmRubricContract(pending, { rubricPersistence: { kind: "save-new" } })
      : controller.cancelRubricContract(pending, { executeOriginal: true });
    await expect(changed).rejects.toBeInstanceOf(PendingInputReceiptError);
    expect(cancelled).toBe(false);
    expect(mutationCount).toBe(1);
    // 被拒的另一项操作不留等待，本地运行指针仍是待核对操作的执行身份
    const internals = controller as unknown as { turnOutcomes: Map<string, unknown>; localTurnsByConversation: Map<string, string> };
    expect([...internals.turnOutcomes.keys()]).toEqual([executionTurnId]);
    expect(internals.localTurnsByConversation.get("conv-1")).toBe(executionTurnId);
    const recovered = await controller.reconcileRubricSubmission({ ...pending, rubricDraftId: "draft-refreshed" });
    expect(recovered?.kind).toBe("accepted");
    if (recovered?.kind === "accepted") expect(recovered.turn.turnId).toBe(executionTurnId);
    await cancellation;
    expect(mutationCount).toBe(1);
    const aborts = transport.requests.filter(item => item.method === "session.abort");
    expect(aborts).toHaveLength(1);
    expect(aborts[0]?.params).toMatchObject({ conversationId: "conv-1", runId: "original-run" });
    expect(cancelled).toBe(true);
  } finally { controller.dispose(); }
});


it("reconciles a lost revision receipt after the page has loaded the new draft", async () => {
  const transport = makeFakeHostLink(), f = makeFakes(), facade = new RpcConversationFacade(transport.link);
  const controller = new ConversationController({ conversation: facade, workscene: f.workscene as unknown as RpcWorksceneFacade, onYield: () => {} }, initial);
  let ready = false, submission = "", mutations = 0;
  const revised = { ...rubricDraft("original-turn"), draftId: "draft-new", userGoal: "large goal ".repeat(40000) };
  transport.setResponder(async (method, raw: any) => {
    if (method === "session.advancementRevise") { mutations++; submission = raw.submissionId; expect(raw.rubricDraftId).toBe("draft-old"); throw new RpcClientClosedError(); }
    if (method === "session.inputReceipt") {
      expect(raw.turnId).toBe(submission);
      if (!ready) throw new RpcClientClosedError();
      return { status: "settled", conversationId: "conv-1", turnId: submission, result: {
        status: "awaiting-rubric-confirmation", conversationId: "conv-1", sessionId: "conv-1", turnId: "original-turn",
        advancementSessionId: "adv-1", rubricDraftId: "draft-new", rubricDraft: revised,
      } };
    }
    return {};
  });
  try {
    await expect(facade.reviseAdvancement("conv-1", "adv-1", "feedback", "draft-old")).rejects.toBeInstanceOf(PendingInputReceiptError);
    const displayed = { kind: "awaiting-rubric-confirmation" as const, conversationId: "conv-1", turnId: "original-turn", advancementSessionId: "adv-1", rubricDraftId: "draft-new", rubricDraft: revised };
    await expect(controller.reconcileRubricSubmission(displayed)).rejects.toBeInstanceOf(PendingInputReceiptError);
    expect(facade.hasPendingAdvancement("conv-1")).toBe(true);
    ready = true;
    await expect(controller.reconcileRubricSubmission(displayed)).resolves.toMatchObject({ kind: "awaiting-rubric-confirmation", rubricDraftId: "draft-new" });
    expect(facade.hasPendingAdvancement("conv-1")).toBe(false); expect(mutations).toBe(1);
    expect((controller as unknown as { turnOutcomes: Map<string, unknown> }).turnOutcomes.size).toBe(0);
  } finally { controller.dispose(); }
});

describe('run lifecycle projection under paged recovery', () => {
  const NOW_AT = '2026-11-06T00:00:00.000Z';
  const point = (lsn: number) => ({ logId: 'lifecycle', lsn, frameEndOffset: lsn, prefixDigest: 'synthetic' });
  const statusFact = (runId: string, state: string, statusRevision: number, extra: Record<string, unknown> = {}) => ({ kind: 'status' as const,
    notice: { v: 1, ref: { execution: 'conversation', conversationId: 'conv-1', runId, ownerEpoch: 1 }, state, statusRevision, actions: [], at: NOW_AT, ...extra },
    communication: false });
  const page = (conversationId: string, facts: unknown[]) => ({ facts, cursor: { conversationId, ownerEpoch: 1, clearedThroughLsn: 0, baseItem: 0, upper: point(1), after: point(1), item: 0 }, hasMore: false, reset: false });
  const pause = () => new Promise(resolve => setTimeout(resolve, 60));
  const subject = (controller: ConversationController) =>
    presentRunActivity({ conversationId: controller.current.conversationId, lifecycles: controller.runLifecycles(), process: undefined, revision: 1 });

  it('keeps the local queued input and its identity after switching away and back', async () => {
    const f = makeFakes();
    const facts = new Map<string, unknown[]>();
    (f.conversation as unknown as Record<string, unknown>).controlPage = async (id: string) => page(id, facts.get(id) ?? []);
    (f.conversation as unknown as Record<string, unknown>).completion = async () => ({});
    const controller = new ConversationController({ conversation: f.conversation as unknown as RpcConversationFacade,
      workscene: f.workscene as unknown as RpcWorksceneFacade, pagedRecovery: true, onYield: vi.fn() }, initial);
    try {
      await controller.start();
      const turn = await controller.beginTurn('queued behind an uncertain run');
      facts.set('conv-1', [statusFact('old', 'uncertain', 3, { actions: ['verify-side-effects', 'abandon', 'retry-risk-ack'], openFactDigest: `sha256:${'1'.repeat(64)}` }),
        statusFact(turn.runId!, 'queued', 1)]);
      controller.retryRecovery(); await pause();
      expect(subject(controller)).toMatchObject({ runId: turn.runId, turnId: turn.turnId, view: { activity: 'waiting' } });
      await controller.resume('conv-2'); await pause();
      await controller.resume('conv-1'); await pause();
      // 切回后仍是本终端的排队输入：主体与可停止身份都不丢
      expect(subject(controller)).toMatchObject({ runId: turn.runId, turnId: turn.turnId, view: { phase: '消息已排队，需先处理上次运行结果 · /resolve', activity: 'waiting' } });
      expect(controller.runLifecycles()).toContainEqual(expect.objectContaining({ runId: 'old', state: 'uncertain', local: false }));
      // 切回后取消 A：本地等待按实际结果结清，旧义务不受影响
      let settled: unknown;
      void turn.outcome.then(value => { settled = value; });
      facts.set('conv-1', [...facts.get('conv-1')!, statusFact(turn.runId!, 'cancelled', 2)]);
      f.emit.status(statusFact(turn.runId!, 'cancelled', 2).notice); await pause();
      expect(settled).toMatchObject({ result: { reason: 'aborted' } });
      expect(subject(controller)).toMatchObject({ view: { phase: '上次运行结果待确认 · /resolve 处理' } });
    } finally { controller.dispose(); }
  });

  it('states a recovered uncertain run only through the lifecycle, not as body text', async () => {
    // 待确认义务由状态行持续说明，直到 /resolve 关闭；恢复路径不再把它写进正文，以免关闭后正文仍让人去处理
    const f = makeFakes();
    const onYield = vi.fn();
    (f.conversation as unknown as Record<string, unknown>).controlPage = async (id: string) => page(id, id === 'conv-1'
      ? [statusFact('old', 'uncertain', 3, { actions: ['verify-side-effects', 'abandon', 'retry-risk-ack'], openFactDigest: `sha256:${'1'.repeat(64)}` })] : []);
    (f.conversation as unknown as Record<string, unknown>).completion = async () => ({});
    const controller = new ConversationController({ conversation: f.conversation as unknown as RpcConversationFacade,
      workscene: f.workscene as unknown as RpcWorksceneFacade, pagedRecovery: true, onYield }, initial);
    try {
      await controller.start();
      controller.retryRecovery(); await pause();
      expect(subject(controller)).toMatchObject({ view: { phase: '上次运行结果待确认 · /resolve 处理' } });
      expect(JSON.stringify(onYield.mock.calls)).not.toContain('结果待确认');
    } finally { controller.dispose(); }
  });

  it('applies live and scanned control facts even while the ordered body read is blocked', async () => {
    const f = makeFakes();
    let facts: unknown[] = [];
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    (f.conversation as unknown as Record<string, unknown>).controlPage = async (id: string) => page(id, facts);
    (f.conversation as unknown as Record<string, unknown>).consumeInputPage = async () => { await blocked; throw Error('body unavailable'); };
    (f.conversation as unknown as Record<string, unknown>).completion = async () => ({});
    const controller = new ConversationController({ conversation: f.conversation as unknown as RpcConversationFacade,
      workscene: f.workscene as unknown as RpcWorksceneFacade, pagedRecovery: true, onYield: vi.fn(), projectCommittedOutcome: summary => summary as never }, initial);
    try {
      await controller.start();
      const a = await controller.beginTurn('run A');
      facts = [statusFact(a.runId!, 'running', 2, { assignmentId: 'assignment-A' })];
      controller.retryRecovery(); await pause();
      // 正文页被阻塞：控制事实里 A 已取消，实时状态也到了
      facts = [{ kind: 'input', cursor: { conversationId: 'conv-1', runId: 'older-input', ownerEpoch: 1, clearedThroughLsn: 0, upper: point(1), position: 1, part: 0, offset: 0, contentOffset: 0 } },
        statusFact(a.runId!, 'cancelled', 3)];
      controller.retryRecovery(); await pause();
      f.emit.status(statusFact(a.runId!, 'cancelled', 3).notice); await pause();
      const b = await controller.beginTurn('run B');
      f.emit.status(statusFact(b.runId!, 'queued', 1).notice); await pause();
      expect(controller.runLifecycles()).toContainEqual(expect.objectContaining({ runId: a.runId, state: 'terminal' }));
      expect(subject(controller)).toMatchObject({ runId: b.runId, view: { phase: '消息已排队，等待执行', activity: 'waiting' } });
    } finally { controller.dispose(); release(); }
  });
});
