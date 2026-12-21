import { createHash } from "node:crypto";
import { createWorkmodeExitTool } from "../workmode-tools.js";
import { createWorksceneRunToolApplication } from "../workscene-application-adapter.js";
import { referenceEngine } from "./engine-reference.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { ExecutorWorkspaceAdministrationControl } from "../../runtime/local-workspace-control.js";
import { join } from "node:path";
import {
  createAgentEngine,
  emptyNormalizedUsage,
  FileTransactionalJournal,
  FileArtifactSpillStore,
  ResourceLockCoordinator,
  type EngineToolSpec,
  type ModelPort,
  type ModelStreamFrame,
  type ModelStreamRequest,
} from "@zhixing-ai/agent-engine/durable";
import type { IConfirmationBroker } from "@zhixing-ai/core/confirmation";
import { FileArtifactStore } from "@zhixing-ai/core/authority";
import { createDeviceCapacityRuntime } from "../../__tests__/device-capacity-fixture.js";
import {
  AssignmentStreamSpool,
  AssignmentStreamWriter,
  ConversationAssignmentLedger,
  InProcessAssignmentSubmission,
} from "@zhixing-ai/executor";
import { ConversationManager } from "@zhixing-ai/owner-kernel/conversation-manager";
import { runTurnWithCommit } from "@zhixing-ai/owner-kernel/run-turn";
import { checkPublishedPages } from "./tool-output-proof.js";
import { LARGE_NOTE_OUTPUT, makeRuntimeFixture, mockReadiness } from "./engine-issuance.js";
import { createBuiltinToolPort, createReadTool, createWriteTool } from "@zhixing-ai/tools-builtin";
import { createTempDir } from "@zhixing-ai/test-utils";
import { expect, it, vi, afterEach, onTestFinished } from "vitest";
import { DurableConversationInteractionObserver } from "../conversation-protocol-runtime.js";
import {
  createProtocol,
  getOrCreateActiveConversation,
  MemorySecretStore,
  setupAuthorityRuntime,
  TEST_DURABLE_IO_TIMEOUT_MS,
  TEST_EXECUTOR_READINESS,
  TEST_LOCAL_EXECUTOR,
} from "./conversation-protocol-runtime-fixture.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const usage = { ...emptyNormalizedUsage(), totalInputTokens: 3, uncachedInputTokens: 3, outputTokens: 1 };
const instruction = "读纪要，经确认写修订";
const file = "minutes.txt";

async function exercise(
  mode:
    | "reference approve"
    | "reference deny"
    | "exit scene"
    | "approve"
    | "deny"
    | "changed"
    | "cancel after approval restart"
    | "cancel after terminal restart"
    | "approval restart"
    | "denial before submit"
    | "denial after submit"
    | "terminal restart"
    | "lost seal acknowledgement"
    | "lost acknowledgement"
    | "lost write receipt"
    | "lost executor receipt"
    | "delegated read",
) {
  const exit = mode === "exit scene";
  const secondTool = exit ? "workmode_exit" : "write";
  const published: Array<string | undefined> = [];
  const delegated = mode === "delegated read";
  const parentUsage = delegated ? { ...usage, uncachedInputTokens: 1, cacheReadTokens: 2 } : usage;
  const children: Array<{event:string; parentToolCallId:string; childLineage:string; childAgentId:string; status?:string; label?:string}> = [];
  const reference = mode.startsWith("reference");
  const cancelAtRestart = mode.startsWith("cancel after ");
  const variant = mode.replace("reference ", "").replace("cancel after ", "");
  const denialRestart = variant === "denial before submit" || variant === "denial after submit";
  const missingWrite = variant === "lost write receipt" || variant === "lost executor receipt";
  const home = await createTempDir("conversation-engine");
  const workspace = join(home, "minutes");
  await mkdir(workspace);
  await writeFile(join(workspace, file), "original");
  const executorReadiness = {
    ...TEST_EXECUTOR_READINESS,
    ...mockReadiness,
    tools: [...(delegated ? ["Task"] : []), "read", secondTool],
  };
  const capacity = createDeviceCapacityRuntime(join(home, "capacity"));
  const authority = await setupAuthorityRuntime({
    zhixingHome: home,
    secretStore: new MemorySecretStore(),
    executorReadiness,
    deviceCapacity: capacity.arbiter,
    storageMaintenance: capacity.storage,
  });
  const control = new ExecutorWorkspaceAdministrationControl({
    executorId: authority.executorId,
    resources: authority.executorResourceGovernor,
  });
  let releaseApproval!: () => void;
  const approvalRelease = new Promise<void>(resolve => { releaseApproval = resolve; });
  onTestFinished(() => releaseApproval());
  const scanned = new Set<string>();
  const { bindingRef } = await control.execute(
    { requestId: `environment-admin:${authority.deviceId}:minutes` },
    new AbortController().signal,
    (context) =>
      authority.workspaceBindingAdmin!.create({ displayName: "minutes", absolutePath: workspace }, context),
  );
  const environment = { workspace: { deviceId: authority.deviceId, bindingRef } };
  const calls: ModelStreamRequest[] = [];
  const recoveryFailures: unknown[] = [];
  const reads = vi.fn(createReadTool().call);
  const writes = vi.fn(createWriteTool().call);
  const committed = new Set<string>();
  const confirmations: string[] = [];
  const locks = new ResourceLockCoordinator();
  const execution: { id?: string } = {};
  const reconciliations: string[] = [];
  let written!: () => void;
  let releaseReceipt!: () => void;
  const durableWrite = new Promise<void>((resolve) => {
    written = resolve;
  });
  const lostReturn = new Promise<void>((resolve) => {
    releaseReceipt = resolve;
  });
  onTestFinished(() => releaseReceipt());
  let decisionSent = false;
  let activeSlots = 0;
  let maxSlots = 0;
  const slot = FileTransactionalJournal.prototype.tryAcquireExecutionSlot;
  vi.spyOn(FileTransactionalJournal.prototype, "tryAcquireExecutionSlot").mockImplementation(
    async function (this: FileTransactionalJournal, request) {
      const release = await slot.call(this, request);
      if (!release) return;
      maxSlots = Math.max(maxSlots, ++activeSlots);
      return async () => {
        await release();
        activeSlots--;
      };
    },
  );
  let notifyRead!: () => void;
  let releaseTail!: () => void;
  const readCompleted = new Promise<void>((resolve) => {
    notifyRead = resolve;
  });
  const streamTail = new Promise<void>((resolve) => {
    releaseTail = resolve;
  });
  const modelPort: ModelPort = {
    canContinue: () => false,
    async *stream(request): AsyncGenerator<ModelStreamFrame> {
      calls.push(request);
      execution.id ??= request.runId;
      if (delegated) {
        const parent = request.runId === execution.id;
        const step = calls.filter((c) => c.runId === request.runId).length;
        yield { type: "turn_start" };
        if (!parent) {
          expect(request.tools.map((t) => t.name)).toEqual(["read"]);
          expect(JSON.stringify(request.messages)).not.toContain(instruction);
        }
        if (step === 1) {
          const id = { sourceIndex: 0, providerCallId: parent ? "task-id" : "read-id" };
          yield { type: "tool_call_start", ...id, name: parent ? "Task" : "read" };
          yield {
            type: "tool_call_delta",
            ...id,
            argsFragment: JSON.stringify(
              parent ? { description: "inspect notes", prompt: "Read minutes.txt" } : { path: file },
            ),
          };
          yield { type: "tool_call_end", ...id };
          if (!parent) await streamTail;
          yield { type: "turn_end", stopReason: "tool_use", usage: parent ? parentUsage : usage };
        } else {
          expect(JSON.stringify(request.messages)).toContain(parent ? "child report" : "original");
          yield { type: "text_delta", text: parent ? "result" : "child report" };
          yield { type: "turn_end", stopReason: "end_turn", usage: parent ? parentUsage : usage };
        }
        return;
      }
      expect(request.runId).toBe(execution.id);
      yield { type: "turn_start" };
      if (calls.length <= 2) {
        const read = calls.length === 1;
        if (!read) expect(JSON.stringify(request.messages)).toContain("original");
        const identity = { sourceIndex: 0, providerCallId: read ? "read-id" : "write-id" };
        yield { type: "tool_call_start", name: read ? "read" : secondTool, ...identity };
        yield {
          type: "tool_call_delta",
          argsFragment: !read && exit ? "{}" : JSON.stringify({ path: file, ...(read ? {} : { content: "revised" }) }),
          ...identity,
        };
        yield { type: "tool_call_end", ...identity };
        if (read) await streamTail;
        expect(writes).not.toHaveBeenCalled();
        yield { type: "turn_end", stopReason: "tool_use", usage };
      } else {
        expect(calls).toHaveLength(3);
        expect(decisionSent).toBe(true);
        expect(request.messages.at(-1)?.blocks).toContainEqual(
          expect.objectContaining({ type: "tool_result", toolName: secondTool }),
        );
        yield { type: "text_delta", text: "result" };
        yield { type: "turn_end", stopReason: "end_turn", usage };
      }
    },
  };
  const effectLedger = vi.spyOn(ConversationAssignmentLedger.prototype, "startSideEffect");
  const sealResult = ConversationAssignmentLedger.prototype.sealConversationBundle;
  const seal = vi.spyOn(ConversationAssignmentLedger.prototype, "sealConversationBundle");
  const original = InProcessAssignmentSubmission.prototype.submitSealedBundle;
  const submit = vi.spyOn(InProcessAssignmentSubmission.prototype, "submitSealedBundle");
  const start = vi.spyOn(ConversationAssignmentLedger.prototype, "start");
  const afterCrash = new Error("execution interrupted at controlled boundary");
  if (variant === "terminal restart") seal.mockRejectedValueOnce(afterCrash);
  if (variant === "lost seal acknowledgement") {
    seal.mockImplementationOnce(async function (this: ConversationAssignmentLedger, ...args) {
      await sealResult.apply(this, args);
      throw afterCrash;
    });
  }
  if (variant === "lost acknowledgement") {
    submit.mockImplementationOnce(async function (this: InProcessAssignmentSubmission, ...args) {
      await original.apply(this, args);
      throw afterCrash;
    });
  }
  function boot(first: boolean) {
    const journal = new FileTransactionalJournal({ rootDir: join(home, "engine") });
    const interactions = new DurableConversationInteractionObserver();
    if (first && variant === "approval restart") {
      const admit = interactions.beforeRequest.bind(interactions);
      vi.spyOn(interactions, "beforeRequest").mockImplementationOnce(async (...args) => {
        await admit(...args);
        throw afterCrash;
      });
    }
    const attach = (broker: IConfirmationBroker) =>
      broker.onRequest((request) => {
        confirmations.push(request.id);
        void (async () => {
          const snap = await journal.snapshot(execution.id!);
          expect(snap?.parked).toBe(true);
          expect(snap?.closed).toBe(false);
          expect(locks.activeHoldCount).toBe(0);
          expect(activeSlots).toBe(0);
          expect(writes).not.toHaveBeenCalled();
          if (variant === "changed") await writeFile(join(workspace, file), "external");
          if (!first && variant === "approval restart") await approvalRelease;
          decisionSent = true;
          await broker.resolve(request.id, denialRestart ? {kind:"deny", reason:"refused by owner"} : { kind: variant === "deny" ? "deny" : "allow-once" });
        })();
      });
    const holdReceipt = first && missingWrite;
    function watchWrite(tool: EngineToolSpec): EngineToolSpec {
      return tool.name !== "write"
        ? tool
        : {
            ...tool,
            async execute(...args) {
              const result = await tool.execute(...args);
              if (holdReceipt && variant === "lost write receipt") {
                written();
                await lostReturn;
              }
              return result;
            },
            async reconcile(key) {
              reconciliations.push(key);
              const proof = await tool.reconcile!(key);
              if (variant === "lost write receipt") releaseReceipt();
              return proof;
            },
          };
    }
    const fixture = makeRuntimeFixture(home, {
      workspace,
      interactions,
      enableTask: delegated,
      observe: ({ bus }) => {
        const start = bus.on("tool:child_start", payload => { children.push({ event: "start", ...payload }); });
        const end = bus.on("tool:child_end", payload => { children.push({ event: "end", ...payload }); });
        return () => { start(); end(); };
      },
      tools: [
        {
          ...createReadTool(),
          async call(...args) {
            const result = await reads(...args);
            notifyRead();
            return result;
          },
        },
        exit ? createWorkmodeExitTool(createWorksceneRunToolApplication()) : {
          ...createWriteTool(),
          requiresExplicitConfirmation: true,
          maxResultChars:1024,
          async call(...args) {
            const value = await writes(...args);
            if (first && variant === "lost executor receipt") {
              written();
              await lostReturn;
            }
            return variant === "terminal restart" ? { ...value, content:LARGE_NOTE_OUTPUT } : value;
          },
        },
      ],
      ports: {
        journal,
        locks,
        spillPort:new FileArtifactSpillStore({rootDir:join(home,"original-output")}),
        model: () => modelPort,
        tools: (tools, workingDirectory) =>
          createBuiltinToolPort(tools, {
            workingDirectory,
            durableReceiptDir: join(home, "receipts"),
            fenceVerifier: journal.createFenceVerifier(),
          }).map(watchWrite),
        ...(reference && { createEngine: referenceEngine }),
        ...(first && denialRestart && {
          createEngine: (opts: Parameters<typeof createAgentEngine>[0]) => {
            const engine = createAgentEngine(opts);
            return {
              ...engine,
              async submit(...args: Parameters<typeof engine.submit>) {
                if (args[2].type !== "approval_decision") return engine.submit(...args);
                expect(args[2]).toMatchObject({approved:false,reason:"refused by owner"});
                if (variant === "denial after submit") await engine.submit(...args);
                throw afterCrash;
              },
            };
          },
        }),
        ...(holdReceipt
          ? {
              createEngine: (opts: Parameters<typeof createAgentEngine>[0]) => {
                const engine = createAgentEngine(opts);
                return {
                  ...engine,
                  async *observe(...args: Parameters<typeof engine.observe>) {
                    for await (const frame of engine.observe(...args)) {
                      if (frame.event.type === "tool_dispatched" && frame.event.toolName === "write") {
                        await durableWrite;
                        throw afterCrash;
                      }
                      yield frame;
                    }
                  },
                };
              },
            }
          : {}),
      },
    });
    const factory = {
      engineAuthority: fixture.host.engineAuthority,
      create: (sessionId: string) => fixture.create(sessionId, attach),
    };
    let manager!: ConversationManager;
    const spool = new AssignmentStreamSpool(
      join(home, "spool"),
      new FileArtifactStore(join(home, "stream-artifacts")),
    );
    onTestFinished(() => spool.stopStorageMaintenance());
    const protocol = createProtocol({
      authority,
      manager: () => manager,
      interactions,
      recoverAuxiliary: async id => { scanned.add(id); },
      onFailure: (error, context) => {
        if (context.phase === "recovery") recoveryFailures.push(error);
      },
      localExecutor: {
        ...TEST_LOCAL_EXECUTOR,
        runtimeFactory: factory,
        createStream: (input) => AssignmentStreamWriter.open(spool, input.assignmentId, input.ref),
      },
    });
    manager = new ConversationManager(factory, undefined, {
      loadHistory: async () => undefined,
      initTranscript: async () => {},
      appendRun: async () => {
        throw new Error("unexpected non-durable append");
      },
      appendCommittedRun: async (_id, record) => {
        published.push(record.postTurnControl?.intent.kind);
        const appended = !committed.has(record.runId);
        committed.add(record.runId);
        return { runIndex: record.runIndex, shardId: "committed", appended };
      },
      durableTurnExecutor: protocol,
      onTurnCommitted: () => {},
    });
    return { manager, protocol, journal, spool };
  }
  const first = boot(true);
  const { conversationId } = await getOrCreateActiveConversation(authority, first.manager, "minutes");
  const invoke = async (manager: ConversationManager) => {
    const iter = runTurnWithCommit(
      manager,
      conversationId,
      exit ? "读纪要后退出当前场景" : instruction,
      { source: "interactive", turnContext: { turnId: "minutes-1",
        ...(exit && { turnOrigin: { channel: "rpc" as const, triggeredBy: "guest", surface: { capabilities: { postTurnControl: true } } } }),
      } },
      undefined,
      environment,
    );
    for (;;) {
      const next = await iter.next();
      if (next.done) return next.value;
    }
  };
  const hot = invoke(first.manager);
  await Promise.race([
    readCompleted,
    hot.then(async (result) => {
      const state = execution.id && (await first.journal.snapshot(execution.id));
      throw new Error(
        "read did not start " +
          JSON.stringify({
            reason: result.agentResult.reason,
            requests: calls.length,
            t: state && state.terminal,
          }),
      );
    }),
  ]);
  expect(reads).toHaveBeenCalledOnce();
  expect(calls).toHaveLength(delegated ? 2 : 1);
  if (delegated) {
    const live = await vi.waitFor(() => {
      expect(children.map(event => event.event)).toEqual(["start"]);
      return true;
    }, { timeout: 2500 }).catch(() => false);
    expect.soft(live).toBe(true);
  }
  releaseTail();
  let current = first;
  if (
    denialRestart || variant === "approval restart" ||
    variant === "terminal restart" ||
    variant === "lost acknowledgement" ||
    variant === "lost seal acknowledgement" ||
    missingWrite
  ) {
    await expect(hot).rejects.toThrow(/interrupted/);
    await first.protocol.stopRecoveryLoop();
    const checkpoint = await first.journal.snapshot(execution.id!);
    if (denialRestart || variant === "approval restart") {
      if (denialRestart) {
        expect(Object.values(checkpoint?.bufferedNotifications ?? {}).some(t =>
          t.payload.notificationKind === "approval_decision")).toBe(variant === "denial after submit");
      }
      expect(checkpoint?.parked).toBe(true);
      expect(writes).not.toHaveBeenCalled();
    } else if (missingWrite) {
      expect(checkpoint?.terminal).toBeUndefined();
      expect(await readFile(join(workspace, file), "utf8")).toBe("revised");
      expect(
        checkpoint?.facts.some((f) => f.type === "tool_settled" && f.settlement.toolName === "write"),
      ).toBe(false);
    } else {
      expect(checkpoint?.terminal?.status).toBe("completed");
      expect(writes).toHaveBeenCalledOnce();
    }
    current = boot(false);
    expect(current.manager.getSession(conversationId)).toBeUndefined();
    const bind = vi.spyOn(current.manager, "bindExecutionConfirmation");
    await current.protocol.recoverReadinessProjections();
    if (cancelAtRestart) {
      const assigned = (await authority.authorityLog.readAll()).flatMap(commit => commit.entries)
        .map(entry => entry.body as { t?: string; runId?: string; assignmentId?: string })
        .find(entry => entry.t === "assigned");
      if (!assigned?.runId || !assigned.assignmentId) throw Error("Missing original assignment");
      const { runId, assignmentId } = assigned;
      const original = await current.spool.snapshot(assignmentId);
      expect(original.terminal).toBe(false);
      await current.protocol.cancel({
        conversationId, runId, requestId: "cancel-during-handoff",
        principal: current.protocol.controlPrincipal({ surfacePrincipal: "rpc:fixture", connectionId: "1" }),
      });
      await current.protocol.recover();
      await current.protocol.recover();
      const states = (await current.protocol.statusHistory([{ conversationId, runId, afterStatusRevision: 0 }]))
        .notices.map(notice => notice.state);
      expect(states.at(-1)).toBe("cancelled");
      expect(committed.size).toBe(0);
      expect(recoveryFailures).toEqual([]);
      expect(writes).toHaveBeenCalledTimes(variant === "approval restart" ? 0 : 1);
      expect((await current.journal.snapshot(execution.id!))?.terminal?.status)
        .toBe(variant === "approval restart" ? "cancelled" : "completed");
      const saved = await current.spool.snapshot(assignmentId);
      expect(saved.terminal).toBe(true);
      expect(saved.finalSeq).toBe(saved.lastSeq);
      if (original.finalSeq !== undefined) expect(saved.finalSeq).toBe(original.finalSeq);
      else expect(saved.lastSeq).toBe(original.lastSeq + 2); // The pending interaction closes before the final.
      await current.protocol.stopRecoveryLoop();
      return;
    }
    const scan = current.protocol.recover();
    if (variant === "approval restart") {
      try {
        await vi.waitFor(() => {
          if (recoveryFailures.length) throw recoveryFailures[0];
          expect(confirmations).toHaveLength(1);
        }, { timeout: 5000 });
        expect(current.manager.getSession(conversationId)?.busy).toBe(true);
        const other = await getOrCreateActiveConversation(authority, current.manager, "independent");
        const second = current.protocol.recoverConversation(other.conversationId);
        await vi.waitFor(() => expect(scanned.has(other.conversationId)).toBe(true), { timeout: 5000 });
        await second;
        expect(writes).not.toHaveBeenCalled();
        expect(confirmations).toHaveLength(1);
      } finally { releaseApproval(); }
    }
    await scan;
    await current.manager.waitForSessionIdle(conversationId, AbortSignal.timeout(15000));
    if (variant === "terminal restart") expect(bind).not.toHaveBeenCalled();
    if (variant === "approval restart") expect(bind).toHaveBeenCalledOnce();
  } else {
    expect((await hot).agentResult.reason).toBe("completed");
  }
  await current.protocol.recover();
  if (recoveryFailures.length) throw recoveryFailures[0];
  // Exercise idempotent user reattachment only after the recovery worker has committed.
  expect(committed.size).toBe(1);
  await current.manager.getOrCreate(conversationId);
  expect((await invoke(current.manager)).agentResult.reason).toBe("completed");
  const terminal = (await current.journal.snapshot(execution.id!))?.terminal;
  expect(terminal?.settlements.map((s) => s.toolName)).toEqual(delegated ? ["Task"] : ["read", secondTool]);
  if (exit) {
    expect(terminal?.settlements[1]).toMatchObject({ status: "ok", executionStarted: true });
    expect(seal.mock.calls.at(-1)?.[1].runRecord).toMatchObject({ postTurnControl: { intent: { kind: "exit" } } });
    expect(published).toEqual(["exit"]);
  }
  if (missingWrite) {
    const write = terminal?.settlements[1];
    expect(write?.writeReceipt?.committed).toBe(true);
    expect(write?.executionStarted).toBe(true);
    expect(reconciliations).toEqual([write?.callKey]);
  }
  expect(terminal?.usage.totalInputTokens).toBe(delegated ? 6 : 9);
  expect(terminal?.usage.outputTokens).toBe(delegated ? 2 : 3);
  expect(terminal?.status).toBe("completed");
  expect(calls).toHaveLength(delegated ? 4 : 3);
  if (delegated) {
    expect(new Set(calls.map((c) => c.runId)).size).toBe(2);
    expect(children).toHaveLength(2);
    expect(terminal!.settlements[0]!.providerCallId).toBe("task-id");
    const parentToolCallId = createHash("sha256").update(terminal!.settlements[0]!.callKey).digest("hex");
    expect(children[0]).toMatchObject({
      event: "start", parentToolCallId, label: "inspect notes",
      childAgentId: expect.any(String), childLineage: expect.stringMatching(/^main\/sub-/u),
    });
    expect(children[1]).toMatchObject({
      event: "end", parentToolCallId, status: "succeeded",
      childAgentId: children[0]!.childAgentId, childLineage: children[0]!.childLineage,
    });
  } else expect(children).toEqual([]);
  expect(maxSlots).toBe(1);
  expect(activeSlots).toBe(0);
  expect(start).toHaveBeenCalledOnce();
  expect(effectLedger).not.toHaveBeenCalled();
  expect(confirmations).toHaveLength(delegated ? 0 : 1);
  expect(reads).toHaveBeenCalledOnce();
  if (denialRestart) expect(terminal?.settlements[1]?.status).toBe("denied");
  const approved = !exit && !denialRestart && !delegated && !["changed", "deny"].includes(variant);
  expect(writes).toHaveBeenCalledTimes(approved ? 1 : 0);
  expect(await readFile(join(workspace, file), "utf8")).toBe(
    approved ? "revised" : variant === "changed" ? "external" : "original",
  );
  expect(committed.size).toBe(1);
  if (variant === "terminal restart") {
    const runId = [...committed][0]!;
    const {notices} = await current.protocol.statusHistory([{conversationId,runId,afterStatusRevision:0}]);
    await checkPublishedPages(notices[0]!.ref,request => current.protocol.readToolOutput(request),async () => {
      const result = await current.protocol.writeSession({
        conversationId,requestId:"clear-old",mutation:{kind:"window-op",op:"clear"},
        principal:current.protocol.controlPrincipal({surfacePrincipal:"rpc:fixture",connectionId:"1"}),
        conversationExists:async()=>true,
      });
      expect(result.status).toBe("accepted");
      return "cleared";
    });
    expect(writes).toHaveBeenCalledOnce();
    expect(calls).toHaveLength(3);
  }
  const records = (await authority.authorityLog.readAll())
    .flatMap((c) => c.entries)
    .map((e) => e.body as { t?: string });
  expect(records.filter((record) => record.t === "committed")).toHaveLength(1);
  if (!delegated) expect(records.some((record) => record.t === "interaction-mirror")).toBe(true);
  expect(seal).toHaveBeenCalledTimes(variant === "terminal restart" ? 2 : 1);
  const [assignmentId, { streamFinal }] = seal.mock.calls.at(-1)!;
  expect(await current.spool.snapshot(assignmentId)).toMatchObject({
    terminal: true, lastSeq: streamFinal.finalSeq, finalSeq: streamFinal.finalSeq,
  });
  if (delegated) expect(seal.mock.calls.at(-1)?.[1].usage).toMatchObject({inputTokens: 6,outputTokens: 2});
  await current.protocol.stopRecoveryLoop();
}
it.each([
  "reference approve",
  "reference deny",
  "exit scene",
  "approve",
  "deny",
  "changed",
  "cancel after approval restart",
  "cancel after terminal restart",
  "approval restart",
  "denial before submit",
  "denial after submit",
  "terminal restart",
  "lost seal acknowledgement",
  "lost acknowledgement",
  "lost write receipt",
  "lost executor receipt",
  "delegated read",
] as const)("runs the durable owner and engine through %s", exercise, TEST_DURABLE_IO_TIMEOUT_MS);

it.each(["preflight", "cached", "complete", "successive", "denied", "auth", "empty"] as const)(
  "applies child input limits independently of the overall budget for %s",
  async mode => {
    const home = await createTempDir("child-attention");
    let parent = "";
    let mainRequests = 0;
    let childRequests = 0;
    let result = "";
    const port: ModelPort = {
      canContinue: () => false,
      async *stream(req): AsyncGenerator<ModelStreamFrame> {
        parent ||= req.runId;
        const root = parent === req.runId;
        const n = root ? ++mainRequests : ++childRequests;
        const nextTool = n === 1 && (root || (mode !== "complete" && mode !== "empty"));
        if (!root && mode === "auth") {
          yield { type: "stream_error", status: 403, category: "auth", retryable: false, error: new Error("no access") };
          return;
        }
        yield { type: "turn_start" };
        if (nextTool) {
          const id = { sourceIndex: 0, providerCallId: root ? "task-1" : "child-read" };
          yield { type: "tool_call_start", ...id, name: root ? "Task" : mode === "denied" ? "absent" : "read" };
          yield { type: "tool_call_delta", ...id, argsFragment: JSON.stringify(root
            ? { description: "inspect", prompt: "check the note" } : { path: "note" }) };
          yield { type: "tool_call_end", ...id };
        } else {
          if (root) result = JSON.stringify(req.messages.flatMap(m => m.blocks).filter(b => b.type === "tool_result"));
          if (root || mode !== "empty") yield { type: "text_delta", text: root ? "reported" : "child output" };
        }
        const cached = mode === "cached" || mode === "complete" ? 7801 : 7800;
        yield { type: "turn_end", stopReason: nextTool ? "tool_use" : "end_turn",
          usage: root ? usage : { ...usage, totalInputTokens: cached + 200, uncachedInputTokens: 200,
            cacheReadTokens: cached - 100, cacheWriteTokens: 100 } };
      },
    };
    await writeFile(join(home, "note"), "approved fixture");
    const session = await makeRuntimeFixture(home, {
      tools: [createReadTool()], enableTask: true, workspace: home, attention: mode === "preflight" ? 8 : 8000,
      ports: {
        model: () => port,
        tools: (tools, workingDirectory) => createBuiltinToolPort(tools, { workingDirectory }),
      },
    }).create("scope");
    try {
      const run = session.run([{ role: "user", content: [{ type: "text", text: "delegate" }] }], {});
      for (;;) {
        const next = await run.next();
        if (next.done) {
          expect(next.value.agentResult.reason).toBe("completed");
          break;
        }
      }
      expect(mainRequests).toBe(2);
      const continues = mode === "successive" || mode === "denied";
      expect(childRequests, result.slice(0, 300)).toBe(mode === "preflight" ? 0 : continues ? 2 : 1);
      expect(JSON.parse(result)).toMatchObject([{ toolCallId: "task-1", isError: !continues }]);
      if (continues) {
        expect(result).toContain("child output");
        expect(result).toContain("tokens: 16002");
        expect(result).toContain(mode === "denied" ? "tool_uses: 0" : "tool_uses: 1");
      } else if (mode === "auth") {
        expect(result).toContain("failed (auth)");
      } else if (mode === "empty") {
        expect(result).toContain("empty_output");
      } else {
        expect(result).toContain("sub_agent_context_overflow");
        if (mode !== "preflight") expect(result).toContain("tokens: 8002");
      }
    } finally {
      await session.dispose();
    }
  },
);
