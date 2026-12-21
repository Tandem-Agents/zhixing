import { describe, expect, it, vi } from "vitest";
import { createRuntimeExecution } from "@zhixing-ai/runtime-host";
import { createBuiltinToolPort } from "@zhixing-ai/tools-builtin";
import { adaptMcpHub } from "../../runtime/mcp-runtime-adapter.js";
import { buildSystemPrompt } from "@zhixing-ai/orchestrator/runtime";
import { WORKING_MODE_TEXT } from "../workscene-agent-guidance.js";
import { ZHIXING_IDENTITY, ZHIXING_VALUES } from "../zhixing-agent-profile.js";
import {
  WorksceneApplicationError,
  type WorksceneConversationRuntimeProjection,
} from "@zhixing-ai/core/workscene/application";
import {
  createAnchorRuntimeCapabilityCatalog,
  createWorksceneConversationRuntimeFactory,
  createAnchorRuntimeProjectionAssembly,
  selectFrozenRuntimeCapabilities,
  projectConversationCapabilitiesForDevice,
} from "../workscene-runtime-projection.js";

function scene(
  overrides: Partial<
    Extract<WorksceneConversationRuntimeProjection, { readonly kind: "scene" }>
  > = {},
): Extract<WorksceneConversationRuntimeProjection, { readonly kind: "scene" }> {
  return {
    kind: "scene",
    scene: { sceneId: "scene-1", name: "写作场景" },
    workspace: null,
    ...overrides,
  };
}

function fixture(mcpTools = {
  snapshot: () => ({
    tools: [{ name: "mcp__alpha__tool" }],
    serverIds: ["alpha", "beta"],
  }),
} as never, communicationTools: readonly import("@zhixing-ai/core").ToolDefinition[] = [],
extensionTools: readonly import("@zhixing-ai/core").ToolDefinition[] = [],
logTools: readonly import("@zhixing-ai/core").ToolDefinition[] = []) {
  const workscenes = {} as never;
  const extraTools = {
    taskListService: {},
    assembleTools: () => [
      { name: "schedule" },
      { name: "task_list" },
    ],
  } as never;
  const capabilities = createAnchorRuntimeCapabilityCatalog({
    logTools,
    extensionTools,
    communicationTools,
    extraTools,
    mcpTools,
    scheduler: {} as never,
  });
  const securityExecution = Object.freeze({
    bind: vi.fn((context) => Object.freeze({ create: vi.fn(), context })),
  });
  const createGuidanceLifecycle = vi.fn((sceneId?: string) => Object.freeze({
    id: sceneId === undefined ? "guidance-main" : `guidance-scene:${sceneId}`,
  }));
  return createAnchorRuntimeProjectionAssembly({
    logTools,
    extensionTools,
    communicationTools,
    agentIdentity: { displayName: "知行" },
    capabilities,
    workscenes,
    worksceneAssignmentTools: {} as never,
    extraTools,
    mcpTools,
    scheduler: {} as never,
    skillArtifacts: {} as never,
    createToolImplementation: vi.fn((binding) =>
      Object.freeze({ create: vi.fn(), binding }) as never),
    securityExecution: securityExecution as never,
    createGuidanceLifecycle,
  });
}

describe("Workscene product runtime projection", () => {
  const jobWorkspace = { deviceId: "device-1", bindingRef: "binding-1", workspaceBindingRevision: 3 };

  it("isolates one unsupported MCP schema before signing, mounting or sending a model request", async () => {
    const callTool = vi.fn(async () => ({ content: "unused" }));
    const { tools } = adaptMcpHub({
      catalog: () => [{ server: { serverId: "demo", transport: "http" }, tools: [
        { name: "time", inputSchema: { type: "object", properties: { when: { type: "string", format: "date-time" } } } },
        { name: "echo", inputSchema: { type: "object" } },
      ] }],
      callTool,
    } as never);
    const assembly = fixture(tools as never);
    const allowed = "mcp__demo__echo", unavailable = "mcp__demo__time";
    const job = { kind: "agent-turn" as const, prompt: "task", tools: [unavailable] };
    expect(assembly.jobCapabilities().tools).toContain(allowed);
    expect(assembly.jobCapabilities().tools).not.toContain(unavailable);
    expect(() => assembly.job(job, { tools: [unavailable], mcpServers: ["demo"] }, null)).toThrow("unavailable tools");
    const mounted = assembly.main().runtimeTools.extraTools.filter(tool => tool.name.startsWith("mcp__"));
    expect(mounted.map(t => t.name)).toEqual([allowed]);
    const requests: string[][] = [];
    const engine = createRuntimeExecution({
      model: () => ({ canContinue: () => false, async *stream(req) {
        requests.push(req.tools.map(t => t.name));
        yield { type: "text_delta", text: "ok" };
        yield { type: "turn_end", stopReason: "end_turn" };
      } }),
      tools: (items, workingDirectory) => createBuiltinToolPort(items, { workingDirectory }),
    });
    const messages = [{ role: "user", content: [{ type: "text", text: "hello" }] }];
    const answer = await engine.run({
      messages, tools: mounted, envelope: {
        modelInput: { messages }, identity: { turnIndex: 0 }, control: {}, correctness: {}, observation: {},
      },
      provider: { id: "fixture", models: [], async *chat() {} }, model: "test",
      toolContext: { workingDirectory: "." }, systemPrompt: () => "plain",
    } as never);
    expect(answer.agentResult.reason).toBe("completed");
    expect(requests).toEqual([[allowed]]);
    expect(callTool).not.toHaveBeenCalled();
  });

  it("signs only runnable job defaults without a workspace, keeps explicit empty and refuses incompatible grants", () => {
    const assembly = fixture();
    const job = { kind: "agent-turn", prompt: "task" } as const;
    const frozen = assembly.jobCapabilities();
    expect(frozen.tools).not.toContain("read");
    const selected = (tools: string[]) => assembly.job({ ...job, tools }, { tools, mcpServers: [] }, null);
    expect(() => selected(["Task"])).toThrow("unavailable tools: Task");
    expect(selected(["Task", "web_fetch"]).profile.enabledTools).toEqual(["web_fetch", "Task"]);
    expect(assembly.job(job, frozen, null).profile.enabledTools).toContain("web_fetch");
    expect(assembly.job({ ...job, tools: [] }, { tools: [], mcpServers: [] }, null).profile.enabledTools).toEqual([]);
    for (const workspace of [null, undefined])
      expect(() => assembly.job(job, { tools: ["read"], mcpServers: [] }, workspace)).toThrow("unavailable tools");
  });
  it("uses the signed connection or role before instruction defaults", () => {
    const assembly = fixture();
    const job = {
      kind: "agent-turn", prompt: "task", model: "legacy",
      modelSelection: { mode: "follow-role", role: "light", maxOutputPreference: 73 },
    } as const;
    const grants = { tools: [], mcpServers: [] };
    const model = { mode: "connection", connectionId: "signed", model: "owned", maxOutputPreference: 71 } as const;
    const explicit = assembly.job(job, grants, null, model);
    expect(explicit.modelSelection).toEqual({ ...model, mode: "override" });
    expect(explicit.modelOverride).toBeUndefined();
    expect(explicit.primaryRoleOverrides).toBeUndefined();
    expect(assembly.job(job, grants, null)).toMatchObject({
      primaryRole: "light", primaryRoleOverrides: { maxOutputPreference: 73 },
    });
  });
  it("projects logs into applicable local/remote runtimes while respecting frozen job grants", () => {
    const tools = ["log_search", "log_read"].map(name => ({ name }) as import("@zhixing-ai/core").ToolDefinition);
    const assembly = fixture(undefined, [], [], tools);
    const manifest = assembly.jobCapabilities();
    expect(() => assembly.job({ kind: "agent-turn", prompt: "trace" },
      { tools: ["Task", "log_search", "log_read"], mcpServers: [] })).toThrow("unavailable tools: Task");
    for (const projection of [assembly.main(), assembly.scene({ scene: scene().scene, absolutePath: null }), assembly.ephemeral(), assembly.job({ kind: "agent-turn", prompt: "trace" }, manifest)]) {
      for (const tool of tools) expect(projection.runtimeTools.extraTools).toContainEqual(tool);
    }
    const denied = assembly.job({ kind: "agent-turn", prompt: "trace", tools: ["read"] }, { tools: ["read"], mcpServers: [] }, jobWorkspace);
    expect(denied.runtimeTools.extraTools).toEqual([]);
    const names = tools.map(tool => tool.name);
    expect(projectConversationCapabilitiesForDevice({ profile: { tools: names, mcpServers: [], providerIds: [] }, ownerDeviceId: "anchor", executorDeviceId: "executor", capabilities: { tools: names, mcpServers: [] } }).tools).toEqual([...names].sort());
  });
  it("provides extension management in main/work and remote projections without widening frozen jobs", () => {
    const tools = ["extension", "extension_connect"].map(name => ({ name }) as import("@zhixing-ai/core").ToolDefinition);
    const assembly = fixture(undefined, [], tools);
    for (const tool of tools) {
      expect(assembly.main().runtimeTools.extraTools).toContainEqual(tool);
      expect(assembly.scene({ scene: scene().scene, absolutePath: null }).runtimeTools.extraTools).toContainEqual(tool);
      expect(assembly.ephemeral().runtimeTools.extraTools).not.toContainEqual(tool);
      expect(assembly.jobCapabilities().tools).not.toContain(tool.name);
      expect(assembly.capabilityCatalog().tools).toContain(tool.name);
    }
    const names = tools.map(tool => tool.name);
    expect(projectConversationCapabilitiesForDevice({ profile: { tools: names, mcpServers: [], providerIds: [] },
      ownerDeviceId: "owner", executorDeviceId: "remote", capabilities: { tools: names, mcpServers: [] } }).tools).toEqual(names);
  });
  it("binds communication in main/work, keeps it portable and excludes jobs", () => {
    const communication = { name: "conversation" } as import("@zhixing-ai/core").ToolDefinition;
    const assembly = fixture(undefined, [communication]);
    expect(assembly.main().runtimeTools.extraTools).toContainEqual(communication);
    expect(assembly.scene({ scene: scene().scene, absolutePath: null }).runtimeTools.extraTools).toContainEqual(communication);
    expect(assembly.ephemeral().runtimeTools.extraTools).not.toContainEqual(communication);
    expect(assembly.jobCapabilities().tools).not.toContain("conversation");
    expect(assembly.capabilityCatalog().tools).toContain("conversation");
    const projected = projectConversationCapabilitiesForDevice({ profile: { tools: ["conversation"], mcpServers: [], providerIds: [] }, ownerDeviceId: "owner", executorDeviceId: "remote", capabilities: { tools: ["conversation"], mcpServers: [] } });
    expect(projected.tools).toEqual(["conversation"]);
  });
  it("signs new jobs from the current job-only inventory and preserves old manifests", () => {
    let servers = ["alpha"];
    const assembly = fixture({ snapshot: () => ({ tools: servers.map(id => ({ name: `mcp__${id}__tool` })), serverIds: [...servers] }) } as never);
    const old = assembly.jobCapabilities();
    servers = ["alpha", "beta"];
    const fresh = assembly.jobCapabilities();
    expect(fresh.tools).toContain("mcp__beta__tool");
    expect(fresh.tools).not.toContain("workmode_enter");
    expect(fresh.tools).not.toContain("mcp_connect");
    const frozen = assembly.job({ kind: "agent-turn", prompt: "task" }, old);
    expect(frozen.runtimeTools.extraTools.map(t => t.name)).not.toContain("mcp__beta__tool");
    expect(frozen.runtimeTools.executionMcpServers).toEqual(["alpha"]);
    const explicit = assembly.job({ kind: "agent-turn", prompt: "task", tools: ["read"] }, { tools: ["read"], mcpServers: [] }, jobWorkspace);
    expect(explicit.runtimeTools.extraTools).toEqual([]);
    expect(explicit.runtimeTools.executionMcpServers).toEqual([]);
    expect(() => assembly.job({ kind: "agent-turn", prompt: "task", tools: ["read"] }, old)).toThrow("frozen manifest");
  });
  it("projects device-local MCP without silently dropping a portable capability", () => {
    const profile = { tools: ["read", "mcp_connect", "schedule", "workscene_task_stop", "mcp__owner__tool"], mcpServers: ["owner"], providerIds: ["provider"] };
    const input = { profile, ownerDeviceId: "anchor", executorDeviceId: "remote", capabilities: { tools: ["mcp__remote__tool"], mcpServers: ["remote"] } };
    expect(projectConversationCapabilitiesForDevice(input)).toEqual({ tools: ["mcp__remote__tool", "read", "workscene_task_stop"], mcpServers: ["remote"], providerIds: ["provider"] });
    expect(projectConversationCapabilitiesForDevice({ ...input, executorDeviceId: "anchor" })).toBe(profile);
  });
  it("keeps isolated support free of personal guidance, skill indexes and default workspace", async () => {
    const projection = fixture().main(null, true);
    expect(projection.lifecycle).toEqual([]);
    expect(projection.workspace).toBe(null);
    expect(projection.profile.enabledTools).not.toContain("read");
    const read = vi.fn();
    expect((await projection.windowPrompt.project({ read } as never)).content).toContain("system:知行系统认知");
    expect(read).not.toHaveBeenCalled();
  });
  it("does not widen already-issued tool/server sets after additive activation", () => {
    const current = fixture().main();
    const frozen = selectFrozenRuntimeCapabilities(current, { tools: ["workscene_list"], mcpServers: [] } as never);
    expect(frozen.runtimeTools.extraTools.map((tool) => tool.name)).toEqual(["workscene_list"]);
    expect(frozen.runtimeTools.executionMcpServers).toEqual([]);
    expect(current.runtimeTools.extraTools.some((tool) => tool.name === "mcp__alpha__tool")).toBe(true);
    expect(frozen.windowPrompt).toBe(current.windowPrompt);
    expect(frozen.securityExecution).toBe(current.securityExecution);
  });
  it("forms frozen main and scene projections with the exact product tool split", async () => {
    const assembly = fixture();
    const main = assembly.main();
    const withWorkspace = assembly.scene({
      scene: scene().scene,
      absolutePath: "/workspace",
    });
    const withoutWorkspace = assembly.scene({
      scene: scene({
        scene: { sceneId: "scene-2", name: "纯对话场景" },
      }).scene,
      absolutePath: null,
    });

    expect(Object.isFrozen(main)).toBe(true);
    expect((main.runtimeTools.implementation as never as { binding: unknown }).binding)
      .toMatchObject({ kind: "assignment", mode: "main" });
    expect(Object.isFrozen(withWorkspace.profile)).toBe(true);
    expect(withWorkspace.profile.instructions).toContain(ZHIXING_IDENTITY);
    expect(withoutWorkspace.profile.instructions).toContain("单纯切换视图时使用 workmode_exit");
    expect(withoutWorkspace.profile.instructions).toContain("受托任务的结果自动回到原对话");
    expect(main.runtimeTools.extraTools.map((tool) => tool.name).sort()).toEqual([
      "mcp__alpha__tool",
      "propose_advancement",
      "schedule",
      "task_list",
      "workmode_enter",
      "workscene_change_approve",
      "workscene_list",
      "workscene_task_list",
      "workscene_task_stop",
    ]);
    const mainSystemPrompt = buildSystemPrompt({
      profile: main.profile, tools: [...main.runtimeTools.extraTools], cwd: "/workspace",
    });
    expect(mainSystemPrompt).not.toContain(WORKING_MODE_TEXT);
    expect(main.runtimeTools.extraTools.every((tool) => tool.systemPromptGuidance === undefined)).toBe(true);
    expect(withWorkspace.runtimeTools.extraTools.every((tool) => tool.systemPromptGuidance === undefined)).toBe(true);
    expect(withoutWorkspace.runtimeTools.extraTools.every((tool) => tool.systemPromptGuidance === undefined)).toBe(true);
    expect(withWorkspace.runtimeTools.extraTools.map((tool) => tool.name).sort()).toEqual([
      "mcp__alpha__tool",
      "propose_advancement",
      "schedule",
      "task_list",
      "workmode_exit",
      "workscene_clear_workdir_current",
      "workscene_rename_current",
      "workscene_set_workdir_current",
      "workscene_task_list",
      "workscene_task_stop",
    ]);
    expect(withWorkspace.workspace).toBe("/workspace");
    expect(withWorkspace.primaryRole).toBe("power");
    expect(withWorkspace).not.toHaveProperty("runtimeIdentity");
    expect(withWorkspace.securityExecution).toMatchObject({
      context: { sceneId: "scene-1" },
    });
    expect((main.securityExecution as never as { context: unknown }).context).toEqual({});
    const binding = { deviceId: "device-1", bindingRef: "binding-1", workspaceBindingRevision: 3 };
    expect((assembly.main("/workspace", false, binding).securityExecution as never as { context: unknown }).context)
      .toEqual({ workspace: binding });
    // job 的范围同样只从清单工作区推导：有绑定按工作区，没有才主范围
    const capabilities = assembly.jobCapabilities();
    expect((assembly.job({ kind: "agent-turn", prompt: "task" }, capabilities).securityExecution as never as { context: unknown }).context)
      .toEqual({});
    expect((assembly.job({ kind: "agent-turn", prompt: "task" }, capabilities, binding).securityExecution as never as { context: unknown }).context)
      .toEqual({ workspace: binding });
    expect((withWorkspace.runtimeTools.implementation as never as { binding: unknown }).binding)
      .toMatchObject({ kind: "assignment", mode: "work" });
    const query = {
      read: vi.fn(async () => ({
        kind: "skill-catalog",
        catalogRevision: 4,
        entries: [
          {
            id: "main-skill",
            name: "Main Skill",
            description: "ZX_MAIN_PRODUCT_SKILL",
            source: "own",
            mode: "main",
            pinned: false,
            disabled: false,
            createdAt: "2026-09-06T00:00:00.000Z",
            usage: null,
            contentRef: "a".repeat(64),
            revision: 1,
            digest: "b".repeat(64),
          },
          {
            id: "work-skill",
            name: "Work Skill",
            description: "ZX_WORK_PRODUCT_SKILL",
            source: "own",
            mode: "work",
            pinned: false,
            disabled: false,
            createdAt: "2026-09-06T00:00:00.000Z",
            usage: null,
            contentRef: "c".repeat(64),
            revision: 1,
            digest: "d".repeat(64),
          },
        ],
      })),
    } as never;
    const mainPrompt = await main.windowPrompt.project(query);
    const workPrompt = await withWorkspace.windowPrompt.project(query);
    expect(mainPrompt.content).toContain(
      "ZX_MAIN_PRODUCT_SKILL",
    );
    expect(mainPrompt.content).not.toContain(
      "ZX_WORK_PRODUCT_SKILL",
    );
    expect(workPrompt.content).toContain(
      "ZX_WORK_PRODUCT_SKILL",
    );
    expect(workPrompt.content).not.toContain(
      "ZX_MAIN_PRODUCT_SKILL",
    );
    expect(withWorkspace.lifecycle?.map((entry) => entry.id)).toEqual([
      "guidance-scene:scene-1",
    ]);
    for (const projection of [main, withWorkspace, withoutWorkspace]) {
      expect(projection.profile.instructions).toContain(ZHIXING_IDENTITY);
      expect(projection.profile.delegationInstructions).toBe(ZHIXING_VALUES);
    }
    expect(withWorkspace.profile.instructions).toContain('当前工作场景名称："写作场景"');
    expect(withWorkspace.profile.enabledTools).toContain("read");
    expect(withWorkspace.profile.enabledTools).toContain("skill_admit");
    expect(withoutWorkspace.workspace).toBeNull();
    expect(withoutWorkspace.profile.enabledTools).not.toContain("read");
    expect(withoutWorkspace.profile.enabledTools).not.toContain("skill_admit");
  });

  it("forms ephemeral and durable-job projections from the same exact product facts", async () => {
    const assembly = fixture();
    const ephemeral = assembly.ephemeral();
    const allJob = assembly.job({} as never, assembly.jobCapabilities());
    const restrictedJob = assembly.job({
      tools: ["read", "schedule", "mcp__alpha__tool"],
      model: "job-model",
    } as never, { tools: ["read", "schedule", "mcp__alpha__tool"], mcpServers: ["alpha", "beta"] }, jobWorkspace);

    expect(ephemeral.runtimeTools.extraTools.map((tool) => tool.name)).toEqual([
      "schedule",
      "task_list",
      "mcp__alpha__tool",
    ]);
    expect(ephemeral.runtimeTools.executionMcpServers).toEqual(["alpha", "beta"]);
    for (const projection of [ephemeral, allJob, restrictedJob]) {
      expect(buildSystemPrompt({ tools: [...projection.runtimeTools.extraTools], cwd: "/workspace" }))
        .not.toContain(WORKING_MODE_TEXT);
    }
    expect((ephemeral.runtimeTools.implementation as never as { binding: unknown }).binding)
      .toMatchObject({ kind: "assignment", mode: "main" });
    expect(allJob.runtimeTools.extraTools.map(tool => tool.name)).toEqual(["schedule","mcp__alpha__tool"]);
    expect(assembly.jobCapabilities().tools).not.toContain("task_list");
    expect(restrictedJob.profile.enabledTools).toEqual(["read"]);
    expect(restrictedJob.profile.instructions).toContain(ZHIXING_IDENTITY);
    expect(allJob.profile.instructions).toContain(ZHIXING_IDENTITY);
    expect(restrictedJob.profile.delegationInstructions).toBe(ZHIXING_VALUES);
    expect(restrictedJob.runtimeTools.extraTools.map((tool) => tool.name)).toEqual([
      "schedule",
      "mcp__alpha__tool",
    ]);
    expect(restrictedJob.runtimeTools.executionMcpServers).toEqual(["alpha", "beta"]);
    expect(restrictedJob.modelOverride).toBe("job-model");
    expect(allJob.hasWorkspace).toBe(false);
    expect(restrictedJob.hasWorkspace).toBe(true);
    const ephemeralPrompt = await ephemeral.windowPrompt.project();
    const jobPrompt = await allJob.windowPrompt.project();
    expect(ephemeralPrompt.content).toBe(
      jobPrompt.content,
    );
    expect(ephemeralPrompt.content).toContain("提炼技能");
    expect(() => assembly.job({ tools: ["unknown-tool"] } as never, { tools: ["unknown-tool"], mcpServers: [] })).toThrow(
      "Job requested unavailable tools: unknown-tool",
    );
  });

  it("derives capability catalog from the same projections and base assembler", () => {
    const catalog = fixture().capabilityCatalog();

    expect(Object.isFrozen(catalog)).toBe(true);
    expect(catalog.mcpServers).toEqual(["alpha", "beta"]);
    expect(catalog.tools).toEqual([...catalog.tools].sort());
    for (const name of [
      "read",
      "schedule",
      "task_list",
      "mcp__alpha__tool",
      "workmode_enter",
      "workmode_exit",
      "workscene_change_approve",
      "workscene_list",
      "workscene_rename_current",
      "workscene_set_workdir_current",
      "workscene_clear_workdir_current",
      // 推进提议常驻会话运行时；冻结的执行画像按目录过滤工具，目录缺它就装不进运行
      "propose_advancement",
    ]) {
      expect(catalog.tools).toContain(name);
    }
  });

  it("takes one current MCP snapshot for every runtime projection", () => {
    const snapshot = vi.fn()
      .mockReturnValueOnce({
        tools: [{ name: "mcp__first__tool" }],
        serverIds: ["first"],
      })
      .mockReturnValueOnce({
        tools: [{ name: "mcp__second__tool" }],
        serverIds: ["second"],
      });
    const assembly = fixture({ snapshot } as never);

    expect(assembly.ephemeral()).toMatchObject({
      runtimeTools: { executionMcpServers: ["first"] },
    });
    expect(assembly.ephemeral()).toMatchObject({
      runtimeTools: { executionMcpServers: ["second"] },
    });
    expect(snapshot).toHaveBeenCalledTimes(2);
  });
});

describe("Anchor conversation runtime routing", () => {
  it("routes main plus scene with supplied, absent and resolved workspace", async () => {
    const projections = fixture();
    const issued: unknown[] = [];
    const resolveWorkspaceRoot = vi.fn(async () => "/resolved");
    const prepareWorkspaceRoot = vi.fn(async () => {});
    const projectConversationRuntime = vi.fn(async ({ conversationId }) => {
      if (!conversationId.startsWith("ws:")) return { kind: "main" as const };
      if (conversationId.includes("no-workspace")) {
        return scene({ scene: { sceneId: "scene-2", name: "无目录" } });
      }
      return scene({
        workspace: { deviceId: "device-1", bindingRef: "binding-1" },
      });
    });
    const create = createWorksceneConversationRuntimeFactory({
      issue: async (projection) => {
        issued.push(projection);
        return { marker: "runtime" } as never;
      },
      projections,
      projectConversationRuntime,
      resolveWorkspaceRoot,
      prepareWorkspaceRoot,
    });

    await create("conversation-main", { workspaceRoot: "/main" });
    await create("ws:scene-1:provided", { workspaceRoot: "/provided" });
    await create("ws:scene-2:no-workspace");
    await create("ws:scene-1:resolved");
    // owner 侧不带环境建主对话运行时：与执行侧默认相同，不回落到配置根
    await create("conversation-main-owner");

    expect(issued).toHaveLength(5);
    expect(issued[4]).toMatchObject({ workspace: null, primaryRole: "main" });
    expect(issued[0]).toMatchObject({ workspace: "/main", primaryRole: "main" });
    expect(issued[1]).toMatchObject({ workspace: "/provided", primaryRole: "power" });
    expect(issued[2]).toMatchObject({ workspace: null, primaryRole: "power" });
    expect(issued[3]).toMatchObject({ workspace: "/resolved", primaryRole: "power" });
    expect(resolveWorkspaceRoot).toHaveBeenCalledTimes(1);
    expect(resolveWorkspaceRoot).toHaveBeenCalledWith(
      "scene-1",
      { deviceId: "device-1", bindingRef: "binding-1" },
    );
    expect(prepareWorkspaceRoot).toHaveBeenCalledWith("scene-1", "/resolved");
    expect(projectConversationRuntime).toHaveBeenCalledTimes(6);
  });

  it("fails before publication when reread loses the scene workspace", async () => {
    const issue = vi.fn(async () => ({}) as never);
    const projectConversationRuntime = vi
      .fn()
      .mockResolvedValueOnce(scene({
        workspace: { deviceId: "device-1", bindingRef: "binding-1" },
      }))
      .mockResolvedValueOnce(scene());
    const create = createWorksceneConversationRuntimeFactory({
      issue,
      projections: fixture(),
      projectConversationRuntime,
      resolveWorkspaceRoot: vi.fn(),
      prepareWorkspaceRoot: async () => {},
    });

    await expect(create("ws:scene-1:primary")).rejects.toThrow(
      '工作场景 "scene-1" 的工作区无法在当前 executor 解析',
    );
    expect(issue).not.toHaveBeenCalled();
  });

  it("fails before publication when the routed scene no longer exists", async () => {
    const issue = vi.fn(async () => ({}) as never);
    const create = createWorksceneConversationRuntimeFactory({
      issue,
      projections: fixture(),
      projectConversationRuntime: async () => {
        throw new WorksceneApplicationError(
          "not-found",
          '工作场景 "scene-gone" 不存在,无法装配会话',
        );
      },
      resolveWorkspaceRoot: vi.fn(),
      prepareWorkspaceRoot: vi.fn(),
    });

    await expect(create("ws:scene-gone:primary")).rejects.toThrow(
      '工作场景 "scene-gone" 不存在,无法装配会话',
    );
    expect(issue).not.toHaveBeenCalled();
  });

  it("uses the first scene snapshot while the reread supplies only the resolved root", async () => {
    const projections = fixture();
    const issue = vi.fn<Parameters<typeof createWorksceneConversationRuntimeFactory>[0]["issue"]>(async () => ({}) as never);
    const projectConversationRuntime = vi
      .fn()
      .mockResolvedValueOnce(scene({
        scene: { sceneId: "scene-1", name: "首次名称" },
        workspace: { deviceId: "device-1", bindingRef: "binding-old" },
      }))
      .mockResolvedValueOnce(scene({
        scene: { sceneId: "scene-1", name: "更新后名称" },
        workspace: { deviceId: "device-1", bindingRef: "binding-new" },
      }));
    const resolveWorkspaceRoot = vi.fn(async () => "/updated-binding-root");
    const create = createWorksceneConversationRuntimeFactory({
      issue,
      projections,
      projectConversationRuntime,
      resolveWorkspaceRoot,
      prepareWorkspaceRoot: async () => {},
    });

    await create("ws:scene-1:primary");

    const projection = issue.mock.calls[0]![0];
    expect(projection.workspace).toBe("/updated-binding-root");
    expect(projection.profile.instructions).toContain('当前工作场景名称："首次名称"');
    expect(resolveWorkspaceRoot).toHaveBeenCalledWith(
      "scene-1",
      { deviceId: "device-1", bindingRef: "binding-new" },
    );
  });

  it("does not publish when product projection construction fails", async () => {
    const issue = vi.fn(async () => ({}) as never);
    const failure = new Error("projection failed");
    const projections = {
      main: vi.fn(() => {
        throw failure;
      }),
      scene: vi.fn(),
      ephemeral: vi.fn(),
      job: vi.fn(),
      capabilityCatalog: vi.fn(),
    } as never;
    const create = createWorksceneConversationRuntimeFactory({
      issue,
      projections,
      projectConversationRuntime: vi.fn(async () => ({ kind: "main" as const })),
      resolveWorkspaceRoot: vi.fn(),
      prepareWorkspaceRoot: vi.fn(),
    });

    await expect(create("conversation-main")).rejects.toBe(failure);
    expect(issue).not.toHaveBeenCalled();
  });

  it("issues owner-side power projection with workspace:null while preserving workspace tools for remote-device scenes", async () => {
    const projections = fixture();
    const issued: Parameters<
      Parameters<typeof createWorksceneConversationRuntimeFactory>[0]["issue"]
    >[0][] = [];
    const resolveWorkspaceRoot = vi.fn(async () => "/local-root");
    const prepareWorkspaceRoot = vi.fn(async () => {});
    const create = createWorksceneConversationRuntimeFactory({
      issue: async (projection) => {
        issued.push(projection);
        return { marker: "runtime" } as never;
      },
      projections,
      localDeviceId: "device-anchor",
      projectConversationRuntime: async ({ conversationId }) => {
        if (conversationId === "ws:scene-remote:primary") {
          return scene({
            scene: { sceneId: "scene-remote", name: "远端工作场景" },
            workspace: { deviceId: "device-remote", bindingRef: "binding-remote" },
          });
        }
        return scene({
          scene: { sceneId: "scene-local", name: "本机工作场景" },
          workspace: { deviceId: "device-anchor", bindingRef: "binding-local" },
        });
      },
      resolveWorkspaceRoot,
      prepareWorkspaceRoot,
    });

    await create("ws:scene-remote:primary");
    expect(resolveWorkspaceRoot).not.toHaveBeenCalled();
    expect(prepareWorkspaceRoot).not.toHaveBeenCalled();
    expect(issued[0]).toMatchObject({ workspace: null, primaryRole: "power" });
    expect(issued[0]!.profile.enabledTools).toEqual(
      expect.arrayContaining(["read", "write", "bash", "skill_materialize"]),
    );

    await create("ws:scene-local:primary");
    expect(resolveWorkspaceRoot).toHaveBeenCalledWith(
      "scene-local",
      { deviceId: "device-anchor", bindingRef: "binding-local" },
    );
    expect(prepareWorkspaceRoot).toHaveBeenCalledWith("scene-local", "/local-root");
    expect(issued[1]).toMatchObject({ workspace: "/local-root", primaryRole: "power" });
  });
});
