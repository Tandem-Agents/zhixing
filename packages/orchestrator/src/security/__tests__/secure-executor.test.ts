import { invokeWithPolicy } from "./exercise-policy.js";
/**
 * exercisePolicy 单元测试 —— broker 路径 + 回调通知 + 执行约束
 *
 * 端到端的 confirmation → PermissionRule 链路在 tool-permission-e2e.test.ts 覆盖;
 * 本文件聚焦单一职责:
 *   - 放行路径直接调用 originalExecute
 *   - block 路径(显式 deny 规则)触发 onBlocked + 抛 SecurityBlockError
 *   - confirm + broker 路径在用户 deny 时触发 onUserDenied + 抛错
 *   - confirm + broker 路径在 allow-once 时调用 originalExecute
 *   - turnContext 字段(turnId / turnOrigin / commitToUser)正确展开到 ToolExecutionContext
 *   - expired 决策按 confirmationFallback 分支处理
 */

import { describe, expect, it, vi } from "vitest";
import { ConfirmationBroker } from "@zhixing-ai/core/confirmation";
import { EventBus } from "@zhixing-ai/core/events";
import { PermissionStore, SecurityPipeline } from "@zhixing-ai/core/security";
import {
  type AgentEventMap,
  type ToolDefinition,
  type LLMRoles,
  type StreamEvent,
  type ToolExecutionContext,
  type ToolResult,
} from "@zhixing-ai/core/types";
import {
  type ConfirmationDecision,
  type ConfirmationRequest,
} from "@zhixing-ai/core/confirmation";
import {
  bindPermissionRuleExecutionSource,
  createPermissionStoreTrustAdministrationRepository,
  toPermissionContext,
} from "@zhixing-ai/core/security";
import {
  TrustAdministrationExecutionApplicationService,
  type TrustAdministrationExecutionApplication,
} from "@zhixing-ai/core/trust-administration";
import {
  SecurityBlockError,
  type ToolSecurityOptions,
} from "../secure-executor.js";

// ─── 测试辅助 ───

function makeTool(
  name: string,
  overrides: Partial<ToolDefinition> = {},
): ToolDefinition {
  return {
    name,
    description: `${name} tool`,
    inputSchema: { type: "object" },
    needsPermission: true,
    permissionArgumentKey: name === "bash" ? "command" : undefined,
    call: async () => ({ content: "ok", isError: false }),
    ...overrides,
  };
}

function makeContext(cwd: string = "/tmp/ws"): ToolExecutionContext {
  return { workingDirectory: cwd };
}

/** 注入一个产出固定管家裁决的 ctx.llm（main/light/power 同一 mock role）。 */
function makeContextWithSteward(
  verdictJSON: string,
  cwd: string = "/tmp/ws",
  closed = true,
): ToolExecutionContext {
  const chat = async function* () {
    yield { type: "text_delta", text: verdictJSON } as StreamEvent;
    if (closed) yield { type:"message_end", stopReason:"end_turn", usage:{inputTokens:3,outputTokens:1} } as StreamEvent;
  };
  const role = { provider: {}, model: "mock", chat };
  const llm = { main: role, light: role, power: role } as unknown as LLMRoles;
  return { workingDirectory: cwd, llm };
}

function mockExecute(): {
  fn: (
    tool: ToolDefinition,
    input: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ) => Promise<ToolResult>;
  callCount: () => number;
  lastContext: () => ToolExecutionContext | undefined;
} {
  let count = 0;
  let lastCtx: ToolExecutionContext | undefined;
  return {
    fn: async (_tool, _input, ctx) => {
      count++;
      lastCtx = ctx;
      return { content: "executed", isError: false };
    },
    callCount: () => count,
    lastContext: () => lastCtx,
  };
}

const trustByPipeline = new WeakMap<
  SecurityPipeline,
  TrustAdministrationExecutionApplication
>();

function makePipeline(): {
  pipeline: SecurityPipeline;
  store: PermissionStore;
  trustAdministration: TrustAdministrationExecutionApplication;
} {
  const store = new PermissionStore({ rootDir: null });
  const repository = createPermissionStoreTrustAdministrationRepository(
    () => store,
  );
  const trustAdministration = new TrustAdministrationExecutionApplicationService({
    repository,
    context: { kind: "workspace", hash: "binding-ws", revision: 1 },
    workspacePath: "/tmp/ws",
  });
  const pipeline = new SecurityPipeline({
    trustContext: { kind: "workspace", dir: "/tmp/ws" },
    permissionRuleSource: bindPermissionRuleExecutionSource(
      store,
      trustAdministration.context,
    ),
  });
  trustByPipeline.set(pipeline, trustAdministration);
  return { pipeline, store, trustAdministration };
}

function exercisePolicy(
  options: Omit<ToolSecurityOptions, "securityApproval">,
) {
  const trustAdministration = trustByPipeline.get(options.pipeline);
  if (!trustAdministration) throw new Error("test trust application missing");
  return invokeWithPolicy({
    ...options,
    securityApproval: Object.freeze({
      contextId: Object.freeze(toPermissionContext(trustAdministration.context)),
      recordApproval: (approval) => trustAdministration.recordApproval(approval),
    }),
  });
}

function contextOf(pipeline: SecurityPipeline) {
  const context = trustByPipeline.get(pipeline)?.context;
  if (!context) throw new Error("test trust context missing");
  return context;
}

/**
 * 把 broker 配成自动 resolver:收到 request 后异步 resolve 给定 decision。
 * 必须 queueMicrotask 让 broker 完成入队/showHead 后再 resolve(避免重入)。
 */
function autoResolveBroker(
  broker: ConfirmationBroker,
  decision: ConfirmationDecision | ((req: ConfirmationRequest) => ConfirmationDecision),
): void {
  broker.onRequest((req) => {
    queueMicrotask(() => {
      const resolved = typeof decision === "function" ? decision(req) : decision;
      broker.resolve(req.id, resolved);
    });
  });
}

// ─── 测试 ───

describe("exercisePolicy", () => {
  it("keeps concurrent confirmation brokers on their own runtime identity", async () => {
    const requests: ConfirmationRequest[] = [];
    const create = (displayName: string) => {
      const broker = new ConfirmationBroker();
      autoResolveBroker(broker, (request) => {
        requests.push(request);
        return { kind: "allow-once" };
      });
      return exercisePolicy({
        pipeline: makePipeline().pipeline, originalExecute: mockExecute().fn,
        broker, agentIdentity: Object.freeze({ displayName }),
      });
    };
    const first = create("First");
    const second = create("Second");
    await Promise.all([
      first(makeTool("write"), { path: ".zhixing/config.json" }, makeContext()),
      second(makeTool("write"), { path: ".zhixing/config.json" }, makeContext()),
    ]);
    expect(requests).toHaveLength(2);
    const labels = requests.map((r) => JSON.stringify(r.options));
    expect(labels.filter((s) => s.includes("告诉First哪里错了"))).toHaveLength(1);
    expect(labels.filter((s) => s.includes("告诉Second哪里错了"))).toHaveLength(1);
  });

  describe("放行路径", () => {
    it("read 工具默认放行,直接调用 originalExecute", async () => {
      const broker = new ConfirmationBroker();
      const exec = mockExecute();
      const { pipeline } = makePipeline();
      const wrapped = exercisePolicy({
        pipeline,
        originalExecute: exec.fn,
        broker,
      });

      const result = await wrapped(
        makeTool("read"),
        { path: "/tmp/foo" },
        makeContext(),
      );

      expect(result.content).toBe("executed");
      expect(exec.callCount()).toBe(1);
    });

    it("在安全策略和工具之前执行耐久授权并按失败关闭", async () => {
      const broker = new ConfirmationBroker();
      const exec = mockExecute();
      const { pipeline } = makePipeline();
      const evaluate = vi.spyOn(pipeline, "evaluate");
      const authorizeToolExecution = vi.fn(() => {
        throw new Error("assignment authority expired");
      });
      const wrapped = exercisePolicy({
        pipeline,
        originalExecute: exec.fn,
        broker,
        authorizeToolExecution,
      });

      await expect(
        wrapped(makeTool("read"), { path: "/tmp/foo" }, makeContext()),
      ).rejects.toThrow("assignment authority expired");
      expect(authorizeToolExecution).toHaveBeenCalledWith({
        toolName: "read",
        toolInput: { path: "/tmp/foo" },
      });
      expect(evaluate).not.toHaveBeenCalled();
      expect(exec.callCount()).toBe(0);
    });

    it("在实际工具副作用前重新验证耐久授权", async () => {
      const broker = new ConfirmationBroker();
      const exec = mockExecute();
      const { pipeline } = makePipeline();
      const authorizeToolExecution = vi
        .fn<() => readonly PermissionRule[]>()
        .mockReturnValueOnce([])
        .mockImplementationOnce(() => {
          throw new Error("assignment authority closed before tool execution");
        });
      const wrapped = exercisePolicy({
        pipeline,
        originalExecute: exec.fn,
        broker,
        authorizeToolExecution,
      });

      await expect(
        wrapped(makeTool("read"), { path: "/tmp/foo" }, makeContext()),
      ).rejects.toThrow("assignment authority closed before tool execution");
      expect(authorizeToolExecution).toHaveBeenCalledTimes(2);
      expect(exec.callCount()).toBe(0);
    });

    it("使用 assignment 冻结权限而不是运行时当前权限", async () => {
      const broker = new ConfirmationBroker();
      const exec = mockExecute();
      const { pipeline, store } = makePipeline();
      await store.create(
        contextOf(pipeline),
        PermissionStore.createRule({
          pattern: { tool: "bash", argument: "curl *" },
          decision: "deny",
          scope: "global",
        }),
      );
      const frozenAllow = PermissionStore.createRule({
        pattern: { tool: "bash", argument: "curl *" },
        decision: "allow",
        scope: "global",
      });
      const wrapped = exercisePolicy({
        pipeline,
        originalExecute: exec.fn,
        broker,
        authorizeToolExecution: () => [frozenAllow],
      });

      await expect(
        wrapped(
          makeTool("bash"),
          { command: "curl https://example.com" },
          makeContext(),
        ),
      ).resolves.toMatchObject({ content: "executed" });
      expect(exec.callCount()).toBe(1);
    });
  });

  describe("AI 安全管家路径", () => {
    it("管家输出合法 JSON 后断流，不能据此授权", async () => {
      const broker = new ConfirmationBroker();
      const exec = mockExecute();
      const { pipeline } = makePipeline();
      const wrapped = exercisePolicy({ pipeline, originalExecute: exec.fn, broker });
      await expect(wrapped(makeTool("bash"), {command:"echo hello"},
        makeContextWithSteward('{"decision":"safe","reason":"对齐","confidence":0.9}',undefined,false)))
        .rejects.toThrow(SecurityBlockError);
      expect(exec.callCount()).toBe(0);
    });

    it("管家 safe → 放行，跳过 broker，调 originalExecute", async () => {
      const broker = new ConfirmationBroker();
      const exec = mockExecute();
      const { pipeline } = makePipeline();
      const wrapped = exercisePolicy({
        pipeline,
        originalExecute: exec.fn,
        broker,
      });

      const result = await wrapped(
        makeTool("bash"),
        { command: "echo hello" },
        makeContextWithSteward('{"decision":"safe","reason":"对齐","confidence":0.9}'),
      );

      expect(result.content).toBe("executed");
      expect(exec.callCount()).toBe(1);
    });

    it("管家 escalate → onBlocked + 抛 SecurityBlockError，不执行", async () => {
      const broker = new ConfirmationBroker();
      const exec = mockExecute();
      const onBlocked = vi.fn();
      const { pipeline } = makePipeline();
      const wrapped = exercisePolicy({
        pipeline,
        originalExecute: exec.fn,
        broker,
        onBlocked,
      });

      await expect(
        wrapped(
          makeTool("bash"),
          { command: "echo danger" },
          makeContextWithSteward('{"decision":"escalate","reason":"高危","confidence":0.8}'),
        ),
      ).rejects.toThrow(SecurityBlockError);
      expect(onBlocked).toHaveBeenCalled();
      expect(exec.callCount()).toBe(0);
    });

    it("管家 needs-confirm → 走 broker（allow-once 后执行），研判理由透传到确认请求", async () => {
      const broker = new ConfirmationBroker();
      let capturedReq: ConfirmationRequest | undefined;
      broker.onRequest((req) => {
        capturedReq = req;
        queueMicrotask(() => broker.resolve(req.id, { kind: "allow-once" }));
      });
      const exec = mockExecute();
      const { pipeline } = makePipeline();
      const wrapped = exercisePolicy({
        pipeline,
        originalExecute: exec.fn,
        broker,
      });

      const result = await wrapped(
        makeTool("bash"),
        { command: "echo gray" },
        makeContextWithSteward('{"decision":"needs-confirm","reason":"不确定","confidence":0.4}'),
      );

      expect(result.content).toBe("executed");
      expect(exec.callCount()).toBe(1);
      // 管家研判理由透传到确认请求的展示信息，供 UI 向用户说明为何要确认
      expect(capturedReq?.display.stewardReason).toBe("不确定");
    });

    it("管家没能完成判断（输出不可解析）→ 照常确认，诊断原因不作为察觉到的风险展示", async () => {
      const broker = new ConfirmationBroker();
      let capturedReq: ConfirmationRequest | undefined;
      broker.onRequest((req) => {
        capturedReq = req;
        queueMicrotask(() => broker.resolve(req.id, { kind: "allow-once" }));
      });
      const exec = mockExecute();
      const { pipeline } = makePipeline();
      const wrapped = exercisePolicy({ pipeline, originalExecute: exec.fn, broker });

      const result = await wrapped(makeTool("bash"), { command: "echo gray" }, makeContextWithSteward("不是 JSON 的输出"));

      expect(result.content).toBe("executed");
      expect(capturedReq).toBeDefined();
      expect(capturedReq?.display.stewardReason).toBeUndefined();
    });

    it("无 ctx.llm → 不触发管家，走 broker", async () => {
      const broker = new ConfirmationBroker();
      autoResolveBroker(broker, { kind: "allow-once" });
      const exec = mockExecute();
      const { pipeline } = makePipeline();
      const wrapped = exercisePolicy({
        pipeline,
        originalExecute: exec.fn,
        broker,
      });

      const result = await wrapped(
        makeTool("bash"),
        { command: "echo gray" },
        makeContext(),
      );

      expect(result.content).toBe("executed");
      expect(exec.callCount()).toBe(1);
    });

    it("管家连续 safe 达阈值 → 自动沉淀（origin=steward）", async () => {
      const broker = new ConfirmationBroker();
      const exec = mockExecute();
      const { pipeline, store } = makePipeline();
      const wrapped = exercisePolicy({
        pipeline,
        originalExecute: exec.fn,
        broker,
      });
      const ctx = makeContextWithSteward(
        '{"decision":"safe","reason":"对齐","confidence":0.9}',
      );

      // echo 属 external/medium，阈值 3；第 3 次管家 safe 后累计达阈值自动沉淀
      for (let i = 0; i < 3; i++) {
        await wrapped(makeTool("bash"), { command: "echo hello" }, ctx);
      }
      expect(exec.callCount()).toBe(3);

      const wsId = contextOf(pipeline);
      const wsRules = store.list(wsId).filter((r) => r.scope === "context");
      expect(wsRules).toHaveLength(1);
      expect(wsRules[0]!.decision).toBe("allow");
      expect(wsRules[0]!.contributors?.map((c) => c.origin)).toContain("steward");
    });
  });

  describe("信任沉淀底线", () => {
    it("critical 操作多次 → 永不沉淀（阈值 -1）", async () => {
      const broker = new ConfirmationBroker();
      autoResolveBroker(broker, { kind: "allow-once" });
      const exec = mockExecute();
      const { pipeline, store } = makePipeline();
      const wrapped = exercisePolicy({
        pipeline,
        originalExecute: exec.fn,
        broker,
      });

      // rm -rf 属 critical（threshold -1）；即便被 bypassImmune 拦截也不沉淀
      for (let i = 0; i < 6; i++) {
        try {
          await wrapped(
            makeTool("bash"),
            { command: "rm -rf /tmp/junk" },
            makeContext(),
          );
        } catch {
          // block 路径抛 SecurityBlockError —— 同样不沉淀
        }
      }
      expect(store.list(contextOf(pipeline))).toHaveLength(0);
    });

    it("bypassImmune confirm（写 .zhixing/）多次 allow-once → 永不沉淀", async () => {
      const broker = new ConfirmationBroker();
      autoResolveBroker(broker, { kind: "allow-once" });
      const exec = mockExecute();
      const { pipeline, store } = makePipeline();
      const wrapped = exercisePolicy({
        pipeline,
        originalExecute: exec.fn,
        broker,
      });

      // 写 .zhixing/ 命中 bi-zhixing-config-write（bypassImmune + confirm）；
      // 即便 4 次（超 medium 阈值 3）也永不沉淀（maybePersistTrust bypassImmune 守卫）
      for (let i = 0; i < 4; i++) {
        await wrapped(
          makeTool("write"),
          { path: ".zhixing/config.json" },
          makeContext(),
        );
      }
      expect(store.list(contextOf(pipeline))).toHaveLength(0);
    });
  });

  describe("block 路径(显式 deny 规则)", () => {
    it("匹配 deny 规则触发 onBlocked + 抛 SecurityBlockError,不调 originalExecute", async () => {
      const broker = new ConfirmationBroker();
      const exec = mockExecute();
      const onBlocked = vi.fn();
      const { pipeline, store } = makePipeline();

      // 显式注册 deny 规则:`bash` 工具的 `dangerous *` 命令
      await store.create(
        { kind: "main" },
        PermissionStore.createRule({
          pattern: { tool: "bash", argument: "dangerous *" },
          decision: "deny",
          scope: "global",
        }),
      );

      const wrapped = exercisePolicy({
        pipeline,
        originalExecute: exec.fn,
        broker,
        onBlocked,
      });

      await expect(
        wrapped(makeTool("bash"), { command: "dangerous attack" }, makeContext()),
      ).rejects.toThrow(SecurityBlockError);

      expect(onBlocked).toHaveBeenCalledTimes(1);
      expect(exec.callCount()).toBe(0);
    });

    it("不传 onBlocked 时静默(仍然抛错)", async () => {
      const broker = new ConfirmationBroker();
      const exec = mockExecute();
      const { pipeline, store } = makePipeline();

      await store.create(
        { kind: "main" },
        PermissionStore.createRule({
          pattern: { tool: "bash", argument: "dangerous *" },
          decision: "deny",
          scope: "global",
        }),
      );

      const wrapped = exercisePolicy({
        pipeline,
        originalExecute: exec.fn,
        broker,
      });

      await expect(
        wrapped(makeTool("bash"), { command: "dangerous attack" }, makeContext()),
      ).rejects.toThrow(SecurityBlockError);

      expect(exec.callCount()).toBe(0);
    });
  });

  describe("confirm + broker 路径", () => {
    // 用 curl https://...(network medium 风险)触发 confirm,与 e2e 测试约定一致
    const CONFIRM_TOOL_INPUT = { command: "curl https://example.com/foo" };

    it("用户选 deny 触发 onUserDenied + 抛 SecurityBlockError", async () => {
      const broker = new ConfirmationBroker();
      const exec = mockExecute();
      const onUserDenied = vi.fn();
      const { pipeline } = makePipeline();
      autoResolveBroker(broker, { kind: "deny", reason: "请用更小的范围" });

      const wrapped = exercisePolicy({
        pipeline,
        originalExecute: exec.fn,
        broker,
        onUserDenied,
      });

      await expect(
        wrapped(makeTool("bash"), CONFIRM_TOOL_INPUT, makeContext()),
      ).rejects.toThrow(SecurityBlockError);

      expect(onUserDenied).toHaveBeenCalledWith(
        "bash",
        CONFIRM_TOOL_INPUT,
        "请用更小的范围",
      );
      expect(exec.callCount()).toBe(0);
    });

    it("用户选 allow-once 后调用 originalExecute", async () => {
      const broker = new ConfirmationBroker();
      const exec = mockExecute();
      const { pipeline } = makePipeline();
      autoResolveBroker(broker, { kind: "allow-once" });

      const wrapped = exercisePolicy({
        pipeline,
        originalExecute: exec.fn,
        broker,
      });

      const result = await wrapped(
        makeTool("bash"),
        CONFIRM_TOOL_INPUT,
        makeContext(),
      );

      expect(result.content).toBe("executed");
      expect(exec.callCount()).toBe(1);
    });

    it.each([
      ["allow-session", "session"],
      ["allow-context", "context"],
      ["allow-global", "global"],
    ] as const)(
      "%s 保留 confirmation.resolve 已接受的空 argument",
      async (decisionKind, expectedScope) => {
        const broker = new ConfirmationBroker();
        const exec = mockExecute();
        const { pipeline, store } = makePipeline();
        autoResolveBroker(broker, {
          kind: decisionKind,
          pattern: {
            pattern: { tool: "bash", argument: "" },
            label: "exact empty argument",
          },
        });
        const wrapped = exercisePolicy({
          pipeline,
          originalExecute: exec.fn,
          broker,
        });

        await expect(
          wrapped(makeTool("bash"), CONFIRM_TOOL_INPUT, makeContext()),
        ).resolves.toMatchObject({ content: "executed" });
        expect(store.list(contextOf(pipeline))).toMatchObject([
          {
            pattern: { tool: "bash", argument: "" },
            scope: expectedScope,
          },
        ]);
      },
    );

    it("等待用户确认时 turn abort 会取消 broker pending 且不执行工具", async () => {
      const broker = new ConfirmationBroker();
      const exec = mockExecute();
      const { pipeline } = makePipeline();
      const controller = new AbortController();
      broker.onRequest(() => {
        queueMicrotask(() => controller.abort());
      });

      const wrapped = exercisePolicy({
        pipeline,
        originalExecute: exec.fn,
        broker,
      });

      await expect(
        wrapped(makeTool("bash"), CONFIRM_TOOL_INPUT, {
          ...makeContext(),
          abortSignal: controller.signal,
        }),
      ).rejects.toThrow(SecurityBlockError);
      expect(exec.callCount()).toBe(0);
    });

    it("expired + 默认 fallback (deny) 抛错", async () => {
      const broker = new ConfirmationBroker();
      const exec = mockExecute();
      const { pipeline } = makePipeline();
      autoResolveBroker(broker, { kind: "expired" });

      const wrapped = exercisePolicy({
        pipeline,
        originalExecute: exec.fn,
        broker,
      });

      await expect(
        wrapped(makeTool("bash"), CONFIRM_TOOL_INPUT, makeContext()),
      ).rejects.toThrow(SecurityBlockError);
      expect(exec.callCount()).toBe(0);
    });

    it("expired + auto-approve-safe 在 external 类(curl)仍然拒绝", async () => {
      const broker = new ConfirmationBroker();
      const exec = mockExecute();
      const { pipeline } = makePipeline();
      autoResolveBroker(broker, { kind: "expired" });

      const wrapped = exercisePolicy({
        pipeline,
        originalExecute: exec.fn,
        broker,
        confirmationFallback: "auto-approve-safe",
      });

      // bash + curl 走 external/critical 分支,即使 auto-approve-safe 仍然拒绝
      await expect(
        wrapped(makeTool("bash"), CONFIRM_TOOL_INPUT, makeContext()),
      ).rejects.toThrow(SecurityBlockError);
    });
  });

  describe("强制逐次拍板", () => {
    const explicitTool = () =>
      makeTool("bash", { requiresExplicitConfirmation: true });
    const command = "curl https://example.com/foo";

    it("即使命中 allow 规则也必须进入 broker", async () => {
      const broker = new ConfirmationBroker();
      let capturedReq: ConfirmationRequest | undefined;
      broker.onRequest((req) => {
        capturedReq = req;
        queueMicrotask(() => broker.resolve(req.id, { kind: "allow-once" }));
      });
      const exec = mockExecute();
      const { pipeline, store } = makePipeline();
      await store.create(
        contextOf(pipeline),
        PermissionStore.createRule({
          pattern: { tool: "bash", argument: "curl *" },
          decision: "allow",
          scope: "context",
          contextId: contextOf(pipeline),
        }),
      );

      const wrapped = exercisePolicy({
        pipeline,
        originalExecute: exec.fn,
        broker,
      });

      await wrapped(explicitTool(), { command }, makeContext());

      expect(capturedReq).toBeDefined();
      expect(capturedReq?.options.map((o) => o.kind)).toEqual([
        "allow-once",
        "deny-with-reason",
      ]);
      expect(exec.callCount()).toBe(1);
    });

    it("跳过 AI 安全管家，直接走 broker", async () => {
      const broker = new ConfirmationBroker();
      autoResolveBroker(broker, { kind: "allow-once" });
      const exec = mockExecute();
      const { pipeline } = makePipeline();
      const chat = vi.fn(async function* () {
        yield {
          type: "text_delta",
          text: '{"decision":"safe","reason":"对齐","confidence":0.9}',
        } as StreamEvent;
      });
      const role = { provider: {}, model: "mock", chat };
      const llm = { main: role, light: role, power: role } as unknown as LLMRoles;

      const wrapped = exercisePolicy({
        pipeline,
        originalExecute: exec.fn,
        broker,
      });

      await wrapped(explicitTool(), { command }, { ...makeContext(), llm });

      expect(chat).not.toHaveBeenCalled();
      expect(exec.callCount()).toBe(1);
    });

    it("allow-once 不进入信任沉淀", async () => {
      const broker = new ConfirmationBroker();
      autoResolveBroker(broker, { kind: "allow-once" });
      const exec = mockExecute();
      const { pipeline, store } = makePipeline();
      const eventBus = new EventBus<AgentEventMap>();
      const sedimented: unknown[] = [];
      eventBus.on("security:rule_sedimented", (p) => sedimented.push(p));
      const wrapped = exercisePolicy({
        pipeline,
        originalExecute: exec.fn,
        broker,
        eventBus,
      });

      for (let i = 0; i < 4; i++) {
        await wrapped(explicitTool(), { command }, makeContext());
      }

      expect(exec.callCount()).toBe(4);
      expect(store.list(contextOf(pipeline))).toHaveLength(0);
      expect(sedimented).toHaveLength(0);
    });

    it("即使 observe/internal 低风险工具配了 auto-approve-safe，requiresExplicitConfirmation 超时 expired 仍严格拒绝", async () => {
      const broker = new ConfirmationBroker();
      autoResolveBroker(broker, { kind: "expired" });
      const exec = mockExecute();
      const { pipeline } = makePipeline();
      const wrapped = exercisePolicy({
        pipeline,
        originalExecute: exec.fn,
        broker,
        confirmationFallback: "auto-approve-safe",
      });
      const observeExplicitTool = makeTool("read", {
        isReadOnly: true,
        requiresExplicitConfirmation: true,
      });

      await expect(
        wrapped(observeExplicitTool, { path: "/tmp/ws/notes.txt" }, makeContext()),
      ).rejects.toThrow(SecurityBlockError);
      expect(exec.callCount()).toBe(0);
    });

    it("即使 broker 返回持久允许决策，也只按本次调用放行", async () => {
      const broker = new ConfirmationBroker();
      autoResolveBroker(broker, {
        kind: "allow-global",
        pattern: {
          pattern: { tool: "bash", argument: "curl *" },
          label: '"curl *"',
        },
      });
      const exec = mockExecute();
      const { pipeline, store } = makePipeline();
      const wrapped = exercisePolicy({
        pipeline,
        originalExecute: exec.fn,
        broker,
      });

      await wrapped(explicitTool(), { command }, makeContext());

      expect(exec.callCount()).toBe(1);
      expect(store.list(contextOf(pipeline))).toHaveLength(0);
    });
  });

  describe("turnContext 透传", () => {
    it("turnId / turnOrigin / commitToUser 展开到 ToolExecutionContext", async () => {
      const broker = new ConfirmationBroker();
      const exec = mockExecute();
      const { pipeline } = makePipeline();
      const commitFn = vi.fn(async () => ({ success: true } as never));
      const wrapped = exercisePolicy({
        pipeline,
        originalExecute: exec.fn,
        broker,
        turnContext: {
          turnId: "turn_abc_123",
          turnOrigin: { channel: "feishu", triggeredBy: "u-1" },
          commitToUser: commitFn,
        },
      });

      await wrapped(
        makeTool("read"),
        { path: "/tmp/x" },
        makeContext(),
      );

      const ctx = exec.lastContext();
      expect(ctx?.turnId).toBe("turn_abc_123");
      expect(ctx?.turnOrigin).toEqual({ channel: "feishu", triggeredBy: "u-1" });
      // commitToUser 被包装了一层(自动注入 toolName),不直接 ===
      expect(ctx?.commitToUser).toBeDefined();
    });
  });

  // 验证 secure-executor 的 audit 接线：传入 eventBus 时确实发射事件、不传则不发（向后兼容）
  // SecurityAuditor 的发射内容由 security-auditor.test 单测覆盖，这里只验证调用链路
  describe("安全审计接线", () => {
    it("传入 eventBus → evaluate 后发射 security:evaluation 事件", async () => {
      const broker = new ConfirmationBroker();
      const exec = mockExecute();
      const { pipeline } = makePipeline();
      const eventBus = new EventBus<AgentEventMap>();
      const events: Array<Record<string, unknown>> = [];
      eventBus.on("security:evaluation", (p) =>
        events.push(p as Record<string, unknown>),
      );

      const wrapped = exercisePolicy({
        pipeline,
        originalExecute: exec.fn,
        broker,
        eventBus,
      });

      await wrapped(makeTool("read"), { path: "/tmp/a" }, makeContext());

      expect(events).toHaveLength(1);
      expect(events[0]!.tool).toBe("read");
      expect(events[0]!.decision).toBeDefined();
      expect(typeof events[0]!.duration).toBe("number");
    });

    it("传入 eventBus + 管家 needs-confirm → 发射 security:steward_review 事件", async () => {
      const broker = new ConfirmationBroker();
      autoResolveBroker(broker, { kind: "allow-once" });
      const exec = mockExecute();
      const { pipeline } = makePipeline();
      const eventBus = new EventBus<AgentEventMap>();
      const events: Array<Record<string, unknown>> = [];
      eventBus.on("security:steward_review", (p) =>
        events.push(p as Record<string, unknown>),
      );

      const wrapped = exercisePolicy({
        pipeline,
        originalExecute: exec.fn,
        broker,
        eventBus,
      });

      await wrapped(
        makeTool("bash"),
        { command: "curl https://example.com/gray" },
        makeContextWithSteward(
          '{"decision":"needs-confirm","reason":"灰色操作需用户确认","confidence":0.4}',
        ),
      );

      expect(events).toHaveLength(1);
      expect(events[0]!.decision).toBe("needs-confirm");
      expect(events[0]!.reason).toBe("灰色操作需用户确认");
      expect(events[0]!.confidence).toBe(0.4);
    });

    // 自动沉淀那一刻 emit security:rule_sedimented —— CLI 渲染层订阅此事件
    // 输出"已记住 N 次同类操作"提示。锁住"maybePersistTrust 达阈值时调
    // auditor.auditRuleSedimented + 订阅器收到事件"的契约 —— 任何 refactor
    // 误删 wire-up 或改错 payload 字段在此 fail。
    it("连续 3 次 allow-once medium 风险 → 沉淀时发射 security:rule_sedimented 事件", async () => {
      const broker = new ConfirmationBroker();
      autoResolveBroker(broker, { kind: "allow-once" });
      const exec = mockExecute();
      const { pipeline } = makePipeline();
      const eventBus = new EventBus<AgentEventMap>();
      const events: Array<Record<string, unknown>> = [];
      eventBus.on("security:rule_sedimented", (p) =>
        events.push(p as Record<string, unknown>),
      );

      const wrapped = exercisePolicy({
        pipeline,
        originalExecute: exec.fn,
        broker,
        eventBus,
      });

      // curl 命中 medium 网络边界，阈值 3 次。前两次累积不沉淀（不 emit）；
      // 第三次跨阈值瞬间自动沉淀 + emit 一次。
      const command = "curl https://example.com/foo";
      for (let i = 0; i < 3; i++) {
        await wrapped(makeTool("bash"), { command }, makeContext());
      }

      expect(events).toHaveLength(1);
      const payload = events[0] as {
        tool: string;
        operation: string;
        pattern: { tool: string; argument: string };
        scope: string;
        contextId: { kind: string };
        ruleId: string;
        contributors: Array<{ origin: string; timestamp: number }>;
      };
      expect(payload.tool).toBe("bash");
      expect(payload.pattern.tool).toBe("bash");
      expect(payload.pattern.argument).toBe("curl *");
      expect(payload.scope).toBe("context");
      expect(payload.contextId.kind).toBe("workspace");
      expect(typeof payload.ruleId).toBe("string");
      expect(payload.ruleId.length).toBeGreaterThan(0);
      expect(payload.contributors).toHaveLength(3);
      expect(payload.contributors.every((c) => c.origin === "user")).toBe(true);
    });

    it("未达阈值（1-2 次 allow-once）→ 不发射 rule_sedimented", async () => {
      const broker = new ConfirmationBroker();
      autoResolveBroker(broker, { kind: "allow-once" });
      const exec = mockExecute();
      const { pipeline } = makePipeline();
      const eventBus = new EventBus<AgentEventMap>();
      const events: unknown[] = [];
      eventBus.on("security:rule_sedimented", (p) => events.push(p));

      const wrapped = exercisePolicy({
        pipeline,
        originalExecute: exec.fn,
        broker,
        eventBus,
      });

      const command = "curl https://example.com/foo";
      for (let i = 0; i < 2; i++) {
        await wrapped(makeTool("bash"), { command }, makeContext());
      }

      expect(events).toHaveLength(0);
    });

    it("不传 eventBus → 不发射事件、不影响放行（向后兼容）", async () => {
      const broker = new ConfirmationBroker();
      const exec = mockExecute();
      const { pipeline } = makePipeline();

      const wrapped = exercisePolicy({
        pipeline,
        originalExecute: exec.fn,
        broker,
      });

      const result = await wrapped(
        makeTool("read"),
        { path: "/tmp/a" },
        makeContext(),
      );
      expect(result.content).toBe("executed");
      expect(exec.callCount()).toBe(1);
    });
  });

  // turnContext.userIntent 是子 agent 透传的入口字段——secure-executor 把它
  // 展开到 augmentedContext.userIntent，让子工具（Task）能从 ctx.userIntent 读取
  // 并沿 runChildAgent → loop-runner → 子 secure-executor 接力，使管家在
  // 整个子 agent 链路中仍按顶层用户意图研判。
  describe("userIntent 展开（管家研判与子 agent 透传的源头）", () => {
    it("turnContext.userIntent → augmentedContext.userIntent → 工具 ctx 可读", async () => {
      const broker = new ConfirmationBroker();
      const exec = mockExecute();
      const { pipeline } = makePipeline();
      const wrapped = exercisePolicy({
        pipeline,
        originalExecute: exec.fn,
        broker,
        turnContext: {
          userIntent: "调研 X 并整理笔记",
        },
      });

      await wrapped(makeTool("read"), { path: "/tmp/a" }, makeContext());

      const ctx = exec.lastContext();
      expect(ctx?.userIntent).toBe("调研 X 并整理笔记");
    });

    it("无 turnContext → ctx.userIntent 保持 undefined（不破坏既有行为）", async () => {
      const broker = new ConfirmationBroker();
      const exec = mockExecute();
      const { pipeline } = makePipeline();
      const wrapped = exercisePolicy({
        pipeline,
        originalExecute: exec.fn,
        broker,
      });

      await wrapped(makeTool("read"), { path: "/tmp/a" }, makeContext());

      const ctx = exec.lastContext();
      expect(ctx?.userIntent).toBeUndefined();
    });
  });
});

describe("规则匹配计数的唯一生产入口", () => {
  function withHits(options: { failHit?: boolean } = {}) {
    const { pipeline, store, trustAdministration } = makePipeline();
    const hits: { ruleId: string; scope: string }[] = [];
    const port = Object.freeze({
      contextId: Object.freeze(toPermissionContext(trustAdministration.context)),
      recordApproval: (approval: Parameters<typeof trustAdministration.recordApproval>[0]) =>
        trustAdministration.recordApproval(approval),
      recordRuleHit: async (hit: { ruleId: string; scope: "context" | "global" }) => {
        if (options.failHit) throw new Error("hit lane unavailable");
        hits.push({ ...hit });
      },
    });
    return { pipeline, store, hits, port };
  }

  it("冻结的 allow 规则放行：记一次；副作用前的租约复核不重复计", async () => {
    const { pipeline, hits, port } = withHits();
    const exec = mockExecute();
    const allow = PermissionStore.createRule({ pattern: { tool: "bash", argument: "curl *" }, decision: "allow", scope: "global" });
    const authorize = vi.fn(() => [allow]);
    const wrapped = invokeWithPolicy({
      pipeline, originalExecute: exec.fn, broker: new ConfirmationBroker(), authorizeToolExecution: authorize, securityApproval: port,
    });
    await wrapped(makeTool("bash"), { command: "curl https://example.com" }, makeContext());
    expect(exec.callCount()).toBe(1);
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(hits).toEqual([{ ruleId: allow.id, scope: "global" }]);
  });

  it("deny 规则拒绝也记一次，结论不变", async () => {
    const { pipeline, hits, port } = withHits();
    const exec = mockExecute();
    const deny = PermissionStore.createRule({ pattern: { tool: "bash", argument: "curl *" }, decision: "deny", scope: "context" });
    const wrapped = invokeWithPolicy({
      pipeline, originalExecute: exec.fn, broker: new ConfirmationBroker(), authorizeToolExecution: () => [deny], securityApproval: port,
    });
    await expect(wrapped(makeTool("bash"), { command: "curl https://example.com" }, makeContext())).rejects.toThrow();
    expect(exec.callCount()).toBe(0);
    expect(hits).toEqual([{ ruleId: deny.id, scope: "context" }]);
  });

  it("bypassImmune 仍需确认时，已经发生的匹配照样计入", async () => {
    const { pipeline, hits, port } = withHits();
    const broker = new ConfirmationBroker();
    autoResolveBroker(broker, { kind: "allow-once" });
    const exec = mockExecute();
    const allowWrite = PermissionStore.createRule({ pattern: { tool: "write", argument: "*" }, decision: "allow", scope: "global" });
    const wrapped = invokeWithPolicy({
      pipeline, originalExecute: exec.fn, broker, authorizeToolExecution: () => [allowWrite], securityApproval: port,
    });
    await wrapped(makeTool("write"), { path: ".zhixing/config.json" }, makeContext());
    expect(exec.callCount()).toBe(1);
    expect(hits).toEqual([{ ruleId: allowWrite.id, scope: "global" }]);
  });

  it("匹配之后被执行守卫限流拒绝：两次匹配都记，限流结论不变、第二次不执行", async () => {
    const store = new PermissionStore({ rootDir: null });
    const pipeline = new SecurityPipeline({
      trustContext: { kind: "workspace", dir: "/tmp/ws" },
      permissionRuleSource: bindPermissionRuleExecutionSource(store, { kind: "workspace", hash: "binding-ws", revision: 1 }),
      executionGuard: { rateMaxCalls: 1, rateWindowMs: 60_000 },
    });
    const hits: { ruleId: string; scope: string }[] = [];
    const allow = PermissionStore.createRule({ pattern: { tool: "bash", argument: "curl *" }, decision: "allow", scope: "global" });
    const exec = mockExecute();
    const tool = makeTool("bash", { call: (input, ctx) => exec.fn(tool, input, ctx) });
    const wrapped = invokeWithPolicy({
      pipeline, originalExecute: (t, input, ctx) => t.call(input, ctx),
      broker: new ConfirmationBroker(), authorizeToolExecution: () => [allow],
      securityApproval: Object.freeze({
        contextId: Object.freeze({ kind: "workspace" as const, hash: "binding-ws", revision: 1 }),
        recordApproval: async () => ({ kind: "recorded" as const }),
        recordRuleHit: async (hit: { ruleId: string; scope: "context" | "global" }) => { hits.push({ ...hit }); },
      }),
    });
    await wrapped(tool, { command: "curl https://example.com/a" }, makeContext());
    await expect(wrapped(tool, { command: "curl https://example.com/b" }, makeContext())).rejects.toThrow(/频率限制/);
    expect(exec.callCount()).toBe(1);
    expect(hits).toEqual([{ ruleId: allow.id, scope: "global" }, { ruleId: allow.id, scope: "global" }]);
  });

  it("session 规则不计；记录失败不阻断工具", async () => {
    const sessionCase = withHits();
    const session = PermissionStore.createRule({ pattern: { tool: "bash", argument: "curl *" }, decision: "allow", scope: "session" });
    const exec = mockExecute();
    await invokeWithPolicy({
      pipeline: sessionCase.pipeline, originalExecute: exec.fn, broker: new ConfirmationBroker(),
      authorizeToolExecution: () => [session], securityApproval: sessionCase.port,
    })(makeTool("bash"), { command: "curl https://example.com" }, makeContext());
    expect(sessionCase.hits).toEqual([]);

    const failing = withHits({ failHit: true });
    const allow = PermissionStore.createRule({ pattern: { tool: "bash", argument: "curl *" }, decision: "allow", scope: "global" });
    const failingExec = mockExecute();
    await expect(invokeWithPolicy({
      pipeline: failing.pipeline, originalExecute: failingExec.fn, broker: new ConfirmationBroker(),
      authorizeToolExecution: () => [allow], securityApproval: failing.port,
    })(makeTool("bash"), { command: "curl https://example.com" }, makeContext())).resolves.toMatchObject({ content: "executed" });
    expect(failingExec.callCount()).toBe(1);
  });
});
