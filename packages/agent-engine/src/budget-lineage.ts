import {
  IdempotencyConflictError,
  VersionConflictError,
  type BudgetLease,
  type FactEvent,
  type JournalPort,
  type JournalAddress,
  type JournalRecord,
  type JournalRunSnapshot,
  type PersistedBudgetIntentRecord,
  type PersistedBudgetScopeCap,
  type PersistedBudgetSpec,
} from "./contracts.js";
import { childMembership, deepCloneAndFreeze, dictionary, withRecordedParent } from "./journal-state-reducer.js";
import {
  InMemoryBudgetLease,
  wrapWithSharedJournalRootBudget,
} from "./retry-and-budget.js";

export function rootBudgetCoordStreamId(rootLeaseId: string): string {
  return `__coord__:root:${rootLeaseId}`;
}

export function transferCoordStreamId(transferId: string): string {
  return `__coord__:transfer:${transferId}`;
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

export interface CoordBudgetAttemptEntry {
  readonly attemptId: string;
  readonly runId: string;
  readonly scopeIds: readonly string[];
  readonly reservedTokens: number;
  readonly reservedCostMicros: number;
  readonly actualTokens?: number;
  readonly actualCostMicros?: number;
  readonly status: "reserved" | "settled" | "released";
  readonly conservativeRetained?: boolean;
  readonly updatedAtMs: number;
}

export interface CoordPromotedRunRecord {
  readonly runId: string;
  readonly parentRunId: string;
  readonly transferId: string;
  readonly ownScopeId: string;
  readonly transferredTokens?: number;
  readonly transferredCostMicros?: number;
  readonly preDetachAttemptIds: readonly string[];
  readonly preDetachLineageScopeIds: readonly string[];
}

export interface CoordRunTopologyRecord {
  readonly runId: string;
  readonly parentRunId?: string;
  readonly lineageScopes: readonly PersistedBudgetScopeCap[];
  readonly childRunIds: readonly string[];
}

export interface RootBudgetCoordDoc {
  readonly schemaVersion: 1;
  readonly rootLeaseId: string;
  readonly hardBudget: boolean;
  readonly maxTotalTokens?: number;
  readonly maxCostMicros?: number;
  readonly scopeCaps: Readonly<Record<string, PersistedBudgetScopeCap>>;
  readonly runs: Readonly<Record<string, CoordRunTopologyRecord>>;
  readonly promotedByRunId: Readonly<Record<string, CoordPromotedRunRecord>>;
  readonly detachedOutByScopeId: Readonly<
    Record<string, { readonly tokens: number; readonly costMicros: number }>
  >;
  readonly detachedOutByRunId: Readonly<
    Record<string, { readonly tokens: number; readonly costMicros: number }>
  >;
  readonly recordedTransferIds: readonly string[];
  readonly attempts: Readonly<Record<string, CoordBudgetAttemptEntry>>;
}

export interface TransferCoordDoc {
  readonly schemaVersion: 1;
  readonly transferId: string;
  readonly parentRunId: string;
  readonly childRunId: string;
  readonly controllerId: string;
  readonly requestDigest: string;
  readonly transferredTokens?: number;
  readonly transferredCostMicros?: number;
}

interface EnclosingPromotedInfo {
  readonly ancestorRunId: string;
  readonly ancInfo: CoordPromotedRunRecord;
  readonly preDetachLineageScopeIds: readonly string[];
  readonly postDetachScopes: readonly PersistedBudgetScopeCap[];
}

const MAX_COORD_CAS_ATTEMPTS = 64;

function minDefined(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.min(a, b);
}

function readRootState(value: Readonly<Record<string,unknown>> | undefined): RootBudgetCoordDoc | undefined {
  if (!value) return undefined;
  const doc = value as unknown as RootBudgetCoordDoc;
  return {...doc, runs:dictionary(doc.runs), attempts:dictionary(doc.attempts),
    scopeCaps:dictionary(doc.scopeCaps), promotedByRunId:dictionary(doc.promotedByRunId),
    detachedOutByRunId:dictionary(doc.detachedOutByRunId), detachedOutByScopeId:dictionary(doc.detachedOutByScopeId)};
}

function createEmptyRootCoordDoc(
  rootLeaseId: string,
  defaults?: {
    readonly hardBudget?: boolean;
    readonly maxTotalTokens?: number;
    readonly maxCostMicros?: number;
  },
): RootBudgetCoordDoc {
  return {
    schemaVersion: 1,
    rootLeaseId,
    hardBudget: defaults?.hardBudget ?? true,
    ...(defaults?.maxTotalTokens !== undefined ? { maxTotalTokens: defaults.maxTotalTokens } : {}),
    ...(defaults?.maxCostMicros !== undefined ? { maxCostMicros: defaults.maxCostMicros } : {}),
    scopeCaps: dictionary(),
    runs: dictionary(),
    promotedByRunId: dictionary(),
    detachedOutByScopeId: dictionary(),
    detachedOutByRunId: dictionary(),
    recordedTransferIds: [],
    attempts: dictionary(),
  };
}

/**
 * Engine-owned cross-instance shared root budget & hierarchical detach coordinator built
 * strictly on top of the narrow `JournalPort` primitives (`openRun`, `append`, `commitMultiRun`,
 * `read`, `snapshot`) — zero `node:fs` imports, zero `O(total runs)` scans, and 100% compatible
 * with any custom durable `JournalPort`.
 */
class HistoricalTransferOrderError extends Error {
  override readonly name = "HistoricalTransferOrderError";
  readonly code = "historical_transfer_order_unknown";
  constructor(readonly debit: string, readonly promotion: string) {
    super(`The retained journal does not establish budget ownership between transfers "${debit}" and "${promotion}".`);
  }
}

export class SharedBudgetLineageCoordinator {
  private readonly restoredRootLeases = new Map<string, InMemoryBudgetLease>();
  private readonly restoredScopeLeases = new Map<string, InMemoryBudgetLease>();
  private readonly scopeOwnerRunIds = new Map<string, Set<string>>();

  constructor(readonly journal: JournalPort) {}

  /** Evicts cached scope/root leases belonging to closed runs beyond `maxRetainedClosedRuns`. */
  evictClosedRun(runId: string, isRunStillReferenced?: (id: string) => boolean): void {
    for (const [scopeKey, owners] of [...this.scopeOwnerRunIds.entries()]) {
      owners.delete(runId);
      const anyAlive = [...owners].some((id) => isRunStillReferenced?.(id) ?? false);
      if (owners.size === 0 || !anyAlive) {
        this.scopeOwnerRunIds.delete(scopeKey);
        this.restoredScopeLeases.delete(scopeKey);
        this.restoredRootLeases.delete(scopeKey);
      }
    }
    this.restoredScopeLeases.delete(`detached:${runId}`);
    this.restoredRootLeases.delete(`detached:${runId}`);
  }

  private trackLeaseOwner(key: string, runId: string): void {
    let set = this.scopeOwnerRunIds.get(key);
    if (!set) {
      set = new Set();
      this.scopeOwnerRunIds.set(key, set);
    }
    set.add(runId);
  }

  private async ensureCoordStream(
    streamId: string,
  ): Promise<{
    readonly version: number;
    readonly writerEpoch: number;
    readonly coordinationState?: Readonly<Record<string, unknown>>;
  }> {
    const existing = await this.journal.snapshot({ coordinationId: streamId });
    if (existing) {
      if (existing.coordinationState !== undefined || existing.version === 0) {
        return {
          version: existing.version,
          writerEpoch: Math.max(1, existing.writerEpoch),
          ...(existing.coordinationState ? { coordinationState: existing.coordinationState } : {}),
        };
      }
      const recs = await this.journal.read({ coordinationId: streamId }, 0);
      let latestDoc: Readonly<Record<string, unknown>> | undefined;
      for (const r of recs) {
        if (r.entry.kind === "coordination_state") {
          latestDoc = r.entry.doc;
        }
      }
      return {
        version: existing.version,
        writerEpoch: Math.max(1, existing.writerEpoch),
        ...(latestDoc ? { coordinationState: latestDoc } : {}),
      };
    }

    await this.journal.openRun({
      runId: { coordinationId: streamId },
      inputId: `coord-open:${streamId}`,
      payloadDigest: "coord-v1",
      writerEpoch: 1,
    });
    const opened = await this.journal.snapshot({ coordinationId: streamId });
    if (!opened) {
      return { version: 0, writerEpoch: 1 };
    }
    if (opened.coordinationState === undefined && opened.version > 0) {
      const recs = await this.journal.read({ coordinationId: streamId }, 0);
      let latestDoc: Readonly<Record<string, unknown>> | undefined;
      for (const r of recs) {
        if (r.entry.kind === "coordination_state") {
          latestDoc = r.entry.doc;
        }
      }
      return {
        version: opened.version,
        writerEpoch: Math.max(1, opened.writerEpoch),
        ...(latestDoc ? { coordinationState: latestDoc } : {}),
      };
    }
    return {
      version: opened.version,
      writerEpoch: Math.max(1, opened.writerEpoch),
      ...(opened.coordinationState ? { coordinationState: opened.coordinationState } : {}),
    };
  }

  /**
   * Reads a lineage snapshot with bounded `[5, 10]ms` transient I/O retry on durable journals.
   * Never swallows persistent I/O errors (fail-closed!), while returning `undefined` cleanly when
   * `mustExist === false` and the run ID does not exist (e.g. synthetic `rootLeaseId` or pre-open child).
   */
  async readLineageSnapshot(
    targetRunId: JournalAddress,
    mustExist = false,
  ): Promise<JournalRunSnapshot | undefined> {
    if (!this.journal.isDurable) {
      const snap = await this.journal.snapshot(targetRunId);
      return snap && withRecordedParent(snap);
    }
    const retryDelaysMs = [5, 10] as const;
    let lastErr: unknown;
    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
      try {
        const snap = await this.journal.snapshot(targetRunId);
        if (snap !== undefined) {
          return withRecordedParent(snap);
        }
        if (!mustExist) {
          return undefined;
        }
        lastErr = new Error(`Authoritative durable lineage snapshot for "${targetRunId}" is missing.`);
      } catch (err) {
        lastErr = err;
      }
      const waitMs = retryDelaysMs[attempt];
      if (waitMs !== undefined) {
        await new Promise((r) => setTimeout(r, waitMs));
      }
    }
    throw lastErr instanceof Error
      ? lastErr
      : new Error(
          `Failed to read authoritative durable lineage snapshot for "${targetRunId}": ${String(lastErr)}`,
        );
  }

  /**
   * Walks ONLY the `O(关联节点数)` connected run-tree starting from `seedRunIds` (climbing `parentRunId`
   * to the tree root and descending `subrun_spawned` edges — NEVER scanning unrelated runs!).
   */
  private async collectConnectedLineageSnapshots(
    seedRunIds: readonly (string | undefined)[],
    knownSnapshots?: ReadonlyMap<string, JournalRunSnapshot>,
  ): Promise<Map<string, JournalRunSnapshot>> {
    const out = new Map<string, JournalRunSnapshot>();
    if (knownSnapshots) {
      for (const [id, snap] of knownSnapshots.entries()) {
        out.set(id, snap);
      }
    }
    const loadSnap = async (
      id: string,
      mustExist = false,
    ): Promise<JournalRunSnapshot | undefined> => {
      const cached = out.get(id);
      if (cached) return cached;
      const snap = await this.readLineageSnapshot(id, mustExist);
      if (snap) out.set(id, snap);
      return snap;
    };

    const roots = new Set<string>();
    for (const rawSeed of seedRunIds) {
      if (rawSeed === undefined) continue;
      let curId: string | undefined = rawSeed;
      const visitedUp = new Set<string>();
      while (curId && !visitedUp.has(curId)) {
        visitedUp.add(curId);
        const snap = await loadSnap(curId, curId !== rawSeed);
        if (!snap) break;
        if (!snap.parentRunId) {
          roots.add(snap.runId);
          break;
        }
        curId = snap.parentRunId;
      }
      if (curId && !roots.size) {
        roots.add(rawSeed);
      }
    }

    const queue = [...roots, ...out.keys()];
    const walked = new Set<string>();
    while (queue.length > 0) {
      const id = queue.shift()!;
      if (walked.has(id)) continue;
      walked.add(id);
      const snap = await loadSnap(id);
      if (!snap) continue;
      for (const [child, relation] of childMembership(snap.facts)) {
        if (relation !== "failed" && !walked.has(child)) queue.push(child);
      }
    }
    return out;
  }

  private mergeLineageSnapshotsIntoCoordDoc(
    prevDoc: RootBudgetCoordDoc,
    snapsById: ReadonlyMap<string, JournalRunSnapshot>,
    defaults?: {
      readonly hardBudget?: boolean;
      readonly maxTotalTokens?: number;
      readonly maxCostMicros?: number;
    },
  ): {
    readonly doc: RootBudgetCoordDoc;
    readonly enclosingByRunId: Map<string, EnclosingPromotedInfo>;
  } {
    let hardBudget = prevDoc.hardBudget || (defaults?.hardBudget ?? false);
    let maxTotalTokens = minDefined(prevDoc.maxTotalTokens, defaults?.maxTotalTokens);
    let maxCostMicros = minDefined(prevDoc.maxCostMicros, defaults?.maxCostMicros);

    const scopeCaps: Record<string, PersistedBudgetScopeCap> = dictionary(prevDoc.scopeCaps);
    const registerCap = (cap: PersistedBudgetScopeCap): void => {
      const existing = scopeCaps[cap.scopeId];
      const tok = minDefined(existing?.maxTotalTokens, cap.maxTotalTokens);
      const cost = minDefined(existing?.maxCostMicros, cap.maxCostMicros);
      scopeCaps[cap.scopeId] = {
        scopeId: cap.scopeId,
        ...(tok !== undefined ? { maxTotalTokens: tok } : {}),
        ...(cost !== undefined ? { maxCostMicros: cost } : {}),
      };
    };

    const runs: Record<string, CoordRunTopologyRecord> = dictionary(prevDoc.runs);
    for (const snap of snapsById.values()) {
      const bs = snap.persistedSpec?.budgetSpec;
      const belongsToRoot =
        bs?.rootLeaseId === prevDoc.rootLeaseId ||
        `detached:${snap.runId}` === prevDoc.rootLeaseId ||
        runs[snap.runId] !== undefined ||
        (snap.parentRunId !== undefined && runs[snap.parentRunId] !== undefined);
      if (!belongsToRoot && snapsById.size > 1) {
        // Check if ancestor belongs to root
        let anc = snap.parentRunId;
        let connected = false;
        const seen = new Set<string>();
        while (anc && !seen.has(anc)) {
          seen.add(anc);
          const aSnap = snapsById.get(anc);
          if (
            aSnap?.persistedSpec?.budgetSpec?.rootLeaseId === prevDoc.rootLeaseId ||
            `detached:${anc}` === prevDoc.rootLeaseId ||
            runs[anc] !== undefined
          ) {
            connected = true;
            break;
          }
          anc = aSnap?.parentRunId;
        }
        if (!connected) continue;
      }

      if (bs?.rootLeaseId === prevDoc.rootLeaseId) {
        if (bs.hardBudget) hardBudget = true;
        maxTotalTokens = minDefined(maxTotalTokens, bs.rootMaxTotalTokens);
        maxCostMicros = minDefined(maxCostMicros, bs.rootMaxCostMicros);
      }
      const childIds = new Set<string>(runs[snap.runId]?.childRunIds ?? []);
      for (const [id, relation] of childMembership(snap.facts)) {
        if (relation === "failed") childIds.delete(id);
        else childIds.add(id);
      }
      // A different lease supplied on resume replaces a standalone root, not its
      // unpaid attempts. Never treat the original root as a slice of the new one.
      const reboundRoot =
        bs?.rootLeaseId !== undefined &&
        bs.rootLeaseId !== prevDoc.rootLeaseId &&
        !snap.parentRunId &&
        childIds.size === 0 &&
        bs.lineageScopes?.length === 1 &&
        bs.lineageScopes[0]?.scopeId === bs.rootLeaseId &&
        !snap.facts.some((fact) => fact.type === "subrun_promoted_to_background");
      const scopes = reboundRoot
        ? [{ scopeId: prevDoc.rootLeaseId, maxTotalTokens, maxCostMicros }]
        : (bs?.lineageScopes ?? runs[snap.runId]?.lineageScopes ?? []);
      for (const s of scopes) registerCap(s);
      if (!reboundRoot && (bs?.maxTotalTokens !== undefined || bs?.maxCostMicros !== undefined)) {
        const selfScopeId =
          snap.parentRunId === undefined ? prevDoc.rootLeaseId : `run:${snap.runId}`;
        registerCap({
          scopeId: selfScopeId,
          ...(bs.maxTotalTokens !== undefined ? { maxTotalTokens: bs.maxTotalTokens } : {}),
          ...(bs.maxCostMicros !== undefined ? { maxCostMicros: bs.maxCostMicros } : {}),
        });
      }
      runs[snap.runId] = {
        runId: snap.runId,
        ...(snap.parentRunId ? { parentRunId: snap.parentRunId } : {}),
        lineageScopes: scopes,
        childRunIds: [...childIds],
      };
    }

    const promotedByRunId: Record<string, CoordPromotedRunRecord> = dictionary(prevDoc.promotedByRunId);
    for (const snap of snapsById.values()) {
      if (!runs[snap.runId]) continue;
      const prom = [...snap.facts]
        .reverse()
        .find(
          (f): f is Extract<FactEvent, { type: "subrun_promoted_to_background" }> =>
            f.type === "subrun_promoted_to_background",
        );
      if (!prom) continue;
      const preSet = attemptsBeforeLocalPromotion(prom.version,
        [...(prom.preDetachAttemptIds ?? []), ...(promotedByRunId[snap.runId]?.preDetachAttemptIds ?? [])],
        snap.budgetIntents);
      const preLineageIds =
        snap.persistedSpec?.budgetSpec?.lineageScopes?.map((s) => s.scopeId) ??
        runs[snap.runId]?.lineageScopes.map((s) => s.scopeId) ?? [
          prevDoc.rootLeaseId,
          `run:${snap.runId}`,
        ];
      const ownScopeId = `detached:${snap.runId}`;
      registerCap({
        scopeId: ownScopeId,
        ...(prom.transferredTokens !== undefined ? { maxTotalTokens: prom.transferredTokens } : {}),
        ...(prom.transferredCostMicros !== undefined
          ? { maxCostMicros: prom.transferredCostMicros }
          : {}),
      });
      promotedByRunId[snap.runId] = {
        runId: snap.runId,
        parentRunId: prom.parentRunId,
        transferId: prom.transferId,
        ownScopeId,
        ...(prom.transferredTokens !== undefined
          ? { transferredTokens: prom.transferredTokens }
          : {}),
        ...(prom.transferredCostMicros !== undefined
          ? { transferredCostMicros: prom.transferredCostMicros }
          : {}),
        preDetachAttemptIds: [...preSet],
        preDetachLineageScopeIds: preLineageIds,
      };
    }

    // Resolve enclosing promoted ancestor for foreground descendants of a detached run (`C -> G`).
    const enclosingByRunId = new Map<string, EnclosingPromotedInfo>();
    const postDetachScopesByRunId = new Map<string, readonly PersistedBudgetScopeCap[]>();
    for (const r of Object.values(runs)) {
      if (promotedByRunId[r.runId]) {
        const p = promotedByRunId[r.runId]!;
        const rootPrefix: PersistedBudgetScopeCap[] =
          p.ownScopeId === prevDoc.rootLeaseId
            ? []
            : [
                {
                  scopeId: prevDoc.rootLeaseId,
                  ...(maxTotalTokens !== undefined ? { maxTotalTokens } : {}),
                  ...(maxCostMicros !== undefined ? { maxCostMicros } : {}),
                },
              ];
        postDetachScopesByRunId.set(r.runId, [
          ...rootPrefix,
          {
            scopeId: p.ownScopeId,
            ...(p.transferredTokens !== undefined ? { maxTotalTokens: p.transferredTokens } : {}),
            ...(p.transferredCostMicros !== undefined
              ? { maxCostMicros: p.transferredCostMicros }
              : {}),
          },
        ]);
        continue;
      }
      const chain: string[] = [];
      let cur: string | undefined = r.parentRunId;
      const seen = new Set<string>([r.runId]);
      let foundProm: CoordPromotedRunRecord | undefined;
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        if (promotedByRunId[cur]) {
          foundProm = promotedByRunId[cur];
          break;
        }
        chain.push(cur);
        cur = runs[cur]?.parentRunId;
      }
      if (foundProm) {
        chain.reverse();
        const interCaps: PersistedBudgetScopeCap[] = chain.map((id) => {
          const cap = scopeCaps[`run:${id}`];
          return cap ?? { scopeId: `run:${id}` };
        });
        const selfCap = scopeCaps[`run:${r.runId}`] ?? { scopeId: `run:${r.runId}` };
        const rootPrefix: PersistedBudgetScopeCap[] =
          foundProm.ownScopeId === prevDoc.rootLeaseId
            ? []
            : [
                {
                  scopeId: prevDoc.rootLeaseId,
                  ...(maxTotalTokens !== undefined ? { maxTotalTokens } : {}),
                  ...(maxCostMicros !== undefined ? { maxCostMicros } : {}),
                },
              ];
        const postScopes: PersistedBudgetScopeCap[] = [
          ...rootPrefix,
          {
            scopeId: foundProm.ownScopeId,
            ...(foundProm.transferredTokens !== undefined
              ? { maxTotalTokens: foundProm.transferredTokens }
              : {}),
            ...(foundProm.transferredCostMicros !== undefined
              ? { maxCostMicros: foundProm.transferredCostMicros }
              : {}),
          },
          ...interCaps,
          selfCap,
        ];
        postDetachScopesByRunId.set(r.runId, postScopes);
        const preIds =
          r.lineageScopes.length > 0
            ? r.lineageScopes.map((s) => s.scopeId)
            : [...foundProm.preDetachLineageScopeIds, ...chain.map((id) => `run:${id}`), `run:${r.runId}`];
        enclosingByRunId.set(r.runId, {
          ancestorRunId: foundProm.runId,
          ancInfo: foundProm,
          preDetachLineageScopeIds: preIds,
          postDetachScopes: postScopes,
        });
      } else if (r.lineageScopes.length > 0) {
        postDetachScopesByRunId.set(r.runId, r.lineageScopes);
      } else {
        const selfScopeId = r.parentRunId === undefined ? prevDoc.rootLeaseId : `run:${r.runId}`;
        const base: PersistedBudgetScopeCap[] = [
          {
            scopeId: prevDoc.rootLeaseId,
            ...(maxTotalTokens !== undefined ? { maxTotalTokens } : {}),
            ...(maxCostMicros !== undefined ? { maxCostMicros } : {}),
          },
        ];
        if (selfScopeId !== prevDoc.rootLeaseId) {
          base.push(scopeCaps[selfScopeId] ?? { scopeId: selfScopeId });
        }
        postDetachScopesByRunId.set(r.runId, base);
      }
    }

    // Recompute detachedOutByScopeId and detachedOutByRunId idempotently by transferId.
    const recordedTransferSet = new Set<string>(prevDoc.recordedTransferIds);
    const detachedOutByScopeId: Record<string, { tokens: number; costMicros: number }> = dictionary();
    for (const [k, v] of Object.entries(prevDoc.detachedOutByScopeId)) {
      detachedOutByScopeId[k] = { tokens: v.tokens, costMicros: v.costMicros };
    }
    const detachedOutByRunId: Record<string, { tokens: number; costMicros: number }> = dictionary();
    for (const [k, v] of Object.entries(prevDoc.detachedOutByRunId)) {
      detachedOutByRunId[k] = { tokens: v.tokens, costMicros: v.costMicros };
    }

    for (const snap of snapsById.values()) {
      if (!runs[snap.runId]) continue;
      const parentPromFact = [...snap.facts]
        .reverse()
        .find(
          (f): f is Extract<FactEvent, { type: "subrun_promoted_to_background" }> =>
            f.type === "subrun_promoted_to_background",
        );
      for (const f of snap.facts) {
        if (f.type !== "subrun_detached_from_parent") continue;
        if (recordedTransferSet.has(f.transferId)) continue;
        recordedTransferSet.add(f.transferId);
        const tok = Math.max(0, Math.floor(f.transferredTokens ?? 0));
        const cost = Math.max(0, Math.floor(f.transferredCostMicros ?? 0));
        const wasParentAlreadyDetached =
          parentPromFact !== undefined && f.version >= parentPromFact.version;
        const parentOwnDetachedId = `detached:${snap.runId}`;
        if (
          !wasParentAlreadyDetached ||
          parentOwnDetachedId === prevDoc.rootLeaseId ||
          promotedByRunId[snap.runId] !== undefined
        ) {
          const prevRunOut = detachedOutByRunId[snap.runId] ?? { tokens: 0, costMicros: 0 };
          detachedOutByRunId[snap.runId] = {
            tokens: prevRunOut.tokens + tok,
            costMicros: prevRunOut.costMicros + cost,
          };
        }
        const targetScopeIds: string[] = wasParentAlreadyDetached
          ? [parentOwnDetachedId]
          : enclosingByRunId.has(snap.runId) &&
              (() => {
                const encSnap = snapsById.get(enclosingByRunId.get(snap.runId)!.ancestorRunId);
                const encProm = encSnap?.facts.find(
                  (ef) => ef.type === "subrun_promoted_to_background",
                );
                return encProm !== undefined && f.version >= encProm.version;
              })()
            ? postDetachScopesByRunId
                .get(snap.runId)!
                .map((s) => s.scopeId)
            : (runs[snap.runId]?.lineageScopes.map((s) => s.scopeId) ?? [
                prevDoc.rootLeaseId,
                ...(snap.parentRunId ? [`run:${snap.runId}`] : []),
              ]);

        for (const sid of new Set(targetScopeIds)) {
          const prevS = detachedOutByScopeId[sid] ?? { tokens: 0, costMicros: 0 };
          detachedOutByScopeId[sid] = {
            tokens: prevS.tokens + tok,
            costMicros: prevS.costMicros + cost,
          };
        }
      }
    }

    // Reconcile run-level `budgetIntents` into `attempts` (preserving richer status ordering: released/settled > reserved).
    const attempts: Record<string, CoordBudgetAttemptEntry> = dictionary(prevDoc.attempts);
    for (const snap of snapsById.values()) {
      if (!runs[snap.runId]) continue;
      for (const bi of Object.values(snap.budgetIntents ?? {})) {
        const existing = attempts[bi.attemptId];
        const nextStatus: "reserved" | "settled" | "released" =
          bi.status === "released"
            ? "released"
            : bi.status === "settled"
              ? "settled"
              : "reserved";
        const resTok = Math.max(
          existing?.reservedTokens ?? 0,
          Math.ceil(bi.reservedTokens ?? bi.estimatedInputTokens + bi.effectiveMaxOutputTokens),
        );
        const resCost = Math.max(
          existing?.reservedCostMicros ?? 0,
          Math.ceil(bi.reservedCostMicros ?? 0),
        );
        if (existing?.status === "settled" && nextStatus === "reserved") {
          continue;
        }
        if (existing?.status === "released" && nextStatus === "reserved") {
          continue;
        }
        const computedScopes = resolveAttemptScopeIds(
          {
            attemptId: bi.attemptId,
            runId: snap.runId,
            scopeIds: existing?.scopeIds ?? [],
          },
          prevDoc.rootLeaseId,
          postDetachScopesByRunId,
          promotedByRunId,
          enclosingByRunId,
        );
        attempts[bi.attemptId] = {
          attemptId: bi.attemptId,
          runId: snap.runId,
          scopeIds: computedScopes,
          reservedTokens: resTok,
          reservedCostMicros: resCost,
          ...(bi.actualTokens !== undefined
            ? { actualTokens: bi.actualTokens }
            : existing?.actualTokens !== undefined
              ? { actualTokens: existing.actualTokens }
              : {}),
          ...(bi.actualCostMicros !== undefined
            ? { actualCostMicros: bi.actualCostMicros }
            : existing?.actualCostMicros !== undefined
              ? { actualCostMicros: existing.actualCostMicros }
              : {}),
          ...(bi.conservativeSettled || existing?.conservativeRetained
            ? { conservativeRetained: true }
            : {}),
          status: nextStatus,
          updatedAtMs: existing?.updatedAtMs ?? Date.now(),
        };
      }
    }

    // Refresh scopeIds on all attempts in case a run promoted to background after reservation!
    for (const [attId, att] of Object.entries(attempts)) {
      const updatedScopes = resolveAttemptScopeIds(
        att,
        prevDoc.rootLeaseId,
        postDetachScopesByRunId,
        promotedByRunId,
        enclosingByRunId,
      );
      if (
        updatedScopes.length !== att.scopeIds.length ||
        updatedScopes.some((s, idx) => s !== att.scopeIds[idx])
      ) {
        attempts[attId] = { ...att, scopeIds: updatedScopes };
      }
    }

    return {
      doc: {
        schemaVersion: 1,
        rootLeaseId: prevDoc.rootLeaseId,
        hardBudget,
        ...(maxTotalTokens !== undefined ? { maxTotalTokens } : {}),
        ...(maxCostMicros !== undefined ? { maxCostMicros } : {}),
        scopeCaps,
        runs,
        promotedByRunId,
        detachedOutByScopeId,
        detachedOutByRunId,
        recordedTransferIds: [...recordedTransferSet],
        attempts,
      },
      enclosingByRunId,
    };
  }

  async reserveSharedRootBudget(input: {
    readonly rootLeaseId: string;
    readonly runId: string;
    readonly attemptId: string;
    readonly reservedTokens: number;
    readonly reservedCostMicros: number;
    readonly hardBudget: boolean;
    readonly rootMaxTotalTokens?: number;
    readonly rootMaxCostMicros?: number;
    readonly sliceMaxTotalTokens?: number;
    readonly sliceMaxCostMicros?: number;
    readonly lineageScopes?: readonly PersistedBudgetScopeCap[];
  }): Promise<{
    readonly granted: boolean;
    readonly reason?: "budget_exceeded";
    readonly reservedTokens: number;
    readonly reservedCostMicros: number;
  }> {
    const streamId = rootBudgetCoordStreamId(input.rootLeaseId);
    const seedRunIds = [input.runId];

    for (let cas = 0; cas < MAX_COORD_CAS_ATTEMPTS; cas++) {
      const coordSnap = await this.ensureCoordStream(streamId);
      const rawDoc =
        readRootState(coordSnap.coordinationState) ??
        createEmptyRootCoordDoc(input.rootLeaseId, {
          hardBudget: input.hardBudget,
          ...(input.rootMaxTotalTokens !== undefined
            ? { maxTotalTokens: input.rootMaxTotalTokens }
            : {}),
          ...(input.rootMaxCostMicros !== undefined
            ? { maxCostMicros: input.rootMaxCostMicros }
            : {}),
        });

      const knownRunIds = Object.keys(rawDoc.runs);
      const snaps = await this.collectConnectedLineageSnapshots([...seedRunIds, ...knownRunIds]);
      const { doc, enclosingByRunId } = this.mergeLineageSnapshotsIntoCoordDoc(rawDoc, snaps, {
        hardBudget: input.hardBudget,
        ...(input.rootMaxTotalTokens !== undefined
          ? { maxTotalTokens: input.rootMaxTotalTokens }
          : {}),
        ...(input.rootMaxCostMicros !== undefined
          ? { maxCostMicros: input.rootMaxCostMicros }
          : {}),
      });

      const existing = doc.attempts[input.attemptId];
      if (existing) {
        if (existing.status === "released") {
          return {
            granted: false,
            reason: "budget_exceeded",
            reservedTokens: 0,
            reservedCostMicros: 0,
          };
        }
        if (existing.status === "settled") {
          return {
            granted: true,
            reservedTokens: existing.actualTokens ?? 0,
            reservedCostMicros: existing.actualCostMicros ?? 0,
          };
        }
        return {
          granted: true,
          reservedTokens: existing.reservedTokens,
          reservedCostMicros: existing.reservedCostMicros,
        };
      }

      const neededTokens = Math.max(0, Math.ceil(input.reservedTokens));
      const neededCost = Math.max(0, Math.ceil(input.reservedCostMicros));

      const effectiveScopesMap = new Map<string, PersistedBudgetScopeCap>();
      const registerScope = (s: PersistedBudgetScopeCap): void => {
        const prev = effectiveScopesMap.get(s.scopeId);
        const mergedTok = minDefined(prev?.maxTotalTokens, s.maxTotalTokens);
        const mergedCost = minDefined(prev?.maxCostMicros, s.maxCostMicros);
        effectiveScopesMap.set(s.scopeId, {
          scopeId: s.scopeId,
          ...(mergedTok !== undefined ? { maxTotalTokens: mergedTok } : {}),
          ...(mergedCost !== undefined ? { maxCostMicros: mergedCost } : {}),
        });
      };

      registerScope({
        scopeId: input.rootLeaseId,
        ...(minDefined(doc.maxTotalTokens, input.rootMaxTotalTokens) !== undefined
          ? { maxTotalTokens: minDefined(doc.maxTotalTokens, input.rootMaxTotalTokens)! }
          : {}),
        ...(minDefined(doc.maxCostMicros, input.rootMaxCostMicros) !== undefined
          ? { maxCostMicros: minDefined(doc.maxCostMicros, input.rootMaxCostMicros)! }
          : {}),
      });

      const selfProm = doc.promotedByRunId[input.runId];
      const selfEnclosing = enclosingByRunId.get(input.runId);
      const isDetachedSubtree = selfProm !== undefined || selfEnclosing !== undefined;

      if (selfProm) {
        registerScope({
          scopeId: selfProm.ownScopeId,
          ...(selfProm.transferredTokens !== undefined
            ? { maxTotalTokens: selfProm.transferredTokens }
            : {}),
          ...(selfProm.transferredCostMicros !== undefined
            ? { maxCostMicros: selfProm.transferredCostMicros }
            : {}),
        });
      } else if (selfEnclosing) {
        for (const s of selfEnclosing.postDetachScopes) {
          registerScope(s);
        }
      } else {
        for (const s of doc.runs[input.runId]?.lineageScopes ?? []) {
          registerScope(s);
        }
      }

      for (const s of input.lineageScopes ?? []) {
        if (isDetachedSubtree && !effectiveScopesMap.has(s.scopeId)) {
          continue;
        }
        registerScope(s);
      }

      const nextScopeCaps: Record<string, PersistedBudgetScopeCap> = dictionary(doc.scopeCaps);
      for (const sid of effectiveScopesMap.keys()) {
        const known = nextScopeCaps[sid];
        if (known) registerScope(known);
        nextScopeCaps[sid] = effectiveScopesMap.get(sid)!;
      }

      const attemptScopeIds = [...effectiveScopesMap.keys()];
      const usageByScopeId = new Map<string, { tokens: number; cost: number }>();
      let globalTokens = 0;
      let globalCost = 0;
      let runTokens = 0;
      let runCost = 0;

      for (const att of Object.values(doc.attempts)) {
        if (att.status === "released") continue;
        const pInfo = doc.promotedByRunId[att.runId];
        const eInfo = enclosingByRunId.get(att.runId);
        const isPreDetach =
          (pInfo !== undefined && pInfo.preDetachAttemptIds.includes(att.attemptId)) ||
          (eInfo !== undefined && eInfo.ancInfo.preDetachAttemptIds.includes(att.attemptId));
        const isAutonomousDetachedTree =
          (pInfo !== undefined && pInfo.ownScopeId === input.rootLeaseId) ||
          (eInfo !== undefined && eInfo.ancInfo.ownScopeId === input.rootLeaseId);
        if (isAutonomousDetachedTree && isPreDetach) {
          continue;
        }
        const tok = att.status === "settled" ? (att.actualTokens ?? 0) : att.reservedTokens;
        const cost = att.status === "settled" ? (att.actualCostMicros ?? 0) : att.reservedCostMicros;
        globalTokens += tok;
        globalCost += cost;
        if (att.runId === input.runId && !isPreDetach) {
          runTokens += tok;
          runCost += cost;
        }
        for (const sid of att.scopeIds) {
          const prev = usageByScopeId.get(sid) ?? { tokens: 0, cost: 0 };
          prev.tokens += tok;
          prev.cost += cost;
          usageByScopeId.set(sid, prev);
        }
      }

      let unspentOtherDetachedTokens = 0;
      let unspentOtherDetachedCost = 0;
      for (const [dRunId, pInfo] of Object.entries(doc.promotedByRunId)) {
        if (dRunId === input.runId || effectiveScopesMap.has(pInfo.ownScopeId)) continue;
        const postUsed = usageByScopeId.get(pInfo.ownScopeId) ?? { tokens: 0, cost: 0 };
        const nestedOut = doc.detachedOutByScopeId[pInfo.ownScopeId] ?? {
          tokens: 0,
          costMicros: 0,
        };
        if (pInfo.transferredTokens !== undefined) {
          unspentOtherDetachedTokens += Math.max(
            0,
            pInfo.transferredTokens - (postUsed.tokens + nestedOut.tokens),
          );
        }
        if (pInfo.transferredCostMicros !== undefined) {
          unspentOtherDetachedCost += Math.max(
            0,
            pInfo.transferredCostMicros - (postUsed.cost + nestedOut.costMicros),
          );
        }
      }

      const effectiveHard = doc.hardBudget || input.hardBudget;
      const effectiveRootTokenCap = minDefined(doc.maxTotalTokens, input.rootMaxTotalTokens);
      const effectiveRootCostCap = minDefined(doc.maxCostMicros, input.rootMaxCostMicros);

      if (effectiveHard && effectiveRootTokenCap !== undefined) {
        if (globalTokens + unspentOtherDetachedTokens + neededTokens > effectiveRootTokenCap) {
          return {
            granted: false,
            reason: "budget_exceeded",
            reservedTokens: 0,
            reservedCostMicros: 0,
          };
        }
      }
      if (effectiveHard && effectiveRootCostCap !== undefined) {
        if (globalCost + unspentOtherDetachedCost + neededCost > effectiveRootCostCap) {
          return {
            granted: false,
            reason: "budget_exceeded",
            reservedTokens: 0,
            reservedCostMicros: 0,
          };
        }
      }

      if (effectiveHard) {
        for (const [sid, cap] of effectiveScopesMap.entries()) {
          if (sid === input.rootLeaseId) continue;
          const used = usageByScopeId.get(sid) ?? { tokens: 0, cost: 0 };
          const detachedOut = doc.detachedOutByScopeId[sid] ?? { tokens: 0, costMicros: 0 };
          if (
            cap.maxTotalTokens !== undefined &&
            used.tokens + detachedOut.tokens + neededTokens > cap.maxTotalTokens
          ) {
            return {
              granted: false,
              reason: "budget_exceeded",
              reservedTokens: 0,
              reservedCostMicros: 0,
            };
          }
          if (
            cap.maxCostMicros !== undefined &&
            used.cost + detachedOut.costMicros + neededCost > cap.maxCostMicros
          ) {
            return {
              granted: false,
              reason: "budget_exceeded",
              reservedTokens: 0,
              reservedCostMicros: 0,
            };
          }
        }
      }

      const runDetachedOut = doc.detachedOutByRunId[input.runId] ?? { tokens: 0, costMicros: 0 };
      if (effectiveHard && input.sliceMaxTotalTokens !== undefined) {
        if (runTokens + runDetachedOut.tokens + neededTokens > input.sliceMaxTotalTokens) {
          return {
            granted: false,
            reason: "budget_exceeded",
            reservedTokens: 0,
            reservedCostMicros: 0,
          };
        }
      }
      if (effectiveHard && input.sliceMaxCostMicros !== undefined) {
        if (runCost + runDetachedOut.costMicros + neededCost > input.sliceMaxCostMicros) {
          return {
            granted: false,
            reason: "budget_exceeded",
            reservedTokens: 0,
            reservedCostMicros: 0,
          };
        }
      }

      const existingRunEntry = doc.runs[input.runId];
      const nextRuns: Record<string, CoordRunTopologyRecord> = {
        ...doc.runs,
        [input.runId]: {
          runId: input.runId,
          ...(existingRunEntry?.parentRunId ? { parentRunId: existingRunEntry.parentRunId } : {}),
          lineageScopes:
            input.lineageScopes && input.lineageScopes.length > 0
              ? input.lineageScopes
              : (existingRunEntry?.lineageScopes ?? []),
          childRunIds: existingRunEntry?.childRunIds ?? [],
        },
      };

      const nextDoc: RootBudgetCoordDoc = {
        ...doc,
        hardBudget: effectiveHard,
        ...(effectiveRootTokenCap !== undefined ? { maxTotalTokens: effectiveRootTokenCap } : {}),
        ...(effectiveRootCostCap !== undefined ? { maxCostMicros: effectiveRootCostCap } : {}),
        scopeCaps: nextScopeCaps,
        runs: nextRuns,
        attempts: {
          ...doc.attempts,
          [input.attemptId]: {
            attemptId: input.attemptId,
            runId: input.runId,
            scopeIds: attemptScopeIds,
            reservedTokens: neededTokens,
            reservedCostMicros: neededCost,
            status: "reserved",
            updatedAtMs: Date.now(),
          },
        },
      };

      try {
        await this.journal.append({ coordinationId: streamId }, coordSnap.version, coordSnap.writerEpoch, [
          {
            kind: "coordination_state",
            doc: nextDoc as unknown as Readonly<Record<string, unknown>>,
          },
        ]);
        return {
          granted: true,
          reservedTokens: neededTokens,
          reservedCostMicros: neededCost,
        };
      } catch (err) {
        if (err instanceof VersionConflictError && cas + 1 < MAX_COORD_CAS_ATTEMPTS) {
          await new Promise((r) => setTimeout(r, 2));
          continue;
        }
        throw err;
      }
    }
    throw new VersionConflictError(streamId, -1, -1);
  }

  async settleSharedRootBudget(input: {
    readonly rootLeaseId: string;
    readonly attemptId: string;
    readonly actualTokens?: number;
    readonly actualCostMicros?: number;
    readonly conservativeRetained?: boolean;
  }): Promise<void> {
    const streamId = rootBudgetCoordStreamId(input.rootLeaseId);
    for (let cas = 0; cas < MAX_COORD_CAS_ATTEMPTS; cas++) {
      const coordSnap = await this.ensureCoordStream(streamId);
      const doc =
        readRootState(coordSnap.coordinationState) ??
        createEmptyRootCoordDoc(input.rootLeaseId);
      const existing = doc.attempts[input.attemptId];
      if (!existing || existing.status === "settled") {
        return;
      }
      const nextEntry: CoordBudgetAttemptEntry = input.conservativeRetained
        ? {
            ...existing,
            status: "reserved",
            conservativeRetained: true,
            updatedAtMs: Date.now(),
          }
        : {
            ...existing,
            actualTokens: Math.max(0, Math.ceil(input.actualTokens ?? 0)),
            actualCostMicros: Math.max(0, Math.ceil(input.actualCostMicros ?? 0)),
            status: "settled",
            updatedAtMs: Date.now(),
          };
      const nextDoc: RootBudgetCoordDoc = {
        ...doc,
        attempts: {
          ...doc.attempts,
          [input.attemptId]: nextEntry,
        },
      };
      try {
        await this.journal.append({ coordinationId: streamId }, coordSnap.version, coordSnap.writerEpoch, [
          {
            kind: "coordination_state",
            doc: nextDoc as unknown as Readonly<Record<string, unknown>>,
          },
        ]);
        return;
      } catch (err) {
        if (err instanceof VersionConflictError && cas + 1 < MAX_COORD_CAS_ATTEMPTS) {
          await new Promise((r) => setTimeout(r, 2));
          continue;
        }
        throw err;
      }
    }
  }

  async releaseSharedRootBudget(input: {
    readonly rootLeaseId: string;
    readonly attemptId: string;
  }): Promise<void> {
    const streamId = rootBudgetCoordStreamId(input.rootLeaseId);
    for (let cas = 0; cas < MAX_COORD_CAS_ATTEMPTS; cas++) {
      const coordSnap = await this.ensureCoordStream(streamId);
      const doc =
        readRootState(coordSnap.coordinationState) ??
        createEmptyRootCoordDoc(input.rootLeaseId);
      const existing = doc.attempts[input.attemptId];
      if (existing && (existing.status === "settled" || existing.conservativeRetained)) {
        return;
      }
      if (existing?.status === "released") {
        return;
      }
      const nextDoc: RootBudgetCoordDoc = {
        ...doc,
        attempts: {
          ...doc.attempts,
          [input.attemptId]: {
            attemptId: input.attemptId,
            runId: existing?.runId ?? "",
            scopeIds: existing?.scopeIds ?? [input.rootLeaseId],
            reservedTokens: 0,
            reservedCostMicros: 0,
            status: "released",
            updatedAtMs: Date.now(),
          },
        },
      };
      try {
        await this.journal.append({ coordinationId: streamId }, coordSnap.version, coordSnap.writerEpoch, [
          {
            kind: "coordination_state",
            doc: nextDoc as unknown as Readonly<Record<string, unknown>>,
          },
        ]);
        return;
      } catch (err) {
        if (err instanceof VersionConflictError && cas + 1 < MAX_COORD_CAS_ATTEMPTS) {
          await new Promise((r) => setTimeout(r, 2));
          continue;
        }
        throw err;
      }
    }
  }

  async listBudgetRecordsForRootLease(rootLeaseId: string, knownRunId?: string): Promise<
    readonly {
      readonly runId?: string;
      readonly budgetIntents: readonly PersistedBudgetIntentRecord[];
      readonly attemptScopeIds?: Readonly<Record<string, readonly string[]>>;
      readonly detachedOutByScopeId?: Readonly<
        Record<string, { readonly tokens: number; readonly costMicros: number }>
      >;
    }[]
  > {
    const streamId = rootBudgetCoordStreamId(rootLeaseId);
    const coordSnap = await this.ensureCoordStream(streamId);
    const rawDoc =
      readRootState(coordSnap.coordinationState) ??
      createEmptyRootCoordDoc(rootLeaseId);
    const seeds = [knownRunId, ...Object.keys(rawDoc.runs)];
    const snaps = await this.collectConnectedLineageSnapshots(seeds);
    const { doc, enclosingByRunId } = this.mergeLineageSnapshotsIntoCoordDoc(rawDoc, snaps);

    const byRun = new Map<
      string | undefined,
      {
        readonly intents: PersistedBudgetIntentRecord[];
        readonly attemptScopeIds: Record<string, readonly string[]>;
      }
    >();

    for (const att of Object.values(doc.attempts)) {
      const pInfo = doc.promotedByRunId[att.runId];
      const eInfo = enclosingByRunId.get(att.runId);
      const isPreDetach =
        (pInfo !== undefined && pInfo.preDetachAttemptIds.includes(att.attemptId)) ||
        (eInfo !== undefined && eInfo.ancInfo.preDetachAttemptIds.includes(att.attemptId));
      const isAutonomousDetachedTree =
        (pInfo !== undefined && pInfo.ownScopeId === rootLeaseId) ||
        (eInfo !== undefined && eInfo.ancInfo.ownScopeId === rootLeaseId);
      if (isAutonomousDetachedTree && isPreDetach) {
        continue;
      }
      const runKey = att.runId || undefined;
      let bucket = byRun.get(runKey);
      if (!bucket) {
        bucket = { intents: [], attemptScopeIds: {} };
        byRun.set(runKey, bucket);
      }
      bucket.intents.push({
        attemptId: att.attemptId,
        estimatedInputTokens: att.reservedTokens,
        effectiveMaxOutputTokens: 0,
        reservedTokens: att.reservedTokens,
        ...(att.reservedCostMicros > 0 ? { reservedCostMicros: att.reservedCostMicros } : {}),
        ...(att.actualTokens !== undefined ? { actualTokens: att.actualTokens } : {}),
        ...(att.actualCostMicros !== undefined
          ? { actualCostMicros: att.actualCostMicros }
          : {}),
        ...(att.conservativeRetained ? { conservativeSettled: true } : {}),
        status: att.status,
      });
      bucket.attemptScopeIds[att.attemptId] = att.scopeIds;
    }

    const out: {
      readonly runId?: string;
      readonly budgetIntents: readonly PersistedBudgetIntentRecord[];
      readonly attemptScopeIds?: Readonly<Record<string, readonly string[]>>;
      readonly detachedOutByScopeId?: Readonly<
        Record<string, { readonly tokens: number; readonly costMicros: number }>
      >;
    }[] = [];
    const hasDetachedMap = Object.keys(doc.detachedOutByScopeId).length > 0;
    let attached = false;
    for (const [runId, bucket] of byRun.entries()) {
      out.push({
        runId,
        budgetIntents: bucket.intents,
        attemptScopeIds: bucket.attemptScopeIds,
        ...(!attached && hasDetachedMap ? { detachedOutByScopeId: doc.detachedOutByScopeId } : {}),
      });
      attached = true;
    }
    if (!attached && hasDetachedMap) {
      out.push({
        budgetIntents: [],
        detachedOutByScopeId: doc.detachedOutByScopeId,
      });
    }
    return deepCloneAndFreeze(out);
  }

  async inspectSharedBudgetHeadroom(input: {
    readonly rootLeaseId?: string;
    readonly parentRunId: string;
    readonly childRunId?: string;
  }): Promise<{
    readonly remainingTokens?: number;
    readonly remainingCostMicros?: number;
    readonly childRemainingTokens?: number;
    readonly childRemainingCostMicros?: number;
  }> {
    const prep = await this.prepareDetachCoordination({
      rootLeaseId: input.rootLeaseId,
      parentRunId: input.parentRunId,
      ...(input.childRunId ? { childRunId: input.childRunId } : {}),
    });
    return prep.headroom;
  }

  /**
   * Read-only check against `__coord__:transfer:<transferId>` (zero `openRun` writes) so reusing an
   * already-committed `transferId` on a different pair or with different parameters throws
   * `IdempotencyConflictError` even before parent/child liveness or authority checks.
   */
  async assertTransferNotConflictingOnOtherPair(input: {
    readonly transferId: string;
    readonly parentRunId: string;
    readonly childRunId: string;
    readonly controllerId: string;
    readonly requestDigest: string;
  }): Promise<void> {
    const tSnap = await this.readLineageSnapshot({ coordinationId: transferCoordStreamId(input.transferId) }, false);
    if (!tSnap || tSnap.version === 0 || !tSnap.coordinationState) return;
    const existingTx = tSnap.coordinationState as unknown as TransferCoordDoc;
    if (
      existingTx.parentRunId !== input.parentRunId ||
      existingTx.childRunId !== input.childRunId ||
      existingTx.controllerId !== input.controllerId ||
      existingTx.requestDigest !== input.requestDigest
    ) {
      throw new IdempotencyConflictError(
        input.transferId,
        `Transfer "${input.transferId}" was already committed for (parent="${existingTx.parentRunId}", child="${existingTx.childRunId}", controller="${existingTx.controllerId}").`,
      );
    }
  }

  /**
   * Prepares exact `O(关联节点数)` headroom + atomic `commitMultiRun` ops for `detachSubRun`:
   *   - Validates global `transferId` uniqueness via `__coord__:transfer:<transferId>`;
   *   - Reconciles `__coord__:root:<rootLeaseId>` and returns an atomic CAS op on that stream so
   *     any concurrent sibling reservation conflicts at `commitMultiRun` and retries cleanly!
   */
  async prepareDetachCoordination(input: {
    readonly rootLeaseId?: string;
    readonly parentRunId: string;
    readonly childRunId?: string;
    readonly transferId?: string;
    readonly controllerId?: string;
    readonly requestDigest?: string;
    readonly knownSnapshots?: ReadonlyMap<string, JournalRunSnapshot>;
  }): Promise<{
    readonly headroom: {
      readonly remainingTokens?: number;
      readonly remainingCostMicros?: number;
      readonly childRemainingTokens?: number;
      readonly childRemainingCostMicros?: number;
    };
    readonly childSubtreeAccounted: {
      readonly tokens: number;
      readonly costMicros: number;
    };
    readonly extraPreDetachAttemptIds: readonly string[];
    readonly preDetachTransferIds: readonly string[];
    readonly foregroundDescendantRunIds: readonly string[];
    readonly budgetReadGuards: readonly {runId:string; expectedVersion:number; writerEpoch:number; entries:readonly JournalRecord["entry"][]}[];
    /** Compatibility name for the complete validation set. Use foregroundDescendantRunIds for membership. */
    readonly foregroundDescendantReadGuards: readonly {
      readonly runId: string;
      readonly expectedVersion: number;
      readonly writerEpoch: number;
      readonly entries: readonly JournalRecord["entry"][];
    }[];
    readonly buildCoordCommitOps: (finalTransfer: {
      readonly transferredTokens?: number;
      readonly transferredCostMicros?: number;
      readonly preDetachAttemptIds: readonly string[];
    }) => readonly {
      readonly runId: JournalAddress;
      readonly expectedVersion: number;
      readonly writerEpoch: number;
      readonly entries: readonly JournalRecord["entry"][];
    }[];
  }> {
    let transferStreamSnap:
      | {
          readonly streamId: string;
          readonly version: number;
          readonly writerEpoch: number;
        }
      | undefined;

    if (
      input.transferId !== undefined &&
      input.childRunId !== undefined &&
      input.requestDigest !== undefined
    ) {
      const tStreamId = transferCoordStreamId(input.transferId);
      const tSnap = await this.ensureCoordStream(tStreamId);
      if (tSnap.version > 0 && tSnap.coordinationState) {
        const existingTx = tSnap.coordinationState as unknown as TransferCoordDoc;
        if (
          existingTx.parentRunId !== input.parentRunId ||
          existingTx.childRunId !== input.childRunId ||
          existingTx.controllerId !== input.controllerId ||
          existingTx.requestDigest !== input.requestDigest
        ) {
          throw new IdempotencyConflictError(
            input.transferId,
            `Transfer "${input.transferId}" was already committed for a different run pair or parameters.`,
          );
        }
      } else {
        transferStreamSnap = {
          streamId: tStreamId,
          version: tSnap.version,
          writerEpoch: tSnap.writerEpoch,
        };
      }
    }

    const snaps = await this.collectConnectedLineageSnapshots(
      [input.parentRunId, input.childRunId],
      input.knownSnapshots,
    );

    const parentSnap = snaps.get(input.parentRunId);
    const childSnap = input.childRunId ? snaps.get(input.childRunId) : undefined;
    const effectiveRootId =
      input.rootLeaseId ?? parentSnap?.persistedSpec?.budgetSpec?.rootLeaseId;

    // Collect foreground descendants of `childRunId` for read-version guards & pre-detach attempt IDs.
    const fgDescSnaps: JournalRunSnapshot[] = [];
    const subtreeRunIds = new Set<string>();
    if (childSnap) {
      const walkSub = (cur: JournalRunSnapshot, isDirect: boolean): void => {
        if (subtreeRunIds.has(cur.runId)) return;
        if (!isDirect && cur.facts.some((f) => f.type === "subrun_promoted_to_background")) {
          return;
        }
        subtreeRunIds.add(cur.runId);
        if (!isDirect) fgDescSnaps.push(cur);
        for (const [id, relation] of childMembership(cur.facts)) {
          if (relation !== "foreground") continue;
          const child = snaps.get(id);
          if (child) walkSub(child, false);
        }
      };
      walkSub(childSnap, true);
    }

    const foregroundDescendantReadGuards = fgDescSnaps.map((s) => ({
      runId: s.runId,
      expectedVersion: s.version,
      writerEpoch: s.writerEpoch,
      entries: [] as readonly JournalRecord["entry"][],
    }));

    const preDetachTransferIds = new Set<string>();
    const consulted = new Map<string,JournalRunSnapshot | undefined>();
    const completedReadSet = () => {
      const alreadyGuarded = new Set([input.parentRunId,input.childRunId,...foregroundDescendantReadGuards.map(g=>g.runId)]);
      const extra = [...consulted].filter(([id])=>!alreadyGuarded.has(id)).map(([runId,snapshot])=>({
        runId,expectedVersion:snapshot?.version ?? -1,writerEpoch:snapshot?.writerEpoch ?? 0,entries:[] as readonly JournalRecord["entry"][],
      }));
      const guards = [...foregroundDescendantReadGuards,...extra];
      return {budgetReadGuards:guards,foregroundDescendantReadGuards:guards,foregroundDescendantRunIds:foregroundDescendantReadGuards.map(g=>g.runId)};
    };
    if (!effectiveRootId) {
      // Local non-root-shared slice accounting over connected subtree (`O(关联节点数)`).
      const parentAcc = parentSnap ? computeSubtreeAccountedFromMap(snaps, parentSnap, undefined, undefined,consulted) : { tokens: 0, costMicros: 0 };
      const chargedAttempts = new Set<string>();
      const childAcc = childSnap ? computeSubtreeAccountedFromMap(snaps, childSnap, chargedAttempts, preDetachTransferIds,consulted) : { tokens: 0, costMicros: 0 };
      const pBs = parentSnap?.persistedSpec?.budgetSpec;
      const cBs = childSnap?.persistedSpec?.budgetSpec;
      const parentProm = parentSnap
        ? [...parentSnap.facts]
            .reverse()
            .find(
              (f): f is Extract<FactEvent, { type: "subrun_promoted_to_background" }> =>
                f.type === "subrun_promoted_to_background",
            )
        : undefined;
      const pMaxTok = parentProm?.transferredTokens ?? pBs?.maxTotalTokens;
      const pMaxCost = parentProm?.transferredCostMicros ?? pBs?.maxCostMicros;
      return {
        headroom: {
          ...(pMaxTok !== undefined ? { remainingTokens: Math.max(0, pMaxTok - parentAcc.tokens) } : {}),
          ...(pMaxCost !== undefined
            ? { remainingCostMicros: Math.max(0, pMaxCost - parentAcc.costMicros) }
            : {}),
          ...(cBs?.maxTotalTokens !== undefined
            ? { childRemainingTokens: Math.max(0, cBs.maxTotalTokens - childAcc.tokens) }
            : {}),
          ...(cBs?.maxCostMicros !== undefined
            ? { childRemainingCostMicros: Math.max(0, cBs.maxCostMicros - childAcc.costMicros) }
            : {}),
        },
        childSubtreeAccounted: childAcc,
        extraPreDetachAttemptIds: [...chargedAttempts],
        preDetachTransferIds: [...preDetachTransferIds],
        ...completedReadSet(),
        buildCoordCommitOps: (finalTransfer) =>
          transferStreamSnap && input.transferId && input.childRunId && input.requestDigest
            ? [
                {
                  runId: { coordinationId: transferStreamSnap.streamId },
                  expectedVersion: transferStreamSnap.version,
                  writerEpoch: transferStreamSnap.writerEpoch,
                  entries: [
                    {
                      kind: "coordination_state" as const,
                      doc: {
                        schemaVersion: 1,
                        transferId: input.transferId,
                        parentRunId: input.parentRunId,
                        childRunId: input.childRunId,
                        controllerId: input.controllerId ?? "",
                        requestDigest: input.requestDigest,
                        ...(finalTransfer.transferredTokens !== undefined
                          ? { transferredTokens: finalTransfer.transferredTokens }
                          : {}),
                        ...(finalTransfer.transferredCostMicros !== undefined
                          ? { transferredCostMicros: finalTransfer.transferredCostMicros }
                          : {}),
                      } satisfies TransferCoordDoc as unknown as Readonly<Record<string, unknown>>,
                    },
                  ],
                },
              ]
            : [],
      };
    }

    const rStreamId = rootBudgetCoordStreamId(effectiveRootId);
    const rCoordSnap = await this.ensureCoordStream(rStreamId);
    const rawDoc =
      readRootState(rCoordSnap.coordinationState) ??
      createEmptyRootCoordDoc(effectiveRootId);

    const extraKnownIds = Object.keys(rawDoc.runs).filter((id) => !snaps.has(id));
    if (extraKnownIds.length > 0) {
      const merged = await this.collectConnectedLineageSnapshots(extraKnownIds, snaps);
      for (const [k, v] of merged.entries()) snaps.set(k, v);
    }

    const { doc, enclosingByRunId } = this.mergeLineageSnapshotsIntoCoordDoc(rawDoc, snaps);

    const usageByScopeId = new Map<string, { tokens: number; cost: number }>();
    let globalTokens = 0;
    let globalCost = 0;
    const extraPreDetachIds = new Set<string>();

    for (const att of Object.values(doc.attempts)) {
      if (subtreeRunIds.has(att.runId)) {
        extraPreDetachIds.add(att.attemptId);
      }
      if (att.status === "released") continue;
      const pInfo = doc.promotedByRunId[att.runId];
      const eInfo = enclosingByRunId.get(att.runId);
      const isPreDetach =
        (pInfo !== undefined && pInfo.preDetachAttemptIds.includes(att.attemptId)) ||
        (eInfo !== undefined && eInfo.ancInfo.preDetachAttemptIds.includes(att.attemptId));
      const isAutonomousDetachedTree =
        (pInfo !== undefined && pInfo.ownScopeId === effectiveRootId) ||
        (eInfo !== undefined && eInfo.ancInfo.ownScopeId === effectiveRootId);
      if (isAutonomousDetachedTree && isPreDetach) continue;

      const tok = att.status === "settled" ? (att.actualTokens ?? 0) : att.reservedTokens;
      const cost = att.status === "settled" ? (att.actualCostMicros ?? 0) : att.reservedCostMicros;
      globalTokens += tok;
      globalCost += cost;
      for (const sid of att.scopeIds) {
        const prev = usageByScopeId.get(sid) ?? { tokens: 0, cost: 0 };
        prev.tokens += tok;
        prev.cost += cost;
        usageByScopeId.set(sid, prev);
      }
    }

    const parentProm = doc.promotedByRunId[input.parentRunId];
    const parentEnclosing = enclosingByRunId.get(input.parentRunId);
    const parentScopeIds = new Set<string>();
    if (parentProm) {
      parentScopeIds.add(parentProm.ownScopeId);
    } else if (parentEnclosing) {
      for (const s of parentEnclosing.postDetachScopes) parentScopeIds.add(s.scopeId);
    } else {
      parentScopeIds.add(effectiveRootId);
      for (const s of doc.runs[input.parentRunId]?.lineageScopes ?? []) {
        parentScopeIds.add(s.scopeId);
      }
      if (parentSnap?.parentRunId) {
        parentScopeIds.add(`run:${input.parentRunId}`);
      }
    }

    let unspentOtherDetachedTokens = 0;
    let unspentOtherDetachedCost = 0;
    for (const pInfo of Object.values(doc.promotedByRunId)) {
      if (parentScopeIds.has(pInfo.ownScopeId)) continue;
      const postUsed = usageByScopeId.get(pInfo.ownScopeId) ?? { tokens: 0, cost: 0 };
      const nestedOut = doc.detachedOutByScopeId[pInfo.ownScopeId] ?? {
        tokens: 0,
        costMicros: 0,
      };
      if (pInfo.transferredTokens !== undefined) {
        unspentOtherDetachedTokens += Math.max(
          0,
          pInfo.transferredTokens - (postUsed.tokens + nestedOut.tokens),
        );
      }
      if (pInfo.transferredCostMicros !== undefined) {
        unspentOtherDetachedCost += Math.max(
          0,
          pInfo.transferredCostMicros - (postUsed.cost + nestedOut.costMicros),
        );
      }
    }

    let remainingTokens: number | undefined;
    let remainingCostMicros: number | undefined;
    if (!parentProm) {
      if (doc.maxTotalTokens !== undefined) {
        remainingTokens = Math.max(
          0,
          doc.maxTotalTokens - (globalTokens + unspentOtherDetachedTokens),
        );
      }
      if (doc.maxCostMicros !== undefined) {
        remainingCostMicros = Math.max(
          0,
          doc.maxCostMicros - (globalCost + unspentOtherDetachedCost),
        );
      }
    }
    for (const sid of parentScopeIds) {
      if (sid === effectiveRootId && !parentProm) continue;
      const cap =
        sid === parentProm?.ownScopeId
          ? {
              scopeId: sid,
              ...(parentProm.transferredTokens !== undefined
                ? { maxTotalTokens: parentProm.transferredTokens }
                : {}),
              ...(parentProm.transferredCostMicros !== undefined
                ? { maxCostMicros: parentProm.transferredCostMicros }
                : {}),
            }
          : doc.scopeCaps[sid];
      if (!cap) continue;
      const used = usageByScopeId.get(sid) ?? { tokens: 0, cost: 0 };
      const out = doc.detachedOutByScopeId[sid] ?? { tokens: 0, costMicros: 0 };
      if (cap.maxTotalTokens !== undefined) {
        remainingTokens = minDefined(
          remainingTokens,
          Math.max(0, cap.maxTotalTokens - (used.tokens + out.tokens)),
        );
      }
      if (cap.maxCostMicros !== undefined) {
        remainingCostMicros = minDefined(
          remainingCostMicros,
          Math.max(0, cap.maxCostMicros - (used.cost + out.costMicros)),
        );
      }
    }

    let childRemainingTokens: number | undefined;
    let childRemainingCostMicros: number | undefined;
    let localChildAcc = { tokens: 0, costMicros: 0 };
    if (childSnap) {
      try {
        localChildAcc = computeSubtreeAccountedFromMap(snaps, childSnap, undefined, preDetachTransferIds,consulted);
      } catch (error) {
        // A persisted shared scope is an independent exact accounting source for legacy cuts.
        const scope = "run:" + childSnap.runId;
        if (!(error instanceof HistoricalTransferOrderError) || !rawDoc.runs[childSnap.runId]?.lineageScopes.some(s=>s.scopeId===scope) ||
            !rawDoc.recordedTransferIds.includes(error.debit) || !rawDoc.recordedTransferIds.includes(error.promotion)) throw error;
        const paid = doc.detachedOutByScopeId[scope];
        const usage = usageByScopeId.get(scope);
        localChildAcc = {tokens:(usage?.tokens ?? 0)+(paid?.tokens ?? 0),costMicros:(usage?.cost ?? 0)+(paid?.costMicros ?? 0)};
        // Prior transfer identity is only used for later chronological queries inside this subtree.
        // The shared coordination stream contains the committed transfer cut at this version.
        for (const id of rawDoc.recordedTransferIds) preDetachTransferIds.add(id);
      }
    }
    for (const rid of subtreeRunIds) {
      for (const attId of Object.keys(snaps.get(rid)?.budgetIntents ?? {})) {
        extraPreDetachIds.add(attId);
      }
    }
    if (input.childRunId) {
      const childSid = `run:${input.childRunId}`;
      const childCap = doc.scopeCaps[childSid] ?? childSnap?.persistedSpec?.budgetSpec;
      const childUsed = usageByScopeId.get(childSid) ?? { tokens: 0, cost: 0 };
      const childOut = doc.detachedOutByScopeId[childSid] ?? { tokens: 0, costMicros: 0 };
      const effectiveChildUsedTok = Math.max(childUsed.tokens + childOut.tokens, localChildAcc.tokens);
      const effectiveChildUsedCost = Math.max(
        childUsed.cost + childOut.costMicros,
        localChildAcc.costMicros,
      );
      if (childCap?.maxTotalTokens !== undefined) {
        childRemainingTokens = Math.max(0, childCap.maxTotalTokens - effectiveChildUsedTok);
      }
      if (childCap?.maxCostMicros !== undefined) {
        childRemainingCostMicros = Math.max(0, childCap.maxCostMicros - effectiveChildUsedCost);
      }
    }

    return {
      headroom: {
        ...(remainingTokens !== undefined ? { remainingTokens } : {}),
        ...(remainingCostMicros !== undefined ? { remainingCostMicros } : {}),
        ...(childRemainingTokens !== undefined ? { childRemainingTokens } : {}),
        ...(childRemainingCostMicros !== undefined ? { childRemainingCostMicros } : {}),
      },
      childSubtreeAccounted: localChildAcc,
      extraPreDetachAttemptIds: [...extraPreDetachIds],
      preDetachTransferIds: [...preDetachTransferIds],
        ...completedReadSet(),
      buildCoordCommitOps: (finalTransfer) => {
        const ops: {
          readonly runId: JournalAddress;
          readonly expectedVersion: number;
          readonly writerEpoch: number;
          readonly entries: readonly JournalRecord["entry"][];
        }[] = [];

        if (transferStreamSnap && input.transferId && input.childRunId && input.requestDigest) {
          ops.push({
            runId: { coordinationId: transferStreamSnap.streamId },
            expectedVersion: transferStreamSnap.version,
            writerEpoch: transferStreamSnap.writerEpoch,
            entries: [
              {
                kind: "coordination_state",
                doc: {
                  schemaVersion: 1,
                  transferId: input.transferId,
                  parentRunId: input.parentRunId,
                  childRunId: input.childRunId,
                  controllerId: input.controllerId ?? "",
                  requestDigest: input.requestDigest,
                  ...(finalTransfer.transferredTokens !== undefined
                    ? { transferredTokens: finalTransfer.transferredTokens }
                    : {}),
                  ...(finalTransfer.transferredCostMicros !== undefined
                    ? { transferredCostMicros: finalTransfer.transferredCostMicros }
                    : {}),
                } satisfies TransferCoordDoc as unknown as Readonly<Record<string, unknown>>,
              },
            ],
          });
        }

        if (input.transferId && input.childRunId) {
          const tok = Math.max(0, Math.floor(finalTransfer.transferredTokens ?? 0));
          const cost = Math.max(0, Math.floor(finalTransfer.transferredCostMicros ?? 0));
          const nextOutByScope = { ...doc.detachedOutByScopeId };
          for (const sid of parentScopeIds) {
            const prev = nextOutByScope[sid] ?? { tokens: 0, costMicros: 0 };
            nextOutByScope[sid] = {
              tokens: prev.tokens + tok,
              costMicros: prev.costMicros + cost,
            };
          }
          const prevRunOut = doc.detachedOutByRunId[input.parentRunId] ?? {
            tokens: 0,
            costMicros: 0,
          };
          const nextOutByRun = {
            ...doc.detachedOutByRunId,
            [input.parentRunId]: {
              tokens: prevRunOut.tokens + tok,
              costMicros: prevRunOut.costMicros + cost,
            },
          };
          const ownScopeId = `detached:${input.childRunId}`;
          const preLineageIds =
            doc.runs[input.childRunId]?.lineageScopes.map((s) => s.scopeId) ?? [
              ...parentScopeIds,
              `run:${input.childRunId}`,
            ];
          const nextPromoted: Record<string, CoordPromotedRunRecord> = {
            ...doc.promotedByRunId,
            [input.childRunId]: {
              runId: input.childRunId,
              parentRunId: input.parentRunId,
              transferId: input.transferId,
              ownScopeId,
              ...(finalTransfer.transferredTokens !== undefined
                ? { transferredTokens: finalTransfer.transferredTokens }
                : {}),
              ...(finalTransfer.transferredCostMicros !== undefined
                ? { transferredCostMicros: finalTransfer.transferredCostMicros }
                : {}),
              preDetachAttemptIds: finalTransfer.preDetachAttemptIds,
              preDetachLineageScopeIds: preLineageIds,
            },
          };
          const nextScopeCaps = {
            ...doc.scopeCaps,
            [ownScopeId]: {
              scopeId: ownScopeId,
              ...(finalTransfer.transferredTokens !== undefined
                ? { maxTotalTokens: finalTransfer.transferredTokens }
                : {}),
              ...(finalTransfer.transferredCostMicros !== undefined
                ? { maxCostMicros: finalTransfer.transferredCostMicros }
                : {}),
            },
          };
          const nextCoordDoc: RootBudgetCoordDoc = {
            ...doc,
            scopeCaps: nextScopeCaps,
            promotedByRunId: nextPromoted,
            detachedOutByScopeId: nextOutByScope,
            detachedOutByRunId: nextOutByRun,
            recordedTransferIds: doc.recordedTransferIds.includes(input.transferId)
              ? doc.recordedTransferIds
              : [...doc.recordedTransferIds, input.transferId],
          };
          ops.push({
            runId: { coordinationId: rStreamId },
            expectedVersion: rCoordSnap.version,
            writerEpoch: rCoordSnap.writerEpoch,
            entries: [
              {
                kind: "coordination_state",
                doc: nextCoordDoc as unknown as Readonly<Record<string, unknown>>,
              },
            ],
          });
        }

        return ops;
      },
    };
  }

  /**
   * Single authoritative budget-lineage hydration for `resume()`, external snapshot sync, and
   * `resolveLiveAttemptBudgetLease` (eliminating `[BUG-3]` double-deduction on detached runs and
   * missing `detachedOutByScopeId` on cold ancestor resume!).
   */
  /** Validate the attachment and its foreground ancestors at one cut before using another run's controls or budget. */
  async readCommittedLineage(initial: JournalRunSnapshot): Promise<{ snap: JournalRunSnapshot; ancestors: JournalRunSnapshot[] }> {
    let snap = withRecordedParent(initial);
    for (let attempt = 0; ; attempt++) {
      const ancestors: JournalRunSnapshot[] = [];
      if (snap.closed || !snap.parentRunId) return { snap, ancestors };
      const seen = new Set([snap.runId]);
      let next = snap;
      while (next.parentRunId && !seen.has(next.parentRunId) &&
             !next.facts.some(f => f.type === "subrun_promoted_to_background")) {
        seen.add(next.parentRunId);
        const parent = await this.readLineageSnapshot(next.parentRunId, true);
        if (!parent) break;
        ancestors.push(parent);
        next = parent;
      }
      if (seen.size === 1) return { snap, ancestors };
      const current = await this.readLineageSnapshot(snap.runId, true);
      if (!current) throw new VersionConflictError(snap.runId, snap.version, -1);
      let conflict = current.version !== snap.version || current.writerEpoch !== snap.writerEpoch
        ? new VersionConflictError(snap.runId, snap.version, current.version) : undefined;
      for (const parent of ancestors) {
        if (conflict) break;
        const observed = await this.readLineageSnapshot(parent.runId, true);
        if (!observed || observed.version !== parent.version || observed.writerEpoch !== parent.writerEpoch) {
          conflict = new VersionConflictError(parent.runId, parent.version, observed?.version ?? -1);
        }
      }
      if (!conflict) return { snap, ancestors };
      if (attempt >= 7) throw conflict;
      snap = current;
    }
  }

  async hydrateRunBudgetLease(input: {
    readonly runId: string;
    readonly snap: JournalRunSnapshot;
    readonly activeWriterEpoch?: number;
    readonly excludePendingAttemptId?: string;
    readonly defaultSharedRoot?: InMemoryBudgetLease;
    readonly ownSliceOverride?: {
      readonly maxTotalTokens?: number;
      readonly maxCostMicros?: number;
    };
  }, checked?: Awaited<ReturnType<SharedBudgetLineageCoordinator["readCommittedLineage"]>>): Promise<{
    readonly budgetLease: BudgetLease;
    readonly promotedFact?: Extract<FactEvent, { type: "subrun_promoted_to_background" }>;
    readonly enclosingTransferId?: string;
  }> {
    const { runId } = input;
    const { snap, ancestors } = checked?.snap === input.snap ? checked : await this.readCommittedLineage(input.snap);
    const persistedBudgetSpec: PersistedBudgetSpec | undefined = snap.persistedSpec?.budgetSpec;
    const promotedFact = [...snap.facts]
      .reverse()
      .find(
        (f): f is Extract<FactEvent, { type: "subrun_promoted_to_background" }> =>
          f.type === "subrun_promoted_to_background",
      );

    // Walk ancestor chain (`O(depth)`) to detect any enclosing promoted ancestor (`C -> G`).
    const intermediateScopes: PersistedBudgetScopeCap[] = [];
    let enclosingAncestor:
      | {
          readonly ancestorRunId: string;
          readonly ancestorSnap: JournalRunSnapshot;
          readonly fact: Extract<FactEvent, { type: "subrun_promoted_to_background" }>;
        }
      | undefined;

    for (const pSnap of ancestors) {
      const pProm = [...pSnap.facts]
        .reverse()
        .find(
          (f): f is Extract<FactEvent, { type: "subrun_promoted_to_background" }> =>
            f.type === "subrun_promoted_to_background",
        );
      if (pProm) {
        enclosingAncestor = {
          ancestorRunId: pSnap.runId,
          ancestorSnap: pSnap,
          fact: pProm,
        };
        break;
      }
      const pBs = pSnap.persistedSpec?.budgetSpec;
      intermediateScopes.push({
        scopeId: `run:${pSnap.runId}`,
        ...(pBs?.maxTotalTokens !== undefined ? { maxTotalTokens: pBs.maxTotalTokens } : {}),
        ...(pBs?.maxCostMicros !== undefined ? { maxCostMicros: pBs.maxCostMicros } : {}),
      });
    }
    intermediateScopes.reverse();

    const filterLiveSelfPending = (
      entryRunId: string | undefined,
      intents: readonly PersistedBudgetIntentRecord[],
    ): readonly PersistedBudgetIntentRecord[] =>
      intents.filter(
        (bi) =>
          !(
            input.excludePendingAttemptId !== undefined &&
            bi.attemptId === input.excludePendingAttemptId &&
            bi.status === "pending"
          ) &&
          !(
            input.activeWriterEpoch !== undefined &&
            entryRunId === runId &&
            bi.status === "pending" &&
            bi.writerEpoch === input.activeWriterEpoch
          ),
      );

    const postDetachOutFacts = snap.facts.filter(
      (f): f is Extract<FactEvent, { type: "subrun_detached_from_parent" }> =>
        f.type === "subrun_detached_from_parent" &&
        (promotedFact === undefined || f.version >= promotedFact.version),
    );

    const preSetSelf = attemptsBeforeLocalPromotion(promotedFact?.version, promotedFact?.preDetachAttemptIds, snap.budgetIntents);
    const selfPostIntents = filterLiveSelfPending(
      runId,
      Object.values(snap.budgetIntents ?? {}).filter((bi) =>
        promotedFact ? !preSetSelf.has(bi.attemptId) : true,
      ),
    );

    // Case 1: Detached run (`promotedFact`) OR foreground descendant under detached ancestor (`enclosingAncestor`).
    // Detached slice root is ALWAYS parentless in memory (`parent: undefined`) so it NEVER double-deducts
    // against `sharedRoot`'s `transferredOut*`, while keeping `originRootBudgetInfo` for shared coordination!
    if (promotedFact !== undefined || enclosingAncestor !== undefined) {
      const ownerRunId = promotedFact ? runId : enclosingAncestor!.ancestorRunId;
      const ownerFact = promotedFact ?? enclosingAncestor!.fact;
      const ownerBs = promotedFact
        ? persistedBudgetSpec
        : enclosingAncestor!.ancestorSnap.persistedSpec?.budgetSpec;
      const detachedScopeId = `detached:${ownerRunId}`;
      const originRootId =
        ownerBs?.rootLeaseId && ownerBs.externalAuthorityRequired !== true
          ? ownerBs.rootLeaseId
          : undefined;
      const lookupRootId = originRootId ?? detachedScopeId;

      let detachedRoot = this.restoredScopeLeases.get(detachedScopeId);
      if (!detachedRoot) {
        detachedRoot = new InMemoryBudgetLease({
          leaseId: detachedScopeId,
          hardBudget: ownerBs?.hardBudget ?? persistedBudgetSpec?.hardBudget ?? true,
          ...(ownerFact.transferredTokens !== undefined
            ? { maxTotalTokens: ownerFact.transferredTokens }
            : {}),
          ...(ownerFact.transferredCostMicros !== undefined
            ? { maxCostMicros: ownerFact.transferredCostMicros }
            : {}),
          ...(originRootId
            ? {
                originRootBudgetInfo: {
                  rootLeaseId: originRootId,
                  ...(ownerBs?.rootMaxTotalTokens !== undefined
                    ? { rootMaxTotalTokens: ownerBs.rootMaxTotalTokens }
                    : {}),
                  ...(ownerBs?.rootMaxCostMicros !== undefined
                    ? { rootMaxCostMicros: ownerBs.rootMaxCostMicros }
                    : {}),
                },
              }
            : {}),
        });
        this.restoredScopeLeases.set(detachedScopeId, detachedRoot);
      }
      this.trackLeaseOwner(detachedScopeId, runId);

      const records = await this.listBudgetRecordsForRootLease(lookupRootId, runId);
      const detachedOutMap = records.find((e) => e.detachedOutByScopeId)?.detachedOutByScopeId;
      if (detachedOutMap?.[detachedScopeId]) {
        detachedRoot.applyPersistedTransferOut(
          detachedOutMap[detachedScopeId]!.tokens,
          detachedOutMap[detachedScopeId]!.costMicros,
          `__coord_out__:${detachedScopeId}:${detachedOutMap[detachedScopeId]!.tokens}:${detachedOutMap[detachedScopeId]!.costMicros}`,
        );
      }
      for (const entry of records) {
        const matching = filterLiveSelfPending(
          entry.runId,
          lookupRootId === detachedScopeId
            ? entry.budgetIntents
            : entry.budgetIntents.filter((bi) =>
                entry.attemptScopeIds?.[bi.attemptId]?.includes(detachedScopeId),
              ),
        );
        if (matching.length > 0) {
          detachedRoot.restorePersistedAttempts(matching);
        }
      }

      if (promotedFact !== undefined) {
        for (const dt of postDetachOutFacts) {
          detachedRoot.applyPersistedTransferOut(
            dt.transferredTokens,
            dt.transferredCostMicros,
            dt.transferId,
          );
        }
        if (selfPostIntents.length > 0) {
          detachedRoot.restorePersistedAttempts(selfPostIntents);
        }
        return {
          budgetLease: wrapWithSharedJournalRootBudget(detachedRoot, this.journal, this),
          promotedFact,
          enclosingTransferId: promotedFact.transferId,
        };
      }

      const ownMaxTok = input.ownSliceOverride?.maxTotalTokens ?? persistedBudgetSpec?.maxTotalTokens;
      const ownMaxCost = input.ownSliceOverride?.maxCostMicros ?? persistedBudgetSpec?.maxCostMicros;
      const descChain: readonly PersistedBudgetScopeCap[] = [
        ...intermediateScopes,
        {
          scopeId: `run:${runId}`,
          ...(ownMaxTok !== undefined ? { maxTotalTokens: ownMaxTok } : {}),
          ...(ownMaxCost !== undefined ? { maxCostMicros: ownMaxCost } : {}),
        },
      ];
      let curNode = detachedRoot;
      for (let i = 0; i < descChain.length; i++) {
        const s = descChain[i]!;
        const cacheKey = `${detachedScopeId}>${descChain
          .slice(0, i + 1)
          .map((x) => x.scopeId)
          .join(">")}`;
        let node = this.restoredScopeLeases.get(cacheKey);
        if (!node) {
          node = curNode.deriveChildLease({
            childRunId: i === descChain.length - 1 ? runId : s.scopeId,
            leaseId: s.scopeId,
            ...(s.maxTotalTokens !== undefined ? { maxTotalTokens: s.maxTotalTokens } : {}),
            ...(s.maxCostMicros !== undefined ? { maxCostMicros: s.maxCostMicros } : {}),
          });
          this.restoredScopeLeases.set(cacheKey, node);
        }
        this.trackLeaseOwner(cacheKey, runId);
        if (detachedOutMap?.[s.scopeId]) {
          node.applyPersistedTransferOut(
            detachedOutMap[s.scopeId]!.tokens,
            detachedOutMap[s.scopeId]!.costMicros,
            `__coord_out__:${s.scopeId}:${detachedOutMap[s.scopeId]!.tokens}:${detachedOutMap[s.scopeId]!.costMicros}`,
          );
        }
        for (const entry of records) {
          if (!entry.attemptScopeIds) continue;
          const matching = filterLiveSelfPending(
            entry.runId,
            entry.budgetIntents.filter((bi) =>
              entry.attemptScopeIds?.[bi.attemptId]?.includes(s.scopeId),
            ),
          );
          if (matching.length > 0) {
            node.restorePersistedAttempts(matching);
          }
        }
        curNode = node;
      }
      for (const dt of postDetachOutFacts) {
        curNode.applyPersistedTransferOut(
          dt.transferredTokens,
          dt.transferredCostMicros,
          dt.transferId,
        );
      }
      if (selfPostIntents.length > 0) {
        curNode.restorePersistedAttempts(selfPostIntents);
      }
      return {
        budgetLease: wrapWithSharedJournalRootBudget(curNode, this.journal, this),
        enclosingTransferId: enclosingAncestor!.fact.transferId,
      };
    }

    // Case 2: Non-detached foreground run with `rootLeaseId`.
    if (persistedBudgetSpec?.rootLeaseId && persistedBudgetSpec.externalAuthorityRequired !== true) {
      const rootLeaseId = persistedBudgetSpec.rootLeaseId;
      let sharedRoot = this.restoredRootLeases.get(rootLeaseId);
      if (!sharedRoot && input.defaultSharedRoot) {
        sharedRoot = input.defaultSharedRoot;
        this.restoredRootLeases.set(rootLeaseId, sharedRoot);
      }
      if (!sharedRoot) {
        sharedRoot = new InMemoryBudgetLease({
          leaseId: rootLeaseId,
          hardBudget: persistedBudgetSpec.hardBudget,
          ...(persistedBudgetSpec.rootMaxTotalTokens !== undefined
            ? { maxTotalTokens: persistedBudgetSpec.rootMaxTotalTokens }
            : persistedBudgetSpec.maxTotalTokens !== undefined && !snap.parentRunId
              ? { maxTotalTokens: persistedBudgetSpec.maxTotalTokens }
              : {}),
          ...(persistedBudgetSpec.rootMaxCostMicros !== undefined
            ? { maxCostMicros: persistedBudgetSpec.rootMaxCostMicros }
            : persistedBudgetSpec.maxCostMicros !== undefined && !snap.parentRunId
              ? { maxCostMicros: persistedBudgetSpec.maxCostMicros }
              : {}),
        });
        this.restoredRootLeases.set(rootLeaseId, sharedRoot);
      }
      this.restoredScopeLeases.set(rootLeaseId, sharedRoot);
      this.trackLeaseOwner(rootLeaseId, runId);

      const allRootRecords = await this.listBudgetRecordsForRootLease(rootLeaseId, runId);
      const detachedOutMap = allRootRecords.find((e) => e.detachedOutByScopeId)?.detachedOutByScopeId;

      if (detachedOutMap?.[rootLeaseId]) {
        const rootCurrentOut = sharedRoot.getTransferredOutTotals();
        const deltaTok = Math.max(0, detachedOutMap[rootLeaseId]!.tokens - rootCurrentOut.tokens);
        const deltaCost = Math.max(
          0,
          detachedOutMap[rootLeaseId]!.costMicros - rootCurrentOut.costMicros,
        );
        if (deltaTok > 0 || deltaCost > 0) {
          sharedRoot.applyPersistedTransferOut(deltaTok, deltaCost);
        }
      }

      // Only restore attempts on `sharedRoot` that are NOT already paid for by a detached slice's
      // `transferredOut*` ceiling (i.e. exclude attempts carrying a `detached:*` scope!).
      for (const entry of allRootRecords) {
        const rootOnlyIntents = filterLiveSelfPending(
          entry.runId,
          entry.budgetIntents.filter((bi) => {
            const scopes = entry.attemptScopeIds?.[bi.attemptId] ?? [];
            return !scopes.some((sid) => sid.startsWith("detached:"));
          }),
        );
        if (rootOnlyIntents.length > 0) {
          sharedRoot.restorePersistedAttempts(rootOnlyIntents);
        }
      }

      const lineageScopes = persistedBudgetSpec.lineageScopes;
      if (lineageScopes && lineageScopes.length > 1) {
        let curNode = sharedRoot;
        for (let idx = 1; idx < lineageScopes.length; idx++) {
          const scope = lineageScopes[idx]!;
          const cacheKey = lineageScopes
            .slice(0, idx + 1)
            .map((s) => s.scopeId)
            .join(">");
          let node = this.restoredScopeLeases.get(cacheKey);
          if (!node) {
            node = curNode.deriveChildLease({
              childRunId: idx === lineageScopes.length - 1 ? runId : scope.scopeId,
              leaseId: scope.scopeId,
              ...(scope.maxTotalTokens !== undefined
                ? { maxTotalTokens: scope.maxTotalTokens }
                : {}),
              ...(scope.maxCostMicros !== undefined ? { maxCostMicros: scope.maxCostMicros } : {}),
            });
            this.restoredScopeLeases.set(cacheKey, node);
          }
          this.trackLeaseOwner(cacheKey, runId);
          if (detachedOutMap?.[scope.scopeId]) {
            const curOut = node.getTransferredOutTotals();
            const dTok = Math.max(0, detachedOutMap[scope.scopeId]!.tokens - curOut.tokens);
            const dCost = Math.max(
              0,
              detachedOutMap[scope.scopeId]!.costMicros - curOut.costMicros,
            );
            if (dTok > 0 || dCost > 0) {
              node.applyPersistedTransferOut(dTok, dCost);
            }
          }
          for (const entry of allRootRecords) {
            if (!entry.attemptScopeIds) continue;
            const matching = filterLiveSelfPending(
              entry.runId,
              entry.budgetIntents.filter((bi) => {
                const scopes = entry.attemptScopeIds?.[bi.attemptId] ?? [];
                return (
                  scopes.includes(scope.scopeId) &&
                  !scopes.some((sid) => sid.startsWith("detached:"))
                );
              }),
            );
            if (matching.length > 0) {
              node.restorePersistedAttempts(matching);
            }
          }
          curNode = node;
        }
        for (const dt of postDetachOutFacts) {
          curNode.applyPersistedTransferOut(
            dt.transferredTokens,
            dt.transferredCostMicros,
            dt.transferId,
          );
        }
        if (selfPostIntents.length > 0) {
          curNode.restorePersistedAttempts(selfPostIntents);
        }
        return {
          budgetLease: wrapWithSharedJournalRootBudget(curNode, this.journal, this),
        };
      }

      for (const dt of postDetachOutFacts) {
        sharedRoot.applyPersistedTransferOut(
          dt.transferredTokens,
          dt.transferredCostMicros,
          dt.transferId,
        );
      }
      if (selfPostIntents.length > 0) {
        sharedRoot.restorePersistedAttempts(selfPostIntents);
      }
      return {
        budgetLease: wrapWithSharedJournalRootBudget(sharedRoot, this.journal, this),
      };
    }

    // Case 3: Local standalone run without `rootLeaseId`.
    const restoredLease = new InMemoryBudgetLease({
      hardBudget: persistedBudgetSpec?.hardBudget ?? false,
      ...(persistedBudgetSpec?.maxTotalTokens !== undefined
        ? { maxTotalTokens: persistedBudgetSpec.maxTotalTokens }
        : {}),
      ...(persistedBudgetSpec?.maxCostMicros !== undefined
        ? { maxCostMicros: persistedBudgetSpec.maxCostMicros }
        : {}),
    });
    for (const dt of postDetachOutFacts) {
      restoredLease.applyPersistedTransferOut(
        dt.transferredTokens,
        dt.transferredCostMicros,
        dt.transferId,
      );
    }
    if (selfPostIntents.length > 0) {
      restoredLease.restorePersistedAttempts(selfPostIntents);
    }
    return { budgetLease: restoredLease };
  }
}

function resolveAttemptScopeIds(
  att: {
    readonly attemptId: string;
    readonly runId: string;
    readonly scopeIds?: readonly string[];
  },
  rootLeaseId: string,
  postDetachScopesByRunId: ReadonlyMap<string, readonly PersistedBudgetScopeCap[]>,
  promotedByRunId: Readonly<Record<string, CoordPromotedRunRecord>>,
  enclosingByRunId: ReadonlyMap<string, EnclosingPromotedInfo>,
): readonly string[] {
  const scopeSet = new Set<string>([rootLeaseId]);
  const promotedInfo = promotedByRunId[att.runId];
  const enclosingInfo = enclosingByRunId.get(att.runId);

  if (promotedInfo) {
    if (promotedInfo.preDetachAttemptIds.includes(att.attemptId)) {
      for (const sid of promotedInfo.preDetachLineageScopeIds) {
        if (sid !== promotedInfo.ownScopeId) scopeSet.add(sid);
      }
      for (const sid of att.scopeIds ?? []) {
        if (sid !== promotedInfo.ownScopeId) scopeSet.add(sid);
      }
    } else {
      scopeSet.add(promotedInfo.ownScopeId);
    }
    return [...scopeSet];
  }

  if (enclosingInfo) {
    if (enclosingInfo.ancInfo.preDetachAttemptIds.includes(att.attemptId)) {
      for (const sid of enclosingInfo.preDetachLineageScopeIds) {
        if (sid !== enclosingInfo.ancInfo.ownScopeId) scopeSet.add(sid);
      }
      for (const sid of att.scopeIds ?? []) {
        if (sid !== enclosingInfo.ancInfo.ownScopeId) scopeSet.add(sid);
      }
    } else {
      for (const s of postDetachScopesByRunId.get(att.runId) ?? []) {
        scopeSet.add(s.scopeId);
      }
    }
    return [...scopeSet];
  }

  for (const sid of att.scopeIds ?? []) scopeSet.add(sid);
  for (const s of postDetachScopesByRunId.get(att.runId) ?? []) scopeSet.add(s.scopeId);
  return [...scopeSet];
}

function computeSubtreeAccountedFromMap(
  snaps: ReadonlyMap<string, JournalRunSnapshot>,
  rootSnap: JournalRunSnapshot,
  chargedAttempts?: Set<string>,
  chargedTransfers?: Set<string>,
  consulted?: Map<string,JournalRunSnapshot | undefined>,
): { readonly tokens: number; readonly costMicros: number } {
  const visited = new Set<string>();
  let tokens = 0;
  let costMicros = 0;

  const accountIntents = (
    intents: Readonly<Record<string, PersistedBudgetIntentRecord>> | undefined,
    filterFn?: (rec: PersistedBudgetIntentRecord) => boolean,
  ): void => {
    for (const rec of Object.values(intents ?? {})) {
      if (filterFn && !filterFn(rec)) continue;
      chargedAttempts?.add(rec.attemptId);
      if (rec.status === "released") continue;
      if (rec.status === "settled") {
        tokens += Math.max(0, Math.ceil(rec.actualTokens ?? 0));
        costMicros += Math.max(0, Math.ceil(rec.actualCostMicros ?? 0));
      } else {
        tokens += Math.max(
          0,
          Math.ceil(rec.reservedTokens ?? rec.estimatedInputTokens + rec.effectiveMaxOutputTokens),
        );
        costMicros += Math.max(0, Math.ceil(rec.reservedCostMicros ?? 0));
      }
    }
  };

  const rootPromoted = [...rootSnap.facts]
    .reverse()
    .find(
      (f): f is Extract<FactEvent, { type: "subrun_promoted_to_background" }> =>
        f.type === "subrun_promoted_to_background",
    );
  const rootPreSet = rootPromoted
    ? attemptsBeforeLocalPromotion(rootPromoted.version, rootPromoted.preDetachAttemptIds, rootSnap.budgetIntents)
    : undefined;

  type Promotion = Extract<FactEvent, { type: "subrun_promoted_to_background" }>;
  type Transfer = Extract<FactEvent, { type: "subrun_detached_from_parent" }>;
  const cuts = new Map<string, ReadonlySet<string>>();
  let predecessors: Map<string, Set<string>> | undefined;

  function beforeCut(debit: Transfer, promotion: Promotion): boolean {
    if (debit.transferId === promotion.transferId) return false;
    if (promotion.preDetachTransferIds !== undefined) {
      let included = cuts.get(promotion.transferId);
      if (!included) {
        included = new Set(promotion.preDetachTransferIds);
        cuts.set(promotion.transferId, included);
      }
      return included.has(debit.transferId);
    }
    if (debit.runId === promotion.runId) {
      const facts = snaps.get(debit.runId)?.facts;
      const paymentIndex = facts?.indexOf(debit) ?? -1;
      const promotionIndex = facts?.indexOf(promotion) ?? -1;
      if (paymentIndex >= 0 && promotionIndex >= 0) return paymentIndex < promotionIndex;
    }
    // Legacy ledgers can still establish order along a chain of bilateral commits.
    // Each transfer is one commit in both participants; wall-clock timestamps have no ordering authority.
    if (!predecessors) {
      predecessors = new Map();
      const link = (earlier: string, later: string) => {
        if (earlier === later) return;
        let prior = predecessors!.get(later);
        if (!prior) predecessors!.set(later, (prior = new Set()));
        prior.add(earlier);
      };
      for (const node of snaps.values()) {
        consulted?.set(node.runId,node);
        let previous = "birth:" + node.runId;
        const mentioned = new Set<string>();
        for (const fact of node.facts) {
          if (fact.type === "subrun_spawned" && !mentioned.has(fact.childRunId)) {
            mentioned.add(fact.childRunId);
            if (snaps.get(fact.childRunId)?.parentRunId === node.runId)
              link(previous, "birth:" + fact.childRunId);
          } else if (
            fact.type === "subrun_detached_from_parent" ||
            fact.type === "subrun_promoted_to_background"
          ) {
            const current = "transfer:" + fact.transferId;
            link(previous, current);
            previous = current;
          }
        }
      }
    }
    const precedes = (earlier: string, later: string): boolean => {
      const pending = ["transfer:" + later],
        seen = new Set<string>(),
        find = "transfer:" + earlier;
      while (pending.length) {
        const key = pending.pop()!;
        if (key === find) return true;
        if (seen.has(key)) continue;
        seen.add(key);
        for (const prior of predecessors!.get(key) ?? []) pending.push(prior);
      }
      return false;
    };
    const earlier = precedes(debit.transferId, promotion.transferId);
    if (earlier !== precedes(promotion.transferId, debit.transferId)) return earlier;
    throw new HistoricalTransferOrderError(debit.transferId, promotion.transferId);
  }

  const walk = (
    cur: JournalRunSnapshot,
    isDirectRoot: boolean,
    inheritedCut?: ReadonlySet<string>,
    transferCuts: readonly Promotion[] = [],
  ): void => {
    if (visited.has(cur.runId)) return;
    visited.add(cur.runId);
    consulted?.set(cur.runId,cur);
    const promoted = [...cur.facts]
      .reverse()
      .find(
        (f): f is Extract<FactEvent, { type: "subrun_promoted_to_background" }> =>
          f.type === "subrun_promoted_to_background",
      );
    let cut = inheritedCut;
    const outgoingCuts = !isDirectRoot && promoted ? [...transferCuts, promoted] : transferCuts;
    if (!isDirectRoot && promoted) {
      const preDetach = attemptsBeforeLocalPromotion(promoted.version, promoted.preDetachAttemptIds, cur.budgetIntents);
      cut = inheritedCut ? new Set([...preDetach].filter((id) => inheritedCut.has(id))) : preDetach;
    }
    // The promotion records attempts for the whole subtree. A later settlement of a
    // captured reservation remains charged to its former owner, including at a grandchild.
    accountIntents(
      cur.budgetIntents,
      (rec) => (!cut || cut.has(rec.attemptId)) && !rootPreSet?.has(rec.attemptId),
    );
    for (const [id, relation] of childMembership(cur.facts)) {
      if (relation === "failed") continue;
      const child = snaps.get(id);
      consulted?.set(id,child);
      if (child) walk(child, false, cut, outgoingCuts);
    }
    for (const f of cur.facts) {
      if (f.type === "subrun_detached_from_parent") {
        if (!f.transferredTokens && !f.transferredCostMicros) continue;
        if (
          (!rootPromoted || !beforeCut(f, rootPromoted)) &&
          outgoingCuts.every((boundary) => beforeCut(f, boundary))
        ) {
          chargedTransfers?.add(f.transferId);
          tokens += Math.max(0, Math.floor(f.transferredTokens ?? 0));
          costMicros += Math.max(0, Math.floor(f.transferredCostMicros ?? 0));
        }
      }
    }
  };

  walk(rootSnap, true);
  return { tokens, costMicros };
}
