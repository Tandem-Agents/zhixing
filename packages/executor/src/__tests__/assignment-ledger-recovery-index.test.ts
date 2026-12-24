// 派发账本领域索引的对话恢复候选目录：与三个恢复查询同一口径，结束的派发离开目录，损坏的派发留在目录里照旧报错。
import type { AssignmentEntry } from "@zhixing-ai/core/contracts";
import { InProcessConversationDispatcher } from "@zhixing-ai/owner-kernel/conversation-assignment";
import { FileAuthorityCommitLog } from "@zhixing-ai/core/authority";
import { dispatchEnvelopeDigest, protocolDigest, createSignedConversationEnvelope, dispatchEnvelopeArtifact, validateConversationEnvelope } from "@zhixing-ai/core/protocol";
import { describe, expect, it, vi } from "vitest";
import { InProcessAssignmentSubmission } from "../assignment-ledger.js";
import { ASSIGNMENT_LEDGER_INDEX_ID, readRecoveryCandidates } from "../assignment-ledger-index.js";
import { ABORT_TICKET_DIGEST, ASSIGNMENT_ID, NOW, RUN_ID, CONVERSATION_ID, createUnassignedHarness, storedAssignmentFact, replayFixtureLog, createCancellationSubmission, createBundleSubmission, createFormalReceiptHarness, createHarness, createUnsignedEnvelope, ownerContext, submissionContext } from "./assignment-ledger-fixture.js";

type Harness = Awaited<ReturnType<typeof createHarness>>;

async function candidates(h: Harness): Promise<readonly string[]> {
  return (await h.log.transactDurableProjection<unknown, readonly string[]>(ASSIGNMENT_LEDGER_INDEX_ID,
    async current => ({ kind: "return", value: await readRecoveryCandidates(current) }))).value;
}

async function rejectedDispatch(h: Harness, assignmentId: string): Promise<void> {
  const envelope = createSignedConversationEnvelope(createUnsignedEnvelope(h.identity, { assignmentId, runId: `run-${assignmentId}` }), h.identity, h.identity);
  // 激活证明属于另一个派发：控制接受后按拒绝收束
  expect(await h.ledger.dispatch(envelope, h.dispatch.activation, ownerContext(assignmentId, "executor.dispatch"))).toMatchObject({ accepted: false });
}

describe("assignment ledger recovery directory", () => {

  it.each(["queued", "writing"])("drains %s decision checkpoints before releasing executor storage", async mode => {
    const h = await createFormalReceiptHarness({ startupProofs: true });
    const prefix = "executor-assignment-decision";
    const save = h.log.saveProjectionCheckpoint.bind(h.log);
    let writes = 0, closed = false, late = 0, unblock!: () => void, started!: () => void;
    const gate = new Promise<void>(resolve => { unblock = resolve; });
    const entered = new Promise<void>(resolve => { started = resolve; });
    vi.spyOn(h.log, "saveProjectionCheckpoint").mockImplementation(async (key, cursor, state) => {
      if (key.startsWith(prefix)) {
        started();
        if (mode === "writing") await gate;
        writes++;
        if (closed) late++;
      }
      await save(key, cursor, state);
    });
    await h.ledger.dispatch(h.envelope, h.activation, ownerContext(ASSIGNMENT_ID, "executor.dispatch"));
    const pending = mode === "writing" ? h.ledger.flushDecisionStates() : undefined;
    try {
      if (pending) await entered;
      const stop = h.log.stopStorageMaintenance().then(() => { closed = true; });
      if (pending) await Promise.race([stop, new Promise(resolve => setTimeout(resolve, 150))]);
      unblock();
      await stop;
      await pending;
      await h.ledger.flushDecisionStates();
      expect({ writes, late }).toEqual({ writes: 1, late: 0 });
      expect(await h.log.listProjectionCheckpointKeys(prefix)).toHaveLength(1);
    } finally { unblock(); await pending; }
  }, 10000);

  it("keeps the runtime generation inside the original signature", async () => {
    const { dispatch, identity } = await createHarness();
    const { runtimeContract, ...withoutContract } = dispatch.envelope;
    expect(runtimeContract).toBe("agent-engine/v1");
    expect(() => validateConversationEnvelope(withoutContract, identity)).toThrow();
    expect(() => validateConversationEnvelope({
      ...dispatch.envelope,
      runtimeContract: "unknown" as typeof runtimeContract,
    }, identity)).toThrow("Unsupported dispatch runtime contract");
  });

  it.each(["received", "rejected"])("recovers a legacy %s without starting or redelivering it", async phase => {
    const h = await createUnassignedHarness();
    const { unsigned, identity, ledger, journal } = h;
    const envelope = { ...unsigned, signature: identity.sign("DispatchEnvelope", unsigned.v, unsigned) };
    const dispatchRef = await h.artifacts.put(dispatchEnvelopeArtifact(envelope).bytes);
    const { record } = await storedAssignmentFact(h, unsigned);
    const stream = `run:${CONVERSATION_ID}`;
    await replayFixtureLog(h).append<unknown>([
      { stream, body: { ...record, dispatchRef, dispatchDigest: dispatchEnvelopeDigest(envelope) } },
      { stream, body: { t: "state", runId: RUN_ID, assignmentId: ASSIGNMENT_ID, state: "dispatched", statusRevision: 2 } },
    ]);
    const [dispatch] = await journal.pendingDispatches();
    expect(dispatch!.envelope).toEqual(envelope);
    const { activation } = dispatch!;
    const deliver = () => ledger.dispatch(envelope, activation, ownerContext(ASSIGNMENT_ID, "executor.dispatch"));
    if (phase === "received") {
      const receipt = `assignment:${ASSIGNMENT_ID}`;
      await h.log.append<AssignmentEntry>([
        { stream: receipt, body: { recordSeq: 1, body: { v: 1, t: "control-lease-renewed", lease: envelope.controlLease } } },
        { stream: receipt, body: { recordSeq: 2, body: { v: 1, t: "received", envelope: { ref: dispatchRef }, activation: { ...activation } } } },
      ]);
      await expect(deliver()).resolves.toMatchObject({ accepted: true });
      expect(await ledger.recoverableConversationAssignments()).toEqual([]);
      expect(await ledger.executionForHandoff(envelope)).toBeUndefined();
      const submission = new InProcessAssignmentSubmission({ ledger, owner: journal });
      await expect(submission.startAndReport(ASSIGNMENT_ID, submissionContext(unsigned))).rejects.toThrow();
      expect(await journal.currentState(RUN_ID)).toBe("dispatched");
      expect(await ledger.start(ASSIGNMENT_ID)).toEqual({ started: false });
    } else {
      const refused = await journal.validateExecutorDispatchResult(await deliver());
      if (refused.accepted || refused.outcome !== "rejected-before-received") throw new Error("Expected a signed rejection");
      const snapshot = await journal.validateExecutorLedgerSnapshot(
        await ledger.queryLedger(ASSIGNMENT_ID, ownerContext(ASSIGNMENT_ID, "executor.queryLedger")),
      );
      // This fixture signs each response with a fresh nonce.
      const { signature: _signature, ...payload } = refused.proof;
      expect(snapshot).toMatchObject({ phase: "dispatch-rejected", rejection: {
        outcome: refused.outcome, error: refused.error, proof: payload,
      } });
      await expect(journal.validateExecutorLedgerSnapshot({ ...snapshot, assignmentId: "another" })).rejects.toThrow();
    }

    const dispatchCall = vi.spyOn(ledger, "dispatch");
    const assigned = { ...h, dispatch: dispatch! };
    const dispatcher = new InProcessConversationDispatcher({
      enabled: true, journal, executor: ledger, contexts: { create: ownerContext },
      cancellationSubmission: createCancellationSubmission(assigned),
      bundleSubmission: createBundleSubmission(assigned),
    });
    expect(await dispatcher.dispatchPending()).toEqual([]);
    expect(await dispatcher.recoverAssignments()).toBe(1);
    expect(await dispatcher.recoverAssignments()).toBe(0);
    expect(dispatchCall).not.toHaveBeenCalled();
    expect(await journal.currentState(RUN_ID)).toBe("queued");
    expect(await journal.nextAssignmentAttempt(RUN_ID)).toBe(2);
  });

  it("finds a started engine by its original signed address after a cold reopen", async () => {
    const h = await createFormalReceiptHarness();
    const { envelope, activation } = h;
    await h.ledger.dispatch(envelope, activation, ownerContext(ASSIGNMENT_ID, "executor.dispatch"));
    const binding = {v:1 as const, runId: "engine-a", authorityId: "storage-a", providerIds: ["model-a"],
      deviceDigest: protocolDigest("Device", 1, {epoch:1}), inputDigest: dispatchEnvelopeDigest(envelope)};
    await h.ledger.start(ASSIGNMENT_ID, binding);
    const cold = h.reopen().ledger;
    expect(await cold.recoverableConversationAssignments()).toEqual([envelope]);
    expect(await cold.executionForHandoff(envelope)).toEqual({ kind: "started", binding });
    expect(await cold.executionForHandoff({ ...envelope, issuedAt: new Date(0).toISOString() })).toBeUndefined();
    await cold.beginOwnerCancellation(ASSIGNMENT_ID, { fenceSeq: 1, requestId: "cancel-handoff" },
      ownerContext(ASSIGNMENT_ID, "executor.cancel"));
    expect(await cold.executionForHandoff(envelope)).toBeUndefined();
    expect(await cold.recoverableConversationAssignments()).toEqual([]);
  });

  it("follows each conversation through receipt, execution, ticket cancellation and rejection", async () => {
    const h = await createHarness();
    await rejectedDispatch(h, "rejected-1");
    expect(await candidates(h)).toEqual([]);
    await h.ledger.dispatch(h.dispatch.envelope, h.dispatch.activation, ownerContext(ASSIGNMENT_ID, "executor.dispatch"));
    expect(await candidates(h)).toEqual([ASSIGNMENT_ID]);
    // 开始执行后不再是待执行派发
    await h.ledger.start(ASSIGNMENT_ID);
    expect(await candidates(h)).toEqual([]);
    expect(await h.ledger.recoverableConversationAssignments()).toEqual([]);
    // 票据取消后作为待重提的取消回到目录
    await h.ledger.abortFromSurface(ASSIGNMENT_ID, { ticketDigest: ABORT_TICKET_DIGEST, surfacePrincipal: "surface:user-1" });
    expect(await candidates(h)).toEqual([ASSIGNMENT_ID]);
    expect(await h.ledger.recoverableConversationCancellations()).toEqual([h.dispatch.envelope]);
    expect(await h.ledger.recoverableConversationAssignments()).toEqual([]);
  });

  it.each([true, false])("retires a ticket-cancelled conversation once the owner durably processed its proof (v2 record writes: %s)", async (v2) => {
    const h = await createHarness({ assignmentRecordV2Writes: v2 });
    await h.ledger.dispatch(h.dispatch.envelope, h.dispatch.activation, ownerContext(ASSIGNMENT_ID, "executor.dispatch"));
    await h.ledger.start(ASSIGNMENT_ID);
    await h.journal.reportStarted(ASSIGNMENT_ID, submissionContext(h.unsigned));
    await h.ledger.abortFromSurface(ASSIGNMENT_ID, { ticketDigest: ABORT_TICKET_DIGEST, surfacePrincipal: "surface:user-1" });
    expect(await candidates(h)).toEqual([ASSIGNMENT_ID]);
    const submission = new InProcessAssignmentSubmission({ ledger: h.ledger, owner: h.journal });
    // 提交失败（owner 不可达）：重提义务保留
    const submit = vi.spyOn(h.journal, "submitCancelProof").mockRejectedValueOnce(new Error("owner unreachable"));
    await expect(submission.submitCancellation(ASSIGNMENT_ID, submissionContext(h.unsigned))).rejects.toThrow("owner unreachable");
    submit.mockRestore();
    expect(await h.ledger.recoverableConversationCancellations()).toEqual([h.dispatch.envelope]);
    // owner 已耐久处理、本地尚未落退休记录：重提同一证明按耐久重放成功，随即退休
    await h.journal.submitCancelProof(ASSIGNMENT_ID, (await h.ledger.cancelProof(ASSIGNMENT_ID))!, submissionContext(h.unsigned));
    expect(await h.journal.currentState(RUN_ID)).toBe("cancelled");
    await expect(submission.submitCancellation(ASSIGNMENT_ID, submissionContext(h.unsigned))).resolves.toBe(true);
    if (v2) {
      expect(await candidates(h)).toEqual([]);
      expect(await h.ledger.recoverableConversationCancellations()).toEqual([]);
      expect(await h.ledger.hasPendingTicketCancellation(ASSIGNMENT_ID)).toBe(false);
      // 退休可重复，结果不变
      await expect(h.ledger.markTicketCancellationProofOwnerAccepted(ASSIGNMENT_ID)).resolves.toBe(true);
    } else {
      // 旧写法写不出退休记录：义务保留，恢复时照旧重提，owner 按耐久重放处理
      expect(await candidates(h)).toEqual([ASSIGNMENT_ID]);
      expect(await h.ledger.recoverableConversationCancellations()).toEqual([h.dispatch.envelope]);
      await expect(submission.submitCancellation(ASSIGNMENT_ID, submissionContext(h.unsigned))).resolves.toBe(true);
    }
  });

  it("refuses to retire a ticket cancellation before the halted proof exists", async () => {
    const h = await createHarness({ assignmentRecordV2Writes: true });
    await h.ledger.dispatch(h.dispatch.envelope, h.dispatch.activation, ownerContext(ASSIGNMENT_ID, "executor.dispatch"));
    await expect(h.ledger.markTicketCancellationProofOwnerAccepted(ASSIGNMENT_ID)).rejects.toThrow("before its durable halted proof");
    expect(await candidates(h)).toEqual([ASSIGNMENT_ID]);
  });

  it("keeps an assignment whose record fails validation in the directory so recovery reports it", async () => {
    const h = await createHarness();
    await h.ledger.dispatch(h.dispatch.envelope, h.dispatch.activation, ownerContext(ASSIGNMENT_ID, "executor.dispatch"));
    // 不登记任何派生投影的写者写下一条没有前缀的执行记录
    const raw = new FileAuthorityCommitLog(h.log.rootDir, h.artifacts, { clock: () => NOW, lockWaitMs: 2_000 });
    try {
      await raw.append<unknown>([{ stream: "assignment:broken", body: { recordSeq: 1, body: { v: 1, t: "started" } } }]);
    } finally { await raw.stopStorageMaintenance(); }
    expect(await candidates(h)).toEqual(expect.arrayContaining(["broken", ASSIGNMENT_ID]));
    await expect(h.ledger.recoverableConversationAssignments()).rejects.toThrow();
  });
});
