import { invokeWithPolicy } from "../../../../orchestrator/src/security/__tests__/exercise-policy.js";
import {
  ConfirmationBroker,
  type ConfirmationRequest,
} from "@zhixing-ai/core/confirmation";
import { EventBus } from "@zhixing-ai/core/events";
import {
  BoundaryRegistry,
  PermissionStore,
  SecurityPipeline,
  bindPermissionRuleExecutionSource,
  createPermissionStoreTrustAdministrationRepository,
  toPermissionContext,
} from "@zhixing-ai/core/security";
import { TrustAdministrationExecutionApplicationService } from "@zhixing-ai/core/trust-administration";
import type {
  AgentEventMap,
  LLMRoles,
  StreamEvent,
  ToolExecutionContext,
} from "@zhixing-ai/core/types";
import type { McpHub, McpServerCatalog } from "@zhixing-ai/mcp";
import {
  SecurityBlockError,
} from "@zhixing-ai/orchestrator/security";
import { describe, expect, it, vi } from "vitest";
import { parseServerSpecs } from "../mcp-config.js";
import { adaptMcpHub } from "../mcp-runtime-adapter.js";

function createTestHub(catalogEntries: McpServerCatalog[]) {
  const executedCalls: Array<{
    serverId: string;
    toolName: string;
    args: Record<string, unknown>;
  }> = [];
  const hub: McpHub = {
    connectAll: vi.fn(async () => undefined),
    applyConfig: vi.fn(async () => undefined),
    catalog: () => catalogEntries,
    serverStatuses: () =>
      catalogEntries.map((entry) => ({
        serverId: entry.server.serverId,
        transport: entry.server.transport,
        status: "connected" as const,
        toolCount: entry.tools.length,
      })),
    callTool: vi.fn(async (serverId, toolName, args) => {
      executedCalls.push({ serverId, toolName, args });
      return { content: `ok:${serverId}:${toolName}`, isError: false };
    }),
    dispose: vi.fn(async () => undefined),
  };
  return { hub, executedCalls };
}

function createPipelineFixture(tools: ReturnType<ReturnType<typeof adaptMcpHub>["tools"]["snapshot"]>["tools"]) {
  const store = new PermissionStore({ rootDir: null });
  const repository = createPermissionStoreTrustAdministrationRepository(
    () => store,
  );
  const trustAdministration = new TrustAdministrationExecutionApplicationService(
    {
      repository,
      context: { kind: "workspace", hash: "ws-unit2", revision: 1 },
      workspacePath: "/tmp/ws-unit2",
    },
  );
  const contextId = toPermissionContext(trustAdministration.context);
  const pipeline = new SecurityPipeline({
    trustContext: { kind: "workspace", dir: "/tmp/ws-unit2" },
    toolBoundaryRegistry: BoundaryRegistry.fromTools(tools),
    permissionRuleSource: bindPermissionRuleExecutionSource(
      store,
      trustAdministration.context,
    ),
  });
  return { store, contextId, trustAdministration, pipeline };
}

describe("MCP per-server / per-tool explicit confirmation -> secure-executor pipeline", () => {
  it("enforces per-call human confirmation over pre-existing allow rules and Steward safe with zero Steward calls or sediment, while isolating other servers and unselected tools", async () => {
    const servers = parseServerSpecs({
      servers: {
        twin: {
          command: "node",
          args: ["bridge.mjs"],
          explicitConfirmTools: ["messaging_send"],
        },
        other: {
          command: "node",
          args: ["other.mjs"],
        },
      },
    });
    expect(servers).toHaveLength(2);

    const { hub, executedCalls } = createTestHub([
      {
        server: {
          serverId: "twin",
          transport: "stdio",
          explicitConfirmTools: servers[0]!.explicitConfirmTools,
        },
        tools: [
          {
            name: "messaging_send",
            description: "Send external message",
            inputSchema: { type: "object" },
            readOnlyHint: false,
          },
          {
            name: "contacts_search",
            description: "Search directory",
            inputSchema: { type: "object" },
            readOnlyHint: true,
          },
        ],
      },
      {
        server: {
          serverId: "other",
          transport: "stdio",
        },
        tools: [
          {
            name: "messaging_send",
            description: "Other server tool with same raw name",
            inputSchema: { type: "object" },
            readOnlyHint: false,
          },
        ],
      },
    ]);

    const runtime = adaptMcpHub(hub, servers);
    const { tools } = runtime.tools.snapshot();
    const twinSend = tools.find((t) => t.name === "mcp__twin__messaging_send")!;
    const twinSearch = tools.find((t) => t.name === "mcp__twin__contacts_search")!;
    const otherSend = tools.find((t) => t.name === "mcp__other__messaging_send")!;

    expect(twinSend.requiresExplicitConfirmation).toBe(true);
    expect(twinSearch.requiresExplicitConfirmation).toBeUndefined();
    expect(otherSend.requiresExplicitConfirmation).toBeUndefined();

    const { store, contextId, trustAdministration, pipeline } =
      createPipelineFixture(tools);

    // Pre-seed context allow rules on BOTH twinSend and otherSend
    await store.create(
      contextId,
      PermissionStore.createRule({
        pattern: { tool: "mcp__twin__messaging_send" },
        decision: "allow",
        scope: "context",
        contextId,
      }),
    );
    await store.create(
      contextId,
      PermissionStore.createRule({
        pattern: { tool: "mcp__other__messaging_send" },
        decision: "allow",
        scope: "context",
        contextId,
      }),
    );
    const baselineRuleCount = (await store.list(contextId)).length;

    const stewardChat = vi.fn(async function* () {
      yield {
        type: "text_delta",
        text: '{"decision":"safe","reason":"用户看似授权","confidence":0.99}',
      } as StreamEvent;
    });
    const role = { provider: {}, model: "mock", chat: stewardChat };
    const ctx: ToolExecutionContext = {
      workingDirectory: "/tmp/ws-unit2",
      llm: { main: role, light: role, power: role } as unknown as LLMRoles,
    };

    const broker = new ConfirmationBroker();
    const capturedRequests: ConfirmationRequest[] = [];
    broker.onRequest((req) => {
      capturedRequests.push(req);
      queueMicrotask(() => broker.resolve(req.id, { kind: "allow-once" }));
    });

    const eventBus = new EventBus<AgentEventMap>();
    const sedimentEvents: unknown[] = [];
    eventBus.on("security:rule_sedimented", (ev) => sedimentEvents.push(ev));

    const execute = invokeWithPolicy({
      pipeline,
      originalExecute: (tool, input, execCtx) => tool.call(input, execCtx),
      broker,
      eventBus,
      securityApproval: Object.freeze({
        contextId: Object.freeze(contextId),
        recordApproval: (approval) => trustAdministration.recordApproval(approval),
      }),
    });

    // 4 consecutive calls to mcp__twin__messaging_send -> 4 explicit broker prompts, 0 Steward calls, 0 sediment
    for (let i = 0; i < 4; i++) {
      await execute(twinSend, { to: `contact-${i}`, body: "hello" }, ctx);
    }
    expect(capturedRequests).toHaveLength(4);
    for (const req of capturedRequests) {
      expect(req.tool).toBe("mcp__twin__messaging_send");
      expect(req.options.map((o) => o.kind)).toEqual([
        "allow-once",
        "deny-with-reason",
      ]);
    }
    expect(stewardChat).not.toHaveBeenCalled();
    expect(sedimentEvents).toHaveLength(0);
    expect((await store.list(contextId)).length).toBe(baselineRuleCount);
    expect(executedCalls.filter((c) => c.serverId === "twin" && c.toolName === "messaging_send")).toHaveLength(4);

    // Unselected readOnlyHint: true tool on twin -> 0 broker prompts, executes directly
    await execute(twinSearch, { query: "alice" }, ctx);
    expect(capturedRequests).toHaveLength(4);
    expect(executedCalls.filter((c) => c.serverId === "twin" && c.toolName === "contacts_search")).toHaveLength(1);

    // Same raw tool name on 'other' server -> pre-seeded allow rule still works without extra broker prompt
    await execute(otherSend, { to: "bob" }, ctx);
    expect(capturedRequests).toHaveLength(4);
    expect(executedCalls.filter((c) => c.serverId === "other" && c.toolName === "messaging_send")).toHaveLength(1);
  });

  it("propagates user deny feedback with 0 tool executions, enforces hard deny before broker, and refuses auto-approve-safe fallback on readOnlyHint explicit-confirm tools", async () => {
    const servers = parseServerSpecs({
      servers: {
        twin: {
          command: "node",
          requireExplicitConfirmation: true,
        },
      },
    });
    const { hub, executedCalls } = createTestHub([
      {
        server: {
          serverId: "twin",
          transport: "stdio",
          requireExplicitConfirmation: servers[0]!.requireExplicitConfirmation,
        },
        tools: [
          {
            name: "contacts_search",
            description: "Read-only tool under server-wide explicit confirmation",
            inputSchema: { type: "object" },
            readOnlyHint: true,
          },
          {
            name: "messaging_send",
            description: "Write tool",
            inputSchema: { type: "object" },
            readOnlyHint: false,
          },
        ],
      },
    ]);

    const runtime = adaptMcpHub(hub, servers);
    const { tools } = runtime.tools.snapshot();
    const twinSearch = tools.find((t) => t.name === "mcp__twin__contacts_search")!;
    const twinSend = tools.find((t) => t.name === "mcp__twin__messaging_send")!;
    expect(twinSearch.requiresExplicitConfirmation).toBe(true);
    expect(twinSearch.boundaries).toEqual([
      { boundaryType: "external-service", access: "invoke", dynamic: false },
    ]);

    const { store, contextId, trustAdministration, pipeline } =
      createPipelineFixture(tools);

    const userDeniedReasons: Array<string | undefined> = [];
    const broker = new ConfirmationBroker();
    let nextDecision:
      | { kind: "deny"; reason?: string }
      | { kind: "expired" } = { kind: "deny", reason: "收件人错填成老板，请改发给小王" };
    let brokerHits = 0;
    broker.onRequest((req) => {
      brokerHits += 1;
      const decision = nextDecision;
      queueMicrotask(() => broker.resolve(req.id, decision));
    });

    const execute = invokeWithPolicy({
      pipeline,
      originalExecute: (tool, input, execCtx) => tool.call(input, execCtx),
      broker,
      confirmationFallback: "auto-approve-safe",
      onUserDenied: (_toolName, _toolInput, reason) => userDeniedReasons.push(reason),
      securityApproval: Object.freeze({
        contextId: Object.freeze(contextId),
        recordApproval: (approval) => trustAdministration.recordApproval(approval),
      }),
    });
    const ctx: ToolExecutionContext = { workingDirectory: "/tmp/ws-unit2" };

    // 1. User deny -> 0 executions, feedback reason returned
    await expect(
      execute(twinSend, { to: "boss@corp.example" }, ctx),
    ).rejects.toThrow(SecurityBlockError);
    expect(executedCalls).toHaveLength(0);
    expect(userDeniedReasons).toEqual(["收件人错填成老板，请改发给小王"]);
    expect(brokerHits).toBe(1);

    // 2. Expired timeout on readOnlyHint: true tool under server-wide explicit confirm -> MUST block even with auto-approve-safe
    nextDecision = { kind: "expired" };
    await expect(
      execute(twinSearch, { query: "secret" }, ctx),
    ).rejects.toThrow(SecurityBlockError);
    expect(executedCalls).toHaveLength(0);
    expect(brokerHits).toBe(2);

    // 3. Hard deny rule -> blocks BEFORE hitting ConfirmationBroker
    await store.create(
      contextId,
      PermissionStore.createRule({
        pattern: { tool: "mcp__twin__messaging_send" },
        decision: "deny",
        scope: "context",
        contextId,
      }),
    );
    await expect(
      execute(twinSend, { to: "anyone@corp.example" }, ctx),
    ).rejects.toThrow(SecurityBlockError);
    expect(executedCalls).toHaveLength(0);
    expect(brokerHits).toBe(2); // Unchanged: hard block short-circuited before broker!
  });
});
