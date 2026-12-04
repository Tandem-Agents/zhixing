import { recordedParent } from "./journal-state-reducer.js";
import { StaleWriterEpochError, VersionConflictError, ExecutionStartRefusedError, type ExecutionStartRequest, type JournalRunSnapshot, type AdmitStart } from "./contracts.js";

export class JournalStartFailure extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "JournalStartFailure";
  }
}

export function beginAtAuthority<T>(
  admit: AdmitStart | undefined, request: ExecutionStartRequest, signal: AbortSignal, begin: () => Promise<T>,
): Promise<T> {
  if (!admit) return Promise.reject(ExecutionStartRefusedError.unavailable());
  return new Promise<T>((resolve, reject) => {
    let waiting = true;
    const deny = (err: unknown) => {
      if (!waiting) return;
      waiting = false;
      signal.removeEventListener("abort", cancel);
      reject(err instanceof ExecutionStartRefusedError || err instanceof StaleWriterEpochError || err instanceof VersionConflictError
        ? err : new JournalStartFailure(err));
    };
    const cancel = () => deny(new ExecutionStartRefusedError("cancelled_before_dispatch", "cancelled", "Cancelled before execution."));
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) { cancel(); return; }
    try {
      const ack = admit(request, () => {
        if (!waiting) return;
        if (signal.aborted) { cancel(); return; }
        waiting = false;
        try { resolve(begin()); } catch (err) { reject(err); }
        finally { signal.removeEventListener("abort", cancel); }
        // Return void to the journal. The tool result is already connected to the caller.
      });
      const checkAck = () => {
        if (waiting) deny(new Error("Admission completed without a start or a refusal."));
      };
      if (ack === undefined) checkAck();
      else void ack.then(checkAck, deny);
    } catch (err) { deny(err); }
  });
}

type StartScope = Pick<JournalRunSnapshot, "writerEpoch" | "closed" | "cancelAccepted" | "allToolsRevoked" |
  "revokedTools" | "facts" | "parentRunId" | "persistedSpec" | "detachedTransferIds">;

/** Storage supplies each requested run under the same authority as control commits. Memory never yields to another task. */
export function* admitExecutionStart(request: ExecutionStartRequest, begin: () => void): Generator<string, void, StartScope | undefined> {
  let id = request.runId;
  let visited: Set<string> | undefined;
  for (;;) {
    const state = yield id;
    if (id === request.runId && (!state || state.closed || state.writerEpoch !== request.writerEpoch)) {
      throw new StaleWriterEpochError(request.runId, request.writerEpoch, state?.writerEpoch ?? -1,
        state?.closed ? "The writer cannot start execution on a sealed run." : undefined);
    }
    if (!state) throw new ExecutionStartRefusedError("parent_authority_unavailable", "denied", "The foreground parent's permissions are unavailable.");
    if (id === request.runId && state.cancelAccepted) {
      throw new ExecutionStartRefusedError("cancelled_before_dispatch", "cancelled", "Cancellation is committed.");
    }
    if (request.kind === "model") break;
    if (state.allToolsRevoked || state.revokedTools?.includes(request.toolName)) {
      throw new ExecutionStartRefusedError("permission_revoked", "denied", "Tool permission has been revoked.");
    }
    const parent = recordedParent(state);
    if (!parent) break;
    const promotion = state.detachedTransferIds?.length === 0 ? undefined :
      state.facts.findLast(fact => fact.type === "subrun_promoted_to_background");
    if (promotion) {
      if (promotion.allowedTools && !promotion.allowedTools.includes(request.toolName)) {
        throw new ExecutionStartRefusedError("permission_revoked", "denied", "The background tool ceiling excludes this tool.");
      }
      break;
    }
    visited ??= new Set([id]);
    if (visited.has(parent)) throw new ExecutionStartRefusedError("parent_authority_unavailable", "denied", "The foreground ancestry contains a cycle.");
    visited.add(parent);
    id = parent;
  }
  begin();
}
