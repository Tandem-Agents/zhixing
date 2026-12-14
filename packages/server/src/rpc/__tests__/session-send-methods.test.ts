/**
 * session.send 方法薄层测试 —— 不起 WebSocket,只验证 handler 的错误映射。
 */

import { describe, expect, it, vi } from "vitest";
import type { ServerContext } from "../../context.js";
import type {
  AgentYield,
  RunResult,
} from "@zhixing-ai/core/types";
import type {
  Message,
} from "@zhixing-ai/core/types";
import {
  CONVERSATION_DIRECTORY_PRODUCT_API_EXACT_SET,
  CONVERSATION_INPUT_RECEIPT_QUERY,
  ConversationDirectoryApplicationService,
  createConversationDirectoryProductApiContribution,
  type ConversationRunControlPort,
  type ConversationAgentTurnAdmissionPort,
  type ConversationAgentTurnIdentityPort,
} from "@zhixing-ai/core/conversation/application";
import { ProductApiDispatcher, bindProductApiOperation } from "@zhixing-ai/core/product-api";
import {
  ADVANCEMENT_CONTROL_AWAITING_RUBRIC_COMMAND,
  ADVANCEMENT_SUBMISSION_QUERY,
  ADVANCEMENT_PREPARE_ACTIVE_USER_TURN_COMMAND,
  ADVANCEMENT_PREPARE_NEW_TASK_COMMAND,
} from "@zhixing-ai/core/advancement/application";
import { advancementProposalDispositionMessage } from "@zhixing-ai/core/advancement/proposal-messages";
import { ConversationManager } from "@zhixing-ai/owner-kernel/conversation-manager";
import { type SessionRuntime } from "@zhixing-ai/owner-kernel/types";
import type { DurableConversationTurnExecutor } from "@zhixing-ai/owner-kernel/run-turn";
import {
  createConversationAgentTurnAdmissionPort,
} from "@zhixing-ai/owner-kernel/conversation-agent-turn-admission";
import { parseConversationResolutionFence } from "@zhixing-ai/owner-kernel/conversation-control";
import { stubDurableTurnExecutor } from "../../__tests__/durable-turn-executor-stub.js";
import { bindTestConversationManager } from "../../__tests__/server-conversation-binding-fixture.js";
import {
  buildSessionAbortMethod,
  buildSessionResolveMethod,
  buildSessionSendMethod,
  buildSessionInputReceiptMethod,
  buildSessionSubscribeMethod,
} from "../methods/session.js";
import { RPC_ERROR_CODES } from "../protocol.js";

function runControlProductApi(
  overrides: Partial<ConversationRunControlPort> = {},
): ProductApiDispatcher {
  const runControl: ConversationRunControlPort = {
    requiresStableCancellationIdentity: true,
    requiresAuthoritativeRunIdentity: true,
    emptyCancellationIsSuccess: false,
    createCancellationIdentity: () => "unused",
    cancel: async () => ({
      matchedDurableRuns: 1,
      abortedInFlight: true,
      cancelledPending: 0,
    }),
    resolveUncertain: async () => ({
      state: "cancelled",
      factDigest: `sha256:${"b".repeat(64)}`,
    }),
    ...overrides,
  };
  const application = new ConversationDirectoryApplicationService({
    storage: {
      list: async () => [],
      create: async () => {
        throw new Error("unused");
      },
      rename: async () => null,
      readHistory: async () => ({ runs: [], hasMore: false }),
    },
    runControl,
  });
  return new ProductApiDispatcher(
    CONVERSATION_DIRECTORY_PRODUCT_API_EXACT_SET,
    [createConversationDirectoryProductApiContribution(application)],
  );
}

function agentTurnProductApi(
  agentTurns: ConversationAgentTurnAdmissionPort,
  identity: Partial<ConversationAgentTurnIdentityPort> = {},
): ProductApiDispatcher {
  const application = new ConversationDirectoryApplicationService({
    storage: {
      list: async () => [],
      create: async () => ({
        conversationId: "conversation-created",
        name: "new",
        createdAt: "2026-08-31T00:00:00.000Z",
        lastActiveAt: "2026-08-31T00:00:00.000Z",
      }),
      rename: async () => null,
      readHistory: async () => ({ runs: [], hasMore: false }),
    },
    agentTurns,
    agentTurnIdentity: {
      exists: async () => true,
      create: async () => "conversation-created",
      ensure: async () => {},
      ...identity,
    },
  });
  return new ProductApiDispatcher(
    CONVERSATION_DIRECTORY_PRODUCT_API_EXACT_SET,
    [createConversationDirectoryProductApiContribution(application)],
  );
}

describe("session.send 方法", () => {
  it("preserves the durable stable-turn identity rejection at the wire boundary", async () => {
    const admit = vi.fn();
    const method = buildSessionSendMethod();
    const ctx = {
      server: {
        conversation: {},
        productApi: agentTurnProductApi({
          requiresStableTurnIdentity: true,
          createTurnIdentity: () => "turn-generated",
          admit,
        }),
      } as unknown as ServerContext,
      connection: {
        id: "conn-1",
        surfacePrincipal: "rpc:test",
        clientInfo: { id: "test" },
      },
    } as never;

    await expect(
      method.handler({ text: "继续", conversationId: "conversation-1" }, ctx),
    ).rejects.toMatchObject({
      code: RPC_ERROR_CODES.INVALID_PARAMS,
      message:
        "session.send requires a stable 'turnId' while durable execution is enabled",
    });
    expect(admit).not.toHaveBeenCalled();
  });

  it("rejects a missing durable turn identity before Advancement draft effects", async () => {
    const loadActiveSession = vi.fn();
    const addObserver = vi.fn();
    const runMaintenanceExisting = vi.fn();
    const ensure = vi.fn();
    const notify = vi.fn();
    const method = buildSessionSendMethod();
    const ctx = {
      server: {
        conversation: { addObserver, runMaintenanceExisting },
        advancement: { loadActiveSession },
        productApi: agentTurnProductApi({
          requiresStableTurnIdentity: true,
          createTurnIdentity: () => "turn-generated",
          admit: vi.fn(),
        }, { ensure }),
      } as unknown as ServerContext,
      connection: {
        id: "conn-1",
        surfacePrincipal: "rpc:test",
        clientInfo: { id: "test" },
        notify,
      },
    } as never;

    await expect(
      method.handler({ text: "继续", conversationId: "conversation-1" }, ctx),
    ).rejects.toMatchObject({
      code: RPC_ERROR_CODES.INVALID_PARAMS,
      message:
        "session.send requires a stable 'turnId' while durable execution is enabled",
    });
    expect(loadActiveSession).not.toHaveBeenCalled();
    expect(addObserver).not.toHaveBeenCalled();
    expect(runMaintenanceExisting).not.toHaveBeenCalled();
    expect(ensure).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it("rejects a missing durable turn identity before Perspectives admission", async () => {
    const admit = vi.fn();
    const notify = vi.fn();
    const method = buildSessionSendMethod();
    const ctx = {
      server: {
        conversation: {},
        productApi: agentTurnProductApi({
          requiresStableTurnIdentity: true,
          createTurnIdentity: () => "turn-generated",
          admit,
        }),
      } as unknown as ServerContext,
      connection: {
        id: "conn-1",
        surfacePrincipal: "rpc:test",
        clientInfo: { id: "test" },
        notify,
      },
    } as never;

    await expect(
      method.handler(
        {
          text: "继续",
          conversationId: "conversation-1",
          engage: { kind: "perspectives", question: "评估这个方案" },
        },
        ctx,
      ),
    ).rejects.toMatchObject({
      code: RPC_ERROR_CODES.INVALID_PARAMS,
      message:
        "session.send requires a stable 'turnId' while durable execution is enabled",
    });
    expect(admit).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  // 新任务与换目标后的新任务启用推进提议；维护忙、作用域未确认时按普通运行
  it.each([
    ["new-task", "new-task", true],
    ["replaced", "not-applicable", true],
    ["owner-busy", "owner-busy", false],
  ] as const)("generates one legacy identity before Advancement preprocessing; %s enables the proposal: %s", async (route, prepared, enabled) => {
    const createTurnIdentity = vi.fn(() => "turn-generated");
    const admit = vi.fn(async (input: Parameters<ConversationAgentTurnAdmissionPort["admit"]>[0]) => ({
      status: "queued" as const,
      conversationId: "conversation-1",
      runId: `run-${input.turnId}`,
    }));
    const prepareNewTask = vi.fn(
      async (_input: { readonly turnId: string }) => ({
        result: { kind: prepared },
        facts: [],
      }),
    );
    const awaitingRubric = route === "replaced"
      ? { result: { kind: "replaced", conversationId: "conversation-1", advancementSessionId: "adv-old" }, facts: [] }
      : { result: { kind: "not-applicable" }, facts: [] };
    const addObserver = vi.fn(() => true);
    const notify = vi.fn();
    const method = buildSessionSendMethod();
    const conversationProductApi = agentTurnProductApi({
      requiresStableTurnIdentity: false,
      createTurnIdentity,
      admit,
    });
    const productApi = {
      supports: (descriptor: Parameters<ProductApiDispatcher["supports"]>[0]) =>
        descriptor === ADVANCEMENT_PREPARE_ACTIVE_USER_TURN_COMMAND ||
        descriptor === ADVANCEMENT_CONTROL_AWAITING_RUBRIC_COMMAND ||
        descriptor === ADVANCEMENT_PREPARE_NEW_TASK_COMMAND ||
        conversationProductApi.supports(descriptor),
      query: conversationProductApi.query.bind(conversationProductApi),
      command: async (descriptor: unknown, input: unknown) =>
        descriptor === ADVANCEMENT_PREPARE_ACTIVE_USER_TURN_COMMAND
          ? { result: { kind: "not-applicable" }, facts: [] }
          : descriptor === ADVANCEMENT_CONTROL_AWAITING_RUBRIC_COMMAND
          ? awaitingRubric
          : descriptor === ADVANCEMENT_PREPARE_NEW_TASK_COMMAND
            ? await prepareNewTask(input as { readonly turnId: string })
          : await conversationProductApi.command(
              descriptor as never,
              input as never,
            ),
    };
    const ctx = {
      server: {
        conversation: {
          addObserver,
          runMaintenanceExisting: async (
            _conversationId: string,
            _exists: () => Promise<boolean>,
            run: () => Promise<unknown>,
          ) => ({ status: "ok", value: await run() }),
          drainLifecycleDiagnostics: () => [],
        },
        advancement: {
          loadActiveSession: async () => null,
        },
        productApi,
        sessionBroadcast: vi.fn(),
      } as unknown as ServerContext,
      connection: {
        id: "conn-1",
        surfacePrincipal: "rpc:test",
        clientInfo: { id: "test" },
        notify,
      },
    } as never;

    await expect(
      method.handler({ text: "继续", conversationId: "conversation-1" }, ctx),
    ).resolves.toMatchObject({
      conversationId: "conversation-1",
      turnId: "turn-generated",
    });
    expect(createTurnIdentity).toHaveBeenCalledTimes(1);
    expect(prepareNewTask).toHaveBeenCalledWith(expect.objectContaining({
      turnId: "turn-generated",
    }));
    // 照常接纳；启用时耐久 ingress 的 turnOrigin 为这次运行启用推进提议
    expect(admit).toHaveBeenCalledOnce();
    expect(admit.mock.calls[0]![0]).toMatchObject({ turnId: "turn-generated" });
    expect(admit.mock.calls[0]![0].turnOrigin?.enabledControls).toEqual(enabled ? ["propose_advancement"] : undefined);
  });

  it("admitTurn 撞工作场景静默闸时返回 BUSY", async () => {
    const createTurnIdentity = vi.fn(() => "turn-generated");
    const admit = vi.fn(async (
      input: Parameters<ConversationAgentTurnAdmissionPort["admit"]>[0],
    ) => {
      expect(input.turnId).toBe("turn-generated");
      return {
        status: "lifecycle-busy" as const,
        conversationId: "ws:scene-1:conv-main",
      };
    });
    const method = buildSessionSendMethod();
    const ctx = {
      server: {
        conversation: {},
        productApi: agentTurnProductApi({
          requiresStableTurnIdentity: false,
          createTurnIdentity,
          admit,
        }),
      } as unknown as ServerContext,
      connection: {
        id: "conn-1",
        surfacePrincipal: "rpc:test",
        clientInfo: { id: "test" },
      },
    } as never;

    await expect(
      method.handler(
        {
          text: "继续",
          conversationId: "ws:scene-1:conv-main",
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: RPC_ERROR_CODES.BUSY });
    expect(createTurnIdentity).toHaveBeenCalledTimes(1);
    expect(admit).toHaveBeenCalledTimes(1);
  });
});

describe("session.subscribe publish result history", () => {
  it("replays the owner final and its stable per-item result after the requested revision", async () => {
    const notify = vi.fn();
    const conversationFinalHistory = vi.fn(async () => [{
      frame: {
        v: 1 as const,
        conversationId: "conversation-1",
        runId: "run-1",
        commitRevision: 4,
        digest: `sha256:${"a".repeat(64)}`,
      },
      publishResults: [{
        conversationId: "conversation-1",
        runId: "run-1",
        commitRevision: 4,
        assignmentId: "assignment-1",
        seq: 2,
        mutation: { kind: "workscene-create" as const, name: "专注" },
        decision: {
          t: "conflicted" as const,
          error: {
            code: "revision-conflict" as const,
            message: "内容已变化",
            retryable: false,
          },
        },
      }],
    }]);
    const method = buildSessionSubscribeMethod();

    await expect(method.handler(
      { conversationId: "conversation-1", afterCommitRevision: 3 },
      {
        server: {
        conversation: {
            has: () => true,
            addObserver: () => true,
          },
          conversationFinalHistory,
        } as unknown as ServerContext,
        connection: { id: "connection-1", notify },
      } as never,
    )).resolves.toEqual({ subscribed: true, presentation: "default" });

    expect(conversationFinalHistory).toHaveBeenCalledWith("conversation-1", 3);
    expect(notify).toHaveBeenNthCalledWith(1, "session.final", expect.objectContaining({
      commitRevision: 4,
    }));
    expect(notify).toHaveBeenNthCalledWith(2, "session.event", expect.objectContaining({
      scope: "control",
      event: "publish:result",
      payload: expect.objectContaining({ assignmentId: "assignment-1", seq: 2 }),
    }));
  });
});

describe("session durable control 方法", () => {
  it("preserves durable cancellation identity validation at the application boundary", async () => {
    const method = buildSessionAbortMethod();
    const ctx = {
      server: { productApi: runControlProductApi() } as unknown as ServerContext,
      connection: { id: "connection-1", clientInfo: { id: "desktop" } },
    } as never;
    await expect(
      method.handler({ conversationId: "conversation-1" }, ctx),
    ).rejects.toMatchObject({
      code: RPC_ERROR_CODES.INVALID_PARAMS,
      message:
        "session.abort requires a stable 'requestId' while durable execution is enabled",
    });
    await expect(
      method.handler(
        { conversationId: "conversation-1", requestId: "cancel-request-1" },
        ctx,
      ),
    ).rejects.toMatchObject({
      code: RPC_ERROR_CODES.INVALID_PARAMS,
      message:
        "session.abort requires an authoritative 'runId' while durable execution is enabled",
    });
    await expect(
      method.handler(
        { conversationId: "conversation-1", runId: "run-1" },
        ctx,
      ),
    ).rejects.toMatchObject({
      code: RPC_ERROR_CODES.INVALID_PARAMS,
      message: "session.abort requires 'requestId' when 'runId' is present",
    });
  });

  it("durably admits cancellation before signalling the local runtime", async () => {
    const order: string[] = [];
    const cancelDurableRuns = vi.fn(async () => {
      order.push("durable");
      return {
        matchedDurableRuns: 1,
        abortedInFlight: true,
        cancelledPending: 0,
      };
    });
    const method = buildSessionAbortMethod();
    await method.handler(
      {
        conversationId: "conversation-1",
        requestId: "cancel-request-1",
        runId: "run-1",
      },
      {
        server: {
          productApi: runControlProductApi({ cancel: cancelDurableRuns }),
        } as unknown as ServerContext,
        connection: { id: "connection-1", clientInfo: { id: "desktop" } },
      } as never,
    );
    expect(order).toEqual(["durable"]);
    expect(cancelDurableRuns).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: "conversation-1",
        operationId: "cancel-request-1",
        runId: "run-1",
        caller: {
          kind: "surface",
          surfacePrincipal: "rpc:desktop",
          connectionId: "connection-1",
        },
        occurredAt: expect.any(Number),
      }),
    );
  });

  it("settles only the advancement proxy bound to the cancelled run ingress", async () => {
    const settleProxyMessage = vi.fn(async () => {});
    const loadActiveSession = vi.fn(async (_conversationId: string) => ({
      id: "advancement-1",
      status: "active" as const,
      outstandingProxyMessageId: "proxy-current",
    }));
    const cancelDurableRuns = vi.fn(async () => ({
      matchedDurableRuns: 1,
      abortedInFlight: true,
      cancelledPending: 0,
      dependentLifecycleIngressId: "proxy-old",
    }));
    const method = buildSessionAbortMethod();
    await method.handler(
      {
        conversationId: "conversation-1",
        requestId: "cancel-request-old",
        runId: "run-old",
      },
      {
        server: {
          productApi: runControlProductApi({
            cancel: cancelDurableRuns,
            settleDependentCancellation: async ({
              conversationId,
              ingressId,
            }) => {
              const active = await loadActiveSession(conversationId);
              if (active.outstandingProxyMessageId === ingressId) {
                await settleProxyMessage({ conversationId, ingressId });
              }
            },
          }),
        } as unknown as ServerContext,
        connection: { id: "connection-1", clientInfo: { id: "desktop" } },
      } as never,
    );
    expect(loadActiveSession).toHaveBeenCalledWith("conversation-1");
    expect(settleProxyMessage).not.toHaveBeenCalled();
  });

  it("settles the advancement proxy bound to the cancelled run ingress", async () => {
    const settleProxyMessage = vi.fn(async () => {});
    const loadActiveSession = vi.fn(async (_conversationId: string) => ({
      id: "advancement-1",
      status: "active" as const,
      outstandingProxyMessageId: "proxy-current",
    }));
    const method = buildSessionAbortMethod();
    await method.handler(
      {
        conversationId: "conversation-1",
        requestId: "cancel-request-current",
        runId: "run-current",
      },
      {
        server: {
          productApi: runControlProductApi({
            cancel: vi.fn(async () => ({
              matchedDurableRuns: 1,
              abortedInFlight: true,
              cancelledPending: 0,
              dependentLifecycleIngressId: "proxy-current",
            })),
            settleDependentCancellation: async ({
              conversationId,
              ingressId,
            }) => {
              const active = await loadActiveSession(conversationId);
              if (active.outstandingProxyMessageId === ingressId) {
                await settleProxyMessage({
                  conversationId,
                  advancementSessionId: active.id,
                  proxyMessageId: ingressId,
                });
              }
            },
          }),
        } as unknown as ServerContext,
        connection: { id: "connection-1", clientInfo: { id: "desktop" } },
      } as never,
    );
    expect(settleProxyMessage).toHaveBeenCalledWith({
      conversationId: "conversation-1",
      advancementSessionId: "advancement-1",
      proxyMessageId: "proxy-current",
    });
  });

  it("keeps a durable cancellation successful when advancement projection fails", async () => {
    const recoverConversation = vi.fn(async () => ({
      status: "closed-run-recovered" as const,
    }));
    const method = buildSessionAbortMethod();

    await expect(
      method.handler(
        {
          conversationId: "conversation-1",
          requestId: "cancel-request-current",
          runId: "run-current",
        },
        {
          server: {
            productApi: runControlProductApi({
              cancel: vi.fn(async () => ({
                matchedDurableRuns: 1,
                abortedInFlight: true,
                cancelledPending: 0,
                dependentLifecycleIngressId: "proxy-current",
              })),
              settleDependentCancellation: async () => {
                throw new Error("advancement store temporarily unavailable");
              },
              recoverDependentCancellation: async (conversationId) => {
                await recoverConversation(conversationId);
              },
            }),
          } as unknown as ServerContext,
          connection: { id: "connection-1", clientInfo: { id: "desktop" } },
        } as never,
      ),
    ).resolves.toBeUndefined();
    await vi.waitFor(() => {
      expect(recoverConversation).toHaveBeenCalledWith("conversation-1");
    });
  });

  it("routes an uncertain resolution with the authenticated stable principal", async () => {
    const resolveDurableUncertain = vi.fn(async (
      input: Parameters<ConversationRunControlPort["resolveUncertain"]>[0],
    ) => {
      expect(parseConversationResolutionFence(input.resolutionFence)).toBe(1);
      expect(input).not.toHaveProperty("ownerEpoch");
      return {
        state: "cancelled" as const,
        factDigest: `sha256:${"b".repeat(64)}`,
      };
    });
    const method = buildSessionResolveMethod();
    await expect(
      method.handler(
        {
          conversationId: "conversation-1",
          runId: "run-1",
          requestId: "resolve-request-1",
          ownerEpoch: 1,
          openFactDigest: `sha256:${"a".repeat(64)}`,
          decision: "user-abandoned",
        },
        {
          server: {
            productApi: runControlProductApi({
              resolveUncertain: resolveDurableUncertain,
            }),
          } as unknown as ServerContext,
          connection: { id: "connection-2", clientInfo: { id: "desktop" } },
        } as never,
      ),
    ).resolves.toMatchObject({ state: "cancelled" });
    expect(resolveDurableUncertain).toHaveBeenCalledWith(
      expect.objectContaining({
        resolutionFence: expect.any(String),
        decision: "user-abandoned",
        operationId: "resolve-request-1",
        caller: {
          kind: "surface",
          surfacePrincipal: "rpc:desktop",
          connectionId: "connection-2",
        },
      }),
    );
  });

  it("disconnect removes only the observer while a durable run keeps executing", async () => {
    const completedRuns: RunResult[] = [];
    const abortRuntime = vi.fn(() => false);
    let started!: () => void;
    const startedGate = new Promise<void>((resolve) => {
      started = resolve;
    });
    let release!: () => void;
    const executionGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let observedSignal: AbortSignal | undefined;
    const assistant: Message = {
      role: "assistant",
      content: [{ type: "text", text: "done after disconnect" }],
    };
    const runtime: SessionRuntime = {
      sessionId: "runtime-durable-disconnect",
      async *run(messages, options): AsyncGenerator<AgentYield, RunResult> {
        observedSignal = options?.abortSignal;
        started();
        await executionGate;
        return {
          agentResult: {
            reason: "completed",
            message: assistant,
            usage: { inputTokens: 1, outputTokens: 1 },
          },
          runRecord: {
            timestamp: "2026-07-18T00:00:00.000Z",
            messages: [messages.at(-1)!, assistant],
            usage: { inputTokens: 1, outputTokens: 1 },
          },
          newMessages: [assistant],
          durationMs: 1,
        };
      },
      abort: abortRuntime,
      async dispose() {},
    };
    const durable: DurableConversationTurnExecutor = stubDurableTurnExecutor({
      admit: vi.fn(async () => ({ runId: "authority-run-1", shouldSchedule: true })),
      async *run(input) {
        const generator = input.runtime.run(input.messages, input.options);
        while (true) {
          const item = await generator.next();
          if (item.done) { completedRuns.push(item.value); return item.value; }
          yield item.value;
        }
      },
      publishPendingFinals: vi.fn(async () => 0),
    });
    const manager = new ConversationManager(
      { create: vi.fn(async () => runtime) },
      undefined,
      { durableTurnExecutor: durable, onTurnCommitted: () => {} },
    );
    await manager.getOrCreate("conversation-1");
    const closeHandlers = new Set<() => void>();
    const notifications: Array<{ method: string; params: unknown }> = [];
    const connection = {
      id: "connection-1",
      clientInfo: { id: "desktop" },
      closed: false,
      notify(method: string, params: unknown) {
        notifications.push({ method, params });
      },
      onClose(handler: () => void) {
        closeHandlers.add(handler);
        return () => closeHandlers.delete(handler);
      },
    };
    const method = buildSessionSendMethod();

    await expect(
      method.handler(
        { text: "keep working", conversationId: "conversation-1", turnId: "turn-1" },
        {
          server: {
            conversation: bindTestConversationManager(manager),
            productApi: agentTurnProductApi(
              createConversationAgentTurnAdmissionPort({ manager }),
            ),
          } as unknown as ServerContext,
          connection,
        } as never,
      ),
    ).resolves.toMatchObject({ runId: "authority-run-1" });
    await startedGate;
    const notificationsBeforeClose = [...notifications];
    connection.closed = true;
    for (const handler of [...closeHandlers]) handler();
    expect(observedSignal?.aborted).toBe(false);
    release();
    await vi.waitFor(() => {
      expect(durable.publishPendingFinals).toHaveBeenCalledWith("conversation-1");
    });
    expect(completedRuns).toHaveLength(1);
    expect(completedRuns[0]!.agentResult).toMatchObject({ reason: "completed", message: assistant });
    expect(completedRuns[0]!.newMessages).toEqual([assistant]);
    expect(notifications).toEqual(notificationsBeforeClose);
    expect(observedSignal?.aborted).toBe(false);
    expect(abortRuntime).not.toHaveBeenCalled();
    await manager.disposeAll();
  });
});

describe("session.inputReceipt Advancement projection", () => {
  it.each(["saved", "stale", "not-saved", "direct", "pending-collision", "rejected", "cancelled", "failed", "proposal-kept", "proposal-supplemented"] as const)("projects %s from authenticated authority reads", async kind => {
    const currentInput = "current-input", principal = "rpc:owned";
    const identity = { surfacePrincipal: principal, submissionId: currentInput, requestDigest: `sha256:${"a".repeat(64)}` };
    const outcome = kind === "rejected" ? { kind: "rejected", code: "rubric-draft-stale" } : (kind === "direct" || kind === "pending-collision") ? { kind: "original-task-intent", mode: "direct", sessionId: "adv-old", originalTurnId: "original-input" }
      : kind === "cancelled" ? { kind: "cancelled", sessionId: "adv-old" }
      : kind === "proposal-kept" ? { kind: "proposal-kept", sessionId: "adv-proposal", originalTurnId: "original-input" }
      : kind === "proposal-supplemented" ? { kind: "proposal-supplemented", sessionId: "adv-proposal", originalTurnId: "original-input", revision: 1 }
      : kind === "failed" ? { kind: "contract-failed", code: "rubric-generation-failed" }
      : kind === "not-saved" ? { kind: "not-saved", sessionId: "adv-old", draftId: "draft", originalTurnId: "original-input" }
      : { kind: "draft-saved", disposition: "original-saved", sessionId: "adv-old", draftId: "draft", draftVersion: 0, originalTurnId: "original-input" };
    const query = vi.fn(async (operation, input) => {
      if (operation.identity === ADVANCEMENT_SUBMISSION_QUERY.identity) {
        expect(input).toEqual({ conversationId: "conv", submissionId: currentInput, surfacePrincipal: principal });
        return { receipt: { identity, outcome }, ...(kind === "direct" ? { originalTaskAdmission: { status: "admitted", intent: { turnId: "original-input" }, runId: "run-original" } } : {}), ...(["saved", "not-saved"].includes(kind) ? { draft: { draftId: "draft", originalTurnId: "original-input" } } : {}) };
      }
      expect(input.caller.surfacePrincipal).toBe(principal);
      return input.turnId === "original-input" ? { status: "accepted", conversationId: "conv", turnId: "original-input", runId: "run-original" } : { status: "unknown" };
    });
    const operations = [ADVANCEMENT_SUBMISSION_QUERY, CONVERSATION_INPUT_RECEIPT_QUERY];
    const productApi = new ProductApiDispatcher({ operations, factEvents: [] }, [{ operations: operations.map(operation => bindProductApiOperation(operation, async input => ({ result: await query(operation, input) as any, facts: [] }))), factEvents: [] }]);
    const command = vi.spyOn(ProductApiDispatcher.prototype, 'command');
    const result: any = await buildSessionInputReceiptMethod().handler({ conversationId: "conv", turnId: currentInput, surfacePrincipal: "spoof" }, {
      connection: { id: "connection", surfacePrincipal: principal, surfaceGeneration: 1 },
      server: { productApi },
    } as any);
    if (kind === "rejected" || kind === "pending-collision") {
      expect(result.status).toBe(kind === "rejected" ? "rejected" : "unknown");
      expect(query.mock.calls.some(([, input]) => input.turnId === "original-input")).toBe(false);
      return;
    }
    expect(result).toMatchObject({ status: "settled", conversationId: "conv", turnId: currentInput });
    if (kind === "direct") expect(result.result).toMatchObject({ turnId: "original-input", runId: "run-original" });
    if (kind === "saved" || kind === "not-saved") expect(result.result.submission).toEqual({ turnId: currentInput, disposition: kind === "saved" ? "original-saved" : "not-saved" });
    if (kind === "stale") { expect(result.result.status).toBe("submission-settled"); expect(result.result.rubricDraft).toBeUndefined(); }
    // 提议阶段的输入回执核对回原结果，不落入“准则未能生成”
    if (kind === "proposal-kept" || kind === "proposal-supplemented") {
      const disposition = kind === "proposal-kept" ? "kept" : "supplemented";
      expect(result.result).toEqual({ conversationId: "conv", sessionId: "conv", turnId: currentInput, status: "advancement-proposal",
        advancementSessionId: "adv-proposal", disposition, message: advancementProposalDispositionMessage(disposition) });
    }
    expect(command).not.toHaveBeenCalled();
  });
});
