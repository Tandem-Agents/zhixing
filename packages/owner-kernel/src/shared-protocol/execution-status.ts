import type { DispatchEnvelope, DispatchResult, LedgerSnapshot, SupersedeProof } from "@zhixing-ai/core/contracts";
import { dispatchEnvelopeDigest, hasCurrentRuntime } from "@zhixing-ai/core/protocol";

type RecoveryJournal = {
  pendingSupersedes(): Promise<readonly { assignmentId: string; fence: { requestId: string } }[]>;
  reconcileStarted(id: string, ledger: LedgerSnapshot): Promise<void>;
  acceptDispatchRejection(result: Extract<DispatchResult, { outcome: "rejected-before-received" }>): Promise<void>;
};

/** A signed legacy request cannot enter the current engine. The existing fence
 * protocol, never the observation alone, proves that a replacement may run. */
export async function recoverExecution(
  ledger: LedgerSnapshot,
  envelope: DispatchEnvelope,
  state: string,
  journal: RecoveryJournal,
  dispatcher: { supersede(id: string, requestId: string): Promise<SupersedeProof> },
  uncertain: (id: string) => Promise<unknown>,
  stoppedProofKinds: readonly string[] = [],
) {
  const id = envelope.assignmentId;
  if (ledger.assignmentId !== id) throw new TypeError("Executor ledger snapshot names another assignment");
  if (ledger.rejection) {
    if (stoppedProofKinds.includes("dispatch-rejection")) return "observed" as const;
    await journal.acceptDispatchRejection(ledger.rejection);
    return "retired" as const;
  }

  const execution = ledger.execution;
  if (execution && (ledger.phase !== "started" || execution.inputDigest !== dispatchEnvelopeDigest(envelope)))
    throw Error("Execution report does not match the received assignment");

  if (!execution) {
    // A fence may have won just before cancellation. Retrieve that exact
    // proof so the journal can close the cancellation without requeueing.
    const legacy = !hasCurrentRuntime(envelope);
    if (ledger.phase === "supersede-fenced" ||
        (legacy && state === "dispatched" && (ledger.phase === "received" || ledger.phase === "unknown"))) {
      const pending = (await journal.pendingSupersedes()).find(item => item.assignmentId === id);
      if (!pending && ledger.phase === "supersede-fenced") return "observed" as const;
      const proof = await dispatcher.supersede(id, pending?.fence.requestId ?? `upgrade:${id}`);
      return proof.decision === "not-started-fenced" ? "retired" as const : "observed" as const;
    }
    if (!legacy || ledger.phase !== "started" || (state !== "running" && state !== "dispatched")) return;
  }

  if ((!execution || execution.status === "missing" || execution.status === "uncertain") && state !== "uncertain" && state !== "committed") {
    await uncertain(id);
    return "retired" as const;
  }
  if (state === "dispatched") {
    await journal.reconcileStarted(id, ledger);
    return "started" as const;
  }
  return "observed" as const;
}
