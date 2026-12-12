import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import type { JournalRecord } from "./contracts.js";
import { applyJournalEntriesToState, type ReducedRunJournalState } from "./journal-state-reducer.js";

/** A v1 document is also the checkpoint at the start of a v2 run file. */
export interface PersistedRunDoc extends ReducedRunJournalState {
  readonly schemaVersion: 1;
  [source]?: {
    readonly version: number;
    readonly compactedThrough: number;
    readonly offset: number;
    readonly digest: string;
    readonly batches: number;
  };
}

const source = Symbol("verified run prefix");

interface Batch {
  readonly txSeq: number;
  readonly writerEpoch: number;
  readonly timestampMs?: number;
  readonly entries: readonly JournalRecord["entry"][];
  readonly permit?: string;
  readonly modelAdmission?: ReducedRunJournalState["modelAdmission"];
  readonly outcome?: ReducedRunJournalState["lastOutcomeCommit"];
}

interface RunDelta {
  readonly schemaVersion: 2;
  readonly runId: string;
  readonly offset: number;
  readonly digest: string;
  readonly fromVersion: number;
  readonly batch: Batch;
}

interface RunFile {
  readonly schemaVersion: 2;
  readonly segments: [PersistedRunDoc, ...Batch[]];
  readonly version: number;
  readonly digest: string;
}

// The only literal newline separates the appendable JSON prefix from its replaceable
// footer. A cut at any record boundary still lacks the checksum and cannot read as valid.
function footer(version: number, digest: string): string {
  return '\n],"version":' + version + ',"digest":"' + digest + '"}';
}

export function encodeCheckpoint(doc: PersistedRunDoc): string {
  const base = JSON.stringify(doc);
  if (doc.coordination) return base; // The reducer already replaces this row in place.
  const prefix = '{"schemaVersion":2,"segments":[' + base;
  return prefix + footer(doc.version, createHash("sha256").update(prefix).digest("hex"));
}

export function decodeRun(raw: string, retainOffset = true): PersistedRunDoc {
  const file = JSON.parse(raw) as PersistedRunDoc | RunFile;
  const doc = file.schemaVersion === 2 ? file.segments[0] : file;
  if (doc.schemaVersion !== 1 || typeof doc.runId !== "string" || !Number.isSafeInteger(doc.version)
    || !Number.isSafeInteger(doc.writerEpoch) || !Array.isArray(doc.records)) {
    throw new Error("Invalid run checkpoint.");
  }
  for (const k of ["activeWriters","bufferedNotifications","consumedNotifications","notificationSlotByCommandId",
    "commandReceipts","consumedPermits","intentStates","budgetIntents"] as const) {
    Object.setPrototypeOf(doc[k] ??= Object.create(null), null);
  }
  if (file.schemaVersion === 1) return doc;
  const end = raw.lastIndexOf("\n");
  const prefix = raw.slice(0, end);
  const digest = createHash("sha256").update(prefix).digest("hex");
  if (end < 0 || raw.slice(end) !== footer(file.version, digest)) {
    throw new Error("Invalid run checksum.");
  }
  const [, ...batches] = file.segments;
  for (const batch of batches) {
    if (batch.txSeq <= (doc.lastAppliedTxSeq ?? 0) || batch.writerEpoch < doc.writerEpoch) {
      throw new Error("Invalid run transaction order.");
    }
    doc.writerEpoch = batch.writerEpoch;
    applyJournalEntriesToState(doc, doc.writerEpoch, batch.entries, {
      nowMs: batch.timestampMs, cloneAndFreezeEntries: false,
    });
    if (batch.permit !== undefined) doc.consumedPermits[batch.permit] = true;
    if (batch.modelAdmission) doc.modelAdmission = batch.modelAdmission;
    if (batch.outcome) doc.lastOutcomeCommit = batch.outcome;
    doc.lastAppliedTxSeq = batch.txSeq;
  }
  if (doc.version !== file.version) throw new Error("Invalid run version.");
  if (retainOffset) doc[source] = {
    version: doc.version, compactedThrough: doc.compactedThroughVersion,
    offset: Buffer.byteLength(prefix), digest, batches: batches.length,
  };
  return doc;
}

export function stageRun(doc: PersistedRunDoc, txSeq: number, permit?: string): PersistedRunDoc | RunDelta {
  const prior = doc[source];
  // An explicit cut changes retained records. Periodic folds bound replay without
  // advancing the public compaction cursor or dropping receipts and writer evidence.
  if (!prior || prior.compactedThrough !== doc.compactedThroughVersion || prior.batches >= 255) {
    return { ...doc, lastAppliedTxSeq: txSeq };
  }
  const count = doc.version - prior.version;
  const records = count ? doc.records.slice(-count) : [];
  return {
    schemaVersion: 2, runId: doc.runId, offset: prior.offset, digest: prior.digest,
    fromVersion: prior.version,
    batch: {
      txSeq, writerEpoch: doc.writerEpoch, timestampMs: records[0]?.timestampMs,
      entries: records.map(record => record.entry), permit,
      modelAdmission: !count && !permit ? doc.modelAdmission : undefined,
      outcome: doc.lastOutcomeCommit?.version === prior.version ? doc.lastOutcomeCommit : undefined,
    },
  };
}

/** Only a durable redo marker may replace a footer. Verify the full committed prefix
 * and accept exactly the old footer or an interrupted write of this marker's suffix. */
export async function applyRunDelta(filePath: string, delta: RunDelta): Promise<void> {
  const raw = await fs.readFile(filePath);
  const prefix = raw.subarray(0, delta.offset);
  const hash = createHash("sha256").update(prefix);
  const append = "," + JSON.stringify(delta.batch);
  const nextVersion = delta.fromVersion + delta.batch.entries.length;
  const suffix = Buffer.from(append + footer(nextVersion, hash.copy().update(append).digest("hex")));
  const current = raw.subarray(delta.offset);
  if (hash.digest("hex") !== delta.digest ||
      (!current.equals(Buffer.from(footer(delta.fromVersion, delta.digest))) &&
       !current.equals(suffix.subarray(0, current.length)))) {
    const later = decodeRun(raw.toString("utf8"));
    if (later.runId === delta.runId && (later.lastAppliedTxSeq ?? 0) >= delta.batch.txSeq) return;
    throw new Error("Run file does not match committed transaction.");
  }
  // Windows append-only handles do not necessarily have the right to truncate.
  await fs.truncate(filePath, delta.offset);
  const file = await fs.open(filePath, fs.constants.O_WRONLY | fs.constants.O_APPEND);
  try {
    await file.writeFile(suffix);
    await file.sync();
  } finally {
    await file.close();
  }
}
