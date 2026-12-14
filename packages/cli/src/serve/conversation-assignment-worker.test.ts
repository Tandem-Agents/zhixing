import {
  AuthorityStorageError,
  type ArtifactStore,
} from "@zhixing-ai/core/authority";
import type {
  AuthorityCapability,
  DispatchEnvelope,
  ExecutionAbortRequest,
  SealedBundle,
} from "@zhixing-ai/core/contracts";
import {
  InProcessAssignmentSubmission,
  type ConversationAssignmentLedger,
} from "@zhixing-ai/executor";
import type { RuntimeFactory } from "@zhixing-ai/owner-kernel/types";
import { MeshProtocolError } from "@zhixing-ai/mesh/errors";
import {
  StreamDigestChain,
  type StreamFrameMeta,
} from "@zhixing-ai/core/protocol";
import { describe, expect, it, vi } from "vitest";
import { ConversationAssignmentWorker } from "./conversation-assignment-worker.js";
import { worksceneTaskContext } from "@zhixing-ai/core/workscene/application";
import type { DurableConversationInteractionObserver } from "./conversation-protocol-runtime.js";

it("instantiates the exact signed profile when new tools appear before execution", async () => {
  // 执行帧的作用域：开始前打开，失败收尾之后在帧出口关闭恰好一次
  const frameOrder: string[] = [];
  const failExecution = vi.fn(async () => { frameOrder.push("failExecution"); });
  const create = vi.fn(async (_id: string, environment: Parameters<RuntimeFactory["create"]>[1]) => ({ executionProfile: () => environment?.executionProfile ?? { tools: ["mcp_discover", "mcp__new__tool"], mcpServers: ["new"], providerIds: [] }, run: () => { throw new Error("RUN_REACHED"); }, dispose: vi.fn(async () => {}) }));
  const errors: string[] = [];
  const worker = new ConversationAssignmentWorker({
    InProcessAssignmentSubmission,
    ledger: { sealedBundleForRecovery: async () => ({ kind: "not-sealed" }), start: async () => { frameOrder.push("start"); return { started: true }; }, closePendingInteractionsForRunEnd: async () => 0, pendingInteractionMirrorBatch: async () => undefined, hasPendingTicketCancellation: async () => false, hasPendingOwnerCancellation: async () => false, failExecution,
      openExecutionScope: () => { frameOrder.push("open"); return { close: () => { frameOrder.push("close"); } }; } },
    runtimeFactory: { create }, artifacts: {},
    submissionFor: () => ({ reportStarted: async () => {}, mirrorInteractions: vi.fn(), submitBundle: vi.fn(), submitCancelProof: vi.fn() }),
    finalizeUsage: async () => ({ reportDigest: "sha256:usage", upToUsageSeq: 0 }),
    interactions: { withBinding: (_binding: unknown, operation: () => unknown) => operation(), drainAssignment: async () => {}, releaseAssignment: () => {} },
    preflightEnvironment: async () => ({ workspaceRoot: "D:\\fixture" }),
    releasePreflightEnvironment: () => {},
    onError: (_id: string, error: Error) => { errors.push(error.message); },
  } as never);
  worker.accept({ execution: "conversation", assignmentId: "probe", capabilities: [globalAuthorityCapability("probe", "ws:reports:primary")], resourceLease: { reservationId: "res-probe", expiry: new Date(Date.now() + 60_000).toISOString(), budget: { maxTokens: 10_000, maxCalls: 10 } }, manifest: { tools: ["mcp_discover"], mcpServers: [], environment: { deviceId: "remote" } }, work: { conversationId: "ws:reports:primary", controlContext: [], windowInput: { t: "full", messages: [] }, ingress: { kind: "first-party" } } } as never);
  await worker.drain();
  expect(create.mock.calls[0]?.[1]).toEqual({ workspaceRoot: "D:\\fixture", executionProfile: { tools: ["mcp_discover"], mcpServers: [], providerIds: [] }, workspaceBinding: null });
  expect(errors).toEqual(["RUN_REACHED"]);
  expect(frameOrder[0]).toBe("open");
  expect(frameOrder.indexOf("start")).toBeGreaterThan(0);
  expect(frameOrder.at(-1)).toBe("close");
  expect(frameOrder.filter((step) => step === "close")).toHaveLength(1);
});

// 远端执行体：推进执行运行的原任务与契约来自指派材料，身份取耐久 ingress；材料不可用时运行体不启动
it.each(["ready", "unavailable", "missing"] as const)("hands the adjudicated advancement material to the runtime only when it binds (%s)", async (status) => {
  const marker = { sessionId: "session-a", mode: "direct" as const };
  const origin = { channel: "rpc", triggeredBy: "rpc:owner", advancementExecution: marker };
  const material = status === "ready"
    ? { status, turnId: "turn-1:direct", binding: marker, context: [{ text: "推进中的原任务：TASK_A", images: [{ type: "base64", mediaType: "image/png", data: "AA==" }] }] }
    : { status, turnId: "turn-1:direct", binding: marker, reason: "推进会话 session-a 不存在" };
  const seen: unknown[] = [];
  const create = vi.fn(async (_id: string, environment: Parameters<RuntimeFactory["create"]>[1]) => ({ executionProfile: () => environment?.executionProfile,
    run: (_messages: unknown, options: { turnContext?: unknown }) => { seen.push(options.turnContext); throw new Error("RUN_REACHED"); }, dispose: vi.fn(async () => {}) }));
  const errors: string[] = [];
  const worker = new ConversationAssignmentWorker({
    InProcessAssignmentSubmission,
    ledger: { sealedBundleForRecovery: async () => ({ kind: "not-sealed" }), start: async () => ({ started: true }), closePendingInteractionsForRunEnd: async () => 0, pendingInteractionMirrorBatch: async () => undefined, hasPendingTicketCancellation: async () => false, hasPendingOwnerCancellation: async () => false, failExecution: vi.fn(async () => {}), openExecutionScope: () => ({ close() {} }) },
    runtimeFactory: { create }, artifacts: {},
    submissionFor: () => ({ reportStarted: async () => {}, mirrorInteractions: vi.fn(), submitBundle: vi.fn(), submitCancelProof: vi.fn() }),
    finalizeUsage: async () => ({ reportDigest: "sha256:usage", upToUsageSeq: 0 }),
    interactions: { withBinding: (_binding: unknown, operation: () => unknown) => operation(), drainAssignment: async () => {}, releaseAssignment: () => {} },
    preflightEnvironment: async () => ({ workspaceRoot: "D:\\fixture" }),
    releasePreflightEnvironment: () => {},
    onError: (_id: string, error: Error) => { errors.push(error.message); },
  } as never);
  worker.accept({ execution: "conversation", assignmentId: `material-${status}`, capabilities: [globalAuthorityCapability(`material-${status}`, "conv-1")],
    resourceLease: { reservationId: `res-material-${status}`, expiry: new Date(Date.now() + 60_000).toISOString(), budget: { maxTokens: 10_000, maxCalls: 10 } },
    manifest: { tools: [], mcpServers: [], environment: { deviceId: "remote" } },
    work: { conversationId: "conv-1", controlContext: status === "missing" ? [] : [{ source: "advancement-execution", block: JSON.stringify(material) }], windowInput: { t: "full", messages: [] },
      ingress: { kind: "first-party", ingressId: "turn-1:direct", turnOrigin: origin } } } as never);
  await worker.drain();
  if (status === "ready") {
    expect(seen).toEqual([expect.objectContaining({ turnId: "turn-1:direct", turnOrigin: origin, requiredUserContext: material.context })]);
    expect(errors).toEqual(["RUN_REACHED"]);
  } else {
    // 带推进标记却没有可用材料：在输入准备时失败，运行体（以及模型与工具）不启动
    expect(seen).toEqual([]);
    expect(create).toHaveBeenCalledOnce();
    expect(errors).toEqual([status === "missing"
      ? "推进执行运行缺少必需的原任务材料：指派里没有推进材料"
      : "推进执行运行缺少必需的原任务材料：推进会话 session-a 不存在"]);
  }
});

function interactionObserver(): DurableConversationInteractionObserver {
  return {
    withBinding: vi.fn((_binding: unknown, operation: () => Promise<unknown>) => operation()),
    drainAssignment: vi.fn(async () => undefined),
    releaseAssignment: vi.fn(),
  } as unknown as DurableConversationInteractionObserver;
}

function globalAuthorityCapability(
  assignmentId: string,
  conversationId: string,
): AuthorityCapability {
  return {
    v: 1,
    capId: `cap-${assignmentId}`,
    executorId: "executor-test",
    scope: { execution: "conversation", conversationId },
    ownerEpoch: 1,
    methods: ["global.read", "global.mutate"],
    resources: [],
    assignmentId,
    issuedAt: new Date().toISOString(),
    expiry: new Date(Date.now() + 60_000).toISOString(),
    signature: { keyId: "key-test", algorithm: "ed25519", value: "signature" },
  } as AuthorityCapability;
}

describe("ConversationAssignmentWorker", () => {
  it("does not execute after the owner durably rejects the started observation", async () => {
    const assignmentId = "asg-worker-start-rejected";
    const envelope = {
      execution: "conversation",
      assignmentId,
      capabilities: [{ expiry: new Date(Date.now() + 60_000).toISOString() }],
    } as unknown as Extract<DispatchEnvelope, { execution: "conversation" }>;
    const runtimeFactory = {
      create: vi.fn(),
    } as unknown as RuntimeFactory;
    const rejection = new TypeError("started observation rejected");
    const onError = vi.fn();
    const worker = new ConversationAssignmentWorker({
      InProcessAssignmentSubmission,
      ledger: {
        sealedBundleForRecovery: vi.fn(async () => ({
          kind: "not-sealed" as const,
        })),
        start: vi.fn(async () => ({ started: true })),
        openExecutionScope: () => ({ close() {} }),
      } as unknown as ConversationAssignmentLedger,
      runtimeFactory,
      artifacts: {} as ArtifactStore,
      submissionFor: () => ({
        reportStarted: vi.fn(async () => { throw rejection; }),
        mirrorInteractions: vi.fn(),
        submitBundle: vi.fn(),
        submitCancelProof: vi.fn(),
      }),
      finalizeUsage: vi.fn(),
      interactions: interactionObserver(),
      onError,
    });

    worker.accept(envelope);
    await worker.drain();

    expect(runtimeFactory.create).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(assignmentId, rejection);
  });

  it("rejects a stale workspace before started and before any runtime side effect", async () => {
    const assignmentId = "asg-worker-workspace-rejected";
    const envelope = {
      execution: "conversation",
      assignmentId,
      manifest: {
        environment: {
          deviceId: "device-a",
          workspace: {
            deviceId: "device-a",
            bindingRef: "workspace-a",
            workspaceBindingRevision: 2,
          },
        },
      },
      capabilities: [{ expiry: new Date(Date.now() + 60_000).toISOString() }],
    } as unknown as Extract<DispatchEnvelope, { execution: "conversation" }>;
    const start = vi.fn();
    const runtimeFactory = { create: vi.fn() } as unknown as RuntimeFactory;
    const rejection = {
      code: "environment-revision-mismatch",
      message: "Workspace binding changed before execution",
    };
    const onError = vi.fn();
    const releasePreflightEnvironment = vi.fn();
    const worker = new ConversationAssignmentWorker({
      InProcessAssignmentSubmission,
      ledger: {
        sealedBundleForRecovery: vi.fn(async () => ({
          kind: "not-sealed" as const,
        })),
        start,
        openExecutionScope: () => ({ close() {} }),
      } as unknown as ConversationAssignmentLedger,
      runtimeFactory,
      artifacts: {} as ArtifactStore,
      submissionFor: () => ({
        reportStarted: vi.fn(),
        mirrorInteractions: vi.fn(),
        submitBundle: vi.fn(),
        submitCancelProof: vi.fn(),
      }),
      finalizeUsage: vi.fn(),
      interactions: interactionObserver(),
      preflightEnvironment: vi.fn(async () => ({
        workspaceRoot: null,
        error: rejection,
      })),
      releasePreflightEnvironment,
      onError,
    });

    worker.accept(envelope);
    await worker.drain();

    expect(start).not.toHaveBeenCalled();
    expect(runtimeFactory.create).not.toHaveBeenCalled();
    expect(releasePreflightEnvironment).toHaveBeenCalledWith(
      envelope.manifest,
      assignmentId,
    );
    expect(onError).toHaveBeenCalledWith(
      assignmentId,
      expect.objectContaining({ message: rejection.message }),
    );
  });

  it("durably terminates an assignment when runtime creation fails", async () => {
    const assignmentId = "asg-worker-create-failure";
    const envelope = {
      execution: "conversation",
      assignmentId,
      capabilities: [{ expiry: new Date(Date.now() + 60_000).toISOString() }],
      manifest: {
        environment: {
          deviceId: "device-a",
          workspace: {
            deviceId: "device-a",
            bindingRef: "workspace-a",
            workspaceBindingRevision: 2,
          },
        },
      },
      work: {
        conversationId: "conversation-worker-create-failure",
        ingress: { kind: "first-party" },
      },
    } as unknown as Extract<DispatchEnvelope, { execution: "conversation" }>;
    const failExecution = vi.fn(async () => undefined);
    const ledger = {
      sealedBundleForRecovery: vi.fn(async () => ({
        kind: "not-sealed" as const,
      })),
      start: vi.fn(async () => ({ started: true })),
      closePendingInteractionsForRunEnd: vi.fn(async () => 0),
      pendingInteractionMirrorBatch: vi.fn(async () => undefined),
      hasPendingTicketCancellation: vi.fn(async () => false), hasPendingOwnerCancellation: vi.fn(async () => false),
      failExecution,
      openExecutionScope: () => ({ close() {} }),
    } as unknown as ConversationAssignmentLedger;
    const runtimeFailure = new Error("runtime factory unavailable");
    const onError = vi.fn();
    const finalizeUsage = vi.fn()
      .mockRejectedValueOnce(new MeshProtocolError("service-failed", "Mesh service failed"))
      .mockResolvedValueOnce({ reportDigest: "sha256:usage", upToUsageSeq: 0 });
    const interactions = interactionObserver();
    const drainAssignment = vi.mocked(interactions.drainAssignment)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("temporary stream projection failure"))
      .mockResolvedValue(undefined);
    const preflightEnvironment = vi.fn(async () => ({
      workspaceRoot: "D:\\workspace-a",
    }));
    const releasePreflightEnvironment = vi.fn();
    const createRuntime = vi.fn(async () => {
      throw runtimeFailure;
    });
    const worker = new ConversationAssignmentWorker({
      InProcessAssignmentSubmission,
      ledger,
      runtimeFactory: {
        create: createRuntime,
      } as unknown as RuntimeFactory,
      artifacts: {} as ArtifactStore,
      submissionFor: () => ({
        reportStarted: vi.fn(async () => undefined),
        mirrorInteractions: vi.fn(),
        submitBundle: vi.fn(),
        submitCancelProof: vi.fn(),
      }),
      finalizeUsage,
      interactions,
      preflightEnvironment,
      releasePreflightEnvironment,
      onError,
    });

    worker.accept(envelope);
    await worker.drain();

    expect(failExecution).toHaveBeenCalledWith(assignmentId, {
      reason: runtimeFailure.message,
      usageFinal: { reportDigest: "sha256:usage", upToUsageSeq: 0 },
    });
    expect(finalizeUsage).toHaveBeenCalledTimes(2);
    expect(drainAssignment).toHaveBeenCalledTimes(3);
    expect(ledger.closePendingInteractionsForRunEnd).toHaveBeenCalledTimes(2);
    expect(preflightEnvironment).toHaveBeenCalledWith(
      envelope.manifest,
      envelope.assignmentId,
    );
    expect(createRuntime).toHaveBeenCalledWith(
      envelope.work.conversationId,
      {
        workspaceRoot: "D:\\workspace-a",
        executionProfile: { tools: undefined, mcpServers: undefined, providerIds: [] },
        // 授权范围由清单里的工作区绑定决定，原样交给运行时工厂
        workspaceBinding: { deviceId: "device-a", bindingRef: "workspace-a", workspaceBindingRevision: 2 },
      },
    );
    expect(releasePreflightEnvironment).toHaveBeenCalledWith(
      envelope.manifest,
      assignmentId,
    );
    expect(onError).toHaveBeenCalledWith(assignmentId, runtimeFailure);
  });

  it("durably terminates an assignment when its stream cannot be opened", async () => {
    const assignmentId = "asg-worker-stream-open-failure";
    const envelope = {
      execution: "conversation",
      assignmentId,
      capabilities: [{ expiry: new Date(Date.now() + 60_000).toISOString() }],
      work: {
        conversationId: "conversation-worker-stream-open-failure",
        runId: "run-worker-stream-open-failure",
        ownerEpoch: 1,
        ingress: { kind: "first-party" },
      },
    } as unknown as Extract<DispatchEnvelope, { execution: "conversation" }>;
    const streamFailure = new Error("stream storage unavailable");
    const failExecution = vi.fn(async () => undefined);
    const runtimeFactory = { create: vi.fn() } as unknown as RuntimeFactory;
    const onError = vi.fn();
    const worker = new ConversationAssignmentWorker({
      InProcessAssignmentSubmission,
      ledger: {
        sealedBundleForRecovery: vi.fn(async () => ({
          kind: "not-sealed" as const,
        })),
        start: vi.fn(async () => ({ started: true })),
        closePendingInteractionsForRunEnd: vi.fn(async () => 0),
        pendingInteractionMirrorBatch: vi.fn(async () => undefined),
        hasPendingTicketCancellation: vi.fn(async () => false), hasPendingOwnerCancellation: vi.fn(async () => false),
        failExecution,
        openExecutionScope: () => ({ close() {} }),
      } as unknown as ConversationAssignmentLedger,
      runtimeFactory,
      artifacts: {} as ArtifactStore,
      submissionFor: () => ({
        reportStarted: vi.fn(async () => undefined),
        mirrorInteractions: vi.fn(),
        submitBundle: vi.fn(),
        submitCancelProof: vi.fn(),
      }),
      finalizeUsage: vi.fn(async () => ({
        reportDigest: "sha256:usage",
        upToUsageSeq: 0,
      })),
      interactions: interactionObserver(),
      createStream: vi.fn(async () => {
        throw streamFailure;
      }),
      onError,
    });

    worker.accept(envelope);
    await worker.drain();

    expect(runtimeFactory.create).not.toHaveBeenCalled();
    expect(failExecution).toHaveBeenCalledWith(assignmentId, {
      reason: streamFailure.message,
      usageFinal: { reportDigest: "sha256:usage", upToUsageSeq: 0 },
    });
    expect(onError).toHaveBeenCalledWith(assignmentId, streamFailure);
  });

  it("redrives sealed executor-owned bundles after restart", async () => {
    const assignmentId = "asg-worker-recovery";
    const envelope = {
      execution: "conversation",
      assignmentId,
      capabilities: [{} as AuthorityCapability],
    } as unknown as Extract<DispatchEnvelope, { execution: "conversation" }>;
    const bundle = { assignmentId } as SealedBundle;
    const acknowledge = vi.fn(async () => undefined);
    const ledger = {
      recoverableConversationAssignments: vi.fn(async () => [envelope]),
      recoverableConversationCancellations: vi.fn(async () => []),
      start: vi.fn(async () => ({ started: false })),
      sealedBundleForRecovery: vi.fn(async () => ({ kind: "sealed", bundle })),
      acknowledge,
      openExecutionScope: () => ({ close() {} }),
    } as unknown as ConversationAssignmentLedger;
    const submitBundle = vi.fn(async () => ({
      committed: true as const,
      commitRevision: 7,
    }));
    const worker = new ConversationAssignmentWorker({
      InProcessAssignmentSubmission,
      ledger,
      runtimeFactory: {} as RuntimeFactory,
      artifacts: {} as ArtifactStore,
      submissionFor: () => ({
        reportStarted: vi.fn(),
        mirrorInteractions: vi.fn(),
        submitBundle,
        submitCancelProof: vi.fn(),
      }),
      finalizeUsage: vi.fn(),
      interactions: interactionObserver(),
    });

    await expect(worker.recover()).resolves.toBe(1);
    await worker.drain();

    expect(submitBundle).toHaveBeenCalledWith(
      bundle,
      expect.objectContaining({ requestId: `submission:${assignmentId}` }),
    );
    expect(acknowledge).toHaveBeenCalledWith(assignmentId, 7);
  });

  it.each([
    [
      "a retryable authority rejection",
      { committed: false as const, error: {
        code: "busy" as const,
        message: "owner is busy",
        retryable: true,
      } },
    ],
    [
      "an unknown remote service result",
      new MeshProtocolError("service-failed", "Mesh service failed"),
    ],
  ])("keeps sealed submission obligations after %s", async (_label, firstOutcome) => {
    const assignmentId = `asg-worker-retry-${String(_label).replaceAll(" ", "-")}`;
    const envelope = {
      execution: "conversation",
      assignmentId,
      capabilities: [{} as AuthorityCapability],
    } as unknown as Extract<DispatchEnvelope, { execution: "conversation" }>;
    const bundle = { assignmentId } as SealedBundle;
    const acknowledge = vi.fn(async () => undefined);
    const ledger = {
      recoverableConversationAssignments: vi.fn(async () => [envelope]),
      recoverableConversationCancellations: vi.fn(async () => []),
      start: vi.fn(async () => ({ started: false })),
      sealedBundleForRecovery: vi.fn(async () => ({ kind: "sealed", bundle })),
      acknowledge,
      openExecutionScope: () => ({ close() {} }),
    } as unknown as ConversationAssignmentLedger;
    const submitBundle = vi.fn()
      .mockImplementationOnce(async () => {
        if (firstOutcome instanceof Error) throw firstOutcome;
        return firstOutcome;
      })
      .mockResolvedValueOnce({ committed: true, commitRevision: 8 });
    const worker = new ConversationAssignmentWorker({
      InProcessAssignmentSubmission,
      ledger,
      runtimeFactory: {} as RuntimeFactory,
      artifacts: {} as ArtifactStore,
      submissionFor: () => ({
        reportStarted: vi.fn(),
        mirrorInteractions: vi.fn(),
        submitBundle,
        submitCancelProof: vi.fn(),
      }),
      finalizeUsage: vi.fn(),
      interactions: interactionObserver(),
    });

    await worker.recover();
    await worker.drain();

    expect(submitBundle).toHaveBeenCalledTimes(2);
    expect(acknowledge).toHaveBeenCalledWith(assignmentId, 8);
  });

  it("terminates a sealed submission only after an explicit stable authority rejection", async () => {
    const assignmentId = "asg-worker-stable-rejection";
    const envelope = {
      execution: "conversation",
      assignmentId,
      capabilities: [{} as AuthorityCapability],
    } as unknown as Extract<DispatchEnvelope, { execution: "conversation" }>;
    const onError = vi.fn();
    const submitBundle = vi.fn(async () => ({
      committed: false as const,
      error: { code: "invalid" as const, message: "invalid bundle", retryable: false },
    }));
    const worker = new ConversationAssignmentWorker({
      InProcessAssignmentSubmission,
      ledger: {
        recoverableConversationAssignments: vi.fn(async () => [envelope]),
        recoverableConversationCancellations: vi.fn(async () => []),
        start: vi.fn(async () => ({ started: false })),
        sealedBundleForRecovery: vi.fn(async () => ({
          kind: "sealed",
          bundle: { assignmentId } as SealedBundle,
        })),
        acknowledge: vi.fn(),
        openExecutionScope: () => ({ close() {} }),
      } as unknown as ConversationAssignmentLedger,
      runtimeFactory: {} as RuntimeFactory,
      artifacts: {} as ArtifactStore,
      submissionFor: () => ({
        reportStarted: vi.fn(),
        mirrorInteractions: vi.fn(),
        submitBundle,
        submitCancelProof: vi.fn(),
      }),
      finalizeUsage: vi.fn(),
      interactions: interactionObserver(),
      onError,
    });

    await worker.recover();
    await worker.drain();

    expect(submitBundle).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledWith(
      assignmentId,
      expect.objectContaining({ message: "Conversation commit rejected: invalid bundle" }),
    );
  });

  it.each(["external", "owner"] as const)("propagates %s cancellation without finalizing an active runtime", async kind => {
    const assignmentId = "asg-worker-cancel";
    const conversationId = "conversation-worker-cancel";
    const envelope = {
      execution: "conversation",
      assignmentId,
      manifest: { tools: [], mcpServers: [], environment: {} },
      capabilities: [globalAuthorityCapability(assignmentId, conversationId)],
      permissionLease: {},
      resourceLease: {
        reservationId: "res-worker-cancel",
        expiry: new Date(Date.now() + 60_000).toISOString(),
        budget: { maxTokens: 10_000, maxCalls: 10 },
      },
      work: {
        conversationId,
        runId: "run-worker-cancel",
        controlContext: worksceneTaskContext([{ conversationId: "main-1", runId: "root-1", goal: "整理报告" }]),
        baseRevision: 2,
        ingress: {
          kind: "first-party",
          surfacePrincipal: "surface:test",
          deviceId: "device-owner",
          ingressId: "ingress-worker-cancel",
          receivedAt: new Date().toISOString(),
        },
        contentAssets: [],
        windowInput: { t: "full", windowEpoch: 3, messages: [] },
      },
    } as unknown as Extract<DispatchEnvelope, { execution: "conversation" }>;
    const failExecution = vi.fn(async () => undefined);
    let ownerCancelled = false;
    const cleanup = Promise.withResolvers<void>();
    const finalizeUsage = vi.fn(async () => ({ reportDigest: "sha256:usage", upToUsageSeq: 0 }));
    const ledger = {
      sealedBundleForRecovery: vi.fn(async () => ({
        kind: "not-sealed" as const,
      })),
      start: vi.fn(async () => ({ started: true })),
      closePendingInteractionsForRunEnd: vi.fn(async () => 0),
      pendingInteractionMirrorBatch: vi.fn(async () => undefined),
      conversationAssignmentForRecovery: vi.fn(async () => undefined),
      hasPendingTicketCancellation: vi.fn(async () => false), hasPendingOwnerCancellation: vi.fn(async () => ownerCancelled),
      failExecution,
      openExecutionScope: () => ({ close() {} }),
    } as unknown as ConversationAssignmentLedger;
    let observedSignal: AbortSignal | undefined;
    const run = vi.fn(async function* (
      _messages: unknown,
      options: { abortSignal?: AbortSignal },
    ) {
      observedSignal = options.abortSignal;
      await new Promise<void>((resolve) => {
        if (options.abortSignal?.aborted) resolve();
        else options.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
      });
      if (kind === "owner") await cleanup.promise;
      return { agentResult: { reason: "aborted" } };
    });
    const interactions = interactionObserver();
    const worker = new ConversationAssignmentWorker({
      InProcessAssignmentSubmission,
      ledger,
      runtimeFactory: {
        create: vi.fn(async () => ({
          run,
          executionProfile: () => ({ tools: [], mcpServers: [], providerIds: [] }),
          abort: vi.fn(() => true),
          dispose: vi.fn(async () => undefined),
        })),
      } as unknown as RuntimeFactory,
      artifacts: {} as ArtifactStore,
      submissionFor: () => ({
        reportStarted: vi.fn(async () => undefined),
        mirrorInteractions: vi.fn(),
        submitBundle: vi.fn(),
        submitCancelProof: vi.fn(),
      }),
      finalizeUsage,
      interactions,
    });

    worker.accept(envelope);
    await vi.waitFor(() => expect(observedSignal).toBeDefined());
    expect(run.mock.calls[0]?.[1]).toMatchObject({ turnContext: { worksceneTasks: [{ conversationId: "main-1", runId: "root-1", goal: "整理报告" }] } });
    if (kind === "owner") {
      ownerCancelled = true;
      expect(await worker.requestOwnerCancellation(assignmentId)).toBe(false);
      expect(finalizeUsage).not.toHaveBeenCalled();
      cleanup.resolve();
    } else expect(worker.abort(assignmentId, new Error("cancelled"))).toBe(true);
    await worker.drain();

    expect(observedSignal?.aborted).toBe(true);
    if (kind === "owner") {
      expect(failExecution).not.toHaveBeenCalled();
      expect(await worker.requestOwnerCancellation(assignmentId)).toBe(true);
      expect(ledger.conversationAssignmentForRecovery).toHaveBeenCalledExactlyOnceWith(assignmentId);
    } else {
      expect(failExecution).toHaveBeenCalledWith(assignmentId, {
        reason: "运行已中止",
        usageFinal: { reportDigest: "sha256:usage", upToUsageSeq: 0 },
      });
      expect(interactions.drainAssignment).toHaveBeenCalledTimes(2);
    }
    expect(interactions.drainAssignment).toHaveBeenLastCalledWith(
      expect.objectContaining({
        signal: expect.objectContaining({ aborted: false }),
      }),
    );
  });

  it("owns ticket cancellation from durable prefix through proof submission", async () => {
    const assignmentId = "asg-worker-ticket-cancel";
    const envelope = {
      execution: "conversation",
      assignmentId,
      capabilities: [{ expiry: new Date(Date.now() + 60_000).toISOString() }],
    } as unknown as Extract<DispatchEnvelope, { execution: "conversation" }>;
    const proof = { assignmentId, cause: "abort-ticket" } as never;
    const abortWithTicket = vi.fn(async () => ({ kind: "accepted" as const }));
    const continueTicketCancellation = vi.fn(async () => proof);
    const submitCancelProof = vi.fn(async () => undefined);
    const markTicketCancellationProofOwnerAccepted = vi.fn(async () => true);
    const ledger = {
      abortWithTicket,
      conversationAssignmentForRecovery: vi.fn(async () => envelope),
      pendingInteractionMirrorBatch: vi.fn(async () => undefined),
      continueTicketCancellation,
      hasOpenSideEffects: vi.fn(async () => false),
      markTicketCancellationProofOwnerAccepted,
      openExecutionScope: () => ({ close() {} }),
    } as unknown as ConversationAssignmentLedger;
    const worker = new ConversationAssignmentWorker({
      InProcessAssignmentSubmission,
      ledger,
      runtimeFactory: {} as RuntimeFactory,
      artifacts: {} as ArtifactStore,
      submissionFor: () => ({
        reportStarted: vi.fn(),
        mirrorInteractions: vi.fn(),
        submitBundle: vi.fn(),
        submitCancelProof,
      }),
      finalizeUsage: vi.fn(),
      interactions: interactionObserver(),
    });
    const request = {
      assignmentId,
      reason: "owner unavailable",
    } as unknown as ExecutionAbortRequest;

    await worker.abortWithTicket(request);
    await worker.drain();

    expect(abortWithTicket).toHaveBeenCalledWith(request);
    expect(continueTicketCancellation).toHaveBeenCalledWith(assignmentId);
    expect(submitCancelProof).toHaveBeenCalledWith(
      assignmentId,
      proof,
      expect.objectContaining({
        requestId: `submission:${assignmentId}`,
      }),
    );
    // owner 耐久处理证明之后才退休本地重提义务
    expect(markTicketCancellationProofOwnerAccepted).toHaveBeenCalledWith(assignmentId);
    expect(markTicketCancellationProofOwnerAccepted.mock.invocationCallOrder[0])
      .toBeGreaterThan(submitCancelProof.mock.invocationCallOrder[0]!);
  });

  it("retires the ticket cancellation only after a retried proof submission succeeds", async () => {
    const assignmentId = "asg-worker-ticket-cancel-retried";
    const envelope = {
      execution: "conversation",
      assignmentId,
      capabilities: [{ expiry: new Date(Date.now() + 60_000).toISOString() }],
    } as unknown as Extract<DispatchEnvelope, { execution: "conversation" }>;
    const markTicketCancellationProofOwnerAccepted = vi.fn(async () => true);
    // 第一次提交断连（结果未知）：保持待重提，按退避重做后成功
    const submitCancelProof = vi.fn(async () => undefined)
      .mockRejectedValueOnce(new Error("connection reset before the owner answered"));
    const ledger = {
      abortWithTicket: vi.fn(async () => ({ kind: "accepted" as const })),
      conversationAssignmentForRecovery: vi.fn(async () => envelope),
      pendingInteractionMirrorBatch: vi.fn(async () => undefined),
      continueTicketCancellation: vi.fn(async () => ({ assignmentId, cause: "abort-ticket" }) as never),
      hasOpenSideEffects: vi.fn(async () => false),
      markTicketCancellationProofOwnerAccepted,
      openExecutionScope: () => ({ close() {} }),
    } as unknown as ConversationAssignmentLedger;
    const worker = new ConversationAssignmentWorker({
      InProcessAssignmentSubmission,
      ledger,
      runtimeFactory: {} as RuntimeFactory,
      artifacts: {} as ArtifactStore,
      submissionFor: () => ({ reportStarted: vi.fn(), mirrorInteractions: vi.fn(), submitBundle: vi.fn(), submitCancelProof }),
      finalizeUsage: vi.fn(),
      interactions: interactionObserver(),
    });

    await worker.abortWithTicket({ assignmentId, reason: "owner unavailable" } as unknown as ExecutionAbortRequest);
    await worker.drain();

    expect(submitCancelProof).toHaveBeenCalledTimes(2);
    expect(markTicketCancellationProofOwnerAccepted).toHaveBeenCalledTimes(1);
    expect(markTicketCancellationProofOwnerAccepted.mock.invocationCallOrder[0])
      .toBeGreaterThan(submitCancelProof.mock.invocationCallOrder[1]!);
  });

  it("keeps the ticket cancellation obligation when the owner does not accept the proof", async () => {
    const assignmentId = "asg-worker-ticket-cancel-rejected";
    const envelope = {
      execution: "conversation",
      assignmentId,
      capabilities: [{ expiry: new Date(Date.now() + 60_000).toISOString() }],
    } as unknown as Extract<DispatchEnvelope, { execution: "conversation" }>;
    const markTicketCancellationProofOwnerAccepted = vi.fn(async () => true);
    const onError = vi.fn();
    const ledger = {
      abortWithTicket: vi.fn(async () => ({ kind: "accepted" as const })),
      conversationAssignmentForRecovery: vi.fn(async () => envelope),
      pendingInteractionMirrorBatch: vi.fn(async () => undefined),
      continueTicketCancellation: vi.fn(async () => ({ assignmentId, cause: "abort-ticket" }) as never),
      hasOpenSideEffects: vi.fn(async () => false),
      markTicketCancellationProofOwnerAccepted,
      openExecutionScope: () => ({ close() {} }),
    } as unknown as ConversationAssignmentLedger;
    const worker = new ConversationAssignmentWorker({
      InProcessAssignmentSubmission,
      ledger,
      runtimeFactory: {} as RuntimeFactory,
      artifacts: {} as ArtifactStore,
      submissionFor: () => ({
        reportStarted: vi.fn(),
        mirrorInteractions: vi.fn(),
        submitBundle: vi.fn(),
        submitCancelProof: vi.fn(async () => { throw new TypeError("Cancel proof names a different assignment"); }),
      }),
      finalizeUsage: vi.fn(),
      interactions: interactionObserver(),
      onError,
    });

    await worker.abortWithTicket({ assignmentId, reason: "owner unavailable" } as unknown as ExecutionAbortRequest);
    await worker.drain();

    expect(onError).toHaveBeenCalledWith(assignmentId, expect.objectContaining({ message: "Cancel proof names a different assignment" }));
    expect(markTicketCancellationProofOwnerAccepted).not.toHaveBeenCalled();
  });

  it("stops ticket cancellation without retrying once the execution resource was retired", async () => {
    const assignmentId = "asg-worker-ticket-cancel-retired";
    const envelope = {
      execution: "conversation",
      assignmentId,
      capabilities: [{ expiry: new Date(Date.now() + 60_000).toISOString() }],
    } as unknown as Extract<DispatchEnvelope, { execution: "conversation" }>;
    const onError = vi.fn();
    const submitCancelProof = vi.fn(async () => undefined);
    // 退休之后：执行干净，但停止已无从证明；续接不能变成无限重试，也不能提交或伪造证明
    const continueTicketCancellation = vi.fn(async () => undefined);
    const ledger = {
      abortWithTicket: vi.fn(async () => ({ kind: "accepted" as const })),
      conversationAssignmentForRecovery: vi.fn(async () => envelope),
      pendingInteractionMirrorBatch: vi.fn(async () => undefined),
      continueTicketCancellation,
      hasOpenSideEffects: vi.fn(async () => false),
      executionResourceRetired: vi.fn(async () => true),
      markTicketCancellationProofOwnerAccepted: vi.fn(async () => true),
      openExecutionScope: () => ({ close() {} }),
    } as unknown as ConversationAssignmentLedger;
    const worker = new ConversationAssignmentWorker({
      InProcessAssignmentSubmission,
      ledger,
      runtimeFactory: {} as RuntimeFactory,
      artifacts: {} as ArtifactStore,
      submissionFor: () => ({ reportStarted: vi.fn(), mirrorInteractions: vi.fn(), submitBundle: vi.fn(), submitCancelProof }),
      finalizeUsage: vi.fn(),
      interactions: interactionObserver(),
      onError,
    });

    await worker.abortWithTicket({ assignmentId, reason: "owner unavailable" } as unknown as ExecutionAbortRequest);
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(
      assignmentId,
      expect.objectContaining({ name: "IncompleteCancellationProofError" }),
    ), { timeout: 2_000 });
    await worker.drain();

    expect(continueTicketCancellation).toHaveBeenCalledTimes(1);
    expect(submitCancelProof).not.toHaveBeenCalled();
  });

  it("routes an authorized surface answer through the active runtime broker", async () => {
    const assignmentId = "asg-worker-ticket-answer";
    const conversationId = "conversation-worker-ticket-answer";
    const envelope = {
      execution: "conversation",
      assignmentId,
      manifest: { tools: [], mcpServers: [], environment: {} },
      capabilities: [globalAuthorityCapability(assignmentId, conversationId)],
      permissionLease: {},
      resourceLease: {
        reservationId: "res-worker-ticket-answer",
        expiry: new Date(Date.now() + 60_000).toISOString(),
        budget: { maxTokens: 10_000, maxCalls: 10 },
      },
      work: {
        conversationId,
        runId: "run-worker-ticket-answer",
        controlContext: [],
        ownerEpoch: 1,
        baseRevision: 2,
        ingress: {
          kind: "first-party",
          surfacePrincipal: "surface:test",
          deviceId: "device-owner",
          ingressId: "ingress-worker-ticket-answer",
          receivedAt: new Date().toISOString(),
        },
        contentAssets: [],
        windowInput: { t: "full", windowEpoch: 3, messages: [] },
      },
    } as unknown as Extract<DispatchEnvelope, { execution: "conversation" }>;
    const prepared = {
      kind: "authorized" as const,
      ticketId: "ticket-interact",
      surfacePrincipal: "surface:test",
      decision: { kind: "allow-once" as const },
    };
    const ledger = {
      sealedBundleForRecovery: vi.fn(async () => ({
        kind: "not-sealed" as const,
      })),
      start: vi.fn(async () => ({ started: true })),
      prepareInteractionAnswerFromSurface: vi.fn(async () => prepared),
      closePendingInteractionsForRunEnd: vi.fn(async () => 0),
      pendingInteractionMirrorBatch: vi.fn(async () => undefined),
      hasPendingTicketCancellation: vi.fn(async () => false), hasPendingOwnerCancellation: vi.fn(async () => false),
      failExecution: vi.fn(async () => undefined),
      openExecutionScope: () => ({ close() {} }),
    } as unknown as ConversationAssignmentLedger;
    const confirmationBroker = {} as never;
    let observedSignal: AbortSignal | undefined;
    const run = vi.fn(async function* (
      _messages: unknown,
      options: { abortSignal?: AbortSignal },
    ) {
      observedSignal = options.abortSignal;
      await new Promise<void>((resolve) => {
        if (options.abortSignal?.aborted) resolve();
        else options.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return { agentResult: { reason: "aborted" } };
    });
    const answerInteractionWithTicket = vi.fn(async () => undefined);
    const interactions = {
      ...interactionObserver(),
      answerInteractionWithTicket,
    } as unknown as DurableConversationInteractionObserver;
    const worker = new ConversationAssignmentWorker({
      InProcessAssignmentSubmission,
      ledger,
      runtimeFactory: {
        create: vi.fn(async () => ({
          run,
          confirmationBroker,
          abort: vi.fn(() => true),
          executionProfile: () => ({ tools: [], mcpServers: [], providerIds: [] }),
          dispose: vi.fn(async () => undefined),
        })),
      } as unknown as RuntimeFactory,
      artifacts: {} as ArtifactStore,
      submissionFor: () => ({
        reportStarted: vi.fn(async () => undefined),
        mirrorInteractions: vi.fn(),
        submitBundle: vi.fn(),
        submitCancelProof: vi.fn(),
      }),
      finalizeUsage: vi.fn(async () => ({
        reportDigest: "sha256:usage",
        upToUsageSeq: 0,
      })),
      interactions,
    });

    worker.accept(envelope);
    await vi.waitFor(() => expect(observedSignal).toBeDefined());
    await expect(
      worker.answerInteractionWithTicket({
        assignmentId,
        requestId: "request-interact",
        ticketId: prepared.ticketId,
        surfacePrincipal: prepared.surfacePrincipal,
        decision: prepared.decision,
      }),
    ).resolves.toBeUndefined();
    // 答复端口冻结在 observer:worker 只是执行宿主,原样转交票据答复。
    expect(answerInteractionWithTicket).toHaveBeenCalledWith(
      expect.objectContaining({
        assignmentId,
        requestId: "request-interact",
        ticketId: prepared.ticketId,
        surfacePrincipal: prepared.surfacePrincipal,
      }),
    );

    expect(worker.abort(assignmentId, new Error("test complete"))).toBe(true);
    await worker.drain();
  });

  it("does not stop or redrive when the assignment won the terminal race", async () => {
    const conversationAssignmentForRecovery = vi.fn();
    const worker = new ConversationAssignmentWorker({
      InProcessAssignmentSubmission,
      ledger: {
        abortWithTicket: vi.fn(async () => ({ kind: "terminal" as const })),
        conversationAssignmentForRecovery,
        openExecutionScope: () => ({ close() {} }),
      } as unknown as ConversationAssignmentLedger,
      runtimeFactory: {} as RuntimeFactory,
      artifacts: {} as ArtifactStore,
      submissionFor: vi.fn(),
      finalizeUsage: vi.fn(),
      interactions: interactionObserver(),
    });

    await expect(worker.abortWithTicket({
      assignmentId: "asg-terminal-race",
      reason: "owner unavailable",
    } as unknown as ExecutionAbortRequest)).resolves.toBeUndefined();
    expect(conversationAssignmentForRecovery).not.toHaveBeenCalled();
  });

  it("retries transient sealed-bundle reads but surfaces corrupt durable state", async () => {
    const envelope = {
      execution: "conversation",
      assignmentId: "asg-worker-recovery-read",
      capabilities: [{} as AuthorityCapability],
    } as unknown as Extract<DispatchEnvelope, { execution: "conversation" }>;
    const bundle = { assignmentId: envelope.assignmentId } as SealedBundle;
    const transientLedger = {
      recoverableConversationAssignments: vi.fn(async () => [envelope]),
      recoverableConversationCancellations: vi.fn(async () => []),
      start: vi.fn(async () => ({ started: false })),
      sealedBundleForRecovery: vi.fn()
        .mockRejectedValueOnce(new Error("temporary read failure"))
        .mockResolvedValueOnce({ kind: "sealed", bundle }),
      acknowledge: vi.fn(async () => undefined),
      openExecutionScope: () => ({ close() {} }),
    } as unknown as ConversationAssignmentLedger;
    const submitBundle = vi.fn(async () => ({ committed: true as const, commitRevision: 9 }));
    const transientWorker = new ConversationAssignmentWorker({
      InProcessAssignmentSubmission,
      ledger: transientLedger,
      runtimeFactory: {} as RuntimeFactory,
      artifacts: {} as ArtifactStore,
      submissionFor: () => ({
        reportStarted: vi.fn(),
        mirrorInteractions: vi.fn(),
        submitBundle,
        submitCancelProof: vi.fn(),
      }),
      finalizeUsage: vi.fn(),
      interactions: interactionObserver(),
    });

    await transientWorker.recover();
    await transientWorker.drain();
    expect(submitBundle).toHaveBeenCalledOnce();

    const corruption = new AuthorityStorageError(
      "invalid-authority-record",
      "corrupt sealed record",
    );
    const onError = vi.fn();
    const corruptWorker = new ConversationAssignmentWorker({
      InProcessAssignmentSubmission,
      ledger: {
        recoverableConversationAssignments: vi.fn(async () => [envelope]),
        recoverableConversationCancellations: vi.fn(async () => []),
        start: vi.fn(async () => ({ started: false })),
        sealedBundleForRecovery: vi.fn(async () => { throw corruption; }),
        openExecutionScope: () => ({ close() {} }),
      } as unknown as ConversationAssignmentLedger,
      runtimeFactory: {} as RuntimeFactory,
      artifacts: {} as ArtifactStore,
      submissionFor: () => ({
        reportStarted: vi.fn(),
        mirrorInteractions: vi.fn(),
        submitBundle: vi.fn(),
        submitCancelProof: vi.fn(),
      }),
      finalizeUsage: vi.fn(),
      interactions: interactionObserver(),
      onError,
    });
    await corruptWorker.recover();
    await corruptWorker.drain();
    expect(onError).toHaveBeenCalledWith(envelope.assignmentId, corruption);
  });

  it("closes admission synchronously before draining active work", async () => {
    const start = vi.fn(async () => ({ started: true }));
    const onError = vi.fn();
    const worker = new ConversationAssignmentWorker({
      InProcessAssignmentSubmission,
      ledger: { start, openExecutionScope: () => ({ close() {} }) } as unknown as ConversationAssignmentLedger,
      runtimeFactory: {} as RuntimeFactory,
      artifacts: {} as ArtifactStore,
      submissionFor: () => ({
        reportStarted: vi.fn(),
        mirrorInteractions: vi.fn(),
        submitBundle: vi.fn(),
        submitCancelProof: vi.fn(),
      }),
      finalizeUsage: vi.fn(),
      interactions: interactionObserver(),
      onError,
    });
    const envelope = {
      execution: "conversation",
      assignmentId: "asg-after-close",
    } as unknown as DispatchEnvelope;
    worker.stopAccepting();
    worker.accept(envelope);
    await worker.drain();
    expect(start).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();

    worker.resumeAccepting();
    worker.accept(envelope);
    await worker.drain();
    expect(onError).toHaveBeenCalledOnce();
  });

  it.each(["none", "before-seal", "after-seal", "stream"] as const)("binds stream origin and preserves the seal boundary: %s", async (fault) => {
    const assignmentId = "asg-worker-turn-origin";
    const conversationId = "conversation-turn-origin";
    const turnOrigin = {
      channel: "channel-test",
      target: { channelId: "channel-test", to: "user-test" },
      triggeredBy: "message-test",
    };
    const envelope = {
      execution: "conversation",
      assignmentId,
      manifest: { tools: [], mcpServers: [], environment: {} },
      capabilities: [globalAuthorityCapability(assignmentId, conversationId)],
      permissionLease: {},
      resourceLease: {
        reservationId: "res-turn-origin",
        expiry: new Date(Date.now() + 60_000).toISOString(),
        budget: { maxTokens: 10_000, maxCalls: 10 },
      },
      work: {
        conversationId,
        runId: "run-turn-origin",
        controlContext: [],
        ownerEpoch: 2,
        baseRevision: 3,
        ingress: {
          kind: "channel",
          surfacePrincipal: "surface:test",
          ingressId: "ingress-turn-origin",
          receivedAt: new Date().toISOString(),
          replyTarget: { channelId: "channel-test", to: "user-test" },
          turnOrigin,
        },
        contentAssets: [],
        windowInput: { t: "full", windowEpoch: 4, messages: [] },
      },
    } as unknown as Extract<DispatchEnvelope, { execution: "conversation" }>;
    const yielded = { type: "text_delta", text: "hello" } as never;
    const event = {
      event: "agent:run_start",
      payload: { prompt: "hello" },
    } as never;
    const injectedStream = new StreamDigestChain(assignmentId);
    let kernelClosed = false;
    const final = vi.fn(
      async (
        _meta: StreamFrameMeta = {},
        _signal?: AbortSignal,
      ) => injectedStream.final(),
    );
    const createStream = vi.fn(async () => ({
      append: async (
        payload: Parameters<StreamDigestChain["append"]>[0],
        meta?: Parameters<StreamDigestChain["append"]>[1],
      ) => {
        if (fault === "stream" && payload.kind === "agent-yield") throw new Error("stream append failed");
        return injectedStream.append(payload, meta);
      },
      final,
      markTerminal: vi.fn(async () => undefined),
    }));
    const sealConversationBundle = vi.fn(async () => {
      if (fault !== "none") throw new Error(`seal fault: ${fault}`);
      return { assignmentId } as SealedBundle;
    });
    const failExecution = vi.fn(async () => fault === "after-seal" ? undefined : ({ reason: `seal fault: ${fault}` }));
    const onError = vi.fn();
    const submitBundle = vi.fn(async () => ({ committed: true, commitRevision: 10 }));
    const interactions = interactionObserver();
    const ledger = {
      sealedBundleForRecovery: vi.fn(async () => ({
        kind: "not-sealed" as const,
      })),
      start: vi.fn(async () => ({ started: true })),
      authorizeToolExecution: vi.fn(),
      closePendingInteractionsForRunEnd: vi.fn(async () => 0),
      pendingInteractionMirrorBatch: vi.fn(async () => undefined),
      hasPendingTicketCancellation: vi.fn(async () => false), hasPendingOwnerCancellation: vi.fn(async () => false),
      sealConversationBundle,
      failExecution,
      acknowledge: vi.fn(async () => undefined),
      openExecutionScope: () => ({ close() {} }),
    } as unknown as ConversationAssignmentLedger;
    const worker = new ConversationAssignmentWorker({
      InProcessAssignmentSubmission,
      ledger,
      runtimeFactory: {
        create: vi.fn(async () => ({
          executionProfile: () => ({ tools: [], mcpServers: [], providerIds: [] }),
          run: async function* (_messages: unknown, options: {
            onProtocolEvent: (event: never, meta: { lineage?: string }) => void;
          }) {
            try {
              await options.onProtocolEvent(event, {});
              yield yielded;
              return {
                agentResult: {
                  reason: "completed",
                  usage: { inputTokens: 1, totalInputTokens: 3, cacheReadTokens: 1, cacheWriteTokens: 1, outputTokens: 1 },
                },
                runRecord: { source: "interactive" },
              };
            } finally { kernelClosed = true; }
          },
          dispose: vi.fn(async () => undefined),
        })),
      } as unknown as RuntimeFactory,
      artifacts: {} as ArtifactStore,
      submissionFor: () => ({
        reportStarted: vi.fn(async () => undefined),
        mirrorInteractions: vi.fn(),
        submitBundle,
        submitCancelProof: vi.fn(),
      }),
      finalizeUsage: vi.fn(async () => {
        expect(kernelClosed).toBe(true);
        return { reportDigest: "sha256:usage", upToUsageSeq: 0 };
      }),
      interactions,
      createStream,
      onError,
    });
    worker.accept(envelope);
    await worker.drain();

    if (fault === "stream") {
      expect(kernelClosed).toBe(true);
      expect(sealConversationBundle).not.toHaveBeenCalled();
      expect(failExecution).toHaveBeenCalledWith(assignmentId, expect.objectContaining({ reason: "stream append failed" }));
      expect(onError).toHaveBeenCalledWith(assignmentId, expect.objectContaining({ message: "stream append failed" }));
      return;
    }
    const expected = new StreamDigestChain(assignmentId);
    expected.append({ kind: "agent-event", event }, { turnOrigin });
    expected.append({ kind: "agent-yield", yield: yielded }, { turnOrigin });
    expect(createStream).toHaveBeenCalledWith({
      assignmentId,
      ref: {
        execution: "conversation",
        conversationId: envelope.work.conversationId,
        runId: envelope.work.runId,
        ownerEpoch: envelope.work.ownerEpoch,
      },
    });
    expect(interactions.withBinding).toHaveBeenCalledWith(
      expect.objectContaining({ streamMeta: { turnOrigin } }),
      expect.any(Function),
    );
    expect(final).toHaveBeenCalledWith(
      { turnOrigin },
      expect.any(AbortSignal),
    );
    expect(sealConversationBundle).toHaveBeenCalledWith(
      assignmentId,
      expect.objectContaining({ streamFinal: expected.final(), usage: { inputTokens: 3, outputTokens: 1, toolCalls: 0 } }),
    );
    if (fault === "none") {
      expect(failExecution).not.toHaveBeenCalled();
      expect(submitBundle).toHaveBeenCalledOnce();
      expect(onError).not.toHaveBeenCalled();
    } else {
      expect(failExecution).toHaveBeenCalledWith(assignmentId, { reason: `seal fault: ${fault}`, usageFinal: { reportDigest: "sha256:usage", upToUsageSeq: 0 } });
      expect(submitBundle).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledWith(assignmentId, expect.objectContaining({ message: `seal fault: ${fault}` }));
      expect((await createStream.mock.results[0]!.value).markTerminal).toHaveBeenCalledTimes(fault === "before-seal" ? 1 : 0);
    }
  });

  it("keeps channel source fidelity internally while projecting v1 stream events and runRecord for unnegotiated legacy anchors", async () => {
    for (const scenario of ["legacy-channel", "legacy-user", "v2-channel"] as const) {
      const assignmentId = `asg-${scenario}`;
      const conversationId = `conv-${scenario}`;
      const isV2 = scenario === "v2-channel";
      const isUser = scenario === "legacy-user";
      const userMessage = isUser
        ? {
            role: "user" as const,
            content: [{ type: "text" as const, text: "hello v1 user" }],
            inputIdentity: { id: "id-user-1", source: { kind: "user" as const } },
          }
        : {
            role: "user" as const,
            content: [{ type: "text" as const, text: "hello feishu" }],
            ...(isV2
              ? { inputIdentity: { id: "ing-ch-v2", source: { kind: "channel" as const, channelId: "feishu" } } }
              : {}),
          };
      const turnOrigin = isV2
        ? {
            channel: "feishu",
            target: { channelId: "feishu", to: "u1" },
            messageIdentity: { id: "ing-ch-v2", source: { kind: "channel" as const, channelId: "feishu" } },
          }
        : isUser
          ? { channel: "cli" }
          : { channel: "feishu", target: { channelId: "feishu", to: "u1" }, triggeredBy: "m1" };
      const ingress = isUser
        ? {
            kind: "first-party" as const,
            surfacePrincipal: "cli:local",
            ingressId: "ing-u1",
            receivedAt: new Date().toISOString(),
            turnOrigin,
          }
        : {
            kind: "channel" as const,
            surfacePrincipal: "channel:feishu:u1",
            ingressId: isV2 ? "ing-ch-v2" : "ing-ch-v1",
            receivedAt: new Date().toISOString(),
            responder: { channelId: "feishu", platformSubject: "u1" },
            replyTarget: { channelId: "feishu", to: "u1" },
            turnOrigin,
          };
      const envelope = {
        execution: "conversation",
        assignmentId,
        manifest: {
          tools: isV2 ? ["skill_read"] : ["load_skill", "read"],
          mcpServers: [],
          environment: {},
        },
        capabilities: [globalAuthorityCapability(assignmentId, conversationId)],
        permissionLease: {},
        resourceLease: { reservationId: `res-${scenario}`, budget: { maxTokens: 10_000, maxCalls: 10 } },
        work: {
          conversationId,
          runId: `run-${scenario}`,
          controlContext: [],
          ownerEpoch: 1,
          baseRevision: 1,
          ingress,
          contentAssets: [],
          windowInput: { t: "full", windowEpoch: 1, messages: [userMessage] },
        },
      } as unknown as Extract<DispatchEnvelope, { execution: "conversation" }>;

      let runtimeMessages: unknown[] = [];
      const appendedFrames: Array<{ payload: unknown; meta?: StreamFrameMeta }> = [];
      const streamChain = new StreamDigestChain(assignmentId);
      const sealedBundles: Array<{ runRecord?: { messages?: Array<{ inputIdentity?: unknown }> } }> = [];
      const submitBundle = vi.fn(async () => ({ committed: true, commitRevision: 2 }));
      const worker = new ConversationAssignmentWorker({
        InProcessAssignmentSubmission,
        ledger: {
          sealedBundleForRecovery: vi.fn(async () => ({ kind: "not-sealed" as const })),
          start: vi.fn(async () => ({ started: true })),
          authorizeToolExecution: vi.fn(),
          closePendingInteractionsForRunEnd: vi.fn(async () => 0),
          pendingInteractionMirrorBatch: vi.fn(async () => undefined),
          hasPendingTicketCancellation: vi.fn(async () => false),
          hasPendingOwnerCancellation: vi.fn(async () => false),
          sealConversationBundle: vi.fn(async (_id, input) => {
            sealedBundles.push(input);
            return { assignmentId, body: input } as unknown as SealedBundle;
          }),
          failExecution: vi.fn(async () => undefined),
          acknowledge: vi.fn(async () => undefined),
          openExecutionScope: () => ({ close() {} }),
        } as unknown as ConversationAssignmentLedger,
        runtimeFactory: {
          create: vi.fn(async (_id, environment) => ({
            executionProfile: () => environment?.executionProfile ?? { tools: [], mcpServers: [], providerIds: [] },
            run: async function* (
              msgs: Array<{ inputIdentity?: unknown }>,
              options: { onProtocolEvent: (event: never, meta: { lineage?: string }) => Promise<void> },
            ) {
              runtimeMessages = msgs;
              await options.onProtocolEvent(
                {
                  event: "agent:input_received",
                  payload: {
                    inputs: msgs.map((m) => ({
                      text: "msg",
                      ...(m.inputIdentity ? { identity: m.inputIdentity } : {}),
                    })),
                  },
                } as never,
                {},
              );
              return {
                agentResult: { reason: "completed", usage: { inputTokens: 1, outputTokens: 1 } },
                runRecord: {
                  type: "run",
                  runId: `run-${scenario}`,
                  runIndex: 1,
                  timestamp: new Date().toISOString(),
                  messages: [...msgs, { role: "assistant", content: [{ type: "text", text: "ok" }] }],
                },
              };
            },
            dispose: vi.fn(async () => undefined),
          })),
        } as unknown as RuntimeFactory,
        artifacts: {} as ArtifactStore,
        submissionFor: () => ({
          reportStarted: vi.fn(async () => undefined),
          mirrorInteractions: vi.fn(),
          submitBundle,
          submitCancelProof: vi.fn(),
        }),
        finalizeUsage: vi.fn(async () => ({ reportDigest: "sha256:usage", upToUsageSeq: 0 })),
        interactions: interactionObserver(),
        createStream: vi.fn(async () => ({
          append: async (payload: Parameters<StreamDigestChain["append"]>[0], meta?: StreamFrameMeta) => {
            appendedFrames.push({ payload, meta });
            return streamChain.append(payload, meta);
          },
          final: async (meta?: StreamFrameMeta) => streamChain.final(meta),
          markTerminal: vi.fn(async () => undefined),
        })),
      });

      worker.accept(envelope);
      await worker.drain();

      const runtimeIdentity = (runtimeMessages[0] as { inputIdentity?: { source?: { kind: string } } }).inputIdentity;
      if (isUser) {
        expect(runtimeIdentity?.source?.kind).toBe("user");
      } else {
        expect(runtimeIdentity?.source?.kind).toBe("channel");
      }
      const inputEvent = appendedFrames.find(
        (f) => (f.payload as { kind?: string; event?: { event?: string } }).event?.event === "agent:input_received",
      ) as {
        payload: { event: { payload: { inputs: Array<{ text: string; identity?: { source?: { kind: string } } }> } } };
        meta?: StreamFrameMeta;
      };
      const sealedIdentity = sealedBundles[0]?.runRecord?.messages?.[0]?.inputIdentity as
        | { source?: { kind: string } }
        | undefined;
      if (scenario === "legacy-channel") {
        expect(inputEvent.payload.event.payload.inputs[0]?.identity).toBeUndefined();
        expect(inputEvent.meta?.turnOrigin?.messageIdentity).toBeUndefined();
        expect(sealedIdentity).toBeUndefined();
      } else if (scenario === "legacy-user") {
        expect(inputEvent.payload.event.payload.inputs[0]?.identity?.source?.kind).toBe("user");
        expect(sealedIdentity?.source?.kind).toBe("user");
      } else {
        expect(inputEvent.payload.event.payload.inputs[0]?.identity?.source?.kind).toBe("channel");
        expect(inputEvent.meta?.turnOrigin?.messageIdentity?.source?.kind).toBe("channel");
        expect(sealedIdentity?.source?.kind).toBe("channel");
      }
      expect(submitBundle).toHaveBeenCalledOnce();
    }
  });

  it("clamps modelCallResourceMeter and resourceReservation deadlines to resourceLease.expiry", async () => {
    for (const mode of ["cap-later-than-lease", "cap-earlier-than-lease"] as const) {
      const now = Date.now();
      const capExpiry = new Date(now + (mode === "cap-later-than-lease" ? 24 * 60 * 60_000 : 10 * 60_000)).toISOString();
      const leaseExpiry = new Date(now + 30 * 60_000).toISOString();
      const expectedDeadline = mode === "cap-later-than-lease" ? leaseExpiry : capExpiry;
      const assignmentId = `asg-deadline-${mode}`;
      const conversationId = `conv-deadline-${mode}`;
      const capability = {
        ...globalAuthorityCapability(assignmentId, conversationId),
        expiry: capExpiry,
      };
      const envelope = {
        execution: "conversation",
        assignmentId,
        manifest: { tools: ["skill_read"], mcpServers: [], environment: {} },
        capabilities: [capability],
        permissionLease: {},
        resourceLease: {
          reservationId: `res-${mode}`,
          expiry: leaseExpiry,
          budget: { maxTokens: 10_000, maxCalls: 10 },
        },
        work: {
          conversationId,
          runId: `run-${mode}`,
          controlContext: [],
          ownerEpoch: 1,
          baseRevision: 1,
          ingress: {
            kind: "first-party" as const,
            surfacePrincipal: "cli:local",
            ingressId: `ing-${mode}`,
            receivedAt: new Date(now).toISOString(),
            turnOrigin: { channel: "cli" },
          },
          contentAssets: [],
          windowInput: {
            t: "full" as const,
            windowEpoch: 1,
            messages: [
              {
                role: "user" as const,
                content: [{ type: "text" as const, text: "hello" }],
                inputIdentity: { id: `id-${mode}`, source: { kind: "user" as const } },
              },
            ],
          },
        },
      } as unknown as Extract<DispatchEnvelope, { execution: "conversation" }>;

      const reserveUsage = vi.fn(async () => undefined);
      const consume = vi.fn(async () => undefined);
      let subCallContextDeadline: string | undefined;
      const streamChain = new StreamDigestChain(assignmentId);
      const submitBundle = vi.fn(async () => ({ committed: true, commitRevision: 2 }));

      const worker = new ConversationAssignmentWorker({
        InProcessAssignmentSubmission,
        ledger: {
          sealedBundleForRecovery: vi.fn(async () => ({ kind: "not-sealed" as const })),
          start: vi.fn(async () => ({ started: true })),
          authorizeToolExecution: vi.fn(),
          closePendingInteractionsForRunEnd: vi.fn(async () => 0),
          pendingInteractionMirrorBatch: vi.fn(async () => undefined),
          hasPendingTicketCancellation: vi.fn(async () => false),
          hasPendingOwnerCancellation: vi.fn(async () => false),
          sealConversationBundle: vi.fn(async (_id, input) => ({ assignmentId, body: input } as unknown as SealedBundle)),
          failExecution: vi.fn(async () => undefined),
          acknowledge: vi.fn(async () => undefined),
          openExecutionScope: () => ({ close() {} }),
        } as unknown as ConversationAssignmentLedger,
        runtimeFactory: {
          create: vi.fn(async (_id, environment) => ({
            executionProfile: () => environment?.executionProfile ?? { tools: [], mcpServers: [], providerIds: [] },
            run: async function* (
              msgs: unknown[],
              options: {
                modelCallResourceMeter: {
                  reserve: (input: { callIndex: number; tokenUpperBound: number }) => Promise<{ usageId: string }>;
                  consume: (input: { usageId: string; tokens: number }) => Promise<void>;
                };
                resourceReservation: {
                  contextFor: (requestId: string) => { deadlineAt: string };
                };
              },
            ) {
              const reserved = await options.modelCallResourceMeter.reserve({ callIndex: 1, tokenUpperBound: 100 });
              await options.modelCallResourceMeter.consume({ usageId: reserved.usageId, tokens: 42 });
              subCallContextDeadline = options.resourceReservation.contextFor("sub-call").deadlineAt;
              return {
                agentResult: { reason: "completed", usage: { inputTokens: 20, outputTokens: 22 } },
                runRecord: {
                  type: "run",
                  runId: `run-${mode}`,
                  runIndex: 1,
                  timestamp: new Date(now).toISOString(),
                  messages: [...msgs, { role: "assistant", content: [{ type: "text", text: "ok" }] }],
                },
              };
            },
            dispose: vi.fn(async () => undefined),
          })),
        } as unknown as RuntimeFactory,
        artifacts: {} as ArtifactStore,
        submissionFor: () => ({
          reportStarted: vi.fn(async () => undefined),
          mirrorInteractions: vi.fn(),
          submitBundle,
          submitCancelProof: vi.fn(),
        }),
        finalizeUsage: vi.fn(async () => ({ reportDigest: "sha256:usage", upToUsageSeq: 1 })),
        resources: {
          reserveUsage,
          consume,
        } as never,
        interactions: interactionObserver(),
        createStream: vi.fn(async () => ({
          append: async (payload: Parameters<StreamDigestChain["append"]>[0], meta?: StreamFrameMeta) =>
            streamChain.append(payload, meta),
          final: async (meta?: StreamFrameMeta) => streamChain.final(meta),
          markTerminal: vi.fn(async () => undefined),
        })),
      });

      worker.accept(envelope);
      await worker.drain();

      expect(submitBundle).toHaveBeenCalledOnce();
      expect(reserveUsage).toHaveBeenCalledWith(
        envelope.resourceLease,
        { usageId: `usage:${assignmentId}:model:1`, tokens: 100, calls: 1 },
        expect.objectContaining({ deadlineAt: expectedDeadline }),
      );
      expect(consume).toHaveBeenCalledWith(
        envelope.resourceLease,
        { usageId: `usage:${assignmentId}:model:1`, tokens: 42, calls: 1 },
        expect.objectContaining({ deadlineAt: expectedDeadline }),
      );
      expect(subCallContextDeadline).toBe(expectedDeadline);
    }
  });
});
