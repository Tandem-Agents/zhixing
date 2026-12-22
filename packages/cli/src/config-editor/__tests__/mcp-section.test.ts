/**
 * mcp section + mcp-server 详情面板 handler 测试（纯逻辑，无 UI / 无异步）。
 *
 * 关键不变量：
 *   - 列表来自 config（含已停用 server），运行态按 serverId 叠加
 *   - 连接中的 server 归 ready（靠 statusText 区分），绝不 blocked——不阻塞编辑器"完成"
 *   - 启停 / 删除是 WorkingState 事务变更
 */

import { describe, expect, it, vi } from "vitest";
import type {
  McpManagementProbePort,
  McpManagementServerStatus,
} from "@zhixing-ai/core/mcp-management";
import { createInitialState, setInputBuffer } from "../state.js";
import { mcpSection } from "../sections/mcp.js";
import {
  describeMcpProbeFailure,
  handleMcpAddInputPanelKey,
  handleMcpAddPanelKey,
  handleMcpChoicesPanelKey,
  handleMcpServerPanelKey,
} from "../model/mcp.js";
import { presetToCandidate, type McpSetupCandidate } from "@zhixing-ai/core/mcp-management";
import { findMcpPreset } from "../../registries/index.js";
import type {
  ConfigModelContext,
  ConfigEditorRuntime,
  WorkingState,
} from "../types.js";

function stateWith(servers: Record<string, unknown>): WorkingState {
  return createInitialState({ mcp: { servers } } as never, {});
}

function runtimeOf(statuses: McpManagementServerStatus[]): ConfigEditorRuntime {
  return { mcpServerStatuses: () => statuses };
}

describe("mcpSection.entries", () => {
  it("prefills pending task candidates without overriding a changed user configuration", () => {
    const candidate: McpSetupCandidate = { serverId: "demo", source: "inferred", entry: { command: "node" }, secretFields: [{ key: "TOKEN", label: "令牌", hint: "安全输入", example: "" }] };
    const runtime: ConfigEditorRuntime = { mcpPending: [{ candidate, goal: "原任务", deviceId: "anchor-device", status: "needs-credentials" }] };
    const entry = mcpSection.entries(stateWith({}), runtime)[0]!;
    expect(entry.enterTarget).toMatchObject({ kind: "mcp-add", candidate, inputs: {} });
    expect(entry.state.statusText).toBe("等待安全录入凭据");
    expect(entry.enterTarget).toMatchObject({ description: "原任务：原任务；执行设备：anchor-device" });
    expect(mcpSection.entries(stateWith({ demo: { command: "changed" } }), runtime).some((item) => item.label === "继续接入 demo")).toBe(false);
  });
  // 过滤出"已接入 server"条目（排除"添加预设"入口）
  const serverEntries = (entries: ReturnType<typeof mcpSection.entries>) =>
    entries.filter((e) => e.enterTarget?.kind === "mcp-server");

  it("空配置 → 无 server 条目（只列预设 + 自定义接入入口）", () => {
    const entries = mcpSection.entries(createInitialState({}, {}));
    expect(serverEntries(entries)).toEqual([]);
    // 全是接入入口：预设候选（mcp-add）+ 统一输入（mcp-add-input）
    expect(
      entries.every(
        (e) => e.enterTarget?.kind === "mcp-add" || e.enterTarget?.kind === "mcp-add-input",
      ),
    ).toBe(true);
    expect(entries.some((e) => e.enterTarget?.kind === "mcp-add-input")).toBe(true);
  });

  it("列出 config 中全部 server（含已停用），enterTarget 指向 mcp-server", () => {
    const state = stateWith({
      github: { type: "http", url: "https://x" },
      old: { type: "stdio", command: "c", enabled: false },
    });
    const servers = serverEntries(mcpSection.entries(state));
    expect(servers.map((e) => e.label)).toEqual(["github", "old"]);
    expect(servers[0]!.enterTarget).toEqual({ kind: "mcp-server", serverId: "github" });
    // 已停用 → disabled
    expect(servers[1]!.state).toEqual({ kind: "disabled", statusText: "已停用" });
  });

  it("叠加运行态：connected 显示工具数、connecting 显示原因，均为 ready（不 blocked）", () => {
    const state = stateWith({
      a: { type: "stdio", command: "c" },
      b: { type: "stdio", command: "c" },
      c: { type: "stdio", command: "c" },
    });
    const runtime = runtimeOf([
      { serverId: "a", transport: "stdio", status: "connected", toolCount: 14 },
      { serverId: "b", transport: "stdio", status: "connecting", toolCount: 0, error: "spawn failed" },
      // c 无运行态
    ]);
    const entries = mcpSection.entries(state, runtime);
    expect(entries[0]!.state).toEqual({ kind: "ready", statusText: "已连接 · 14 工具" });
    expect(entries[1]!.state).toEqual({ kind: "ready", statusText: "连接中 · spawn failed" });
    expect(entries[2]!.state).toEqual({ kind: "ready", statusText: "已启用" });
    // 没有任何 blocked（连接中不阻塞完成）
    expect(entries.every((e) => e.state.kind !== "blocked")).toBe(true);
  });

  it("shows partial tool rejection without disabling a connected server", () => {
    const state = stateWith({ a: { type: "stdio", command: "c" } });
    const runtime = runtimeOf([{ serverId: "a", transport: "stdio", status: "connected",
      toolCount: 1, error: "已跳过参数规则不受支持的工具" }]);
    expect(mcpSection.entries(state, runtime)[0]!.state)
      .toEqual({ kind: "ready", statusText: "已连接 · 1 工具 · 已跳过参数规则不受支持的工具" });
  });

  it("列表来源是 config——已停用 server 不在 serverStatuses 也仍出现", () => {
    const state = stateWith({ off: { type: "stdio", command: "c", enabled: false } });
    // runtime 不含 off（停用 server 不受管），列表仍要列出它供重新启用
    const servers = serverEntries(mcpSection.entries(state, runtimeOf([])));
    expect(servers.map((e) => e.label)).toEqual(["off"]);
  });

  it("未接入的预设列为'添加 X'入口；已接入的不重复列", () => {
    // 已装 github，未装 notion
    const state = stateWith({ github: { type: "http", url: "https://x" } });
    const entries = mcpSection.entries(state);
    const labels = entries.map((e) => e.label);
    expect(labels).toContain("github"); // 已接入 server
    expect(labels).toContain("添加 Notion"); // 未接入预设
    expect(labels).not.toContain("添加 GitHub"); // github 已接入、不重复
    const target = entries.find((e) => e.label === "添加 Notion")?.enterTarget;
    expect(target).toMatchObject({ kind: "mcp-add", label: "Notion", fieldIndex: 0 });
    if (target?.kind === "mcp-add") {
      // 预设作为"预填候选"进入同一接入面板
      expect(target.candidate.serverId).toBe("notion");
      expect(target.inputs).toEqual({});
    }
  });
});

describe("handleMcpAddPanelKey — 接入向导", () => {
  const desc = {
    kind: "mcp-add" as const,
    candidate: presetToCandidate(findMcpPreset("github")!),
    inputs: {} as Record<string, string>,
    fieldIndex: 0,
  };
  const okProbe: McpManagementProbePort = {
    isServerIdValid: () => true,
    probe: async () => ({ ok: true }),
  };
  const failProbe: McpManagementProbePort = {
    isServerIdValid: () => true,
    probe: async () => ({ ok: false, error: "401 bad token" }),
  };
  function ctxWith(
    mcpProbe?: ConfigEditorRuntime["mcpProbe"],
  ): ConfigModelContext {
    return { runtime: mcpProbe ? { mcpProbe } : {} } as unknown as ConfigModelContext;
  }

  it("字符累积；空 Enter 不前进；Esc 取消", () => {
    const s0 = createInitialState({}, {});
    const typed = handleMcpAddPanelKey(ctxWith(okProbe), s0, desc, {
      type: "char",
      ch: "g",
    });
    expect(typed.type).toBe("stay");
    if (typed.type === "stay") expect(typed.state.inputBuffer).toBe("g");
    expect(
      handleMcpAddPanelKey(ctxWith(okProbe), s0, desc, { type: "enter" }).type,
    ).toBe("stay");
    expect(
      handleMcpAddPanelKey(ctxWith(okProbe), s0, desc, { type: "escape" }).type,
    ).toBe("pop");
  });

  it("Enter（有输入）→ loading；run 验证成功 → 写盘 + pop", async () => {
    const s0 = setInputBuffer(createInitialState({}, {}), "ghp_abc");
    const action = handleMcpAddPanelKey(ctxWith(okProbe), s0, desc, { type: "enter" });
    expect(action.type).toBe("loading");
    if (action.type !== "loading") return;
    const result = await action.run(new AbortController().signal, () => {});
    expect(result.type).toBe("pop");
    if (result.type === "pop") {
      expect(result.state.config.mcp?.servers?.github?.url).toBe(
        "https://api.githubcopilot.com/mcp/",
      );
      expect(result.state.credentials.mcp?.github?.Authorization).toBe("Bearer ghp_abc");
      expect(result.state.inputBuffer).toBe("");
    }
  });

  it("run 验证失败 → replace 回带 error 的 mcp-add、保留输入、不写盘", async () => {
    const s0 = setInputBuffer(createInitialState({}, {}), "ghp_bad");
    const action = handleMcpAddPanelKey(ctxWith(failProbe), s0, desc, { type: "enter" });
    expect(action.type).toBe("loading");
    if (action.type !== "loading") return;
    const result = await action.run(new AbortController().signal, () => {});
    expect(result.type).toBe("replace");
    if (result.type === "replace") {
      // 探测原文不直接给用户：按类别给中文原因与下一步
      expect(result.panel).toMatchObject({ kind: "mcp-add", error: "服务拒绝了凭据：请检查填写的密钥是否正确。" });
      if (result.panel.kind === "mcp-add") {
        expect(result.panel.candidate.serverId).toBe("github");
      }
      expect(result.state.inputBuffer).toBe("ghp_bad"); // 保留供修改重试
      expect(result.state.config.mcp?.servers?.github).toBeUndefined(); // 失败不写盘
    }
  });

  it("验证失败后 Esc 回到来源输入并带回原文；未失败时 Esc 照旧退回", () => {
    const s0 = createInitialState({}, {});
    const failed = { ...desc, error: "启动命令运行后立即退出了", source: "node ./missing-server.mjs" };
    const back = handleMcpAddPanelKey(ctxWith(okProbe), s0, failed, { type: "escape" });
    expect(back.type).toBe("replace");
    if (back.type === "replace") {
      expect(back.panel).toEqual({ kind: "mcp-add-input" });
      expect(back.state.inputBuffer).toBe("node ./missing-server.mjs");
    }
    expect(handleMcpAddPanelKey(ctxWith(okProbe), s0, { ...desc, source: "github" }, { type: "escape" }).type).toBe("pop");
  });

  it("探测失败按类别说明：受限地址、启动即退出、未知原因不外露原文", () => {
    expect(describeMcpProbeFailure("SSRF blocked: 127.0.0.1 is in restricted network 127.0.0.0/8", "http")).toContain("受限网络");
    expect(describeMcpProbeFailure("MCP error -32000: Connection closed", "stdio")).toContain("启动命令运行后立即退出了");
    const unknown = describeMcpProbeFailure("weird internal failure token=abc", "http");
    expect(unknown).toContain("连接验证没有通过");
    expect(unknown).not.toContain("token=abc");
  });

  it("未注入 probe → 防御性 replace 报错", () => {
    const s0 = setInputBuffer(createInitialState({}, {}), "x");
    const action = handleMcpAddPanelKey(ctxWith(undefined), s0, desc, { type: "enter" });
    expect(action.type).toBe("replace");
  });

  it("多字段：非末字段 Enter 推进到下一字段并累积，末字段才验证", async () => {
    const candidate: McpSetupCandidate = {
      serverId: "two-key",
      entry: { type: "stdio", command: "npx", args: ["-y", "x"] },
      secretFields: [
        { key: "A", label: "A", hint: "", example: "" },
        { key: "B", label: "B", hint: "", example: "" },
      ],
      source: "inferred",
    };
    const d0 = { kind: "mcp-add" as const, candidate, inputs: {} as Record<string, string>, fieldIndex: 0 };

    // 字段 0 输入 av → Enter：推进到字段 1、累积 A、清输入，不验证
    const s0 = setInputBuffer(createInitialState({}, {}), "av");
    const step = handleMcpAddPanelKey(ctxWith(okProbe), s0, d0, { type: "enter" });
    expect(step.type).toBe("replace");
    if (step.type !== "replace" || step.panel.kind !== "mcp-add") return;
    expect(step.panel.fieldIndex).toBe(1);
    expect(step.panel.inputs).toEqual({ A: "av" });
    expect(step.state.inputBuffer).toBe("");

    // 字段 1（末）输入 bv → Enter：带 {A,B} 走验证 loading
    const s1 = setInputBuffer(createInitialState({}, {}), "bv");
    const last = handleMcpAddPanelKey(ctxWith(okProbe), s1, step.panel, { type: "enter" });
    expect(last.type).toBe("loading");
    if (last.type !== "loading") return;
    const result = await last.run(new AbortController().signal, () => {});
    expect(result.type).toBe("pop");
    if (result.type === "pop") {
      expect(result.state.credentials.mcp?.["two-key"]).toEqual({ A: "av", B: "bv" });
    }
  });
});

describe("handleMcpAddInputPanelKey — 统一输入接入", () => {
  const inputDesc = { kind: "mcp-add-input" as const };
  const okCandidate: McpSetupCandidate = {
    serverId: "linear",
    entry: { type: "stdio", command: "npx", args: ["-y", "linear-mcp"] },
    secretFields: [{ key: "LINEAR_KEY", label: "Linear Key", hint: "", example: "" }],
    source: "inferred",
  };
  const ctxResolve = (
    resolve: ConfigEditorRuntime["mcpResolve"],
  ): ConfigModelContext =>
    ({ runtime: { mcpResolve: resolve } }) as unknown as ConfigModelContext;
  const ctxFail = ctxResolve(async () => ({ ok: false, error: "x" }));

  it("字符累积；空 Enter 不前进；Esc 取消", () => {
    const s0 = createInitialState({}, {});
    const typed = handleMcpAddInputPanelKey(ctxFail, s0, inputDesc, { type: "char", ch: "a" });
    expect(typed.type).toBe("stay");
    if (typed.type === "stay") expect(typed.state.inputBuffer).toBe("a");
    expect(handleMcpAddInputPanelKey(ctxFail, s0, inputDesc, { type: "enter" }).type).toBe("stay");
    expect(handleMcpAddInputPanelKey(ctxFail, s0, inputDesc, { type: "escape" }).type).toBe("pop");
  });

  it("Enter → loading；解析成功 → replace 为 mcp-add 候选面板（成功后 pop 回主列表）", async () => {
    const s0 = setInputBuffer(createInitialState({}, {}), "linear-mcp");
    const ctx = ctxResolve(async () => ({ ok: true, candidate: okCandidate }));
    const action = handleMcpAddInputPanelKey(ctx, s0, inputDesc, { type: "enter" });
    expect(action.type).toBe("loading");
    if (action.type !== "loading") return;
    const result = await action.run(new AbortController().signal, () => {});
    expect(result.type).toBe("replace");
    if (result.type === "replace" && result.panel.kind === "mcp-add") {
      expect(result.panel.candidate.serverId).toBe("linear");
      expect(result.panel.fieldIndex).toBe(0);
      expect(result.panel.inputs).toEqual({});
    }
  });

  it("解析失败 → replace 回带 error，保留输入供修改", async () => {
    const s0 = setInputBuffer(createInitialState({}, {}), "??");
    const ctx = ctxResolve(async () => ({ ok: false, error: "推断失败" }));
    const action = handleMcpAddInputPanelKey(ctx, s0, inputDesc, { type: "enter" });
    if (action.type !== "loading") return;
    const result = await action.run(new AbortController().signal, () => {});
    expect(result.type).toBe("replace");
    if (result.type === "replace") {
      expect(result.panel).toMatchObject({ kind: "mcp-add-input", error: "推断失败" });
      expect(result.state.inputBuffer).toBe("??");
    }
  });

  it("撞名 → replace 提示已存在、不导航（不静默覆盖）", async () => {
    const s0 = setInputBuffer(stateWith({ linear: { type: "stdio", command: "c" } }), "linear-mcp");
    const ctx = ctxResolve(async () => ({ ok: true, candidate: okCandidate }));
    const action = handleMcpAddInputPanelKey(ctx, s0, inputDesc, { type: "enter" });
    if (action.type !== "loading") return;
    const result = await action.run(new AbortController().signal, () => {});
    expect(result.type).toBe("replace");
    if (result.type === "replace" && result.panel.kind === "mcp-add-input") {
      expect(result.panel.error).toContain("已存在");
    }
  });

  it("未注入 mcpResolve → 防御性 replace 报错", () => {
    const s0 = setInputBuffer(createInitialState({}, {}), "x");
    const ctx = { runtime: {} } as unknown as ConfigModelContext;
    const action = handleMcpAddInputPanelKey(ctx, s0, inputDesc, { type: "enter" });
    expect(action.type).toBe("replace");
  });

  it("搜索引导出 choices → replace 为候选选择面板", async () => {
    const s0 = setInputBuffer(createInitialState({}, {}), "context7");
    const ctx = ctxResolve(async () => ({
      ok: true,
      choices: [{ name: "@upstash/context7-mcp", summary: "Context7", reason: "主流" }],
    }));
    const action = handleMcpAddInputPanelKey(ctx, s0, inputDesc, { type: "enter" });
    if (action.type !== "loading") return;
    const result = await action.run(new AbortController().signal, () => {});
    expect(result.type).toBe("replace");
    if (result.type === "replace" && result.panel.kind === "mcp-choices") {
      expect(result.panel.choices[0]?.name).toBe("@upstash/context7-mcp");
      expect(result.panel.selectedIndex).toBe(0);
    }
  });
});

describe("handleMcpChoicesPanelKey — 候选选择 + 阶段2 提取", () => {
  const choices = [
    { name: "@upstash/context7-mcp", summary: "Context7", reason: "主流" },
    { name: "ctx7", summary: "CLI", reason: "次之" },
  ];
  const choicesDesc = { kind: "mcp-choices" as const, choices, selectedIndex: 0 };
  const cand: McpSetupCandidate = {
    serverId: "context7-mcp",
    entry: { type: "stdio", command: "npx", args: ["-y", "@upstash/context7-mcp"] },
    secretFields: [],
    source: "inferred",
  };
  const ctxExtract = (
    extract: ConfigEditorRuntime["mcpExtract"],
  ): ConfigModelContext =>
    ({ runtime: { mcpExtract: extract } }) as unknown as ConfigModelContext;
  const s0 = createInitialState({}, {});

  it("↑↓ 移动高亮（环绕）", () => {
    const ctx = ctxExtract(async () => ({ ok: true, candidate: cand }));
    const down = handleMcpChoicesPanelKey(ctx, s0, choicesDesc, { type: "arrow-down" });
    if (down.type === "replace" && down.panel.kind === "mcp-choices") {
      expect(down.panel.selectedIndex).toBe(1);
    }
    const up = handleMcpChoicesPanelKey(ctx, s0, choicesDesc, { type: "arrow-up" });
    if (up.type === "replace" && up.panel.kind === "mcp-choices") {
      expect(up.panel.selectedIndex).toBe(1); // 从 0 向上环绕到末项
    }
  });

  it("Esc → replace 回输入框重输", () => {
    const ctx = ctxExtract(async () => ({ ok: true, candidate: cand }));
    const action = handleMcpChoicesPanelKey(ctx, s0, choicesDesc, { type: "escape" });
    expect(action.type).toBe("replace");
    if (action.type === "replace") expect(action.panel.kind).toBe("mcp-add-input");
  });

  it("Enter 选中 → loading → mcpExtract → mcp-add 候选面板", async () => {
    const extract = vi.fn(async (_name: string) => ({ ok: true as const, candidate: cand }));
    const action = handleMcpChoicesPanelKey(ctxExtract(extract), s0, choicesDesc, { type: "enter" });
    expect(action.type).toBe("loading");
    if (action.type !== "loading") return;
    const result = await action.run(new AbortController().signal, () => {});
    expect(extract.mock.calls[0]?.[0]).toBe("@upstash/context7-mcp");
    expect(result.type).toBe("replace");
    if (result.type === "replace" && result.panel.kind === "mcp-add") {
      expect(result.panel.candidate.serverId).toBe("context7-mcp");
    }
  });

  it("提取失败 → 原地回显错误、留在候选列表", async () => {
    const extract = vi.fn(async () => ({ ok: false as const, error: "没有可用的设置说明" }));
    const action = handleMcpChoicesPanelKey(ctxExtract(extract), s0, choicesDesc, { type: "enter" });
    if (action.type !== "loading") return;
    const result = await action.run(new AbortController().signal, () => {});
    if (result.type === "replace" && result.panel.kind === "mcp-choices") {
      expect(result.panel.error).toContain("没有可用的设置说明");
    }
  });

  it("未注入 mcpExtract → 防御性回显错误", () => {
    const ctx = { runtime: {} } as unknown as ConfigModelContext;
    const action = handleMcpChoicesPanelKey(ctx, s0, choicesDesc, { type: "enter" });
    expect(action.type).toBe("replace");
    if (action.type === "replace" && action.panel.kind === "mcp-choices") {
      expect(action.panel.error).toContain("未注入");
    }
  });
});

describe("handleMcpServerPanelKey", () => {
  const desc = { kind: "mcp-server", serverId: "x" } as const;
  const base = stateWith({ x: { type: "stdio", command: "c" } });

  it("启停（cursor 0 + Enter）翻转 enabled、stay", () => {
    const r = handleMcpServerPanelKey(base, desc, { index: 0 }, { type: "enter" });
    expect(r.action.type).toBe("stay");
    if (r.action.type === "stay") {
      expect(r.action.state.config.mcp?.servers?.x?.enabled).toBe(false);
    }
  });

  it("删除（cursor 1 + Enter）移除 server、pop", () => {
    const r = handleMcpServerPanelKey(base, desc, { index: 1 }, { type: "enter" });
    expect(r.action.type).toBe("pop");
    if (r.action.type === "pop") {
      expect(r.action.state.config.mcp?.servers?.x).toBeUndefined();
    }
  });

  it("方向键在两个动作间环绕", () => {
    expect(
      handleMcpServerPanelKey(base, desc, { index: 0 }, { type: "arrow-up" }).cursor,
    ).toEqual({ index: 1 });
    expect(
      handleMcpServerPanelKey(base, desc, { index: 1 }, { type: "arrow-down" }).cursor,
    ).toEqual({ index: 0 });
  });

  it("Esc → pop（不改 state）；Ctrl+C → exit cancelled", () => {
    expect(handleMcpServerPanelKey(base, desc, { index: 0 }, { type: "escape" }).action.type).toBe("pop");
    const c = handleMcpServerPanelKey(base, desc, { index: 0 }, { type: "ctrl-c" }).action;
    expect(c.type).toBe("exit");
    if (c.type === "exit") expect(c.result.kind).toBe("cancelled");
  });
});
