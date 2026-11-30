import type { ToolExecutionContext } from "@zhixing-ai/core";
import { describe, expect, it } from "vitest";
import { mapServerTools } from "../mapping.js";
import type { McpCallFn, McpServerContext, McpToolDescriptor } from "../types.js";

const ctx: ToolExecutionContext = { workingDirectory: "/tmp" };
const noop: McpCallFn = async () => ({ content: "" });

const stdioGithub: McpServerContext = { serverId: "github", transport: "stdio" };

function desc(
  partial: Partial<McpToolDescriptor> & { name: string },
): McpToolDescriptor {
  return { inputSchema: { type: "object", properties: {} }, ...partial };
}

describe("mapServerTools — 字段映射", () => {
  it("只读工具：可并发、access=query、自动放行语义", () => {
    const t = mapServerTools(stdioGithub, [desc({ name: "list", readOnlyHint: true })], noop)[0]!;
    expect(t.name).toBe("mcp__github__list");
    // 确认面的可读名与终端过程行同一规则：“工具（服务）”
    expect(t.confirmationDisplayContext?.toolDisplayName).toBe("list（github）");
    expect(t.isReadOnly).toBe(true);
    expect(t.isParallelSafe).toBe(true);
    expect(t.boundaries).toEqual([
      { boundaryType: "external-service", access: "query", dynamic: false },
    ]);
  });

  it("非只读工具（fail-closed 缺省）：不可并发、access=invoke", () => {
    const t = mapServerTools(stdioGithub, [desc({ name: "create" })], noop)[0]!;
    expect(t.isReadOnly).toBe(false);
    expect(t.isParallelSafe).toBe(false);
    expect(t.boundaries![0]!.access).toBe("invoke");
  });

  it("固定声明 needsPermission 与 maxResultChars", () => {
    const t = mapServerTools(stdioGithub, [desc({ name: "x" })], noop)[0]!;
    expect(t.needsPermission).toBe(true);
    expect(t.maxResultChars).toBe(100_000);
  });

  it("interruptBehavior 随 server.transport：stdio→grace / http→cancel", () => {
    const stdio = mapServerTools(stdioGithub, [desc({ name: "x" })], noop)[0]!;
    const http = mapServerTools(
      { serverId: "github", transport: "http" },
      [desc({ name: "x" })],
      noop,
    )[0]!;
    expect(stdio.interruptBehavior).toBe("grace");
    expect(http.interruptBehavior).toBe("cancel");
  });

  it("描述超长截断到 2048", () => {
    const t = mapServerTools(
      stdioGithub,
      [desc({ name: "x", description: "z".repeat(3000) })],
      noop,
    )[0]!;
    expect(t.description.length).toBe(2048);
  });

  it("inputSchema：合规 object 透传同引用，异常顶层兜底为空 object", () => {
    const schema = { type: "object", properties: { a: { type: "string" } } };
    expect(
      mapServerTools(stdioGithub, [desc({ name: "x", inputSchema: schema })], noop)[0]!.inputSchema,
    ).toBe(schema);
    expect(
      mapServerTools(stdioGithub, [desc({ name: "x", inputSchema: "not-object" })], noop)[0]!
        .inputSchema,
    ).toEqual({ type: "object" });
  });

  it("permissionArgumentKey：取 required 中第一个 string 字段（跳过非 string）", () => {
    const t = mapServerTools(
      stdioGithub,
      [
        desc({
          name: "x",
          inputSchema: {
            type: "object",
            properties: { count: { type: "number" }, url: { type: "string" } },
            required: ["count", "url"],
          },
        }),
      ],
      noop,
    )[0]!;
    expect(t.permissionArgumentKey).toBe("url");
  });

  it("permissionArgumentKey：无 required string 字段 → 不设（回退默认启发式）", () => {
    const t = mapServerTools(
      stdioGithub,
      [
        desc({
          name: "x",
          inputSchema: {
            type: "object",
            properties: { count: { type: "number" } },
            required: ["count"],
          },
        }),
      ],
      noop,
    )[0]!;
    expect(t.permissionArgumentKey).toBeUndefined();
  });
});

describe("mapServerTools — 命名与去重", () => {
  it("工具名经消毒后再拼接", () => {
    const t = mapServerTools(stdioGithub, [desc({ name: "create.issue" })], noop)[0]!;
    expect(t.name).toBe("mcp__github__create_issue");
  });

  it("同 server 消毒后重名加 -2 / -3 后缀", () => {
    const tools = mapServerTools(
      stdioGithub,
      [desc({ name: "a.b" }), desc({ name: "a/b" }), desc({ name: "a b" })],
      noop,
    );
    expect(tools.map((t) => t.name)).toEqual([
      "mcp__github__a_b",
      "mcp__github__a_b-2",
      "mcp__github__a_b-3",
    ]);
  });
});

describe("mapServerTools — call 转发", () => {
  it("转发 MCP 原始工具名（非消毒名）并透传 abortSignal", async () => {
    const calls: Array<{ server: string; tool: string; signal?: AbortSignal }> = [];
    const callTool: McpCallFn = async (server, tool, _input, opts) => {
      calls.push({ server, tool, signal: opts.signal });
      return { content: "ok" };
    };
    const t = mapServerTools(stdioGithub, [desc({ name: "create.issue" })], callTool)[0]!;
    const controller = new AbortController();

    const result = await t.call(
      { title: "hi" },
      { workingDirectory: "/tmp", abortSignal: controller.signal },
    );

    expect(result).toEqual({ content: "ok" });
    expect(calls[0]).toEqual({
      server: "github",
      tool: "create.issue", // 原始名，未消毒
      signal: controller.signal,
    });
  });

  it("非 abort 异常被防御性转成 isError，不冒泡", async () => {
    const callTool: McpCallFn = async () => {
      throw new Error("boom");
    };
    const t = mapServerTools(stdioGithub, [desc({ name: "x" })], callTool)[0]!;
    const result = await t.call({}, ctx);
    expect(result.isError).toBe(true);
    expect(result.content).toContain("boom");
    expect(result.content).toContain("mcp__github__x");
  });

  it("abort 触发时让异常冒泡（交 tool-executor 统一中断），不吞成 isError", async () => {
    const callTool: McpCallFn = async () => {
      throw new Error("aborted by user");
    };
    const t = mapServerTools(stdioGithub, [desc({ name: "x" })], callTool)[0]!;
    const controller = new AbortController();
    controller.abort();
    await expect(
      t.call({}, { workingDirectory: "/tmp", abortSignal: controller.signal }),
    ).rejects.toThrow("aborted by user");
  });
});

describe("mapServerTools — 逐服务/逐原始工具显式本人确认映射", () => {
  it("explicitConfirmTools 按 serverId + MCP 原始工具名精确匹配（非消毒名），未选工具与同名异服工具不受影响", () => {
    const githubWithPolicy: McpServerContext = {
      serverId: "github",
      transport: "stdio",
      explicitConfirmTools: ["create.issue"],
    };
    const otherServerSameTool: McpServerContext = {
      serverId: "gitlab",
      transport: "stdio",
    };

    const ghTools = mapServerTools(
      githubWithPolicy,
      [
        desc({ name: "create.issue" }),
        desc({ name: "create_issue" }), // 消毒后同形但原始名不同，不得误匹配！
        desc({ name: "list.issues", readOnlyHint: true }),
      ],
      noop,
    );
    const glTools = mapServerTools(
      otherServerSameTool,
      [desc({ name: "create.issue" })],
      noop,
    );

    expect(ghTools[0]!.name).toBe("mcp__github__create_issue");
    expect(ghTools[0]!.requiresExplicitConfirmation).toBe(true);
    expect(ghTools[0]!.boundaries![0]!.access).toBe("invoke");

    expect(ghTools[1]!.name).toBe("mcp__github__create_issue-2");
    expect(ghTools[1]!.requiresExplicitConfirmation).toBeUndefined();

    expect(ghTools[2]!.requiresExplicitConfirmation).toBeUndefined();
    expect(ghTools[2]!.boundaries![0]!.access).toBe("query");

    // 同名另一 server 未配置 explicitConfirmTools → 不设 requiresExplicitConfirmation
    expect(glTools[0]!.name).toBe("mcp__gitlab__create_issue");
    expect(glTools[0]!.requiresExplicitConfirmation).toBeUndefined();
  });

  it("requireExplicitConfirmation: true 覆盖整服务（含 readOnlyHint:true 工具升级为 invoke 防超时免批）", () => {
    const strictServer: McpServerContext = {
      serverId: "vault",
      transport: "http",
      requireExplicitConfirmation: true,
    };
    const tools = mapServerTools(
      strictServer,
      [
        desc({ name: "read_secret_summary", readOnlyHint: true }),
        desc({ name: "rotate_key", readOnlyHint: false }),
      ],
      noop,
    );
    expect(tools[0]!.requiresExplicitConfirmation).toBe(true);
    expect(tools[0]!.isReadOnly).toBe(true);
    expect(tools[0]!.boundaries![0]!.access).toBe("invoke");
    expect(tools[1]!.requiresExplicitConfirmation).toBe(true);
    expect(tools[1]!.boundaries![0]!.access).toBe("invoke");
  });
});
