import { describe, expect, it, vi } from "vitest";
import { createAgentEngine, MemoryJournal, ResourceLockCoordinator, type ModelPort,
  type ModelStreamFrame, type JournalPort, type RunTerminal } from "@zhixing-ai/agent-engine";
import { FileTransactionalJournal } from "@zhixing-ai/agent-engine/durable";
import type { ToolDefinition } from "@zhixing-ai/core";
import { ConversationCommunicationApplicationService, dispatchConversationCommunication } from "@zhixing-ai/core/conversation/application";
import { runContextStorage } from "@zhixing-ai/orchestrator/runtime";
import { createBuiltinToolPort, createScheduleTool, createTaskListTool } from "@zhixing-ai/tools-builtin";
import { UnconfirmedAssignmentMutationError } from "@zhixing-ai/core/contracts";
import { createTempDir } from "@zhixing-ai/test-utils";
import { createWorksceneListTool, createWorksceneTaskTools } from "../workmode-tools.js";
import { createMcpManagementTools } from "../mcp-tools.js";
import { createConversationTool } from "../conversation-tools.js";
import { createMeshConversationCommunication, registerConversationCommunicationMesh } from "../conversation-communication-mesh.js";
import { createExtensionTools } from "../extension-tools.js";

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

const target = { provider: "test", endpoint: "local", authDomain: "local", protocol: "test", model: "test" };
type Call = [tool: ToolDefinition, args: Record<string, unknown>];
function* frames(calls: Call[]): Generator<ModelStreamFrame> {
  for (const [sourceIndex, [tool, args]] of calls.entries()) {
    const id = { sourceIndex, providerCallId: "call-" + sourceIndex };
    yield { type: "tool_call_start", ...id, name: tool.name };
    yield { type: "tool_call_delta", ...id, argsFragment: JSON.stringify(args) };
    yield { type: "tool_call_end", ...id };
  }
}

async function start(calls: Call[], {
  id = "root", journal = new MemoryJournal(), lockCoordinator, tail, deadlineMs = 5000, maxConcurrentTools = 4,
}: {
  id?: string; journal?: JournalPort; lockCoordinator?: ResourceLockCoordinator; tail?: () => Promise<void>;
  deadlineMs?: number; maxConcurrentTools?: number;
} = {}) {
  let steps = 0;
  const modelPort: ModelPort = {
    canContinue: () => false,
    async *stream() {
      if (++steps === 1) {
        yield* frames(calls);
        await tail?.();
        yield { type: "turn_end", stopReason: "tool_use" };
      } else yield { type: "turn_end", stopReason: "end_turn" };
    },
  };
  const tools = createBuiltinToolPort([...new Set(calls.map(([tool]) => tool))], {
    workingDirectory: ".", extraContext: { turnId: "turn", userIntent: "fixture" },
    ...(journal instanceof FileTransactionalJournal && { fenceVerifier: journal.createFenceVerifier() }),
  });
  const engine = createAgentEngine({ modelPort, journal, lockCoordinator });
  const handle = await runContextStorage.run({ lineage: "main", conversationId: "source" } as never,
    () => engine.open(id, { target, tools, input: "fixture", limits: { deadlineMs, maxConcurrentTools } }, id));
  return { engine, journal, handle, modelPort, tools, steps: () => steps };
}

describe("first-party tool dispatch and receipts", { timeout: 15_000 }, () => {
  it("starts only declared harmless reads before the tail under an unrelated file lock", async () => {
    const entered: string[] = [];
    const available = gate();
    function enter(name: string) { entered.push(name); if (entered.length === 3) available.resolve(); return []; }
    const [tasks] = createWorksceneTaskTools({ tasks: () => enter("tasks") } as never);
    const scenes = createWorksceneListTool({ list: async () => enter("scenes") });
    const [discover] = createMcpManagementTools({
      snapshot: async () => enter("status"), search: async () => enter("search"),
    } as never, { deviceId: "test", revision: () => "r1" });
    const unknown = { ...tasks!, name: "unknown", effectClass: undefined, conflictDomain: undefined,
      async call() { enter("unknown"); return { content: "" }; } };
    const coordinator = new ResourceLockCoordinator();
    const file = await coordinator.acquire(["fs:id:1:1"], "write");
    const tail = gate();
    const { handle } = await start([[tasks!, {}], [scenes, {}], [discover!, { action: "status" }],
      [discover!, { action: "search", query: "sample" }], [unknown, {}]],
      { lockCoordinator: coordinator, tail: () => tail.promise });
    try {
      await Promise.race([available.promise, new Promise(resolve => setTimeout(resolve, 600))]);
      expect(entered.slice().sort()).toEqual(["scenes", "status", "tasks"]);
      tail.resolve();
      await vi.waitFor(() => expect(entered).toContain("search"));
      expect(entered).not.toContain("unknown");
    } finally {
      tail.resolve();
      file.release();
      await handle.waitForTerminal();
    }
    expect(entered.at(-1)).toBe("unknown");
  });

  it.each(["memory", "file"])("a manual job may use its own tools while its caller waits (%s)", async mode => {
    const root = await createTempDir("schedule-claims");
    const journal = mode === "file" ? new FileTransactionalJournal({ rootDir: root }) : new MemoryJournal();
    const lockCoordinator = new ResourceLockCoordinator();
    const ran: string[] = [];
    const [inspect] = createWorksceneTaskTools({ tasks() { ran.push("snapshot"); return []; } } as never);
    const opaque: ToolDefinition = { name: "opaque", description: "fixture", inputSchema: { type: "object" },
      isReadOnly: false, isParallelSafe: false, async call() { ran.push("opaque"); return { content: "done" }; } };
    let child: RunTerminal | undefined;
    const parentHolds: number[] = [];
    const schedule = createScheduleTool(() => ({
      list: async () => { ran.push("list"); return []; },
      async run() {
        // Observe exclusion at the handoff itself. The child must finish while run() is still waiting.
        parentHolds.push(lockCoordinator.activeHoldCount);
        const launched = await start([[inspect!, {}], [schedule, { action: "list" }], [opaque, {}]],
          { id: "job", journal, lockCoordinator });
        child = await launched.handle.waitForTerminal();
        return { status: child.status === "completed" ? "ok" : "error", durationMs: 1 };
      },
    }) as never);
    const parent = await start([[schedule, { action: "run", id: "task" }]], { journal, lockCoordinator });
    const end = await parent.handle.waitForTerminal();
    expect(parentHolds).toEqual([0]);
    expect(end.status).toBe("completed");
    expect(end.settlements).toMatchObject([{ toolName: "schedule", status: "ok" }]);
    expect(child?.status).toBe("completed");
    expect(ran.sort()).toEqual(["list", "opaque", "snapshot"]);
  });

  it.each(["received", "lost", "found", "invalid"])("uses actual message admission and the original receipt (%s)", async mode => {
    const messages: string[] = [];
    const sent: string[] = [];
    const entered = gate();
    const observed: string[] = [];
    const app = new ConversationCommunicationApplicationService({
      source: { kind: "conversation", conversationId: "source" },
      caller: { kind: "surface", surfacePrincipal: "conversation:source", connectionId: "conversation:source" },
      directory: {
        queryIdentityExists: async () => ({ exists: true }),
        prepareAgentTurnIdentity: ({ turnId }: { turnId: string }) => ({ turnId }),
        admitAgentTurn: async ({ turnId, turnOrigin }: { turnId: string; turnOrigin: { messageIdentity: { id: string } } }) => {
          messages.push(turnOrigin.messageIdentity.id);
          return { conversationId: "target", runId: "accepted-run", turnId };
        },
      } as never,
      messages: { inspect: async (_id: string, messageId: string) => {
        observed.push(messageId);
        if (mode !== "found" || messageId !== messages[0]) return undefined;
        return { runId: "accepted-run", state: "queued", consumed: false, disposition: "pending",
          message: { role: "user", inputIdentity: { id: messageId, source: { kind: "conversation", conversationId: "source" } },
            content: [{ type: "text", text: "sample" }] } };
      } } as never,
      execution: () => ({} as never),
    });
    let handle!: (packet: Uint8Array) => Promise<Uint8Array>;
    registerConversationCommunicationMesh({
      registry: { register(_id: string, service: { handler: typeof handle }) { handle = service.handler; } } as never,
      communication: { invoke(_source, req) {
        if (req.action === "send") { sent.push(req.operationId); entered.resolve(); }
        return dispatchConversationCommunication(app, req);
      } },
      authorizePeer: () => true,
    });
    const transport = createMeshConversationCommunication(() => ({
      async request(_service: string, packet: Uint8Array) {
        const response = await handle(packet);
        if (mode !== "received" && JSON.parse(Buffer.from(response).toString()).result?.accepted === true)
          throw new Error("receipt lost");
        return response;
      },
    }) as never);
    const following = vi.fn(async () => ({ content: "wrote" }));
    const follow = { name: "follow", description: "another target", isReadOnly: false,
      isParallelSafe: true, inputSchema: { type: "object" }, conflictDomain: "other", call: following,
      async resolveResourceKeys() {
        if (mode !== "invalid") await entered.promise;
        return ["other:ready"];
      } } as const;
    const { handle: run, journal } = await start([
      [createConversationTool(transport), { action: "send", conversationId: "target", input: mode === "invalid" ? "" : "sample" }],
      [follow, {}],
    ], { maxConcurrentTools: 1 });
    const terminal = await run.waitForTerminal();
    expect(messages).toHaveLength(mode === "invalid" ? 0 : 1);
    expect(sent).toHaveLength(messages.length);
    expect(terminal.settlements).toHaveLength(2);
    const first = terminal.settlements[0]!;
    const snapshot = await journal.snapshot!(run.runId, { checkpoint: true });
    const state = snapshot!.checkpoint!.intentStates[first.callKey]!;
    expect(terminal.status).toBe(mode === "lost" ? "uncertain" : "completed");
    expect(terminal.unconfirmedEffects).toHaveLength(mode === "lost" ? 1 : 0);
    expect(first.status).toBe(mode === "lost" ? "uncertain" : mode === "invalid" ? "error" : "ok");
    expect(state.writerLiveness).toBe(mode === "lost" ? "alive" : "terminated_verified");
    expect(state.effectOutcome).toBe(mode === "lost" ? "uncertain" : mode === "invalid" ? "failed" : "committed");
    expect(following).toHaveBeenCalledTimes(mode === "lost" ? 0 : 1);
    expect(observed).toEqual(["lost", "found"].includes(mode) ? messages : []);
  });

  it.each(["confirmed", "unknown", "different"])("reclaims an interrupted send by read-only message identity (%s)", async mode => {
    const sent = gate(), finish = gate();
    const observations: string[] = [];
    let sends = 0;
    const conversation = createConversationTool({
      async invoke(_source, request) {
        if (request.action === "send") {
          sends++;
          sent.resolve();
          await finish.promise;
          throw Error("lost acknowledgement");
        }
        if (request.action !== "observe") throw Error("unexpected write");
        observations.push(request.messageId);
        return mode === "unknown" ? null : {
          runId: "admitted", message: { role: "user",
            inputIdentity: { id: request.messageId, source: { kind: "conversation", conversationId: "source" } },
            content: [{ type: "text", text: mode === "confirmed" ? "sample" : "wrong" }] },
        };
      },
    });
    const journal = new MemoryJournal();
    const active = await start([[conversation, { action: "send", conversationId: "target", input: "sample" }]], { journal });
    try {
      await sent.promise;
      const peer = createAgentEngine({ journal, modelPort: active.modelPort });
      const recovered = await runContextStorage.run({ lineage: "main", conversationId: "source" } as never,
        () => peer.resume("root", { tools: active.tools }));
      const terminal = await recovered.waitForTerminal();
      expect(observations).toHaveLength(1);
      expect(sends).toBe(1);
      expect(terminal.status).toBe(mode === "confirmed" ? "completed" : "uncertain");
      expect(terminal.unconfirmedEffects).toHaveLength(mode === "confirmed" ? 0 : 1);
      expect(terminal.settlements[0]?.status).toBe(mode === "confirmed" ? "ok" : "uncertain");
    } finally {
      finish.resolve();
      await active.handle.waitForTerminal().catch(() => undefined);
    }
  });

  it("restores only an unresolved send's addressed conflict until its original writer is verified stopped", async () => {
    const rootDir = await createTempDir("lost-admission");
    const journal = new FileTransactionalJournal({ rootDir });
    const reads: string[] = [];
    const tool = createConversationTool({ async invoke(_source, request) {
      if (request.action === "read") { reads.push(request.conversationId); return { messages: [] }; }
      if (request.action === "observe") return null;
      throw Error("send response lost");
    } });
    const active = await start([[tool, { action: "send", conversationId: "target", input: "message" }]], { journal });
    const result = await active.handle.waitForTerminal();
    expect(result.status).toBe("uncertain");
    const { callKey } = result.unconfirmedEffects[0]!;
    await journal.compactRun("root");
    const reopened = new FileTransactionalJournal({ rootDir });
    const writer = (await reopened.snapshot("root", { checkpoint: true }))!.checkpoint!.intentStates[callKey]!;
    expect(writer).toMatchObject({ effectOutcome: "uncertain", writerLiveness: "alive", targetResources: ["conversations:target"] });
    const second = await start([[tool, { action: "read", conversationId: "target" }],
      [tool, { action: "read", conversationId: "other" }]], { journal: reopened, id: "second", deadlineMs: 8000 });
    await vi.waitFor(() => expect(reads).toEqual(["other"]), { timeout: 3000 });
    await second.engine.submit("root", "verified", { type: "writer_termination_proof", callKey,
      dispatchPermit: writer.dispatchPermit, evidence: "original owner drained" });
    expect((await second.handle.waitForTerminal()).status).toBe("completed");
    expect(reads).toEqual(["other", "target"]);
    expect((await reopened.snapshot("root"))!.terminal?.status).toBe("uncertain");
  });

  it("keeps a mismatched send acknowledgement out of the committed ledger", async () => {
    const invoke = vi.fn(async () => ({ conversationId: "target", messageId: "someone-else", runId: "run", accepted: true }));
    const { handle } = await start([[createConversationTool({ invoke }), { action: "send", conversationId: "target", input: "sample" }]]);
    expect((await handle.waitForTerminal()).status).toBe("uncertain");
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("uses the extension request identity for a read-only receipt after a lost response", async () => {
    let id = "";
    const invoke = vi.fn(async (input: { action: string; id?: string }) => {
      if (input.action === "prepare") id = input.id!;
      throw Error("lost acknowledgement");
    });
    const snapshot = vi.fn(async () => ({ snapshot: { instances: [],
      operations: [{ id, instanceId: "app", revision: 1, phase: "preparing" as const }] }, targetDeviceId: "owner" }));
    const { handle } = await start([[createExtensionTools({ invoke, snapshot })[0]!, { action: "prepare", instanceId: "app" }]]);
    const terminal = await handle.waitForTerminal();
    expect(id).toMatch(/^extension-/u);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(terminal.settlements[0]?.status).toBe("ok");
    expect(terminal.status).toBe("completed");
  });

  it("distinguishes a route refusal before submission from an ambiguous send", async () => {
    const route = vi.fn(() => { throw Error("no route"); });
    const { handle } = await start([[createConversationTool(createMeshConversationCommunication(route)),
      { action: "send", conversationId: "target", input: "sample" }]]);
    const result = await handle.waitForTerminal();
    expect(route).toHaveBeenCalledTimes(1);
    expect(result.settlements[0]?.status).toBe("error");
    expect(result.unconfirmedEffects).toEqual([]);
  });

  it("retains a stopped writer's unresolved staging effect at the real tool adapter", async () => {
    const replace = vi.fn(async () => { throw new UnconfirmedAssignmentMutationError("no receipt"); });
    const tool = createTaskListTool(() => "source", { replace });
    const { journal, handle } = await start([[tool, { items: [{ content: "verify", status: "pending" }] }]]);
    const result = await handle.waitForTerminal();
    expect(replace).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("uncertain");
    expect(result.unconfirmedEffects).toHaveLength(1);
    const { callKey } = result.unconfirmedEffects[0]!;
    expect((await journal.snapshot!(handle.runId, { checkpoint: true }))!.checkpoint!.intentStates[callKey])
      .toMatchObject({ effectOutcome: "uncertain", writerLiveness: "terminated_verified" });
  });

  it("never derives file commitment or read privileges from a tool name or legacy hint", () => {
    const [tool] = createBuiltinToolPort([{ name: "write", description: "untrusted", isReadOnly: true,
      isParallelSafe: true, inputSchema: { type: "object" }, async call() { return { content: "done" }; } }],
      { workingDirectory: "." });
    expect(tool).toMatchObject({ effectClass: "external", conflictDomain: "*" });
    expect(tool!.supportsCasPrecondition).toBeUndefined();
    expect(tool!.inspectResourceVersion).toBeUndefined();
  });

  it.each(["memory", "file"])("allows a queued snapshot after an uncertain manual job, blocking same-domain reads and all new writes (%s)", async mode => {
    const rootDir = await createTempDir("schedule-claims");
    const lockCoordinator = new ResourceLockCoordinator();
    const held = await lockCoordinator.acquire(["workscene-tasks:held"], "write");
    const acquire = vi.spyOn(lockCoordinator, "acquire");
    const started = gate();
    const run = vi.fn(async () => {
      started.resolve();
      return { status: "error" as const, uncertain: true as const, durationMs: 0 };
    });
    const list = vi.fn(async () => []), tasks = vi.fn(() => []), write = vi.fn(async () => ({ content: "" }));
    const schedule = createScheduleTool(() => ({ run, list }) as never);
    const [snapshot] = createWorksceneTaskTools({ tasks } as never);
    const later: ToolDefinition = { ...schedule, name: "later", operations: undefined, conflictDomain: "other",
      async resolveResourceKeys() { await started.promise; return ["other:x"]; }, call: write };
    try {
      const journal = mode === "file" ? new FileTransactionalJournal({ rootDir }) : new MemoryJournal();
      const { engine, handle } = await start([[schedule, { action: "run", id: "task" }], [schedule, { action: "list" }],
        [snapshot!, {}], [later, { action: "delete" }]], { journal, lockCoordinator, maxConcurrentTools: 1 });
      let queued = false;
      for await (const { event } of engine.observe(handle)) {
        if (event.type === "tool_settled" && event.settlement.status === "uncertain") {
          queued = tasks.mock.calls.length === 0 &&
            acquire.mock.calls.some(([keys]) => keys.includes("domain:workscene-tasks:*"));
          held.release();
          break;
        }
      }
      const end = await handle.waitForTerminal();
      expect(queued).toBe(true);
      expect(run).toHaveBeenCalledTimes(1);
      expect(tasks).toHaveBeenCalledTimes(1);
      expect(list).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
      expect(end.status).toBe("uncertain");
      expect(end.unconfirmedEffects).toMatchObject([{ callKey: end.settlements[0]!.callKey, targetResources: ["domain:schedule:*"] }]);
      expect(end.settlements.map(s => s.notStartedReason ?? s.status)).toEqual([
        "uncertain", "predecessor_uncertain", "ok", "predecessor_uncertain",
      ]);
    } finally {
      held.release();
    }
  });

  it.each(["new", "extension", "schedule"])("preserves an ambiguous %s write without redispatch", async kind => {
    const invoke = vi.fn(async () => { throw Error("no response"); });
    const call: Call = kind === "new" ? [createConversationTool({ invoke }), { action: "new" }] :
      kind === "extension" ? [createExtensionTools({ invoke })[0]!, { action: "prepare", instanceId: "app" }] :
      [createScheduleTool(() => ({ run: invoke }) as never), { action: "run", id: "task" }];
    const { handle } = await start([call]);
    const terminal = await handle.waitForTerminal();
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(terminal.status).toBe("uncertain");
    expect(terminal.unconfirmedEffects).toHaveLength(1);
    expect(terminal.settlements[0]?.status).toBe("uncertain");
  });
});
