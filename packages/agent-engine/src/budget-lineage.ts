import {
  IdempotencyConflictError,
  StaleWriterEpochError,
  VersionConflictError,
  type BudgetLease,
  type BudgetReservationRequest,
  type BudgetReservationReceipt,
  type FactEvent,
  type JournalPort,
  type JournalAddress,
  type JournalRecord,
  type JournalTransactionOperation,
  type JournalRunSnapshot,
  type PersistedBudgetIntentRecord,
  type PersistedBudgetScopeCap,
  type PersistedBudgetSpec,
} from "./contracts.js";
import type { RunCommitChannel } from "./commit-channel.js";
import { readRecoveryView, applyJournalEntriesToState, attemptsBeforeLocalPromotion, chargesAt, childMembership, createInitialReducedRunState, deepCloneAndFreeze,
  dictionary, projectRunControls, recordedParent, type RunControlSnapshot, type ReducedRunJournalState } from "./journal-state-reducer.js";
import { backgroundPromotion } from "./start-admission.js";
import { rootBudgetCoordStreamId, type EphemeralRun, type MemoryJournal } from "./memory-journal.js";
import { journalResources } from "./resource-lock.js";
import {
  budgetScope,
  narrowsBudget,
  previewBudgetTransfer,
  accountUsage,
  attemptDebit,
  accountEntries,
  submitting,
  activeScopes,
  retainedAmounts,
  sharedBudgetExceeded,
  sharedHeadroom,
  scopeCeiling,
  childLeaseName,
  childScopeId,
  detachedScopeId,
  legacyScopePath,
  recordedBudgetScopes,
  runLeaseId,
  transferredScope,
  transferLeaseId,
  DEFAULT_RECONCILE_WINDOW_MS,
  bindOpeningBudget,
  bindAccount,
  ExternalBudgetLease,
  InMemoryBudgetLease,
  isLocalMeter,
  unwrapInMemoryBudgetLease,
  wrapWithSharedJournalRootBudget,
} from "./retry-and-budget.js";

export { rootBudgetCoordStreamId };

/** Follow only cancellation ownership. Accounting can still refer to a former parent. */
export async function readForegroundAncestors(
  initial: JournalRunSnapshot,
  read: (id: string) => JournalRunSnapshot | undefined | Promise<JournalRunSnapshot | undefined>,
): Promise<RunControlSnapshot[]> {
  const ancestors: RunControlSnapshot[] = [];
  let run = initial;
  const seen = new Set([run.runId]);
  for (;;) {
    const id = recordedParent(run);
    if (id === undefined || backgroundPromotion(run)) return ancestors;
    if (seen.has(id)) throw new Error("Cyclic foreground lineage.");
    seen.add(id);
    const parent = await read(id);
    if (!parent) throw new Error("Cannot establish the foreground lineage.");
    ancestors.push(projectRunControls(parent));
    run = parent;
  }
}

export function transferCoordStreamId(transferId: string): string {
  return `__coord__:transfer:${transferId}`;
}

export interface CoordBudgetAttemptEntry {
  readonly attemptId: string;
  readonly runId: string;
  readonly writerEpoch?: number;
  readonly scopeIds: readonly string[];
  readonly reservedTokens: number;
  readonly reservedCostMicros?: number;
  readonly actualTokens?: number;
  readonly actualCostMicros?: number;
  readonly status: "reserved" | "settled" | "released";
  readonly conservativeRetained?: boolean;
  readonly reconcileDeadlineMs?: number;
  readonly usageUnknown?: true;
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
  readonly debitScopeIds?: readonly string[];
}

export interface CoordRunTopologyRecord {
  readonly runId: string;
  /** This run's attempts are admitted on this authority, including the original paying path. */
  readonly coordinated?: true;
  /** A client's ceiling tests total account spend but binds only its run and descendants. */
  readonly clientCap?: PersistedBudgetScopeCap;
  readonly parentRunId?: string;
  readonly lineageScopes: readonly PersistedBudgetScopeCap[];
  readonly childRunIds: readonly string[];
}

export interface RootBudgetCoordDoc {
  readonly schemaVersion: 1 | 2;
  readonly rootLeaseId: string;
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
  readonly retiredByScopeId?: Readonly<Record<string, Charge>>;
}

type Charge = { readonly tokens: number; readonly costMicros: number; readonly costUnknown?: true; readonly usageUnknown?: true };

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


const MAX_COORD_CAS_ATTEMPTS = 64;

function coordinationWrite(streamId: string, snap: { version: number; writerEpoch: number },
  doc: Readonly<Record<string, unknown>>): JournalTransactionOperation {
  return {
    runId: { coordinationId: streamId }, expectedVersion: snap.version, writerEpoch: snap.writerEpoch,
    ...(snap.version === -1 && { create: { inputId: `coord-open:${streamId}`, payloadDigest: "coord-v1" } }),
    entries: [{ kind: "coordination_state", doc }],
  };
}

function minDefined(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.min(a, b);
}

function tightenScope(prev: PersistedBudgetScopeCap | undefined, cap: PersistedBudgetScopeCap): PersistedBudgetScopeCap {
  const tokens = minDefined(prev?.maxTotalTokens, cap.hardBudget === false ? undefined : cap.maxTotalTokens);
  const cost = minDefined(prev?.maxCostMicros, cap.hardBudget === false ? undefined : cap.maxCostMicros);
  return budgetScope(cap.scopeId, prev?.hardBudget === true || cap.hardBudget === true ||
    tokens !== undefined || cost !== undefined, tokens, cost);
}

/** A legacy transfer name is meaningful only with a matching promoted ancestor. */
function legacyTransfer(
  parent: string | undefined, name: string | undefined,
  lookup: (id: string) => { parentRunId?: string; promoted: boolean } | undefined,
) {
  const seen = new Set<string>();
  while (name !== undefined && parent !== undefined && !seen.has(parent)) {
    seen.add(parent);
    const ancestor = lookup(parent);
    if (ancestor?.promoted && transferLeaseId(parent) === name) return name;
    parent = ancestor?.parentRunId;
  }
  return undefined;
}

/** Upgrade the one coordination snapshot in memory. The next ordinary CAS
 * persists it. A merged ceiling or debit with multiple possible owners still
 * constrains every candidate, while attempts with a known path stay on it. */
function upgradeScopeKeys(doc: RootBudgetCoordDoc): RootBudgetCoordDoc {
  const root = doc.rootLeaseId;
  const aliases = new Map<string, Set<string>>();
  const remember = (name: string, id: string) => {
    let keys = aliases.get(name);
    if (!keys) aliases.set(name, keys = new Set());
    keys.add(id);
  };
  remember(root, root);
  const runs = dictionary(doc.runs);
  for (const r of Object.values(runs)) {
    const transfer = legacyTransfer(r.parentRunId, r.lineageScopes[1]?.scopeId,
      id => ({ parentRunId: runs[id]?.parentRunId, promoted: !!doc.promotedByRunId[id] }));
    const lineageScopes = legacyScopePath(r.lineageScopes, transfer);
    lineageScopes.forEach((s, i) => remember(r.lineageScopes[i]!.scopeId, s.scopeId));
    runs[r.runId] = { ...r, lineageScopes };
  }
  const promotedByRunId = dictionary(doc.promotedByRunId);
  for (const p of Object.values(promotedByRunId)) {
    const path = runs[p.runId]?.lineageScopes;
    const ownScopeId = !path?.length && p.ownScopeId === root ? root : detachedScopeId(root, p.ownScopeId);
    remember(p.ownScopeId, ownScopeId);
    const before = path?.length ? path : legacyScopePath(p.preDetachLineageScopeIds.map(scopeId => ({ scopeId })));
    promotedByRunId[p.runId] = { ...p, ownScopeId, preDetachLineageScopeIds: before.map(s => s.scopeId) };
  }
  const keys = (name: string) => aliases.get(name) ?? [childScopeId(root, root, name)];
  const scopeCaps = dictionary<PersistedBudgetScopeCap>();
  for (const [name, cap] of Object.entries(doc.scopeCaps)) {
    for (const scopeId of keys(name)) scopeCaps[scopeId] = tightenScope(scopeCaps[scopeId], { ...cap, scopeId });
    // An old folded name can lack all parent evidence. No new path may bypass its hard limit.
    if (!aliases.has(name)) scopeCaps[root] = tightenScope(scopeCaps[root], { ...cap, scopeId: root });
  }
  const charges = (source: Readonly<Record<string, Charge>>) => {
    const out = dictionary<Charge>();
    for (const [name, paid] of Object.entries(source)) for (const id of keys(name)) out[id] = paid;
    return out;
  };
  const attempts = dictionary(doc.attempts);
  for (const a of Object.values(attempts)) {
    const path = runs[a.runId]?.lineageScopes;
    const ids = new Set<string>();
    for (const name of a.scopeIds) {
      const candidates = [...keys(name)];
      const matching = candidates.filter(id => path?.some(s => s.scopeId === id));
      for (const id of matching.length ? matching : candidates) ids.add(id);
    }
    attempts[a.attemptId] = { ...a, scopeIds: [...ids] };
  }
  return { ...doc, schemaVersion: 2, runs, promotedByRunId, attempts, scopeCaps,
    detachedOutByScopeId: charges(doc.detachedOutByScopeId),
    ...(doc.retiredByScopeId && { retiredByScopeId: charges(doc.retiredByScopeId) }) };
}

function readRootState(value: Readonly<Record<string,unknown>> | undefined): RootBudgetCoordDoc | undefined {
  if (!value) return undefined;
  const { hardBudget, maxTotalTokens, maxCostMicros, ...doc } = value as unknown as
    RootBudgetCoordDoc & Partial<PersistedBudgetSpec>;
  const scopeCaps = dictionary(doc.scopeCaps);
  // Earlier coordination rows also kept the accepted account limit outside the scope map.
  if (hardBudget && (maxTotalTokens !== undefined || maxCostMicros !== undefined)) {
    scopeCaps[doc.rootLeaseId] = tightenScope(scopeCaps[doc.rootLeaseId],
      budgetScope(doc.rootLeaseId, true, maxTotalTokens, maxCostMicros));
  }
  const normalized = {...doc, runs:dictionary(doc.runs), attempts:chargesAt(dictionary(doc.attempts), Date.now()),
    ...(doc.retiredByScopeId && { retiredByScopeId: dictionary(doc.retiredByScopeId) }),
    scopeCaps, promotedByRunId:dictionary(doc.promotedByRunId),
    detachedOutByRunId:dictionary(doc.detachedOutByRunId), detachedOutByScopeId:dictionary(doc.detachedOutByScopeId)};
  return doc.schemaVersion === 2 ? normalized : upgradeScopeKeys(normalized);
}

function createEmptyRootCoordDoc(rootLeaseId: string, root?: PersistedBudgetScopeCap): RootBudgetCoordDoc {
  return {
    schemaVersion: 2,
    rootLeaseId,
    scopeCaps: dictionary(root && { [rootLeaseId]: root }),
    runs: dictionary(),
    promotedByRunId: dictionary(),
    detachedOutByScopeId: dictionary(),
    detachedOutByRunId: dictionary(),
    recordedTransferIds: [],
    attempts: dictionary(),
  };
}

interface LiveAccount {
  readonly scopes: Map<string, Set<WeakRef<InMemoryBudgetLease>>>;
  explicit: boolean;
  dormant?: { version: number; paid: Charge; root: PersistedBudgetScopeCap };
}

/** A generated number identifies a live object, not a permanent account name.
 * Explicit binding upgrades it to a journal balance even if every handle later dies. */
export class MemoryBudgetOwners {
  retryRetirement?: () => void;
  private readonly accounts = new Map<string, LiveAccount>();
  private readonly bound = new WeakSet<InMemoryBudgetLease>();
  private readonly cleanup = new FinalizationRegistry<{
    stream: string; scope: string; ref: WeakRef<InMemoryBudgetLease>;
  }>(({ stream, scope, ref }) => {
    const account = this.accounts.get(stream);
    const handles = account?.scopes.get(scope);
    if (handles?.delete(ref) && !handles.size) account!.scopes.delete(scope);
    if (account && !account.scopes.size) this.accounts.delete(stream);
  });

  constructor(
    private readonly rows: Map<string, ReducedRunJournalState>,
    readonly trackLocalAttempt: MemoryJournal["trackLocalAttempt"],
  ) {}

  creationEpoch(stream: string): number {
    return (this.accounts.get(stream)?.dormant?.version ?? 0) + 1;
  }

  closeExpiredUnreconciled(now: number) {
    for (const account of this.accounts.values()) {
      for (const refs of account.scopes.values()) {
        for (const ref of refs) ref.deref()?.closeExpiredUnreconciled(now);
      }
    }
    this.retryRetirement?.();
  }

  dormant(stream: string): RootBudgetCoordDoc | undefined {
    const balance = this.accounts.get(stream)?.dormant;
    return balance && { ...createEmptyRootCoordDoc(balance.root.scopeId, balance.root),
      retiredByScopeId: { [balance.root.scopeId]: balance.paid } };
  }

  /** A concurrent retirement may have folded these receipts between reading and hydrating. */
  retained(stream: string, version: number, before: RootBudgetCoordDoc): ((id?: string) => boolean) | undefined {
    const row = this.rows.get(stream);
    if (row?.version === version) return;
    const after = readRootState(row?.coordinationState);
    return id => id === undefined || !before.runs[id] || !!after?.runs[id];
  }

  bind(lease: InMemoryBudgetLease, restored = false): void {
    if (this.bound.has(lease)) return;
    const rootId = lease.getRootBudgetInfo().rootLeaseId;
    const stream = rootBudgetCoordStreamId(rootId);
    let account = this.accounts.get(stream);
    if (!account) {
      account = { scopes: new Map(), explicit: this.rows.has(stream) };
      this.accounts.set(stream, account);
    }
    const path = lease.getLineageScopes().map(s => s.scopeId);
    const root = lease.findMatchingAncestorForScopes([rootId])?.node;
    if (!restored && root?.declaredLeaseId !== undefined && !this.bound.has(root) && !account.explicit) {
      account.explicit = true;
      if (account.dormant) {
        const row = createInitialReducedRunState({ runId: { coordinationId: stream },
          inputId: `coord-open:${stream}`, payloadDigest: "coord-v1", writerEpoch: 1 });
        this.restore(row);
        this.rows.set(stream, row);
      }
    }
    const doc = readRootState(this.rows.get(stream)?.coordinationState) ?? this.dormant(stream);
    for (let n = 1; n <= path.length; n++) {
      const node = lease.findMatchingAncestorForScopes(path.slice(0, n))?.node;
      if (!node || this.bound.has(node)) continue;
      this.bound.add(node);
      const scope = path[n - 1]!;
      const ref = new WeakRef(node);
      let aliases = account.scopes.get(scope);
      if (!aliases) account.scopes.set(scope, aliases = new Set());
      aliases.add(ref);
      this.cleanup.register(node, { stream, scope, ref }, ref);
      node.adoptRetiredUsage(this, doc?.retiredByScopeId?.[scope]);
    }
  }

  restore(row: ReducedRunJournalState): void {
    const account = this.accounts.get(row.runId);
    if (!account?.dormant) return;
    const doc = this.dormant(row.runId)!;
    row.version = account.dormant.version;
    applyJournalEntriesToState(row, row.writerEpoch, [
      { kind: "coordination_state", doc: { ...doc } },
    ]);
    delete account.dormant;
  }

  /** Scoped meters of an anonymous external tree have no reusable local balance. */
  retireExternal(family: ReadonlyMap<ReducedRunJournalState, EphemeralRun>): boolean {
    const scopes = new Set<string>();
    const members = new Map<string, Readonly<Record<string, PersistedBudgetIntentRecord>>>();
    for (const run of family.keys()) {
      const budget = run.persistedSpec?.budgetSpec;
      if (budget?.externalRoot && budget.rootLeaseId !== undefined) scopes.add(rootBudgetCoordStreamId(budget.rootLeaseId));
      members.set(run.runId, chargesAt(run.budgetIntents, Date.now()));
    }
    for (const stream of scopes) {
      const doc = readRootState(this.rows.get(stream)?.coordinationState);
      if (!doc) continue;
      for (const entry of Object.values(doc.attempts)) {
        const intent = members.get(entry.runId)?.[entry.attemptId];
        if (!intent || entry.status !== intent.status || entry.status === "reserved" ||
            entry.actualTokens !== intent.actualTokens || entry.actualCostMicros !== intent.actualCostMicros) return false;
      }
    }
    for (const stream of scopes) this.rows.delete(stream);
    return true;
  }

  retire(rootId: string, root: ReducedRunJournalState, family: ReadonlyMap<ReducedRunJournalState, EphemeralRun>): boolean {
    const stream = rootBudgetCoordStreamId(rootId);
    let row = this.rows.get(stream);
    const prior = this.accounts.get(stream);
    const spec = root.persistedSpec?.budgetSpec;
    const doc = row ? readRootState(row.coordinationState) : this.dormant(stream) ??
      (prior?.explicit ? createEmptyRootCoordDoc(rootId, spec && recordedBudgetScopes(spec)[0]) : undefined);
    if (row && !doc && (row.version !== 0 || row.openInputId !== "coord-open:" + stream)) return false;
    if (doc && doc.rootLeaseId !== rootId) return false;
    const ids = new Set<string>();
    const temporary = new Set<string>();
    for (const state of family.keys()) {
      if (state.persistedSpec?.budgetSpec?.rootLeaseId !== rootId ||
          doc?.promotedByRunId[state.runId] || doc?.detachedOutByRunId[state.runId]) return false;
      ids.add(state.runId);
      if (state !== root) {
        const path = recordedBudgetScopes(state.persistedSpec.budgetSpec, state.runId);
        if (path.length < 2) return false;
        temporary.add(path.at(-1)!.scopeId);
      }
    }
    const attempts = dictionary(doc?.attempts);
    const paid = dictionary(doc?.retiredByScopeId);
    const folded = new Map<string, Set<string>>();
    const checked = new Set<string>();
    for (const [state, run] of family) {
      if (doc) for (const [child, relation] of childMembership(state.facts)) {
        if (relation !== "failed" && !ids.has(child)) return false;
      }
      // Merge may project a local payment into the coordination stream. Its reserve
      // has no coordination epoch. A later local payment may have no projection at all.
      const path = recordedBudgetScopes(state.persistedSpec!.budgetSpec!, state.parentRunId !== undefined ? state.runId : undefined)
        .map(s => s.scopeId);
      for (const [id, intent] of Object.entries(chargesAt(state.budgetIntents, Date.now()))) {
        if (id !== intent.attemptId || checked.has(id)) return false;
        checked.add(id);
        const local = run.localAttempts?.get(id);
        const entry = attempts[id];
        if (!doc && local?.lease.isRunOnly) continue;
        if ((intent.conservativeSettled && !intent.usageUnknown) ||
            (intent.status !== "settled" && intent.status !== "released")) return false;
        if (entry && (entry.runId !== state.runId || entry.attemptId !== id ||
            entry.status !== intent.status || entry.usageUnknown !== intent.usageUnknown ||
            (entry.conservativeRetained && !entry.usageUnknown) ||
            entry.actualTokens !== intent.actualTokens ||
            entry.actualCostMicros !== intent.actualCostMicros)) return false;
        if (local?.lease.isRunOnly) {
          if (entry?.writerEpoch !== undefined) return false;
        } else if (entry?.writerEpoch !== undefined) {
          if (entry.writerEpoch !== intent.writerEpoch) return false;
        } else if (intent.status !== "released" || intent.reservedTokens !== 0 || entry?.reservedTokens) {
          return false; // Only a request denied before grant may have no payer.
        }
        if (intent.status === "released" && (intent.actualTokens !== undefined || intent.actualCostMicros !== undefined)) return false;
        if (!doc) continue;
        const scopes = local ? local.lease.getLineageScopes().map(s => s.scopeId) : entry?.scopeIds ?? path;
        if (scopes[0] !== rootId || scopes.length !== path.length ||
            scopes.some((s, i) => s !== path[i]) || (entry && (entry.scopeIds.length !== path.length ||
              entry.scopeIds.some((s, i) => s !== path[i])))) return false;
        delete attempts[id];
        const payment = attemptDebit(intent);
        for (const sid of new Set(scopes)) {
          let group = folded.get(sid);
          if (!group) folded.set(sid, group = new Set());
          group.add(id);
          if (temporary.has(sid) || intent.status === "released") continue;
          if (intent.actualTokens === undefined) return false;
          paid[sid] = { tokens: (paid[sid]?.tokens ?? 0) + payment.tokens,
            costMicros: (paid[sid]?.costMicros ?? 0) + payment.costMicros,
            ...((paid[sid]?.usageUnknown || intent.usageUnknown) && { usageUnknown: true }),
            ...((paid[sid]?.costUnknown || payment.costUnknown) && { costUnknown: true }) };
        }
      }
    }
    if (!doc || (!row && !paid[rootId])) {
      if (row) this.rows.delete(stream);
      return true;
    }
    if (Object.values(attempts).some(a => ids.has(a.runId) || a.scopeIds.some(s => temporary.has(s)))) return false;
    const runs = dictionary(doc.runs);
    for (const id of ids) delete runs[id];
    for (const run of Object.values(runs)) {
      if ((run.parentRunId !== undefined && ids.has(run.parentRunId)) || run.childRunIds.some(id => ids.has(id)) ||
          run.lineageScopes.some(s => temporary.has(s.scopeId))) return false;
    }
    const scopeCaps = dictionary(doc.scopeCaps);
    for (const sid of temporary) delete scopeCaps[sid];
    for (const run of family.values()) {
      for (const { lease } of run.localAttempts?.values() ?? []) this.bind(lease);
    }
    const account = this.accounts.get(stream);
    // Binding an explicit alias can restore a dormant account in this transaction.
    row ??= this.rows.get(stream);
    const disposable = account && !account.explicit && !Object.keys(runs).length &&
      !Object.keys(attempts).length && !doc.recordedTransferIds.length &&
      Object.keys(scopeCaps).every(id => id === rootId);
    if (disposable) {
      account.dormant = { version: row?.version ?? this.creationEpoch(stream), paid: paid[rootId] ?? { tokens: 0, costMicros: 0 },
        root: scopeCaps[rootId] ?? budgetScope(rootId, false) };
      this.rows.delete(stream);
    } else {
      if (!row) {
        row = createInitialReducedRunState({ runId: { coordinationId: stream },
          inputId: `coord-open:${stream}`, payloadDigest: "coord-v1", writerEpoch: this.creationEpoch(stream) });
        this.rows.set(stream, row);
      }
      applyJournalEntriesToState(row, row.writerEpoch, [
        { kind: "coordination_state", doc: { ...doc, runs, attempts, scopeCaps, retiredByScopeId: paid } },
      ]);
    }
    if (account) {
      const affected = new Set([...folded.keys(), ...temporary]);
      for (const sid of affected) {
        for (const ref of account.scopes.get(sid) ?? []) {
          ref.deref()?.adoptRetiredUsage(this, paid[sid], folded.get(sid));
          if (temporary.has(sid)) this.cleanup.unregister(ref);
        }
        if (temporary.has(sid)) account.scopes.delete(sid);
      }
    }
    return true;
  }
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

interface BudgetBinding {
  budgetLease: BudgetLease;
  appliedDetachedTransferId?: string;
  readonly preDetachBudgetLeaseByTransferId?: Map<string, BudgetLease>;
}

export class SharedBudgetLineageCoordinator {
  /** Use one receipt for the lease, its predecessor and the live tree link.
   * A repeated or older observation cannot reactivate a previous payer. */
  applyTransfer(
    state: BudgetBinding,
    next: { readonly budgetLease: BudgetLease; readonly enclosingTransferId?: string },
    link?: { childLease: BudgetLease },
  ): BudgetLease {
    const { budgetLease, enclosingTransferId: id } = next;
    const previous = state.preDetachBudgetLeaseByTransferId;
    if (id === undefined || (id !== state.appliedDetachedTransferId && !previous?.has(id))) {
      const lease = isLocalMeter(budgetLease)
        ? wrapWithSharedJournalRootBudget(budgetLease, this.journal, this)
        : budgetLease;
      if (id !== undefined) {
        previous?.set(id, state.budgetLease);
        state.appliedDetachedTransferId = id;
      }
      state.budgetLease = lease;
    }
    if (link) link.childLease = state.budgetLease;
    return state.budgetLease;
  }

  /** Only the first promotion above this run can own a new charge. */
  async resolveLiveAttemptBudgetLease(input: {
    readonly state: BudgetBinding;
    readonly runId: string;
    readonly writerEpoch: number;
    readonly attemptId: string;
    readonly sync: (snapshot: JournalRunSnapshot) => Promise<void>;
    readonly locked: <T>(read: () => Promise<T>) => Promise<T>;
    readonly child?: { childLease: BudgetLease };
  }): Promise<BudgetLease> {
    const { state, runId, attemptId, writerEpoch } = input;
    for (let tries = 0; tries < MAX_COORD_CAS_ATTEMPTS; tries++) {
      const seen = new Set<string>();
      let id: string | undefined = runId;
      let owner: JournalRunSnapshot | undefined;
      let promotion: Promotion | undefined;
      while (id !== undefined && !seen.has(id)) {
        seen.add(id);
        owner = await this.readLineageSnapshot(id, true);
        if (!owner) throw new Error("Cannot establish the active budget lineage.");
        if (id === runId && owner.writerEpoch !== writerEpoch)
          throw new StaleWriterEpochError(runId, writerEpoch, owner.writerEpoch);
        promotion = owner.facts.findLast(f => f.type === "subrun_promoted_to_background");
        if (promotion) break;
        id = owner.parentRunId;
      }
      if (!owner || !promotion) return state.budgetLease;
      const { transferId } = promotion;
      if (state.appliedDetachedTransferId !== transferId) await input.sync(owner);
      if (state.appliedDetachedTransferId !== transferId) {
        const matched = await input.locked(async () => {
          if (state.appliedDetachedTransferId === transferId) return true;
          const snap = await this.readLineageSnapshot(runId, true);
          if (!snap || snap.writerEpoch !== writerEpoch)
            throw new StaleWriterEpochError(runId, writerEpoch, snap?.writerEpoch ?? -1);
          const next = await this.hydrateRunBudgetLease({
            runId, snap, activeWriterEpoch: writerEpoch, excludePendingAttemptId: attemptId,
          });
          // A nearer transfer may have committed during the lookup. Discard
          // both sides of the old selection before touching the payer index.
          if (next.enclosingTransferId !== transferId) return false;
          this.applyTransfer(state, next, input.child);
          return true;
        });
        if (!matched || state.appliedDetachedTransferId !== transferId) continue;
      }
      if (!promotion.preDetachAttemptIds?.includes(attemptId)) return state.budgetLease;
      const prior = state.preDetachBudgetLeaseByTransferId?.get(transferId);
      if (!prior) throw new Error("Cannot establish the original payer for this attempt");
      return prior;
    }
    throw new Error("Could not establish a consistent transfer for the active attempt.");
  }

  /** A replay and a remote promotion notification observe the same committed
   * allocation and only hydrate charges made after its cut. */
  restorePromotedLease(
    snap: JournalRunSnapshot, promotion: Promotion, writerEpoch?: number, applied?: InMemoryBudgetLease,
  ): InMemoryBudgetLease {
    const spec = snap.persistedSpec?.budgetSpec;
    const origin = spec && !spec.externalAuthorityRequired ? recordedBudgetScopes(spec, snap.runId)[0] : undefined;
    const lease = applied ?? InMemoryBudgetLease.fromTransfer(snap.runId, promotion, origin, spec?.reconcileWindowMs);
    const before = attemptsBeforeLocalPromotion(promotion.version, promotion.preDetachAttemptIds, snap.budgetIntents);
    lease.restorePersistedAttempts(Object.values(snap.budgetIntents ?? {}).filter(rec =>
      !before.has(rec.attemptId) && !(rec.status === "pending" && writerEpoch !== undefined && rec.writerEpoch === writerEpoch)));
    for (const f of snap.facts) {
      if (f.type === "subrun_detached_from_parent" && f.version >= promotion.version) {
        lease.applyPersistedTransferOut(f.transferredTokens, f.transferredCostMicros, f.transferId);
      }
    }
    return lease;
  }

  private readonly restoredScopeLeases = new Map<string, InMemoryBudgetLease>();
  private readonly scopeOwnerRunIds = new Map<string, Set<string>>();

  private owners?: MemoryBudgetOwners;

  constructor(readonly journal: JournalPort, private readonly ownedJournal?: MemoryJournal) {
    this.bindAuthority();
  }

  bindAuthority(confirmedId?: string): void {
    if (this.journal === this.ownedJournal) return;
    const resources = journalResources(this.journal, confirmedId);
    this.owners ??= resources.memoryBudget?.((rows, track) => new MemoryBudgetOwners(rows, track));
  }

  trackLocalAttempt(runId: string, id: string, lease: InMemoryBudgetLease, writerEpoch: number): void {
    if (!this.owners) this.bindAuthority();
    this.owners?.trackLocalAttempt(runId, id, lease, writerEpoch);
  }

  bindMemoryLease(lease: InMemoryBudgetLease, restored = false): void {
    if (!this.owners) this.bindAuthority();
    lease[bindAccount](this.accountingAuthority);
    this.owners?.bind(lease, restored);
  }

  closeExpiredUnreconciled(now: number) {
    this.owners?.closeExpiredUnreconciled(now);
    for (const lease of this.restoredScopeLeases.values()) lease.closeExpiredUnreconciled(now);
  }

  /** A claim can lower a shared ceiling even if no new reservation follows.
   * Use the same row as holds, payments and transfers, including for waiting siblings. */
  async claimBudget(runId: string, terms: readonly PersistedBudgetScopeCap[] | { readonly client: PersistedBudgetScopeCap },
    binding?: { writerEpoch: number; expectedVersion: number }): Promise<JournalTransactionOperation | undefined> {
    const root = "client" in terms ? terms.client.scopeId : terms[0]!.scopeId;
    const id = rootBudgetCoordStreamId(root);
    const row = await this.ensureCoordStream(id, !binding);
    const doc = readRootState(row.coordinationState) ?? createEmptyRootCoordDoc(root);
    if (activeScopes(doc, runId).promotion) return;
    let next: RootBudgetCoordDoc;
    if ("client" in terms) {
      const run = doc.runs[runId] ?? { runId, childRunIds: [], lineageScopes: [] };
      if (!narrowsBudget(run.clientCap, terms.client)) return;
      const clientCap = tightenScope(run.clientCap, terms.client);
      next = { ...doc, runs: { ...doc.runs, [runId]: { ...run, clientCap } } };
    } else {
      if (!terms.some(s => narrowsBudget(doc.scopeCaps[s.scopeId], s))) return;
      const scopeCaps = dictionary(doc.scopeCaps);
      for (const scope of terms) scopeCaps[scope.scopeId] = tightenScope(scopeCaps[scope.scopeId], scope);
      next = { ...doc, scopeCaps };
    }
    const operation = coordinationWrite(id, row, { ...next });
    if (!binding) return operation;
    await this.journal.append(operation.runId, row.version, row.writerEpoch, [
      { kind: "coordination_state", doc: { ...next }, requireActive: { runId, ...binding } },
    ]);
  }

  get accountingAuthority(): object { return this.owners ?? journalResources(this.journal); }

  async headroom(rootId: string, runId: string, lease?: BudgetLease) {
    const row = await this.ensureCoordStream(rootBudgetCoordStreamId(rootId), true);
    return sharedHeadroom(row.coordinationState, runId, "admission", undefined, lease);
  }

  async isHardBudgetExceeded(rootId: string, runId: string, lease?: BudgetLease) {
    const row = await this.ensureCoordStream(rootBudgetCoordStreamId(rootId), true);
    return sharedBudgetExceeded(row.coordinationState, runId, "settlement", undefined, lease);
  }

  /** Evicts cached scope/root leases belonging to closed runs beyond `maxRetainedClosedRuns`. */
  evictClosedRun(runId: string, isRunStillReferenced?: (id: string) => boolean): void {
    for (const [scopeKey, owners] of [...this.scopeOwnerRunIds.entries()]) {
      owners.delete(runId);
      const anyAlive = [...owners].some((id) => isRunStillReferenced?.(id) ?? false);
      if (owners.size === 0 || !anyAlive) {
        this.scopeOwnerRunIds.delete(scopeKey);
        this.restoredScopeLeases.delete(scopeKey);
      }
    }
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
    readOnly = false,
  ): Promise<{
    readonly version: number;
    readonly writerEpoch: number;
    readonly coordinationState?: Readonly<Record<string, unknown>>;
  }> {
    const address = { coordinationId: streamId };
    let snap = await this.journal.snapshot(address);
    if (!snap) {
      if (readOnly) return { version: -1, writerEpoch: this.owners?.creationEpoch(streamId) ?? 1,
        coordinationState: this.owners?.dormant(streamId) as unknown as Readonly<Record<string, unknown>> | undefined };
      const opened = await this.journal.openRun({
        runId: address, inputId: `coord-open:${streamId}`, payloadDigest: "coord-v1", writerEpoch: 1,
      });
      this.bindAuthority(opened.authorityId);
      snap = await this.journal.snapshot(address);
      if (!snap) return { version: 0, writerEpoch: 1 };
    }
    this.bindAuthority(snap.authorityId);
    let { coordinationState } = snap;
    if (coordinationState === undefined && snap.version > 0) {
      for (const { entry } of await this.journal.read(address, 0)) {
        if (entry.kind === "coordination_state") coordinationState = entry.doc;
      }
    }
    return { version: snap.version, writerEpoch: Math.max(1, snap.writerEpoch), coordinationState };
  }

  /**
   * Reads a lineage snapshot with bounded `[5, 10]ms` transient I/O retry on durable journals.
   * Never swallows persistent I/O errors (fail-closed!), while returning `undefined` cleanly when
   * `mustExist === false` and the run ID does not exist (e.g. synthetic `rootLeaseId` or pre-open child).
   */
  async readLineageSnapshot(
    targetRunId: JournalAddress,
    mustExist = false,
  ): Promise<RunControlSnapshot | undefined> {
    const read = async () => {
      const snap = await this.journal.snapshot(targetRunId);
      if (!snap) return;
      this.bindAuthority(snap.authorityId);
      return typeof targetRunId === "string" && !snap.budgetIntents
        ? (await readRecoveryView(this.journal, targetRunId, snap))?.snapshot
        : projectRunControls(snap);
    };
    if (!this.journal.isDurable) return read();
    const retryDelaysMs = [5, 10] as const;
    let lastErr: unknown;
    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
      try {
        const snap = await read();
        if (snap) return snap;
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
    account?: RootBudgetCoordDoc,
    transferring?: string,
  ): Promise<Map<string, JournalRunSnapshot>> {
    // A joint reservation owns the exact path. Only outstanding charges, legacy records
    // and the subtree participating in a transfer still need per-run evidence.
    const paid = new Set<string>();
    if (account) {
      for (const run of Object.values(account.runs)) if (run.coordinated) paid.add(run.runId);
      for (const transfer of Object.values(account.promotedByRunId)) {
        if (!transfer.debitScopeIds) paid.delete(transfer.parentRunId);
      }
      for (const attempt of Object.values(account.attempts)) {
        if (attempt.status === "reserved") paid.delete(attempt.runId);
      }
    }
    const seeds = [...seedRunIds];
    if (account) for (const id of Object.keys(account.runs)) if (!paid.has(id)) seeds.push(id);
    const out = new Map<string, JournalRunSnapshot>();
    if (knownSnapshots) {
      for (const [id, snap] of knownSnapshots.entries()) {
        this.bindAuthority(snap.authorityId);
        out.set(id, projectRunControls(snap));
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
    for (const rawSeed of seeds) {
      if (rawSeed === undefined) continue;
      let curId: string | undefined = rawSeed;
      const visitedUp = new Set<string>();
      while (curId !== undefined && !visitedUp.has(curId)) {
        visitedUp.add(curId);
        const snap = await loadSnap(curId, curId !== rawSeed);
        if (!snap) break;
        if (snap.parentRunId === undefined) {
          roots.add(snap.runId);
          break;
        }
        curId = snap.parentRunId;
      }
      if (curId !== undefined && !roots.size) {
        roots.add(rawSeed);
      }
    }

    const queue = [...new Set([...roots, ...out.keys()])];
    const subtree = new Set(transferring === undefined ? [] : [transferring]);
    const walked = new Set<string>();
    for (const id of queue) {
      if (walked.has(id)) continue;
      walked.add(id);
      const snap = await loadSnap(id);
      if (!snap) continue;
      for (const [child, relation] of childMembership(snap.facts)) {
        if (relation === "failed" || walked.has(child)) continue;
        if (subtree.has(id)) subtree.add(child);
        if (subtree.has(child) || !paid.has(child)) queue.push(child);
      }
    }
    return out;
  }

  private mergeLineageSnapshotsIntoCoordDoc(
    prevDoc: RootBudgetCoordDoc,
    snapsById: ReadonlyMap<string, JournalRunSnapshot>,
    debits?: Map<string, Debit[]>,
    consulted?: Map<string, JournalRunSnapshot | undefined>,
  ): {
    readonly doc: RootBudgetCoordDoc;
  } {
    const scopeCaps: Record<string, PersistedBudgetScopeCap> = dictionary(prevDoc.scopeCaps);
    const registerCap = (cap: PersistedBudgetScopeCap): void => {
      scopeCaps[cap.scopeId] = tightenScope(scopeCaps[cap.scopeId], cap);
    };

    const runs: Record<string, CoordRunTopologyRecord> = dictionary(prevDoc.runs);
    const rootId = prevDoc.rootLeaseId;
    const belongs = (s: JournalRunSnapshot | undefined) => s !== undefined && (
      s.persistedSpec?.budgetSpec?.rootLeaseId === rootId || runs[s.runId] !== undefined ||
      (transferLeaseId(s.runId) === rootId && s.facts.some(f => f.type === "subrun_promoted_to_background") &&
        (s.persistedSpec?.budgetSpec?.rootLeaseId === undefined || s.persistedSpec.budgetSpec.externalAuthorityRequired)));
    for (const snap of snapsById.values()) {
      const bs = snap.persistedSpec?.budgetSpec;
      if (!belongs(snap) && snapsById.size > 1) {
        // Check if ancestor belongs to root
        let anc = snap.parentRunId;
        let connected = false;
        const seen = new Set<string>();
        while (anc !== undefined && !seen.has(anc)) {
          seen.add(anc);
          const aSnap = snapsById.get(anc);
          if (belongs(aSnap) || runs[anc] !== undefined) {
            connected = true;
            break;
          }
          anc = aSnap?.parentRunId;
        }
        if (!connected) continue;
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
        snap.parentRunId === undefined &&
        childIds.size === 0 &&
        bs.lineageScopes?.length === 1 &&
        bs.lineageScopes[0]?.scopeId === bs.rootLeaseId &&
        !snap.facts.some((fact) => fact.type === "subrun_promoted_to_background");
      let original: PersistedBudgetScopeCap | undefined;
      if (bs && snap.parentRunId !== undefined && bs.lineageScopes?.[0]?.hardBudget === undefined) {
        // Before modes were persisted per layer only the opening of the original
        // root could distinguish its soft reference from a real account ceiling.
        let ancestor = snapsById.get(snap.parentRunId);
        const seen = new Set<string>();
        while (ancestor?.parentRunId !== undefined && !seen.has(ancestor.runId)) {
          seen.add(ancestor.runId);
          ancestor = snapsById.get(ancestor.parentRunId);
        }
        const root = ancestor?.parentRunId === undefined && ancestor?.persistedSpec?.budgetSpec;
        if (root && (root.lineageScopes?.length ?? 1) === 1) original = recordedBudgetScopes(root)[0];
      }
      const transfer = bs?.scopeKeyVersion === 2 ? undefined :
        legacyTransfer(snap.parentRunId, bs?.lineageScopes?.[1]?.scopeId, id => {
          const a = snapsById.get(id);
          return a && { parentRunId: a.parentRunId, promoted: a.facts.some(f => f.type === "subrun_promoted_to_background") };
        });
      const scopes = reboundRoot ? [budgetScope(rootId, false)]
        : bs ? recordedBudgetScopes(bs, snap.parentRunId !== undefined ? snap.runId : undefined, original, transfer)
        : runs[snap.runId]?.lineageScopes ?? [];
      for (const scope of scopes) registerCap(scope);
      const previous = runs[snap.runId]?.clientCap;
      const client = bs?.externalRoot;
      const clientCap = client ? tightenScope(previous, budgetScope(rootId, client.hardBudget,
        client.maxTotalTokens, client.maxCostMicros)) : previous;
      runs[snap.runId] = {
        runId: snap.runId,
        ...(clientCap && { clientCap }),
        ...(runs[snap.runId]?.coordinated && { coordinated: true }),
        ...(snap.parentRunId !== undefined ? { parentRunId: snap.parentRunId } : {}),
        lineageScopes: scopes,
        childRunIds: [...childIds],
      };
    }

    const promotedByRunId: Record<string, CoordPromotedRunRecord> = dictionary(prevDoc.promotedByRunId);
    const pathOf = (id: string) => {
      const r = runs[id]!;
      return r.lineageScopes.length ? r.lineageScopes.map(s => s.scopeId) :
        [rootId, ...(r.parentRunId !== undefined ? [childScopeId(rootId, rootId, runLeaseId(id))] : [])];
    };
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
      const preLineageIds = pathOf(snap.runId);
      const debitScopeIds = promotedByRunId[snap.runId]?.debitScopeIds;
      const ownScopeId = promotedScopeId(rootId, snap);
      registerCap(transferredScope(ownScopeId, prom));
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
        ...(debitScopeIds && { debitScopeIds }),
      };
    }

    const topology = { rootLeaseId: rootId, runs, promotedByRunId };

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

    const beforeCut = transferOrder(snapsById, consulted);
    if (debits) for (const promotion of Object.values(promotedByRunId)) {
      if (snapsById.has(promotion.parentRunId)) continue;
      for (const scope of promotion.debitScopeIds ?? []) {
        const group = debits.get(scope) ?? [];
        group.push(promotion);
        debits.set(scope, group);
      }
    }
    for (const snap of snapsById.values()) {
      const run = runs[snap.runId];
      if (!run) continue;
      const original = pathOf(run.runId);
      for (const f of snap.facts) {
        if (f.type !== "subrun_detached_from_parent") continue;
        const recorded = recordedTransferSet.has(f.transferId);
        if (recorded && !debits) continue;
        let targetScopeIds: readonly string[];
        try {
          targetScopeIds = f.debitScopeIds ?? payingScopes(f, snap, snapsById, beforeCut, original, pathOf);
        } catch (error) {
          // A legacy cross-run cut can lack order evidence. Its committed scope totals survive.
          if (recorded && error instanceof HistoricalTransferOrderError) continue;
          throw error;
        }
        if (debits) {
          for (const sid of targetScopeIds) {
            const group = debits.get(sid) ?? [];
            group.push(f);
            debits.set(sid, group);
          }
        }
        if (recorded) continue;
        recordedTransferSet.add(f.transferId);
        const tok = Math.max(0, Math.floor(f.transferredTokens ?? 0));
        const cost = Math.max(0, Math.floor(f.transferredCostMicros ?? 0));
        const prevRunOut = detachedOutByRunId[snap.runId] ?? { tokens: 0, costMicros: 0 };
        detachedOutByRunId[snap.runId] = {
          tokens: prevRunOut.tokens + tok,
          costMicros: prevRunOut.costMicros + cost,
        };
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
        // External pending is written before scope arbitration. Only the coordination
        // transaction proves admission, including when another writer merges this run.
        if (bi.status === "pending" && (bi.undelivered || snap.persistedSpec?.budgetSpec?.externalAuthorityRequired)) continue;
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
        const resCost = bi.reservedCostMicros === undefined ? existing?.reservedCostMicros :
          Math.max(existing?.reservedCostMicros ?? 0, Math.ceil(bi.reservedCostMicros));
        if (existing?.status === "settled" || existing?.status === "released") continue;
        const deadline = existing?.reconcileDeadlineMs ?? bi.reconcileDeadlineMs;
        // Only reconstruct a path when the original reservation is unavailable.
        const computedScopes = existing?.scopeIds ?? activeScopes(topology, snap.runId, bi.attemptId).scopes;
        attempts[bi.attemptId] = {
          attemptId: bi.attemptId,
          runId: snap.runId,
          ...(existing?.writerEpoch !== undefined && { writerEpoch: existing.writerEpoch }),
          scopeIds: computedScopes,
          reservedTokens: resTok,
          ...(resCost !== undefined && { reservedCostMicros: resCost }),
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
          ...(deadline !== undefined && { reconcileDeadlineMs: deadline }),
          ...(bi.usageUnknown && { usageUnknown: true }),
          status: nextStatus,
          updatedAtMs: existing?.updatedAtMs ?? Date.now(),
        };
      }
    }


    return {
      doc: {
        ...(prevDoc.retiredByScopeId && { retiredByScopeId: prevDoc.retiredByScopeId }),
        schemaVersion: 2,
        rootLeaseId: prevDoc.rootLeaseId,
        scopeCaps,
        runs,
        promotedByRunId,
        detachedOutByScopeId,
        detachedOutByRunId,
        recordedTransferIds: [...recordedTransferSet],
        attempts,
      },
    };
  }

  async reserveSharedRootBudget(input: {
    readonly localLease?: InMemoryBudgetLease;
    readonly reservation?: {
      readonly channel: RunCommitChannel;
      readonly request: BudgetReservationRequest;
      readonly rebind?: () => Promise<InMemoryBudgetLease>;
    };
    readonly rootLeaseId: string;
    readonly runId: string;
    readonly writerEpoch?: number;
    readonly attemptId: string;
    readonly reservedTokens: number;
    readonly reservedCostMicros?: number;
    readonly tokenUpperBoundKnown?: boolean;
    readonly localDenial?: BudgetReservationReceipt["reason"];
    readonly external?: boolean;
    readonly recheck?: boolean;
    /** Single-root callers without a lineage. */
    readonly hardBudget?: boolean;
    readonly rootMaxTotalTokens?: number;
    readonly rootMaxCostMicros?: number;
    readonly lineageScopes?: readonly PersistedBudgetScopeCap[];
  }): Promise<BudgetReservationReceipt> {
    const streamId = rootBudgetCoordStreamId(input.rootLeaseId);
    const guard = input.writerEpoch !== undefined;
    const denied = { granted: false, reason: "budget_exceeded", reservedTokens: 0, reservedCostMicros: 0 } as const;
    const neededTokens = Math.max(0, Math.ceil(input.reservedTokens));
    const neededCost = input.reservedCostMicros === undefined ? undefined : Math.ceil(input.reservedCostMicros);
    let local = input.localLease;
    let declared = input.lineageScopes?.length ? input.lineageScopes :
      [budgetScope(input.rootLeaseId, input.hardBudget === true, input.rootMaxTotalTokens, input.rootMaxCostMicros)];

    for (let cas = 0; cas < MAX_COORD_CAS_ATTEMPTS; cas++) {
      // The run identifies the memory ledger even when a retired root has no coordination row.
      const active = guard ? await this.readLineageSnapshot(input.runId) : undefined;
      if (guard && (!active || active.closed || active.writerEpoch !== (input.reservation?.channel.writerEpoch ?? input.writerEpoch) ||
          (!this.journal.isDurable && active.persistedSpec?.budgetSpec?.rootLeaseId !== input.rootLeaseId))) return denied;
      const coordSnap = await this.ensureCoordStream(streamId, guard);
      const rawDoc = readRootState(coordSnap.coordinationState) ??
        createEmptyRootCoordDoc(input.rootLeaseId);
      const current = active && new Map([[input.runId, active]]);
      // External scopes cannot migrate. Their accepted path and prior atomic holds
      // are complete even after a finished descendant's details were compacted.
      const snaps = input.external && current ? current : await this.collectConnectedLineageSnapshots(
        [input.runId], current, rawDoc,
      );
      const { doc } = this.mergeLineageSnapshotsIntoCoordDoc(rawDoc, snaps);
      const existing = doc.attempts[input.attemptId];
      if (guard && existing && (existing.runId !== input.runId || existing.writerEpoch !== input.writerEpoch)) return denied;
      if (input.recheck) {
        if (existing?.status !== "reserved" || existing.conservativeRetained ||
            existing.reservedTokens > neededTokens || (existing.reservedCostMicros ?? 0) > (neededCost ?? 0)) return denied;
      } else if (existing) {
        if (input.localDenial || existing.status === "released") return denied;
        const original = active?.budgetIntents?.[input.attemptId];
        if (local && original) local.restorePersistedAttempts([original]);
        return existing.status === "settled"
          ? { granted: true, reservedTokens: existing.actualTokens ?? 0,
              reservedCostMicros: attemptDebit(existing).costUnknown ? undefined : existing.actualCostMicros }
          : { granted: true, reservedTokens: existing.reservedTokens, reservedCostMicros: existing.reservedCostMicros };
      }

      // Scope membership comes from the committed lineage. Only hard declarations
      // add ceilings. A softer alias must still pay every applicable existing cap.
      const caps = dictionary(doc.scopeCaps);
      const run = doc.runs[input.runId];
      const { scopes, promotion } = activeScopes(doc, input.runId);
      // A promotion can win the CAS between metering and reservation. Rebind
      // before applying limits or touching the old account, even on a retry.
      if (local && promotion && !declared.some(s => s.scopeId === promotion.ownScopeId)) {
        if (!input.reservation?.rebind) return denied;
        local = await input.reservation.rebind();
        declared = local.getLineageScopes();
        if (declared[0]?.scopeId !== input.rootLeaseId) return denied;
        if (!declared.some(s => s.scopeId === promotion.ownScopeId)) continue;
      }
      const paying = new Set(scopes);
      for (const s of declared) {
        if (run?.lineageScopes.length && !paying.has(s.scopeId)) continue;
        paying.add(s.scopeId);
        caps[s.scopeId] = tightenScope(caps[s.scopeId], s);
      }
      // The unused slice may have moved while a native direction was
      // waiting. Never move the original charge to finance a later send.
      if (input.recheck && existing && (existing.scopeIds.length !== paying.size ||
          existing.scopeIds.some(id => !paying.has(id)))) return denied;
      const authority = this.accountingAuthority;
      accountEntries(authority, rawDoc, paying);
      const { charged } = accountUsage(doc, paying, undefined, input.attemptId);
      let reason = input.localDenial;
      for (const sid of paying) {
        const cap = scopeCeiling(doc, sid, input.runId, local, caps[sid]);
        if (!cap || reason || (cap.hardBudget !== true &&
            cap.maxTotalTokens === undefined && cap.maxCostMicros === undefined)) continue;
        const { tokens, cost } = charged(sid, local, authority);
        if (input.tokenUpperBoundKnown === false || !Number.isSafeInteger(neededTokens)) reason = "budget_exceeded";
        else if (cap.maxCostMicros !== undefined &&
          (neededCost === undefined || !Number.isSafeInteger(neededCost) || neededCost < 0 || !Number.isFinite(cost))) {
          reason = "cost_upper_bound_unverifiable";
        } else if ((cap.maxTotalTokens !== undefined && tokens + neededTokens > cap.maxTotalTokens) ||
          (cap.maxCostMicros !== undefined && cost + neededCost! > cap.maxCostMicros)) reason = "budget_exceeded";
      }

      if (!reason && existing && existing.reservedTokens === neededTokens && existing.reservedCostMicros === neededCost) {
        return { granted: true, reservedTokens: neededTokens, reservedCostMicros: neededCost };
      }

      // A rejected first attempt can still bind a tighter account. Commit just
      // that change under the same version guard, without fabricating a payment.
      if (reason && ![...paying].some(id => caps[id] && narrowsBudget(rawDoc.scopeCaps[id], caps[id]!)))
        return { ...denied, reason };
      const nextDoc: RootBudgetCoordDoc = {
        ...doc,
        scopeCaps: caps,
        runs: reason ? doc.runs : {
          ...doc.runs,
          [input.runId]: {
            runId: input.runId,
            ...((guard || run?.coordinated) && { coordinated: true }),
            ...(run?.parentRunId !== undefined && { parentRunId: run.parentRunId }),
            ...(run?.clientCap && { clientCap: run.clientCap }),
            lineageScopes: run?.lineageScopes.length ? run.lineageScopes : declared,
            childRunIds: run?.childRunIds ?? [],
          },
        },
        attempts: reason ? doc.attempts : {
          ...doc.attempts,
          [input.attemptId]: {
            attemptId: input.attemptId,
            runId: input.runId,
            ...(guard && { writerEpoch: input.writerEpoch }),
            scopeIds: [...paying],
            reservedTokens: neededTokens,
            ...(neededCost !== undefined && { reservedCostMicros: neededCost }),
            status: "reserved",
            updatedAtMs: Date.now(),
          },
        },
      };

      try {
        const requireActive = active
          ? { runId: input.runId, expectedVersion: active.version, writerEpoch: active.writerEpoch } : undefined;
        const multi = this.journal.commitMultiRun;
        const entries: JournalRecord["entry"][] = [{
          kind: "coordination_state", doc: { ...nextDoc }, ...(requireActive && { requireActive }),
        }];
        if (requireActive && multi) {
          const { request, channel } = input.reservation ?? {};
          const pending: JournalRecord["entry"][] = !reason && request ? [{
            kind: "budget_intent", status: "pending", undelivered: true,
            attemptId: input.attemptId, writerEpoch: input.writerEpoch,
            estimatedInputTokens: request.estimatedInputTokens, effectiveMaxOutputTokens: request.effectiveMaxOutputTokens,
            reservedTokens: neededTokens, ...(neededCost !== undefined && { reservedCostMicros: neededCost }),
          }] : [];
          const commit = () => multi.call(this.journal, [
            { ...requireActive, entries: pending },
            { runId: { coordinationId: streamId }, expectedVersion: coordSnap.version, writerEpoch: coordSnap.writerEpoch,
              ...(coordSnap.version === -1 && { create: { inputId: `coord-open:${streamId}`, payloadDigest: "coord-v1" } }), entries },
          ]);
          if (!channel || !pending.length) await commit();
          else {
            const finish = local?.[submitting](authority, input.attemptId, neededTokens, neededCost);
            try {
              await channel.runSerialized(async () => {
                try { await commit(); }
                catch (error) {
                  if (error instanceof VersionConflictError || error instanceof StaleWriterEpochError) throw error;
                  const snapshot = await this.readLineageSnapshot(input.runId, true);
                  const hold = snapshot?.budgetIntents?.[input.attemptId];
                  if (snapshot?.writerEpoch !== channel.writerEpoch || !hold?.undelivered ||
                      hold.writerEpoch !== input.writerEpoch || hold.firstVersion !== requireActive.expectedVersion + 1) throw error;
                }
                // A simultaneous command must still pass through normal control reconciliation.
                if (channel.version === requireActive.expectedVersion) channel.syncExternalCommit(channel.version + 1, []);
              });
              finish?.(true);
            } catch (error) {
              finish?.(false);
              throw error;
            }
          }
        } else {
          if (coordSnap.version === -1) {
            // Only open after validating the run. Re-read any restored balance before spending.
            await this.ensureCoordStream(streamId);
            continue;
          }
          await this.journal.append({ coordinationId: streamId }, coordSnap.version, coordSnap.writerEpoch, entries);
        }
        if (reason) return { ...denied, reason };
        if (!local) accountEntries(authority, nextDoc, paying, { attemptId: input.attemptId, direct: true });
        return {
          granted: true,
          reservedTokens: neededTokens,
          reservedCostMicros: neededCost,
        };
      } catch (err) {
        if (guard && err instanceof StaleWriterEpochError && err.runId === input.runId) return denied;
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
    readonly outcome?: JournalTransactionOperation;
    readonly inFlight?: boolean;
    readonly quotedCostMicros?: number;
    readonly rootLeaseId: string;
    readonly attemptId: string;
    readonly actualTokens?: number;
    readonly actualCostMicros?: number;
    readonly conservativeRetained?: boolean;
    readonly reconcileDeadlineMs?: number;
  }): Promise<void> {
    const streamId = rootBudgetCoordStreamId(input.rootLeaseId);
    for (let cas = 0; cas < MAX_COORD_CAS_ATTEMPTS; cas++) {
      const coordSnap = await this.ensureCoordStream(streamId, true);
      const doc = readRootState(coordSnap.coordinationState);
      const existing = doc?.attempts[input.attemptId];
      if (!doc || !existing || existing.status !== "reserved") {
        if (input.outcome) throw new Error("Missing active shared reservation at model settlement.");
        return;
      }
      const deadline = existing.reconcileDeadlineMs ?? input.reconcileDeadlineMs ??
        (existing.conservativeRetained ? undefined : Date.now() + DEFAULT_RECONCILE_WINDOW_MS);
      const nextEntry: CoordBudgetAttemptEntry = input.inFlight || input.conservativeRetained
        ? {
            ...existing,
            ...retainedAmounts(existing, { tokens: input.actualTokens ?? 0, costMicros: input.actualCostMicros }, input.quotedCostMicros),
            ...(!input.inFlight && { conservativeRetained: true, reconcileDeadlineMs: deadline }),
            updatedAtMs: Date.now(),
          }
        : {
            ...existing,
            conservativeRetained: false,
            actualTokens: Math.max(0, Math.ceil(input.actualTokens ?? 0)),
            ...(input.actualCostMicros !== undefined && { actualCostMicros: Math.max(0, Math.ceil(input.actualCostMicros)) }),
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
        const update = coordinationWrite(streamId, coordSnap, { ...nextDoc });
        if (input.outcome) await this.journal.commitMultiRun!([input.outcome, update]);
        else await this.journal.append(update.runId, update.expectedVersion, update.writerEpoch, update.entries);
        accountEntries(this.accountingAuthority, nextDoc, nextEntry.scopeIds, input);
        return;
      } catch (err) {
        if (input.outcome && err instanceof VersionConflictError && err.runId === input.outcome.runId) throw err;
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
      const coordSnap = await this.ensureCoordStream(streamId, !this.journal.isDurable);
      const doc =
        readRootState(coordSnap.coordinationState) ??
        createEmptyRootCoordDoc(input.rootLeaseId);
      const existing = doc.attempts[input.attemptId];
      if (!existing && !this.journal.isDurable) return;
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
            ...(existing?.writerEpoch !== undefined && { writerEpoch: existing.writerEpoch }),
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
        if (existing) accountEntries(this.accountingAuthority, nextDoc, existing.scopeIds, input);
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
    return (await this.readRootBudget(rootLeaseId, knownRunId)).records;
  }

  private async readRootBudget(rootLeaseId: string, knownRunId?: string) {
    const streamId = rootBudgetCoordStreamId(rootLeaseId);
    const coordSnap = await this.ensureCoordStream(streamId, true);
    const rawDoc =
      readRootState(coordSnap.coordinationState) ??
      createEmptyRootCoordDoc(rootLeaseId);
    const snaps = await this.collectConnectedLineageSnapshots([knownRunId], undefined, rawDoc);
    const debits = new Map<string, Debit[]>();
    const { doc } = this.mergeLineageSnapshotsIntoCoordDoc(rawDoc, snaps, debits);

    const byRun = new Map<
      string | undefined,
      {
        readonly intents: PersistedBudgetIntentRecord[];
        readonly attemptScopeIds: Record<string, readonly string[]>;
      }
    >();

    for (const att of Object.values(doc.attempts)) {
      const { promotion } = activeScopes(doc, att.runId);
      if (promotion?.ownScopeId === rootLeaseId && promotion.preDetachAttemptIds.includes(att.attemptId)) continue;
      const runKey = att.runId;
      let bucket = byRun.get(runKey);
      if (!bucket) {
        bucket = { intents: [], attemptScopeIds: {} };
        byRun.set(runKey, bucket);
      }
      bucket.intents.push({
        attemptId: att.attemptId,
        ...(snaps.get(att.runId)?.budgetIntents?.[att.attemptId]?.undelivered && { undelivered: true }),
        estimatedInputTokens: att.reservedTokens,
        effectiveMaxOutputTokens: 0,
        reservedTokens: att.reservedTokens,
        ...(att.reservedCostMicros !== undefined && { reservedCostMicros: att.reservedCostMicros }),
        ...(att.actualTokens !== undefined ? { actualTokens: att.actualTokens } : {}),
        ...(att.actualCostMicros !== undefined
          ? { actualCostMicros: att.actualCostMicros }
          : {}),
        ...(att.conservativeRetained ? { conservativeSettled: true } : {}),
        ...(att.reconcileDeadlineMs !== undefined && { reconcileDeadlineMs: att.reconcileDeadlineMs }),
        ...(att.usageUnknown && { usageUnknown: true }),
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
    const restore = (lease: InMemoryBudgetLease, scopeId: string) => {
      this.bindMemoryLease(lease);
      const total = doc.detachedOutByScopeId[scopeId];
      if (!total) return;
      // Mark the actual bilateral transfer IDs first. A later retry of the same
      // transfer must not debit this lease again, including at an ancestor.
      for (const f of debits.get(scopeId) ?? []) {
        lease.applyPersistedTransferOut(f.transferredTokens, f.transferredCostMicros, f.transferId);
      }
      const paid = lease.getTransferredOutTotals();
      const tokens = Math.max(0, total.tokens - paid.tokens);
      const cost = Math.max(0, total.costMicros - paid.costMicros);
      if (tokens || cost) lease.applyPersistedTransferOut(tokens, cost);
    };
    const records = deepCloneAndFreeze(out);
    const owners = this.owners;
    return {
      scopeCaps: doc.scopeCaps,
      clientCap: knownRunId !== undefined && doc.runs[knownRunId]?.clientCap
        ? scopeCeiling(doc, rootLeaseId, knownRunId) : undefined,
      transferred: new Set(Object.values(doc.promotedByRunId).map(p => p.ownScopeId)),
      path: knownRunId !== undefined && doc.runs[knownRunId]
        ? activeScopes(doc, knownRunId).scopes.map(scopeId => doc.scopeCaps[scopeId] ?? budgetScope(scopeId, false))
        : undefined,
      get records() {
        const retained = owners?.retained(streamId, coordSnap.version, rawDoc);
        return retained ? records.filter(record => retained(record.runId)) : records;
      },
      restore,
    };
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
      ...(input.childRunId !== undefined ? { childRunId: input.childRunId } : {}),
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
    await this.readTransferIndex(input);
  }

  private async readTransferIndex(input: Pick<TransferCoordDoc,
    "transferId" | "parentRunId" | "childRunId" | "controllerId" | "requestDigest">) {
    const snap = await this.ensureCoordStream(transferCoordStreamId(input.transferId), true);
    const tx = snap.coordinationState;
    if (tx && (tx.transferId !== input.transferId || tx.parentRunId !== input.parentRunId ||
        tx.childRunId !== input.childRunId || tx.controllerId !== input.controllerId || tx.requestDigest !== input.requestDigest)) {
      throw new IdempotencyConflictError(input.transferId, "The transfer ID already belongs to a different request.");
    }
    return snap;
  }

  /**
   * Prepares exact `O(关联节点数)` headroom + atomic `commitMultiRun` ops for `detachSubRun`:
   *   - Validates global `transferId` uniqueness via `__coord__:transfer:<transferId>`;
   *   - Reconciles `__coord__:root:<rootLeaseId>` and returns an atomic CAS op on that stream so
   *     any concurrent sibling reservation conflicts at `commitMultiRun` and retries cleanly!
   */
  async prepareDetachCoordination(input: {
    readonly backgroundLimits?: import("./contracts.js").DetachSubRunRequest["backgroundLimits"];
    readonly rootLeaseId?: string;
    readonly parentLease?: InMemoryBudgetLease;
    readonly childLease?: InMemoryBudgetLease;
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
    readonly preDetachAttemptIds: readonly string[];
    readonly debitScopeIds?: readonly string[];
    readonly preDetachTransferIds: readonly string[];
    readonly foregroundAncestors: readonly JournalRunSnapshot[];
    readonly budgetReadGuards: readonly {runId:string; expectedVersion:number; writerEpoch:number; entries:readonly JournalRecord["entry"][]}[];
    readonly allocation: ReturnType<typeof previewBudgetTransfer>;
    readonly operations: readonly JournalTransactionOperation[];
  }> {
    const { transferId, childRunId, requestDigest } = input;
    const tx = transferId !== undefined && childRunId !== undefined && requestDigest !== undefined
      ? { schemaVersion: 1 as const, transferId, parentRunId: input.parentRunId, childRunId,
          controllerId: input.controllerId ?? "", requestDigest } : undefined;
    const transfer = tx && await this.readTransferIndex(tx);
    const transferOps = ({ transferredTokens, transferredCostMicros }: Pick<TransferCoordDoc,
      "transferredTokens" | "transferredCostMicros">): JournalTransactionOperation[] => {
      if (!tx || !transfer || transfer.coordinationState) return [];
      const doc = { ...tx, ...(transferredTokens !== undefined && { transferredTokens }),
        ...(transferredCostMicros !== undefined && { transferredCostMicros }) };
      return [coordinationWrite(transferCoordStreamId(tx.transferId), transfer, doc)];
    };

    const parent = input.knownSnapshots?.get(input.parentRunId) ?? await this.readLineageSnapshot(input.parentRunId);
    const effectiveRootId = input.rootLeaseId ?? parent?.persistedSpec?.budgetSpec?.rootLeaseId;
    const rStreamId = effectiveRootId === undefined ? undefined : rootBudgetCoordStreamId(effectiveRootId);
    const rCoordSnap = rStreamId === undefined ? undefined : await this.ensureCoordStream(rStreamId, true);
    const rawDoc = effectiveRootId === undefined ? undefined :
      readRootState(rCoordSnap?.coordinationState) ?? createEmptyRootCoordDoc(effectiveRootId);
    const known = new Map(input.knownSnapshots);
    if (parent) known.set(input.parentRunId, parent);
    const snaps = await this.collectConnectedLineageSnapshots(
      [input.parentRunId, input.childRunId],
      known, rawDoc, input.childRunId,
    );

    const parentSnap = snaps.get(input.parentRunId);
    const childSnap = input.childRunId !== undefined ? snaps.get(input.childRunId) : undefined;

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
    // The same version guards protect the transfer of authority and of funds.
    const foregroundAncestors = parentSnap
      ? [parentSnap, ...await readForegroundAncestors(parentSnap, id => snaps.get(id))]
      : [];
    for (const node of foregroundAncestors) consulted.set(node.runId, node);
    const completedReadSet = () => {
      const alreadyGuarded = new Set([input.parentRunId,input.childRunId,...foregroundDescendantReadGuards.map(g=>g.runId)]);
      const extra = [...consulted].filter(([id])=>!alreadyGuarded.has(id)).map(([runId,snapshot])=>({
        runId,expectedVersion:snapshot?.version ?? -1,writerEpoch:snapshot?.writerEpoch ?? 0,entries:[] as readonly JournalRecord["entry"][],
      }));
      return [...foregroundDescendantReadGuards, ...extra];
    };
    if (effectiveRootId === undefined || !rawDoc || !rCoordSnap || rStreamId === undefined) {
      // Local non-root-shared slice accounting over connected subtree (`O(关联节点数)`).
      const parentAcc = parentSnap ? computeSubtreeAccountedFromMap(snaps, parentSnap, undefined, undefined,consulted) : { tokens: 0, costMicros: 0 };
      const chargedAttempts = new Set<string>();
      const childAcc = childSnap ? computeSubtreeAccountedFromMap(snaps, childSnap, chargedAttempts, preDetachTransferIds,consulted) : { tokens: 0, costMicros: 0 };
      const pBs = parentSnap?.persistedSpec?.budgetSpec;
      const childTerms = childSnap?.persistedSpec?.budgetSpec;
      const cBs = childTerms?.hardBudget ? childTerms : undefined;
      const parentProm = parentSnap
        ? [...parentSnap.facts]
            .reverse()
            .find(
              (f): f is Extract<FactEvent, { type: "subrun_promoted_to_background" }> =>
                f.type === "subrun_promoted_to_background",
            )
        : undefined;
      const pMaxTok = parentProm ? parentProm.transferredTokens : pBs?.hardBudget ? pBs.maxTotalTokens : undefined;
      const pMaxCost = parentProm ? parentProm.transferredCostMicros : pBs?.hardBudget ? pBs.maxCostMicros : undefined;
      const headroom = {
        remainingTokens: pMaxTok === undefined ? undefined : Math.max(0, pMaxTok - parentAcc.tokens),
        remainingCostMicros: pMaxCost === undefined ? undefined : Math.max(0, pMaxCost - parentAcc.costMicros),
        childRemainingTokens: cBs?.maxTotalTokens === undefined ? undefined : Math.max(0, cBs.maxTotalTokens - childAcc.tokens),
        childRemainingCostMicros: cBs?.maxCostMicros === undefined ? undefined : Math.max(0, cBs.maxCostMicros - childAcc.costMicros),
      };
      const allocation = previewBudgetTransfer(input.backgroundLimits, headroom);
      return {
        headroom, allocation, operations: transferOps(allocation),
        preDetachAttemptIds: [...chargedAttempts],
        preDetachTransferIds: [...preDetachTransferIds],
        foregroundAncestors, budgetReadGuards: completedReadSet(),
      };
    }

    const debits = new Map<string, Debit[]>();
    const { doc } = this.mergeLineageSnapshotsIntoCoordDoc(rawDoc, snaps, debits, consulted);
    const { promotion, scopes } = activeScopes(doc, input.parentRunId);
    const parentScopeIds = new Set(scopes);
    // Promoted branches have already been debited from the original root.
    if (promotion && promotion.ownScopeId !== effectiveRootId) parentScopeIds.delete(effectiveRootId);

    const authority = this.accountingAuthority;
    const { charged, extraPreDetachIds } = accountUsage(doc, parentScopeIds, subtreeRunIds);
    let remainingTokens: number | undefined;
    let remainingCostMicros: number | undefined;
    for (const sid of parentScopeIds) {
      const cap = scopeCeiling(doc, sid, input.parentRunId, input.parentLease);
      if (!cap) continue;
      const used = charged(sid, input.parentLease, authority);
      if (cap.maxTotalTokens !== undefined) {
        remainingTokens = minDefined(remainingTokens, Math.max(0, cap.maxTotalTokens - used.tokens));
      }
      if (cap.maxCostMicros !== undefined) {
        remainingCostMicros = minDefined(remainingCostMicros, Math.max(0, cap.maxCostMicros - used.cost));
      }
    }

    let childRemainingTokens: number | undefined;
    let childRemainingCostMicros: number | undefined;
    const childSid = input.childRunId === undefined ? undefined : (doc.runs[input.childRunId]
      ? activeScopes(doc, input.childRunId).scopes.at(-1)
      : childScopeId(effectiveRootId, [...parentScopeIds].at(-1)!, runLeaseId(input.childRunId)));
    // The same merged account supplies both the charge and the historical transfer cut.
    if (childSid) for (const debit of debits.get(childSid) ?? []) {
      if (debit.transferredTokens || debit.transferredCostMicros) preDetachTransferIds.add(debit.transferId);
    }
    for (const rid of subtreeRunIds) {
      for (const attId of Object.keys(snaps.get(rid)?.budgetIntents ?? {})) {
        extraPreDetachIds.add(attId);
      }
    }
    if (childSid) {
      const childCap = scopeCeiling(doc, childSid, input.childRunId!, input.childLease);
      const childUsed = charged(childSid, input.childLease, authority);
      if (childCap?.maxTotalTokens !== undefined) {
        childRemainingTokens = Math.max(0, childCap.maxTotalTokens - childUsed.tokens);
      }
      if (childCap?.maxCostMicros !== undefined) {
        childRemainingCostMicros = Math.max(0, childCap.maxCostMicros - childUsed.cost);
      }
    }

    const preDetachAttemptIds = [...extraPreDetachIds];
    const headroom = { remainingTokens, remainingCostMicros, childRemainingTokens, childRemainingCostMicros };
    const finalTransfer = previewBudgetTransfer(input.backgroundLimits, headroom);
    const ops = transferOps(finalTransfer);
    if (input.transferId !== undefined && input.childRunId !== undefined) {
      const tok = Math.max(0, Math.floor(finalTransfer.transferredTokens ?? 0));
      const cost = Math.max(0, Math.floor(finalTransfer.transferredCostMicros ?? 0));
      const nextOutByScope = dictionary(doc.detachedOutByScopeId);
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
      const ownScopeId = detachedScopeId(effectiveRootId, transferLeaseId(input.childRunId));
      const preLineageIds =
        doc.runs[input.childRunId]?.lineageScopes.map((s) => s.scopeId) ?? [
          ...parentScopeIds,
          childSid!,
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
          preDetachAttemptIds,
          preDetachLineageScopeIds: preLineageIds,
          debitScopeIds: [...parentScopeIds],
        },
      };
      const nextScopeCaps = {
        ...doc.scopeCaps,
        [ownScopeId]: tightenScope(doc.scopeCaps[ownScopeId], transferredScope(ownScopeId, finalTransfer)),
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
      ops.push(coordinationWrite(rStreamId, rCoordSnap, { ...nextCoordDoc }));
    }

    return {
      headroom, allocation: finalTransfer, operations: ops, debitScopeIds: [...parentScopeIds],
      preDetachAttemptIds, preDetachTransferIds: [...preDetachTransferIds],
      foregroundAncestors, budgetReadGuards: completedReadSet(),
    };
  }

  /** Validate the attachment and its foreground ancestors at one cut before using another run's controls or budget. */
  async readCommittedLineage(initial: JournalRunSnapshot): Promise<{ snap: RunControlSnapshot; ancestors: RunControlSnapshot[] }> {
    this.bindAuthority(initial.authorityId);
    let snap = projectRunControls(initial);
    for (let attempt = 0; ; attempt++) {
      if (snap.closed || snap.parentRunId === undefined) return { snap, ancestors: [] };
      const ancestors = await readForegroundAncestors(snap, id => this.readLineageSnapshot(id, true));
      if (!ancestors.length) return { snap, ancestors };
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
    readonly externalPayer?: BudgetLease;
  }, checked?: Awaited<ReturnType<SharedBudgetLineageCoordinator["readCommittedLineage"]>>): Promise<{
    readonly budgetLease: BudgetLease;
    readonly promotedFact?: Extract<FactEvent, { type: "subrun_promoted_to_background" }>;
    readonly enclosingTransferId?: string;
  }> {
    const { runId } = input;
    const { snap, ancestors } = checked?.snap === input.snap ? checked : await this.readCommittedLineage(input.snap);
    const persistedBudgetSpec: PersistedBudgetSpec | undefined = snap.persistedSpec?.budgetSpec;
    const owner = [snap, ...ancestors].find(node => node.facts.some(f => f.type === "subrun_promoted_to_background"));
    const promotion = owner?.facts.findLast(f => f.type === "subrun_promoted_to_background");
    const promotedFact = owner === snap ? promotion : undefined;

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

    const preSetSelf = attemptsBeforeLocalPromotion(promotedFact?.version,
      promotion?.preDetachAttemptIds, snap.budgetIntents);
    const selfPostIntents = filterLiveSelfPending(
      runId, Object.values(snap.budgetIntents ?? {}).filter(bi =>
        !preSetSelf.has(bi.attemptId) && !(persistedBudgetSpec?.externalRoot && bi.status === "pending")),
    );

    if (!promotion && persistedBudgetSpec?.externalAuthorityRequired && !input.externalPayer) {
      throw new Error("Cannot restore an external budget without its paying account.");
    }
    const payer = promotion ? undefined : input.externalPayer;
    const terms = persistedBudgetSpec?.externalRoot ?? persistedBudgetSpec;
    if (payer && persistedBudgetSpec?.rootLeaseId === undefined) {
      const root = new ExternalBudgetLease(payer, payer, undefined, terms);
      if (snap.parentRunId === undefined) return { budgetLease: root };
      const child = root.deriveChildLease(Object.freeze({ childRunId: runId }));
      unwrapInMemoryBudgetLease(child.meter)!.restorePersistedAttempts(selfPostIntents);
      return { budgetLease: child };
    }

    const origin = (owner ?? snap).persistedSpec?.budgetSpec;
    const rootId = (promotion && origin?.externalAuthorityRequired ? undefined : origin?.rootLeaseId) ??
      (promotion && transferLeaseId(promotion.runId));
    if (rootId !== undefined) {
      const detachedId = owner && promotedScopeId(rootId, owner);
      const { records, restore, scopeCaps, path, transferred, clientCap } = await this.readRootBudget(rootId, runId);
      // A transferred amount was paid up front. Keep the original account for
      // coordination but start the local charging chain at the committed cut.
      const first = detachedId ?? rootId;
      const start = path?.findIndex(scope => scope.scopeId === first) ?? -1;
      if (!path || start < 0) throw new Error("Cannot restore the accepted budget path.");
      const declared = scopeCaps[first] ?? path[start]!;
      const cacheKey = (id: string) => JSON.stringify([rootId, first, id]);
      const account = payer && bindOpeningBudget(payer);
      const client = promotion ? undefined : input.defaultSharedRoot ??
        (account instanceof ExternalBudgetLease ? unwrapInMemoryBudgetLease(account.meter) : undefined);
      const names = path.map(scope => scope.scopeId);
      const attached = (index: number) => {
        const cached = this.restoredScopeLeases.get(cacheKey(names[index]!));
        if (!client) return cached;
        const match = client.findMatchingAncestorForScopes(names.slice(0, index + 1));
        if (match?.isExactScope) return match.node;
        // An old child's parent pointers would send new debits to the previous client.
        const lineage = client.getLineageScopes().map(s => s.scopeId);
        return cached?.findMatchingAncestorForScopes(lineage)?.node === client ? cached : undefined;
      };
      let node = attached(start);
      if (!node) {
        if (promotion) {
          node = InMemoryBudgetLease.fromTransfer(promotion.runId, promotion,
            detachedId === rootId ? undefined : scopeCaps[rootId] ?? path[0], persistedBudgetSpec?.reconcileWindowMs);
        } else {
          node = new InMemoryBudgetLease({
            leaseId: first, hardBudget: declared.hardBudget, maxTotalTokens: declared.maxTotalTokens,
            maxCostMicros: declared.maxCostMicros,
            defaultReconcileWindowMs: persistedBudgetSpec?.reconcileWindowMs,
          });
          this.bindMemoryLease(node, true);
        }
      }
      this.restoredScopeLeases.set(cacheKey(first), node);
      let external = payer && new ExternalBudgetLease(payer, payer, node,
        clientCap?.hardBudget ? { ...clientCap, hardBudget: true } : terms);
      for (let idx = start; idx < path.length; idx++) {
        const scopeId = path[idx]!.scopeId;
        const cap = scopeCaps[scopeId] ?? path[idx]!;
        const key = cacheKey(scopeId);
        if (idx > start) {
          if (external) {
            // Reapply each provider's additional restriction to this scope only.
            // A sealed debtor has no live parent. The account still owns
          // the full committed delegation, including intermediate slices.
          const name = childLeaseName(scopeId);
          const childRunId = name.slice(runLeaseId("").length);
          const expected = idx === path.length - 1 ? runId : ancestors[path.length - idx - 2]?.runId;
          if (name !== runLeaseId(childRunId) || (expected !== undefined && childRunId !== expected) ||
              childScopeId(rootId, path[idx - 1]!.scopeId, name) !== scopeId) {
              throw new Error("Cannot establish the external budget delegation.");
            }
            external = external.deriveChildLease(Object.freeze({ childRunId,
              maxTotalTokens: cap.maxTotalTokens, maxCostMicros: cap.maxCostMicros }));
            node = unwrapInMemoryBudgetLease(external.meter)!;
          } else {
            node = attached(idx) ?? node.restoreChildLease(cap);
            this.restoredScopeLeases.set(key, node);
          }
        }
        if (idx === start || !external) this.trackLeaseOwner(key, runId);
        restore(node, scopeId);
        for (const entry of records) {
          const matching = filterLiveSelfPending(entry.runId, entry.budgetIntents.filter(bi => {
            const scopes = entry.attemptScopeIds?.[bi.attemptId] ?? [];
            if (!scopes.includes(scopeId)) return false;
            return detachedId ? scopes.includes(detachedId) : !scopes.some(s => transferred.has(s));
          }));
          if (matching.length) node.restorePersistedAttempts(matching);
        }
      }
      if (selfPostIntents.length) node.restorePersistedAttempts(selfPostIntents);
      return {
        budgetLease: wrapWithSharedJournalRootBudget(external ?? node, this.journal, this),
        ...(promotion && { enclosingTransferId: promotion.transferId }),
        ...(promotedFact && { promotedFact }),
      };
    }

    // Local standalone run without `rootLeaseId`.
    const restoredLease = new InMemoryBudgetLease({
      defaultReconcileWindowMs: persistedBudgetSpec?.reconcileWindowMs,
      hardBudget: persistedBudgetSpec?.hardBudget ?? false,
      ...(persistedBudgetSpec?.maxTotalTokens !== undefined
        ? { maxTotalTokens: persistedBudgetSpec.maxTotalTokens }
        : {}),
      ...(persistedBudgetSpec?.maxCostMicros !== undefined
        ? { maxCostMicros: persistedBudgetSpec.maxCostMicros }
        : {}),
    });
    for (const dt of snap.facts) {
      if (dt.type !== "subrun_detached_from_parent") continue;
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



type Promotion = Extract<FactEvent, { type: "subrun_promoted_to_background" }>;
type Transfer = Extract<FactEvent, { type: "subrun_detached_from_parent" }>;
type Debit = Pick<Transfer, "transferId" | "transferredTokens" | "transferredCostMicros">;

function promotedScopeId(rootId: string, snap: JournalRunSnapshot): string {
  const spec = snap.persistedSpec?.budgetSpec;
  const name = transferLeaseId(snap.runId);
  return (spec?.rootLeaseId === undefined || spec.externalAuthorityRequired) && name === rootId
    ? rootId : detachedScopeId(rootId, name);
}

function transferOrder(snaps: ReadonlyMap<string, JournalRunSnapshot>,
  consulted?: Map<string, JournalRunSnapshot | undefined>) {
  const cuts = new Map<string, ReadonlySet<string>>();
  let predecessors: Map<string, Set<string>> | undefined;

  return (debit: Transfer, promotion: Promotion): boolean => {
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
  };
}

/** A descendant's local version cannot be compared to its ancestor's promotion version. */
function payingScopes(
  debit: Transfer, issuer: JournalRunSnapshot, snapshots: ReadonlyMap<string, JournalRunSnapshot>,
  beforeCut: ReturnType<typeof transferOrder>, originalScopes: readonly string[],
  pathOf: (id: string) => readonly string[],
): readonly string[] {
  const path = new Set<string>();
  let current: JournalRunSnapshot | undefined = issuer;
  while (current) {
    const promotion = current.facts.findLast(f => f.type === "subrun_promoted_to_background");
    if (promotion && !beforeCut(debit, promotion)) {
      return [...path, promotedScopeId(originalScopes[0]!, current)];
    }
    const key = pathOf(current.runId).at(-1)!;
    if (current.parentRunId === undefined || path.has(key)) break;
    path.add(key);
    current = snapshots.get(current.parentRunId);
  }
  return originalScopes;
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
      const debit = attemptDebit(rec, "admission");
      tokens += Math.max(0, Math.ceil(debit.tokens ?? rec.estimatedInputTokens + rec.effectiveMaxOutputTokens));
      costMicros += Math.max(0, Math.ceil(debit.costMicros));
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

  const beforeCut = transferOrder(snaps, consulted);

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
