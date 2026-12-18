import path from "node:path";
import {
  FileArtifactStore,
  FileAuthorityCommitLog,
  ResourceGovernorIndexStore,
} from "@zhixing-ai/core/authority";
import type {
  AssignmentResourceLease,
  GovernorRecord,
  AuthorityCapability,
  AuthorityCallContext,
  Signature,
  UsageReport,
} from "@zhixing-ai/core/contracts";
import { ImmediateRootReplayTerminalError } from "@zhixing-ai/core/contracts";
import {
  createSignedConversationEnvelope,
  dispatchEnvelopeArtifact,
  dispatchEnvelopeDigest,
  permissionSnapshotLeaseDigest,
  protocolDigest,
  ResourceAdmissionDeferredError,
  validateSystemJobResourceLease,
  type ProtocolSigner,
} from "@zhixing-ai/core/protocol";
import { createTempDir } from "@zhixing-ai/test-utils";
import { describe, expect, it, vi } from "vitest";
import {
  AnchorResourceGovernor,
  assignmentReservationId,
  ResourceAdmissionExpiredError,
} from "../resource-governor.js";
import {
  DURABLE_IO_TEST_TIMEOUT_MS,
  trackAuthorityLog,
} from "./durable-io-test-support.js";

const NOW = "2026-07-20T00:00:00.000Z";

const signer: ProtocolSigner = {
  sign(schemaId, version, payload): Signature {
    return {
      alg: "test-sha256",
      keyId: "executor-1",
      sig: protocolDigest(schemaId, version, payload),
    };
  },
};

const verifier = {
  verify(schemaId: string, version: number, payload: unknown, signature: Signature) {
    expect(signature).toEqual(signer.sign(schemaId, version, payload));
  },
};

const hostContext: AuthorityCallContext = {
  principal: { kind: "host", component: "test-resource-governor" },
  requestId: "request-1",
  deadlineAt: "2026-07-20T00:05:00.000Z",
};

describe("AnchorResourceGovernor", { timeout: DURABLE_IO_TEST_TIMEOUT_MS }, () => {
  it("reports expired activation candidates as recoverable without accepting a forged lease", async () => {
    let monotonic = 0;
    const fixture = await createHarness(() => NOW, 15 * 60_000, () => monotonic);
    const origin = { admissionClass: "interactive", entry: "conversation-input" } as const;
    await fixture.governor.enqueueRoot(assignmentReservationId("candidate-expired"),
      { kind: "run", id: "candidate-run", attempt: 1 }, origin, hostContext);
    const lease = await fixture.governor.prepareAssignmentRoot({
      assignmentId: "candidate-expired", executorId: "executor-1",
      workload: { kind: "run", id: "candidate-run", attempt: 1 },
      scopeBinding: { kind: "conversation", conversationId: "conversation-1", ownerEpoch: 1 },
      budget: { maxCalls: 1 },
    }, origin, hostContext);
    expect(() => fixture.governor.prepareActivation({ ...lease, budget: { maxCalls: 999 } })).toThrow();
    monotonic = 6000;
    expect(() => fixture.governor.prepareActivation(lease)).toThrow(expect.objectContaining({
      name: "ResourceCandidateStaleError", reason: "expired",
    }));
    expect((await fixture.governor.snapshot()).queued.has(lease.reservationId)).toBe(true);
  });
  it("tombstones a terminal workload before any late reservation can queue", async () => {
    const fixture = await createHarness();
    await fixture.governor.coordinate(async () => {
      await fixture.log.append(fixture.governor.prepareQueuedTerminal({
        workload: { kind: "run", id: "run-cancelled", attempt: 1 },
        reason: "cancelled",
      }));
    });
    await expect(fixture.governor.enqueueRoot(
      assignmentReservationId("assignment-late"),
      { kind: "run", id: "run-cancelled", attempt: 1 },
      { admissionClass: "interactive", entry: "conversation-input" },
      hostContext,
    )).rejects.toBeInstanceOf(ImmediateRootReplayTerminalError);
  });

  it("does not let a dormant durable assignment block an unrelated live request across restart", async () => {
    const fixture = await createHarness();
    const dormant = assignmentReservationId("dormant-assignment");
    await fixture.governor.enqueueRoot(dormant,
      { kind: "run", id: "blocked-run", attempt: 1 },
      { admissionClass: "interactive", entry: "conversation-input" }, hostContext);
    const workload = { kind: "control", id: "ready-control", attempt: 1 } as const;
    const origin = { admissionClass: "interactive", entry: "environment-control" } as const;
    const lease = await fixture.governor.acquireRoot(workload, { maxCalls: 1 }, origin, hostContext);
    expect((await fixture.governor.snapshot()).queued.has(dormant)).toBe(true);
    const restarted = fixture.restart();
    await expect(restarted.acquireRoot(workload, { maxCalls: 1 }, origin, hostContext)).resolves.toEqual(lease);
    const resumed = await restarted.prepareAssignmentRoot({
      assignmentId: "dormant-assignment", executorId: "executor-1",
      workload: { kind: "run", id: "blocked-run", attempt: 1 },
      scopeBinding: { kind: "conversation", conversationId: "blocked-conversation", ownerEpoch: 1 },
      budget: { maxCalls: 1 },
    }, { admissionClass: "interactive", entry: "conversation-input" }, hostContext);
    expect(resumed.reservationId).toBe(dormant);
  });

  it("keeps candidate signing side-effect free and atomically rechecks activation", async () => {
    const fixture = await createHarness();
    const reservationId = assignmentReservationId("assignment-1");
    await fixture.governor.enqueueRoot(
      reservationId,
      { kind: "run", id: "run-1", attempt: 1 },
      { admissionClass: "interactive", entry: "conversation-input" },
      hostContext,
    );
    const before = await fixture.log.readAll();
    const lease = await fixture.governor.prepareAssignmentRoot({
      assignmentId: "assignment-1",
      executorId: "executor-1",
      workload: { kind: "run", id: "run-1", attempt: 1 },
      scopeBinding: {
        kind: "conversation",
        conversationId: "conversation-1",
        ownerEpoch: 1,
      },
      budget: { maxCalls: 2, maxTokens: 100 },
    }, { admissionClass: "interactive", entry: "conversation-input" }, hostContext);
    expect(await fixture.log.readAll()).toHaveLength(before.length);
    await expect(fixture.governor.prepareAssignmentRoot({
      assignmentId: "assignment-1",
      executorId: "executor-1",
      workload: { kind: "run", id: "run-1", attempt: 1 },
      scopeBinding: {
        kind: "conversation",
        conversationId: "conversation-1",
        ownerEpoch: 1,
      },
      budget: { maxCalls: 2, maxTokens: 100 },
    }, { admissionClass: "interactive", entry: "conversation-input" }, hostContext))
      .resolves.toEqual(lease);
    await expect(fixture.governor.prepareAssignmentRoot({
      assignmentId: "assignment-1",
      executorId: "executor-1",
      workload: { kind: "run", id: "run-1", attempt: 1 },
      scopeBinding: {
        kind: "conversation",
        conversationId: "conversation-1",
        ownerEpoch: 1,
      },
      budget: { maxCalls: 3, maxTokens: 100 },
    }, { admissionClass: "interactive", entry: "conversation-input" }, hostContext))
      .rejects.toThrow("changed its frozen request");

    const restarted = new AnchorResourceGovernor({
      log: fixture.log,
      signer,
      verifier,
      guard: allowAll,
      anchorEpoch: 1,
      localExecutorId: "executor-1",
      reporterKeyFor: () => "executor-1",
      clock: () => NOW,
    });
    await expect(restarted.prepareAssignmentRoot({
      assignmentId: "assignment-1",
      executorId: "executor-1",
      workload: { kind: "run", id: "run-1", attempt: 1 },
      scopeBinding: {
        kind: "conversation",
        conversationId: "conversation-1",
        ownerEpoch: 1,
      },
      budget: { maxCalls: 2, maxTokens: 100 },
    }, { admissionClass: "interactive", entry: "conversation-input" }, hostContext))
      .resolves.toEqual(lease);

    await fixture.governor.coordinate(async () => {
      const records = fixture.governor.prepareActivation(lease);
      fixture.governor.assertActivationRecords({ lease, records });
      await fixture.log.append(records);
    });
    expect((await fixture.governor.snapshot()).reservations.get(reservationId)?.state)
      .toBe("active");
    await expect(restarted.prepareAssignmentRoot({
      assignmentId: "assignment-1",
      executorId: "executor-1",
      workload: { kind: "run", id: "run-1", attempt: 1 },
      scopeBinding: {
        kind: "conversation",
        conversationId: "conversation-1",
        ownerEpoch: 1,
      },
      budget: { maxCalls: 2, maxTokens: 100 },
    }, { admissionClass: "interactive", entry: "conversation-input" }, hostContext))
      .resolves.toEqual(lease);
    await expect(restarted.prepareAssignmentRoot({
      assignmentId: "assignment-1",
      executorId: "executor-1",
      workload: { kind: "run", id: "run-1", attempt: 1 },
      scopeBinding: {
        kind: "conversation",
        conversationId: "conversation-1",
        ownerEpoch: 1,
      },
      budget: { maxCalls: 3, maxTokens: 100 },
    }, { admissionClass: "interactive", entry: "conversation-input" }, hostContext))
      .rejects.toThrow("changed its frozen request");
  });

  it("waits fairly across assignment and system-job candidates without failing queued work", async () => {
    const fixture = await createHarness();
    const interactive = { admissionClass: "interactive", entry: "conversation-input" } as const;
    const scheduler = { admissionClass: "scheduler", entry: "schedule-trigger" } as const;
    const expiredContext = { ...hostContext, deadlineAt: NOW };
    const firstAssignment = assignmentReservationId("assignment-wait-1");
    await fixture.governor.enqueueRoot(
      firstAssignment,
      { kind: "run", id: "run-wait-1", attempt: 1 },
      interactive,
      hostContext,
    );
    await fixture.governor.prepareAssignmentRoot({
      assignmentId: "assignment-wait-1",
      executorId: "executor-1",
      workload: { kind: "run", id: "run-wait-1", attempt: 1 },
      scopeBinding: { kind: "conversation", conversationId: "conversation-1", ownerEpoch: 1 },
      budget: { maxCalls: 1 },
    }, interactive, hostContext);

    const secondAssignment = assignmentReservationId("assignment-wait-2");
    await fixture.governor.enqueueRoot(
      secondAssignment,
      { kind: "run", id: "run-wait-2", attempt: 1 },
      interactive,
      hostContext,
    );
    await expect(fixture.governor.prepareAssignmentRoot({
      assignmentId: "assignment-wait-2",
      executorId: "executor-1",
      workload: { kind: "run", id: "run-wait-2", attempt: 1 },
      scopeBinding: { kind: "conversation", conversationId: "conversation-1", ownerEpoch: 1 },
      budget: { maxCalls: 1 },
    }, interactive, expiredContext)).rejects.toBeInstanceOf(ResourceAdmissionDeferredError);
    expect((await fixture.governor.snapshot()).queued.has(secondAssignment)).toBe(true);

    const firstSystem = systemReservationIdForTest("system-wait-1", 1);
    await fixture.governor.enqueueRoot(
      firstSystem,
      { kind: "job", id: "system-wait-1", attempt: 1 },
      scheduler,
      hostContext,
    );
    await expect(fixture.governor.prepareSystemJobRoot({
      workload: { kind: "job", id: "system-wait-1", attempt: 1 },
      scopeBinding: { kind: "job", taskId: "task-1", anchorEpoch: 1 },
      budget: { maxCalls: 1 },
    }, scheduler, hostContext)).resolves.toMatchObject({ reservationId: firstSystem });

    const secondSystem = systemReservationIdForTest("system-wait-2", 1);
    await fixture.governor.enqueueRoot(
      secondSystem,
      { kind: "job", id: "system-wait-2", attempt: 1 },
      scheduler,
      hostContext,
    );
    await expect(fixture.governor.prepareSystemJobRoot({
      workload: { kind: "job", id: "system-wait-2", attempt: 1 },
      scopeBinding: { kind: "job", taskId: "task-1", anchorEpoch: 1 },
      budget: { maxCalls: 1 },
    }, scheduler, expiredContext)).rejects.toBeInstanceOf(ResourceAdmissionDeferredError);
    expect((await fixture.governor.snapshot()).queued.has(secondSystem)).toBe(true);
  });

  it("rejects every non-scheduler system-job origin before signing or queuing", async () => {
    const fixture = await createHarness();
    const request = {
      workload: { kind: "job" as const, id: "system-origin", attempt: 1 },
      scopeBinding: { kind: "job" as const, taskId: "task-1", anchorEpoch: 1 },
      budget: { maxCalls: 1 },
    };
    for (const origin of [
      { admissionClass: "interactive", entry: "conversation-input" },
      { admissionClass: "advancement", entry: "advancement-control" },
      { admissionClass: "orchestration", entry: "orchestration" },
    ] as const) {
      await expect(fixture.governor.prepareSystemJobRoot(
        request,
        origin as never,
        hostContext,
      )).rejects.toThrow("scheduler admission");
    }
    expect(await fixture.log.readAll()).toHaveLength(0);

    const origin = { admissionClass: "scheduler", entry: "schedule-trigger" } as const;
    await fixture.governor.enqueueRoot(
      systemReservationIdForTest(request.workload.id, request.workload.attempt),
      request.workload,
      origin,
      hostContext,
    );
    const lease = await fixture.governor.prepareSystemJobRoot(request, origin, hostContext);
    expect(validateSystemJobResourceLease(lease, verifier)).toEqual(lease);
  });

  it("activates control roots without a candidate window and replays the durable result", async () => {
    let monotonicNow = 0;
    const fixture = await createHarness(
      () => NOW,
      15 * 60_000,
      () => {
        monotonicNow += 10_000;
        return monotonicNow;
      },
    );
    const workload = { kind: "control", id: "control-atomic", attempt: 1 } as const;
    const origin = { admissionClass: "advancement", entry: "advancement-control" } as const;
    const lease = await fixture.governor.acquireRoot(
      workload,
      { maxCalls: 1 },
      origin,
      hostContext,
    );
    const recordCount = (await fixture.log.readAll()).length;
    await expect(fixture.restart().acquireRoot(
      workload,
      { maxCalls: 1 },
      origin,
      hostContext,
    )).resolves.toEqual(lease);
    expect(await fixture.log.readAll()).toHaveLength(recordCount);
    await expect(fixture.governor.inspectImmediateRoot(workload)).resolves.toEqual({
      kind: "reservation",
      state: "active",
      lease,
    });
    await fixture.governor.settle(lease, hostContext);
    await fixture.governor.release(lease, hostContext);
    await expect(fixture.restart().inspectImmediateRoot(workload)).resolves.toEqual({
      kind: "reservation",
      state: "released",
      lease,
    });
    await expect(fixture.restart().acquireRoot(
      workload,
      { maxCalls: 1 },
      origin,
      hostContext,
    )).rejects.toBeInstanceOf(ImmediateRootReplayTerminalError);
  });

  it("queues and reserves an immediately admissible control root in one frame", async () => {
    const fixture = await createHarness();
    const workload = { kind: "control", id: "control-one-frame", attempt: 1 } as const;
    const before = (await fixture.log.readAll()).length;
    const lease = await fixture.governor.acquireRoot(
      workload,
      { maxCalls: 1 },
      { admissionClass: "advancement", entry: "advancement-control" },
      hostContext,
    );
    const envelopes = await fixture.log.readAll();
    expect(envelopes).toHaveLength(before + 1);
    expect(envelopes.at(-1)!.entries.map((entry) => (entry.body as { t: string }).t)).toEqual(["queued", "reserve"]);
    const snapshot = await fixture.restart().snapshot();
    expect(snapshot.reservations.get(lease.reservationId)?.state).toBe("active");
    expect(snapshot.queued.has(lease.reservationId)).toBe(false);
  });

  it("only queues a control root while its admission class is held by another candidate, then follows the original path", async () => {
    const fixture = await createHarness();
    const interactive = { admissionClass: "interactive", entry: "conversation-input" } as const;
    // 同类别里一个已准备、尚未激活的分派候选占住公平窗口
    await fixture.governor.enqueueRoot(
      assignmentReservationId("assignment-holds-class"),
      { kind: "run", id: "run-holds-class", attempt: 1 },
      interactive,
      hostContext,
    );
    await fixture.governor.prepareAssignmentRoot({
      assignmentId: "assignment-holds-class",
      executorId: "executor-1",
      workload: { kind: "run", id: "run-holds-class", attempt: 1 },
      scopeBinding: { kind: "conversation", conversationId: "conversation-1", ownerEpoch: 1 },
      budget: { maxCalls: 1 },
    }, interactive, hostContext);
    const workload = { kind: "control", id: "control-behind-candidate", attempt: 1 } as const;
    const shortContext = { ...hostContext, deadlineAt: new Date(Date.parse(NOW) + 300).toISOString() };
    const before = (await fixture.log.readAll()).length;
    await expect(fixture.governor.acquireRoot(workload, { maxCalls: 1 }, interactive, shortContext))
      .rejects.toBeInstanceOf(ResourceAdmissionExpiredError);
    const types = (await fixture.log.readAll()).slice(before)
      .map((envelope) => envelope.entries.map((entry) => (entry.body as { t: string }).t));
    // 没有被立即授予：先只写排队，等到截止由原路径出队，从未写入预留
    expect(types[0]).toEqual(["queued"]);
    expect(types.flat()).not.toContain("reserve");
    expect(types.flat()).toContain("dequeue");
  });

  it("treats a coordination preparation hint only as preparation: the same governor decides identically with correct, stale, malformed or no hint", async () => {
    const fixture = await createHarness();
    const interactive = { admissionClass: "interactive", entry: "conversation-input" } as const;
    const workload = { kind: "run", id: "run-hinted", attempt: 1 } as const;
    await fixture.governor.enqueueRoot(assignmentReservationId("assignment-hinted"), workload, interactive, hostContext);
    const lease = await fixture.governor.prepareAssignmentRoot({
      assignmentId: "assignment-hinted", executorId: "executor-1", workload,
      scopeBinding: { kind: "conversation", conversationId: "conversation-1", ownerEpoch: 1 },
      budget: { maxCalls: 1 },
    }, interactive, hostContext);
    const hints = {
      none: undefined,
      correct: { prepare: [{ reservationId: lease.reservationId, workload }] },
      stale: { prepare: [{ reservationId: assignmentReservationId("assignment-never-existed"), workload: { kind: "run", id: "run-never-existed", attempt: 1 } as const }] },
      malformed: { prepare: [{ reservationId: lease.reservationId, workload: { ...workload, attempt: 0 } }] },
    };
    const decided: Record<string, unknown> = {};
    for (const [name, hint] of Object.entries(hints)) {
      // 另一写者在同类别后面排入一条无关预留：日志头被外来信封推进，下一次协调换新会话、从空工作集开始；当前候选仍在前，判定不受影响
      await fixture.log.append([{ stream: "governor", body: { t: "queued", reservationId: assignmentReservationId(`assignment-behind-${name}`),
        admissionClass: "interactive", workload: { kind: "run", id: `run-behind-${name}`, attempt: 1 } } }]);
      // 生产协调路径：同一治理实例在协调内做同步激活判定（会话缺键时由协调补齐重做）
      decided[name] = await fixture.governor.coordinate(async () => fixture.governor.prepareActivation(lease), hint);
    }
    // 提示正确、过时、形状不合或没有提示，同一实例的激活判定产出完全相同的记录；过时/不合的提示下实际键照原路径装入
    expect(decided.correct).toEqual(decided.none);
    expect(decided.stale).toEqual(decided.none);
    expect(decided.malformed).toEqual(decided.none);
    expect((decided.none as readonly unknown[]).length).toBeGreaterThan(0);
  });

  it("charges a measured control correction once without exceeding the original hard grant", async () => {
    const { governor, restart } = await createHarness();
    const lease = await governor.acquireRoot(
      { kind: "control", id: "control-correction", attempt: 1 },
      { maxCalls: 1, maxTokens: 10 },
      { admissionClass: "advancement", entry: "advancement-control" },
      hostContext,
    );
    const hold = { usageId: "control-correction-1", calls: 1, tokens: 5 };
    await governor.reserveUsage(lease, hold, hostContext);
    await expect(governor.consume(lease, { ...hold, tokens: 8 }, hostContext)).rejects.toThrow();
    await expect(governor.consume(lease, { ...hold, tokens: 11,
      modelUsage: { inputTokens: 9, outputTokens: 2 } }, hostContext)).rejects.toThrow();
    const bill = { ...hold, tokens: 8, modelUsage: { inputTokens: 6, outputTokens: 2, cacheReadTokens: 3 } };
    await governor.consume(lease, bill, hostContext);
    const peer = restart();
    await peer.consume(lease, bill, hostContext);
    expect((await peer.snapshot()).usages.get(hold.usageId)?.usage).toMatchObject({ tokens: 8, calls: 1 });
    await peer.settleAndRelease(lease, hostContext);
  });

  it("conservatively consumes unfinished metered usage when settling a control root", async () => {
    const fixture = await createHarness();
    const workload = { kind: "control", id: "control-unfinished-usage", attempt: 1 } as const;
    const lease = await fixture.governor.acquireRoot(
      workload,
      { maxCalls: 1, maxTokens: 100 },
      { admissionClass: "advancement", entry: "advancement-control" },
      hostContext,
    );
    await fixture.governor.reserveUsage(
      lease,
      { usageId: "usage:control-unfinished-usage:1", calls: 1, tokens: 100 },
      hostContext,
    );

    await expect(fixture.governor.settle(lease, hostContext)).resolves.toBeUndefined();
    await expect(fixture.governor.release(lease, hostContext)).resolves.toBeUndefined();
    await expect(fixture.restart().inspectImmediateRoot(workload)).resolves.toMatchObject({
      kind: "reservation",
      state: "released",
    });

    const records = (await fixture.log.readAll())
      .flatMap((envelope) => envelope.entries)
      .map((entry) => entry.body as { t?: string; usageId?: string });
    expect(records).toEqual(expect.arrayContaining([
      expect.objectContaining({
        t: "consume",
        usageId: "usage:control-unfinished-usage:1",
      }),
    ]));
  });

  it("settles and releases a control root in one frame and stays idempotent once released", async () => {
    const fixture = await createHarness();
    const workload = { kind: "control", id: "control-settle-release", attempt: 1 } as const;
    const lease = await fixture.governor.acquireRoot(
      workload,
      { maxCalls: 1, maxTokens: 100 },
      { admissionClass: "advancement", entry: "advancement-control" },
      hostContext,
    );
    await fixture.governor.reserveUsage(
      lease,
      { usageId: "usage:control-settle-release:1", calls: 1, tokens: 100 },
      hostContext,
    );
    const before = (await fixture.log.readAll()).length;
    await fixture.governor.settleAndRelease(lease, hostContext);
    const envelopes = await fixture.log.readAll();
    // 保守消耗、结算、释放写在同一帧（与先结算再释放的两次提交结果相同）
    expect(envelopes).toHaveLength(before + 1);
    expect(envelopes.at(-1)!.entries.map((entry) => (entry.body as { t: string }).t)).toEqual(["consume", "settle", "release"]);
    await expect(fixture.restart().inspectImmediateRoot(workload)).resolves.toMatchObject({ kind: "reservation", state: "released" });
    await fixture.governor.settleAndRelease(lease, hostContext);
    await fixture.restart().settleAndRelease(lease, hostContext);
    expect(await fixture.log.readAll()).toHaveLength(before + 1);
  });

  it("only adds the release to an already settled root and rejects a reclaimed root like settle does", async () => {
    const fixture = await createHarness();
    const origin = { admissionClass: "advancement", entry: "advancement-control" } as const;
    const settled = await fixture.governor.acquireRoot({ kind: "control", id: "control-settled", attempt: 1 }, { maxCalls: 1 }, origin, hostContext);
    await fixture.governor.settle(settled, hostContext);
    const before = (await fixture.log.readAll()).length;
    await fixture.governor.settleAndRelease(settled, hostContext);
    const envelopes = await fixture.log.readAll();
    expect(envelopes).toHaveLength(before + 1);
    expect(envelopes.at(-1)!.entries.map((entry) => (entry.body as { t: string }).t)).toEqual(["release"]);

    const reclaimed = await fixture.governor.acquireRoot({ kind: "control", id: "control-reclaimed", attempt: 1 }, { maxCalls: 1 }, origin, hostContext);
    await fixture.governor.reclaim(reclaimed);
    const afterReclaim = (await fixture.log.readAll()).length;
    await expect(fixture.governor.settle(reclaimed, hostContext)).rejects.toThrow();
    await expect(fixture.governor.settleAndRelease(reclaimed, hostContext)).rejects.toThrow();
    expect(await fixture.log.readAll()).toHaveLength(afterReclaim);
  });

  it("requires both settle and release authority for settling and releasing together", async () => {
    const fixture = await createHarness();
    const lease = await fixture.governor.acquireRoot(
      { kind: "control", id: "control-authority", attempt: 1 },
      { maxCalls: 1 },
      { admissionClass: "advancement", entry: "advancement-control" },
      hostContext,
    );
    const settleOnly = new AnchorResourceGovernor({
      log: fixture.log,
      signer,
      verifier,
      guard: { assert(_principal: unknown, method: string) { if (method === "reservation.release") throw new Error("release not granted"); } },
      anchorEpoch: 1,
      localExecutorId: "executor-1",
      reporterKeyFor: () => "executor-1",
      leaseTtlMs: 15 * 60_000,
      clock: () => NOW,
      monotonicClock: () => performance.now(),
    });
    const before = (await fixture.log.readAll()).length;
    await expect(settleOnly.settleAndRelease(lease, hostContext)).rejects.toThrow("release not granted");
    expect(await fixture.log.readAll()).toHaveLength(before);
  });

  it("freezes a bounded review delegation and preserves its conversation scope through child usage", async () => {
    const fixture = await createHarness();
    const workload = { kind: "control", id: "review-delegation", attempt: 1 } as const;
    const origin = { admissionClass: "advancement", entry: "advancement-control" } as const;
    const audience = { executorId: "executor-1" };
    const scope = { kind: "conversation", conversationId: "review-conversation", ownerEpoch: 3 } as const;
    const budget = { maxCalls: 3, maxTokens: 100 };
    const delegation = { executorId: "executor-1", maxDepth: 1, maxBudget: { maxCalls: 2 } };
    const before = (await fixture.log.readAll()).length;
    for (const invalid of [
      { ...delegation, executorId: "another-executor" },
      { ...delegation, maxDepth: 0 },
      { ...delegation, maxBudget: { maxCalls: 4 } },
      { ...delegation, extra: true },
    ]) {
      await expect(fixture.governor.acquireRoot(workload, budget, origin, hostContext, audience, scope, invalid)).rejects.toThrow();
    }
    expect(await fixture.log.readAll()).toHaveLength(before);
    const root = await fixture.governor.acquireRoot(workload, budget, origin, hostContext, audience, scope, delegation);
    expect(root).toMatchObject({ scopeBinding: scope, delegation });
    await expect(fixture.restart().acquireRoot(workload, budget, origin, hostContext, audience, scope, delegation)).resolves.toEqual(root);
    await expect(fixture.governor.acquireRoot(workload, budget, origin, hostContext, audience, scope)).rejects.toThrow();
    await expect(fixture.governor.acquireRoot(workload, budget, origin, hostContext, audience, { ...scope, ownerEpoch: 4 }, delegation)).rejects.toThrow();
    const childWorkload = { kind: "evidence", id: "review-evidence", attempt: 1 } as const;
    await expect(fixture.governor.acquireChild(root, childWorkload, { maxCalls: 3 }, hostContext)).rejects.toThrow();
    const child = await fixture.governor.acquireChild(root, childWorkload, { maxCalls: 1 }, hostContext);
    expect(child).toMatchObject({ scopeBinding: scope, audience, parentId: root.reservationId });
    await expect(fixture.governor.acquireChild(child, { ...childWorkload, id: "too-deep" }, { maxCalls: 1 }, hostContext)).rejects.toThrow(/depth/);
    const usage = { usageId: "review-evidence-usage", calls: 1 };
    await fixture.governor.reserveUsage(child, usage, hostContext);
    await fixture.governor.consume(child, usage, hostContext);
    await fixture.governor.settle(child, hostContext);
    await fixture.governor.release(child, hostContext);
    await fixture.governor.settle(root, hostContext);
    await fixture.governor.release(root, hostContext);
    await expect(fixture.restart().inspectImmediateRoot(workload)).resolves.toMatchObject({ kind: "reservation", state: "released", lease: root });
  });

  it("rejects invalid admission requests before any queue side-effect", async () => {
    const fixture = await createHarness();
    const origin = { admissionClass: "interactive", entry: "conversation-input" } as const;
    const baseline = (await fixture.log.readAll()).length;
    await expect(fixture.governor.acquireRoot(
      { kind: "evidence", id: "not-a-root", attempt: 1 } as never,
      { maxCalls: 1 },
      origin,
      hostContext,
    )).rejects.toThrow();
    await expect(fixture.governor.acquireRoot(
      { kind: "control", id: "control-bad-budget", attempt: 1 },
      {},
      origin,
      hostContext,
    )).rejects.toThrow();
    await expect(fixture.governor.enqueueRoot(
      "rsv-invalid",
      { kind: "control", id: "control-bad-attempt", attempt: 0 } as never,
      origin,
      hostContext,
    )).rejects.toThrow();
    await expect(fixture.governor.enqueueRoot(
      "rsv-bad-ctx",
      { kind: "control", id: "control-good", attempt: 1 },
      origin,
      { ...hostContext, requestId: "" },
    )).rejects.toThrow();
    await expect(fixture.governor.enqueueRoot(
      "rsv-bad-deadline",
      { kind: "control", id: "control-good", attempt: 1 },
      origin,
      { ...hostContext, deadlineAt: "not-a-time" },
    )).rejects.toThrow();
    expect(await fixture.log.readAll()).toHaveLength(baseline);
  });

  it("dequeues a control root precisely when its admission deadline has already passed", async () => {
    let monotonicNow = 0;
    const fixture = await createHarness(
      () => NOW,
      15 * 60_000,
      () => {
        monotonicNow += 10_000;
        return monotonicNow;
      },
    );
    const expired: AuthorityCallContext = {
      principal: { kind: "host", component: "test-resource-governor" },
      requestId: "request-expired",
      deadlineAt: "2026-07-19T23:59:59.000Z",
    };
    await expect(fixture.governor.acquireRoot(
      { kind: "control", id: "control-expired", attempt: 1 },
      { maxCalls: 1 },
      { admissionClass: "interactive", entry: "conversation-input" },
      expired,
    )).rejects.toThrow();
    const records = (await fixture.log.readAll())
      .flatMap((envelope) => envelope.entries)
      .map((entry) => (entry.body as { t?: string }).t ?? "")
      .filter((t) => t === "queued" || t === "dequeue");
    expect(records).toEqual(["queued", "dequeue"]);
    const workload = { kind: "control", id: "control-expired", attempt: 1 } as const;
    await expect(fixture.restart().inspectImmediateRoot(workload)).resolves.toMatchObject({
      kind: "dequeued",
      reason: "expired",
    });
    await expect(fixture.restart().acquireRoot(
      workload,
      { maxCalls: 1 },
      { admissionClass: "interactive", entry: "conversation-input" },
      hostContext,
    )).rejects.toBeInstanceOf(ImmediateRootReplayTerminalError);
  });

  it("rejects polluted governor records at write time and during authoritative replay", async () => {
    const fixture = await createHarness();
    const polluted = {
      stream: "governor",
      body: {
        t: "queued",
        reservationId: "reservation-polluted",
        admissionClass: "interactive",
        workload: { kind: "control", id: "polluted", attempt: 1 },
        unknown: true,
      },
    };
    // 调控投影登记后，污染记录在写入时即被同一归约拒绝
    await expect(fixture.log.append([polluted])).rejects.toThrow("fields");
    // 没有登记调控投影的写者留下的污染记录，在权威重放时同样被拒
    const writer = trackAuthorityLog(new FileAuthorityCommitLog(fixture.logRoot, fixture.artifacts, { clock: () => NOW }));
    await writer.append([polluted]);
    await writer.stopStorageMaintenance();
    const reopened = await createHarness(() => NOW, undefined, undefined, fixture.root);
    await expect(reopened.governor.snapshot()).rejects.toThrow("fields");
  });

  it("rebuilds usage idempotency and terminal state after restart", async () => {
    const fixture = await createHarness();
    const capability = assignmentCapability("assignment-2", "cap-resource-2");
    const context = assignmentCallContext(capability);
    const lease = await activateAssignment(
      fixture,
      "assignment-2",
      "run-2",
      [capability],
    );
    await fixture.governor.reserveUsage(
      lease,
      { usageId: "usage-1", calls: 1 },
      context,
    );
    await fixture.governor.consume(lease, { usageId: "usage-1", calls: 1 }, context);
    await fixture.governor.consume(lease, { usageId: "usage-1", calls: 1 }, context);
    await expect(
      fixture.governor.consume(lease, { usageId: "usage-1", calls: 2 }, context),
    ).rejects.toThrow("different content");
    await fixture.governor.settle(lease, context);
    await fixture.governor.release(lease, context);
    await fixture.governor.settle(lease, context);
    await fixture.governor.release(lease, context);

    const restarted = new AnchorResourceGovernor({
      log: fixture.log,
      signer,
      verifier,
      guard: allowAll,
      anchorEpoch: 1,
      localExecutorId: "executor-1",
      reporterKeyFor: () => "executor-1",
      clock: () => NOW,
    });
    const projected = await restarted.snapshot();
    expect(projected.reservations.get(lease.reservationId)).toMatchObject({
      state: "released",
      used: { calls: 1 },
    });
  });

  it("accepts only dense reporter-bound watermarks and exact overlap", async () => {
    const fixture = await createHarness();
    const lease = await activateAssignment(fixture, "assignment-3", "run-3");
    const first = usageReport({
      assignmentId: "assignment-3",
      rootReservationId: lease.reservationId,
      from: 1,
      calls: [1, 1],
    });
    await expect(fixture.governor.submitUsageReport(first, reporterContext))
      .resolves.toEqual({ ackedThroughSeq: 2 });
    await expect(fixture.governor.submitUsageReport(first, reporterContext))
      .resolves.toEqual({ ackedThroughSeq: 2 });

    const conflicting = usageReport({
      assignmentId: "assignment-3",
      rootReservationId: lease.reservationId,
      from: 1,
      calls: [2, 1],
    });
    await expect(fixture.governor.submitUsageReport(conflicting, reporterContext))
      .rejects.toThrow("overlaps");
    const gap = usageReport({
      assignmentId: "assignment-3",
      rootReservationId: lease.reservationId,
      from: 4,
      calls: [1],
    });
    await expect(fixture.governor.submitUsageReport(gap, reporterContext))
      .rejects.toThrow("gap");
  });

  it("accounts executor-local child usage through the delegated root watermark", async () => {
    const fixture = await createHarness();
    const lease = await activateAssignment(fixture, "assignment-child", "run-child");
    const report = usageReport({
      assignmentId: "assignment-child",
      rootReservationId: lease.reservationId,
      reservationId: "reservation:executor-child",
      from: 1,
      calls: [2],
    });
    await expect(fixture.governor.submitUsageReport(report, reporterContext))
      .resolves.toEqual({ ackedThroughSeq: 1 });
    expect((await fixture.governor.snapshot()).reservations.get(lease.reservationId))
      .toMatchObject({ descendantUsed: { calls: 2 } });
  });

  it("rejects a signed resource capability absent from the durable assignment", async () => {
    const fixture = await createHarness();
    const active = assignmentCapability("assignment-cap", "cap-active");
    const lease = await activateAssignment(
      fixture,
      "assignment-cap",
      "run-cap",
      [active],
    );
    await fixture.governor.reserveUsage(
      lease,
      { usageId: "usage-active", calls: 1 },
      assignmentCallContext(active),
    );
    await expect(fixture.governor.consume(
      lease,
      { usageId: "usage-active", calls: 1 },
      assignmentCallContext(active),
    )).resolves.toBeUndefined();

    const unactivated = assignmentCapability("assignment-cap", "cap-candidate");
    await expect(fixture.governor.consume(
      lease,
      { usageId: "usage-candidate", calls: 1 },
      assignmentCallContext(unactivated),
    )).rejects.toThrow("not durably accepted");
  });

  it("stops resource use when the durable assignment capability is revoked", async () => {
    const fixture = await createHarness();
    const capability = assignmentCapability("assignment-revoked", "cap-revoked");
    const lease = await activateAssignment(
      fixture,
      "assignment-revoked",
      "run-revoked",
      [capability],
    );
    await fixture.log.append([{
      stream: "run:conversation-1",
      body: {
        t: "capability-revoked",
        assignmentId: "assignment-revoked",
        capId: capability.capId,
      },
    }]);
    await expect(fixture.governor.consume(
      lease,
      { usageId: "usage-revoked", calls: 1 },
      assignmentCallContext(capability),
    )).rejects.toThrow("not activated");
  });

  it("rejects host access to an assignment reservation", async () => {
    const fixture = await createHarness();
    const capability = assignmentCapability("assignment-host", "cap-host");
    const lease = await activateAssignment(
      fixture,
      "assignment-host",
      "run-host",
      [capability],
    );
    await expect(
      fixture.governor.consume(lease, { usageId: "usage-host", calls: 1 }, hostContext),
    ).rejects.toThrow("activated assignment principal");
  });

  it("rebuilds the durable lease deadline and does not revive it after wall-clock rollback", async () => {
    let now = NOW;
    let monotonicNow = 0;
    const fixture = await createHarness(() => now, 1_000, () => monotonicNow);
    const capability = assignmentCapability("assignment-deadline", "cap-deadline");
    const lease = await activateAssignment(
      fixture,
      "assignment-deadline",
      "run-deadline",
      [capability],
    );
    now = "2026-07-20T00:00:00.500Z";
    const restarted = fixture.restart();
    const callContext = {
      ...assignmentCallContext(capability),
      deadlineAt: lease.expiry,
    };
    await expect(restarted.reserveUsage(
      lease,
      { usageId: "usage-before-deadline", calls: 1 },
      callContext,
    )).resolves.toBeUndefined();

    now = "2026-07-19T23:59:00.000Z";
    monotonicNow = 501;
    await expect(restarted.reserveUsage(
      lease,
      { usageId: "usage-after-deadline", calls: 1 },
      callContext,
    )).rejects.toThrow("expired");
  });

  it("keeps an activated assignment capability expired after wall-clock rollback", async () => {
    let now = NOW;
    let monotonicNow = 0;
    const fixture = await createHarness(() => now, 10_000, () => monotonicNow);
    const capability = assignmentCapability(
      "assignment-capability-deadline",
      "cap-capability-deadline",
      "2026-07-20T00:00:01.000Z",
    );
    const lease = await activateAssignment(
      fixture,
      "assignment-capability-deadline",
      "run-capability-deadline",
      [capability],
    );
    now = "2026-07-20T00:00:00.500Z";
    const restarted = fixture.restart();
    const callContext = assignmentCallContext(capability);
    await expect(restarted.reserveUsage(
      lease,
      { usageId: "usage-capability-before-deadline", calls: 1 },
      callContext,
    )).resolves.toBeUndefined();

    now = "2026-07-19T23:59:00.000Z";
    monotonicNow = 501;
    await expect(restarted.reserveUsage(
      lease,
      { usageId: "usage-capability-after-deadline", calls: 1 },
      callContext,
    )).rejects.toThrow("capability is expired");
  });

  it("returns every exact resource replay after terminal closure without new writes", async () => {
    const fixture = await createHarness();
    const capability = assignmentCapability("assignment-replay", "cap-replay");
    const lease = await activateAssignment(
      fixture,
      "assignment-replay",
      "run-replay",
      [capability],
    );
    const callContext = assignmentCallContext(capability);
    const workload = { kind: "orchestration-node" as const, id: "node-replay", attempt: 1 };
    const child = await fixture.governor.acquireChild(
      lease,
      workload,
      { maxCalls: 2 },
      callContext,
    );
    await fixture.governor.reserveUsage(
      child,
      { usageId: "usage-replay", calls: 1 },
      callContext,
    );
    await fixture.governor.consume(
      child,
      { usageId: "usage-replay", calls: 1 },
      callContext,
    );
    await fixture.governor.settle(child, callContext);
    await fixture.governor.release(child, callContext);
    await fixture.governor.settle(lease, callContext);
    await fixture.governor.release(lease, callContext);
    const commitCount = (await fixture.log.readAll()).length;

    await expect(fixture.governor.acquireChild(
      lease,
      workload,
      { maxCalls: 2 },
      callContext,
    )).resolves.toEqual(child);
    await expect(fixture.governor.reserveUsage(
      child,
      { usageId: "usage-replay", calls: 1 },
      callContext,
    )).resolves.toBeUndefined();
    await expect(fixture.governor.consume(
      child,
      { usageId: "usage-replay", calls: 1 },
      callContext,
    )).resolves.toBeUndefined();
    await expect(fixture.governor.settle(lease, callContext)).resolves.toBeUndefined();
    await expect(fixture.governor.release(lease, callContext)).resolves.toBeUndefined();
    const unauthorizedContexts = [
      {
        context: assignmentCallContext(assignmentCapability("assignment-other", "cap-other")),
        error: "does not bind",
      },
      {
        context: assignmentCallContext(
          assignmentCapability("assignment-replay", "cap-unaccepted"),
        ),
        error: "not durably accepted",
      },
    ];
    for (const unauthorized of unauthorizedContexts) {
      const unauthorizedReplays = [
        () => fixture.governor.acquireChild(
          lease,
          workload,
          { maxCalls: 2 },
          unauthorized.context,
        ),
        () => fixture.governor.reserveUsage(
          child,
          { usageId: "usage-replay", calls: 1 },
          unauthorized.context,
        ),
        () => fixture.governor.consume(
          child,
          { usageId: "usage-replay", calls: 1 },
          unauthorized.context,
        ),
        () => fixture.governor.settle(lease, unauthorized.context),
        () => fixture.governor.release(lease, unauthorized.context),
      ];
      for (const replay of unauthorizedReplays) {
        await expect(replay()).rejects.toThrow(unauthorized.error);
      }
    }
    expect(await fixture.log.readAll()).toHaveLength(commitCount);
  });

  it("leaves expired business roots to business recovery and reclaims control roots", async () => {
    let now = NOW;
    let monotonicNow = 0;
    const fixture = await createHarness(() => now, 1_000, () => monotonicNow);
    const capability = assignmentCapability(
      "assignment-expired",
      "cap-expired",
      "2026-07-20T00:00:01.000Z",
    );
    const lease = await activateAssignment(
      fixture,
      "assignment-expired",
      "run-expired",
      [capability],
    );
    const callContext = assignmentCallContext(capability);
    await fixture.governor.reserveUsage(
      lease,
      { usageId: "usage-expired", calls: 1 },
      callContext,
    );
    const system = await fixture.governor.prepare({
      taskId: "task-expired",
      jobRunId: "system-expired",
      anchorEpoch: 1,
      attempt: 1,
    });
    await fixture.governor.coordinate(async () => {
      await fixture.log.append(system.records);
    });
    const control = await fixture.governor.acquireRoot(
      { kind: "control", id: "control-expired", attempt: 1 },
      { maxCalls: 1 },
      { admissionClass: "advancement", entry: "advancement-control" },
      hostContext,
    );
    now = "2026-07-20T00:00:02.000Z";
    monotonicNow = 2_000;

    await expect(fixture.governor.reclaimExpired()).resolves.toBe(1);
    await expect(fixture.governor.reclaimExpired()).resolves.toBe(0);
    const state = await fixture.governor.snapshot();
    expect(state.reservations.get(lease.reservationId)).toMatchObject({
      state: "active",
      used: { calls: 0 },
    });
    expect(state.usageReservations.get("usage-expired")?.state).toBe("reserved");
    expect(state.reservations.get(system.lease.reservationId)?.state).toBe("active");
    expect(state.reservations.get(control.reservationId)?.state).toBe("reclaimed");
    await expect(fixture.governor.submitUsageReport(usageReport({
      assignmentId: "assignment-expired",
      rootReservationId: lease.reservationId,
      from: 1,
      calls: [1],
    }), reporterContext)).rejects.toThrow("inactive or expired");
  });

  it("compacts anchor terminal projections after the retention window", async () => {
    let now = NOW;
    const fixture = await createHarness(
      () => now,
      15 * 60_000,
      () => performance.now(),
    );
    const capability = assignmentCapability("assignment-compact", "cap-compact");
    const lease = await activateAssignment(
      fixture,
      "assignment-compact",
      "run-compact",
      [capability],
    );
    const callContext = assignmentCallContext(capability);
    await fixture.governor.release(lease, callContext);
    now = "2026-08-17T00:00:00.000Z";

    const compacted = await fixture.restart().snapshot();
    expect(compacted.reservations.size).toBe(0);
    expect(compacted.leaseAcceptances.size).toBe(0);
    const retained = await fixture.restart().acquireRoot(
      { kind: "control", id: "after-retention", attempt: 1 },
      { maxCalls: 1 },
      { admissionClass: "advancement", entry: "advancement-control" },
      { ...hostContext, requestId: "after-retention", deadlineAt: "2026-08-17T00:05:00.000Z" },
    );
    // A warm cursor sees the new nonterminal fact after its old state ages out;
    // a cold replay crosses the old terminal fact before the new active root.
    for (const governor of [fixture.governor, fixture.restart()]) {
      const mixed = await governor.snapshot();
      expect([...mixed.reservations.keys()]).toEqual([retained.reservationId]);
      expect([...mixed.leaseAcceptances.keys()]).toEqual([retained.reservationId]);
      expect(mixed.reservations.get(retained.reservationId)?.state).toBe("active");
    }
  });
});

const allowAll = { assert() {} };

const reporterContext: AuthorityCallContext = {
  principal: { kind: "usage-reporter", executorId: "executor-1" },
  requestId: "usage-report-1",
  deadlineAt: "2026-07-20T00:05:00.000Z",
};

async function createHarness(
  clock: () => string = () => NOW,
  leaseTtlMs = 15 * 60_000,
  monotonicClock: () => number = () => performance.now(),
  existingRoot?: string,
) {
  const root = existingRoot ?? await createTempDir("anchor-resource-governor");
  const artifacts = new FileArtifactStore(path.join(root, "artifacts"));
  const log = trackAuthorityLog(new FileAuthorityCommitLog(path.join(root, "authority"), artifacts, {
    clock,
  }));
  const createGovernor = () => new AnchorResourceGovernor({
    log,
    signer,
    verifier,
    guard: allowAll,
    anchorEpoch: 1,
    localExecutorId: "executor-1",
    reporterKeyFor: () => "executor-1",
    leaseTtlMs,
    clock,
    monotonicClock,
  });
  return {
    root,
    logRoot: path.join(root, "authority"),
    artifacts,
    log,
    governor: createGovernor(),
    restart: createGovernor,
  };
}

async function activateAssignment(
  fixture: Awaited<ReturnType<typeof createHarness>>,
  assignmentId: string,
  runId: string,
  capabilities?: readonly AuthorityCapability<"conversation">[],
) {
  const reservationId = assignmentReservationId(assignmentId);
  const origin = { admissionClass: "interactive", entry: "conversation-input" } as const;
  await fixture.governor.enqueueRoot(
    reservationId,
    { kind: "run", id: runId, attempt: 1 },
    origin,
    hostContext,
  );
  const lease = await fixture.governor.prepareAssignmentRoot<"conversation">({
    assignmentId,
    executorId: "executor-1",
    workload: { kind: "run", id: runId, attempt: 1 },
    scopeBinding: {
      kind: "conversation",
      conversationId: "conversation-1",
      ownerEpoch: 1,
    },
    budget: { maxCalls: 4 },
  }, origin, hostContext);
  const assigned = capabilities
    ? await createAssignedRecord(fixture, lease, assignmentId, runId, capabilities)
    : undefined;
  await fixture.governor.coordinate(async () => {
    await fixture.log.append<GovernorRecord | NonNullable<typeof assigned>>([
      ...(assigned
        ? [{
            stream: "run:conversation-1",
            body: assigned,
          }]
        : []),
      ...fixture.governor.prepareActivation(lease),
    ]);
  });
  return lease;
}

async function createAssignedRecord(
  fixture: Awaited<ReturnType<typeof createHarness>>,
  lease: AssignmentResourceLease<"conversation">,
  assignmentId: string,
  runId: string,
  capabilities: readonly AuthorityCapability<"conversation">[],
) {
  const manifestBody = {
    v: 1 as const,
    baseRef: {
      execution: "conversation" as const,
      conversationId: "conversation-1",
      baseRevision: 0,
    },
    requires: {
      runtimeConfigRev: 1,
      modelProfileRev: 1,
      policyRev: 1,
      skillsRev: 1,
      rubricsRev: 1,
      promptAssetsRev: 1,
      permissionSnapshotVersion: 1,
    },
    protocolVersion: "1",
    tools: [],
    mcpServers: [],
    environment: {},
    credentialBindings: [],
  };
  const manifest = {
    ...manifestBody,
    digest: protocolDigest("ExecutionManifest", 1, manifestBody),
  };
  const controlExpiry = new Date(Math.min(
    Date.parse(lease.expiry),
    Date.parse(NOW) + 60_000,
  )).toISOString();
  const controlPayload = {
    v: 1 as const,
    controlLeaseId: `control-${assignmentId}`,
    assignmentId,
    authority: {
      execution: "conversation" as const,
      conversationId: "conversation-1",
      ownerEpoch: 1,
    },
    renewalSeq: 1,
    issuedAt: NOW,
    expiry: controlExpiry,
  };
  const controlLease = {
    ...controlPayload,
    signature: signer.sign("ControlLease", 1, controlPayload),
  };
  const permissionPayload = {
    v: 1 as const,
    snapshotVersion: 1,
    snapshotDigest: protocolDigest("PermissionSnapshot", 1, {
      assignmentId,
      snapshotVersion: 1,
    }),
    binding: {
      execution: "conversation" as const,
      runId,
      conversationId: "conversation-1",
      ownerEpoch: 1,
    },
    assignmentId,
    executorId: "executor-1",
    controlLeaseId: controlPayload.controlLeaseId,
    issuedAt: NOW,
    expiry: lease.expiry,
  };
  const permissionLease = {
    ...permissionPayload,
    signature: signer.sign("PermissionSnapshotLease", 1, permissionPayload),
  };
  const envelope = createSignedConversationEnvelope({
    v: 1,
    execution: "conversation",
    assignmentId,
    executorId: "executor-1",
    manifest,
    controlLease,
    permissionLease,
    capabilities: [...capabilities].sort((left, right) =>
      left.capId.localeCompare(right.capId)
    ),
    resourceLease: lease,
    dependencyArtifacts: [],
    issuedAt: NOW,
    work: {
      t: "conversation",
      runId,
      conversationId: "conversation-1",
      ownerEpoch: 1,
      baseRevision: 0,
      ingress: {
        kind: "first-party",
        surfacePrincipal: "surface:user-1",
        deviceId: "device-1",
        ingressId: `ingress-${assignmentId}`,
        receivedAt: NOW,
      },
      windowInput: { t: "full", windowEpoch: 1, messages: [] },
      contentAssets: [],
      controlContext: [],
    },
  }, signer, verifier);
  const artifact = dispatchEnvelopeArtifact(envelope);
  await fixture.artifacts.put(artifact.bytes);
  return {
    t: "assigned" as const,
    runId,
    assignmentId,
    executorId: "executor-1",
    ownerEpoch: 1,
    baseRevision: 0,
    dispatchDigest: dispatchEnvelopeDigest(envelope),
    manifestDigest: manifest.digest,
    dispatchRef: artifact.ref,
    permissionLeaseDigest: permissionSnapshotLeaseDigest(envelope),
    capIds: envelope.capabilities.map((capability) => capability.capId),
    reservation: { reservationId: lease.reservationId, attempt: 1 },
  };
}

function assignmentCapability(
  assignmentId: string,
  capId: string,
  expiry = "2026-07-20T00:05:00.000Z",
): AuthorityCapability<"conversation"> {
  const payload = {
    v: 1 as const,
    capId,
    executorId: "executor-1",
    scope: { execution: "conversation" as const, conversationId: "conversation-1" },
    ownerEpoch: 1,
    methods: [
      "reservation.acquireChild",
      "reservation.reserveUsage",
      "reservation.consume",
      "reservation.settle",
      "reservation.release",
    ] as const,
    resources: ["conversation:conversation-1"] as const,
    assignmentId,
    issuedAt: NOW,
    expiry,
  };
  return {
    ...payload,
    methods: [...payload.methods],
    resources: [...payload.resources],
    signature: signer.sign("AuthorityCapability", 1, payload),
  };
}

function assignmentCallContext(
  capability: AuthorityCapability<"conversation">,
): AuthorityCallContext {
  return {
    principal: { kind: "assignment", capability },
    requestId: `resource:${capability.capId}`,
    deadlineAt: capability.expiry,
  };
}

function systemReservationIdForTest(jobRunId: string, attempt: number): string {
  return `reservation:${protocolDigest("SystemJobResourceReservation", 1, {
    jobRunId,
    attempt,
  }).slice("sha256:".length)}`;
}

function usageReport(input: {
  assignmentId: string;
  rootReservationId: string;
  reservationId?: string;
  from: number;
  calls: number[];
}): UsageReport {
  const payload = {
    v: 1 as const,
    reporterId: "executor-1",
    rootReservationId: input.rootReservationId,
    workloadRef: { kind: "assignment" as const, assignmentId: input.assignmentId },
    fromUsageSeq: input.from,
    toUsageSeq: input.from + input.calls.length - 1,
    usages: input.calls.map((calls, index) => ({
      usageSeq: input.from + index,
      reservationId: input.reservationId ?? input.rootReservationId,
      usageId: `usage-${input.from + index}`,
      calls,
    })),
  };
  const withDigest = {
    ...payload,
    digest: protocolDigest("UsageReport", 1, payload),
  };
  return {
    ...withDigest,
    signature: signer.sign("UsageReport", 1, withDigest),
  };
}

it('verifies a read-only coordination once and refreshes after a mutating decision', async () => {
  const fixture = await createHarness(), read = vi.spyOn(ResourceGovernorIndexStore.prototype, 'refresh');
  try {
    // 只读协调只在进入时核对一次会话；会改动的协调结束后再核对一次，之后的判断看到提交后的状态
    await fixture.governor.coordinate(async () => {}, { readOnly: true });
    expect(read).toHaveBeenCalledOnce(); read.mockClear();
    await fixture.governor.coordinate(async () => {
      await fixture.log.append(fixture.governor.prepareQueuedTerminal({ workload: { kind: 'run', id: 'read-boundary', attempt: 1 }, reason: 'cancelled' }));
    });
    expect(read).toHaveBeenCalledTimes(2);
    await expect(fixture.governor.enqueueRoot(assignmentReservationId('after-read'), { kind: 'run', id: 'read-boundary', attempt: 1 },
      { admissionClass: 'interactive', entry: 'conversation-input' }, hostContext)).rejects.toBeInstanceOf(ImmediateRootReplayTerminalError);
  } finally { read.mockRestore(); }
});
