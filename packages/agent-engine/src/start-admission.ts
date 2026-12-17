import type { RunCommitChannel } from "./commit-channel.js";
import { isCurrentWriter, JournalOperationFailure, recordedParent } from "./journal-state-reducer.js";
import { DEFAULT_RECONCILE_WINDOW_MS, sharedBudgetExceeded } from "./retry-and-budget.js";
import { waitForPort } from "./run-limits.js";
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

/** A model pull can finish before its input cut is acknowledged. Either
 * the original receipt or the exact cut proves entry. Never wait for a
 * second opinion after a success, or hold the writer queue on a failed read. */
async function confirmFirstPull<T>(
  channel: RunCommitChannel | undefined, request: Extract<ExecutionStartRequest, { kind: "model" }>,
  receipt: Promise<void>, reply: Promise<T>, signal: AbortSignal,
): Promise<T> {
  const inspect = () => false;
  if (await Promise.race([receipt.then(() => true, inspect), reply.then(inspect, inspect)])) return reply;
  // Issue the read in claim order. Its completion is speculative and
  // cannot own the commit queue needed by a concurrent cancel or takeover.
  const readCut = (channel: RunCommitChannel) => channel.runSerialized(async () => ({ state: channel.snapshot() })).then(async ({ state }) => {
    const snap = await state;
    const cut = snap?.modelAdmission;
    if (snap?.runId !== request.runId || request.writerEpoch > channel.writerEpoch || !isCurrentWriter(snap, channel.writerEpoch) ||
        !cut || cut.attemptId !== request.attemptId || cut.appendCommandId !== request.appendCommandId ||
        !(cut.throughVersion >= (request.inputVersion ?? 0) && cut.throughVersion <= snap.version))
      throw new Error("The current writer cannot confirm the original model admission.");
  });
  try {
    const proof = channel ? Promise.any([receipt, readCut(channel)]) : receipt;
    if (!await waitForPort(proof, { signal, timeoutMs: DEFAULT_RECONCILE_WINDOW_MS })) {
      // A stalled read or receipt can outlive cancellation. Check the same
      // cut once at teardown, still accepting either original proof.
      if (!channel || !await waitForPort(Promise.any([proof, readCut(channel)])))
        throw new Error("The original model admission could not be confirmed in time.");
    }
  } catch (error) {
    throw new JournalOperationFailure(error instanceof AggregateError ? error.errors.at(-1) : error);
  }
  return reply;
}

/** Spend the callback once. A refusal before entry and a lost receipt
 * after entry have different meanings for every port. */
export function beginAtAuthority<T>(
  admit: StartAuthority | undefined, request: ExecutionStartRequest, signal: AbortSignal, begin: (deadlineAtMs?: number) => Promise<T>,
): Promise<T> {
  if (!admit) return Promise.reject(ExecutionStartRefusedError.unavailable());
  let receipt: ReturnType<AdmitStart>;
  const started = new Promise<{ reply: Promise<T> }>((resolve, reject) => {
    let open = true;
    const take = () => {
      if (!open) return false;
      open = false;
      signal.removeEventListener("abort", cancel);
      return true;
    };
    const cancelled = () => new ExecutionStartRefusedError("cancelled_before_dispatch", "cancelled", "Cancelled before execution.");
    const cancel = () => { if (take()) reject(cancelled()); };
    const failed = async (error: unknown) => {
      if (!take()) return;
      try { error = await startFailure(error, admit[owner]); }
      catch (cause) { error = cause; }
      reject(error instanceof ExecutionStartRefusedError || error instanceof StaleWriterEpochError ||
        error instanceof VersionConflictError ? error : new JournalOperationFailure(error));
    };
    const returned = () => {
      if (take()) reject(new JournalOperationFailure(new Error("Admission completed without a start or a refusal.")));
    };
    if (signal.aborted) return cancel();
    signal.addEventListener("abort", cancel, { once: true });
    try {
      receipt = admit(request, (deadline = request.deadlineAtMs) => {
        if (signal.aborted) throw cancelled();
        if (!take()) return;
        try {
          assertStartDeadline(deadline, request.approvalDeadlineMs);
          resolve({ reply: begin(deadline) });
        } catch (error) {
          reject(error);
          throw error; // An unspent request must leave no admission cut.
        }
      });
    } catch (error) {
      receipt = Promise.reject(error);
      void failed(error);
    }
    if (receipt) void receipt.then(returned, failed);
    else returned();
  });
  return started.then(({ reply }) => receipt && request.kind === "model" && request.attemptId
    ? confirmFirstPull(admit[owner], request, receipt, reply, signal) : reply);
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
