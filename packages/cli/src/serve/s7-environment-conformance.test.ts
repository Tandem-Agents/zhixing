import { mkdir, rm } from "node:fs/promises";
import { resolve } from "node:path";
import type {
  ImmediateRootResourceLease,
  ResourceLease,
  SecretRef,
  SecretStorePort,
} from "@zhixing-ai/core/contracts";
import { ConfirmationBroker } from "@zhixing-ai/core/confirmation";
import { type Message } from "@zhixing-ai/core";
import type {
  KernelRunCompletion,
  KernelRunEnvelope,
} from "@zhixing-ai/orchestrator/runtime";
import {
  createExecutorRole,
  createInProcessAssignmentRuntimeFactory,
  createInProcessRuntimeFactory,
} from "@zhixing-ai/executor";
import {
  LocalWorkspaceProbeAdapter,
  selectExecutorForEnvironment,
  type WorkspaceProbePort,
} from "@zhixing-ai/core/environment";
import {
  createExecutionManifest,
  protocolDigest,
  type ProtocolSignatureVerifier,
} from "@zhixing-ai/core/protocol";
import {
  createDefaultDeviceCapacityPolicy,
  DefaultDeviceCapacityArbiter,
  DefaultStorageMaintenanceGovernor,
} from "@zhixing-ai/core/resources";
import type { SecureMeshConnection } from "@zhixing-ai/mesh";
import { DeviceKey, enrollDeviceIdentity } from "@zhixing-ai/mesh/device-identity";
import { ConversationManager } from "@zhixing-ai/owner-kernel/conversation-manager";
import { runTurnWithCommit } from "@zhixing-ai/owner-kernel/run-turn";
import type { MeshServiceClient } from "@zhixing-ai/mesh/request-channel";
import type {
  MeshServiceDefinition,
  MeshServiceRegistry,
} from "@zhixing-ai/mesh/service-registry";
import { createTempDir } from "@zhixing-ai/test-utils";
import { describe, expect, it } from "vitest";
import {
  acquireExecutorLocalWorkspaceOwner,
  defineLocalWorkspaceAssemblyIdentity,
  startExecutorLocalWorkspaceHost,
} from "../runtime/local-workspace-bootstrap.js";
import {
  createLocalWorkspaceClient,
  type LocalWorkspaceManagementHost,
} from "../runtime/local-workspace-management-host.js";
import type { LocalWorkspaceOwnerLease } from "../runtime/local-workspace-owner.js";
import { setupAuthorityRuntime } from "../setup-delivery.js";
import { createConversationStorageInfrastructure } from "./conversation-storage-infrastructure.js";
import { createAnchorWorksceneConversationStorageProjectionCleanup } from "./workscene-application-adapter.js";
import {
  ConversationProtocolRuntime,
  DurableConversationInteractionObserver,
  type ConversationLosslessDataPlaneTopology,
} from "./conversation-protocol-runtime.js";
import {
  createConversationAssignmentArtifactAuthorityIndex,
  createConversationExecutorHostBoundary,
  NO_REMOTE_CONVERSATION_EXECUTORS,
} from "./conversation-executor-dispatch.js";
import {
  ASSIGNMENT_RECORD_V2_WRITES_ENABLED,
  createConversationExecutorLedger,
} from "./conversation-executor-ledger.js";
import { anchorConversationOwnerRuntime } from "./conversation-owner-runtime.js";
import {
  ConversationAssignmentLedger,
  InProcessAssignmentSubmission,
} from "@zhixing-ai/executor";
import {
  MeshExecutionSnapshotClient,
  registerExecutionSnapshotMeshService,
} from "./execution-snapshot-mesh.js";
import {
  EnvironmentProbeMeshClient,
  registerEnvironmentProbeMeshService,
} from "./environment-probe-mesh.js";
import { createWorksceneDirectory } from "./workscene-directory.js";
import { REJECT_REMOTE_WORKSPACE_PROBE } from "./workscene-remote-workspace-probe.js";
import { createMcpManagementTools } from "./mcp-tools.js";
import { createAnchorRuntimeCapabilityCatalog, createAnchorRuntimeProjectionAssembly, projectConversationCapabilitiesForDevice } from "./workscene-runtime-projection.js";
import { ExecutorRuntimeSubstrate } from "./executor-role-runtime.js";
import { projectRuntimeConfiguration } from "../runtime/runtime-configuration-projections.js";
import { createRuntimeConfigurationSnapshot } from "../runtime/runtime-configuration-snapshot.js";
import { createWorksceneStorageCleanupInfrastructure } from "./workscene-storage-cleanup.js";
import { createAnchorWorksceneAuthorityProjection } from "./workscene-authority-projection.js";

const TEST_EPOCH = Date.now();
const NOW = new Date(TEST_EPOCH).toISOString();
const EXPIRY = new Date(TEST_EPOCH + 60 * 60 * 1000).toISOString();
const EMPTY_PROFILE = {
  tools: [] as string[],
  mcpServers: [] as string[],
  providerIds: [] as string[],
};
const READINESS = {
  tools: [] as string[],
  mcpServers: [] as string[],
  credentialBindings: [],
  deviceScopedCredentialBindingIds: [] as string[],
  credentialGeneration: null,
};
const TEST_ANCHOR_LOSSLESS_DATA_PLANE = Object.freeze({
  kind: "available" as const,
  port: Object.freeze({
    openConversationChannel: async () => {
      throw new Error("S7 environment conformance does not execute a Channel turn");
    },
    openFirstPartySurfaceSession: async () => {
      throw new Error("S7 environment conformance does not execute a first-party turn");
    },
    recoverConversationChannels: async () => 0,
  }),
}) satisfies ConversationLosslessDataPlaneTopology;

describe("S7 environment/workscene production conformance", () => {
  it("signs the real remote product catalog independently of Anchor-only MCP capabilities", async () => {
    const configuration = projectRuntimeConfiguration(createRuntimeConfigurationSnapshot({}));
    const mcpTool = { name: "mcp__remote__lookup", description: "lookup", inputSchema: { type: "object" as const }, call: async () => ({ content: "fixture" }) };
    const remote = new ExecutorRuntimeSubstrate({ runtimeInspectTool: {...mcpTool,name:"runtime_inspect"}, zhixingHome: "/fixture", modelConfiguration: configuration.model, kernelEnvironmentConfiguration: configuration.kernelEnvironment, credentials: {}, createToolImplementation: () => Object.freeze({ create: () => {} }) as never, permissionStorage: { bind: () => Object.freeze({ create: () => {} }) } as never, mcpTools: { snapshot: () => ({ tools: [mcpTool], serverIds: ["remote"] }) }, mcpProductTools: createMcpManagementTools({} as never, { deviceId: "remote", revision: () => "v1", canConnect: false }), systemProtectedPaths: [], interactions: {} as never, artifactStore: () => ({} as never), deviceCapacity: { interactive: {} as never, scheduler: {} as never, orchestration: {} as never } });
    const mcpProductTools = createMcpManagementTools({} as never, { deviceId: "owner", revision: () => "v1" });
    const extraTools = { assembleTools: () => [{ name: "schedule" }, { name: "task_list" }] } as never;
    const mcpTools = { snapshot: () => ({ tools: [{ ...mcpTool, name: "mcp__owner__lookup" }], serverIds: ["owner"] }) };
    const capabilities = createAnchorRuntimeCapabilityCatalog({ mcpProductTools, extraTools, mcpTools, scheduler: {} as never });
    const projections = createAnchorRuntimeProjectionAssembly({ mcpProductTools, agentIdentity: { displayName: "知行" }, capabilities, workscenes: {} as never, worksceneAssignmentTools: {} as never, extraTools, mcpTools, scheduler: {} as never, skillArtifacts: {} as never, createToolImplementation: () => Object.freeze({ create: () => {} }) as never, securityExecution: { bind: () => Object.freeze({ create: () => {} }) } as never, createGuidanceLifecycle: () => ({ id: "fixture" }) });
    const scene = projections.scene({ scene: { sceneId: "reports", name: "Reports" }, absolutePath: "/fixture" });
    const profile = { tools: [...scene.profile.enabledTools, ...scene.runtimeTools.extraTools.map(tool => tool.name)], mcpServers: [...scene.runtimeTools.executionMcpServers], providerIds: [] };
    const result = await runChain("mesh", { profile, capabilities: remote.capabilityCatalog() });
    expect(result).toMatchObject({ tools: expect.arrayContaining(["mcp_discover", "mcp__remote__lookup", "workscene_task_stop"]), mcpServers: ["remote"] });
    expect((result as typeof profile).tools).not.toContain("mcp_connect");
    expect((result as typeof profile).tools).not.toContain("mcp__owner__lookup");
  }, 30_000);
  it("drives the same finite chain through real in-process and mesh composition roots", async () => {
    const local = await runChain("in-process");
    const distributed = await runChain("mesh");

    expect(local).toEqual(distributed);
    expect(local).toEqual({
      bindingPublished: true,
      sceneBound: true,
      assignmentFrozen: true,
      preflight: "workspace-root",
      probe: "directory",
      pathFreeWire: true,
      ownerSession: true,
      ownerExit: true,
      runtimeActivated: true,
      queued: "workspace-unavailable",
      meshAuthorize: true,
      activityMerged: true,
    });
  }, 120_000);
});

async function runChain(topology: "in-process" | "mesh", prepareOnly?: {
  profile: { tools: string[]; mcpServers: string[]; providerIds: string[] };
  capabilities: { readonly tools: readonly string[]; readonly mcpServers: readonly string[] };
}) {
  const root = await createTempDir(`s7-${topology}`);
  const anchorHome = resolve(root, "anchor");
  const executorHome =
    topology === "in-process" ? anchorHome : resolve(root, "executor");
  const anchorKey = await DeviceKey.generate();
  const executorKey =
    topology === "in-process" ? anchorKey : await DeviceKey.generate();
  const anchorIdentity = enrollDeviceIdentity(anchorKey, {
    displayName: "Anchor",
    platform: "headless",
    enrolledAt: NOW,
  });
  const executorIdentity =
    topology === "in-process"
      ? anchorIdentity
      : enrollDeviceIdentity(executorKey, {
          displayName: "Executor",
          platform: "headless",
          enrolledAt: NOW,
        });
  const executorCapacity = createCapacity();
  const anchorCapacity =
    topology === "in-process" ? executorCapacity : createCapacity();
  const previousHome = process.env.ZHIXING_HOME;
  process.env.ZHIXING_HOME = anchorHome;
  let anchor: Awaited<ReturnType<typeof setupAuthorityRuntime>> | undefined;
  let executor: Awaited<ReturnType<typeof setupAuthorityRuntime>> | undefined;
  let workspaceOwner: LocalWorkspaceOwnerLease | undefined;
  let workspaceHost: LocalWorkspaceManagementHost | undefined;
  try {
    workspaceOwner = await acquireExecutorLocalWorkspaceOwner(
      executorHome,
      ["executor"],
    );
    executor = await setupAuthorityRuntime({
      zhixingHome: executorHome,
      secretStore: new MemorySecretStore(),
      deviceKey: executorKey,
      trustedIdentities:
        topology === "mesh" ? [anchorIdentity] : [],
      authorizedDeviceIds:
        topology === "mesh" ? [anchorIdentity.deviceId] : [],
      executorReadiness: prepareOnly ? { ...READINESS, ...prepareOnly.capabilities } : READINESS,
      enableAnchor: topology === "in-process",
      enableLocalExecutor: true,
      deviceCapacity: executorCapacity.arbiter,
      storageMaintenance: executorCapacity.storage,
      clock: () => NOW,
    });
    anchor =
      topology === "in-process"
        ? executor
        : await setupAuthorityRuntime({
            zhixingHome: anchorHome,
            secretStore: new MemorySecretStore(),
            deviceKey: anchorKey,
            trustedIdentities: [executorIdentity],
            authorizedDeviceIds: [executorIdentity.deviceId],
            executorReadiness: READINESS,
            projectConversationCapabilities: projectConversationCapabilitiesForDevice,
            enableAnchor: true,
            enableLocalExecutor: false,
            deviceCapacity: anchorCapacity.arbiter,
            storageMaintenance: anchorCapacity.storage,
            clock: () => NOW,
          });

    if (!executor.workspaceBindingAdmin || !executor.workspaceBindingRecovery) {
      throw new Error("S7 executor did not expose local workspace management ports");
    }
    workspaceHost = await startExecutorLocalWorkspaceHost({
      identity: defineLocalWorkspaceAssemblyIdentity(
        ["executor"],
        workspaceOwner,
      ),
      host: {
        zhixingHome: executorHome,
        management: {
          deviceId: executor.deviceId,
          executorId: executor.executorId,
          admin: executor.workspaceBindingAdmin,
          recovery: executor.workspaceBindingRecovery,
          resources: executor.executorResourceGovernor,
        },
        storageMaintenance: executorCapacity.storage,
      },
    });
    if (!workspaceHost) {
      throw new Error("S7 executor did not start its local workspace management host");
    }

    const workspaceRoot = resolve(root, "workspace");
    await mkdir(workspaceRoot, { recursive: true });
    const workspaceClient = createLocalWorkspaceClient(executorHome);
    const binding = await workspaceClient.authorizeForControl(
      "Project",
      workspaceRoot,
    );

    const mesh =
      topology === "mesh"
        ? createMeshEnvironmentAdapters({
            probe: executor.workspaceProbe!,
            publisher: {
              currentCapability: executor.currentExecutorSnapshot,
              installPermission: executor.installPermissionSnapshot,
              installAssets: executor.installExecutionAssetBundle,
            },
            executorVerifier: executor.verifier,
            ownerVerifier: anchor.verifier,
            ownerDeviceId: anchor.deviceId,
          })
        : undefined;
    if (topology === "mesh") {
      await anchor.acceptExecutorSnapshot(
        await mesh!.snapshots.currentCapability(),
      );
    }
    const created = await anchor.globalState!.mutate(
      {
        kind: "workscene-create",
        name: "Project Scene",
        workspace: {
          deviceId: executor.deviceId,
          bindingRef: binding.bindingRef,
        },
      },
      {
        principal: { kind: "host", component: "s7-conformance" },
        requestId: `scene-${topology}`,
        authority: { domain: "global", anchorEpoch: anchor.anchorEpoch },
        deadlineAt: EXPIRY,
      },
    );
    if (created.kind !== "workscene-applied") {
      throw new Error("Workscene create did not return an applied result");
    }
    await workspaceClient.confirmDelivered();
    const bindingView = await workspaceClient.viewByName("Project");

    const conversationId = `ws:${created.scene.id}:conv_main`;
    const prepared = await anchor.prepareConversationAssignment({
      conversationId,
      executionProfile: prepareOnly?.profile ?? EMPTY_PROFILE,
      permissionRules: [],
      environment: {
        workspace: {
          deviceId: executor.deviceId,
          bindingRef: binding.bindingRef,
        },
      },
      ...(topology === "mesh"
        ? {
            targets: [
              {
                executorId: executor.executorId,
                deviceId: executor.deviceId,
                synchronizePermission: (snapshot, executionAssets) =>
                  mesh!.snapshots.installPermission(snapshot, executionAssets),
              },
            ],
          }
        : {}),
    });
    if (prepareOnly) return prepared.binding.executionProfile;
    const manifest = createExecutionManifest({
      baseRef: {
        execution: "conversation",
        conversationId,
        baseRevision: 0,
      },
      protocolVersion: prepared.policy.manifestCapabilities.protocolVersion,
      requires: {
        ...prepared.policy.manifestRequires,
        permissionSnapshotVersion:
          prepared.policy.permissionSnapshot.snapshotVersion,
      },
      tools: [...prepared.policy.manifestCapabilities.tools],
      mcpServers: [...prepared.policy.manifestCapabilities.mcpServers],
      environment: prepared.environment,
      credentialBindings: [
        ...prepared.policy.manifestCapabilities.credentialBindings,
      ],
    });
    const preflight =
      await executor.preflightLocalConversationEnvironment(manifest);

    const probeLease = rootLease(
      anchorKey,
      `probe-${topology}`,
      executor.executorId,
      anchor.deviceId,
    );
    const probeRequest = anchor.environmentProbeOwner!.issue({
      requestId: `probe-${topology}`,
      deviceId: executor.deviceId,
      bindingRef: binding.bindingRef,
      executorId: executor.executorId,
      resourceLease: probeLease,
    });
    const probePort =
      topology === "in-process"
        ? new LocalWorkspaceProbeAdapter(executor.workspaceProbe!)
        : mesh!.probe;
    const probe = anchor.environmentProbeOwner!.accept(
      probeRequest,
      await probePort.probe(probeRequest),
      executor.executorId,
    );
    let unauthorizedProbeRejected = topology === "in-process";
    if (mesh) {
      try {
        await mesh.unauthorizedProbe.probe(probeRequest);
      } catch {
        unauthorizedProbeRejected = true;
      }
    }
    const runtimeRoots: Array<string | null> = [];
    const runtimeDisposals: string[] = [];
    const executorRole = createExecutorRole({
      async createAgentRuntime(_sessionId, environment) {
        runtimeRoots.push(environment?.workspaceRoot ?? null);
        return deterministicAgentRuntime((reason) => {
          runtimeDisposals.push(reason ?? "missing");
        }) as never;
      },
    });
    const ownerRuntimeFactory = createInProcessRuntimeFactory(executorRole);
    const assignmentRuntimeFactory =
      createInProcessAssignmentRuntimeFactory(executorRole);
    const localLedger = createConversationExecutorLedger({
      Constructor: ConversationAssignmentLedger,
      authority: {
        artifacts: executor.artifacts,
        // 与生产同源：执行前按当前会话权威核对 owner 代次。
        conversationAuthority: executor.conversationAuthority,
        executorCapabilities: executor.executorCapabilities,
        executorId: executor.executorId,
        executorLog: executor.executorLog,
        assignmentResources: executor.executorResourceGovernor,
        permissionSnapshotFor: executor.permissionSnapshotFor,
        preflightLocalConversationEnvironment:
          executor.preflightLocalConversationEnvironment,
        signer: executor.signer,
        validateConversationRuntimeBinding:
          executor.validateConversationRuntimeBinding,
        validateLocalConversationManifest:
          executor.validateLocalConversationManifest,
        verifier: executor.verifier,
      },
      clock: () => NOW,
      assignmentRecordV2Writes: ASSIGNMENT_RECORD_V2_WRITES_ENABLED,
      usageFinal: (assignmentId) =>
        executor.executorResourceGovernor.finalizeLocalAssignment(assignmentId),
    });
    const executorBoundary = createConversationExecutorHostBoundary({
      authority: anchorConversationOwnerRuntime(anchor),
      directory: NO_REMOTE_CONVERSATION_EXECUTORS,
      clock: () => NOW,
      local: {
        ledger: localLedger,
        ConversationAssignmentLedger,
        InProcessAssignmentSubmission,
        runtimeFactory: assignmentRuntimeFactory,
      },
    });
    let conversationManager: ConversationManager;
    const conversationProtocol = new ConversationProtocolRuntime({
      authority: anchor,
      losslessDataPlane: TEST_ANCHOR_LOSSLESS_DATA_PLANE,
      executorDispatch: executorBoundary.application,
      assignmentArtifactAuthority: createConversationAssignmentArtifactAuthorityIndex(),
      assignmentStaging: executorBoundary.staging!,
      manager: () => conversationManager,
      recoverAuxiliary: async () => {},
      interactions: new DurableConversationInteractionObserver(),
      clock: () => NOW,
    });
    conversationManager = new ConversationManager(
      ownerRuntimeFactory,
      {
        idleCheckIntervalMs: 60_000,
        graceTimeoutMs: 60_000,
        idleTimeoutMs: 60_000,
      },
    );
    const worksceneStorageCleanup = createWorksceneStorageCleanupInfrastructure({
      zhixingHome: anchorHome,
      storageMaintenance: anchorCapacity.storage,
    });
    const conversationDirectory = createConversationStorageInfrastructure({
      zhixingHome: anchorHome,
      optimalMaxTokens: 20_000,
      worksceneConversationStorageRemoval: worksceneStorageCleanup.conversations,
    }).directory;
    const worksceneDirectory = createWorksceneDirectory({
      authority: createAnchorWorksceneAuthorityProjection({
        authority: anchor,
        remoteWorkspaceProbe: REJECT_REMOTE_WORKSPACE_PROBE,
      }),
      conversations: conversationManager,
      conversationAuthority: conversationProtocol,
      conversationStorageProjectionCleanup:
        createAnchorWorksceneConversationStorageProjectionCleanup(
          conversationDirectory,
        ),
      sceneStorageRemoval: worksceneStorageCleanup.scenes,
    });
    await worksceneDirectory.recover();
    const entered = await worksceneDirectory.enterScene(
      created.scene.id,
      `surface-${topology}`,
      {
        requestId: `enter-${topology}`,
        recordActivity: false,
      },
    );
    if (!entered) throw new Error("Workscene owner did not enter the scene");
    const ownerConversationId = entered.conversationId;
    let runtimeFrames = 0;
    for await (const _frame of runTurnWithCommit(
      conversationManager,
      ownerConversationId,
      "conformance",
    )) {
      runtimeFrames += 1;
    }
    const assignmentRuntime = await assignmentRuntimeFactory.create(
      ownerConversationId,
      { workspaceRoot: preflight.workspaceRoot },
    );
    let assignmentFrames = 0;
    const assignmentRun = assignmentRuntime.run([
      { role: "user", content: [{ type: "text", text: "conformance" }] },
    ]);
    while (true) {
      const item = await assignmentRun.next();
      if (item.done) break;
      assignmentFrames += 1;
    }
    await assignmentRuntime.dispose();
    await worksceneDirectory.exitScene(
      created.scene.id,
      ownerConversationId,
      `surface-${topology}`,
      `exit-${topology}`,
    );
    let scene: typeof created.scene | null = null;
    await expect
      .poll(
        async () => {
          const sceneResult = await anchor.globalState!.read(
            { kind: "workscene-get", sceneId: created.scene.id },
            {
              principal: { kind: "host", component: "s7-conformance" },
              requestId: `read-${topology}`,
              authority: {
                domain: "global",
                anchorEpoch: anchor.anchorEpoch,
              },
              deadlineAt: EXPIRY,
            },
          );
          scene =
            sceneResult.kind === "workscene-get"
              ? sceneResult.scene
              : null;
          return (
            !!scene &&
            Date.parse(scene.lastActiveAt) >
              Date.parse(created.scene.createdAt)
          );
        },
        { interval: 25, timeout: 10_000 },
      )
      .toBe(true);
    const snapshot = await executor.currentExecutorSnapshot();
    const queued = selectExecutorForEnvironment(
      {
        workspace: {
          deviceId: executor.deviceId,
          bindingRef: "workspace:missing",
        },
      },
      [
        {
          executorId: executor.executorId,
          deviceId: executor.deviceId,
          descriptor: snapshot.descriptor,
        },
      ],
    );
    await conversationManager.disposeAll();

    return {
      bindingPublished: snapshot.descriptor.workspaces.some(
        (entry) =>
          entry.bindingRef === binding.bindingRef &&
          entry.workspaceBindingRevision ===
            bindingView.workspaceBindingRevision,
      ),
      sceneBound:
        scene?.workspace?.deviceId === executor.deviceId &&
        scene.workspace.bindingRef === binding.bindingRef,
      assignmentFrozen:
        prepared.environment.workspace?.workspaceBindingRevision ===
        bindingView.workspaceBindingRevision,
      preflight:
        preflight.workspaceRoot === workspaceRoot
          ? "workspace-root"
          : preflight.error?.code ?? "missing",
      probe: probe.probe,
      pathFreeWire:
        !JSON.stringify({
          scene,
          environment: prepared.environment,
          probeRequest,
          probe,
        }).includes(workspaceRoot),
      ownerSession: ownerConversationId.startsWith(`ws:${created.scene.id}:`),
      ownerExit:
        conversationManager.getObserverCount(ownerConversationId) === 0,
      runtimeActivated:
        runtimeRoots.length === 2 &&
        runtimeRoots[0] === null &&
        runtimeRoots[1] === workspaceRoot &&
        runtimeFrames === 2 &&
        assignmentFrames === 2 &&
        runtimeDisposals.join(",") ===
          "assignment-dispose,session-dispose",
      queued: queued.kind === "queued" ? queued.reason : queued.kind,
      meshAuthorize:
        topology === "in-process" ||
        (mesh!.calls.get("environment.probe") === 2 &&
          mesh!.calls.get("execution.snapshot") === 3 &&
          mesh!.authorizationChecks === 5 &&
          unauthorizedProbeRejected),
      activityMerged:
        !!scene &&
        Date.parse(scene.lastActiveAt) > Date.parse(created.scene.createdAt),
    };
  } finally {
    try {
      await workspaceHost?.close();
      try {
        await executor?.stopStorageMaintenance();
        if (anchor && anchor !== executor) await anchor.stopStorageMaintenance();
      } finally {
        await workspaceOwner?.release();
      }
    } finally {
      if (previousHome === undefined) delete process.env.ZHIXING_HOME;
      else process.env.ZHIXING_HOME = previousHome;
      await rm(root, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      });
    }
  }
}

function createCapacity() {
  const arbiter = new DefaultDeviceCapacityArbiter({
    policy: createDefaultDeviceCapacityPolicy(),
    probe: () => ({
      cpuBusyRatio: 0,
      availableMemoryBytes: 16 * 1024 * 1024 * 1024,
      processRssBytes: 64 * 1024 * 1024,
      temporaryBytesAvailable: 16 * 1024 * 1024 * 1024,
    }),
  });
  return {
    arbiter,
    storage: new DefaultStorageMaintenanceGovernor({ capacity: arbiter }),
  };
}

function deterministicAgentRuntime(
  onDispose: (reason: string | undefined) => void,
) {
  const confirmationBroker = new ConfirmationBroker();
  const assistant: Message = {
    role: "assistant",
    content: [{ type: "text", text: "ready." }],
  };
  return {
    confirmationBroker,
    drainLifecycleDiagnostics: () => [],
    executionPermissionRules: () => [],
    executionProfile: () => EMPTY_PROFILE,
    securitySnapshot: () => ({
      contextId: { kind: "main" as const },
      workspacePath: null,
      permissionRules: [],
      builtinRules: [],
      rateLimits: [],
      confirmations: [],
    }),
    async run(input: KernelRunEnvelope): Promise<KernelRunCompletion> {
      await input.observation.onEvent?.({ type: "text_delta", text: "ready" });
      await input.observation.onEvent?.({ type: "text_delta", text: "." });
      return {
        terminal: {
          reason: "completed",
          message: assistant,
          usage: { inputTokens: 1, outputTokens: 1 },
        },
        artifacts: {
          runRecord: {
            timestamp: NOW,
            messages: [input.modelInput.messages.at(-1)!, assistant],
            usage: { inputTokens: 1, outputTokens: 1 },
            source: "interactive",
          },
          newMessages: [assistant],
          durationMs: 1,
        },
      };
    },
    abort: () => false,
    async dispose(reason?: string) {
      onDispose(reason);
    },
  };
}

function createMeshEnvironmentAdapters(input: {
  probe: WorkspaceProbePort;
  publisher: {
    currentCapability(): ReturnType<
      Awaited<ReturnType<typeof setupAuthorityRuntime>>["currentExecutorSnapshot"]
    >;
    installPermission(
      snapshot: Parameters<
        Awaited<ReturnType<typeof setupAuthorityRuntime>>["installPermissionSnapshot"]
      >[0],
    ): ReturnType<
      Awaited<ReturnType<typeof setupAuthorityRuntime>>["installPermissionSnapshot"]
    >;
    installAssets(
      bundle: Parameters<
        Awaited<ReturnType<typeof setupAuthorityRuntime>>["installExecutionAssetBundle"]
      >[0],
    ): ReturnType<
      Awaited<ReturnType<typeof setupAuthorityRuntime>>["installExecutionAssetBundle"]
    >;
  };
  executorVerifier: ProtocolSignatureVerifier,
  ownerVerifier: ProtocolSignatureVerifier,
  ownerDeviceId: string,
}) {
  const definitions = new Map<string, MeshServiceDefinition>();
  const calls = new Map<string, number>();
  let authorizationChecks = 0;
  const registry = {
    register(serviceId: string, definition: MeshServiceDefinition) {
      definitions.set(serviceId, definition);
      return () => definitions.delete(serviceId);
    },
  } as MeshServiceRegistry;
  registerEnvironmentProbeMeshService(
    registry,
    input.probe,
    input.executorVerifier,
    (deviceId) => deviceId === input.ownerDeviceId,
  );
  registerExecutionSnapshotMeshService(
    registry,
    input.publisher,
    (deviceId) => deviceId === input.ownerDeviceId,
    input.executorVerifier,
  );
  const clientFor = (peerDeviceId: string): MeshServiceClient => {
    const connection = {
      peer: { deviceId: peerDeviceId, publicKey: "test-public-key" },
    } as unknown as SecureMeshConnection;
    return {
      request(serviceId, payload, signal) {
        const definition = definitions.get(serviceId);
        if (!definition) {
          throw new Error(`S7 mesh service is unavailable: ${serviceId}`);
        }
        calls.set(serviceId, (calls.get(serviceId) ?? 0) + 1);
        authorizationChecks += 1;
        if (definition.authorize && !definition.authorize(connection)) {
          throw new Error(`S7 mesh service rejected the owner: ${serviceId}`);
        }
        return definition.handler(
          payload,
          connection,
          signal ?? new AbortController().signal,
        );
      },
    };
  };
  const client = clientFor(input.ownerDeviceId);
  return {
    probe: new EnvironmentProbeMeshClient(client, input.ownerVerifier),
    unauthorizedProbe: new EnvironmentProbeMeshClient(
      clientFor("device:unauthorized"),
      input.ownerVerifier,
    ),
    snapshots: new MeshExecutionSnapshotClient(client, input.ownerVerifier),
    calls,
    get authorizationChecks() {
      return authorizationChecks;
    },
  };
}

function rootLease(
  signer: DeviceKey,
  requestId: string,
  executorId: string,
  localDomainId: string,
): ImmediateRootResourceLease {
  const payload: Omit<ResourceLease, "digest" | "signature"> = {
    v: 1,
    reservationId: `reservation:${requestId}`,
    admissionClass: "interactive",
    workload: { kind: "control", id: requestId, attempt: 1 },
    scopeBinding: { kind: "control", subject: requestId },
    audience: { executorId },
    budget: { maxCalls: 8 },
    domain: { kind: "local", localDomainId, localGovernorEpoch: 1 },
    issuedAt: NOW,
    expiry: EXPIRY,
  };
  const withDigest = {
    ...payload,
    digest: protocolDigest("ResourceLease", 1, payload),
  };
  return {
    ...withDigest,
    signature: signer.sign("ResourceLease", 1, withDigest),
  } as ImmediateRootResourceLease;
}

class MemorySecretStore implements SecretStorePort {
  readonly #entries = new Map<string, string>();

  async put(ref: SecretRef, value: string) {
    this.#entries.set(secretKey(ref), value);
  }

  async get(ref: SecretRef) {
    return this.#entries.get(secretKey(ref)) ?? null;
  }
  async getOrCreate(ref: SecretRef, create: () => string): Promise<string> {
    const storageKey = secretKey(ref);
    const existing = this.#entries.get(storageKey);
    if (existing !== undefined) return existing;
    const value = create();
    this.#entries.set(storageKey, value);
    return value;
  }


  async delete(ref: SecretRef) {
    this.#entries.delete(secretKey(ref));
  }

  async list(prefix: string) {
    return [...this.#entries.keys()]
      .filter((value) => value.startsWith(prefix))
      .map((value) => {
        const separator = value.indexOf("/");
        return {
          kind: value.slice(0, separator) as SecretRef["kind"],
          bindingId: value.slice(separator + 1),
        };
      });
  }

  async unlockState() {
    return "unlocked" as const;
  }
}

function secretKey(ref: SecretRef): string {
  return `${ref.kind}/${ref.bindingId}`;
}
