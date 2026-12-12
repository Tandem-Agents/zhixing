import { JournalOperationFailure, recordedParent } from "./journal-state-reducer.js";
import { sharedBudgetExceeded } from "./retry-and-budget.js";
import { StaleWriterEpochError, VersionConflictError, ExecutionStartRefusedError, type ExecutionStartRequest, type JournalAddress, type JournalRunSnapshot, type AdmitStart } from "./contracts.js";

export function rootBudgetCoordStreamId(rootLeaseId: string): string {
  return `__coord__:root:${rootLeaseId}`;
}

export function assertStartDeadline(deadlineAtMs?: number, approvalDeadlineMs?: number): void {
  const now = Date.now();
  if (deadlineAtMs !== undefined && now >= deadlineAtMs)
    throw new ExecutionStartRefusedError("deadline_exceeded", "cancelled", "The run deadline elapsed before execution.");
  if (approvalDeadlineMs !== undefined && approvalDeadlineMs > 0 && now >= approvalDeadlineMs)
    throw new ExecutionStartRefusedError("approval_expired", "cancelled", "The approval expired before execution.");
}

export function beginAtAuthority<T>(
  admit: AdmitStart | undefined, request: ExecutionStartRequest, signal: AbortSignal, begin: (deadlineAtMs?: number) => Promise<T>,
): Promise<T> {
  if (!admit) return Promise.reject(ExecutionStartRefusedError.unavailable());
  return new Promise<T>((resolve, reject) => {
    let waiting = true;
    let firstPull: Promise<T> | undefined;
    const cancelled = () => new ExecutionStartRefusedError("cancelled_before_dispatch", "cancelled", "Cancelled before execution.");
    const deny = (err: unknown) => {
      if (!waiting && !firstPull) return;
      waiting = false;
      signal.removeEventListener("abort", cancel);
      reject(err instanceof ExecutionStartRefusedError || err instanceof StaleWriterEpochError || err instanceof VersionConflictError
        ? err : new JournalOperationFailure(err));
    };
    const cancel = () => firstPull ? resolve(firstPull) : deny(cancelled());
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) { cancel(); return; }
    try {
      const ack = admit(request, (deadline = request.deadlineAtMs) => {
        if (signal.aborted) throw cancelled();
        if (!waiting) return;
        assertStartDeadline(deadline, request.approvalDeadlineMs);
        waiting = false;
        try {
          const result = begin(deadline);
          if (request.kind === "model") {
            // The initial pull has already started. Do not expose its frames until
            // the admission record is safe. Never hold the store waiting for I/O.
            firstPull = result;
            void result.catch(() => undefined);
          } else {
            signal.removeEventListener("abort", cancel);
            resolve(result);
          }
        } catch (error) {
          signal.removeEventListener("abort", cancel);
          reject(error);
          throw error;
        }
      });
      const checkAck = () => {
        if (waiting) deny(new Error("Admission completed without a start or a refusal."));
        if (firstPull) {
          signal.removeEventListener("abort", cancel);
          resolve(firstPull);
        }
      };
      if (ack === undefined) checkAck();
      else void ack.then(checkAck, deny);
    } catch (err) { deny(err); }
  });
}

type StartScope = Pick<JournalRunSnapshot, "writerEpoch" | "closed" | "runDeadlineAtMs" | "cancelAccepted" | "allToolsRevoked" | "coordinationState" |
  "revokedTools" | "facts" | "parentRunId" | "persistedSpec" | "detachedTransferIds"> & {
    readonly intentStates?: Readonly<Record<string, { readonly dispatchPermit?: string; readonly settledSnapshot?: unknown }>>;
  };

export function backgroundPromotion(state: StartScope) {
  return state.detachedTransferIds?.length === 0 ? undefined :
    state.facts.findLast(fact => fact.type === "subrun_promoted_to_background");
}

/** Storage supplies each requested run under the same authority as control commits. Memory never yields to another task. */
export function* admitExecutionStart(
  request: ExecutionStartRequest, begin: (deadlineAtMs?: number) => void, controlsOnly = false,
): Generator<JournalAddress, JournalRunSnapshot["modelAdmission"],
    StartScope & { readonly version: number } | undefined> {
  let id = request.runId;
  let modelAdmission: JournalRunSnapshot["modelAdmission"];
  let deadline = request.deadlineAtMs ?? Infinity;
  let root: string | undefined;
  let visited: Set<string> | undefined;
  for (;;) {
    const state = yield id;
    if (id === request.runId && (!state || state.closed || state.writerEpoch !== request.writerEpoch)) {
      throw new StaleWriterEpochError(request.runId, request.writerEpoch, state?.writerEpoch ?? -1,
        state?.closed ? "The writer cannot start execution on a sealed run." : undefined);
    }
    if (!state || state.closed) throw new ExecutionStartRefusedError("parent_authority_unavailable", "denied", "The foreground parent's permissions are unavailable.");
    deadline = Math.min(deadline, state.runDeadlineAtMs ?? Infinity);
    if (id === request.runId) {
      root = state.persistedSpec?.budgetSpec?.rootLeaseId;
      if (request.kind === "model" && request.attemptId && state.persistedSpec)
        modelAdmission = {
          attemptId: request.attemptId, throughVersion: state.version,
          ...(request.appendCommandId !== undefined && { appendCommandId: request.appendCommandId }),
        };
    }
    if (state.cancelAccepted) {
      throw new ExecutionStartRefusedError("cancelled_before_dispatch", "cancelled", "Cancellation is committed.");
    }
    if (id === request.runId && request.kind === "model" && request.inputVersion !== undefined) {
      // Inspect only facts after projection. Ordinary follow-ups wait for a turn boundary.
      for (let i = state.facts.length - 1; i >= 0; i--) {
        const fact = state.facts[i]!;
        if (fact.version <= request.inputVersion) break;
        if (fact.type === "input_accepted" && fact.kind === "steer")
          throw new ExecutionStartRefusedError("steer_pending", "cancelled", "The model request predates an accepted steer.");
      }
    }
    if (id === request.runId && request.kind === "tool" && request.callKey !== undefined && request.dispatchPermit !== undefined) {
      const intent = state.intentStates?.[request.callKey];
      if (intent && (intent.dispatchPermit !== request.dispatchPermit || intent.settledSnapshot))
        throw new ExecutionStartRefusedError("dispatch_superseded", "denied", "This execution no longer owns the dispatch.");
    }
    // Model and tool starts share the foreground cancellation boundary. A detached
    // child is its own controller even before the former parent's cascade arrives.
    if (request.kind === "tool" && !controlsOnly) {
      const header = state.persistedSpec;
      const implicit = id === request.runId && request.strategyTool === true &&
        header?.autoGrantStrategyMetaTools && !Object.hasOwn(header.toolIdentities ?? {}, request.toolName);
      if (!implicit && header?.allowedTools && !header.allowedTools.includes(request.toolName))
        throw new ExecutionStartRefusedError("permission_revoked", "denied", "Outside the current foreground authority.");
      if (id !== request.runId && (header?.policyAuthorityRequired ||
          header?.approvalRequiredTools?.includes(request.toolName) || header?.terminateAfterTools?.includes(request.toolName)) &&
          request.parentEpochs?.[id] !== state.writerEpoch)
        throw new ExecutionStartRefusedError("parent_authority_unavailable", "denied", "The current parent authority is not bound.");
    }
    if (request.kind === "tool" && (state.allToolsRevoked || state.revokedTools?.includes(request.toolName))) {
      throw new ExecutionStartRefusedError("permission_revoked", "denied", "Tool permission has been revoked.");
    }
    const parent = recordedParent(state);
    if (parent === undefined) break;
    const promotion = backgroundPromotion(state);
    if (promotion) {
      if (request.kind === "tool" && request.parentEpochs && !controlsOnly) {
        for (const [ancestor, epoch] of Object.entries(promotion.retainedPolicyEpochs ?? {})) {
          const observed = request.parentEpochs[ancestor];
          if (observed !== undefined && observed !== epoch)
            throw new ExecutionStartRefusedError("parent_authority_unavailable", "denied", "Stale authority at the promotion cut.");
        }
      }
      if (request.kind === "tool" && promotion.allowedTools && !promotion.allowedTools.includes(request.toolName)) {
        throw new ExecutionStartRefusedError("permission_revoked", "denied", "The background tool ceiling excludes this tool.");
      }
      break;
    }
    visited ??= new Set([id]);
    if (visited.has(parent)) throw new ExecutionStartRefusedError("parent_authority_unavailable", "denied", "The foreground ancestry contains a cycle.");
    visited.add(parent);
    id = parent;
  }
  if (root !== undefined && !controlsOnly && (request.kind === "model" || request.effectClass !== "pure_read")) {
    const account = yield { coordinationId: rootBudgetCoordStreamId(root) };
    if (sharedBudgetExceeded(account?.coordinationState, request.runId)) {
      throw new ExecutionStartRefusedError("budget_exceeded", "cancelled", "The shared hard budget has been exceeded.");
    }
  }
  assertStartDeadline(deadline, request.approvalDeadlineMs);
  // No promise boundary between the final checks and the first physical pull.
  // Record only an entry that actually ran, while the store still excludes commands.
  begin(deadline);
  return modelAdmission;
}
