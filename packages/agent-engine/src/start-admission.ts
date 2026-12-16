import type { RunCommitChannel } from "./commit-channel.js";
import { isCurrentWriter, JournalOperationFailure, recordedParent } from "./journal-state-reducer.js";
import { sharedBudgetExceeded } from "./retry-and-budget.js";
import { StaleWriterEpochError, VersionConflictError, ExecutionStartRefusedError, type ExecutionStartRequest, type JournalAddress, type JournalPort, type JournalRunSnapshot, type AdmitStart } from "./contracts.js";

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

const owner = Symbol("startOwner");
type StartAuthority = AdmitStart & { readonly [owner]?: RunCommitChannel };

/** A slot and a start can both be overtaken by a claim. Only the same live
 * driver can retry a superseded permit. A peer takes over the run instead. */
async function startFailure(error: unknown, channel?: RunCommitChannel): Promise<unknown> {
  if (channel && error instanceof StaleWriterEpochError && error.runId === channel.runId) {
    await channel.flushPendingOutcomes();
    if (channel.writerEpoch === error.currentEpoch && error.suppliedEpoch < error.currentEpoch)
      return new ExecutionStartRefusedError("writer_replaced_before_dispatch", "cancelled", "The dispatch permit was superseded before startup.");
  }
  return error;
}

export function driverAdmission(journal: JournalPort, channel: RunCommitChannel): Pick<JournalPort, "admitStart" | "tryAcquireExecutionSlot"> {
  return {
    admitStart: journal.admitStart && Object.assign(journal.admitStart.bind(journal), { [owner]: channel }),
    tryAcquireExecutionSlot: journal.tryAcquireExecutionSlot && (async request => {
      try { return await journal.tryAcquireExecutionSlot!(request); }
      catch (error) { throw await startFailure(error, channel); }
    }),
  };
}

export function beginAtAuthority<T>(
  admit: StartAuthority | undefined, request: ExecutionStartRequest, signal: AbortSignal, begin: (deadlineAtMs?: number) => Promise<T>,
): Promise<T> {
  if (!admit) return Promise.reject(ExecutionStartRefusedError.unavailable());
  return new Promise<T>((resolve, reject) => {
    // A tool owns its result on entry. Only a model pull waits for the journal's ordering cut.
    let pending: "unspent" | Promise<T> | undefined = "unspent";
    const cancelled = () => new ExecutionStartRefusedError("cancelled_before_dispatch", "cancelled", "Cancelled before execution.");
    const finish = () => {
      pending = undefined;
      signal.removeEventListener("abort", release);
    };
    const release = () => {
      if (pending === "unspent") reject(signal.aborted ? cancelled() :
        new JournalOperationFailure(new Error("Admission completed without a start or a refusal.")));
      else if (pending) resolve(pending);
      finish();
    };
    const failed = async (error: unknown) => {
      const entry = pending;
      if (!entry) return;
      try {
        const channel = admit[owner];
        if (entry === "unspent") {
          finish(); // Revoke the callback before any asynchronous claim check.
          error = await startFailure(error, channel);
        } else if (channel && request.kind === "model") {
          // A local claim can advance the live driver. A peer's epoch cannot confirm this pull.
          const state = await channel.runSerialized(() => channel.snapshot());
          const cut = state?.modelAdmission;
          if (state?.runId === request.runId && request.writerEpoch <= channel.writerEpoch && isCurrentWriter(state, channel.writerEpoch) &&
              request.attemptId && cut?.attemptId === request.attemptId && cut.appendCommandId === request.appendCommandId &&
              cut.throughVersion >= (request.inputVersion ?? 0) && cut.throughVersion <= state.version) return resolve(entry);
        }
      } catch (cause) { error = cause; }
      finally { finish(); }
      reject(entry === "unspent" && (error instanceof ExecutionStartRefusedError || error instanceof StaleWriterEpochError ||
        error instanceof VersionConflictError) ? error : new JournalOperationFailure(error));
    };
    if (signal.aborted) { release(); return; }
    signal.addEventListener("abort", release, { once: true });
    try {
      const ack = admit(request, (deadline = request.deadlineAtMs) => {
        if (signal.aborted) throw cancelled();
        if (pending !== "unspent") return;
        pending = undefined;
        try {
          assertStartDeadline(deadline, request.approvalDeadlineMs);
          const result = begin(deadline);
          if (request.kind === "model" && !signal.aborted) {
            pending = result;
            void result.catch(() => undefined);
          } else {
            finish();
            resolve(result);
          }
        } catch (error) {
          finish();
          reject(error);
          throw error;
        }
      });
      if (ack === undefined) release();
      else void ack.then(release, failed);
    } catch (error) { void failed(error); }
  });
}

type StartScope = Pick<JournalRunSnapshot, "writerEpoch" | "closed" | "runDeadlineAtMs" | "cancelAccepted" | "allToolsRevoked" | "coordinationState" |
  "revokedTools" | "facts" | "parentRunId" | "persistedSpec" | "detachedTransferIds" | "modelAdmission" | "inFlightTurn" | "parked"> & {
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
    // A projected request must include every steer. During its stream only
    // proven native absorption can admit a new early read past a steer.
    const through = request.kind === "model" ? request.inputVersion :
      !state.inFlightTurn && !state.parked ? state.modelAdmission?.throughVersion : undefined;
    if (id === request.runId && through !== undefined) {
      let absorbed: Set<string> | undefined;
      for (let i = state.facts.length - 1; i >= 0; i--) {
        const fact = state.facts[i]!;
        if (fact.version <= through) break;
        if (request.kind === "tool" && fact.type === "steer_absorbed" && fact.deliveryMode === "native_in_flight")
          (absorbed ??= new Set()).add(fact.commandId);
        if (fact.type === "input_accepted" && fact.kind === "steer" && !absorbed?.has(fact.commandId))
          throw new ExecutionStartRefusedError("steer_pending", "cancelled", "The request predates an accepted steer.");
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
