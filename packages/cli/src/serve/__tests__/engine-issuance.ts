import { join } from "node:path";
import assert from "node:assert/strict";
import type { ArtifactStore } from "@zhixing-ai/core/authority";
import { AssignmentStreamSpool } from "@zhixing-ai/executor";
import { readFile, writeFile } from "node:fs/promises";
import { createAgentEngine, FileArtifactSpillStore, FileTransactionalJournal } from "@zhixing-ai/agent-engine/durable";
import type { IConfirmationBroker, ConfirmationLifecycleObserver } from "@zhixing-ai/core/confirmation";
import { MockLLMProvider } from "@zhixing-ai/core/test-support/mock-provider";
import {
  bindPermissionRuleExecutionSource,
  PermissionStore,
  toPermissionContext,
} from "@zhixing-ai/core/security";
import type { ToolDefinition, LLMRole } from "@zhixing-ai/core/types";
import { createProviderModelPort } from "@zhixing-ai/providers";
import { createBuiltinToolPort } from "@zhixing-ai/tools-builtin";
import {
  createKernelModelProviderBinding,
  createKernelRuntimeEnvironment,
  createKernelWindowPromptProjection,
  type KernelSecurityExecutionFactory,
} from "@zhixing-ai/orchestrator/runtime";
import { mainProfile } from "@zhixing-ai/orchestrator/profile";
import { RuntimeHost, createRuntimeExecution } from "@zhixing-ai/runtime-host";
import {
  createConversationRuntimeProjection,
  createRuntimeToolProjection,
} from "@zhixing-ai/runtime-host/conversation-runtime-projection";
import { createAssignmentRuntimeAdapter } from "@zhixing-ai/runtime-host/session-adapter";
import { createAgentJobRuntimePort } from "../agent-job-runtime.js";

export type Cut = "approval" | "terminal" | "writer" | "cancel-pending" | "cancel-inflight";
export const LARGE_NOTE_OUTPUT = "test.".repeat(34000);
export const noteTool = "approve_note";

export function deferredSignal() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

/** Read back the persisted producer state after the host has released its writers. */
export async function expectClosedAssignmentStreams(home: string, artifacts: ArtifactStore, count: number) {
  const spool = new AssignmentStreamSpool(join(home, "distributed-runtime", "assignment-streams"), artifacts);
  try {
    const ids = await spool.assignmentIds();
    assert.equal(ids.length, count);
    for (const id of ids) {
      const saved = await spool.snapshot(id);
      assert.equal(saved.terminal, true, `Open output stream for ${id}`);
      assert.equal(saved.finalSeq, saved.lastSeq);
    }
  } finally {
    await spool.stopStorageMaintenance();
  }
}

function createTestSecurityExecution(): KernelSecurityExecutionFactory {
  return Object.freeze({
    create(request: Parameters<KernelSecurityExecutionFactory["create"]>[0]) {
      const store = new PermissionStore({
        rootDir: null,
        extractArgument: request.extractArgument,
      });
      for (const contribution of request.builtinRuleSets) {
        store.registerBuiltinRules(contribution.namespace, [...contribution.rules]);
      }

      const contextId = Object.freeze(toPermissionContext({ kind: "main" as const }));
      return Object.freeze({
        contextId,
        trustContext: Object.freeze({ kind: "global" as const }),
        permissionRuleSource: bindPermissionRuleExecutionSource(store, contextId),
        persistentApprovals: true,
        async recordApproval() {
          return Object.freeze({ kind: "recorded" as const });
        },
        securitySnapshot() {
          return Object.freeze({
            contextId,
            workspacePath: request.workspacePath,
            permissionRules: Object.freeze(store.list(contextId)),
            confirmations: Object.freeze([]),
          });
        },
        executionPermissionRules() {
          return Object.freeze(store.snapshot(contextId));
        },
      });
    },
  });
}

/** Assemble the real conversation and job ports. Tests can control inputs and inject an engine through public contracts. */
export function makeRuntimeFixture(
  home: string,
  options: {
    ports: import("@zhixing-ai/runtime-host").ExecutionPorts;
    tools: ToolDefinition[];
    enableTask?: boolean;
    attention?: number;
    observe?: import("@zhixing-ai/orchestrator/runtime").DecorateRunBusFn;
    role?: LLMRole;
    workspace?: string;
    interactions?: ConfirmationLifecycleObserver;
  },
) {
  const { ports, tools, workspace, interactions } = options;
  const provider = new MockLLMProvider([]);
  const role: LLMRole = options.role ?? {
    provider,
    model: "mock-model",
    chat: (req) => provider.chat({ ...req, model: "mock-model" }),
  };
  const host = new RuntimeHost({
    execution: createRuntimeExecution(ports),
    modelProvider: {
      create: () =>
        createKernelModelProviderBinding({
          primaryRole: "main",
          roles: { main: role, light: role, power: role },
          roleThinking: { main: undefined, light: undefined, power: undefined },
          defaultMaxOutputTokens: { main: 128, light: 128, power: 128 },
          primary: {
            budget: { contextWindow: 128000, maxOutputTokens: 128 },
            inputCapabilities: { images: false },
            attention: { optimalMaxTokens: options.attention ?? 64000, riskMaxTokens: options.attention ?? 96000 },
          },
        }),
    },
    runtimeEnvironment: {
      create: () =>
        createKernelRuntimeEnvironment({
          agentIdentity: { displayName: "test" },
          sessionType: "interactive",
          workspace: workspace ? { path: workspace, source: "runtime" } : { path: null, source: "none" },
          globalConfigPath: join(home, "config.jsonc"),
        }),
    },
    systemProtectedPaths: [],
    segmentDeps: undefined,
    confirmationLifecycleObserver: interactions,
    decorateRunBus: options.observe ?? (() => () => {}),
    onSecurityBlocked: () => {},
  });
  const projection = createConversationRuntimeProjection({
    ...(workspace && { workspace }),
    profile: {
      ...mainProfile({ hasWorkspace: !!workspace }),
      enabledTools: options.enableTask ? ["Task"] : [],
    },
    primaryRole: "main",
    runtimeTools: createRuntimeToolProjection({
      extraTools: tools,
      executionMcpServers: [],
      implementation: Object.freeze({
        create: () => Object.freeze({ tools: Object.freeze([]), permissionRuleSets: Object.freeze([]) }),
      }),
    }),
    windowPrompt: Object.freeze({
      project: async () =>
        createKernelWindowPromptProjection({ revision: -1, segment: "skill-index", content: null }),
    }),
    securityExecution: createTestSecurityExecution(),
  });
  return {
    host,
    projection,
    async create(id: string, attach?: (broker: IConfirmationBroker) => void) {
      const runtime = await host.createConversationRuntime(projection);
      attach?.(runtime.confirmationBroker);
      return createAssignmentRuntimeAdapter(id, runtime);
    },
  };
}

export const mockReadiness = {
  modelConnections: [
    {
      connectionId: "mock",
      adapter: "openai-compatible",
      authMode: "none",
      ready: true,
      revision: "local-test",
      boundRoles: ["main"],
    },
  ],
  readyRoles: ["main"],
} as const;

/** New host instance for every issuance. Only the model and the interruption point are controlled. */
export function assignedNote(home: string, cut: Cut | "uninterrupted", interactions?: ConfirmationLifecycleObserver) {
  const journalRoot = join(home, "note-run");
  const spill = new FileArtifactSpillStore({ rootDir:join(home,"note-spill"), retentionTtlMs:86400000 });
  const file = join(home, "approved.note");
  let cutCount = 0;
  let runId = "";
  let writes = 0;
  let confirmations = 0;
  const interrupt = deferredSignal();
  const provider = new MockLLMProvider([
    { toolCalls: [{ id: "proposal", name: noteTool, input: { text: "checked" } }] },
    { text: "done" },
  ]);
  const role: LLMRole = {
    provider,
    model: "mock-model",
    chat: (req) => provider.chat({ ...req, model: "mock-model" }),
  };
  const tool: ToolDefinition = {
    name: noteTool,
    maxResultChars:1024,
    description: "Write an approved note in the test directory.",
    effectClass: "stateful_local",
    conflictDomain: "note",
    requiresExplicitConfirmation: true,
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
      additionalProperties: false,
    },
    boundaries: [{ boundaryType: "app-state", access: "write", dynamic: false }],
    async call(input, ctx) {
      ctx.abortSignal?.throwIfAborted();
      writes++;
      await writeFile(file, String(input.text), { flag: "wx" });
      if (cut === "cancel-inflight") {
        interrupt.resolve();
        if (!ctx.abortSignal?.aborted)
          await new Promise<void>((resolve) =>
            ctx.abortSignal!.addEventListener("abort", () => resolve(), { once: true }),
          );
      }
      if (cut === "writer" || cut === "cancel-inflight")
        return {
          content: "receipt lost",
          isError: true,
          executionEvidence: {
            writerStopped: false,
            effectNotStarted: false,
            effectFailedCleanly: false,
            noExternalJob: true,
          },
        };
      return { content: cut === "terminal" || cut === "uninterrupted" ? LARGE_NOTE_OUTPUT : "approved once" };
    },
  };
  function host() {
    const journal = new FileTransactionalJournal({ rootDir: journalRoot });
    return makeRuntimeFixture(home, {
      tools: [tool],
      role,
      interactions,
      ports: {
        journal,
        spillPort:spill,
        model: createProviderModelPort,
        tools: (list, workingDirectory) =>
          createBuiltinToolPort(list, { workingDirectory, fenceVerifier: journal.createFenceVerifier() }),
        createEngine: (opts) => {
          const engine = createAgentEngine(opts);
          return {
            ...engine,
            async *observe(...args: Parameters<typeof engine.observe>) {
              for await (const entry of engine.observe(...args)) {
                runId = entry.event.runId;
                const type = entry.event.type;
                if (
                  !cutCount &&
                  ((cut === "approval" && type === "run_parked") ||
                    (cut === "terminal" && type === "run_terminal"))
                ) {
                  cutCount++;
                  throw Error("injected owner handoff");
                }
                yield entry;
              }
            },
          };
        },
      },
    });
  }
  const engineAuthority = host().host.engineAuthority;
  return {
    interrupt: interrupt.promise,
    async expire() {
      assert.equal((await spill.prune(Date.now()+2*86400000)).removedIds.length,1);
      return "pruned" as const;
    },
    async progress() {
      const state = runId && (await new FileTransactionalJournal({ rootDir: journalRoot }).snapshot(runId));
      return {
        calls: provider.callCount,
        writes,
        confirmations,
        cutCount,
        terminal: state && state.terminal?.error,
      };
    },
    async observation() {
      const journal = new FileTransactionalJournal({ rootDir: journalRoot });
      if (!runId) throw Error("No engine run was issued");
      const snap = await journal.snapshot(runId, { checkpoint: true });
      return {
        held: await journal.listUnverifiedWritersInDomain("note"),
        terminal: snap?.terminal,
        intents: snap?.checkpoint?.intentStates,
        proofs: snap?.facts.filter((e) => e.type === "writer_termination_verified") ?? [],
      };
    },
    async inspect() {
      return {
        writes,
        cutCount,
        confirmations,
        models: provider.callCount,
        note: await readFile(file, "utf8"),
      };
    },
    conversation: {
      engineAuthority,
      async create(id: string) {
        return host().create(id, (broker) => {
          broker.onRequest((req) => {
            confirmations++;
            if (cut === "cancel-pending") {
              interrupt.resolve();
              return;
            }
            queueMicrotask(() => broker.resolve(req.id, { kind: "allow-once" }));
          });
        });
      },
    },
    job: createAgentJobRuntimePort({
      engineAuthority,
      create: async (_instruction, confirmationBroker: IConfirmationBroker) => {
        confirmationBroker.onRequest(() => {
          confirmations++;
        });
        const fixture = host();
        return fixture.host.createJobRuntime({ ...fixture.projection, confirmationBroker });
      },
    }),
  };
}
