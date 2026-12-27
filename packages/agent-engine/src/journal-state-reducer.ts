import { createHash } from "node:crypto";
import { paymentReceipt } from "./attempt-state.js";
import type { ApprovalWaitOutcome, JournalDispatchState } from "./contracts.js";
import { intersectTerms } from "./policy-terms.js";
import { narrowLimits, RUN_LIMITS } from "./run-limits.js";
import { canonicalJsonStringify } from "./schema-validator.js";
import type { WriterIdentity, WriterStopState } from "./contracts.js";
import {
  CommandAlreadyAdmittedExternallyError,
  IdempotencyConflictError,
  VersionConflictError,
  StaleWriterEpochError,
  encodeNotificationSlotKey,
  getNotificationSlotRawId,
  parseNotificationSlotKey,
  resolveBufferedNotificationSlotKey,
  resolveConsumedNotificationSlotKey,
  type CanonicalItem,
  type CommandReceipt,
  type JournalPort,
  type JournalRecoveryCheckpoint,
  type DurableActiveWriterEntry,
  type DurableInFlightTurnState,
  type DurableParkedRunState,
  type DurablePendingTerminalAfterTurn,
  type ExternalJobCancelOutcome,
  type FactEvent,
  type JournalRecord,
  type NotificationSlotTarget,
  type JournalAddress,
  journalAddressId,
  type JournalRunSnapshot,
  type PersistedBudgetIntentRecord,
  type PersistedRunSpecHeader,
  type RunTerminal,
  type ToolCompletedOutcome,
  type ToolEffectClass,
} from "./contracts.js";

export function deepCloneAndFreeze<T>(value: T): T {
  const cloned = structuredClone(value);
  return deepFreezeInPlace(cloned);
}

// Only detached, recursively frozen plain data may have multiple owners.
// A caller's frozen shell, a Date or a Map cannot establish that property.
const detached = new WeakSet<object>();
export function acceptPublication<T extends object>(data: T): T {
  return detached.has(data) ? data : deepCloneAndFreeze(data);
}

export function publicationBatch<T extends readonly JournalRecord["entry"][]>(entries: T): T {
  const batch = structuredClone(entries);
  const check = { plain: true };
  freeze(batch, check);
  if (check.plain) {
    detached.add(batch);
    for (const entry of batch) {
      if (entry.kind === "canonical") detached.add(entry.item);
      if (entry.kind === "fact") {
        detached.add(entry.event);
        if (entry.event.type === "run_terminal") detached.add(entry.event.terminal);
      }
    }
  }
  return batch;
}

export function deepFreezeInPlace<T>(value: T): T { return freeze(value); }

function freeze<T>(value: T, check?: { plain: boolean }): T {
  if (value === null || typeof value !== "object") return value;
  if (check && !Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype) check.plain = false;
  if (value instanceof RegExp) return value;
  if (Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const prop of Object.values(value as Record<string, unknown>)) {
    freeze(prop, check);
  }
  return value;
}

export interface ReducedBufferedNotification {
  readonly requestId: string;
  readonly commandId?: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly version: number;
}

export function dictionary<T>(source?: Readonly<Record<string,T>>): Record<string,T> {
  return Object.assign(Object.create(null) as Record<string,T>, source);
}

export interface ReducedCommandReceiptEntry {
  readonly digest: string;
  readonly receipt: CommandReceipt;
}

/** The journal admits at most one recovery dispatch for an effect. */
export function beginWriterRecovery(
  dispatchPermit: string | undefined, recoveryAttemptCount: number, previous: WriterIdentity | undefined, previousStopped: boolean,
): WriterStopState {
  return {
    dispatchPermit, recoveryAttemptCount, writerLiveness: "alive",
    ...(!previousStopped ? { priorWriter: { dispatchPermit: previous?.dispatchPermit, dispatchVersion: previous?.dispatchVersion, jobId: previous?.jobId } } : {}),
  };
}

/** Every supplied selector must identify the writer. An unqualified call key covers only its first dispatch. */
export function identifiesWriter(writer: WriterIdentity, proof: WriterIdentity, switched: boolean): boolean {
  if (proof.dispatchPermit !== undefined && writer.dispatchPermit !== proof.dispatchPermit) return false;
  if (proof.dispatchVersion !== undefined && writer.dispatchVersion !== proof.dispatchVersion) return false;
  if (proof.jobId !== undefined && writer.jobId !== proof.jobId) return false;
  return !switched || proof.dispatchPermit !== undefined || proof.dispatchVersion !== undefined || proof.jobId !== undefined;
}

export function nextControlSeq(state: JournalRunSnapshot): number {
  return Math.max(state.facts.reduce((n, f) => Math.max(n, f.seq), 0),
    state.items.reduce((n, item) => Math.max(n, item.seq), 0)) + 1;
}

/** The dispatch identifies the result. A second source can add a stop,
 * never another result just because its summary or command id differs. */
export function recordedReceipt(head: JournalRunSnapshot, receipt: Extract<FactEvent, { type: "late_effect_reconciled" }>) {
  const current = head.checkpoint?.intentStates[receipt.callKey] ?? head.recoveredWriters?.[receipt.callKey];
  const switched = (current?.recoveryAttemptCount ?? 0) > 0;
  return head.facts.find((f): f is typeof receipt => {
    if (f.type !== "late_effect_reconciled" || f.callKey !== receipt.callKey) return false;
    if (f.effectIdempotencyKey !== undefined && receipt.effectIdempotencyKey !== undefined &&
        f.effectIdempotencyKey !== receipt.effectIdempotencyKey) return false;
    // A job number and a dispatch permit can both identify a single
    // operation without either report containing the other's selector.
    const matches = (owner?: WriterIdentity) => owner && identifiesWriter(owner, f, switched) &&
      identifiesWriter(owner, receipt, switched);
    return matches(current) || matches(current?.priorWriter) ||
      identifiesWriter(f, receipt, switched) || identifiesWriter(receipt, f, switched);
  });
}

export function applyWriterStop(state: WriterStopState, proof: WriterIdentity): void {
  const switched = state.recoveryAttemptCount > 0;
  if (state.priorWriter && identifiesWriter(state.priorWriter, proof, switched)) delete state.priorWriter;
  if (identifiesWriter(state, proof, switched)) state.writerLiveness = "terminated_verified";
}

export function writersStopped(state: WriterStopState): boolean {
  return state.writerLiveness === "terminated_verified" && !state.priorWriter;
}

export interface ReducedRunJournalState {
  lastOutcomeCommit?: { readonly version: number; readonly epoch: number; readonly digest: string; readonly timestampMs?: number; readonly endVersion?: number };
  readonly coordination?: true;
  readonly runId: string;
  readonly openInputId: string;
  readonly openPayloadDigest: string;
  persistedSpec?: PersistedRunSpecHeader;
  readonly parentRunId?: string;
  version: number;
  writerEpoch: number;
  closed: boolean;
  parked: boolean;
  cancelAccepted: boolean;
  compactedThroughVersion: number;
  terminal?: RunTerminal;
  parkedState: DurableParkedRunState | null;
  inFlightTurn?: DurableInFlightTurnState | null;
  pendingTerminalAfterTurn?: DurablePendingTerminalAfterTurn | null;
  coordinationState?: Readonly<Record<string, unknown>>;
  items: CanonicalItem[];
  facts: FactEvent[];
  records: JournalRecord[];
  activeWriters: Record<string, DurableActiveWriterEntry>;
  bufferedNotifications: Record<string, ReducedBufferedNotification>;
  consumedNotifications: Record<string, boolean>;
  approvalDecisions?: Record<string, ApprovalWaitOutcome>;
  notificationSlotByCommandId: Record<string, string>;
  detachedTransferIds: string[];
  runDeadlineAtMs?: number;
  commandReceipts: Record<string, ReducedCommandReceiptEntry>;
  revokedTools: string[];
  allToolsRevoked: boolean;
  forbiddenEffectKeys: string[];
  modelAdmission?: JournalRunSnapshot["modelAdmission"];
  consumedPermits: Record<string, true>;
  intentStates: Record<string, JournalDispatchState>;
  budgetIntents: Record<string, PersistedBudgetIntentRecord>;
  lastAppliedTxSeq?: number;
}

/** The latest relationship fact owns membership, including a successful retry after a failed spawn. */
export function childMembership(
  facts: readonly FactEvent[],
): Map<string, "foreground" | "detached" | "failed"> {
  type Relation = "foreground" | "detached" | "failed";
  const children = new Map<string, Relation>();
  const beforeSpawn = new Map<string, Relation>();
  for (const fact of facts) {
    if (fact.type === "subrun_spawned") {
      beforeSpawn.set(fact.childRunId, children.get(fact.childRunId) ?? "failed");
      children.set(fact.childRunId, "foreground");
    } else if (fact.type === "subrun_spawn_failed") {
      // A rejected duplicate must not erase an earlier relationship or its charges.
      children.set(fact.childRunId, beforeSpawn.get(fact.childRunId) ?? "failed");
      beforeSpawn.delete(fact.childRunId);
    } else if (fact.type === "subrun_detached_from_parent") {
      children.set(fact.childRunId, "detached");
      beforeSpawn.delete(fact.childRunId);
    }
  }
  return children;
}

function writerProjection(writer: JournalDispatchState): WriterStopState {
  return {
    recoveryAttemptCount: writer.recoveryAttemptCount,
    dispatchEpoch: writer.writerEpoch,
    ...(writer.acceptedJob?.controllerEpoch !== undefined && { controllerEpoch: writer.acceptedJob.controllerEpoch }),
    writerLiveness: writer.writerLiveness,
    ...(writer.dispatchPermit !== undefined ? { dispatchPermit: writer.dispatchPermit } : {}),
    ...(writer.dispatchVersion !== undefined ? { dispatchVersion: writer.dispatchVersion } : {}),
    ...(writer.jobId !== undefined ? { jobId: writer.jobId } : {}),
    ...(writer.priorWriter ? { priorWriter: { ...writer.priorWriter } } : {}),
  };
}

function recoveredWriterIndex(doc: Pick<JournalRecoveryCheckpoint, "intentStates">) {
  const writers = dictionary<WriterStopState>();
  for (const st of Object.values(doc.intentStates)) {
    if (st.recoveryAttemptCount || st.jobId !== undefined) writers[st.callKey] = writerProjection(st);
  }
  return writers;
}

/** The declared subtree effect orders sibling calls. Only the actual executor can own a writer. */
export function isEffectWriter(call: {effectClass: ToolEffectClass; isMetaWrapper?: boolean; foreground?: boolean}): boolean {
  return call.effectClass !== "pure_read" && !call.isMetaWrapper && !call.foreground;
}

/** A promise to check the epoch protects the target only after the old epoch has expired.
 * A predecessor is a separate dispatch and still needs its own evidence. */
export function commitExcluded(
  writer: Pick<JournalDispatchState, "writerEpoch" | "writerLiveness" | "finalCommitEpochFenced">,
  currentEpoch: number,
): boolean {
  return writer.writerLiveness === "terminated_verified" ||
    (writer.finalCommitEpochFenced === true && writer.writerEpoch < currentEpoch);
}

function updateWriterIndex(doc: ReducedRunJournalState, writer: JournalDispatchState): void {
  if (!isEffectWriter(writer)) return;
  if (commitExcluded(writer, doc.writerEpoch)) writer.writerLiveness = "terminated_verified";
  if (writersStopped(writer)) {
    delete doc.activeWriters[writer.callKey];
    return;
  }
  const prior = doc.activeWriters[writer.callKey];
  doc.activeWriters[writer.callKey] = {
    runId: doc.runId, callKey: writer.callKey, toolName: writer.toolName, effectIdempotencyKey: writer.effectIdempotencyKey,
    targetResources: writer.acceptedJob?.targetResources ?? writer.targetResources, conflictDomain: writer.conflictDomain,
    ...(writer.ownerSerialized && { ownerSerialized: true }),
    writerEpoch: writer.acceptedJob?.ownerEpoch ?? writer.writerEpoch,
    ...(writer.recoveryAttemptCount || writer.dispatchVersion !== undefined ? { writerScope: writerProjection(writer) } : {}),
    ...(writer.jobId !== undefined && !writer.priorWriter ? { jobId: writer.jobId } : {}),
    ...(writer.acceptedJob ? { deadlineMs: writer.acceptedJob.deadlineMs } :
      prior?.deadlineMs !== undefined && prior.jobId === writer.jobId ? { deadlineMs: prior.deadlineMs } : {}),
  };
}

/** The holder can supply a missing job binding. A notification cannot invent it. */
export function jobStopReported(
  facts: readonly FactEvent[], writer: WriterIdentity & Pick<JournalDispatchState, "callKey" | "recoveryAttemptCount">,
  match: ReturnType<typeof jobReceipt>,
): boolean {
  return match?.entry.payload.writerStopped === true || facts.some(f => (f.type === "writer_termination_verified" ||
    (f.type === "late_effect_reconciled" && f.writerStopped)) && f.callKey === writer.callKey &&
    identifiesWriter(writer, f, writer.recoveryAttemptCount > 0));
}

export function jobBindingEvidence(
  doc: Pick<JournalRunSnapshot, "facts" | "bufferedNotifications">, writer: JournalDispatchState, jobId: string,
) {
  const { callKey, dispatchPermit, dispatchVersion, recoveryAttemptCount } = writer;
  const match = jobReceipt(writer, jobId, key => doc.bufferedNotifications?.[key]);
  const stopped = jobStopReported(doc.facts, { callKey, dispatchPermit, dispatchVersion, recoveryAttemptCount, jobId }, match);
  return { match, stopped };
}

export type Completion = Pick<ToolCompletedOutcome, "content" | "writeReceipt" | "isError">;

/** Keep the issued result stable and bounded while the journal is read or retried. */
export function completionReceipt(outcome: Completion) {
  const text = typeof outcome.content === "string" ? outcome.content : outcome.content.find(part => part.type === "text")?.text;
  const fallback = outcome.writeReceipt?.committed ? "Write committed" : outcome.isError ? "Job failed" : "Job completed";
  return { outcomeSummary: (text || fallback).slice(0, 1024), isError: outcome.isError === true,
    ...(outcome.writeReceipt && { writeReceipt: { ...outcome.writeReceipt } }) };
}

/** Only the issuing dispatch or a matched notification can supply a result.
 * Its receipt can refine that identity, never substitute another operation. */
export function lateEffectEntries(
  head: JournalRunSnapshot, writer: Pick<JournalDispatchState,
    "callKey" | "dispatchPermit" | "dispatchVersion" | "effectIdempotencyKey" | "settledSnapshot">, jobId: string | undefined,
  evidence: { stopped?: boolean; match?: ReturnType<typeof jobReceipt>; completion?: ReturnType<typeof completionReceipt> },
  seq?: number,
): JournalRecord["entry"][] {
  const { match, stopped } = evidence;
  const outcome = match ? completionReceipt(match.entry.payload.outcome as ToolCompletedOutcome) : evidence.completion;
  if (!outcome || !sameEffect(writer, outcome) ||
      (writer.settledSnapshot && writer.settledSnapshot.status !== "uncertain")) return [];
  const { callKey, dispatchPermit, dispatchVersion, effectIdempotencyKey } = writer;
  const event = { channel: "fact" as const, type: "late_effect_reconciled" as const, runId: head.runId, callKey,
    dispatchPermit, dispatchVersion, jobId, effectIdempotencyKey, ...outcome, writerStopped: stopped,
    version: head.version + 1, seq: seq ?? nextControlSeq(head) };
  if (recordedReceipt(head, event)) return [];
  const entries: JournalRecord["entry"][] = [{ kind: "fact", event }];
  if (match && stopped) entries.push({ kind: "notification_consumed", requestId: getNotificationSlotRawId(match.slot),
    slot: match.slot, commandId: match.entry.commandId });
  return entries;
}

export type IssuedWriter = WriterIdentity & { readonly writerEpoch: number };
export interface DispatchEvidence extends ExternalJobCancelOutcome {
  readonly noExternalJob?: boolean;
  readonly completion?: ReturnType<typeof completionReceipt>;
}

/** Join physical evidence to the issued operation at the current version.
 * A displaced holder may report its own result, never settle its replacement. */
export function writerEvidenceEntries(
  state: JournalRunSnapshot, issued: IssuedWriter & { readonly callKey: string }, evidence: DispatchEvidence,
): JournalRecord["entry"][] | undefined {
  const { callKey, writerEpoch, dispatchPermit, dispatchVersion, jobId } = issued;
  if (state.writerEpoch < writerEpoch || (dispatchPermit === undefined && dispatchVersion === undefined)) return;
  const matches = (writer: WriterIdentity) => identifiesWriter(writer, { dispatchPermit, dispatchVersion }, true) &&
    (jobId === undefined || writer.jobId === undefined || jobId === writer.jobId);
  const stop = (): JournalRecord["entry"] => ({ kind: "fact", event: {
    type: "writer_termination_verified", runId: state.runId, channel: "fact",
    seq: nextControlSeq(state), version: state.version + 1, callKey, dispatchPermit, dispatchVersion,
    evidence: "The original writer can no longer commit.",
  } });
  const current = state.checkpoint?.intentStates[callKey];
  if (!current || current.writerEpoch !== writerEpoch || !matches(current)) {
    // Private memory runs keep the dispatch fact only. It also identifies an
    // earlier execution after its stop obligation has already been discharged.
    const previous = current?.priorWriter;
    const sent = state.facts.findLast(f => f.type === "tool_dispatched" && f.callKey === callKey &&
      f.writerEpoch === writerEpoch && matches(f));
    const stopped = commitExcluded({ writerEpoch, writerLiveness: evidence.writerStopped ? "terminated_verified" : "alive",
      finalCommitEpochFenced: evidence.finalCommitEpochFenced }, state.writerEpoch);
    if (sent?.type === "tool_dispatched" && isEffectWriter(sent) && (!current ||
        (current.recoveryAttemptCount && sent.effectIdempotencyKey === current.effectIdempotencyKey &&
         sent.dispatchPermit !== current.dispatchPermit && (!previous || matches(previous))))) {
      const entries = lateEffectEntries(state, sent, jobId, { completion: evidence.completion, stopped });
      if (entries.length) return entries;
      if (stopped && (previous || !current) && !jobStopReported(state.facts, {
        callKey, dispatchPermit, dispatchVersion, jobId, recoveryAttemptCount: current?.recoveryAttemptCount ?? 0,
      }, undefined)) return [stop()];
      return [];
    }
    return previous && matches(previous) && stopped ? [stop()] : undefined;
  }
  if (jobId !== undefined && current.noExternalJob) return;
  const unbound = current.jobId === undefined && !current.noExternalJob;
  const discovered = jobId !== undefined && unbound;
  const noJob = evidence.noExternalJob && unbound && !current.recoveryAttemptCount;
  const binding = discovered ? jobBindingEvidence(state, current, jobId) : undefined;
  const live = current.writerLiveness !== "terminated_verified" && !binding?.stopped;
  const stopped = live && evidence.writerStopped === true;
  const fenced = live && !stopped && evidence.finalCommitEpochFenced === true && !current.finalCommitEpochFenced;
  const changes = lateEffectEntries(state, current, current.jobId ?? jobId, {
    completion: evidence.completion, match: state.closed ? binding?.match : undefined,
    stopped: binding?.stopped || evidence.writerStopped,
  });
  if (!changes.length && stopped) changes.push(stop());
  if (discovered || noJob || fenced) {
    const change = { kind: "writer_state_update" as const, callKey,
      ...(discovered && { jobId }), ...(noJob && { noExternalJob: true as const }), ...(fenced && { finalCommitEpochFenced: true }) };
    changes.push(...(discovered || noJob ? sealedJobChanges(state, change, changes) : [change]));
  }
  return changes;
}

/** Only an identified stopped writer or its effect-side fence releases the old write lease. */
export function hasVerifiedWriterStop(
  doc: Pick<ReducedRunJournalState, "activeWriters" | "intentStates" | "records" | "facts" | "bufferedNotifications">,
  callKey: string,
  jobId?: string,
): boolean {
  const st = doc.intentStates[callKey];
  if (st && jobId !== undefined && st.jobId === undefined && !st.priorWriter && st.recoveryAttemptCount === 0) {
    // A timed-out local writer can learn its job identity after the terminal and
    // after a peer's proof. Only the actual holder can supply this missing binding.
    return jobBindingEvidence(doc, st, jobId).stopped;
  }
  if (doc.activeWriters[callKey] !== undefined) return false;
  if (st) {
    if (jobId !== undefined && st.jobId !== undefined && st.jobId !== jobId) {
      return false;
    }
    if (st.priorWriter || (jobId !== undefined && st.recoveryAttemptCount > 0 && st.jobId !== jobId)) return false;
    return st.writerLiveness === "terminated_verified";
  }
  // A direct memory run retains the actual dispatch fact. Its holder supplies the job binding when known.
  const issued = doc.facts.findLast(e => e.type === "tool_dispatched" && e.callKey === callKey);
  const permit = issued?.type === "tool_dispatched" ? issued.dispatchPermit : undefined;
  const record = permit === undefined
    ? doc.records.findLast(r => r.entry.kind === "dispatch_intent" && r.entry.callKey === callKey)
    : undefined;
  const intent = record?.entry.kind === "dispatch_intent" ? record.entry : undefined;
  const writer: WriterIdentity = {
    jobId,
    dispatchPermit: permit ?? intent?.dispatchPermit,
    dispatchVersion: intent && intent.dispatchPermit === undefined ? record?.version : undefined,
  };
  const switched = (intent?.recoveryAttemptCount ?? 0) > 0;
  const fact = doc.facts.findLast(e => {
    if (e.type === "tool_dispatched") return e.callKey === callKey;
    if (e.type !== "writer_termination_verified" && !(e.type === "late_effect_reconciled" && e.writerStopped)) return false;
    return e.callKey === callKey && identifiesWriter(writer, e, switched);
  });
  const confirmed = fact !== undefined && fact.type !== "tool_dispatched";
  for (let i = doc.records.length - 1; i >= 0; i--) {
    const r = doc.records[i]!;
    if (fact && fact.version > r.version) break;
    const entry = r.entry;
    if ((entry.kind !== "writer_state_update" && entry.kind !== "dispatch_intent") || entry.callKey !== callKey) continue;
    if (!identifiesWriter(writer, entry, switched)) continue;
    if (entry.writerLiveness === "terminated_verified") return true;
    if (entry.writerLiveness === "alive") return false;
  }
  return confirmed;
}

export function isInternalCoordinationStreamId(runId: string): boolean {
  return runId.startsWith("__coord__:");
}

export function createInitialReducedRunState(input: {
  readonly runId: JournalAddress;
  readonly inputId: string;
  readonly payloadDigest: string;
  readonly writerEpoch: number;
  readonly persistedSpec?: PersistedRunSpecHeader;
  readonly nowMs?: number;
  readonly freezeSpec?: boolean;
}): ReducedRunJournalState {
  const deadlineMs = input.persistedSpec?.limits?.deadlineMs;
  const now = input.nowMs ?? Date.now();
  const frozenSpec = input.persistedSpec
    ? input.freezeSpec !== false
      ? deepCloneAndFreeze(input.persistedSpec)
      : input.persistedSpec
    : undefined;
  return {
    runId: journalAddressId(input.runId),
    ...(typeof input.runId === "object" ? {coordination:true as const} : {}),
    openInputId: input.inputId,
    openPayloadDigest: input.payloadDigest,
    ...(frozenSpec ? { persistedSpec: frozenSpec } : {}),
    ...(frozenSpec?.parentRunId !== undefined ? { parentRunId: frozenSpec.parentRunId } : {}),
    version: 0,
    writerEpoch: input.writerEpoch,
    closed: false,
    parked: false,
    cancelAccepted: false,
    compactedThroughVersion: 0,
    parkedState: null,
    inFlightTurn: null,
    pendingTerminalAfterTurn: null,
    items: [],
    facts: [],
    records: [],
    activeWriters: dictionary(),
    bufferedNotifications: dictionary(),
    consumedNotifications: dictionary(),
    notificationSlotByCommandId: dictionary(),
    detachedTransferIds: [],
    ...(deadlineMs !== undefined && Number.isFinite(deadlineMs)
      ? { runDeadlineAtMs: now + Math.max(0, deadlineMs) }
      : {}),
    commandReceipts: dictionary(),
    revokedTools: [],
    allToolsRevoked: false,
    forbiddenEffectKeys: [],
    consumedPermits: dictionary(),
    intentStates: dictionary(),
    budgetIntents: dictionary(),
  };
}

/** A cut keeps its business projections. Use a vacated version to expose the original atomic result through ordinary reads. */
export function readRunRecords(doc: ReducedRunJournalState, fromVersion: number): JournalRecord[] {
  const rows = doc.records.filter(row => row.version > fromVersion);
  const receipt = doc.lastOutcomeCommit;
  if (!receipt || receipt.epoch !== doc.writerEpoch || receipt.timestampMs === undefined || receipt.endVersion === undefined) return rows;
  const cut = Math.min(doc.compactedThroughVersion, receipt.endVersion);
  if (fromVersion >= cut || receipt.version >= cut) return rows;

  let position = receipt.version + 1;
  for (const row of doc.records) {
    if (row.version < position) continue;
    if (row.version > position) break;
    if (++position > cut) return rows;
  }
  if (position > fromVersion) {
    const next = rows.findIndex(row => row.version > position);
    rows.splice(next < 0 ? rows.length : next, 0, {
      version: position, writerEpoch: receipt.epoch, timestampMs: receipt.timestampMs,
      entry: { kind: "compacted_outcome", fromVersion: receipt.version, digest: receipt.digest },
    });
  }
  return rows;
}

type BufferedDecision = { readonly commandId?: string; readonly version?: number; readonly payload: Readonly<Record<string, unknown>> };
type DecisionLookup = (slotKey: string) => BufferedDecision | undefined;
type JobNotice = Extract<JournalRecord["entry"], { kind: "buffered_notification" }>;
type JobSlot = Extract<NotificationSlotTarget, { jobId: string }>;
type JobHistory = Pick<JournalRecoveryCheckpoint, "intentStates" | "parkedState">;

export function sameEffect(call: { readonly effectIdempotencyKey?: string }, outcome?: Pick<Completion, "writeReceipt">) {
  const effect = outcome?.writeReceipt?.effectIdempotencyKey;
  return effect === undefined || effect === call.effectIdempotencyKey;
}

function jobCandidates(doc: JobHistory, jobId: string, outcome?: ToolCompletedOutcome) {
  const possible = new Set<string>();
  let confirmed = 0;
  for (const call of Object.values(doc.intentStates)) {
    if (call.foreground || call.isMetaWrapper || !sameEffect(call, outcome)) continue;
    if (call.jobId === jobId || call.priorWriter?.jobId === jobId) confirmed++;
    else if (call.noExternalJob || call.jobId !== undefined) continue;
    possible.add(call.callKey);
  }
  for (const pending of doc.parkedState?.pendingExternalJobs ?? []) {
    if (pending.foregroundChildId === undefined && pending.jobId === jobId && !doc.intentStates[pending.callKey] && sameEffect(pending, outcome)) {
      possible.add(pending.callKey);
      confirmed++;
    }
  }
  return { candidateCallKeys: [...possible], ...(confirmed > 1 && { ambiguousAtArrival: true }) };
}

/** Legacy stop commands can name a job without naming its call. Only
 * dispatches already issued at the proof's position may own the evidence. */
function applyAnonymousStop(doc: ReducedRunJournalState, proof: FactEvent, facts: readonly FactEvent[]) {
  if (proof.type !== "writer_termination_verified" || proof.callKey || proof.jobId === undefined) return;
  const issued = new Set<string>();
  for (const f of facts) if (f.type === "tool_dispatched" && f.version < proof.version &&
      f.dispatchPermit === doc.intentStates[f.callKey]?.dispatchPermit) issued.add(f.callKey);
  const owners = jobCandidates(doc, proof.jobId).candidateCallKeys.filter(key => issued.has(key) &&
    identifiesWriter(doc.intentStates[key] ?? {}, { dispatchPermit: proof.dispatchPermit, dispatchVersion: proof.dispatchVersion }, false));
  const call = owners.length === 1 && doc.intentStates[owners[0]!];
  if (call && call.jobId === proof.jobId) {
    applyWriterStop(call, proof);
    updateWriterIndex(doc, call);
  }
}

/** A job number belongs to the issuing tool. Freeze the possible calls at the
 * notification cut. A later dispatch cannot acquire an earlier completion. */
function addressJob(doc: JobHistory, entry: JobNotice, slot: JobSlot): JobNotice {
  const { payload } = entry;
  if (Array.isArray(payload.candidateCallKeys)) return entry;
  const { jobId } = slot;
  const callKey = slot.kind === "extjob_keyed" ? slot.callKey : payload.callKey;
  const outcome = payload.outcome as ToolCompletedOutcome | undefined;
  if (callKey !== undefined) {
    const issued = typeof callKey === "string" && doc.intentStates[callKey];
    if (typeof callKey !== "string" || !callKey || (payload.callKey !== undefined && payload.callKey !== callKey) ||
        (issued && !sameEffect(issued, outcome)))
      return { ...entry, payload: { ...payload, candidateCallKeys: [] } };
    return { ...entry, slot: { kind: "extjob_keyed", callKey, jobId } };
  }
  const scope = jobCandidates(doc, jobId, outcome);
  const { candidateCallKeys } = scope;
  if (!payload.ambiguousAtArrival && candidateCallKeys.length === 1)
    return { ...entry, slot: { kind: "extjob_keyed", callKey: candidateCallKeys[0]!, jobId } };
  return { ...entry, slot, payload: { ...payload, ...scope } };
}

/** A failed or drained operation can still own a job. Only its own binding
 * to another number or proof of no job removes it from a pending receipt. */
function* narrowJobNotices(
  pending: JournalRunSnapshot["bufferedNotifications"], callKey: string, jobId?: string,
) {
  for (const [key, entry] of Object.entries(pending ?? {})) {
    const { candidateCallKeys: candidates, ambiguousAtArrival } = entry.payload;
    if (ambiguousAtArrival || !Array.isArray(candidates) || !candidates.includes(callKey)) continue;
    const slot = parseNotificationSlotKey(key);
    if (slot?.kind !== "extjob_bare" || slot.jobId === jobId) continue;
    const remaining = (candidates as string[]).filter(candidate => candidate !== callKey);
    yield { key, slot, remaining, payload: { ...entry.payload, candidateCallKeys: remaining } };
  }
}

/** A sealed run may learn which call owned a completion from a different
 * call's reply. Record the newly attributable receipt with that reply. */
export function sealedJobChanges(
  head: JournalRunSnapshot, change: JobNotice | Extract<JournalRecord["entry"], { kind: "writer_state_update" }>,
  prefix: readonly JournalRecord["entry"][] = [],
): JournalRecord["entry"][] {
  const { checkpoint, terminal, bufferedNotifications } = head;
  if (!checkpoint || !terminal) return [change];
  const unresolved = terminal.unconfirmedEffects;
  const entries: JournalRecord["entry"][] = [];
  let seq = nextControlSeq(head) + prefix.filter(e => e.kind === "fact").length;
  function record(writer: JournalDispatchState, jobId: string, match: ReturnType<typeof jobReceipt>) {
    if (!match || writer.jobId !== jobId) return;
    const stopped = match.entry.payload.writerStopped === true;
    const version = head.version + prefix.length + entries.length;
    if (unresolved.some(e => e.callKey === writer.callKey)) {
      const facts = lateEffectEntries({ ...head, version }, writer, jobId, { match, stopped }, seq);
      if (facts.length) {
        entries.push(...facts);
        seq++;
        return;
      }
    }
    if (stopped && !writersStopped(writer)) entries.push({ kind: "fact", event: {
      channel: "fact", type: "writer_termination_verified", runId: head.runId, seq: seq++, version: version + 1,
      callKey: writer.callKey, dispatchPermit: writer.dispatchPermit, dispatchVersion: writer.dispatchVersion,
      jobId, evidence: "The original job and its in-flight writes have stopped.",
    } });
  }
  if (change.kind === "buffered_notification") {
    if (!change.slot || !("jobId" in change.slot)) return [];
    const notice = addressJob(checkpoint, change, change.slot);
    const slot = notice.slot;
    if (slot?.kind !== "extjob_keyed") {
      const { candidateCallKeys, ambiguousAtArrival } = notice.payload;
      return !ambiguousAtArrival && Array.isArray(candidateCallKeys) && candidateCallKeys.length ? [notice] : [];
    }
    const writer = checkpoint.intentStates[slot.callKey];
    if (!writer || writer.noExternalJob) return [];
    const match = matchJob(writer, slot, notice);
    if (match && writer.jobId === undefined && unresolved.some(e => e.callKey === writer.callKey)) return [notice];
    record(writer, slot.jobId, match);
  } else {
    entries.push(change);
    for (const { key, slot, remaining, payload } of narrowJobNotices(bufferedNotifications, change.callKey, change.jobId)) {
      const owner = remaining.length === 1 && checkpoint.intentStates[remaining[0]!];
      if (owner) record(owner, slot.jobId, jobReceipt(owner, slot.jobId, id =>
        id === key ? { ...bufferedNotifications![key], payload } : bufferedNotifications?.[id]));
    }
  }
  return entries;
}

function matchesApproval(requestId: string, payload: Readonly<Record<string, unknown>>): boolean {
  return typeof payload.approved === "boolean" &&
    (payload.notificationKind === undefined || payload.notificationKind === "approval_decision") &&
    (payload.approvalRequestId === undefined || payload.approvalRequestId === requestId);
}

export function approvalOutcome(payload: Readonly<Record<string, unknown>>): ApprovalWaitOutcome {
  const { approved, reason, editedArgs } = payload;
  return {
    decision: approved === true ? "approved" : "denied",
    ...(typeof reason === "string" ? { reason } : {}),
    ...(editedArgs && typeof editedArgs === "object" && !Array.isArray(editedArgs)
      ? { editedArgs: editedArgs as Readonly<Record<string, unknown>> } : {}),
  };
}

export function matchingParkedDecision(target: { kind: "approval"; requestId: string }, lookup: DecisionLookup) {
  const direct = lookup(encodeNotificationSlotKey(target));
  return direct && matchesApproval(target.requestId, direct.payload) ? { slot: target, entry: direct } : undefined;
}

type JobSubject = { readonly callKey: string; readonly effectIdempotencyKey?: string };
function matchJob(call: JobSubject, slot: JobSlot, entry?: BufferedDecision) {
  if (!entry) return;
  const { notificationKind, outcome, candidateCallKeys: owners, ambiguousAtArrival, callKey, jobId } = entry.payload;
  if ((notificationKind !== undefined && notificationKind !== "external_job_result") ||
      (outcome as ToolCompletedOutcome | undefined)?.kind !== "completed" ||
      (jobId !== undefined && jobId !== slot.jobId) || (callKey !== undefined && callKey !== call.callKey) ||
      (slot.kind === "extjob_bare" && (ambiguousAtArrival || !Array.isArray(owners) || owners.length !== 1 || owners[0] !== call.callKey))) return;
  return sameEffect(call, outcome as ToolCompletedOutcome) ? { slot, entry } : undefined;
}

export function jobReceipt(call: JobSubject, jobId: string, lookup: DecisionLookup) {
  const read = (slot: JobSlot) => matchJob(call, slot, lookup(encodeNotificationSlotKey(slot)));
  const direct = read({ kind: "extjob_keyed", callKey: call.callKey, jobId });
  const bare = read({ kind: "extjob_bare", jobId });
  if (!direct || !bare) return direct ?? bare;
  const first = (bare.entry.version ?? Infinity) < (direct.entry.version ?? Infinity) ? bare : direct;
  if (bare.entry.payload.writerStopped !== true && direct.entry.payload.writerStopped !== true) return first;
  return { ...first, entry: { ...first.entry, payload: { ...first.entry.payload, writerStopped: true } } };
}

export function checkpointHasDecision(state: DurableParkedRunState, lookup: DecisionLookup): boolean {
  return state.pendingApprovals.some(a => matchingParkedDecision({ kind: "approval", requestId: a.ticket.requestId }, lookup)) ||
    state.pendingExternalJobs.some(j => j.foregroundChildId === undefined && jobReceipt(j, j.jobId, lookup));
}

export interface JournalAppendAttempt {
  readonly version: number;
  readonly epoch: number;
  readonly entries: readonly JournalRecord["entry"][];
}

export class JournalOperationFailure extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "JournalOperationFailure";
  }
}

export class UnconfirmedJournalAppend extends JournalOperationFailure {
  readonly code?: string;
  constructor(cause: unknown, readonly attempt: JournalAppendAttempt) {
    super(cause);
    this.name = "UnconfirmedJournalAppend";
    if (cause && typeof cause === "object" && "code" in cause && typeof cause.code === "string") this.code = cause.code;
  }
}

// The confirmation request is transport metadata. Adapters may omit it from returned log entries.
function contentOf(entry: JournalRecord["entry"]): JournalRecord["entry"] {
  if (!entry.confirmOutcome) return entry;
  const { confirmOutcome: _request, ...content } = entry;
  return content;
}
export const outcomeDigest = (entries: readonly JournalRecord["entry"][]) =>
  createHash("sha256").update(canonicalJsonStringify(entries.map(contentOf))).digest("hex");

const sameEntry = (a: unknown, b: unknown) => canonicalJsonStringify(a) === canonicalJsonStringify(b);

/** A standalone recovery has no live driver queue. Only its own versioned
 * replay may store the result or attach the final spill metadata. */
export function replayOutcomeEntries(
  head: JournalRunSnapshot, epoch: number, permit: string,
  update: Extract<JournalRecord["entry"], { kind: "writer_state_update" }>,
): JournalRecord["entry"][] | undefined {
  const writer = head.checkpoint?.intentStates[update.callKey];
  if (!isCurrentWriter(head, epoch) || writer?.dispatchPermit !== permit) return;
  if (update.settledSnapshot && writer.settledSnapshot && sameEntry(update.settledSnapshot, writer.settledSnapshot))
    return [];
  if (!update.settledSnapshot && update.jobId !== undefined && writer.jobId === update.jobId &&
      update.acceptedJob && writer.acceptedJob && sameEntry(update.acceptedJob, writer.acceptedJob)) return [];
  return [update];
}

/** Inspect only the original CAS range. A gap after compaction is not evidence of a failed write. */
export async function inspectOutcome(journal: JournalPort, runId: string, attempt: JournalAppendAttempt,
  observed?: { readonly records: readonly JournalRecord[]; readonly snapshot: JournalRunSnapshot }): Promise<"committed" | "absent" | "unknown"> {
  const { version, epoch, entries } = attempt;
  const end = version + entries.length;
  const history = observed ? observed.records.filter(row => row.version <= observed.snapshot.version) : await journal.read(runId, version);
  for (const row of history) {
    if (row.version > version && row.writerEpoch === epoch && row.entry.kind === "compacted_outcome" && row.entry.fromVersion === version)
      return row.entry.digest === outcomeDigest(entries) ? "committed" : "unknown";
  }
  const rows = history.filter(row => row.version > version && row.version <= end);
  const at = new Map(rows.map(r => [r.version, r]));
  const exact = (entry: JournalRecord["entry"], i: number) => {
    const row = at.get(version + i + 1);
    return row?.writerEpoch === epoch && sameEntry(contentOf(row.entry), contentOf(entry));
  };
  if (entries.every(exact)) return "committed";
  const snap = observed?.snapshot ?? await journal.snapshot(runId);
  if (!snap) return "unknown";
  if (snap.writerEpoch !== epoch) throw new StaleWriterEpochError(runId, epoch, snap.writerEpoch);
  if (snap.version < version) return "unknown";
  if (snap.version < end) return "absent";
  const opening = openingInputIndex(snap, rows, false);
  const ownItems = opening === undefined && snap.facts.some(f => f.type === "run_opened") ? [] : snap.items.slice((opening ?? -1) + 1);
  const recordedItem = (item: CanonicalItem) => ownItems.some(known => known.seq === item.seq && sameEntry(known, item));
  const projected = (entry: JournalRecord["entry"], i: number): boolean => {
    if (entry.kind === "canonical") return recordedItem(entry.item);
    if (entry.kind === "fact") return snap.facts.some(f => f.version === version + i + 1 && sameEntry(f, entry.event));
    if (entry.kind !== "notification_consumed" || entry.slot?.kind !== "input") return false;
    const id = entry.slot.commandId;
    if (entry.commandId !== id || entry.requestId !== id) return false;
    // The reducer closes an input at its delivered canonical item. Compaction keeps that first effective
    // close at the item's position and can drop the redundant explicit close later in the same batch.
    return entries.some((source, n) => {
      if (n >= i || source.kind !== "canonical" || source.item.kind !== "user_input" ||
          source.item.commandId !== id || !recordedItem(source.item)) return false;
      const atDelivery = at.get(version + n + 1);
      const close = atDelivery?.entry;
      if (atDelivery?.writerEpoch === epoch && close?.kind === "notification_consumed" && close.commandId === id &&
          close.requestId === id && close.slot?.kind === "input" && close.slot.commandId === id) return true;
      // A full sealed cut drops slot markers. Require the recorded binding and the batch's own final receipt as well as the canonical input.
      return snap.closed && snap.notificationSlotByCommandId?.[id] === encodeNotificationSlotKey({ kind: "input", commandId: id }) &&
        entries.some((r, k) => r.kind === "command_receipt" && r.commandId === id && r.receipt.status === "consumed" && exact(r, k));
    });
  };

  const displaced = rows.some(row => {
    const intended = entries[row.version - version - 1];
    if (!intended) return false;
    const actual = row.entry;
    if (actual.kind === "compacted_outcome") return false;
    // These two kinds can replace another row at the same position during compaction.
    if (actual.kind === "command_receipt" || actual.kind === "notification_consumed") {
      const id = intended.kind === "canonical" && intended.item.kind === "user_input" ? intended.item.commandId :
        "commandId" in intended ? intended.commandId : undefined;
      return id !== undefined && actual.commandId !== undefined && id !== actual.commandId;
    }
    if (actual.kind !== intended.kind) return true;
    // Buffered payloads and opening bounds can be enriched without changing their original identities.
    if (actual.kind === "buffered_notification" && intended.kind === "buffered_notification") {
      return actual.requestId !== intended.requestId || actual.commandId !== intended.commandId;
    }
    if (actual.kind === "fact" && actual.event.type === "run_opened") {
      return intended.kind !== "fact" || intended.event.type !== "run_opened" || actual.event.seq !== intended.event.seq;
    }
    if (actual.kind === "writer_claim" && intended.kind === "writer_claim") return actual.claimId !== intended.claimId;
    return !sameEntry(contentOf(actual), contentOf(intended));
  });
  if (displaced) return entries.some((entry, i) => !exact(entry, i) && projected(entry, i)) ? "unknown" : "absent";
  return entries.every((entry, i) => exact(entry, i) || projected(entry, i)) ? "committed" : "unknown";
}

export function definitiveAppendError(error: unknown): boolean {
  return error instanceof VersionConflictError || error instanceof StaleWriterEpochError ||
    error instanceof IdempotencyConflictError || error instanceof CommandAlreadyAdmittedExternallyError;
}

/** A keyed admission can be proved without a raw log range. Later consumption
 * still needs the original canonical or notification binding. */
export async function checkCommandAdmission(journal: JournalPort, runId: string, entries: readonly JournalRecord["entry"][]) {
  if (entries.some(e => e.kind === "canonical" || e.kind === "notification_consumed")) return;
  const proposed = entries.find(e => e.kind === "command_receipt");
  if (!proposed) return;
  const stored = await readJournalCommandReceipt(journal, runId, proposed.commandId);
  if (!stored) return;
  if (stored.digest !== proposed.digest) throw new IdempotencyConflictError(proposed.commandId);
  throw new CommandAlreadyAdmittedExternallyError(proposed.commandId, stored.receipt);
}

/** Only an exact position confirms this writer's own sequence and callbacks. */
export function appendCommandBatch(journal: JournalPort, runId: string, version: number, epoch: number, entries: readonly JournalRecord["entry"][]) {
  if (entries.at(-1)?.kind !== "command_receipt") return journal.append(runId, version, epoch, entries);
  const readback = async (error: unknown) => {
    if (definitiveAppendError(error)) throw error;
    let observed: Awaited<ReturnType<typeof inspectOutcome>> = "unknown";
    try { observed = await inspectOutcome(journal, runId, { version, epoch, entries }); }
    catch (readError) {
      if (readError instanceof StaleWriterEpochError) throw readError;
    }
    if (observed === "unknown") {
      try { await checkCommandAdmission(journal, runId, entries); }
      catch (cause) { if (definitiveAppendError(cause)) throw cause; }
      throw new UnconfirmedJournalAppend(error, { version, epoch, entries });
    }
    if (observed === "absent") throw error;
    return { version: version + entries.length };
  };
  try { return journal.append(runId, version, epoch, entries).catch(readback); }
  catch (error) { return readback(error); }
}

/** Version belongs to the run that owns the attempt. Descendants can inherit IDs, not an ancestor's version. */
export function attemptsBeforeLocalPromotion(
  version: number | undefined, recorded: Iterable<string> | undefined,
  attempts: JournalRunSnapshot["budgetIntents"] | readonly PersistedBudgetIntentRecord[],
): Set<string> {
  const ids = new Set(recorded);
  if (version !== undefined && ids.size === 0) {
    for (const attempt of Array.isArray(attempts) ? attempts : Object.values(attempts ?? {})) {
      if (attempt.firstVersion !== undefined && attempt.firstVersion < version) ids.add(attempt.attemptId);
    }
  }
  return ids;
}

export function recordedParent(state: Pick<JournalRunSnapshot, "parentRunId" | "persistedSpec"> | undefined): string | undefined {
  return state?.parentRunId ?? state?.persistedSpec?.parentRunId;
}

/** The command receipt may already be consumed. Its restriction remains in force. */
export function applyRevocation(state: { revokedTools: string[] | Set<string>; allToolsRevoked: boolean }, name?: string): boolean {
  if (name === undefined) {
    if (state.allToolsRevoked) return false;
    state.allToolsRevoked = true;
  } else if (Array.isArray(state.revokedTools)) {
    if (state.revokedTools.includes(name)) return false;
    state.revokedTools.push(name);
  } else {
    if (state.revokedTools.has(name)) return false;
    state.revokedTools.add(name);
  }
  return true;
}

function applyRevocationFact(state: Parameters<typeof applyRevocation>[0], fact: FactEvent): void {
  if (fact.type === "permission_revoked") applyRevocation(state, fact.toolName);
  if (fact.type !== "run_opened" || !fact.inheritedRevocations) return;
  if (fact.inheritedRevocations === "all") applyRevocation(state);
  else for (const name of fact.inheritedRevocations) applyRevocation(state, name);
}

export type RunControlSnapshot = JournalRunSnapshot & Required<Pick<JournalRunSnapshot, "revokedTools" | "allToolsRevoked">>;

/** A forwarding journal may omit either projection independently of notifications
 * and checkpoints. Built-in snapshots always supply both, including the empty case. */
export function projectRunControls(snap: JournalRunSnapshot): RunControlSnapshot {
  const parentRunId = recordedParent(snap);
  const { revokedTools, allToolsRevoked } = snap;
  if (revokedTools !== undefined && allToolsRevoked !== undefined) {
    return snap.parentRunId === parentRunId ? snap as RunControlSnapshot
      : Object.freeze({ ...snap, parentRunId, revokedTools, allToolsRevoked });
  }
  const scope = { revokedTools: new Set(revokedTools), allToolsRevoked: allToolsRevoked ?? false };
  for (const fact of snap.facts) applyRevocationFact(scope, fact);
  return Object.freeze({ ...snap, ...(parentRunId !== undefined && { parentRunId }),
    revokedTools: Object.freeze([...scope.revokedTools]), allToolsRevoked: scope.allToolsRevoked });
}

export function isCurrentWriter(snap: JournalRunSnapshot | undefined, epoch: number): boolean {
  return snap !== undefined && !snap.closed && snap.writerEpoch === epoch;
}

/** Snapshot-only buffers must be restored before replaying the retained records. */
function* snapshotOnlyNotifications(snap: JournalRunSnapshot, records: readonly JournalRecord[]) {
  if (!snap.bufferedNotifications) return;
  const pending = Object.entries(snap.bufferedNotifications);
  if (!pending.length) return;
  const versions = new Set<number>();
  const commands = new Set<string>();
  const slots = new Set<string>();
  for (const { entry, version } of records) {
    if (entry.kind !== "buffered_notification") continue;
    versions.add(version);
    if (entry.commandId !== undefined) commands.add(entry.commandId);
    slots.add(resolveBufferedNotificationSlotKey(entry.requestId, entry.payload, entry.commandId, entry.slot));
  }
  for (const [key, entry] of pending) {
    const slotKey = parseNotificationSlotKey(key) ? key : resolveBufferedNotificationSlotKey(key, entry.payload, entry.commandId);
    const present = entry.version !== undefined ? versions.has(entry.version)
      : entry.commandId !== undefined ? commands.has(entry.commandId) : slots.has(slotKey);
    if (!present) yield { key, slotKey, entry };
  }
}

function replayBase(snap: JournalRunSnapshot, records: readonly JournalRecord[]) {
  const reduced = createInitialReducedRunState({
    runId: snap.runId,
    inputId: snap.openInputId ?? snap.runId,
    payloadDigest: "",
    writerEpoch: snap.writerEpoch,
    ...(snap.persistedSpec ? { persistedSpec: snap.persistedSpec } : {}),
    freezeSpec: false,
  });
  Object.assign(reduced.notificationSlotByCommandId, snap.notificationSlotByCommandId);
  for (const { key, slotKey, entry } of snapshotOnlyNotifications(snap, records)) {
    reduced.bufferedNotifications[slotKey] = {
      requestId: key,
      ...(entry.commandId !== undefined ? { commandId: entry.commandId } : {}),
      payload: entry.payload,
      version: entry.version ?? 0,
    };
    if (entry.commandId !== undefined) {
      reduced.notificationSlotByCommandId[entry.commandId] = slotKey;
    }
  }

  return reduced;
}

/** A partial live delta and a checkpoint without a buffer use the same slot owners. */
export function reduceNotifications(snap: JournalRunSnapshot, records: readonly JournalRecord[]) {
  const reduced = replayBase(snap, records);
  for (const { entry, version, writerEpoch } of records) {
    if (entry.kind !== "buffered_notification" && entry.kind !== "notification_consumed") continue;
    reduced.version = version - 1;
    applyJournalEntriesToState(reduced, writerEpoch, [entry], { storeRecords: false, cloneAndFreezeEntries: false });
  }
  return reduced;
}

/** The caller consumes one recovery projection. A journal implementing only the
 * base snapshot contract is reduced here, never by the execution driver. */
export async function readRecoveryView(journal: JournalPort, runId: string, initial?: JournalRunSnapshot) {
  const first = initial ?? await journal.snapshot(runId, { checkpoint: true });
  if (!first) return;
  if (first.checkpoint?.approvalDecisions && first.bufferedNotifications && first.inFlightTurn !== undefined &&
      first.pendingTerminalAfterTurn !== undefined && first.budgetIntents && first.forbiddenEffectKeys) {
    const snapshot = projectRunControls(first);
    return {
      snapshot, openingIndex: openingInputIndex(snapshot, []),
      reduced: {
        ...first.checkpoint, bufferedNotifications: first.bufferedNotifications,
        revokedTools: snapshot.revokedTools, allToolsRevoked: snapshot.allToolsRevoked,
        inFlightTurn: first.inFlightTurn, pendingTerminalAfterTurn: first.pendingTerminalAfterTurn,
        runDeadlineAtMs: first.runDeadlineAtMs, forbiddenEffectKeys: first.forbiddenEffectKeys, budgetIntents: first.budgetIntents,
      },
    };
  }
  const view = await readRunJournalView(journal, runId, undefined, first);
  if (!view) return;
  const { snapshot: snap, records } = view;
  const { index: openingIndex, normalizedFacts } = projectOpening(snap, records);
  const facts = normalizedFacts ?? snap.facts;
  const reduced = replayBase(snap, records);
  reduced.revokedTools = [...snap.revokedTools];
  reduced.allToolsRevoked = snap.allToolsRevoked;
  reduced.forbiddenEffectKeys = [...(snap.forbiddenEffectKeys ?? [])];
  for (const rec of records) {
    reduced.version = rec.version - 1;
    applyJournalEntriesToState(reduced, rec.writerEpoch, [rec.entry], {
      nowMs: rec.timestampMs,
      cloneAndFreezeEntries: false,
      storeRecords: false,
      skipItemsAndFactsPush: true, replayFacts: facts,
      openingInputSeq: openingIndex !== undefined ? snap.items[openingIndex]!.seq : undefined,
    });
  }

  for (const [callKey, writer] of Object.entries(snap.recoveredWriters ?? {})) {
    const current = reduced.intentStates[callKey];
    if (current) {
      current.writerLiveness = writer.writerLiveness;
      current.priorWriter = writer.priorWriter;
    }
  }
  const budgetIntents = snap.budgetIntents ?? chargesAt(reduced.budgetIntents, Date.now());
  const inFlightTurn = snap.inFlightTurn === undefined ? reduced.inFlightTurn : snap.inFlightTurn;
  const pendingTerminalAfterTurn = snap.pendingTerminalAfterTurn === undefined
    ? reduced.pendingTerminalAfterTurn : snap.pendingTerminalAfterTurn;
  return {
    snapshot: { ...snap, facts, budgetIntents, inFlightTurn, pendingTerminalAfterTurn }, openingIndex,
    reduced: { ...reduced, ...snap.checkpoint, inFlightTurn, pendingTerminalAfterTurn, budgetIntents,
      approvalDecisions: snap.checkpoint?.approvalDecisions ?? reduced.approvalDecisions,
      bufferedNotifications: snap.bufferedNotifications ?? reduced.bufferedNotifications,
      forbiddenEffectKeys: snap.forbiddenEffectKeys ?? reduced.forbiddenEffectKeys },
  };
}

/** Read retained records and projections at one committed version, including compacted tails. */
export async function readRunJournalView(journal: JournalPort, runId: string, initialRecords?: readonly JournalRecord[],
  initial?: JournalRunSnapshot, fromVersion = 0) {
  let anchor = initial ?? await journal.snapshot(runId);
  if (!anchor) return undefined;
  if (initialRecords && initialRecords.at(-1)?.version === anchor.version) {
    return { snapshot: projectRunControls(anchor), records: initialRecords };
  }
  for (let attempt = 0; ; attempt++) {
    const records = await journal.read(runId, fromVersion);
    const snapshot = await journal.snapshot(runId, initial ? { checkpoint: true } : undefined);
    if (!snapshot) return undefined;
    const tail = records.at(-1)?.version ?? 0;
    if (tail === snapshot.version ||
        (tail < snapshot.version && snapshot.version === anchor.version && snapshot.writerEpoch === anchor.writerEpoch)) {
      return { snapshot: projectRunControls(snapshot), records };
    }
    if (attempt >= 7) throw new VersionConflictError(runId, anchor.version, snapshot.version);
    anchor = snapshot;
  }
}

/** Look up the authoritative receipt; narrow journals expose the same facts through read(). */
export async function readJournalCommandReceipt(
  journal: JournalPort, runId: string, commandId: string,
): Promise<ReducedCommandReceiptEntry | undefined> {
  if (journal.getCommandReceipt) return journal.getCommandReceipt(runId, commandId);
  const initial = await journal.read(runId);
  const last = initial.findLast(({ entry }) => entry.kind === "command_receipt" && entry.commandId === commandId)?.entry;
  if (last?.kind !== "command_receipt") return undefined;
  if (last.receipt.status === "consumed" || last.receipt.status === "sealed_unconsumed") {
    return { digest: last.digest, receipt: last.receipt };
  }
  const state = createInitialReducedRunState({ runId, inputId: "", payloadDigest: "", writerEpoch: 0 });
  const view = await readRunJournalView(journal, runId, initial);
  if (!view) return undefined;
  const { snapshot: snap, records } = view;
  const boundary = openingInputIndex(snap, records);
  const delivered = snap.items.find((item, n) => (boundary === undefined || n > boundary) &&
    item.kind === "user_input" && item.commandId === commandId);
  const options = { cloneAndFreezeEntries: false, storeRecords: false, skipItemsAndFactsPush: true,
    openingInputSeq: boundary !== undefined ? snap.items[boundary]!.seq : undefined };
  for (const { entry, writerEpoch } of records) {
    // A partial compact can keep the terminal row and drop an earlier committed delivery.
    if (delivered && entry.kind === "fact" && entry.event.type === "run_terminal" && delivered.seq < entry.event.seq)
      applyJournalEntriesToState(state, writerEpoch, [{ kind: "canonical", item: delivered }], options);
    applyJournalEntriesToState(state, writerEpoch, [entry], options);
  }
  const result = state.commandReceipts[commandId];
  if (result?.receipt.status === "accepted_in_run") {
    // A compacted log can retain the receipt while the consumption/terminal lives in its snapshot.
    if (delivered) applyJournalEntriesToState(state, snap.writerEpoch, [{ kind: "canonical", item: delivered }], options);
    const end = snap.facts.find((f) => f.type === "run_terminal");
    if (end) applyJournalEntriesToState(state, snap.writerEpoch, [{ kind: "fact", event: end }], options);
  }
  return state.commandReceipts[commandId];
}

/**
 * Validates command-receipt idempotency BEFORE version conflict so concurrent same-ID submissions
 * converge cleanly without duplicating admission facts or downgrading a consumed receipt.
 */
export function assertJournalPreconditions(
  state: Pick<ReducedRunJournalState, "runId" | "writerEpoch" | "commandReceipts" | "intentStates" | "persistedSpec">,
  entries: readonly JournalRecord["entry"][],
  writerEpoch: number,
): void {
  let dispatches: Map<string, Pick<JournalDispatchState, "sourceIndex" | "argsDigest" | "toolName" | "effectIdempotencyKey">> | undefined;
  let receipts: Map<string, string> | undefined;
  for (const entry of entries) {
    if (entry.kind === "dispatch_intent") {
      const prior = dispatches?.get(entry.callKey) ?? state.intentStates[entry.callKey];
      if (prior && (prior.toolName !== entry.toolName || prior.argsDigest !== entry.argsDigest ||
          prior.effectIdempotencyKey !== entry.effectIdempotencyKey ||
          (prior.sourceIndex !== undefined && entry.sourceIndex !== undefined && prior.sourceIndex !== entry.sourceIndex)))
        throw new Error("Conflicting dispatch identities for " + entry.callKey);
      (dispatches ??= new Map()).set(entry.callKey, prior?.sourceIndex !== undefined ? prior : entry);
    }
    if (entry.kind === "writer_claim" && entry.limits && state.persistedSpec)
      narrowLimits(state.persistedSpec.limits, entry.limits);
    if (entry.kind === "compacted_outcome") throw new Error("Compacted outcomes are read-only journal records.");
    if (entry.kind === "command_receipt") {
      const previous = receipts?.get(entry.commandId);
      if (previous !== undefined && previous !== entry.digest) throw new IdempotencyConflictError(entry.commandId);
      (receipts ??= new Map()).set(entry.commandId, entry.digest);
      const existingRec = Object.hasOwn(state.commandReceipts, entry.commandId) ? state.commandReceipts[entry.commandId] : undefined;
      if (existingRec) {
        if (existingRec.digest !== entry.digest) {
          throw new IdempotencyConflictError(entry.commandId);
        }
        const openingAt = entries.findIndex(e => e.kind === "fact" && e.event.type === "run_opened");
        const inputAt = openingBatchInput(entries, openingAt);
        const isConsumptionReceiptUpdate = entries.some(
          (e, index) =>
            (e.kind === "canonical" && (inputAt === undefined || index <= openingAt || index > inputAt) &&
              e.item.kind === "user_input" &&
              e.item.commandId === entry.commandId) ||
            (e.kind === "notification_consumed" &&
              e.commandId === entry.commandId &&
              !entries.some(
                (b) => b.kind === "buffered_notification" && b.commandId === entry.commandId,
              )),
        );
        if (!isConsumptionReceiptUpdate) {
          throw new CommandAlreadyAdmittedExternallyError(
            entry.commandId,
            deepCloneAndFreeze(existingRec.receipt),
          );
        }
      }
    }
  }
  for (const entry of entries) {
    if (entry.kind === "writer_claim" && (entry.previousWriterEpoch === undefined
      ? writerEpoch !== state.writerEpoch
      : entry.previousWriterEpoch !== state.writerEpoch || writerEpoch <= state.writerEpoch)) {
      throw new StaleWriterEpochError(state.runId, writerEpoch, state.writerEpoch);
    }
    if (entry.kind !== "fact") continue;
    const proof = entry.event;
    if (proof.type !== "writer_termination_verified" && !(proof.type === "late_effect_reconciled" && proof.writerStopped)) continue;
    if (proof.dispatchVersion !== undefined && (!Number.isSafeInteger(proof.dispatchVersion) || proof.dispatchVersion < 1)) {
      throw new Error("dispatchVersion must identify a committed dispatch_intent record.");
    }
    if (proof.jobId === undefined && proof.dispatchPermit === undefined && proof.dispatchVersion === undefined && (state.intentStates?.[proof.callKey]?.recoveryAttemptCount ?? 0) > 0) {
      throw new Error("Writer identity is ambiguous after recovery. Supply the writer's dispatchPermit or jobId, or the original dispatchVersion for a pre-permit writer.");
    }
  }

}

/**
 * Validate a bound decision against its committed ticket and first proposal before mutation.
 * Legacy bare consumption additionally requires unambiguous slot resolution.
 */
export function validateNotificationSlotsBeforeApply(
  state: Pick<
    ReducedRunJournalState,
    "bufferedNotifications" | "consumedNotifications" | "notificationSlotByCommandId" | "facts"
  >,
  entries: readonly JournalRecord["entry"][],
): void {
  if (!entries.some(e => e.kind === "notification_consumed" &&
    (e.approval || (e.slot === undefined && e.commandId === undefined)))) return;
  const simBuffered: Record<string, ReducedBufferedNotification> = {
    ...state.bufferedNotifications,
  };
  const simConsumed: Record<string, boolean> = { ...state.consumedNotifications };
  const simSlotByCmd: Record<string, string> = { ...(state.notificationSlotByCommandId ?? {}) };

  for (const entry of entries) {
    if (entry.kind === "buffered_notification") {
      const slotKey = resolveBufferedNotificationSlotKey(
        entry.requestId,
        entry.payload,
        entry.commandId,
        entry.slot,
      );
      const slot = parseNotificationSlotKey(slotKey);
      if (slot?.kind === "approval" && (entry.requestId !== slot.requestId ||
          !matchesApproval(slot.requestId, entry.payload))) continue;
      if (entry.commandId !== undefined) {
        simSlotByCmd[entry.commandId] = slotKey;
      }
      if (!simConsumed[slotKey] && simBuffered[slotKey] === undefined) {
        simBuffered[slotKey] = {
          requestId: entry.requestId,
          ...(entry.commandId !== undefined ? { commandId: entry.commandId } : {}),
          payload: entry.payload,
          version: 0,
        };
      }
    } else if (entry.kind === "notification_consumed") {
      const slotKey = resolveConsumedNotificationSlotKey(
        entry.requestId,
        entry.slot,
        (sk, reqCmdId) => {
          if (simBuffered[sk] === undefined || Boolean(simConsumed[sk])) return false;
          const bCmd = simBuffered[sk]?.commandId;
          if (reqCmdId !== undefined) return bCmd === reqCmdId;
          if (entry.commandId !== undefined && bCmd !== undefined && bCmd !== entry.commandId) {
            return false;
          }
          return true;
        },
        {
          ...(entry.commandId !== undefined ? { commandId: entry.commandId } : {}),
          slotKeyByCommandId: (cmdId) => simSlotByCmd[cmdId],
          hasKnownSlotForRequestId: (sk) =>
            simBuffered[sk] !== undefined || Boolean(simConsumed[sk]),
        },
      );
      const bufferedEntry = simBuffered[slotKey];
      if (entry.approval) {
        const request = state.facts.find(f => f.type === "approval_requested" && f.ticket.requestId === entry.requestId);
        if (request?.type !== "approval_requested" || (request.record && request.record.callKey !== entry.approval.callKey) ||
            entry.slot?.kind !== "approval" || entry.slot.requestId !== entry.requestId || simConsumed[slotKey] ||
            !bufferedEntry || (bufferedEntry.commandId ?? entry.requestId) !== entry.commandId ||
            !matchesApproval(entry.requestId, bufferedEntry.payload) ||
            !sameEntry(approvalOutcome(bufferedEntry.payload), approvalOutcome(entry.approval)))
          throw new Error("Approval decision does not match the outstanding invocation and notification.");
      }
      const ownedByOtherCommand =
        entry.commandId !== undefined &&
        bufferedEntry?.commandId !== undefined &&
        bufferedEntry.commandId !== entry.commandId;
      if (!ownedByOtherCommand) {
        if (entry.commandId !== undefined && simSlotByCmd[entry.commandId] === undefined) {
          simSlotByCmd[entry.commandId] = slotKey;
        }
        simConsumed[slotKey] = true;
        delete simBuffered[slotKey];
      }
    }
  }
}

function consumeReceipt(doc: ReducedRunJournalState, commandId: string,
  observe?: (commandId: string, outcome: ReducedCommandReceiptEntry) => void): void {
  const previous = doc.commandReceipts[commandId];
  if (previous?.receipt.status !== "accepted_in_run") return;
  const outcome: ReducedCommandReceiptEntry = { digest: previous.digest, receipt: { ...previous.receipt, status: "consumed" } };
  doc.commandReceipts[commandId] = outcome;
  observe?.(commandId, outcome);
}

/**
 * Pure single-source state reducer for `JournalRecord["entry"]` shared across `MemoryJournal`,
 * `FileTransactionalJournal`, and cold recovery reconstruction.
 */
export function applyJournalEntriesToState(
  doc: ReducedRunJournalState,
  writerEpoch: number,
  entries: readonly JournalRecord["entry"][],
  options?: {
    readonly nowMs?: number;
    readonly cloneAndFreezeEntries?: boolean;
    readonly confirmationDigest?: string;
    readonly storeRecords?: boolean;
    readonly skipItemsAndFactsPush?: boolean;
    readonly replayFacts?: readonly FactEvent[];
    readonly openingInputSeq?: number;
    readonly onImplicitConsumption?: (commandId: string, outcome: ReducedCommandReceiptEntry) => void;
    readonly onSlotClosed?: (slotKey: string, commandId?: string) => void;
  },
): void {
  const now = options?.nowMs ?? Date.now();
  const shouldFreeze = options?.cloneAndFreezeEntries !== false;
  const shouldStoreRecords = options?.storeRecords !== false;
  const skipItemsAndFactsPush = options?.skipItemsAndFactsPush === true;
  const isCoordStream = doc.coordination === true;
  const digest = options?.confirmationDigest ??
    (shouldStoreRecords && entries.some(entry => entry.confirmOutcome) ? outcomeDigest(entries) : undefined);
  if (writerEpoch > doc.writerEpoch) {
    doc.writerEpoch = writerEpoch;
    for (const key of Object.keys(doc.activeWriters)) {
      const writer = doc.intentStates[key];
      if (writer?.finalCommitEpochFenced) updateWriterIndex(doc, writer);
    }
  }

  // One writer serializes result batches. Control submissions do not replace its outstanding receipt.
  if (digest) {
    doc.lastOutcomeCommit = { version: doc.version, epoch: writerEpoch, digest, timestampMs: now, endVersion: doc.version + entries.length };
  }

  function bindJob(writer: JournalDispatchState, jobId: string | undefined) {
    if (writer.jobId !== undefined || writer.noExternalJob) return;
    if (jobId === undefined) writer.noExternalJob = true;
    else {
      writer.jobId = jobId;
      const source = options?.replayFacts ? { facts: options.replayFacts, bufferedNotifications: doc.bufferedNotifications } : doc;
      if (jobBindingEvidence(source, writer, jobId).stopped) writer.writerLiveness = "terminated_verified";
    }
    for (const { key, slot, remaining, payload } of narrowJobNotices(doc.bufferedNotifications, writer.callKey, jobId)) {
      if (!remaining.length) delete doc.bufferedNotifications[key];
      else doc.bufferedNotifications[key] = { ...doc.bufferedNotifications[key]!, payload };
      const sole = remaining.length === 1 && doc.intentStates[remaining[0]!];
      if (sole && sole.jobId === slot.jobId && jobReceipt(sole, slot.jobId, id => doc.bufferedNotifications[id])?.entry.payload.writerStopped === true) {
        applyWriterStop(sole, { jobId: slot.jobId });
        updateWriterIndex(doc, sole);
      }
    }
    if (jobId !== undefined || Object.values(doc.activeWriters).some(w => w.jobId !== undefined)) {
      const facts = options?.replayFacts ?? doc.facts;
      for (const proof of facts) if (proof.type === "writer_termination_verified" && !proof.callKey && proof.version <= doc.version)
        applyAnonymousStop(doc, proof, facts);
    }
  }

  let openingEnd = -1;
  for (const [index, rawEntry] of entries.entries()) {
    const content = contentOf(rawEntry);
    let entry = shouldFreeze ? deepCloneAndFreeze(content) : content;
    if (entry.kind === "fact" && entry.event.type === "run_opened") {
      openingEnd = openingBatchInput(entries, index) ?? -1;
      if (openingEnd >= 0 && entry.event.initialHistoryLength === undefined) {
        entry = { ...entry, event: { ...entry.event, initialHistoryLength: openingEnd - index - 1 } };
      }
    }
    // The epoch comparison is a submission precondition. Persist its outcome, which is replayable.
    if (entry.kind === "writer_claim") {
      const { previousWriterEpoch: _precondition, ...claim } = entry;
      entry = claim;
      const spec = doc.persistedSpec;
      if (spec && claim.policy) {
        doc.persistedSpec = { ...spec, ...intersectTerms(spec, claim.policy), autoGrantStrategyMetaTools: false };
      }
      if (spec && (claim.limits || claim.maxInputQueueSize !== undefined)) {
        const limits = claim.limits ? narrowLimits(spec.limits, claim.limits) : spec.limits;
        const cap = Math.min(limits?.maxInputQueueSize ?? RUN_LIMITS.maxInputQueueSize, claim.maxInputQueueSize ?? Infinity);
        doc.persistedSpec = { ...doc.persistedSpec!, limits: { ...limits, maxInputQueueSize: cap } };
      }
      if (claim.runDeadlineAtMs !== undefined && Number.isFinite(claim.runDeadlineAtMs))
        doc.runDeadlineAtMs = Math.min(doc.runDeadlineAtMs ?? Infinity, claim.runDeadlineAtMs);
    }
    let resolvedConsumedSlotKey: string | undefined;

    if (entry.kind === "buffered_notification") {
      const resolvedSlotKey = resolveBufferedNotificationSlotKey(
        entry.requestId,
        entry.payload,
        entry.commandId,
        entry.slot,
      );
      const parsedSlot = parseNotificationSlotKey(resolvedSlotKey);
      if (parsedSlot?.kind === "extjob_bare" || parsedSlot?.kind === "extjob_keyed") {
        const updated = addressJob(doc, entry, parsedSlot);
        entry = shouldFreeze ? deepFreezeInPlace(updated) : updated;
      } else if (entry.slot === undefined && parsedSlot) {
        const updated = { ...entry, slot: parsedSlot };
        entry = shouldFreeze ? deepCloneAndFreeze(updated) : updated;
      }
    } else if (entry.kind === "notification_consumed") {
      const entryCmdId = entry.commandId;
      const slotByCmd = (doc.notificationSlotByCommandId ??= {});
      resolvedConsumedSlotKey = resolveConsumedNotificationSlotKey(
        entry.requestId,
        entry.slot,
        (sk, reqCmdId) => {
          if (doc.bufferedNotifications[sk] === undefined || doc.consumedNotifications[sk]) {
            return false;
          }
          const bCmd = doc.bufferedNotifications[sk]?.commandId;
          if (reqCmdId !== undefined) return bCmd === reqCmdId;
          if (entryCmdId !== undefined && bCmd !== undefined && bCmd !== entryCmdId) {
            return false;
          }
          return true;
        },
        {
          ...(entryCmdId !== undefined ? { commandId: entryCmdId } : {}),
          slotKeyByCommandId: (cmdId) => slotByCmd[cmdId],
          hasKnownSlotForRequestId: (sk) =>
            doc.bufferedNotifications[sk] !== undefined || Boolean(doc.consumedNotifications[sk]),
        },
      );
      if (entry.slot === undefined) {
        const parsedSlot = parseNotificationSlotKey(resolvedConsumedSlotKey);
        if (parsedSlot) {
          const updated = { ...entry, slot: parsedSlot };
          entry = shouldFreeze ? deepCloneAndFreeze(updated) : updated;
        }
      }
    }

    doc.version += 1;
    const record: JournalRecord = {
      version: doc.version,
      writerEpoch,
      timestampMs: now,
      entry,
    };
    if (isCoordStream && entry.kind === "coordination_state") {
      // Compact internal coordination streams in place so repeated reserve/settle updates stay O(1) on disk.
      doc.records = [shouldFreeze ? deepFreezeInPlace(record) : record];
      doc.compactedThroughVersion = Math.max(0, doc.version - 1);
      doc.coordinationState = entry.doc;
      continue;
    }

    if (shouldStoreRecords) {
      doc.records.push(shouldFreeze ? deepFreezeInPlace(record) : record);
    }

    if (entry.kind === "coordination_state") {
      doc.coordinationState = entry.doc;
    } else if (entry.kind === "tool_catalog" && doc.persistedSpec) {
      // The opening digest, policy ceiling and any in-flight declaration stay fixed across catalog changes.
      const { catalogRev, toolIdentities, toolVersions } = entry;
      doc.persistedSpec = { ...doc.persistedSpec, catalogRev, toolIdentities, toolVersions };
    } else if (entry.kind === "canonical") {
      if (!skipItemsAndFactsPush) {
        doc.items.push(entry.item);
      }
      if (index <= openingEnd) continue;
      if (options?.openingInputSeq !== undefined && entry.item.seq <= options.openingInputSeq) continue;
      if (entry.item.kind === "assistant_turn") {
        doc.inFlightTurn = null;
      }
      if (entry.item.kind === "user_input") {
        if (doc.pendingTerminalAfterTurn?.reason === "natural_end_turn") {
          doc.pendingTerminalAfterTurn = null;
        }
        const consumedCmdId = entry.item.commandId;
        const inputSlotKey = encodeNotificationSlotKey({
          kind: "input",
          commandId: consumedCmdId,
        });
        const closedInput = !!doc.bufferedNotifications[inputSlotKey] && !doc.consumedNotifications[inputSlotKey];
        if (doc.bufferedNotifications[inputSlotKey]) {
          doc.consumedNotifications[inputSlotKey] = true;
          delete doc.bufferedNotifications[inputSlotKey];
        }
        consumeReceipt(doc, consumedCmdId, options?.onImplicitConsumption);
        if (closedInput) options?.onSlotClosed?.(inputSlotKey, consumedCmdId);
      }
    } else if (entry.kind === "dispatch_intent") {
      const prevIntent = doc.intentStates[entry.callKey];
      const nextAttempt = entry.recoveryAttemptCount ?? 0;
      const switched = prevIntent && nextAttempt > prevIntent.recoveryAttemptCount;
      // Old materialized states may predate dispatchVersion; unsettled intents retain their original journal record.
      const previous = switched && prevIntent.dispatchPermit === undefined && prevIntent.dispatchVersion === undefined
        ? { ...prevIntent, dispatchVersion: doc.records.findLast(r => r.version < doc.version &&
            r.entry.kind === "dispatch_intent" && r.entry.callKey === entry.callKey)?.version }
        : prevIntent;
      const priorWriter = switched
        ? beginWriterRecovery(entry.dispatchPermit, nextAttempt, previous,
            entry.previousWriterStopped === true || prevIntent.writerLiveness === "terminated_verified").priorWriter
        : prevIntent?.priorWriter;
      doc.intentStates[entry.callKey] = {
        ...(priorWriter ? { priorWriter } : {}),
        ...(entry.dispatchPermit === undefined ? { dispatchVersion: doc.version } : {}),
        callKey: entry.callKey,
        ...(entry.providerCallId !== undefined ? { providerCallId: entry.providerCallId } : {}),
        ...(entry.nested ? { nested: entry.nested } : {}),
        ...((entry.sourceIndex ?? prevIntent?.sourceIndex) !== undefined && { sourceIndex: entry.sourceIndex ?? prevIntent?.sourceIndex }),
        toolName: entry.toolName,
        ...(entry.toolVersion !== undefined ? { toolVersion: entry.toolVersion } : {}),
        effectClass: entry.effectClass ?? "external",
        effectIdempotencyKey: entry.effectIdempotencyKey,
        argsDigest: entry.argsDigest,
        ...(entry.args ? { args: entry.args } : {}),
        ...(entry.approval ? { approval: entry.approval } : {}),
        ...(entry.expectedResourceVersion !== undefined
          ? { expectedResourceVersion: entry.expectedResourceVersion }
          : {}),
        ...(entry.dispatchPermit !== undefined ? { dispatchPermit: entry.dispatchPermit } : {}),
        targetResources: entry.targetResources,
        conflictDomain: entry.conflictDomain,
        writerEpoch,
        ...(entry.isMetaWrapper || prevIntent?.isMetaWrapper ? { isMetaWrapper: true } : {}),
        ...(entry.executionMode && { executionMode: entry.executionMode }),
        ...(entry.ownerSerialized && { ownerSerialized: true }),
        ...(entry.supportsIdempotentReplay && { supportsIdempotentReplay: true }),
        ...(entry.foreground || prevIntent?.foreground ? { foreground: true } : {}),
        ...(entry.terminateAfterCall || prevIntent?.terminateAfterCall
          ? { terminateAfterCall: true }
          : {}),
        effectOutcome: entry.effectOutcome,
        writerLiveness: entry.writerLiveness,
        ...(entry.finalCommitEpochFenced !== undefined
          ? { finalCommitEpochFenced: entry.finalCommitEpochFenced }
          : {}),
        ...(prevIntent?.batchPlan ? { batchPlan: prevIntent.batchPlan, incrementalBatchPlan:prevIntent.incrementalBatchPlan } : {}),
        ...(prevIntent?.settledSnapshot ? { settledSnapshot: prevIntent.settledSnapshot } : {}),
        recoveryAttemptCount: Math.max(
          prevIntent?.recoveryAttemptCount ?? 0,
          entry.recoveryAttemptCount ?? 0,
        ),
      };
      if (
        entry.effectOutcome === "uncertain" &&
        !doc.forbiddenEffectKeys.includes(entry.effectIdempotencyKey)
      ) {
        doc.forbiddenEffectKeys.push(entry.effectIdempotencyKey);
      }
      const writer = doc.intentStates[entry.callKey]!;
      if (entry.jobId !== undefined) bindJob(writer, entry.jobId);
      updateWriterIndex(doc, writer);
    } else if (entry.kind === "writer_state_update") {
      const st = doc.intentStates[entry.callKey];
      // Older control messages paired a proof-only writer update with the public evidence fact.
      if (st && entry.writerLiveness === "terminated_verified" &&
          entry.effectOutcome === undefined && !entry.settledSnapshot && !entry.finalCommitEpochFenced) {
        applyWriterStop(st, { jobId: entry.jobId });
        updateWriterIndex(doc, st);
        continue;
      }
      if (st) {
        if (entry.batchPlan !== undefined) {
          st.batchPlan = entry.batchPlan;
          st.incrementalBatchPlan = entry.incrementalBatchPlan;
        }
        if (entry.jobId !== undefined) bindJob(st, entry.jobId);
        else if (entry.noExternalJob) bindJob(st, undefined);
        if (entry.acceptedJob) st.acceptedJob = entry.acceptedJob;
        if (entry.effectOutcome !== undefined) st.effectOutcome = entry.effectOutcome;
        if (entry.writerLiveness === "terminated_verified") st.writerLiveness = "terminated_verified";
        else if (entry.writerLiveness === "alive" && st.writerLiveness !== "terminated_verified") st.writerLiveness = "alive";
        // Absence of a second attestation cannot withdraw proof for this dispatch.
        if (entry.finalCommitEpochFenced === true) st.finalCommitEpochFenced = true;
        if (entry.settledSnapshot !== undefined) {
          st.settledSnapshot = entry.settledSnapshot;
        }
        if (entry.recoveryAttemptCount !== undefined) {
          st.recoveryAttemptCount = Math.max(st.recoveryAttemptCount, entry.recoveryAttemptCount);
        }
        if (
          entry.effectOutcome === "uncertain" &&
          !doc.forbiddenEffectKeys.includes(st.effectIdempotencyKey)
        ) {
          doc.forbiddenEffectKeys.push(st.effectIdempotencyKey);
        }
      }
      if (st) updateWriterIndex(doc, st);
      else if (entry.writerLiveness === "terminated_verified") delete doc.activeWriters[entry.callKey];
    } else if (entry.kind === "in_flight_turn") {
      doc.inFlightTurn = entry.state;
      if (entry.state !== null && doc.pendingTerminalAfterTurn?.reason === "natural_end_turn") {
        doc.pendingTerminalAfterTurn = null;
      }
    } else if (entry.kind === "pending_terminal_after_turn") {
      doc.pendingTerminalAfterTurn = entry.state;
    } else if (entry.kind === "parked_state") {
      doc.parkedState = entry.state;
      doc.parked = entry.state !== null;
      if (entry.state) {
        doc.inFlightTurn = null;
        for (const job of entry.state.pendingExternalJobs) {
          if (job.foregroundChildId !== undefined) continue;
          const writer = doc.intentStates[job.callKey];
          if (writer) {
            bindJob(writer, job.jobId);
            if (job.finalCommitEpochFenced) writer.finalCommitEpochFenced = true;
            updateWriterIndex(doc, writer);
          } else if (!job.finalCommitEpochFenced || job.ownerEpoch >= doc.writerEpoch) {
            doc.activeWriters[job.callKey] = {
              runId: doc.runId,
              callKey: job.callKey,
              toolName: job.toolName,
              effectIdempotencyKey: job.effectIdempotencyKey,
              targetResources: job.targetResources,
              conflictDomain: job.conflictDomain,
              writerEpoch: job.ownerEpoch,
              jobId: job.jobId,
              deadlineMs: job.deadlineMs,
            };
          }
        }
      }
    } else if (entry.kind === "buffered_notification") {
      const notification = entry.payload;
      if (entry.slot?.kind === "approval" && (entry.requestId !== entry.slot.requestId ||
          !matchesApproval(entry.slot.requestId, notification))) continue;
      const slotKey = resolveBufferedNotificationSlotKey(entry.requestId, notification, entry.commandId, entry.slot);
      // A contradictory selector must not reserve a slot ahead of a real result.
      if (Array.isArray(notification.candidateCallKeys) && !notification.candidateCallKeys.length &&
          (entry.slot?.kind === "extjob_keyed" || (notification.outcome as ToolCompletedOutcome | undefined)?.writeReceipt?.effectIdempotencyKey !== undefined)) continue;
      if (entry.slot && "jobId" in entry.slot && notification.writerStopped === true) {
        const { jobId } = entry.slot;
        const candidates = notification.candidateCallKeys;
        const owner = entry.slot.kind === "extjob_keyed" ? entry.slot.callKey :
          Array.isArray(candidates) && candidates.length === 1 ? candidates[0] : undefined;
        const writer = typeof owner === "string" && doc.intentStates[owner];
        if (writer && !matchJob(writer, entry.slot, entry)) continue;
        if (writer) {
          applyWriterStop(writer, { jobId });
          updateWriterIndex(doc, writer);
        }
        // Keep the first result. A second delivery can strengthen stop
        // evidence only for the same set of possible owners.
        const first = doc.bufferedNotifications[slotKey];
        if (first && first.payload.writerStopped !== true && (writer ||
            (entry.slot.kind === "extjob_bare" && sameEntry(first.payload.candidateCallKeys, notification.candidateCallKeys))))
          doc.bufferedNotifications[slotKey] = { ...first, payload: { ...first.payload, writerStopped: true } };
      }
      const slotByCmd = (doc.notificationSlotByCommandId ??= {});
      if (entry.commandId !== undefined) {
        slotByCmd[entry.commandId] = slotKey;
      }
      const cmdAlreadyConsumed =
        entry.commandId !== undefined &&
        doc.commandReceipts[entry.commandId]?.receipt.status === "consumed";
      if (
        !doc.consumedNotifications[slotKey] &&
        !cmdAlreadyConsumed &&
        doc.bufferedNotifications[slotKey] === undefined
      ) {
        doc.bufferedNotifications[slotKey] = {
          requestId: entry.requestId,
          ...(entry.commandId !== undefined ? { commandId: entry.commandId } : {}),
          payload: entry.payload,
          version: doc.version,
        };
      } else if (cmdAlreadyConsumed) {
        doc.consumedNotifications[slotKey] = true;
      }
    } else if (entry.kind === "notification_consumed") {
      const slotByCmd = (doc.notificationSlotByCommandId ??= {});
      const slotKey = resolvedConsumedSlotKey!;
      const bufferedEntry = doc.bufferedNotifications[slotKey];
      const ownedByOtherCommand =
        entry.commandId !== undefined &&
        bufferedEntry?.commandId !== undefined &&
        bufferedEntry.commandId !== entry.commandId;
      if (
        !ownedByOtherCommand &&
        entry.commandId !== undefined &&
        slotByCmd[entry.commandId] === undefined
      ) {
        slotByCmd[entry.commandId] = slotKey;
      }
      const consumedCmdId =
        entry.commandId !== undefined
          ? slotByCmd[entry.commandId] === slotKey || slotByCmd[entry.commandId] === undefined
            ? entry.commandId
            : undefined
          : bufferedEntry?.commandId;
      if (consumedCmdId !== undefined) consumeReceipt(doc, consumedCmdId, options?.onImplicitConsumption);
      if (!ownedByOtherCommand) {
        if (entry.approval && !doc.consumedNotifications[slotKey]) {
          const decisions = doc.approvalDecisions ??= dictionary<ApprovalWaitOutcome>();
          decisions[entry.approval.callKey] ??= approvalOutcome(entry.approval);
        }
        if (!doc.consumedNotifications[slotKey]) options?.onSlotClosed?.(slotKey, consumedCmdId);
        doc.consumedNotifications[slotKey] = true;
        delete doc.bufferedNotifications[slotKey];
      }
    } else if (entry.kind === "command_receipt") {
      const prevRec = doc.commandReceipts[entry.commandId];
      const prevFinal =
        prevRec?.receipt.status === "consumed" || prevRec?.receipt.status === "sealed_unconsumed";
      if (!(prevFinal && entry.receipt.status === "accepted_in_run")) {
        doc.commandReceipts[entry.commandId] = {
          digest: entry.digest,
          receipt: entry.receipt,
        };
      }
    } else if (entry.kind === "budget_intent") {
      const prevIntent = doc.budgetIntents[entry.attemptId];
      // A late withdrawal or payment can finish before its waiting driver records the timeout.
      if (prevIntent?.status === "released") continue;
      if (prevIntent?.paymentPending && paymentReceipt(prevIntent, entry) !== "outstanding") continue;
      if (prevIntent?.status === "settled" ||
          (prevIntent?.reconcileDeadlineMs !== undefined && now >= prevIntent.reconcileDeadlineMs)) {
        if (prevIntent.paymentPending) {
          const { paymentPending: _paid, paymentBasis: _basis, ...closed } =
            prevIntent.status === "settled" ? prevIntent : closeAtUpperBound(prevIntent);
          doc.budgetIntents[entry.attemptId] = closed;
        }
        continue;
      }
      if (prevIntent?.conservativeSettled && entry.paymentPending) continue;
      const deadline = prevIntent?.reconcileDeadlineMs ?? entry.reconcileDeadlineMs;
      const reservedTokens =
        entry.reservedTokens ?? entry.estimatedInputTokens + entry.effectiveMaxOutputTokens;
      doc.budgetIntents[entry.attemptId] = {
        attemptId: entry.attemptId,
        estimatedInputTokens: entry.estimatedInputTokens,
        effectiveMaxOutputTokens: entry.effectiveMaxOutputTokens,
        reservedTokens,
        ...(entry.reservedCostMicros !== undefined
          ? { reservedCostMicros: entry.reservedCostMicros }
          : {}),
        ...(entry.actualTokens !== undefined ? { actualTokens: entry.actualTokens } : {}),
        ...(entry.actualCostMicros !== undefined
          ? { actualCostMicros: entry.actualCostMicros }
          : {}),
        writerEpoch: entry.writerEpoch ?? writerEpoch,
        firstVersion: prevIntent?.firstVersion ?? doc.version,
        ...(entry.undelivered !== undefined && { undelivered: entry.undelivered }),
        ...((entry.contact || (entry.paymentPending && prevIntent?.contact)) && {
          contact: entry.contact ?? prevIntent?.contact,
        }),
        ...(entry.paymentPending && { paymentPending: true }),
        ...(entry.paymentBasis && { paymentBasis: entry.paymentBasis }),
        ...(entry.conservativeSettled ? { conservativeSettled: true } : {}),
        ...(deadline !== undefined && { reconcileDeadlineMs: deadline }),
        ...(entry.usageUnknown && { usageUnknown: true }),
        status: entry.status,
      };
    } else if (entry.kind === "fact") {
      const proof = entry.event;
      if (proof.type === "writer_termination_verified" || (proof.type === "late_effect_reconciled" && proof.writerStopped)) {
        if (!proof.callKey) applyAnonymousStop(doc, proof, options?.replayFacts ?? doc.facts);
        const writer = doc.intentStates[proof.callKey];
        if (writer) {
          applyWriterStop(writer, proof);
          updateWriterIndex(doc, writer);
        }
      }
      if (!skipItemsAndFactsPush) {
        doc.facts.push(entry.event);
      }
      if (entry.event.type === "cancel_accepted") {
        doc.cancelAccepted = true;
      } else if (entry.event.type === "permission_revoked" || entry.event.type === "run_opened") {
        applyRevocationFact(doc, entry.event);
      } else if (
        entry.event.type === "subrun_detached_from_parent" ||
        entry.event.type === "subrun_promoted_to_background"
      ) {
        if (!doc.detachedTransferIds.includes(entry.event.transferId)) {
          doc.detachedTransferIds.push(entry.event.transferId);
        }
        if (entry.event.type === "subrun_promoted_to_background" && doc.persistedSpec) {
          const { retainedAuthorityId } = entry.event;
          doc.persistedSpec = { ...doc.persistedSpec, ...intersectTerms(doc.persistedSpec, entry.event),
            // Promotion already includes this child at its new authority path.
            ...(entry.event.approvalBounds && { approvalBounds: entry.event.approvalBounds }),
            ...(retainedAuthorityId !== undefined && {
              policyAuthorityRequired: true, policyAuthorityId: retainedAuthorityId ?? undefined,
            }),
          };
        }
        if (
          entry.event.type === "subrun_promoted_to_background" &&
          entry.event.deadlineMs !== undefined &&
          Number.isFinite(entry.event.deadlineMs)
        ) {
          doc.runDeadlineAtMs = now + Math.max(0, entry.event.deadlineMs);
        }
      } else if (entry.event.type === "run_terminal") {
        doc.closed = true;
        doc.parked = false;
        doc.parkedState = null;
        doc.inFlightTurn = null;
        doc.pendingTerminalAfterTurn = null;
        if (!doc.terminal) {
          doc.terminal = entry.event.terminal;
          for (const u of entry.event.terminal.unconsumedInputs) {
            const inputSlotKey = encodeNotificationSlotKey({
              kind: "input",
              commandId: u.commandId,
            });
            if (doc.bufferedNotifications[inputSlotKey]) {
              doc.consumedNotifications[inputSlotKey] = true;
              delete doc.bufferedNotifications[inputSlotKey];
            }
            const prevRec = doc.commandReceipts[u.commandId];
            if (prevRec?.receipt.status === "accepted_in_run") {
              doc.commandReceipts[u.commandId] = {
                digest: prevRec.digest,
                receipt: {
                  ...prevRec.receipt,
                  status: "sealed_unconsumed",
                  terminalSeq: entry.event.terminal.terminalSeq,
                },
              };
            }
          }
          // A missing acceptance can still arrive after the seal.
          const unresolved = new Set(doc.terminal.unconfirmedEffects.map(effect => effect.callKey));
          for (const key of Object.keys(doc.bufferedNotifications)) {
            const slot = parseNotificationSlotKey(key);
            if (slot?.kind === "extjob_bare") {
              const { candidateCallKeys, ambiguousAtArrival } = doc.bufferedNotifications[key]!.payload;
              if (!ambiguousAtArrival && Array.isArray(candidateCallKeys) && candidateCallKeys.some(k => unresolved.has(k))) continue;
            }
            if (slot?.kind !== "extjob_keyed" || !unresolved.has(slot.callKey)) {
              delete doc.bufferedNotifications[key];
              continue;
            }
            const bound = doc.intentStates[slot.callKey]?.jobId;
            if (bound !== undefined && bound !== slot.jobId) delete doc.bufferedNotifications[key];
          }
          for (const [cmdId, recEntry] of Object.entries(doc.commandReceipts)) {
            // An input is sealed only by its actual terminal manifest. Other pending
            // notifications have no user-input payload in that manifest.
            if (recEntry.receipt.status === "accepted_in_run" && recEntry.receipt.acceptedSeq === undefined) {
              doc.commandReceipts[cmdId] = {
                digest: recEntry.digest,
                receipt: {
                  ...recEntry.receipt,
                  status: "sealed_unconsumed",
                  terminalSeq: entry.event.terminal.terminalSeq,
                },
              };
            }
          }
        }
      }
    }
  }
}

/** Old engine openings ended their atomic canonical prefix with the original, unqueued user input. */
function openingBatchInput(entries: readonly JournalRecord["entry"][], at: number): number | undefined {
  const opened = entries[at];
  if (opened?.kind !== "fact" || opened.event.type !== "run_opened") return undefined;
  if (opened.event.initialHistoryLength !== undefined) return at + 1 + opened.event.initialHistoryLength;
  const inputId = opened.event.inputId;
  let end = at + 1;
  while (entries[end]?.kind === "canonical") end++;
  for (let n = end - 1; n > at; n--) {
    const entry = entries[n]!;
    if (entry.kind !== "canonical") return undefined;
    if (entry.item.kind === "context_delta") continue;
    return entry.item.kind === "user_input" && entry.item.commandId === inputId &&
      entry.item.acceptedSeq === undefined && entry.item.deliveryMode === undefined ? n : undefined;
  }
  return undefined;
}

export function openingInputIndex(
  snap: Pick<JournalRunSnapshot, "facts" | "items">, records?: readonly JournalRecord[], requireBoundary = true,
): number | undefined {
  const opened = snap.facts.find(f => f.type === "run_opened");
  if (opened?.type !== "run_opened" || !snap.items.length) return undefined;
  let index = opened.initialHistoryLength;
  if (index === undefined) {
    const matches = snap.items.flatMap((item, n) => item.kind === "user_input" && item.commandId === opened.inputId &&
      item.acceptedSeq === undefined && item.deliveryMode === undefined ? [n] : []);
    if (matches.length === 1) index = matches[0];
    else if (matches.length > 1) {
      const start = records?.findIndex(r => r.entry.kind === "fact" && r.entry.event.type === "run_opened");
      if (records && start !== undefined && start >= 0) {
        const opening = records[start]!;
        // Equal timestamps do not prove a transaction. Exclude later appends and use
        // actual pre-work prefix items to rule out earlier candidates. Ambiguity stays explicit.
        let lastImported = -1, length = 0;
        for (let n = start + 1; n < records.length; n++) {
          const r = records[n]!;
          if (r.version !== opening.version + length + 1 || r.writerEpoch !== opening.writerEpoch ||
              r.timestampMs !== opening.timestampMs || r.entry.kind !== "canonical" ||
              r.entry.item.seq !== snap.items[length]?.seq) break;
          const item = r.entry.item;
          if (item.kind === "assistant_turn" || item.kind === "tool_settlement" ||
              (item.kind === "user_input" && item.commandId !== opened.inputId && item.acceptedSeq === undefined)) lastImported = length;
          length++;
        }
        const possible = matches.filter(n => n > lastImported && n < length);
        if (possible.length === 1) index = possible[0];
      }
      if (index === undefined && requireBoundary) throw new Error("Cannot establish the original input boundary of this legacy run.");
    }
  }
  const input = index !== undefined ? snap.items[index] : undefined;
  if (input?.kind !== "user_input" || input.commandId !== opened.inputId) {
    if (requireBoundary) throw new Error("Cannot establish the original input boundary of this run.");
    return undefined;
  }
  return index;
}

/** Materialize proven legacy ownership before its source records can be discarded. */
export function projectOpening(snap: Pick<JournalRunSnapshot, "facts" | "items">, records: readonly JournalRecord[], required = true) {
  const index = openingInputIndex(snap, records, required);
  const opened = snap.facts.find(f => f.type === "run_opened");
  const normalizedFacts = index !== undefined && opened?.type === "run_opened" && opened.initialHistoryLength === undefined
    ? snap.facts.map(f => f === opened ? { ...opened, initialHistoryLength: index } : f)
    : undefined;
  return { index, normalizedFacts, unresolved: !!opened && snap.items.length > 0 && index === undefined };
}

/** The prefix and original input are visible to the model. Subsequent items are this run's work. */
export function* itemsAfterOpening(items: readonly CanonicalItem[], openingIndex: number | undefined) {
  for (let i = (openingIndex ?? -1) + 1; i < items.length; i++) yield items[i]!;
}

export function* deliveredUserInputs(snap: Pick<JournalRunSnapshot, "facts" | "items">) {
  for (const item of itemsAfterOpening(snap.items, openingInputIndex(snap))) {
    if (item.kind === "user_input") yield item;
  }
}

/** Reduce the prefix at the requested cut. The untouched suffix must see the same pending owners and closed slots. */
export function compactRecords(
  doc: ReducedRunJournalState, openingIndex: number | undefined, through: number, keep: (row: JournalRecord) => boolean,
): JournalRecord[] {
  const implicit = new Set<string>();
  const sealed = doc.closed && through === doc.version;
  let prefixHasNotifications = false;
  const retained = doc.records.filter(record => {
    const entry = record.entry;
    if (entry.kind === "command_receipt") {
      if (entry.receipt.status === "accepted_in_run" && doc.commandReceipts[entry.commandId]?.receipt.status === "consumed")
        implicit.add(entry.commandId);
      else implicit.delete(entry.commandId);
    }
    if (record.version <= through && (entry.kind === "buffered_notification" || entry.kind === "notification_consumed")) {
      prefixHasNotifications = true;
      if (sealed && entry.kind === "buffered_notification") {
        const key = resolveBufferedNotificationSlotKey(entry.requestId, entry.payload, entry.commandId, entry.slot);
        return doc.bufferedNotifications[key]?.version === record.version;
      }
      return false;
    }
    return keep(record);
  });
  if (!implicit.size && (!prefixHasNotifications || sealed)) return retained;

  const prefix = createInitialReducedRunState({runId: doc.runId, inputId: doc.openInputId, payloadDigest: "", writerEpoch: 0});
  const openingInputSeq = openingIndex === undefined ? undefined : doc.items[openingIndex]!.seq;
  const projected = new Map<number, JournalRecord>();
  for (const record of doc.records) {
    if (record.version > through) break;
    const entry = record.entry;
    if (entry.kind !== "command_receipt" && entry.kind !== "buffered_notification" && entry.kind !== "notification_consumed" &&
        !(entry.kind === "canonical" && entry.item.kind === "user_input") && !(entry.kind === "fact" && entry.event.type === "run_terminal")) continue;
    prefix.version = record.version - 1;
    applyJournalEntriesToState(prefix, record.writerEpoch, [entry], {storeRecords: false, cloneAndFreezeEntries: false,
      skipItemsAndFactsPush: true, openingInputSeq,
      onImplicitConsumption(id, outcome) {
        if (implicit.delete(id)) projected.set(record.version, { ...record, entry: { kind: "command_receipt", commandId: id, ...outcome } });
      },
      onSlotClosed(slotKey, commandId) {
        if (sealed) return;
        const slot = parseNotificationSlotKey(slotKey);
        if (!slot) throw new Error("Cannot preserve a consumed notification without its resolved slot.");
        projected.set(record.version, { ...record, entry: {
          kind: "notification_consumed", requestId: getNotificationSlotRawId(slot), slot, ...(commandId !== undefined ? { commandId } : {}),
          ...(entry.kind === "notification_consumed" && entry.approval ? { approval: entry.approval } : {}),
        } });
      },
    });
  }
  if (!sealed && prefixHasNotifications) {
    const pending = new Set(Object.values(prefix.bufferedNotifications).map(entry => entry.version));
    for (const r of doc.records) {
      if (!pending.size || r.version > through) break;
      if (pending.delete(r.version)) projected.set(r.version, r);
    }
  }
  return projected.size ? retained.concat([...projected.values()]).sort((a,b) => a.version-b.version) : retained;
}

export function applyRunOpening(doc: ReducedRunJournalState, entries: readonly import("./contracts.js").RunOpeningEntry[]): void {
  if (!entries.length) return;
  const first = entries[0];
  if (first?.kind !== "fact" || first.event.type !== "run_opened" ||
      first.event.runId !== doc.runId || first.event.inputId !== doc.openInputId ||
      entries.some((entry, index) => index !== 0 && entry.kind !== "canonical"))
    throw new Error("The opening must contain its named run_opened fact and canonical entries.");
  const index = openingBatchInput(entries, 0);
  const initial = index === undefined ? undefined : entries[index];
  if (initial?.kind !== "canonical" || initial.item.kind !== "user_input" || initial.item.commandId !== doc.openInputId)
    throw new Error("The opening is missing its original user input.");
  applyJournalEntriesToState(doc, doc.writerEpoch, entries);
}

export function hasOpeningData(doc: Pick<JournalRunSnapshot,
  "closed" | "version" | "items" | "facts" | "openInputId" | "openPayloadDigest" | "inFlightTurn" | "pendingTerminalAfterTurn" | "budgetIntents">,
  parkedState?: DurableParkedRunState | null): boolean {
  if (doc.closed) return true;
  if (doc.version === 0) return false;
  const opened = doc.facts.find(f => f.type === "run_opened");
  if (doc.openPayloadDigest?.startsWith("engine-open-v2:") && opened?.type !== "run_opened") return false;
  if (opened?.type === "run_opened" && opened.initialHistoryLength !== undefined) {
    const initial = doc.items[opened.initialHistoryLength];
    return initial?.kind === "user_input" && initial.commandId === doc.openInputId;
  }
  return doc.items.length > 0 || !!parkedState || !!doc.inFlightTurn || !!doc.pendingTerminalAfterTurn ||
    Object.keys(doc.budgetIntents ?? {}).length > 0;
}

export function isRunReady(doc: ReducedRunJournalState): boolean {
  return hasOpeningData(doc, doc.parkedState) || (doc.version > 0 && Object.keys(doc.intentStates).length > 0);
}

/** Diagnostic history for public snapshots, never used as a uniqueness proof. */
export function historicalJobOwners(doc: JobHistory, recorded?: JournalRunSnapshot["historicalJobCallKeys"]) {
  const jobOwners = new Map<string, Set<string>>();
  const addOwner = (jobId: string, callKey: string): void => {
    let set = jobOwners.get(jobId);
    if (!set) {
      set = new Set();
      jobOwners.set(jobId, set);
    }
    set.add(callKey);
  };
  if (recorded) for (const [jobId, keys] of Object.entries(recorded)) {
    for (const key of keys) addOwner(jobId, key);
  }
  for (const st of Object.values(doc.intentStates)) {
    if (st.priorWriter?.jobId !== undefined) addOwner(st.priorWriter.jobId, st.callKey);
    if (st.jobId !== undefined) addOwner(st.jobId, st.callKey);
  }
  for (const j of doc.parkedState?.pendingExternalJobs ?? []) {
    if (j.foregroundChildId === undefined) addOwner(j.jobId, j.callKey);
  }
  return jobOwners;
}

function jobOwnerIndex(doc: JobHistory) {
  const owners: Record<string, readonly string[]> = dictionary();
  for (const [jobId, keys] of historicalJobOwners(doc)) owners[jobId] = [...keys];
  return owners;
}

/** A stop needs the current controller and any prior completion at one cut. */
export async function readDecisionSnapshot(journal: JournalPort, runId: string, initial?: JournalRunSnapshot, withDispatch = false) {
  const head = initial ?? await journal.snapshot(runId, withDispatch ? { checkpoint: true } : undefined);
  if (!head) return;
  if ((!withDispatch || (head.checkpoint && head.budgetIntents)) && head.recoveredWriters && head.bufferedNotifications)
    return projectRunControls(head);
  const view = await readRecoveryView(journal, runId, head);
  if (!view) return;
  const { snapshot, reduced } = view;
  const { intentStates, parkedState, consumedNotifications, approvalDecisions } = reduced;
  const bufferedNotifications = dictionary(reduced.bufferedNotifications);
  for (const key of Object.keys(bufferedNotifications)) if (consumedNotifications[key]) delete bufferedNotifications[key];
  return { ...snapshot, bufferedNotifications, checkpoint: { intentStates, parkedState, consumedNotifications, approvalDecisions },
    recoveredWriters: snapshot.recoveredWriters ?? recoveredWriterIndex(reduced) };
}

/** A waiter supplies the committed input boundary, never proof that it is still parked.
 * Read only its tail when the port forwards the decision indexes but omits the checkpoint. */
export async function readParkedWake(journal: JournalPort,
  waiter: { readonly runId: string; readonly writerEpoch: number; readonly parkedStateVersion: number },
  initial?: JournalRunSnapshot) {
  const { runId, writerEpoch, parkedStateVersion } = waiter;
  let head = initial ?? await journal.snapshot(runId, { checkpoint: true });
  if (!head || !isCurrentWriter(head, writerEpoch)) return;
  let transition: JournalRecord | undefined;
  if (!head.checkpoint && head.bufferedNotifications) {
    const cut = await readRunJournalView(journal, runId, undefined, head, parkedStateVersion - 1);
    if (!cut) return;
    head = cut.snapshot;
    transition = cut.records.findLast(row => row.entry.kind === "parked_state");
  }
  const view = head.bufferedNotifications ? projectRunControls(head) : await readDecisionSnapshot(journal, runId, head);
  if (!view || !isCurrentWriter(view, writerEpoch) || view.version < parkedStateVersion || view.parked === false) return;
  // A null checkpoint clears a previous wait. An old run_parked event cannot restore it.
  const state = view.checkpoint ? view.checkpoint.parkedState :
    transition?.entry.kind === "parked_state" ? transition.entry.state : undefined;
  if (!state) return;
  const at = checkpointWakeAt(state, transition?.version ?? parkedStateVersion, view,
    key => view.bufferedNotifications?.[key]);
  return { at, version: view.version, children: waitingChildren(state) };
}

/** A child reference is meaningful only under its original joint creation fact. */
export function waitingChildren(state?: DurableParkedRunState | null): string[] {
  return state?.pendingExternalJobs.flatMap(job => job.foregroundChildId !== undefined ? [job.foregroundChildId] : []) ?? [];
}

/** New inputs wake once. A permission fence applies until the affected work is resolved.
 * Zero means runnable now; null waits for an external decision without a timer. */
export function checkpointWakeAt(
  state: DurableParkedRunState,
  boundary: number,
  run: Pick<RunControlSnapshot, "facts" | "cancelAccepted" | "runDeadlineAtMs" | "allToolsRevoked"> &
    { readonly revokedTools: Iterable<string> },
  lookup: DecisionLookup,
): number | null {
  if (run.cancelAccepted || checkpointHasDecision(state, lookup)) return 0;
  const children = waitingChildren(state);
  if (children.length) {
    const roles = childMembership(run.facts);
    if (children.some(id => roles.get(id) === "detached")) return 0;
  }
  const revoked = new Set(run.revokedTools);
  if (run.allToolsRevoked || revoked.size) {
    const withdrawn = (call: { readonly toolName: string }) => run.allToolsRevoked || revoked.has(call.toolName);
    // A suspended batch is governed by its current leaf. A foreground wait
    // is owned by the child journal, not a cancellable job of the parent.
    if (state.pendingApprovals.some(withdrawn) || state.deferredCalls.some(withdrawn) ||
        state.pendingExternalJobs.some(job => job.foregroundChildId === undefined && withdrawn(job))) return 0;
  }
  for (let i = run.facts.length - 1; i >= 0; i--) {
    const f = run.facts[i]!;
    if (f.version <= boundary) break;
    if (f.type === "input_accepted") return 0;
  }
  let at = run.runDeadlineAtMs ?? Infinity;
  for (const { ticket } of state.pendingApprovals) {
    if (ticket.deadlineMs > 0) at = Math.min(at, ticket.deadlineMs);
  }
  for (const job of state.pendingExternalJobs) {
    if (job.deadlineMs > 0) at = Math.min(at, job.deadlineMs);
  }
  return Number.isFinite(at) ? at : null;
}

export function runnableAt(doc: ReducedRunJournalState): number | null {
  if (!doc.parked || !doc.parkedState) return 0;
  const boundary = doc.records.findLast(row => row.entry.kind === "parked_state")?.version;
  if (boundary === undefined) throw new Error("Missing parking boundary for " + doc.runId);
  return checkpointWakeAt(doc.parkedState, boundary, doc,
    key => doc.consumedNotifications[key] ? undefined : doc.bufferedNotifications[key]);
}

/** The deadline itself commits the upper-bound charge. Reads after it need no
 * new run writer and cannot reopen a sealed terminal. Old holds have no deadline. */
type TimedHold = Pick<PersistedBudgetIntentRecord, "status" | "reservedTokens" | "reservedCostMicros" |
  "reconcileDeadlineMs" | "actualTokens" | "actualCostMicros" | "usageUnknown" | "paymentBasis">;

function closeAtUpperBound<T extends TimedHold>(hold: T): T {
  if (hold.paymentBasis?.usage?.authoritative && !hold.paymentBasis.terminalUsageMissing) {
    return { ...hold, status: "settled" };
  }
  return { ...hold, status: "settled", usageUnknown: true,
    actualTokens: Math.max(hold.reservedTokens, hold.actualTokens ?? 0),
    ...((hold.reservedCostMicros !== undefined || hold.actualCostMicros !== undefined) &&
      { actualCostMicros: Math.max(hold.reservedCostMicros ?? 0, hold.actualCostMicros ?? 0) }) };
}

export function chargesAt<T extends TimedHold>(holds: Readonly<Record<string, T>>, now: number) {
  let result: Record<string, T> | undefined;
  for (const [id, hold] of Object.entries(holds)) {
    if (hold.status !== "reserved" || hold.reconcileDeadlineMs === undefined || !(now >= hold.reconcileDeadlineMs)) continue;
    result ??= dictionary(holds);
    result[id] = closeAtUpperBound(hold);
  }
  return result ?? holds;
}

function projectedBalance(state: Readonly<Record<string, unknown>>, now: number) {
  const attempts = state.attempts as Readonly<Record<string, TimedHold>> | undefined;
  if (!attempts || typeof state.rootLeaseId !== "string") return state;
  const charges = chargesAt(attempts, now);
  return charges === attempts ? state : { ...state, attempts: charges };
}

export function buildSnapshotFromReducedState(
  doc: ReducedRunJournalState,
  options?: { readonly cloneAndFreeze?: boolean; readonly authorityId?: string; readonly checkpoint?: boolean },
): JournalRunSnapshot {
  const historicalJobCallKeys = jobOwnerIndex(doc);
  const bufferedNotifications: Record<
    string,
    {
      readonly commandId?: string;
      readonly payload: Readonly<Record<string, unknown>>;
      readonly version?: number;
    }
  > = dictionary();
  for (const [reqId, entry] of Object.entries(doc.bufferedNotifications)) {
    if (!doc.consumedNotifications[reqId]) {
      bufferedNotifications[reqId] = {
        ...(entry.commandId !== undefined ? { commandId: entry.commandId } : {}),
        payload: entry.payload,
        ...(entry.version !== undefined ? { version: entry.version } : {}),
      };
    }
  }
  const hasHistoricalJobs = Object.keys(historicalJobCallKeys).length > 0;
  const hasNotificationSlotByCommandId =
    Object.keys(doc.notificationSlotByCommandId ?? {}).length > 0;

  const { normalizedFacts } = projectOpening(doc, doc.records, false);
  const snap: JournalRunSnapshot = {
    ...(options?.checkpoint && {
      checkpoint: {
        intentStates: doc.intentStates, parkedState: doc.parkedState,
        consumedNotifications: doc.consumedNotifications, approvalDecisions: doc.approvalDecisions ?? {},
      },
    }),
    ...(options?.authorityId !== undefined ? { authorityId: options.authorityId } : {}),
    ...(!isRunReady(doc) && !doc.coordination ? { openingPending: true } : {}),
    recoveredWriters: recoveredWriterIndex(doc),
    runId: doc.runId,
    openInputId: doc.openInputId,
    openPayloadDigest: doc.openPayloadDigest,
    version: doc.version,
    writerEpoch: doc.writerEpoch,
    closed: doc.closed,
    parked: doc.parked,
    ...(doc.parked && doc.parkedState?.pendingApprovals.length ? { pendingApprovals: doc.parkedState.pendingApprovals } : {}),
    cancelAccepted: doc.cancelAccepted,
    items: doc.items,
    facts: normalizedFacts ?? doc.facts,
    ...(doc.terminal ? { terminal: doc.terminal } : {}),
    ...(doc.persistedSpec ? { persistedSpec: doc.persistedSpec } : {}),
    ...(doc.parentRunId !== undefined ? { parentRunId: doc.parentRunId } : {}),
    ...(doc.detachedTransferIds.length > 0 ? { detachedTransferIds: doc.detachedTransferIds } : {}),
    ...(doc.runDeadlineAtMs !== undefined ? { runDeadlineAtMs: doc.runDeadlineAtMs } : {}),
    revokedTools: doc.revokedTools, allToolsRevoked: doc.allToolsRevoked,
    ...(options?.checkpoint || doc.forbiddenEffectKeys.length ? { forbiddenEffectKeys: doc.forbiddenEffectKeys } : {}),
    ...(doc.modelAdmission && { modelAdmission: doc.modelAdmission }),
    budgetIntents: chargesAt(doc.budgetIntents, Date.now()),
    ...(hasHistoricalJobs ? { historicalJobCallKeys } : {}),
    bufferedNotifications,
    ...(hasNotificationSlotByCommandId
      ? { notificationSlotByCommandId: doc.notificationSlotByCommandId }
      : {}),
    ...(options?.checkpoint || doc.inFlightTurn ? { inFlightTurn: doc.inFlightTurn ?? null } : {}),
    ...(options?.checkpoint || doc.pendingTerminalAfterTurn ? { pendingTerminalAfterTurn: doc.pendingTerminalAfterTurn ?? null } : {}),
    ...(doc.coordinationState ? { coordinationState: projectedBalance(doc.coordinationState, Date.now()) } : {}),
  };

  const projected = projectRunControls(snap);
  if (options?.cloneAndFreeze === false) return projected;
  if (!detached.has(projected.facts.at(-1)!)) return deepCloneAndFreeze(projected);
  // A snapshot owns its lists and mutable control state. Accepted data records are immutable.
  const { items, facts, terminal, ...control } = projected;
  return Object.freeze({
    ...deepCloneAndFreeze(control), items: Object.freeze(items.map(acceptPublication)),
    facts: Object.freeze(facts.map(acceptPublication)),
    ...(terminal && { terminal: acceptPublication(terminal) }),
  });
}

export function formatExposedBufferedNotifications(
  doc: Pick<ReducedRunJournalState, "bufferedNotifications" | "consumedNotifications">,
): Readonly<
  Record<string, { readonly commandId?: string; readonly payload: Readonly<Record<string, unknown>> }>
> {
  const out: Record<
    string,
    { readonly commandId?: string; readonly payload: Readonly<Record<string, unknown>> }
  > = {};
  const items: {
    readonly slotKey: string;
    readonly rawId: string;
    readonly entry: ReducedBufferedNotification;
    useSlot: boolean;
  }[] = [];
  const rawIdCounts = new Map<string, number>();
  for (const [slotKey, entry] of Object.entries(doc.bufferedNotifications)) {
    if (!doc.consumedNotifications[slotKey]) {
      const parsed = parseNotificationSlotKey(slotKey);
      const rawId = parsed ? getNotificationSlotRawId(parsed) : slotKey;
      items.push({ slotKey, rawId, entry, useSlot: false });
      rawIdCounts.set(rawId, (rawIdCounts.get(rawId) ?? 0) + 1);
    }
  }
  for (const item of items) {
    if ((rawIdCounts.get(item.rawId) ?? 0) > 1) {
      item.useSlot = true;
    }
  }
  for (let pass = 0; pass <= items.length; pass++) {
    const keyCounts = new Map<string, number>();
    for (const item of items) {
      const key = item.useSlot ? item.slotKey : item.rawId;
      keyCounts.set(key, (keyCounts.get(key) ?? 0) + 1);
    }
    let upgraded = false;
    for (const item of items) {
      const key = item.useSlot ? item.slotKey : item.rawId;
      if ((keyCounts.get(key) ?? 0) > 1 && !item.useSlot) {
        item.useSlot = true;
        upgraded = true;
      }
    }
    if (!upgraded) break;
  }
  for (const item of items) {
    const exposedKey = item.useSlot ? item.slotKey : item.rawId;
    out[exposedKey] = {
      ...(item.entry.commandId !== undefined ? { commandId: item.entry.commandId } : {}),
      payload: item.entry.payload,
    };
  }
  return deepCloneAndFreeze(out);
}
