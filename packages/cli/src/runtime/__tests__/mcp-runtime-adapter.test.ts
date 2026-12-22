import type { ToolExecutionContext } from "@zhixing-ai/core";
import type { McpHub, McpServerCatalog, McpServerStatus } from "@zhixing-ai/mcp";
import { describe, expect, it, vi } from "vitest";
import { adaptMcpHub } from "../mcp-runtime-adapter.js";

function hubFixture() {
  let catalog: McpServerCatalog[] = [{
    server: { serverId: "demo", transport: "stdio" },
    tools: [{
      name: "read.item",
      description: "Read one item",
      inputSchema: { type: "object", properties: { id: { type: "string" } } },
      readOnlyHint: true,
    }],
  }];
  let statuses: McpServerStatus[] = [{
    serverId: "demo",
    transport: "stdio",
    status: "connected",
    toolCount: 1,
  }];
  const connectAll = vi.fn(async () => undefined);
  const dispose = vi.fn(async () => undefined);
  const callTool = vi.fn<McpHub["callTool"]>(async () => ({ content: "ok" }));
  const hub: McpHub = {
    connectAll,
    applyConfig: vi.fn(async () => undefined),
    catalog: () => catalog,
    serverStatuses: () => statuses,
    serverStatusesV2: () => statuses,
    callTool,
    dispose,
  };
  return {
    hub,
    connectAll,
    dispose,
    callTool,
    replaceCatalog(next: McpServerCatalog[]) {
      catalog = next;
    },
    replaceStatuses(next: McpServerStatus[]) {
      statuses = next;
    },
  };
}

describe("Host MCP runtime adapter", () => {
  it("adds without replacing existing connections and keeps issued projections frozen", async () => {
    const fixture = hubFixture();
    const firstSpec = { serverId: "demo", transport: "stdio" as const, command: "node" };
    const runtime = adaptMcpHub(fixture.hub, [firstSpec]);
    const issued = runtime.tools.snapshot();
    const nextSpec = { serverId: "next", transport: "http" as const, url: "https://example.org/mcp" };
    await Promise.all([runtime.lifecycle.add!({ ...nextSpec, credentials: {} }), runtime.lifecycle.add!({ ...nextSpec, credentials: {} })]);
    expect(fixture.hub.applyConfig).toHaveBeenCalledExactlyOnceWith([firstSpec, nextSpec]);
    await expect(runtime.lifecycle.add!({ ...firstSpec, command: "different", credentials: {} })).rejects.toThrow("替换");
    fixture.replaceCatalog([{ server: nextSpec, tools: [{ name: "new", inputSchema: {} }] }]);
    expect(issued.tools.map((tool) => tool.name)).toEqual(["mcp__demo__read_item"]);
    expect(runtime.tools.snapshot().tools[0]!.name).toBe("mcp__next__new");
    await runtime.lifecycle.close();
    await expect(runtime.lifecycle.add!({ ...nextSpec, credentials: {} })).rejects.toThrow("关闭");
  });
  it("projects one frozen coherent catalog and preserves call/security metadata", async () => {
    const fixture = hubFixture();
    const runtime = adaptMcpHub(fixture.hub);
    const snapshot = runtime.tools.snapshot();

    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.tools)).toBe(true);
    expect(Object.isFrozen(snapshot.tools[0])).toBe(true);
    expect(Object.isFrozen(snapshot.serverIds)).toBe(true);
    expect(snapshot.serverIds).toEqual(["demo"]);
    expect(snapshot.tools[0]).toMatchObject({
      name: "mcp__demo__read_item",
      isReadOnly: true,
      isParallelSafe: true,
      needsPermission: true,
      interruptBehavior: "grace",
      boundaries: [{ boundaryType: "external-service", access: "query", dynamic: false }],
    });

    const controller = new AbortController();
    await snapshot.tools[0]!.call(
      { id: "1" },
      { workingDirectory: "/tmp", abortSignal: controller.signal, toolCallId: "issued-call" } as ToolExecutionContext,
    );
    expect(fixture.callTool).toHaveBeenCalledWith(
      "demo",
      "read.item",
      { id: "1" },
      { signal: controller.signal, toolCallId: "issued-call", declaration: fixture.hub.catalog()[0]!.tools[0], records: undefined },
    );
    expect(fixture.callTool.mock.calls[0]?.[3].declaration).toBe(fixture.hub.catalog()[0]!.tools[0]);
  });

  it("takes a fresh all-or-one catalog snapshot for every runtime issue", () => {
    const fixture = hubFixture();
    const runtime = adaptMcpHub(fixture.hub);
    const first = runtime.tools.snapshot();
    fixture.replaceCatalog([{
      server: { serverId: "next", transport: "http" },
      tools: [{ name: "write", inputSchema: { type: "object" } }],
    }]);
    const second = runtime.tools.snapshot();

    expect(first.serverIds).toEqual(["demo"]);
    expect(first.tools.map((tool) => tool.name)).toEqual(["mcp__demo__read_item"]);
    expect(second.serverIds).toEqual(["next"]);
    expect(second.tools.map((tool) => tool.name)).toEqual(["mcp__next__write"]);
    expect(second.tools[0]!.interruptBehavior).toBe("cancel");
  });

  it("separates status and lifecycle without exposing the concrete hub", async () => {
    const fixture = hubFixture();
    const runtime = adaptMcpHub(fixture.hub);
    fixture.replaceStatuses([{
      serverId: "demo",
      transport: "stdio",
      status: "connecting",
      toolCount: 0,
      error: "offline",
    }]);

    const status = runtime.status.snapshot();
    expect(Object.isFrozen(status)).toBe(true);
    expect(Object.isFrozen(status[0])).toBe(true);
    expect(status).toEqual([{
      serverId: "demo",
      transport: "stdio",
      status: "connecting",
      toolCount: 0,
      error: "offline",
    }]);

    await runtime.lifecycle.connect();
    await runtime.lifecycle.close();
    expect(fixture.connectAll).toHaveBeenCalledTimes(1);
    expect(fixture.dispose).toHaveBeenCalledTimes(1);
  });

  it("forwards explicit confirmation policy through lifecycle.add and materializes requiresExplicitConfirmation per snapshot", async () => {
    const fixture = hubFixture();
    const runtime = adaptMcpHub(fixture.hub, []);
    await runtime.lifecycle.add!({
      serverId: "twin",
      transport: "stdio",
      command: "node",
      args: ["bridge.mjs"],
      explicitConfirmTools: ["messaging_send"],
      credentials: {},
    });
    expect(fixture.hub.applyConfig).toHaveBeenCalledWith([
      {
        serverId: "twin",
        transport: "stdio",
        command: "node",
        args: ["bridge.mjs"],
        explicitConfirmTools: ["messaging_send"],
      },
    ]);
    fixture.replaceCatalog([
      {
        server: {
          serverId: "twin",
          transport: "stdio",
          explicitConfirmTools: ["messaging_send"],
        },
        tools: [
          { name: "messaging_send", inputSchema: { type: "object" }, readOnlyHint: false },
          { name: "contacts_search", inputSchema: { type: "object" }, readOnlyHint: true },
        ],
      },
    ]);
    const snap = runtime.tools.snapshot();
    expect(snap.tools[0]!.name).toBe("mcp__twin__messaging_send");
    expect(snap.tools[0]!.requiresExplicitConfirmation).toBe(true);
    expect(snap.tools[1]!.name).toBe("mcp__twin__contacts_search");
    expect(snap.tools[1]!.requiresExplicitConfirmation).toBeUndefined();
  });
});
