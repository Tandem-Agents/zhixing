import { createHash } from "node:crypto";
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
  type DurableActiveWriterEntry,
  type DurableInFlightTurnState,
  type DurableParkedRunState,
  type DurablePendingTerminalAfterTurn,
  type FactEvent,
  type JournalRecord,
  type JournalAddress,
  journalAddressId,
  type JournalRunSnapshot,
  type NormalizedResourceKey,
  type PersistedBudgetIntentRecord,
  type PersistedRunSpecHeader,
  type RunTerminal,
  type ToolEffectClass,
  type ToolSettlementItem,
} from "./contracts.js";

export function deepCloneAndFreeze<T>(value: T): T {
  const cloned = structuredClone(value);
  return deepFreezeInPlace(cloned);
}

export function deepFreezeInPlace<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (value instanceof RegExp) return value;
  if (Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const prop of Object.values(value as Record<string, unknown>)) {
    deepFreezeInPlace(prop);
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
function identifiesWriter(writer: WriterIdentity, proof: WriterIdentity, switched: boolean): boolean {
  if (proof.dispatchPermit !== undefined && writer.dispatchPermit !== proof.dispatchPermit) return false;
  if (proof.dispatchVersion !== undefined && writer.dispatchVersion !== proof.dispatchVersion) return false;
  if (proof.jobId !== undefined && writer.jobId !== proof.jobId) return false;
  return !switched || proof.dispatchPermit !== undefined || proof.dispatchVersion !== undefined || proof.jobId !== undefined;
}

export function applyWriterStop(state: WriterStopState, proof: WriterIdentity): void {
  const switched = state.recoveryAttemptCount > 0;
  if (state.priorWriter && identifiesWriter(state.priorWriter, proof, switched)) delete state.priorWriter;
  if (identifiesWriter(state, proof, switched)) state.writerLiveness = "terminated_verified";
}

export function writersStopped(state: WriterStopState): boolean {
  return state.writerLiveness === "terminated_verified" && !state.priorWriter;
}

export interface ReducedIntentState extends WriterStopState {
  batchPlan?: import("./contracts.js").NestedBatchPlan;
  incrementalBatchPlan?: true;
  readonly callKey: string;
  readonly providerCallId?: string;
  readonly sourceIndex?: number;
  readonly toolName: string;
  readonly toolVersion?: string;
  readonly effectClass: ToolEffectClass;
  readonly effectIdempotencyKey: string;
  readonly argsDigest: string;
  readonly args?: Readonly<Record<string, unknown>>;
  readonly expectedResourceVersion?: string;
  readonly dispatchPermit?: string;
  readonly targetResources: readonly NormalizedResourceKey[];
  readonly conflictDomain: string;
  readonly writerEpoch: number;
  readonly isMetaWrapper?: boolean;
  readonly terminateAfterCall?: boolean;
  jobId?: string;
  effectOutcome: "pending" | "committed" | "failed" | "uncertain";
  writerLiveness: "alive" | "terminated_verified";
  finalCommitEpochFenced?: boolean;
  settledSnapshot?: ToolSettlementItem;
  recoveryAttemptCount: number;
}

export interface ReducedRunJournalState {
  lastOutcomeCommit?: { readonly version: number; readonly epoch: number; readonly digest: string; readonly timestampMs?: number; readonly endVersion?: number };
  readonly coordination?: true;
  readonly runId: string;
  readonly openInputId: string;
  readonly openPayloadDigest: string;
  readonly persistedSpec?: PersistedRunSpecHeader;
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
  notificationSlotByCommandId: Record<string, string>;
  pendingInputCommandIds: string[];
  detachedTransferIds: string[];
  runDeadlineAtMs?: number;
  commandReceipts: Record<string, ReducedCommandReceiptEntry>;
  revokedTools: string[];
  allToolsRevoked: boolean;
  forbiddenEffectKeys: string[];
  consumedPermits: Record<string, true>;
  intentStates: Record<string, ReducedIntentState>;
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

function writerProjection(writer: ReducedIntentState): WriterStopState {
  return {
    recoveryAttemptCount: writer.recoveryAttemptCount,
    writerLiveness: writer.finalCommitEpochFenced ? "terminated_verified" : writer.writerLiveness,
    ...(writer.dispatchPermit !== undefined ? { dispatchPermit: writer.dispatchPermit } : {}),
    ...(writer.dispatchVersion !== undefined ? { dispatchVersion: writer.dispatchVersion } : {}),
    ...(writer.jobId !== undefined ? { jobId: writer.jobId } : {}),
    ...(writer.priorWriter ? { priorWriter: { ...writer.priorWriter } } : {}),
  };
}

function updateWriterIndex(doc: ReducedRunJournalState, writer: ReducedIntentState): void {
  if (writer.isMetaWrapper || writer.effectClass === "pure_read") return;
  if (!writer.priorWriter && (writersStopped(writer) || writer.finalCommitEpochFenced)) {
    delete doc.activeWriters[writer.callKey];
    return;
  }
  const prior = doc.activeWriters[writer.callKey];
  doc.activeWriters[writer.callKey] = {
    runId: doc.runId, callKey: writer.callKey, toolName: writer.toolName, effectIdempotencyKey: writer.effectIdempotencyKey,
    targetResources: writer.targetResources, conflictDomain: writer.conflictDomain, writerEpoch: writer.writerEpoch,
    ...(writer.recoveryAttemptCount || writer.dispatchVersion !== undefined ? { writerScope: writerProjection(writer) } : {}),
    ...(writer.jobId && !writer.priorWriter ? { jobId: writer.jobId } : {}),
    ...(prior?.deadlineMs !== undefined && prior.jobId === writer.jobId ? { deadlineMs: prior.deadlineMs } : {}),
  };
}

function applyEarlyJobStop(doc: ReducedRunJournalState, writer: ReducedIntentState, jobId: string): void {
  for (const { payload } of Object.values(doc.bufferedNotifications)) {
    if (payload.notificationKind === "external_job_result" && payload.writerStopped === true && payload.jobId === jobId &&
        payload.callKey === writer.callKey) applyWriterStop(writer, { jobId });
  }
  for (const fact of doc.facts) {
    if ((fact.type === "writer_termination_verified" || (fact.type === "late_effect_reconciled" && fact.writerStopped))
      && fact.callKey === writer.callKey && fact.jobId === jobId) applyWriterStop(writer, fact);
  }
}

/** Only an identified stopped writer or its effect-side fence releases the old write lease. */
export function hasVerifiedWriterStop(
  doc: Pick<ReducedRunJournalState, "activeWriters" | "intentStates" | "records" | "facts">,
  callKey: string,
  jobId?: string,
): boolean {
  if (doc.activeWriters[callKey] !== undefined) return false;
  const st = doc.intentStates[callKey];
  if (st) {
    if (jobId !== undefined && st.jobId !== undefined && st.jobId !== jobId) {
      return false;
    }
    if (st.priorWriter || (jobId !== undefined && st.recoveryAttemptCount > 0 && st.jobId !== jobId)) return false;
    return st.writerLiveness === "terminated_verified" || st.finalCommitEpochFenced === true;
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
    dispatchVersion: intent && !intent.dispatchPermit ? record?.version : undefined,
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
    if (entry.writerLiveness === "terminated_verified" || entry.finalCommitEpochFenced === true) return true;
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
    ...(frozenSpec?.parentRunId ? { parentRunId: frozenSpec.parentRunId } : {}),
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
    pendingInputCommandIds: [],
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

type BufferedDecision = { readonly commandId?: string; readonly payload: Readonly<Record<string, unknown>> };
type DecisionLookup = (slotKey: string) => BufferedDecision | undefined;
type DecisionTarget = { kind: "approval"; requestId: string } | { kind: "extjob_keyed"; jobId: string; callKey: string };

export function matchingParkedDecision(target: DecisionTarget, lookup: DecisionLookup, allowBare = false) {
  const direct = lookup(encodeNotificationSlotKey(target));
  const payload = direct?.payload;
  if (target.kind === "approval") {
    return direct && payload && (payload.notificationKind === "approval_decision" ||
      (payload.notificationKind === undefined && typeof payload.approved === "boolean")) &&
      (payload.approvalRequestId === undefined || payload.approvalRequestId === target.requestId)
      ? { slot: target, entry: direct } : undefined;
  }
  const isJobResult = (data: Readonly<Record<string, unknown>>) =>
    data.outcome !== undefined && (data.notificationKind === "external_job_result" || data.notificationKind === undefined) &&
    (data.jobId === undefined || data.jobId === target.jobId);
  if (direct && payload && isJobResult(payload) && (payload.callKey === undefined || payload.callKey === target.callKey))
    return { slot: target, entry: direct };
  if (!allowBare) return undefined;
  const slot = { kind: "extjob_bare" as const, jobId: target.jobId };
  const bare = lookup(encodeNotificationSlotKey(slot));
  return bare && isJobResult(bare.payload) && bare.payload.callKey === undefined && bare.payload.ambiguousAtArrival !== true
    ? { slot, entry: bare } : undefined;
}

export function checkpointHasDecision(state: DurableParkedRunState, lookup: DecisionLookup, ownerCount: (jobId: string) => number): boolean {
  return state.pendingApprovals.some(a => matchingParkedDecision({ kind: "approval", requestId: a.ticket.requestId }, lookup)) ||
    state.pendingExternalJobs.some(j => matchingParkedDecision({ kind: "extjob_keyed", jobId: j.jobId, callKey: j.callKey }, lookup, ownerCount(j.jobId) === 1));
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
const outcomeDigest = (entries: readonly JournalRecord["entry"][]) =>
  createHash("sha256").update(canonicalJsonStringify(entries.map(contentOf))).digest("hex");

const sameEntry = (a: unknown, b: unknown) => canonicalJsonStringify(a) === canonicalJsonStringify(b);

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

/** Receipt admission has no local effect until acknowledged or read back at the submitted position. */
export function appendCommandBatch(journal: JournalPort, runId: string, version: number, epoch: number, entries: readonly JournalRecord["entry"][]) {
  if (entries.at(-1)?.kind !== "command_receipt") return journal.append(runId, version, epoch, entries);
  const readback = async (error: unknown) => {
    if (definitiveAppendError(error)) throw error;
    let observed;
    try { observed = await inspectOutcome(journal, runId, { version, epoch, entries }); }
    catch (readError) {
      if (readError instanceof StaleWriterEpochError) throw readError;
      throw new UnconfirmedJournalAppend(error, { version, epoch, entries });
    }
    if (observed === "unknown") throw new UnconfirmedJournalAppend(error, { version, epoch, entries });
    if (observed === "absent") throw error;
    return { version: version + entries.length };
  };
  try { return journal.append(runId, version, epoch, entries).catch(readback); }
  catch (error) { return readback(error); }
}

/** The original run header retains the parent when an adapter omits the optional snapshot projection. */
export function recordedParent(state: Pick<JournalRunSnapshot, "parentRunId" | "persistedSpec"> | undefined): string | undefined {
  return state?.parentRunId ?? state?.persistedSpec?.parentRunId;
}

export function withRecordedParent(snap: JournalRunSnapshot): JournalRunSnapshot {
  const parentRunId = recordedParent(snap);
  return snap.parentRunId === undefined && parentRunId !== undefined ? Object.freeze({ ...snap, parentRunId }) : snap;
}

export function isCurrentWriter(snap: JournalRunSnapshot | undefined, epoch: number): boolean {
  return snap !== undefined && !snap.closed && snap.writerEpoch === epoch;
}

/** Snapshot-only buffers must be restored before replaying the retained records. */
export function* snapshotOnlyNotifications(snap: JournalRunSnapshot, records: readonly JournalRecord[]) {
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

/** Read retained records and projections at one committed version, including logs whose tail was compacted. */
export async function readRunJournalView(journal: JournalPort, runId: string, initialRecords?: readonly JournalRecord[]) {
  let anchor = await journal.snapshot(runId);
  if (!anchor) return undefined;
  if (initialRecords && initialRecords.at(-1)?.version === anchor.version) {
    return { snapshot: withRecordedParent(anchor), records: initialRecords };
  }
  for (let attempt = 0; ; attempt++) {
    const records = await journal.read(runId, 0);
    const snapshot = await journal.snapshot(runId);
    if (!snapshot) return undefined;
    const tail = records.at(-1)?.version ?? 0;
    if (tail === snapshot.version ||
        (tail < snapshot.version && snapshot.version === anchor.version && snapshot.writerEpoch === anchor.writerEpoch)) {
      return { snapshot: withRecordedParent(snapshot), records };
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
  state: Pick<ReducedRunJournalState, "runId" | "writerEpoch" | "commandReceipts" | "intentStates">,
  entries: readonly JournalRecord["entry"][],
  writerEpoch: number,
): void {
  for (const entry of entries) {
    if (entry.kind === "compacted_outcome") throw new Error("Compacted outcomes are read-only journal records.");
    if (entry.kind === "command_receipt") {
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
    if (!proof.jobId && !proof.dispatchPermit && proof.dispatchVersion === undefined && (state.intentStates?.[proof.callKey]?.recoveryAttemptCount ?? 0) > 0) {
      throw new Error("Writer identity is ambiguous after recovery. Supply the writer's dispatchPermit or jobId, or the original dispatchVersion for a pre-permit writer.");
    }
  }

}

/**
 * Dry-run validates bare `notification_consumed` slot resolution before mutating `state`.
 */
export function validateNotificationSlotsBeforeApply(
  state: Pick<
    ReducedRunJournalState,
    "bufferedNotifications" | "consumedNotifications" | "notificationSlotByCommandId"
  >,
  entries: readonly JournalRecord["entry"][],
): void {
  const hasBareConsumed = entries.some(
    (e) =>
      e.kind === "notification_consumed" && e.slot === undefined && e.commandId === undefined,
  );
  if (!hasBareConsumed) return;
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
      if (entry.commandId) {
        simSlotByCmd[entry.commandId] = slotKey;
      }
      if (!simConsumed[slotKey] && simBuffered[slotKey] === undefined) {
        simBuffered[slotKey] = {
          requestId: entry.requestId,
          ...(entry.commandId ? { commandId: entry.commandId } : {}),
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
    readonly storeRecords?: boolean;
    readonly skipItemsAndFactsPush?: boolean;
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

  // One writer serializes result batches. Control submissions do not replace its outstanding receipt.
  if (shouldStoreRecords && entries.some(entry => entry.confirmOutcome)) {
    doc.lastOutcomeCommit = { version: doc.version, epoch: writerEpoch, digest: outcomeDigest(entries), timestampMs: now, endVersion: doc.version + entries.length };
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
    if (entry.kind === "writer_claim" && entry.previousWriterEpoch !== undefined)
      entry = { kind: "writer_claim", claimId: entry.claimId };
    let resolvedConsumedSlotKey: string | undefined;

    if (entry.kind === "buffered_notification") {
      const resolvedSlotKey = resolveBufferedNotificationSlotKey(
        entry.requestId,
        entry.payload,
        entry.commandId,
        entry.slot,
      );
      const parsedSlot = parseNotificationSlotKey(resolvedSlotKey);
      if (parsedSlot?.kind === "extjob_bare") {
        const targetJobId = parsedSlot.jobId;
        const candidateCallKeys = new Set<string>();
        for (const j of doc.parkedState?.pendingExternalJobs ?? []) {
          if (j.jobId === targetJobId) candidateCallKeys.add(j.callKey);
        }
        for (const st of Object.values(doc.intentStates)) {
          if (st.jobId === targetJobId) candidateCallKeys.add(st.callKey);
        }
        if (candidateCallKeys.size > 1) {
          const updated = {
            ...entry,
            ...(entry.slot === undefined && parsedSlot ? { slot: parsedSlot } : {}),
            payload: {
              ...entry.payload,
              ambiguousAtArrival: true,
              candidateCallKeys: [...candidateCallKeys],
            },
          };
          entry = shouldFreeze ? deepCloneAndFreeze(updated) : updated;
        } else if (entry.slot === undefined && parsedSlot) {
          const updated = { ...entry, slot: parsedSlot };
          entry = shouldFreeze ? deepCloneAndFreeze(updated) : updated;
        }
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
        doc.pendingInputCommandIds = doc.pendingInputCommandIds.filter(
          (id) => id !== consumedCmdId,
        );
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
      const previous = switched && !prevIntent.dispatchPermit && prevIntent.dispatchVersion === undefined
        ? { ...prevIntent, dispatchVersion: doc.records.findLast(r => r.version < doc.version &&
            r.entry.kind === "dispatch_intent" && r.entry.callKey === entry.callKey)?.version }
        : prevIntent;
      const priorWriter = switched
        ? beginWriterRecovery(entry.dispatchPermit, nextAttempt, previous,
            entry.previousWriterStopped === true || prevIntent.writerLiveness === "terminated_verified" || prevIntent.finalCommitEpochFenced === true).priorWriter
        : prevIntent?.priorWriter;
      doc.intentStates[entry.callKey] = {
        ...(priorWriter ? { priorWriter } : {}),
        ...(!entry.dispatchPermit ? { dispatchVersion: doc.version } : {}),
        callKey: entry.callKey,
        ...(entry.providerCallId ? { providerCallId: entry.providerCallId } : {}),
        ...(entry.sourceIndex !== undefined ? { sourceIndex: entry.sourceIndex } : {}),
        toolName: entry.toolName,
        ...(entry.toolVersion ? { toolVersion: entry.toolVersion } : {}),
        effectClass: entry.effectClass ?? "external",
        effectIdempotencyKey: entry.effectIdempotencyKey,
        argsDigest: entry.argsDigest,
        ...(entry.args ? { args: entry.args } : {}),
        ...(entry.expectedResourceVersion !== undefined
          ? { expectedResourceVersion: entry.expectedResourceVersion }
          : {}),
        ...(entry.dispatchPermit ? { dispatchPermit: entry.dispatchPermit } : {}),
        targetResources: entry.targetResources,
        conflictDomain: entry.conflictDomain,
        writerEpoch,
        ...(entry.isMetaWrapper || prevIntent?.isMetaWrapper ? { isMetaWrapper: true } : {}),
        ...(entry.terminateAfterCall || prevIntent?.terminateAfterCall
          ? { terminateAfterCall: true }
          : {}),
        ...(entry.jobId ? { jobId: entry.jobId } : {}),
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
      if (entry.effectClass !== "pure_read" && !entry.isMetaWrapper) updateWriterIndex(doc, writer);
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
        if (entry.jobId !== undefined) st.jobId = entry.jobId;
        if (entry.effectOutcome !== undefined) st.effectOutcome = entry.effectOutcome;
        if (entry.writerLiveness === "terminated_verified" || entry.finalCommitEpochFenced) st.writerLiveness = "terminated_verified";
        else if (entry.writerLiveness === "alive" && st.writerLiveness !== "terminated_verified") st.writerLiveness = "alive";
        if (entry.finalCommitEpochFenced !== undefined) {
          st.finalCommitEpochFenced = entry.finalCommitEpochFenced;
        }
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
      if (st && entry.jobId) applyEarlyJobStop(doc, st, entry.jobId);
      if (st) updateWriterIndex(doc, st);
      else if (entry.writerLiveness === "terminated_verified" || entry.finalCommitEpochFenced) delete doc.activeWriters[entry.callKey];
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
          const writer = doc.intentStates[job.callKey];
          if (writer) {
            writer.jobId = job.jobId;
            applyEarlyJobStop(doc, writer, job.jobId);
            updateWriterIndex(doc, writer);
            if (writer.priorWriter || writersStopped(writer)) continue;
          }
          if (job.finalCommitEpochFenced !== true && !(writer && writersStopped(writer))) {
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
      if (notification.notificationKind === "external_job_result" && notification.writerStopped === true &&
          typeof notification.callKey === "string" && typeof notification.jobId === "string") {
        const writer = doc.intentStates[notification.callKey];
        if (writer) {
          applyWriterStop(writer, { jobId: notification.jobId });
          updateWriterIndex(doc, writer);
        }
      }
      const slotKey = resolveBufferedNotificationSlotKey(
        entry.requestId,
        entry.payload,
        entry.commandId,
        entry.slot,
      );
      const slotByCmd = (doc.notificationSlotByCommandId ??= {});
      if (entry.commandId) {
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
          ...(entry.commandId ? { commandId: entry.commandId } : {}),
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
      if (consumedCmdId) consumeReceipt(doc, consumedCmdId, options?.onImplicitConsumption);
      if (!ownedByOtherCommand) {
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
        ...(entry.conservativeSettled ? { conservativeSettled: true } : {}),
        status: entry.status,
      };
    } else if (entry.kind === "fact") {
      const proof = entry.event;
      if (proof.type === "writer_termination_verified" || (proof.type === "late_effect_reconciled" && proof.writerStopped)) {
        const writer = doc.intentStates[proof.callKey];
        if (writer) {
          applyWriterStop(writer, proof);
          updateWriterIndex(doc, writer);
        }
      }
      if (!skipItemsAndFactsPush) {
        doc.facts.push(entry.event);
      }
      if (entry.event.type === "input_accepted") {
        if (!doc.pendingInputCommandIds.includes(entry.event.commandId)) {
          doc.pendingInputCommandIds.push(entry.event.commandId);
        }
      } else if (entry.event.type === "cancel_accepted") {
        doc.cancelAccepted = true;
      } else if (entry.event.type === "permission_revoked") {
        if (entry.event.toolName) {
          if (!doc.revokedTools.includes(entry.event.toolName)) {
            doc.revokedTools.push(entry.event.toolName);
          }
        } else {
          doc.allToolsRevoked = true;
        }
      } else if (
        entry.event.type === "subrun_detached_from_parent" ||
        entry.event.type === "subrun_promoted_to_background"
      ) {
        if (!doc.detachedTransferIds.includes(entry.event.transferId)) {
          doc.detachedTransferIds.push(entry.event.transferId);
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
        doc.pendingInputCommandIds = [];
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
            if (prevRec) {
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
          doc.bufferedNotifications = dictionary();
          for (const [cmdId, recEntry] of Object.entries(doc.commandReceipts)) {
            if (recEntry.receipt.status === "accepted_in_run") {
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
          kind: "notification_consumed", requestId: getNotificationSlotRawId(slot), slot, ...(commandId ? { commandId } : {}),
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
  "closed" | "version" | "items" | "facts" | "openInputId" | "openPayloadDigest" | "parked" | "inFlightTurn" | "pendingTerminalAfterTurn" | "budgetIntents">): boolean {
  if (doc.closed) return true;
  if (doc.version === 0) return false;
  const opened = doc.facts.find(f => f.type === "run_opened");
  if (doc.openPayloadDigest?.startsWith("engine-open-v2:") && opened?.type !== "run_opened") return false;
  if (opened?.type === "run_opened" && opened.initialHistoryLength !== undefined) {
    const initial = doc.items[opened.initialHistoryLength];
    return initial?.kind === "user_input" && initial.commandId === doc.openInputId;
  }
  return doc.items.length > 0 || !!doc.parked || !!doc.inFlightTurn || !!doc.pendingTerminalAfterTurn ||
    Object.keys(doc.budgetIntents ?? {}).length > 0;
}

export function isRunReady(doc: ReducedRunJournalState): boolean {
  return hasOpeningData(doc) || (doc.version > 0 && Object.keys(doc.intentStates).length > 0);
}

export function buildSnapshotFromReducedState(
  doc: ReducedRunJournalState,
  options?: { readonly cloneAndFreeze?: boolean },
): JournalRunSnapshot {
  const jobOwners = new Map<string, Set<string>>();
  const addOwner = (jobId: string, callKey: string): void => {
    let set = jobOwners.get(jobId);
    if (!set) {
      set = new Set();
      jobOwners.set(jobId, set);
    }
    set.add(callKey);
  };
  let recoveredWriters: Record<string, WriterStopState> | undefined;
  for (const st of Object.values(doc.intentStates)) {
    if (st.recoveryAttemptCount) (recoveredWriters ??= dictionary())[st.callKey] = writerProjection(st);
    if (st.priorWriter?.jobId) addOwner(st.priorWriter.jobId, st.callKey);
    if (st.jobId) addOwner(st.jobId, st.callKey);
  }
  for (const j of doc.parkedState?.pendingExternalJobs ?? []) {
    addOwner(j.jobId, j.callKey);
  }
  const historicalJobCallKeys: Record<string, readonly string[]> = dictionary();
  for (const [jobId, set] of jobOwners.entries()) {
    if (set.size > 0) historicalJobCallKeys[jobId] = [...set];
  }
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
        ...(entry.commandId ? { commandId: entry.commandId } : {}),
        payload: entry.payload,
        ...(entry.version !== undefined ? { version: entry.version } : {}),
      };
    }
  }
  const hasBudgetIntents = Object.keys(doc.budgetIntents).length > 0;
  const hasHistoricalJobs = Object.keys(historicalJobCallKeys).length > 0;
  const hasBufferedNotifications = Object.keys(bufferedNotifications).length > 0;
  const hasNotificationSlotByCommandId =
    Object.keys(doc.notificationSlotByCommandId ?? {}).length > 0;

  const { normalizedFacts } = projectOpening(doc, doc.records, false);
  const snap: JournalRunSnapshot = {
    ...(!isRunReady(doc) && !doc.coordination ? { openingPending: true } : {}),
    ...(recoveredWriters ? { recoveredWriters } : {}),
    runId: doc.runId,
    openInputId: doc.openInputId,
    openPayloadDigest: doc.openPayloadDigest,
    version: doc.version,
    writerEpoch: doc.writerEpoch,
    closed: doc.closed,
    parked: doc.parked,
    cancelAccepted: doc.cancelAccepted,
    items: doc.items,
    facts: normalizedFacts ?? doc.facts,
    ...(doc.terminal ? { terminal: doc.terminal } : {}),
    ...(doc.persistedSpec ? { persistedSpec: doc.persistedSpec } : {}),
    ...(doc.parentRunId ? { parentRunId: doc.parentRunId } : {}),
    ...(doc.detachedTransferIds.length > 0 ? { detachedTransferIds: doc.detachedTransferIds } : {}),
    ...(doc.runDeadlineAtMs !== undefined ? { runDeadlineAtMs: doc.runDeadlineAtMs } : {}),
    ...(doc.revokedTools.length > 0 ? { revokedTools: doc.revokedTools } : {}),
    ...(doc.allToolsRevoked ? { allToolsRevoked: true } : {}),
    ...(doc.forbiddenEffectKeys.length > 0
      ? { forbiddenEffectKeys: doc.forbiddenEffectKeys }
      : {}),
    ...(hasBudgetIntents ? { budgetIntents: doc.budgetIntents } : {}),
    ...(hasHistoricalJobs ? { historicalJobCallKeys } : {}),
    ...(hasBufferedNotifications || doc.parked ? { bufferedNotifications } : {}),
    ...(hasNotificationSlotByCommandId
      ? { notificationSlotByCommandId: doc.notificationSlotByCommandId }
      : {}),
    ...(doc.inFlightTurn ? { inFlightTurn: doc.inFlightTurn } : {}),
    ...(doc.pendingTerminalAfterTurn
      ? { pendingTerminalAfterTurn: doc.pendingTerminalAfterTurn }
      : {}),
    ...(doc.coordinationState ? { coordinationState: doc.coordinationState } : {}),
  };

  const projected = withRecordedParent(snap);
  return options?.cloneAndFreeze !== false ? deepCloneAndFreeze(projected) : projected;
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
      ...(item.entry.commandId ? { commandId: item.entry.commandId } : {}),
      payload: item.entry.payload,
    };
  }
  return deepCloneAndFreeze(out);
}
