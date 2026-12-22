import { invokeWithPolicy } from "../../../../orchestrator/src/security/__tests__/exercise-policy.js";
import path from "node:path";
import { ConfirmationBroker } from "@zhixing-ai/core/confirmation";
import { type AgentYield, type RunResult } from "@zhixing-ai/core/types";
import { type ChannelChallengeMessage } from "@zhixing-ai/core/channels";
import { type Message, type ToolDefinition } from "@zhixing-ai/core";
import { SecurityPipeline, type PermissionRule } from "@zhixing-ai/core/security";
import type { KernelSecurityExecution } from "@zhixing-ai/orchestrator/runtime";
import { createPermissionStorageInfrastructure } from "../permission-storage-infrastructure.js";
import {
  FileArtifactStore,
  FileAuthorityCommitLog,
  FileResumableArtifactReceiver,
} from "@zhixing-ai/core/authority";
import type {
  AuthorityCallContext,
  AuthorityCapability,
  ChannelResponderRef,
  ExecutionStatusNotice,
  ExecutionRef,
  SecretRef,
  SecretStorePort,
  StreamFrame,
  TaskDefinition,
  TrustRuleSnapshot,
} from "@zhixing-ai/core/contracts";
import {
  canonicalize,
  createAuthorityPrincipalMethodGuard,
  createJobCommitFence,
  createSignedCapabilityDescriptor,
  createSignedChannelChallengeToken,
  createSignedExecutorVersionInventory,
  createSignedTrustRuleSnapshot,
  jobDeliveryPlanDigest,
  ownerControlRequestDigest,
  MAX_CLOCK_SKEW_MS,
  dispatchEnvelopeDigest, protocolDigest, MODEL_EXECUTION_PROTOCOL_VERSION,
  type ExecutorCapabilitySnapshot,
  type ProtocolSigner,
  type UnsignedJobEnvelope,
} from "@zhixing-ai/core/protocol";
import {
  AssignmentStreamSpool,
  AssignmentStreamWriter,
} from "@zhixing-ai/executor/assignment-stream-spool";
import {
  ConversationAssignmentLedger,
  DataPlaneTicketRegistry,
  ExecutorResourceGovernor,
  InProcessAssignmentSubmission,
} from "@zhixing-ai/executor";
import type { MeshServiceRegistry, SecureMeshConnection } from "@zhixing-ai/mesh";
import type { MeshServiceClient } from "@zhixing-ai/mesh/request-channel";
import { ConversationManager } from "@zhixing-ai/owner-kernel/conversation-manager";
import { createInitialControlEnvelope } from "@zhixing-ai/owner-kernel/control-admission";
import { registerDeviceLifecycleProjection } from "@zhixing-ai/core/authority/startup-definitions";
import { registerControlAdmissionProjection, registerConversationIdentityProjection, registerConversationRecoveryProjection,
  registerConversationTransferProjection, registerDeferredIntentProjection } from "@zhixing-ai/owner-kernel/startup-definitions";
import {
  type AssignmentSubmissionAuthorizer,
  type InProcessDispatchContextFactory,
} from "@zhixing-ai/owner-kernel/conversation-assignment";
import { type RuntimeFactory, type SessionRuntime } from "@zhixing-ai/owner-kernel/types";
import {
  InProcessJobDispatcher,
  JobJournal,
  type JobAssignmentPlan,
} from "@zhixing-ai/owner-kernel/job-assignment";
import { projectSessionTurn } from "@zhixing-ai/rpc";
import { createTempDir } from "@zhixing-ai/test-utils";
import { assignmentSubmissionContext, finishCancelledOutput, type OpenAssignmentStream } from "../assignment-worker-obligations.js";
import { readCommittedToolOutput } from "../committed-tool-output.js";
import { checkPublishedPages } from "./tool-output-proof.js";
import { assignedNote, deferredSignal, expectClosedAssignmentStreams, noteTool, type Cut } from "./engine-issuance.js";
import { describe, expect, it, vi } from "vitest";
import { setupAuthorityRuntime, type AuthorityRuntimeStack } from "../../setup-delivery.js";
import {
  ASSIGNMENT_ARTIFACT_SERVICE,
  RESOURCE_USAGE_SERVICE,
  RUN_EXECUTOR_SERVICE,
  RUN_SUBMISSION_SERVICE,
  MeshResourceUsageIntake,
  MeshRunExecutorPort,
  MeshRunSubmissionPort,
  createAssignmentArtifactServiceHandler,
  createResourceUsageMeshServiceHandler,
  createRunExecutorMeshServiceHandler,
  createRunSubmissionMeshServiceHandler,
} from "../assignment-mesh-adapter.js";
import {
  ASSIGNMENT_STREAM_SERVICE,
  AssignmentStreamMeshClient,
} from "../assignment-stream-mesh.js";
import { ConversationAssignmentWorker } from "../conversation-assignment-worker.js";
import { createMeshRunInput, registerConversationCommunicationMesh } from "../conversation-communication-mesh.js";
import { ASSIGNMENT_RECORD_V2_WRITES_ENABLED } from "../conversation-executor-ledger.js";
import {
  ConversationProtocolRuntime,
  DurableConversationInteractionObserver,
} from "../conversation-protocol-runtime.js";
import {
  createConversationAssignmentArtifactAuthorityIndex,
  createConversationExecutorHostBoundary,
  NO_REMOTE_CONVERSATION_EXECUTORS,
  type ConversationExecutorTopologyDirectory,
} from "../conversation-executor-dispatch.js";
import { anchorConversationOwnerRuntime } from "../conversation-owner-runtime.js";
import {
  DataPlaneTicketMeshClient,
} from "../data-plane-ticket-mesh.js";
import type { JobInteractionGrantPort } from "../durable-job-interactions.js";
import { enrollDeviceIdentity } from "@zhixing-ai/mesh/device-identity";
import {
  createExecutorDataPlaneAssignmentPair,
  type ExecutorDataPlaneRuntime,
} from "../executor-data-plane-runtime.js";
import { loadOrCreateDeviceKey } from "../mesh-device-key.js";
import type { JobRuntimePort } from "../job-assignment-worker.js";
import { ExecutorJobOwnerAssembly } from "../executor-job-owner.js";
import {
  JOB_INTERACTION_SERVICE,
  JobInteractionMeshClient,
  createJobInteractionServiceHandler,
} from "../job-interaction-mesh.js";
import {
  ExecutionStatusHub,
  FirstPartyFinalitySession,
} from "../first-party-finality-session.js";
import { JobStatusDirectory } from "../job-status-directory.js";
import {
  createConversationLosslessDataPlaneAssemblyHandle,
  createLosslessDataPlaneComposition,
} from "../lossless-data-plane-composition.js";
import type { ChannelChallengeDeliveryPort } from "../lossless-data-plane-runtime.js";
import {
  AssignmentDataPlaneTopologyAdapter,
  type AssignmentDataPlaneRemoteDirectory,
  type AssignmentDataPlaneTarget,
} from "../assignment-data-plane-topology.js";
import { createOwnerControlAuthorizer } from "../owner-control-authorizer.js";

// 场景基准时间取真实当前时刻,且每个场景开跑时刷新:授权物的接受方按
// 真实(含单调)时钟校验剩余时效,控制租约仅 60 秒——晚启动的用例若沿用
// 模块加载时刻,租约在开跑前就已耗尽。
let NOW = new Date().toISOString();
let EXPIRY = new Date(Date.parse(NOW) + 2 * 60 * 60 * 1000).toISOString();
// 控制租约受 60 秒协议上限约束,与其余授权物的两小时窗口分开派生。
let CONTROL_LEASE_EXPIRY = new Date(Date.parse(NOW) + 60_000).toISOString();

function refreshScenarioClock(): void {
  NOW = new Date().toISOString();
  EXPIRY = new Date(Date.parse(NOW) + 2 * 60 * 60 * 1000).toISOString();
  CONTROL_LEASE_EXPIRY = new Date(Date.parse(NOW) + 60_000).toISOString();
}
const DIGEST = `sha256:${"2".repeat(64)}` as const;
const DURABLE_IO_TEST_TIMEOUT_MS = 120_000;

const executorReadiness = {
  tools: [] as string[],
  mcpServers: [] as string[],
  credentialBindings: [],
  deviceScopedCredentialBindingIds: [] as string[],
  credentialGeneration: null,
};

const runtimeAuthorityFacts = {
  executionPermissionRules: () => [],
  securitySnapshot: () => ({
    contextId: { kind: "main" as const },
    workspacePath: null,
    permissionRules: [],
    builtinRules: [],
    rateLimits: [],
    confirmations: [],
  }),
  executionProfile: () => ({
    tools: [],
    mcpServers: [],
    providerIds: [],
  }),
} satisfies Pick<
  SessionRuntime,
  "executionPermissionRules" | "securitySnapshot" | "executionProfile"
>;

const responder: ChannelResponderRef = {
  channelId: "feishu",
  platformSubject: "user-fixed",
};

type ExecutionTopology = "local" | "remote";
type ConversationSurface = "first-party" | "channel";

class MemorySecretStore implements SecretStorePort {
  readonly #values = new Map<string, string>();

  async put(ref: SecretRef, value: string): Promise<void> {
    this.#values.set(`${ref.kind}/${ref.bindingId}`, value);
  }

  async get(ref: SecretRef): Promise<string | null> {
    return this.#values.get(`${ref.kind}/${ref.bindingId}`) ?? null;
  }
  async getOrCreate(ref: SecretRef, create: () => string): Promise<string> {
    const storageKey = `${ref.kind}/${ref.bindingId}`;
    const existing = this.#values.get(storageKey);
    if (existing !== undefined) return existing;
    const value = create();
    this.#values.set(storageKey, value);
    return value;
  }


  async delete(ref: SecretRef): Promise<void> {
    this.#values.delete(`${ref.kind}/${ref.bindingId}`);
  }

  async list(): Promise<SecretRef[]> {
    return [];
  }

  async unlockState(): Promise<"unlocked"> {
    return "unlocked";
  }
}

type ServiceHandler = (
  payload: Uint8Array,
  connection: SecureMeshConnection,
  signal: AbortSignal,
) => Promise<Uint8Array>;

function serviceClient(
  handlers: ReadonlyMap<string, ServiceHandler>,
  peerDeviceId: string,
  requestCounts?: Map<string, number>,
  failRequest?: (
    serviceId: string,
    payload: Uint8Array,
    call: number,
  ) => boolean,
): MeshServiceClient {
  const connection = {
    peer: { deviceId: peerDeviceId, publicKey: "test" },
  } as unknown as SecureMeshConnection;
  return {
    async request(serviceId, payload, signal) {
      const call = (requestCounts?.get(serviceId) ?? 0) + 1;
      requestCounts?.set(serviceId, call);
      if (failRequest?.(serviceId, payload, call)) {
        throw new Error(`Injected ${serviceId} transport interruption`);
      }
      const handler = handlers.get(serviceId);
      if (!handler) throw new Error(`S6 mesh service is unavailable: ${serviceId}`);
      return handler(
        payload,
        connection,
        signal ?? new AbortController().signal,
      );
    },
  };
}

function captureMeshServices(
  handlers: Map<string, ServiceHandler>,
): MeshServiceRegistry {
  return {
    register(serviceId, definition) {
      const handler: ServiceHandler = async (payload, connection, signal) => {
        if (definition.authorize && !definition.authorize(connection)) {
          throw new Error(`S6 mesh peer is unauthorized: ${serviceId}`);
        }
        return definition.handler(payload, connection, signal);
      };
      handlers.set(serviceId, handler);
      return () => {
        if (handlers.get(serviceId) === handler) handlers.delete(serviceId);
      };
    },
  } as MeshServiceRegistry;
}

function remoteDataPlaneDirectory(
  executorId: string,
  client: MeshServiceClient,
): AssignmentDataPlaneRemoteDirectory {
  return {
    remoteDataPlaneTarget(candidate): AssignmentDataPlaneTarget {
      if (candidate !== executorId) {
        throw new Error("S6 remote data plane selected another executor");
      }
      const stream = new AssignmentStreamMeshClient(client);
      const tickets = new DataPlaneTicketMeshClient(client);
      return {
        acceptTicket: (ticket) => tickets.accept(ticket),
        answerChannel: (input) => tickets.answerChannel({
          ...input,
        }),
        resolveNoInteractiveSurface: (input) =>
          tickets.resolveNoInteractiveSurface(input),
        ownerStream: () => stream,
        directSurfaceStream: () => undefined,
      };
    },
  };
}

function fakeChannels(sendChallenge: ReturnType<typeof vi.fn>): ChannelChallengeDeliveryPort {
  return {
    supports: (channelId) => channelId === "feishu",
    sendChallenge,
  };
}

function createRuntime(
  home: string,
  interactions: DurableConversationInteractionObserver,
  surface: ConversationSurface,
  receiveAtBoundary?: (port: import("@zhixing-ai/core/types").RunInputPort) => Promise<readonly Message[]>,
): SessionRuntime {
  const broker = new ConfirmationBroker({ lifecycleObserver: interactions });
  if (surface === "first-party") {
    broker.onRequest((request) => {
      queueMicrotask(() => broker.resolve(request.id, { kind: "allow-once" }));
    });
  } else {
    // 渠道场景:executor 侧存在等待远端裁决的交互面,请求保持挂起,
    // 由渠道 grant 经耐久答复端口解决;无订阅者会触发 fail-closed 兜底。
    broker.onRequest(() => {});
  }
  const assistant: Message = {
    role: "assistant",
    content: [{ type: "text", text: "done" }],
  };
  return {
    ...runtimeAuthorityFacts,
    sessionId: `s6-runtime-${surface}`,
    confirmationBroker: broker,
    async *run(messages, options): AsyncGenerator<AgentYield, RunResult> {
      const createdAt = Date.parse(NOW);
      await broker.requestConfirmation({
        id: `confirmation-${surface}`,
        tool: "bash",
        toolInput: { command: "pwd" },
        workingDirectory: home,
        display: {
          title: "Run?",
          body: { kind: "generic", summary: "pwd" },
          cwd: home,
        },
        options: [{ kind: "allow-once", label: "Allow" }],
        sessionType: "interactive",
        contextId: { kind: "main" },
        createdAt,
        expiresAt: createdAt + 60_000,
      });
      const received = receiveAtBoundary ? await receiveAtBoundary(options!.inputPort!) : [];
      yield { type: "text_delta", text: "done" };
      return {
        agentResult: {
          reason: "completed",
          message: assistant,
          usage: { inputTokens: 1, outputTokens: 1 },
        },
        runRecord: {
          timestamp: NOW,
          messages: [messages.at(-1)!, ...received, assistant],
          usage: { inputTokens: 1, outputTokens: 1 },
          source: surface === "channel" ? "channel" : "interactive",
        },
        newMessages: [...received, assistant],
        durationMs: 1,
      };
    },
    abort: () => false,
    async dispose() {},
  };
}

function executorSnapshot(
  executorId: string,
  signer: ProtocolSigner,
  permissionSnapshotVersion: number,
  inventoryRevision = 1,
  port?: string,
): ExecutorCapabilitySnapshot {
  return {
    descriptor: createSignedCapabilityDescriptor(
      {
        executorId,
        revision: 1,
        protocolVersion: port ? MODEL_EXECUTION_PROTOCOL_VERSION : "1",
        ...(port && {modelConnections:[{
          connectionId:"mock",adapter:"openai-compatible" as const,authMode:"none" as const,
          ready:true, revision:"local-test",boundRoles:["main" as const],
        }],readyRoles:["main" as const]}),
        workspaces: [],
        tools: [...(port ? [port] : []), "runtime_inspect", "skill_read"],
        mcpServers: [],
        credentialBindings: [],
        evidenceCapabilities: [],
        at: NOW,
      },
      signer,
    ),
    inventory: createSignedExecutorVersionInventory(
      {
        executorId,
        inventoryRevision,
        capabilityRevision: 1,
        configVersions: {
          runtimeConfigRev: 1,
          modelProfileRev: 1,
          policyRev: 1,
        },
        assetVersions: {
          skillsRev: 1,
          rubricsRev: 1,
          promptAssetsRev: 1,
        },
        permissionSnapshotHighWater: permissionSnapshotVersion,
        credentialBindingRevisions: [],
        at: NOW,
      },
      signer,
    ),
  };
}

function createExecutorLedger(input: {
  readonly controlClock?: () => string;
  readonly authority: AuthorityRuntimeStack;
  readonly executorId: string;
  readonly engineAuthority?: RuntimeFactory["engineAuthority"];
  readonly log: FileAuthorityCommitLog;
  readonly artifacts: FileArtifactStore;
  readonly snapshotFor: (executorId: string) => ExecutorCapabilitySnapshot | undefined;
  readonly permissionSnapshotFor: ConstructorParameters<typeof ConversationAssignmentLedger>[0]["permissionSnapshotFor"];
  readonly usageFinal: NonNullable<ConstructorParameters<typeof ConversationAssignmentLedger>[0]["usageFinal"]>;
  readonly createStream: OpenAssignmentStream;
  readonly tickets: Pick<DataPlaneTicketRegistry, "authorize">;
}): ConversationAssignmentLedger {
  const ledger: ConversationAssignmentLedger = new ConversationAssignmentLedger({
    closeCancelledOutput: (id, ref) => finishCancelledOutput(ledger, input.createStream, id, ref),
    engineAuthority:input.engineAuthority,
    usageFinal: input.usageFinal,
    log: input.log,
    artifacts: input.artifacts,
    executorId: input.executorId,
    signer: input.authority.signer,
    verifier: input.authority.verifier,
    ownerControl: createOwnerControlAuthorizer(
      input.authority.verifier,
      input.controlClock ?? (() => new Date().toISOString()),
      // 与宿主装配相同：执行前按当前会话权威核对 owner 代次。
      input.authority.conversationAuthority,
    ),
    snapshotFor: input.snapshotFor,
    permissionSnapshotFor: input.permissionSnapshotFor,
    runtimeBindingGuard: () => undefined,
    dataPlaneTickets: input.tickets,
    resources: input.authority.executorResourceGovernor,
    assignmentRecordV2Writes: ASSIGNMENT_RECORD_V2_WRITES_ENABLED,
    clock: () => new Date().toISOString(),
  });
  return ledger;
}

interface RemoteExecutorHarness {
  readonly authorityView: AuthorityRuntimeStack;
  readonly dataPlane: ExecutorDataPlaneRuntime;
  readonly ledger: ConversationAssignmentLedger;
  readonly directory: ConversationExecutorTopologyDirectory;
  readonly mesh: AssignmentDataPlaneRemoteDirectory;
  /** 远端 executor worker 的失败出口:静默会让 owner 侧只表现为挂起。 */
  readonly workerErrors: readonly Error[];
  /** 执行端经 mesh 提交口送出的镜像批次（原参数）。 */
  readonly mirrorCalls: readonly Parameters<MeshRunSubmissionPort["mirrorInteractions"]>[];
  /** 经同一 mesh 提交口原样重发一次镜像批次。 */
  replayMirror(call: Parameters<MeshRunSubmissionPort["mirrorInteractions"]>): ReturnType<MeshRunSubmissionPort["mirrorInteractions"]>;
  /** 执行端已同步的冻结权限快照。 */
  restart(): Promise<void>;
  waitForUsageReceipt(): Promise<void>;
  permissionSnapshot(digest: string): TrustRuleSnapshot | undefined;
  close(): Promise<void>;
}

async function createRemoteConversationExecutor(input: {
  readonly holdUsageReceipt?: boolean;
  readonly home: string;
  readonly authority: AuthorityRuntimeStack;
  readonly protocol: ConversationProtocolRuntime;
  readonly runtimeFactory: RuntimeFactory;
  readonly interactions: DurableConversationInteractionObserver;
  readonly executorKey: Awaited<ReturnType<typeof loadOrCreateDeviceKey>>;
}): Promise<RemoteExecutorHarness> {
  const executorId = "executor:s6-remote";
  // 远端 executor 持自己的设备钥匙:artifact 传输授权等协议物要求
  // 签名者即来源设备,借 owner 钥匙署远端设备名无法通过校验。
  const executorKey = input.executorKey;
  const executorDeviceId = executorKey.deviceId;
  const executorRoot = path.join(input.home, "remote-executor");
  const artifacts = new FileArtifactStore(path.join(executorRoot, "artifacts"));
  const log = new FileAuthorityCommitLog(
    path.join(executorRoot, "authority"),
    artifacts,
    { clock: () => new Date().toISOString() },
  );
  // 与宿主写者相同：执行器日志在首次写入前登记固定投影（见 home-authority-sources 的写者定义）。
  registerDeviceLifecycleProjection(log, input.authority.verifier);
  registerControlAdmissionProjection(log, artifacts);
  registerConversationIdentityProjection(log, artifacts);
  registerDeferredIntentProjection(log);
  registerConversationTransferProjection(log, input.authority.verifier);
  registerConversationRecoveryProjection(log, artifacts);
  const permissions = new Map<string, TrustRuleSnapshot>();
  const port = input.runtimeFactory.engineAuthority ? noteTool : undefined;
  let snapshot = executorSnapshot(executorId, executorKey, 1, 1, port);
  // 远端 executor 的资源治理必须以自己的身份与账本运行——资源根的
  // audience 绑定 executorId,复用 owner 实例会被 audience 校验拒绝。
  const remoteResourceGovernor = new ExecutorResourceGovernor({
    log,
    signer: executorKey,
    verifier: input.authority.verifier,
    guard: createAuthorityPrincipalMethodGuard({
      "resource-governor": [
        "reservation.enqueueRoot",
        "reservation.prepareAssignmentRoot",
        "reservation.prepareSystemJobRoot",
        "reservation.acquireRoot",
        "reservation.acquireChild",
        "reservation.reserveUsage",
        "reservation.consume",
        "reservation.settle",
        "reservation.release",
      ],
    }),
    executorId,
    localDomainId: `local:${executorDeviceId}`,
    localGovernorEpoch: 1,
    clock: () => new Date().toISOString(),
  });
  // 惰性覆盖:owner stack 上被禁用的 getter(如本地 executorLog)不得
  // 被浅展开立即求值,远端替换面按属性名代理。
  const executorOverrides: Record<string, unknown> = {
    executorId,
    signer: executorKey,
    executorLog: log,
    artifacts,
    executorResourceGovernor: remoteResourceGovernor,
    executorCapabilities: {
      snapshotFor: (candidate: string) =>
        candidate === executorId ? snapshot : undefined,
    },
    permissionSnapshotFor: (digest: string) => permissions.get(digest),
  };
  const executorAuthority = new Proxy(input.authority, {
    get(target, property, receiver) {
      if (typeof property === "string" && property in executorOverrides) {
        return executorOverrides[property];
      }
      return Reflect.get(target, property, receiver);
    },
  }) as AuthorityRuntimeStack;
  const pair = createExecutorDataPlaneAssignmentPair(
    {
      zhixingHome: executorRoot,
      authority: executorAuthority,
      module: {
        AssignmentStreamSpool,
        AssignmentStreamWriter,
        DataPlaneTicketRegistry,
      },
      clock: () => new Date().toISOString(),
    },
    (dataPlane) => {
      const ledger = createExecutorLedger({
        authority: executorAuthority,
        engineAuthority:input.runtimeFactory.engineAuthority,
        usageFinal: id => flushUsage(id),
        executorId,
        log,
        artifacts,
        snapshotFor: (candidate) => candidate === executorId ? snapshot : undefined,
        permissionSnapshotFor: (digest) => permissions.get(digest),
        createStream: dataPlane.createStream,
        tickets: dataPlane.assignmentTickets,
      });
      return Object.freeze({ assignment: ledger, authority: ledger });
    },
  );
  const dataPlane = pair.dataPlane;
  const ledger = pair.assignment;

  const ownerReceiver = new FileResumableArtifactReceiver(
    input.authority.artifacts,
    path.join(input.home, "owner-transfer-partials"),
    { maxArtifactBytes: 512 * 1024 * 1024 },
  );
  const executorReceiver = new FileResumableArtifactReceiver(
    artifacts,
    path.join(executorRoot, "transfer-partials"),
    { maxArtifactBytes: 512 * 1024 * 1024 },
  );
  const ownerHandlers = new Map<string, ServiceHandler>();
  const executorHandlers = new Map<string, ServiceHandler>();
  const ownerToExecutor = serviceClient(
    executorHandlers,
    input.authority.deviceId,
  );
  const executorToOwner = serviceClient(ownerHandlers, executorDeviceId);
  registerConversationCommunicationMesh({
    registry: captureMeshServices(ownerHandlers),
    authorizePeer: deviceId => deviceId === executorDeviceId,
    communication: { invoke: async () => { throw new Error("not used in assignment input test"); } },
    inputFor: (address) => input.protocol.remoteRunInput(address, executorId),
  });
  const authorizationForOwner = (assignmentId: string) =>
    input.protocol.assignmentArtifactAuthority(assignmentId);
  const authorizationForExecutor = (assignmentId: string) =>
    ledger.assignmentArtifactAuthority(assignmentId);

  ownerHandlers.set(
    ASSIGNMENT_ARTIFACT_SERVICE,
    createAssignmentArtifactServiceHandler({
      artifacts: input.authority.artifacts,
      receiver: ownerReceiver,
      verifier: input.authority.verifier,
      authorize: () => undefined,
      clock: () => Date.now(),
    }),
  );
  executorHandlers.set(
    ASSIGNMENT_ARTIFACT_SERVICE,
    createAssignmentArtifactServiceHandler({
      artifacts,
      receiver: executorReceiver,
      verifier: input.authority.verifier,
      authorize: () => undefined,
      clock: () => Date.now(),
    }),
  );

  const submission = new MeshRunSubmissionPort({
    client: executorToOwner,
    artifacts,
    receiver: executorReceiver,
    signer: executorKey,
    localDeviceId: executorDeviceId,
    peerDeviceId: input.authority.deviceId,
    authorizationFor: authorizationForExecutor,
    clock: () => Date.now(),
  });
  // 观察口：记下执行端经 mesh 提交口送出的镜像批次，供重放场景原样重发（仍走同一提交口）
  const mirrorCalls: Parameters<MeshRunSubmissionPort["mirrorInteractions"]>[] = [];
  const mirrorInteractions = submission.mirrorInteractions.bind(submission);
  submission.mirrorInteractions = async (...call) => {
    mirrorCalls.push(call);
    return mirrorInteractions(...call);
  };
  ownerHandlers.set(
    RESOURCE_USAGE_SERVICE,
    createResourceUsageMeshServiceHandler({
      intake: input.authority.resourceGovernor,
      reporterIdForPeer: (deviceId) =>
        deviceId === executorDeviceId ? executorId : undefined,
    }),
  );
  const usageIntake = new MeshResourceUsageIntake({ client: executorToOwner });
  const workerErrors: Error[] = [];
  const releaseReceipt = deferredSignal();
  let heldReceipt = false;
  const waitForUsageReceipt = async () => {
    await vi.waitFor(() => expect(heldReceipt).toBe(true), { timeout: 16000 });
  };
  const flushUsage = (assignmentId: string) => remoteResourceGovernor.flushAssignment(
    assignmentId, usageIntake, report => ({
      principal: { kind: "usage-reporter", executorId: report.reporterId },
      requestId: "usage-report:" + report.digest,
      deadlineAt: new Date(Date.now() + 60_000).toISOString(),
    }),
  );
  const worker = new ConversationAssignmentWorker({
    ...(port && { currentExecutionDigest: () => protocolDigest("ExecutorRuntimeBinding", 1, snapshot) }),
    inputFor: (envelope, sealed) => createMeshRunInput(() => executorToOwner, { conversationId: envelope.work.conversationId, runId: envelope.work.runId, assignmentId: envelope.assignmentId }, sealed),
    ledger,
    runtimeFactory: input.runtimeFactory,
    artifacts,
    submissionFor: () => submission,
    finalizeUsage: async ({ assignmentId }) => {
      const receipt = await flushUsage(assignmentId);
      if (input.holdUsageReceipt) {
        heldReceipt = true;
        await releaseReceipt.promise;
      }
      return receipt;
    },
    resources: remoteResourceGovernor,
    InProcessAssignmentSubmission,
    interactions: input.interactions,
    createStream: (stream) => dataPlane.createStream(stream),
    onError: (_assignmentId, error) => workerErrors.push(error),
  });
  executorHandlers.set(
    RUN_EXECUTOR_SERVICE,
    createRunExecutorMeshServiceHandler({
      port: ledger,
      guard: ledger,
      artifacts,
      verifier: input.authority.verifier,
      signer: executorKey,
      localDeviceId: executorDeviceId,
      artifactAuthorizationFor: authorizationForExecutor,
      authorizePeer: (deviceId) => deviceId === input.authority.deviceId,
      onDispatchAccepted: (envelope) => worker.accept(envelope),
      onCancelAccepted: async id=>{await worker.requestOwnerCancellation(id);},
      clock: () => Date.now(),
    }),
  );
  ownerHandlers.set(
    RUN_SUBMISSION_SERVICE,
    createRunSubmissionMeshServiceHandler({
      port: input.protocol.submissionMeshRole().submission,
      guard: input.protocol.submissionMeshRole().submissionGuard,
      artifacts: input.authority.artifacts,
      executorIdForPeer: (deviceId) =>
        deviceId === executorDeviceId ? executorId : undefined,
    }),
  );
  const dataPlaneServices = captureMeshServices(executorHandlers);
  dataPlane.registerMeshServices({
    services: dataPlaneServices,
    operations: worker,
    authorizeOwner: (connection) =>
      connection.peer.deviceId === input.authority.deviceId,
    surfacePrincipalFor: (connection) =>
      `surface:device:${connection.peer.deviceId}`,
    ownerMayPresentSurfaceTicket: (connection) =>
      connection.peer.deviceId === input.authority.deviceId,
    authorizePeer: () => true,
  });

  const executor = new MeshRunExecutorPort({
    client: ownerToExecutor,
    artifacts: input.authority.artifacts,
    receiver: ownerReceiver,
    verifier: input.authority.verifier,
    signer: input.authority.signer,
    localDeviceId: input.authority.deviceId,
    peerDeviceId: executorDeviceId,
    authorizationFor: authorizationForOwner,
    clock: () => Date.now(),
  });
  const remoteDataPlane = remoteDataPlaneDirectory(executorId, ownerToExecutor);
  // 与真实执行端一致：权限高水位只增不减，高水位前进才发新的清单修订（内容去重可能复用旧版本号）
  let permissionHighWater = 1;
  let inventoryRevision = 1;
  const synchronizePermission = async (permission: TrustRuleSnapshot) => {
    permissions.set(permission.digest, permission);
    if (permission.snapshotVersion > permissionHighWater) {
      permissionHighWater = permission.snapshotVersion;
      inventoryRevision += 1;
    }
    snapshot = executorSnapshot(executorId, executorKey, permissionHighWater, inventoryRevision, port);
    return snapshot;
  };
  const directory: ConversationExecutorTopologyDirectory = {
    async candidates() {
      return [{
        executorId,
        deviceId: executorDeviceId,
        executor,
        synchronizePermission,
      }];
    },
    forExecutor(candidate) {
      return candidate === executorId
        ? {
            executorId,
            deviceId: executorDeviceId,
            executor,
            synchronizePermission,
          }
        : undefined;
    },
  };
  await dataPlane.start();
  return {
    authorityView: input.authority,
    dataPlane,
    ledger,
    directory,
    mesh: remoteDataPlane,
    workerErrors,
    waitForUsageReceipt,
    async restart() {
      await worker.drain();
      await worker.recoverAcceptedWorkForLifecycle();
      await worker.drain();
    },
    mirrorCalls,
    replayMirror: (call) => mirrorInteractions(...call),
    permissionSnapshot: (digest) => permissions.get(digest),
    async close() {
      try {
        if (input.holdUsageReceipt) await waitForUsageReceipt();
      } finally {
        await worker.close();
        releaseReceipt.resolve();
        await dataPlane.close();
      }
    },
  };
}

type DeliveryCut = "prepare" | "final" | "seal" | "seal-ack";
type ScenarioCut = Cut | DeliveryCut | "uninterrupted";

function deliveryCut(cut?: ScenarioCut): cut is DeliveryCut {
  return cut === "prepare" || cut === "final" || cut === "seal" || cut === "seal-ack";
}

function interruptDelivery(
  cut: DeliveryCut, ledger: ConversationAssignmentLedger, dataPlane: ExecutorDataPlaneRuntime,
) {
  const busy = Object.assign(Error("injected owner handoff"), { code: "EBUSY" });
  if (cut === "prepare") {
    // A non-retryable preparation error exits the worker, leaving its durable binding intact.
    vi.spyOn(ledger, "closePendingInteractionsForRunEnd").mockRejectedValueOnce(new TypeError(busy.message));
  } else if (cut === "final") {
    const open = dataPlane.createStream.bind(dataPlane);
    vi.spyOn(dataPlane, "createStream").mockImplementationOnce(async input => {
      const stream = await open(input);
      vi.spyOn(stream, "final").mockRejectedValueOnce(busy);
      return stream;
    });
  } else {
    const sealConversation = ledger.sealConversationBundle.bind(ledger);
    const sealJob = ledger.sealJobBundle.bind(ledger);
    vi.spyOn(ledger, "sealConversationBundle").mockImplementationOnce(async (...args) => {
      if (cut === "seal-ack") await sealConversation(...args);
      throw busy;
    });
    vi.spyOn(ledger, "sealJobBundle").mockImplementationOnce(async (...args) => {
      if (cut === "seal-ack") await sealJob(...args);
      throw busy;
    });
  }
}

async function runConversationScenario(
  surface: ConversationSurface,
  topology: ExecutionTopology,
  cut?: ScenarioCut,
  cancelAtHandoff = false,
) {
  refreshScenarioClock();
  const home = await createTempDir(`s6-${surface}-${topology}`);
  // 远端 executor 的设备钥匙先于 owner stack 生成:协议物要求签名者即
  // 来源设备,owner 侧的设备授权面也要认这把钥匙。
  const remoteExecutorKey =
    topology === "remote"
      ? await loadOrCreateDeviceKey(new MemorySecretStore())
      : undefined;
  const authority = await setupAuthorityRuntime({
    zhixingHome: home,
    secretStore: new MemorySecretStore(),
    executorReadiness: cut ? {...executorReadiness,tools:[noteTool],
      modelConnections:[{connectionId:"mock",adapter:"openai-compatible",authMode:"none",ready:true,revision:"local-test",boundRoles:["main"]}],
      readyRoles:["main"]} : executorReadiness,
    enableLocalExecutor: topology === "local",
    ...(remoteExecutorKey
      ? {
          authorizedDeviceIds: [remoteExecutorKey.deviceId],
          trustedIdentities: [
            enrollDeviceIdentity(remoteExecutorKey, {
              displayName: "s6-remote-executor",
              platform: "linux",
              enrolledAt: NOW,
            }),
          ],
        }
      : {}),
    clock: () => new Date().toISOString(),
  });
  const interactions = new DurableConversationInteractionObserver();
  const appendedIdentity = { id: "remote-busy-input", source: { kind: "conversation" as const, conversationId: "other-dialog" } };
  const runtime = createRuntime(home, interactions, surface, topology === "remote" && surface === "first-party" ? async port => {
    const admission = await protocol.admit({
      conversationId, input: "运行中来自另一个对话", invocation: { kind: "agent", source: "interactive" },
      surfacePrincipal: "conversation:other-dialog",
      options: { source: "interactive", turnContext: { turnId: appendedIdentity.id, turnOrigin: { channel: "rpc", messageIdentity: appendedIdentity } } },
    });
    expect(admission.shouldSchedule).toBe(false);
    const received = await port.receive({ boundary: 1, closing: true });
    expect(received).toEqual([{ role: "user", content: [{ type: "text", text: "运行中来自另一个对话" }], inputIdentity: appendedIdentity }]);
    expect(await port.receive({ boundary: 1, closing: true })).toEqual(received);
    expect(await port.receive({ boundary: 2, closing: true })).toEqual([]);
    return received;
  } : undefined);
  const note = cut && assignedNote(home, deliveryCut(cut) ? "uninterrupted" : cut, interactions);
  const duringUsage = cancelAtHandoff && cut === "uninterrupted";
  const runtimeFactory: RuntimeFactory = note?.conversation ?? { create: async () => runtime };
  const statuses: ExecutionStatusNotice[] = [];
  const finals: Array<{
    readonly conversationId: string;
    readonly runId: string;
    readonly commitRevision: number;
    readonly digest: string;
  }> = [];
  const firstPartyFrames: StreamFrame[] = [];
  // Hold the first frame until commit returns. The consumer must not block
  // commit or get disconnected when the foreground claim is released.
  const delayed = topology === "remote" && surface === "first-party" && (!cut || cut === "approval")
    ? deferredSignal() : undefined;
  let manager!: ConversationManager;
  let localDataPlane: ExecutorDataPlaneRuntime | undefined;
  const jobStatus = new JobStatusDirectory();
  let protocol!: ConversationProtocolRuntime;
  const statusHub = new ExecutionStatusHub({
    conversationHistory: (requests) => protocol.statusHistory(requests),
    jobHistory: (requests) => jobStatus.statusHistory(requests),
    deliveryHistory: async (cursors) => ({ notices: [], next: cursors }),
  });
  jobStatus.onStatus((notice) => statusHub.publish(notice));
  let remote: RemoteExecutorHarness | undefined;
  const assignmentArtifacts = createConversationAssignmentArtifactAuthorityIndex();
  const topologyDirectory: ConversationExecutorTopologyDirectory = topology === "remote"
    ? {
        candidates: async () => {
          if (!remote) throw new Error("Remote executor harness is not started");
          return remote.directory.candidates();
        },
        forExecutor: (executorId) => {
          if (!remote) throw new Error("Remote executor harness is not started");
          return remote.directory.forExecutor(executorId);
        },
      }
    : NO_REMOTE_CONVERSATION_EXECUTORS;
  const executorBoundary = topology === "local"
    ? (() => {
        const pair = createExecutorDataPlaneAssignmentPair(
          {
            zhixingHome: home,
            authority,
            module: {
              AssignmentStreamSpool,
              AssignmentStreamWriter,
              DataPlaneTicketRegistry,
            },
            clock: () => new Date().toISOString(),
          },
          (dataPlane) => {
            const boundary = createConversationExecutorHostBoundary({
              authority: anchorConversationOwnerRuntime(authority),
              directory: topologyDirectory,
              clock: () => new Date().toISOString(),
              local: {
                ConversationAssignmentLedger,
                InProcessAssignmentSubmission,
                dataPlaneTickets: dataPlane.assignmentTickets,
                createStream: dataPlane.createStream,
                runtimeFactory,
              },
            });
            if (!boundary.localLedger) throw new Error("Local ledger is unavailable");
            return Object.freeze({
              assignment: boundary,
              authority: boundary.localLedger,
            });
          },
        );
        localDataPlane = pair.dataPlane;
        return pair.assignment;
      })()
    : createConversationExecutorHostBoundary({
        authority: anchorConversationOwnerRuntime(authority),
        directory: topologyDirectory,
        clock: () => new Date().toISOString(),
      });
  const conversationLosslessDataPlane =
    createConversationLosslessDataPlaneAssemblyHandle();
  // 记录运行拥有者的前台登记序列（进入/让出），核对本地与远端拓扑的义务收束
  const foregroundLog: Array<"enter" | "release"> = [];
  const foreground = {
    enter() {
      foregroundLog.push("enter");
      let released = false;
      return () => { if (!released) { released = true; foregroundLog.push("release"); } };
    },
    pulse() {},
  };
  protocol = new ConversationProtocolRuntime({
    authority,
    foreground,
    losslessDataPlane: Object.freeze({
      kind: "available",
      port: conversationLosslessDataPlane.port,
    }),
    executorDispatch: executorBoundary.application,
    assignmentArtifactAuthority: assignmentArtifacts,
    ...(executorBoundary.staging
      ? { assignmentStaging: executorBoundary.staging }
      : {}),
    manager: () => manager,
    recoverAuxiliary: async () => {},
    interactions,
    clock: () => new Date().toISOString(),
    onStatus: (notice) => {
      statuses.push(notice);
      statusHub.publish(notice);
    },
    onFinal: (frame) => {
      finals.push(frame);
    },
    onFirstPartyFrame: async (frame) => {
      if (delayed) await delayed.promise;
      firstPartyFrames.push(frame);
    },
    createFirstPartyFinality: (input) =>
      new FirstPartyFinalitySession({ sources: statusHub, ...input }),
  });
  if (topology === "local") {
    await localDataPlane!.start();
  } else {
    remote = await createRemoteConversationExecutor({
      home,
      authority,
      protocol,
      runtimeFactory,
      interactions,
      holdUsageReceipt: cut === "writer" || duringUsage,
      executorKey: remoteExecutorKey!,
    });
  }

  let challenge: ChannelChallengeMessage | undefined;
  const sendChallenge = vi.fn(async (input) => {
    challenge = input;
    return { success: true as const, messageId: "message-s6" };
  });
  const channels = fakeChannels(sendChallenge);
  const conversationBackgroundErrors: Error[] = [];
  const composition = createLosslessDataPlaneComposition({
    verifier: authority.verifier,
    targets: new AssignmentDataPlaneTopologyAdapter({
      ...(localDataPlane
        ? {
            local: {
              executorId: authority.executorId,
              ownerDeviceId: authority.deviceId,
              transport: localDataPlane.localTransport,
              interactions,
            },
          }
        : {}),
      ...(remote ? { remote: remote.mesh } : {}),
    }),
    channelChallenges: Object.freeze({ kind: "available", delivery: channels }),
    isCurrentOwner: () => true,
    jobStatus,
    onDataPlaneError: (error) => conversationBackgroundErrors.push(error),
    onCoordinatorError: (error) => conversationBackgroundErrors.push(error),
  });
  conversationLosslessDataPlane.complete(composition.coordinator);

  const committed = new Map<string, { runIndex: number; shardId: string }>();
  manager = new ConversationManager(runtimeFactory, undefined, {
    loadHistory: async () => undefined,
    initTranscript: async () => {},
    appendRun: async () => ({ runIndex: 0, shardId: "legacy" }),
    appendCommittedRun: async (_conversationId, record) => {
      const existing = committed.get(record.runId);
      if (existing) return { ...existing, appended: false };
      const accepted = { runIndex: record.runIndex, shardId: "durable" };
      committed.set(record.runId, accepted);
      return { ...accepted, appended: true };
    },
    durableTurnExecutor: protocol,
    onTurnCommitted: () => {},
  });
  const conversationId = `conversation-${surface}-${topology}`;
  const source = {
    principal: {
      surfacePrincipal: "rpc:owner",
      deviceId: authority.deviceId,
      connectionId: `connection:${topology}`,
    },
  };
  await authority.controlAdmission.apply({
    envelope: createInitialControlEnvelope({
      requestId: `session-create:${surface}:${topology}`,
      source,
      at: NOW,
      body: { t: "session-create", requestedName: conversationId },
    }),
    source,
    prepare: () => ({
      result: {
        v: 1,
        status: "ok",
        body: { t: "session-create", conversationId },
      },
      authorityRevision: 1,
    }),
  });
  const managed = await manager.getOrCreate(conversationId);
  if (remote && deliveryCut(cut)) interruptDelivery(cut, remote.ledger, remote.dataPlane);
  const turn = projectSessionTurn({
    manager,
    managed,
    text: "run",
    turnId: `s6:${surface}:${topology}`,
    runOptions: {
      source: surface === "channel" ? "channel" : "interactive",
      surfacePrincipal: "surface:rpc:owner",
      turnContext: {
        turnId: `s6:${surface}:${topology}`,
        ...(surface === "channel"
          ? {
              emissionTarget: { channelId: "feishu", to: "user-fixed" },
              turnOrigin: {
                channel: "feishu",
                target: { channelId: "feishu", to: "user-fixed" },
                triggeredBy: responder.platformSubject,
              },
            }
          : {}),
      },
    },
    notify: () => {},
  });
  if (surface === "channel") {
    await vi.waitFor(
      () => {
        if (conversationBackgroundErrors.length > 0) {
          throw new AggregateError(
            conversationBackgroundErrors,
            `S6 conversation background failures: ${conversationBackgroundErrors
              .slice(0, 3)
              .map((error) => `${error.name}: ${error.message}`)
              .join("; ")}`,
          );
        }
        expect(sendChallenge).toHaveBeenCalledOnce();
      },
      { timeout: 30_000 },
    );
    const current = challenge;
    if (!current) throw new Error("S6 channel scenario did not emit a challenge");
    await composition.coordinator.handleChallengeAction({
      token: current.token,
      responder,
      decision: { allowed: true },
    });
  }
  if (note && (cut==="cancel-pending"||cut==="cancel-inflight")) {
    await Promise.race([note.interrupt,turn.then(outcome=>{throw outcome.kind==="error"?outcome.error:Error("completed before cancellation");}),
      new Promise<never>((_,reject)=>setTimeout(()=>reject(Error("no execution boundary")),18000).unref())]);
    const running=statuses.at(-1);
    if(!running || running.ref.execution!=="conversation")throw Error("No assignment status for cancellation");
    await protocol.cancel({
      conversationId,runId:running.ref.runId,requestId:"stop-original",
      principal:{surfacePrincipal:"surface:rpc:owner",deviceId:authority.deviceId,connectionId:"connection:stop"},
    });
    await protocol.recover();
  }
  if (note && remote && (duringUsage || cut === "approval" || cut === "terminal" || deliveryCut(cut))) {
    const worker = remote;
    await Promise.race([
      duringUsage ? worker.waitForUsageReceipt() : vi.waitFor(async () => {
        const error = worker.workerErrors[0];
        if (!error) throw Error("Expected handoff: "+JSON.stringify({status:statuses.at(-1),progress:await note.progress()}));
        if (error.message !== "injected owner handoff") throw error;
      },{timeout:16000,interval:350}),
      turn.then(result=>{throw result.kind==="error"?result.error:Error("Turn ended before handoff: "+result.kind)}),
    ]);
    if (deliveryCut(cut) || duringUsage) expect((await note.observation()).terminal?.status).toBe("completed");
    if (cancelAtHandoff) {
      const running = statuses.at(-1);
      if (!running || running.ref.execution !== "conversation") throw Error("Missing conversation assignment");
      await protocol.cancel({
        conversationId, runId: running.ref.runId, requestId: "stop-during-handoff",
        principal: { surfacePrincipal: "surface:rpc:owner", deviceId: authority.deviceId, connectionId: "connection:stop" },
      });
      await protocol.recover();
    }
    await worker.restart();
    if (worker.workerErrors[1]) throw worker.workerErrors[1];
    expect(worker.workerErrors).toHaveLength(duringUsage ? 0 : 1);
  }
  const settled = await Promise.race([
    turn.finally(() => delayed?.resolve()),
    new Promise<never>((_, reject) =>
      setTimeout(() => {
        reject(
          new Error(
            `Conversation turn did not settle; background=${JSON.stringify(
              conversationBackgroundErrors.slice(0, 2).map((error) =>
                error instanceof AggregateError
                  ? `${error.name}: [${error.errors
                      .map((entry) =>
                        entry instanceof Error
                          ? `${entry.name}: ${entry.message} <= ${
                              entry.cause instanceof Error
                                ? `${entry.cause.stack}`
                                : String(entry.cause)
                            }`
                          : String(entry),
                      )
                      .join(" | ")}]`
                  : `${error.name}: ${error.message}`,
              ),
            )}; remoteWorker=${JSON.stringify(
              (remote?.workerErrors ?? []).map(
                (error) => `${error.name}: ${error.message}`,
              ),
            )}; statuses=${JSON.stringify(statuses)}; finals=${JSON.stringify(
              finals,
            )}; frameKinds=${JSON.stringify(
              firstPartyFrames.map((frame) => frame.payload.kind),
            )}`,
          ),
        );
      }, 25_000).unref(),
    ),
  ]);
  const closeConversation = async () => {
    await composition.close();
    await remote?.close();
    await localDataPlane?.close();
    await authority.stopStorageMaintenance();
    const dir = remote ? path.join(home, "remote-executor") : home;
    const artifacts = remote ? new FileArtifactStore(path.join(dir, "artifacts")) : authority.artifacts;
    await expectClosedAssignmentStreams(dir, artifacts, 1);
  };
    if (note && (cancelAtHandoff || cut === "cancel-pending")) {
      try {
        await protocol.recover();
        const observed = await note.observation();
        const pending = cut === "approval" || cut === "cancel-pending";
        expect(observed.terminal?.status).toBe(pending ? "cancelled" : "completed");
        expect(observed.held).toHaveLength(0);
        expect(statuses.at(-1)?.state).toBe("cancelled");
        expect(statuses.map(n => n.state)).not.toContain("uncertain");
        expect(settled).toMatchObject({ kind: "settled", runResult: { agentResult: { reason: "aborted" } } });
        expect(committed.size).toBe(0);
        expect(finals).toEqual([]);
        expect(await note.progress()).toMatchObject(pending
          ? { calls: 1, writes: 0, ...(cut === "cancel-pending" && { confirmations: 1 }) }
          : { calls: 2, writes: 1, confirmations: 1 });
        return { assignmentId: observed.terminal!.runId, statuses, finals, frames: firstPartyFrames, foregroundLog };
      } finally { await closeConversation(); }
    }
    if (note && (cut==="writer"||cut==="cancel-inflight")) {
      try {
        if (settled.kind === "error" && topology === "remote" &&
            (!(settled.error instanceof Error) || !settled.error.message.includes("uncertain"))) throw settled.error;
        const before=await note.observation();
        expect(before.terminal?.status).toBe("uncertain");
        if (cut === "cancel-inflight") {
          expect(before.terminal?.cancelAccepted).toBe(true);
          if (settled.kind === "settled") expect(settled.runResult).toMatchObject({
            agentResult: { reason: "error" }, engineTerminal: { uncertain: true },
          });
          else expect(settled).toMatchObject({ kind: "error", error: { message: expect.stringMatching(/uncertain|未确认/) } });
        }
        expect(before.held).toHaveLength(1);
        expect(before.proofs).toHaveLength(0);
        await protocol.recover();
        const pending=statuses.find(n=>n.state==="uncertain");
        if(pending?.state!=="uncertain" || pending.ref.execution!=="conversation")
          throw Error("Owner did not publish the unresolved effect: "+JSON.stringify(statuses.map(s=>s.state)));
        const input={
          conversationId,runId:pending.ref.runId,ownerEpoch:pending.ref.ownerEpoch,
          openFactDigest:pending.openFactDigest,requestId:"verify-stop:one",
          decision:"user-verified-writer-stopped" as const,
          principal:{surfacePrincipal:"surface:rpc:owner",deviceId:authority.deviceId,connectionId:"connection:stop"},
        };
        await expect(protocol.resolveUncertain({...input,requestId:"verify-stop:wrong-fact",openFactDigest:DIGEST})).rejects.toThrow();
        await expect(protocol.resolveUncertain({...input,requestId:"verify-stop:wrong-epoch",ownerEpoch:input.ownerEpoch+1})).rejects.toThrow();
        expect((await note.observation()).held).toEqual(before.held);
        const confirmation=await protocol.resolveUncertain(input);
        expect(confirmation).toMatchObject({state:"uncertain",factDigest:pending.openFactDigest});
        expect(await protocol.resolveUncertain(input)).toEqual(confirmation);
        const after=await note.observation();
        expect(after.terminal).toEqual(before.terminal);
        expect(after.held).toHaveLength(0);
        expect(after.proofs).toHaveLength(1);
        const callKey=before.held[0]!.callKey;
        const dispatchPermit=before.intents?.[callKey]?.dispatchPermit;
        expect(dispatchPermit).toBeTruthy();
        expect(after.proofs[0]).toMatchObject({callKey,dispatchPermit});
        expect(finals).toEqual([]);
        expect(await note.inspect()).toMatchObject({writes:1,confirmations:1,note:"checked"});
        const closed=await protocol.resolveUncertain({...input,requestId:"verify-stop:close",decision:"user-abandoned"});
        expect(closed.state).toBe("cancelled");
        await expect(protocol.resolveUncertain({...input,requestId:"verify-stop:replay"})).rejects.toThrow();
        return {assignmentId:before.held[0]!.runId,statuses,finals,frames:firstPartyFrames,foregroundLog};
      } finally {
        await closeConversation();
      }
    }
  if (settled.kind === "error") {
    if (settled.error instanceof AggregateError) {
      throw new Error(
        `${settled.error.message}: [${settled.error.errors
          .map((entry) => (entry instanceof Error ? entry.message : String(entry)))
          .join(" | ")}]`,
        { cause: settled.error },
      );
    }
    throw settled.error;
  }
  expect(settled.kind).toBe("settled");
  await protocol.recover();

  const authorityEntries = (await authority.authorityLog.readAll())
    .flatMap((commit) => commit.entries);
  const assigned = authorityEntries
    .map((entry) => entry.body as { t?: string; assignmentId?: string; runId?: string })
    .find((entry) => entry.t === "assigned");
  expect(assigned?.assignmentId).toBeTruthy();
  expect(statuses.length).toBeGreaterThan(0);
  expect(finals).toHaveLength(1);
  const final = finals[0]!;
  if (!cut && topology === "remote" && surface === "first-party") {
    expect(await protocol.inspectMessage(conversationId, appendedIdentity.id)).toMatchObject({ runId: final.runId, state: "committed", consumed: true, disposition: "consumed", message: { inputIdentity: appendedIdentity } });
    if (settled.kind !== "settled") throw new Error("Expected committed remote run");
    expect(settled.runResult.runRecord.messages[1]?.inputIdentity).toEqual(appendedIdentity);
  }
  expect(statuses.every(
    (notice) =>
      notice.ref.execution === "conversation" &&
      notice.ref.conversationId === final.conversationId &&
      notice.ref.runId === final.runId,
  )).toBe(true);
  if (surface === "first-party") {
    await vi.waitFor(() => {
      expect(firstPartyFrames.at(-1)?.payload.kind).toBe("provisional-final");
    }, { timeout: 5_000 });
    expect(firstPartyFrames.filter(frame => frame.payload.kind === "provisional-final")).toHaveLength(1);
    expect(firstPartyFrames.map(frame => frame.seq)).toEqual(firstPartyFrames.map((_, i) => i + 1));
    if (cut === "approval") expect(firstPartyFrames.some(frame => frame.payload.kind === "interaction")).toBe(true);
    expect(committed.size).toBe(1);
  } else {
    expect(sendChallenge).toHaveBeenCalledOnce();
  }

  if (note && cut === "terminal") {
    const {ref} = statuses[0]!;
    if (ref.execution !== "conversation") throw Error("Missing committed conversation");
    await checkPublishedPages(ref, request => protocol.readToolOutput(request), note.expire);
  }
  if (note) expect(await note.inspect()).toEqual({writes:1,cutCount:deliveryCut(cut)?0:1,confirmations:1,models:2,note:"checked"});
  await closeConversation();
  return {
    assignmentId: assigned!.assignmentId!,
    statuses,
    finals,
    frames: firstPartyFrames,
    foregroundLog,
  };
}

interface TrustChainRun {
  confirmations: number;
  frozen: readonly PermissionRule[];
}

/**
 * 远端执行端的运行时：工具调用走生产安全执行器与安全管线，安全执行体来自执行端自己的
 * 权限存储；确认由第一方答复（仅本次允许）。模型层由固定命令序列代替，不连外部服务。
 */
/** 一步工具调用（命令），或在运行中途、指派仍活跃时执行的检查。 */
type TrustChainStep = string | (() => Promise<void>);

function createTrustChainRuntime(input: {
  readonly home: string;
  readonly interactions: DurableConversationInteractionObserver;
  readonly security: KernelSecurityExecution;
  readonly steps: () => readonly TrustChainStep[];
  readonly runs: TrustChainRun[];
}): SessionRuntime {
  const broker = new ConfirmationBroker({ lifecycleObserver: input.interactions });
  const record: TrustChainRun = { confirmations: 0, frozen: [] };
  broker.onRequest((request) => {
    record.confirmations += 1;
    queueMicrotask(() => broker.resolve(request.id, { kind: "allow-once" }));
  });
  const pipeline = new SecurityPipeline({
    trustContext: input.security.trustContext,
    sessionType: "interactive",
    permissionRuleSource: input.security.permissionRuleSource,
  });
  const bash: ToolDefinition = {
    name: "bash",
    description: "bash",
    inputSchema: { type: "object" },
    needsPermission: true,
    permissionArgumentKey: "command",
    call: async () => ({ content: "ok" }),
  };
  const assistant: Message = { role: "assistant", content: [{ type: "text", text: "done" }] };
  return {
    ...runtimeAuthorityFacts,
    sessionId: "s6-trust-executor",
    confirmationBroker: broker,
    async *run(messages, options): AsyncGenerator<AgentYield, RunResult> {
      input.runs.push(record);
      const authorize = options?.authorizeToolExecution;
      if (!authorize) throw new Error("Assigned run lacks its durable tool authorizer");
      const execute = invokeWithPolicy({
        pipeline,
        securityApproval: input.security,
        broker,
        sessionType: "interactive",
        originalExecute: async () => ({ content: "executed" }),
        authorizeToolExecution: async (call) => {
          record.frozen = await authorize(call);
          return record.frozen;
        },
      });
      for (const [index, step] of input.steps().entries()) {
        if (typeof step === "function") {
          await step();
          continue;
        }
        const result = await execute(bash, { command: step }, { workingDirectory: input.home, toolCallId: `tool-${index}` });
        expect(result.isError).not.toBe(true);
      }
      yield { type: "text_delta", text: "done" };
      return {
        agentResult: { reason: "completed", message: assistant, usage: { inputTokens: 1, outputTokens: 1 } },
        runRecord: {
          timestamp: NOW,
          messages: [messages.at(-1)!, assistant],
          usage: { inputTokens: 1, outputTokens: 1 },
          source: "interactive",
        },
        newMessages: [assistant],
        durationMs: 1,
      };
    },
    abort: () => false,
    async dispose() {},
  };
}

/**
 * 跨 home 信任沉淀全链：远端执行端运行时达阈值 → 执行端台账 → mesh 镜像 → 锚点 owner
 * 接纳 → 锚点规则所有者 → 下一次派发冻结快照 → 远端冻结匹配 → 撤销 → 原批次重放不复活。
 */
async function runTrustSedimentChain() {
  refreshScenarioClock();
  const home = await createTempDir("s6-trust-chain");
  const remoteExecutorKey = await loadOrCreateDeviceKey(new MemorySecretStore());
  const authority = await setupAuthorityRuntime({
    zhixingHome: home,
    secretStore: new MemorySecretStore(),
    executorReadiness,
    enableLocalExecutor: false,
    authorizedDeviceIds: [remoteExecutorKey.deviceId],
    trustedIdentities: [
      enrollDeviceIdentity(remoteExecutorKey, {
        displayName: "s6-trust-remote-executor",
        platform: "linux",
        enrolledAt: NOW,
      }),
    ],
    clock: () => new Date().toISOString(),
  });
  const interactions = new DurableConversationInteractionObserver();
  // 两台宿主各自的权限存储：锚点是规则权威，远端执行端不是（与 command.ts / executor-role-runtime 同一装配）
  const anchorPermissions = createPermissionStorageInfrastructure({ zhixingHome: home, persistentApprovals: true });
  const executorPermissions = createPermissionStorageInfrastructure({ zhixingHome: path.join(home, "remote-executor") });
  executorPermissions.addTrustSedimentRecorder((sediment) => interactions.recordTrustSediment(sediment));
  const securityRequest = Object.freeze({
    extractArgument: (request: { readonly arguments: Readonly<Record<string, unknown>> }) =>
      String(request.arguments.command ?? ""),
    builtinRuleSets: Object.freeze([]),
    workspacePath: null,
  });
  const anchorSecurity = anchorPermissions.runtime.bind(Object.freeze({})).create(securityRequest);
  const anchorRuntime: SessionRuntime = {
    ...runtimeAuthorityFacts,
    // 派发按运行范围从锚点规则所有者组合冻结规则（与运行时 executionPermissionRules 同一路径）
    executionPermissionRules: (scope) => anchorSecurity.executionPermissionRules(scope),
    sessionId: "s6-trust-anchor",
    confirmationBroker: new ConfirmationBroker(),
    async *run(): AsyncGenerator<AgentYield, RunResult> {
      throw new Error("Remote topology executes the run on the executor");
    },
    abort: () => false,
    async dispose() {},
  };
  const runs: TrustChainRun[] = [];
  let steps: readonly TrustChainStep[] = [];
  const remoteRuntimeFactory: RuntimeFactory = {
    create: async () => createTrustChainRuntime({
      home,
      interactions,
      security: executorPermissions.runtime.bind(Object.freeze({})).create(securityRequest),
      steps: () => steps,
      runs,
    }),
  };
  const statusHub = new ExecutionStatusHub({
    conversationHistory: (requests) => protocol.statusHistory(requests),
    jobHistory: async (requests) => ({ notices: [], next: requests }),
    deliveryHistory: async (cursors) => ({ notices: [], next: cursors }),
  });
  let remote: RemoteExecutorHarness | undefined;
  let manager!: ConversationManager;
  const conversationLosslessDataPlane = createConversationLosslessDataPlaneAssemblyHandle();
  const protocol: ConversationProtocolRuntime = new ConversationProtocolRuntime({
    authority,
    foreground: { enter: () => () => {}, pulse() {} },
    losslessDataPlane: Object.freeze({ kind: "available", port: conversationLosslessDataPlane.port }),
    executorDispatch: createConversationExecutorHostBoundary({
      authority: anchorConversationOwnerRuntime(authority),
      directory: {
        candidates: async () => remote!.directory.candidates(),
        forExecutor: (executorId) => remote!.directory.forExecutor(executorId),
      },
      clock: () => new Date().toISOString(),
    }).application,
    assignmentArtifactAuthority: createConversationAssignmentArtifactAuthorityIndex(),
    manager: () => manager,
    recoverAuxiliary: async () => {},
    interactions,
    // 规则权威宿主构造即交入接纳端口（与 command.ts → access-surfaces 同一装配）
    trustSediments: anchorPermissions.trustSediments!,
    clock: () => new Date().toISOString(),
    onStatus: (notice) => statusHub.publish(notice),
    createFirstPartyFinality: (input) => new FirstPartyFinalitySession({ sources: statusHub, ...input }),
  });
  remote = await createRemoteConversationExecutor({
    home,
    authority,
    protocol,
    runtimeFactory: remoteRuntimeFactory,
    interactions,
    executorKey: remoteExecutorKey,
  });
  const backgroundErrors: Error[] = [];
  const composition = createLosslessDataPlaneComposition({
    verifier: authority.verifier,
    targets: new AssignmentDataPlaneTopologyAdapter({ remote: remote.mesh }),
    channelChallenges: Object.freeze({ kind: "available", delivery: fakeChannels(vi.fn()) }),
    isCurrentOwner: () => true,
    jobStatus: new JobStatusDirectory(),
    onDataPlaneError: (error) => backgroundErrors.push(error),
    onCoordinatorError: (error) => backgroundErrors.push(error),
  });
  conversationLosslessDataPlane.complete(composition.coordinator);
  manager = new ConversationManager({ create: async () => anchorRuntime }, undefined, {
    loadHistory: async () => undefined,
    initTranscript: async () => {},
    appendRun: async () => ({ runIndex: 0, shardId: "legacy" }),
    appendCommittedRun: async (_conversationId, record) => ({ runIndex: record.runIndex, shardId: "durable", appended: true }),
    durableTurnExecutor: protocol,
    onTurnCommitted: () => {},
  });
  const conversationId = "conversation-trust-chain";
  const source = {
    principal: { surfacePrincipal: "rpc:owner", deviceId: authority.deviceId, connectionId: "connection:trust" },
  };
  await authority.controlAdmission.apply({
    envelope: createInitialControlEnvelope({
      requestId: "session-create:trust",
      source,
      at: NOW,
      body: { t: "session-create", requestedName: conversationId },
    }),
    source,
    prepare: () => ({
      result: { v: 1, status: "ok", body: { t: "session-create", conversationId } },
      authorityRevision: 1,
    }),
  });
  const managed = await manager.getOrCreate(conversationId);
  // 与生产启动顺序一致：启动历史预读经会话状态端口先创建并缓存该对话的日志；接纳端口在构造
  // 协议运行时就已交入，缓存的日志实例同样带着它
  await protocol.sessionState.readSessionMeta(conversationId, {
    principal: { kind: "host", component: "conversation-bootstrap" },
    requestId: "conversation-bootstrap-prefetch",
    deadlineAt: new Date(Date.now() + 60_000).toISOString(),
  });
  const driveTurn = async (turnId: string, next: readonly TrustChainStep[]) => {
    steps = next;
    const settled = await Promise.race([
      projectSessionTurn({
        manager,
        managed,
        text: "run",
        turnId,
        runOptions: { source: "interactive", surfacePrincipal: "surface:rpc:owner", turnContext: { turnId } },
        notify: () => {},
      }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error(
        `Trust chain turn ${turnId} did not settle; background=${backgroundErrors.map((error) => error.message).join("; ")}; ` +
        `remoteWorker=${(remote?.workerErrors ?? []).map((error) => error.message).join("; ")}`,
      )), 25_000).unref()),
    ]);
    if (settled.kind === "error") {
      const error = settled.error;
      throw error instanceof AggregateError
        ? new Error(`${error.message}: [${error.errors.map((entry) =>
            entry instanceof Error ? entry.message : String(entry)).join(" | ")}]`, { cause: error })
        : error;
    }
    expect(settled.kind).toBe("settled");
    return runs.at(-1)!;
  };
  const anchorRules = async () => anchorPermissions.management.list({ kind: "main" });
  const curl = "curl https://example.com/foo";
  const install = "npm install left-pad";
  const lastSedimentMirror = () => [...remote!.mirrorCalls].reverse().find(([, batch]) =>
    batch.entries.some((entry) => entry.kind === "trust-sediment"));

  try {
    // 第 1 轮：远端运行时连续 3 次仅本次允许达阈值 → 沉淀经执行端台账与 mesh 镜像到锚点接纳
    const first = await driveTurn("trust:1", [curl, curl, curl]);
    expect(first.confirmations).toBe(3);
    const accepted = await anchorRules();
    expect(accepted).toMatchObject([{ decision: "allow", scope: "context", pattern: { tool: "bash" } }]);
    const curlRule = accepted[0]!;
    expect(curlRule.id).toMatch(/^sediment-/u);
    // 远端不是规则权威：本机库不写
    await expect(executorPermissions.management.list({ kind: "main" })).resolves.toEqual([]);

    // 第 2 轮：下一次派发的冻结快照带上该规则，同命令不再确认；同一轮里另一类命令再次达阈值，
    // 在指派仍活跃时撤销它、经同一 mesh 提交口原样重发它的镜像批次：日志按重放回执，规则不复活
    let installRuleId: string | undefined;
    const second = await driveTurn("trust:2", [curl, install, install, install, async () => {
      const installRule = (await anchorRules()).find((rule) => rule.id !== curlRule.id);
      expect(installRule).toMatchObject({ decision: "allow", pattern: { tool: "bash" } });
      installRuleId = installRule!.id;
      const replayed = lastSedimentMirror();
      expect(replayed).toBeDefined();
      await expect(anchorPermissions.management.revoke({ kind: "main" }, installRuleId)).resolves.toBe(true);
      await remote!.replayMirror(replayed!);
      expect((await anchorRules()).map((rule) => rule.id)).toEqual([curlRule.id]);
    }]);
    expect(second.frozen.map((entry) => entry.id)).toContain(curlRule.id);
    expect(second.confirmations).toBe(3);
    expect(installRuleId).toBeDefined();

    // 第 3 轮：撤销另一条后，派发快照两条都不带，两类命令都重新确认
    await expect(anchorPermissions.management.revoke({ kind: "main" }, curlRule.id)).resolves.toBe(true);
    const third = await driveTurn("trust:3", [curl, install]);
    expect(third.frozen.map((entry) => entry.id)).not.toContain(curlRule.id);
    expect(third.frozen.map((entry) => entry.id)).not.toContain(installRuleId);
    expect(third.confirmations).toBe(2);
    await expect(anchorRules()).resolves.toEqual([]);
    expect(backgroundErrors).toEqual([]);
    expect(remote.workerErrors).toEqual([]);
  } finally {
    await composition.close();
    await remote.close();
    await authority.stopStorageMaintenance();
  }
}

function createJobUnsignedEnvelope(input: {
  readonly signer: ProtocolSigner;
  readonly executorId: string;
  readonly permissionSnapshot: TrustRuleSnapshot;
  readonly resourceLease?: UnsignedJobEnvelope["resourceLease"];
  readonly executorSnapshot: ExecutorCapabilitySnapshot;
}): UnsignedJobEnvelope {
  const assignmentId = "job-assignment-s6";
  const delivery = {
    kind: "channel" as const,
    channel: "feishu",
    to: "user-fixed",
  };
  const manifestBody = {
    v: 1 as const,
    baseRef: {
      execution: "job" as const,
      taskId: "task-s6",
      jobRunId: "job-run-s6",
      taskRevision: 1,
    },
    requires: {
      ...input.executorSnapshot.inventory.configVersions,
      ...input.executorSnapshot.inventory.assetVersions,
      permissionSnapshotVersion: input.permissionSnapshot.snapshotVersion,
    },
    protocolVersion: input.executorSnapshot.descriptor.protocolVersion,
    tools: [...input.executorSnapshot.descriptor.tools],
    mcpServers: [...input.executorSnapshot.descriptor.mcpServers],
    environment: {},
    credentialBindings: input.executorSnapshot.descriptor.credentialBindings.map(
      (binding) => ({ ...binding }),
    ),
  };
  const controlBody = {
    v: 1 as const,
    controlLeaseId: "job-control-s6",
    assignmentId,
    authority: {
      execution: "job" as const,
      taskId: "task-s6",
      anchorEpoch: 1,
    },
    renewalSeq: 1,
    issuedAt: NOW,
    expiry: CONTROL_LEASE_EXPIRY,
  };
  const permissionBody = {
    v: 1 as const,
    snapshotVersion: input.permissionSnapshot.snapshotVersion,
    snapshotDigest: input.permissionSnapshot.digest,
    binding: {
      execution: "job" as const,
      jobRunId: "job-run-s6",
      taskId: "task-s6",
      anchorEpoch: 1,
    },
    assignmentId,
    executorId: input.executorId,
    controlLeaseId: controlBody.controlLeaseId,
    issuedAt: NOW,
    expiry: EXPIRY,
  };
  const capabilityBody = {
    v: 1 as const,
    capId: "job-capability-s6",
    executorId: input.executorId,
    scope: { execution: "job" as const, taskId: "task-s6" },
    anchorEpoch: 1,
    methods: [
      "submission.mirrorInteractions",
      "submission.reportStarted",
      "submission.submitBundle",
      "submission.submitCancelProof",
      "global.read",
      "global.mutate",
      "reservation.reserveUsage", "reservation.consume",
    ] as AuthorityCapability<"job">["methods"],
    resources: ["task:task-s6"] as AuthorityCapability<"job">["resources"],
    assignmentId,
    issuedAt: NOW,
    expiry: EXPIRY,
  };
  const leaseBody = {
    v: 1 as const,
    reservationId: "job-reservation-s6",
    admissionClass: "scheduler" as const,
    workload: { kind: "job" as const, id: "job-run-s6", attempt: 1 },
    scopeBinding: {
      kind: "job" as const,
      taskId: "task-s6",
      anchorEpoch: 1,
    },
    audience: { executorId: input.executorId },
    budget: { maxCalls: 20, maxTokens: 10_000 },
    domain: { kind: "anchor" as const, anchorEpoch: 1 },
    activation: { kind: "assignment" as const, assignmentId },
    issuedAt: NOW,
    expiry: EXPIRY,
  };
  const lease = {
    ...leaseBody,
    digest: protocolDigest("ResourceLease", 1, leaseBody),
  };
  return {
    v: 1,
    execution: "job",
    assignmentId,
    executorId: input.executorId,
    manifest: {
      ...manifestBody,
      digest: protocolDigest("ExecutionManifest", 1, manifestBody),
    },
    controlLease: {
      ...controlBody,
      signature: input.signer.sign("ControlLease", 1, controlBody),
    },
    permissionLease: {
      ...permissionBody,
      signature: input.signer.sign(
        "PermissionSnapshotLease",
        1,
        permissionBody,
      ),
    },
    capabilities: [{
      ...capabilityBody,
      signature: input.signer.sign("AuthorityCapability", 1, capabilityBody),
    }],
    resourceLease: input.resourceLease ?? {
      ...lease,
      signature: input.signer.sign("ResourceLease", 1, lease),
    },
    dependencyArtifacts: [],
    issuedAt: NOW,
    work: {
      t: "job",
      jobRunId: "job-run-s6",
      taskId: "task-s6",
      fence: createJobCommitFence({
        taskId: "task-s6",
        jobRunId: "job-run-s6",
        scheduledFor: NOW,
        taskRevision: 1,
        deliveryPlanDigest: jobDeliveryPlanDigest(delivery),
        anchorEpoch: 1,
        assignmentId,
        executorId: input.executorId,
      }),
      instruction: { kind: "agent-turn", prompt: "perform scheduled work" },
    },
  };
}

function jobDispatchContexts(input: {
  readonly signer: ProtocolSigner;
  readonly ownerDeviceId: string;
  readonly envelope: UnsignedJobEnvelope;
}): InProcessDispatchContextFactory {
  return {
    create(assignmentId, method, request) {
      const scope = input.envelope.controlLease.authority;
      const requestDigest = ownerControlRequestDigest({
        method,
        assignmentId,
        authority: scope,
        requestId: request.requestId,
        body: request.body,
      });
      const payload = {
        v: 1 as const,
        assignmentId,
        scope,
        methods: [method],
        callerDeviceId: input.ownerDeviceId,
        requestId: request.requestId,
        requestDigest,
        controlLease: input.envelope.controlLease,
        issuedAt: NOW,
        // grant 的时效必须落在其控制租约窗口内。
        expiry: input.envelope.controlLease.expiry,
      };
      return {
        principal: {
          kind: "owner-control",
          grant: {
            ...payload,
            signature: input.signer.sign("OwnerControlGrant", 1, payload),
          },
        },
        requestId: request.requestId,
        deadlineAt: input.envelope.controlLease.expiry,
      };
    },
  };
}

async function runJobScenario(
  topology: ExecutionTopology,
  interactive: boolean,
  probeCrossDomain = false,
  cut?: ScenarioCut,
  loseAnswerReceipt = false,
  cancelAtHandoff = false,
) {
  refreshScenarioClock();
  const home = await createTempDir(`s6-job-${topology}-${interactive}`);
  const authority = await setupAuthorityRuntime({
    zhixingHome: home,
    secretStore: new MemorySecretStore(),
    executorReadiness: cut ? {...executorReadiness,tools:[noteTool]} : executorReadiness,
    clock: () => new Date().toISOString(),
  });
  const permissionSnapshot = createSignedTrustRuleSnapshot(
    { snapshotVersion: 1, rules: [], generatedAt: NOW },
    authority.signer,
  );
  await authority.installPermissionSnapshot(permissionSnapshot);
  const note = cut && assignedNote(home, deliveryCut(cut) ? "uninterrupted" : cut);
  const flushUsage = (assignmentId: string) => authority.executorResourceGovernor.flushAssignment(
    assignmentId, authority.resourceGovernor, report => ({
      principal: { kind: "usage-reporter", executorId: report.reporterId },
      requestId: "usage:" + report.digest, deadlineAt: EXPIRY,
    }),
  );
  let controlTime: string | undefined;
  const snapshot = await authority.currentExecutorSnapshot();
  const full = cancelAtHandoff && cut === "cancel-pending";
  const capacityBytes = 16 * 1024;
  let bounded!: AssignmentStreamSpool;
  class BoundedSpool extends AssignmentStreamSpool {
    constructor(...[root, artifacts, options]: ConstructorParameters<typeof AssignmentStreamSpool>) {
      super(root, artifacts, { ...options, capacityBytes });
      bounded = this;
    }
  }
  const pair = createExecutorDataPlaneAssignmentPair(
    {
      zhixingHome: home,
      authority,
      module: {
        AssignmentStreamSpool: full ? BoundedSpool : AssignmentStreamSpool,
        AssignmentStreamWriter,
        DataPlaneTicketRegistry,
      },
      clock: () => new Date().toISOString(),
    },
    (dataPlane) => {
      const ledger = createExecutorLedger({
        authority,
        engineAuthority:note?.job.engineAuthority,
        usageFinal: flushUsage,
        controlClock: () => controlTime ?? new Date().toISOString(),
        executorId: authority.executorId,
        log: authority.executorLog,
        artifacts: authority.artifacts,
        snapshotFor: (candidate) =>
          candidate === authority.executorId ? snapshot : undefined,
        permissionSnapshotFor: authority.permissionSnapshotFor,
        createStream: dataPlane.createStream,
        tickets: dataPlane.assignmentTickets,
      });
      return Object.freeze({ assignment: ledger, authority: ledger });
    },
  );
  const dataPlane = pair.dataPlane;
  const ledger = pair.assignment;
  await dataPlane.start();

  const submissionAuthorizer: AssignmentSubmissionAuthorizer = {
    authenticate(context, identity) {
      if (
        context.principal.kind !== "assignment" ||
        context.principal.capability.assignmentId !== identity.assignmentId ||
        !context.principal.capability.methods.includes(identity.method)
      ) {
        throw new Error("S6 job submission authentication failed");
      }
    },
    authorize(context, authorization) {
      this.authenticate(context, authorization);
    },
  };
  const journal = new JobJournal({
    taskId: "task-s6",
    anchorEpoch: 1,
    log: authority.authorityLog,
    artifacts: authority.artifacts,
    signer: authority.signer,
    verifier: authority.verifier,
    snapshotFor: (candidate) =>
      candidate === authority.executorId ? snapshot : undefined,
    submission: submissionAuthorizer,
    ...(cut && { resources: authority.resourceGovernor }),
    ingress: { authorize() {} },
    delivery: authority.participant,
    clock: () => new Date().toISOString(),
  });
  const definition: TaskDefinition = {
    taskId: "task-s6",
    taskRevision: 1,
    state: "enabled",
    definition: {
      kind: "user",
      ...(interactive
        ? {
            origin: { channelId: "feishu", to: "user-fixed" },
            interactionResponder: responder,
          }
        : {}),
      spec: {
        name: "scheduled work",
        enabled: true,
        priority: "normal",
        schedule: { kind: "interval", everyMs: 60_000 },
        action: { kind: "agent-turn", prompt: "perform scheduled work" },
        delivery: {
          kind: "channel",
          channel: "feishu",
          to: "user-fixed",
        },
      },
    },
  };
  const surfaceContext: AuthorityCallContext = {
    principal: {
      kind: "surface",
      surfacePrincipal: "surface:s6",
      connectionId: "connection:s6",
    },
    requestId: "define-job-s6",
    deadlineAt: EXPIRY,
  };
  await journal.define(definition, surfaceContext);
  await journal.trigger({
    jobRunId: "job-run-s6",
    scheduledFor: NOW,
    context: { ...surfaceContext, requestId: "trigger-job-s6" },
    source: "user",
  });
  // Use the scheduler's actual queue and assignment activation for model-bearing runs.
  const assignmentId = "job-assignment-s6";
  const origin = {admissionClass: "scheduler", entry: "schedule-trigger"} as const;
  const workload = {kind:"job",id:"job-run-s6",attempt:1} as const;
  const resourceContext = {
    principal:{kind:"host",component:"resource-governor"}, requestId:"resource:"+assignmentId, deadlineAt: EXPIRY,
  } as const;
  if (cut) await authority.resourceGovernor.enqueueRoot("reservation:"+assignmentId,workload,origin,resourceContext);
  const unsigned = createJobUnsignedEnvelope({
    ...(cut && {resourceLease:await authority.resourceGovernor.prepareAssignmentRoot<"job">({
      assignmentId,executorId:authority.executorId,workload,scopeBinding:{kind:"job",taskId:"task-s6",anchorEpoch:1},
      budget:{maxCalls:20,maxTokens:10000},
    },origin,resourceContext)}),
    signer: authority.signer,
    executorId: authority.executorId,
    permissionSnapshot,
    executorSnapshot: snapshot,
  });
  const plan: JobAssignmentPlan = {
    taskId: "task-s6",
    jobRunId: "job-run-s6",
    anchorEpoch: 1,
    assignmentId: unsigned.assignmentId,
    executorId: unsigned.executorId,
    manifest: unsigned.manifest,
    materialize: () => unsigned,
  };
  const dispatch = await journal.assign(plan);
  const authorization = () => ({
    capability: dispatch.envelope.capabilities[0]!,
    activation: dispatch.activation,
  });

  // executor-owned job 执行装配:worker 自持真实交互协调器;fake 只在
  // 外部 job runtime 边界(可控 agent 脚本),与 conversation 场景同构。
  const jobRuntime: JobRuntimePort = {
    create: async ({ confirmationBroker: broker }) => {
      // executor 侧交互面存在但只等待远端裁决:渠道 grant 或无应答
      // fail-closed 均须经耐久答复端口进入,不允许 broker 本地兜底。
      broker.onRequest(() => {});
      return {
        async *run(instruction) {
          const createdAt = Date.parse(NOW);
          await broker.requestConfirmation({
            id: "interaction-job-s6",
            tool: "bash",
            toolInput: { command: instruction.prompt },
            workingDirectory: home,
            display: {
              title: "Approve?",
              body: { kind: "generic", summary: "job work" },
              cwd: home,
            },
            options: [{ kind: "allow-once", label: "Allow" }],
            sessionType: "interactive",
            contextId: { kind: "main" },
            createdAt,
            expiresAt: createdAt + 60_000,
          });
          yield { type: "text_delta", text: "done" } as AgentYield;
          return {
            status: "completed" as const,
            summary: "scheduled work completed",
            contentAssets: [],
            usage: { inputTokens: 1, outputTokens: 1 },
          };
        },
        async dispose() {},
      };
    },
  };

  let ownerSubmission: JobJournal | MeshRunSubmissionPort = journal;
  let executorPort: ConversationAssignmentLedger | MeshRunExecutorPort = ledger;
  let mesh: AssignmentDataPlaneRemoteDirectory | undefined;
  let ackInterrupted = false;
  const workerErrors: Error[] = [];
  const usageReady = deferredSignal(), releaseUsage = deferredSignal();
  let delayedFinish = false;
  if (note && cut === "writer") {
    const open = dataPlane.createStream.bind(dataPlane);
    vi.spyOn(dataPlane, "createStream").mockImplementationOnce(async input => {
      const writer = await open(input);
      const append = writer.appendInteractionProjection.bind(writer);
      vi.spyOn(writer, "appendInteractionProjection").mockImplementation(async (...args) => {
        const [payload] = args;
        if (!delayedFinish && payload.kind === "interaction" && payload.event.t === "finished") {
          // The durable answer has already released the tool. Let the actual
          // write become uncertain while its result is still being projected.
          delayedFinish = true;
          await vi.waitFor(async () => expect((await note.observation()).terminal?.status).toBe("uncertain"),
            { timeout: 12000, interval: 100 });
        }
        return append(...args);
      });
      return writer;
    });
  }
  const jobOwnerAssembly = new ExecutorJobOwnerAssembly({
    ledger,
    ...(note && {currentExecutionDigest:authority.currentExecutionDigest}),
    runtime: note?.job ?? jobRuntime,
    submissionFor: () => ownerSubmission,
    finalizeUsage: note ? async ({ assignmentId }) => {
      const receipt = await flushUsage(assignmentId);
      if (cancelAtHandoff && cut === "uninterrupted") {
        usageReady.resolve();
        await releaseUsage.promise;
      }
      return receipt;
    } : async () => ({
      reportDigest: DIGEST,
      upToUsageSeq: 0,
    }),
    resources: authority.executorResourceGovernor,
    InProcessAssignmentSubmission,
    createStream: (stream) => dataPlane.createStream(stream),
    onError: (_assignmentId, error) => workerErrors.push(error),
  });
  await jobOwnerAssembly.start();
  const jobOwner = jobOwnerAssembly.owner;
  let answers: JobInteractionGrantPort = jobOwner;
  if (topology === "remote") {
    const ownerHandlers = new Map<string, ServiceHandler>();
    const executorHandlers = new Map<string, ServiceHandler>();
    const ownerReceiver = new FileResumableArtifactReceiver(
      authority.artifacts,
      path.join(home, "job-owner-partials"),
      { maxArtifactBytes: 512 * 1024 * 1024 },
    );
    const executorReceiver = new FileResumableArtifactReceiver(
      authority.artifacts,
      path.join(home, "job-executor-partials"),
      { maxArtifactBytes: 512 * 1024 * 1024 },
    );
    const streamRequests = new Map<string, number>();
    const ownerToExecutor = serviceClient(
      executorHandlers,
      authority.deviceId,
      streamRequests,
      (serviceId, payload) => {
        if (
          !interactive ||
          ackInterrupted ||
          serviceId !== ASSIGNMENT_STREAM_SERVICE
        ) {
          return false;
        }
        const request = JSON.parse(new TextDecoder().decode(payload)) as {
          readonly t?: unknown;
        };
        if (request.t !== "ack") return false;
        ackInterrupted = true;
        return true;
      },
    );
    const executorToOwner = serviceClient(
      ownerHandlers,
      authority.deviceId,
    );
    const artifactHandler = createAssignmentArtifactServiceHandler({
      artifacts: authority.artifacts,
      receiver: executorReceiver,
      verifier: authority.verifier,
      authorize: () => undefined,
      clock: () => Date.now(),
    });
    ownerHandlers.set(ASSIGNMENT_ARTIFACT_SERVICE, artifactHandler);
    executorHandlers.set(ASSIGNMENT_ARTIFACT_SERVICE, artifactHandler);
    executorHandlers.set(
      RUN_EXECUTOR_SERVICE,
      createRunExecutorMeshServiceHandler({
        port: ledger,
        guard: ledger,
        artifacts: authority.artifacts,
        verifier: authority.verifier,
        signer: authority.signer,
        localDeviceId: authority.deviceId,
        artifactAuthorizationFor: authorization,
        authorizePeer: (deviceId) => deviceId === authority.deviceId,
        onDispatchAccepted: (envelope) => {
          if (envelope.execution !== "job") throw new Error("Expected a job assignment");
          jobOwner.accept(envelope);
        },
        onCancelAccepted: (assignmentId) =>
          jobOwner.cancelAccepted(assignmentId),
        clock: () => Date.now(),
      }),
    );
    ownerHandlers.set(
      RUN_SUBMISSION_SERVICE,
      createRunSubmissionMeshServiceHandler({
        port: journal,
        guard: journal,
        artifacts: authority.artifacts,
        executorIdForPeer: () => authority.executorId,
      }),
    );
    const dataPlaneServices = captureMeshServices(executorHandlers);
    dataPlane.registerMeshServices({
      services: dataPlaneServices,
      operations: {
        answerInteractionWithTicket: (input) =>
          jobOwner.answerInteractionWithTicket(input),
        resolveNoInteractiveSurface: (input) =>
          jobOwner.resolveNoInteractiveSurface(input),
        abortWithTicket: (request) => jobOwner.abortWithTicket(request),
      },
      authorizeOwner: (connection) =>
        connection.peer.deviceId === authority.deviceId,
      surfacePrincipalFor: () => "surface:device:owner",
      ownerMayPresentSurfaceTicket: () => true,
      authorizePeer: () => true,
    });
    executorHandlers.set(
      JOB_INTERACTION_SERVICE,
      createJobInteractionServiceHandler({
        answers: jobOwner,
        verifier: authority.verifier,
        authorizeOwner: (connection) =>
          connection.peer.deviceId === authority.deviceId,
      }),
    );
    executorPort = new MeshRunExecutorPort({
      client: ownerToExecutor,
      artifacts: authority.artifacts,
      receiver: ownerReceiver,
      verifier: authority.verifier,
      signer: authority.signer,
      localDeviceId: authority.deviceId,
      peerDeviceId: authority.deviceId,
      authorizationFor: authorization,
      clock: () => Date.now(),
    });
    ownerSubmission = new MeshRunSubmissionPort({
      client: executorToOwner,
      artifacts: authority.artifacts,
      receiver: executorReceiver,
      signer: authority.signer,
      localDeviceId: authority.deviceId,
      peerDeviceId: authority.deviceId,
      authorizationFor: authorization,
      clock: () => Date.now(),
    });
    answers = new JobInteractionMeshClient(ownerToExecutor);
    mesh = remoteDataPlaneDirectory(authority.executorId, ownerToExecutor);
  }

  const contexts = jobDispatchContexts({ signer: authority.signer, ownerDeviceId: authority.deviceId, envelope: unsigned });
  const dispatcher = new InProcessJobDispatcher({
    enabled: true,
    journal,
    executor: executorPort,
    contexts,
    ...(topology === "local"
      ? {
          onDispatchAccepted: (envelope) => jobOwner.accept(envelope),
          onCancelAccepted: (assignmentId: string) =>
            jobOwner.cancelAccepted(assignmentId),
        }
      : {}),
    cancellationSubmission: {
      submitCancellation: async id => {
        const context = assignmentSubmissionContext(dispatch.envelope);
        if (topology === "local")
          return new InProcessAssignmentSubmission({ ledger, owner: journal }).submitCancellation(id, context);
        const state = await executorPort.queryLedger(id, contexts.create(id, "executor.queryLedger", {
          requestId: "ledger:" + id + ":cancel-proof", body: { range: null },
        }));
        if (!("phase" in state) || !state.cancelProof) return false;
        await journal.submitCancelProof(id, state.cancelProof, context);
        return true;
      },
    },
    bundleSubmission: {
      submitSealedBundle: async () => {
        throw new Error("S6 job scenario does not redrive sealed bundles");
      },
    },
  });

  const interactions = new DurableConversationInteractionObserver();
  let challenge: ChannelChallengeMessage | undefined;
  let sendAttempts = 0;
  const sendChallenge = vi.fn(async (input) => {
    sendAttempts += 1;
    if (topology === "remote" && interactive && sendAttempts === 1) {
      return {
        success: false as const,
        retryable: true,
        error: "injected channel send interruption",
      };
    }
    challenge = input;
    return { success: true as const, messageId: "job-message-s6" };
  });
  const channels = fakeChannels(sendChallenge);
  const jobStatus = new JobStatusDirectory();
  const backgroundErrors: Error[] = [];
  const describeError = (error: unknown, depth = 0): string =>
    error instanceof Error
      ? `${error.name}: ${error.message}${
          error.cause !== undefined && depth < 6
            ? ` <- ${describeError(error.cause, depth + 1)}`
            : ""
        }`
      : String(error);
  const composition = createLosslessDataPlaneComposition({
    verifier: authority.verifier,
    targets: new AssignmentDataPlaneTopologyAdapter({
      ...(topology === "local"
        ? {
            local: {
              executorId: authority.executorId,
              ownerDeviceId: authority.deviceId,
              transport: dataPlane.localTransport,
              interactions,
            },
          }
        : {}),
      ...(mesh ? { remote: mesh } : {}),
    }),
    channelChallenges: Object.freeze({ kind: "available", delivery: channels }),
    isCurrentOwner: () => true,
    jobStatus,
    onDataPlaneError: (error) => backgroundErrors.push(error),
    onCoordinatorError: (error) => backgroundErrors.push(error),
  });
  let preparedCursorInterrupted = false;
  if (topology === "remote" && interactive) {
    const adopt = journal.adoptChannelRelayFrame.bind(journal);
    vi.spyOn(journal, "adoptChannelRelayFrame")
      .mockImplementationOnce(async () => {
        preparedCursorInterrupted = true;
        throw new Error("injected prepared/cursor interruption");
      })
      .mockImplementation((input) => adopt(input));
  }
  // 唯一驱动面:dispatch 从生产入口进入 executor,worker 自然执行并产生
  // interaction、stream、result 与 delivery 终态。
  let droppedAnswer = false;
  let missedRead = false;
  if (!interactive && loseAnswerReceipt) {
    const finish = ledger.finishInteraction.bind(ledger);
    const lookup = ledger.jobInteractionOutcome.bind(ledger);
    vi.spyOn(ledger, "jobInteractionOutcome").mockImplementation(async (id, requestId) => {
      if (droppedAnswer && !missedRead) {
        missedRead = true;
        throw Error("injected read interruption");
      }
      return lookup(id, requestId);
    });
    vi.spyOn(ledger, "finishInteraction").mockImplementationOnce(async (...args) => {
      await finish(...args);
      droppedAnswer = true;
      throw Error("injected lost unattended receipt");
    });
  }
  if (deliveryCut(cut)) interruptDelivery(cut, ledger, dataPlane);
  await dispatcher.dispatchPending();

  // job owner 的生产登记接缝:义务跟随已被 executor 接收的 assignment
  // 登记;答复半边只能是生产答复端口(进程内协调器或 mesh 客户端),
  // 测试不再手写任何 grant/无应答处理。
  const relay = await composition.coordinator.registerJobRelay({
    assignmentId: unsigned.assignmentId,
    sourceRevision: dispatchEnvelopeDigest(dispatch.envelope),
    ref: dispatch.activation.ref as Extract<
      ExecutionRef,
      { readonly execution: "job" }
    >,
    executorId: authority.executorId,
    controlLeaseId: dispatch.envelope.controlLease.controlLeaseId,
    journal,
    answers,
  });

  const restart = async () => {
    await jobOwnerAssembly.drain();
    const error = workerErrors[0];
    if (error?.message !== "injected owner handoff") throw error ?? Error("Missing handoff: "+JSON.stringify(await note?.progress()));
    jobOwnerAssembly.pauseAccepting();
    await jobOwnerAssembly.recoverAcceptedWorkForLifecycle();
    jobOwnerAssembly.resumeAccepting();
  };
  if (cut === "approval") await restart();
  if (interactive) {
    await vi.waitFor(
      () => {
        // 故意注入的传输/prepared 中断是预期故障,由重驱吸收,不算失败。
        const unexpected = [...workerErrors, ...backgroundErrors].filter(
          (error) => !describeError(error).includes("injected"),
        );
        if (unexpected.length > 0) {
          throw new AggregateError(
            unexpected,
            `S6 job scenario background failures: ${unexpected
              .slice(0, 3)
              .map((error) => describeError(error))
              .join("; ")}`,
          );
        }
        expect(sendChallenge).toHaveBeenCalledTimes(
          topology === "remote" ? 2 : 1,
        );
      },
      { timeout: 30_000 },
    );
    const current = challenge;
    if (!current) throw new Error("S6 job scenario did not emit a challenge");
    if (probeCrossDomain) {
      if (current.token.ref.execution !== "job") {
        throw new Error("S6 job scenario emitted a conversation challenge");
      }
      const { signature: _signature, ...unsignedForeignToken } = current.token;
      await expect(
        composition.coordinator.handleChallengeAction({
          token: createSignedChannelChallengeToken(
            {
              ...unsignedForeignToken,
              assignmentId: `${unsigned.assignmentId}:foreign`,
            },
            authority.signer,
          ),
          responder,
          decision: { allowed: true },
        }),
      ).rejects.toThrow(/active job obligation/u);
    }
    if (!full) {
      const finish = ledger.finishInteraction.bind(ledger);
      let lost = false;
      if (loseAnswerReceipt) {
        vi.spyOn(ledger, "finishInteraction").mockImplementationOnce(async (...args) => {
          await finish(...args);
          lost = true;
          throw Error("injected lost job answer receipt");
        });
      }
      await composition.coordinator.handleChallengeAction({
        token: current.token,
        responder,
        decision: { allowed: true },
      });
      expect(lost).toBe(loseAnswerReceipt);
    }
  } else {
    expect(sendChallenge).not.toHaveBeenCalled();
  }

  if (note && cancelAtHandoff) {
    try {
      if (full) {
        // Interrupt the relay at the delivered approval. No ACK is possible
        // for the remaining output or its pending cancellation record.
        await relay.close();
        const ref = dispatch.activation.ref;
        const writer = await dataPlane.createStream({ assignmentId, ref });
        const state = await bounded.snapshot(assignmentId);
        const empty = { v: 1, assignmentId, ref, seq: state.lastSeq + 1, streamEpoch: 1, meta: {},
          payload: { kind: "agent-yield", yield: { type: "text_delta", text: "" } } };
        const size = capacityBytes - state.retainedBytes - Buffer.byteLength(canonicalize(empty)) - 1;
        await writer.appendYield({ type: "text_delta", text: "a".repeat(size) });
        const before = await bounded.snapshot(assignmentId);
        expect(before.retainedBytes).toBe(capacityBytes - 1);
        expect(before.consumers.find(c => c.kind === "owner-relay")?.ackSeq).toBeLessThan(before.lastSeq);
        expect(await ledger.pendingInteractionRequests(assignmentId)).toHaveLength(1);
        expect(await ledger.dataPlaneBinding(assignmentId)).toBeDefined();
      } else if (cut === "uninterrupted") {
        await Promise.race([usageReady.promise, new Promise<never>((_, reject) =>
          setTimeout(() => reject(Error("Missing usage receipt")), 15000).unref())]);
      } else {
        await jobOwnerAssembly.drain();
        expect(workerErrors.map(e => e.message)).toEqual(["injected owner handoff"]);
      }
      if (!full) expect((await note.observation()).terminal?.status).toBe("completed");
      expect(await ledger.jobAssignmentPhaseForRecovery(assignmentId)).toBe("started");
      await dispatcher.cancel({ jobRunId: "job-run-s6", requestId: "cancel-handoff",
        context: { ...surfaceContext, requestId: "cancel-handoff" } });
      releaseUsage.resolve();
      await jobOwnerAssembly.drain();
      if (full) {
        // Both initial proof requests may precede the active driver's exit.
        // Observe the normal owner recovery tick after its first 50ms backoff.
        await new Promise(resolve => setTimeout(resolve, 60));
      }
      await dispatcher.recoverAssignments();
      await dispatcher.recoverCancellations();
      jobOwnerAssembly.pauseAccepting();
      await jobOwnerAssembly.recoverAcceptedWorkForLifecycle();
      jobOwnerAssembly.resumeAccepting();
      await jobOwnerAssembly.drain();
      expect(await ledger.jobAssignmentPhaseForRecovery(assignmentId)).toBe("halted");
      expect(await journal.pendingCancellations()).toHaveLength(0);
      expect(workerErrors.map(e => e.message)).toEqual(full || cut === "uninterrupted" ? [] : ["injected owner handoff"]);
      if (full) {
        expect(await ledger.dataPlaneBinding(assignmentId)).toBeUndefined();
        const events = await ledger.interactionStreamEvents(assignmentId);
        expect(events.map(e => e.payload.event)).toMatchObject([{ t: "requested" }, { t: "finished", outcome: "cancelled" }]);
        expect(await ledger.interactionStreamProjectedUpTo(assignmentId)).toBe(events[1]!.recordSeq);
        expect(await bounded.snapshot(assignmentId)).toMatchObject({ terminal: true, retainedBytes: capacityBytes - 1 });
        expect((await note.observation()).terminal?.status).toBe("cancelled");
      }
      expect(await note.progress()).toMatchObject({ calls: full ? 1 : 2, confirmations: 1, writes: full ? 0 : 1 });
      const deliveries = await authority.authority.pendingItems();
      expect(deliveries.filter(d => d.keyBody.kind === "job-result-delivery")).toHaveLength(0);
      return { statuses: [], deliveries };
    } finally {
      releaseUsage.resolve();
      await relay.close();
      await composition.close();
      await jobOwnerAssembly.close();
      await dataPlane.close();
      await authority.stopStorageMaintenance();
      await expectClosedAssignmentStreams(home, authority.artifacts, 1);
    }
  }
  if (cut === "terminal" || deliveryCut(cut)) await restart();
  await jobOwnerAssembly.drain();
  if(note && cut==="writer"){
    try {
      expect(delayedFinish).toBe(true);
      const projected = await ledger.interactionStreamEvents(assignmentId);
      expect(projected.map(e => e.payload.event.t)).toEqual(["requested", "finished"]);
      expect(await ledger.interactionStreamProjectedUpTo(assignmentId)).toBe(projected[1]!.recordSeq);
      expect(workerErrors).toEqual([]);
      expect((await note.observation()).terminal?.status).toBe("uncertain");
      await dispatcher.recoverAssignments();
      const runId = "job-run-s6";
      const open = await journal.currentResolution(runId);
      expect(open).toMatchObject({cause:"ledger-unknown"});
      const prior = await note.observation();
      expect(prior.held).toHaveLength(1);
      expect(await journal.unresolvedWriter(runId, open!.openFactDigest))
        .toMatchObject({ assignmentId, executorId: authority.executorId });
      const contexts=jobDispatchContexts({signer:authority.signer,ownerDeviceId:authority.deviceId,envelope:unsigned});
      const proof={runId,openFactDigest:open!.openFactDigest};
      const ctx = contexts.create(assignmentId,"executor.verifyWriterStop",{requestId:"verify-job",body:proof});
      await expect(executorPort.verifyWriterStop(assignmentId,{...proof,runId:"unrelated"},ctx)).rejects.toThrow();
      expect((await note.observation()).held).toEqual(prior.held);
      await executorPort.verifyWriterStop(assignmentId,proof,ctx);
      await executorPort.verifyWriterStop(assignmentId,proof,ctx);
      const after = await note.observation();
      expect(after.terminal).toEqual(prior.terminal);
      expect(after.held).toHaveLength(0);
      expect(after.proofs).toHaveLength(1);
      expect(await journal.currentResolution(runId)).toEqual(open);
      expect(await note.inspect()).toMatchObject({writes:1,confirmations:1,note:"checked"});
      const deliveries=await authority.authority.pendingItems();
      expect(deliveries.filter(d=>d.keyBody.kind==="job-result-delivery")).toHaveLength(0);
      return {statuses:[],deliveries};
    } finally {
      await relay.close();
      await composition.close();
      await jobOwnerAssembly.close();
      await dataPlane.close();
      await authority.stopStorageMaintenance();
      await expectClosedAssignmentStreams(home, authority.artifacts, 1);
    }
  }
  if (note && !interactive) {
    expect([droppedAnswer, missedRead]).toEqual([true,true]);
    expect(ledger.finishInteraction).toHaveBeenCalledOnce();
    expect(await note.progress()).toMatchObject({calls:2,writes:0,confirmations:1});
    const {terminal} = await note.observation();
    expect(terminal?.settlements).toHaveLength(1);
    expect(terminal?.settlements[0]?.status).toBe("denied");
    expect(terminal?.settlements[0]?.executionStarted).not.toBe(true);
  } else if (note) {
    expect(await note.inspect()).toEqual({writes:1,cutCount:deliveryCut(cut)?0:1,confirmations:1,models:2,note:"checked"});
    if (deliveryCut(cut)) {
      expect(workerErrors).toHaveLength(1);
      expect((await note.observation()).terminal?.status).toBe("completed");
      expect(await ledger.jobAssignmentPhaseForRecovery(unsigned.assignmentId)).toBe("acked");
    }
  }
  await expect(
    ledger.interactionStreamProjectionEnabled(unsigned.assignmentId),
  ).resolves.toBe(true);
  const statusPage = await jobStatus.statusHistory([{
    taskId: "task-s6",
    jobRunId: "job-run-s6",
    afterStatusRevision: 0,
  }]);
  const statuses = statusPage.notices;
  if (note && cut === "terminal") {
    const contexts = jobDispatchContexts({signer:authority.signer,ownerDeviceId:authority.deviceId,envelope:unsigned});
    const run = statuses[0]!.ref;
    const read = async (request: import("@zhixing-ai/core/contracts").ToolOutputRequest) => {
      const {dispatch,outputs} = await journal.publishedOutput("job-run-s6");
      return readCommittedToolOutput(request, outputs, dispatch, () => ({contexts, executor:executorPort}));
    };
    await checkPublishedPages(run, read, async () => {
      const {spillRef} = await read({run,index:0});
      const page = {run,index:0,page:{ref:spillRef,offset:65536,limit:32}};
      const cutoff = Date.parse(unsigned.controlLease.expiry) + MAX_CLOCK_SKEW_MS;
      try {
        controlTime = new Date(cutoff-1).toISOString();
        expect((await read(page)).bytes).toHaveLength(32);
        controlTime = new Date(cutoff).toISOString();
        await expect(read(page)).rejects.toThrow();
      } finally {
        controlTime = undefined;
      }
      return note.expire();
    });
    expect(await note.inspect()).toEqual({writes:1,cutCount:1,confirmations:1,models:2,note:"checked"});
  }
  // 当前未结的投递（pending 目录）；下面断言其中排队的作业结果投递恰有一条
  const deliveries = await authority.authority.pendingItems();
  expect(statuses.length).toBeGreaterThan(0);
  expect(statuses.every(
    (notice) =>
      notice.ref.taskId === "task-s6" &&
      notice.ref.jobRunId === "job-run-s6",
  )).toBe(true);
  expect(statuses.map((notice) => notice.statusRevision)).toEqual(
    statuses.map((_, index) => index + 1),
  );
  expect(statusPage.next).toEqual([{
    taskId: "task-s6",
    jobRunId: "job-run-s6",
    afterStatusRevision: statuses.length,
  }]);
  expect(
    deliveries.filter(
      (entry) =>
        entry.keyBody.kind === "job-result-delivery" &&
        entry.keyBody.taskId === "task-s6" &&
        entry.keyBody.jobRunId === "job-run-s6" &&
        entry.state === "queued",
    ),
  ).toHaveLength(1);
  if (!interactive) {
    // fail-closed 自动解决必须留下耐久痕迹且不再有开放 challenge。
    expect(await journal.pendingChannelChallenges()).toHaveLength(0);
  }
  if (topology === "remote" && interactive) {
    expect(preparedCursorInterrupted).toBe(true);
    expect(ackInterrupted).toBe(true);
    expect(sendChallenge).toHaveBeenCalledTimes(2);
  }

  await relay.close();
  await composition.close();
  await jobOwnerAssembly.close();
  await dataPlane.close();
  await authority.stopStorageMaintenance();
  await expectClosedAssignmentStreams(home, authority.artifacts, 1);
  return { statuses, deliveries };
}

describe("S6 production-composition conformance", () => {
  it.each(["approval", "prepare", "seal", "uninterrupted"] as const)(
    "closes a paired conversation cancelled at handoff or before the usage acknowledgement (%s)", async cut => {
      await runConversationScenario("first-party", "remote", cut, true);
    }, DURABLE_IO_TEST_TIMEOUT_MS,
  );
  it.each(["local", "remote"] as const)(
    "closes the %s job with unacknowledged output and an outstanding approval", async topology => {
      await runJobScenario(topology, true, false, "cancel-pending", false, true);
    }, DURABLE_IO_TEST_TIMEOUT_MS,
  );
  it.each([["local", "terminal"], ["local", "prepare"], ["remote", "seal"], ["local", "uninterrupted"]] as const)(
    "closes a %s job cancelled at handoff or before the usage acknowledgement (%s)", async (topology, cut) => {
      await runJobScenario(topology, true, false, cut, false, true);
    }, DURABLE_IO_TEST_TIMEOUT_MS,
  );
  it.each([["local","cancel-pending"],["remote","cancel-pending"],["local","cancel-inflight"],["remote","cancel-inflight"]] as const)(
    "cancels the %s bound assignment at %s without confusing a stopped writer with an unknown effect",async (topology,cut)=>{
      await runConversationScenario("first-party",topology,cut);
    },DURABLE_IO_TEST_TIMEOUT_MS);

  it.each(["local","remote"] as const)("verifies a stopped %s writer against the open fact and retains uncertainty",async topology=>{
    await runConversationScenario("first-party",topology,"writer");
  },DURABLE_IO_TEST_TIMEOUT_MS);
  it.each(["local", "remote"] as const)(
    "delivers an automatic denial to the %s job when the receipt and first inspection fail",
    async topology => runJobScenario(topology, false, false, "uninterrupted", true).then(() => undefined),
    DURABLE_IO_TEST_TIMEOUT_MS,
  );

  it("finishes one approved job after losing the recorded channel answer receipt", async () => {
    await runJobScenario("remote",true,false,"approval",true);
  }, DURABLE_IO_TEST_TIMEOUT_MS);

  it("relays an unconfirmed job effect without publishing a successful delivery",async()=>{
    await runJobScenario("remote",true,false,"writer");
  },DURABLE_IO_TEST_TIMEOUT_MS);
  it.each(["approval", "terminal", "prepare", "final", "seal", "seal-ack"] as const)(
    "recovers a paired conversation at %s and submits once", async cut => {
      await runConversationScenario("first-party","remote",cut);
    }, DURABLE_IO_TEST_TIMEOUT_MS,
  );
  it.each([
    ["local","approval"], ["remote","approval"], ["local","terminal"], ["remote","terminal"],
    ["local","prepare"], ["remote","final"], ["local","seal"], ["remote","seal-ack"],
  ] as const)(
    "recovers a %s job at %s and delivers once", async (topology,cut) => {
      await runJobScenario(topology,true,false,cut);
    }, DURABLE_IO_TEST_TIMEOUT_MS,
  );
  it.each([
    ["first-party", "local"],
    ["first-party", "remote"],
    ["channel", "local"],
    ["channel", "remote"],
  ] as const)(
    "closes one real %s conversation through the %s executor topology",
    async (surface, topology) => {
      const result = await runConversationScenario(surface, topology);
      expect(result.assignmentId).toMatch(/^assignment:/u);
      // 接纳起登记、终局关闭；远端开始运行后宿主让出，看到提交后重入至回放完成
      expect(result.foregroundLog).toEqual(topology === "remote"
        ? ["enter", "release", "enter", "release"]
        : ["enter", "release"]);
    },
    DURABLE_IO_TEST_TIMEOUT_MS,
  );

  it(
    "closes the trust sediment chain across homes: remote threshold, anchor acceptance, next dispatch, revoke replay",
    async () => {
      await runTrustSedimentChain();
    },
    DURABLE_IO_TEST_TIMEOUT_MS,
  );

  it.each(["local", "remote"] as const)(
    "closes one real job status/result/delivery chain through the %s executor topology",
    async (topology) => {
      await runJobScenario(topology, true);
    },
    DURABLE_IO_TEST_TIMEOUT_MS,
  );

  it(
    "auto-resolves a job without a legal channel responder",
    async () => {
      await runJobScenario("local", false);
    },
    DURABLE_IO_TEST_TIMEOUT_MS,
  );

  it(
    "rejects a valid cross-domain callback while another job obligation is active",
    async () => {
      await runJobScenario("local", true, true);
    },
    DURABLE_IO_TEST_TIMEOUT_MS,
  );
});
