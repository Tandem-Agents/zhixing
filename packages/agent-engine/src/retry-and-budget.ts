import crypto from "node:crypto";
import type { RunCommitChannel } from "./commit-channel.js";
import type { RootBudgetCoordDoc, SharedBudgetLineageCoordinator } from "./budget-lineage.js";
import { ungrantedTool } from "./policy-terms.js";
import { assertCeiling, scheduleDeadline } from "./run-limits.js";
import type {
  BudgetLease,
  BudgetReservationReceipt,
  BudgetReservationRequest,
  BudgetSettlementInput,
  BudgetSnapshot,
  JournalPort,
  ModelPricingRates,
  NormalizedTokenUsage,
  PersistedBudgetIntentRecord,
  PersistedBudgetScopeCap,
  PersistedBudgetSpec,
  SubRunSpec,
  PolicyAuthorizationContext,
  PolicyDecision,
  PolicyGate,
} from "./contracts.js";

// ─── Millisecond-Abortable Retry Backoff (§4.2 3.2, 3.3) ───

export function sleepAbortable(delayMs: number, abortSignal?: AbortSignal): Promise<void> {
  if (abortSignal?.aborted) {
    return Promise.reject(new DOMException("Retry backoff aborted.", "AbortError"));
  }
  const bounded = Math.max(0, Math.floor(delayMs));
  if (bounded === 0) return Promise.resolve();

  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      cancel();
      reject(new DOMException("Retry backoff aborted.", "AbortError"));
    };
    const cancel = scheduleDeadline(Date.now() + bounded, () => {
      abortSignal?.removeEventListener("abort", onAbort);
      resolve();
    });
    if (abortSignal) {
      abortSignal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

export function computeRetryDelayMs(input: {
  readonly retryIndex: number;
  readonly maxRetries?: number;
  readonly retryAfterMs?: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly deadlineAtMs?: number;
  readonly nowMs: number;
}): { readonly allowed: true; readonly delayMs: number } |
  { readonly allowed: false; readonly delayMs: 0; readonly reason: "delay_limit" | "deadline" | "exhausted" } {
  if (input.maxRetries !== undefined && input.retryIndex >= input.maxRetries)
    return { allowed: false, delayMs: 0, reason: "exhausted" };
  const exponential = Math.min(
    input.maxDelayMs,
    input.baseDelayMs * Math.pow(2, Math.max(0, input.retryIndex)),
  );
  const desired =
    typeof input.retryAfterMs === "number" && Number.isFinite(input.retryAfterMs) && input.retryAfterMs >= 0
      ? Math.ceil(input.retryAfterMs)
      : exponential;
  if (desired > input.maxDelayMs) return { allowed: false, delayMs: 0, reason: "delay_limit" };

  if (input.deadlineAtMs !== undefined) {
    const remaining = input.deadlineAtMs - input.nowMs;
    if (remaining <= 0 || desired >= remaining) {
      return { allowed: false, delayMs: 0, reason: "deadline" };
    }
  }
  return { allowed: true, delayMs: Math.floor(desired) };
}

// ─── Cross-Protocol Mutually-Exclusive Cost Calculation ───

export function calculateUsageCostMicros(
  usage: NormalizedTokenUsage,
  pricing: ModelPricingRates,
): number {
  return usageCostMicros(usage, pricing)!;
}

export function usageCostMicros(usage: NormalizedTokenUsage, pricing?: ModelPricingRates): number | undefined {
  const { costMicros, reasoningTokens, outputTokens, totalInputTokens, uncachedInputTokens,
    cacheReadTokens, cacheWriteTokens } = usage;
  const quoted = costMicros !== undefined && Number.isSafeInteger(costMicros) && costMicros >= 0 ? costMicros : undefined;
  if (!pricing || (quoted !== undefined && usage.authoritative)) return quoted;
  // A missing or impossible breakdown cannot justify a discount on either side of the bill.
  const reasRate = pricing.reasoningPerMillionMicros ?? pricing.outputPerMillionMicros;
  const output = reasoningTokens !== undefined && Number.isSafeInteger(reasoningTokens) &&
      reasoningTokens >= 0 && reasoningTokens <= outputTokens
    ? (outputTokens - reasoningTokens) * pricing.outputPerMillionMicros + reasoningTokens * reasRate
    : outputTokens * Math.max(pricing.outputPerMillionMicros, reasRate);
  const input = [uncachedInputTokens, cacheReadTokens, cacheWriteTokens].every(n => Number.isSafeInteger(n) && n >= 0) &&
      uncachedInputTokens + cacheReadTokens + cacheWriteTokens === totalInputTokens
    ? uncachedInputTokens * pricing.inputPerMillionMicros + cacheReadTokens * pricing.cacheReadPerMillionMicros +
      cacheWriteTokens * pricing.cacheWritePerMillionMicros
    : totalInputTokens * Math.max(pricing.inputPerMillionMicros, pricing.cacheReadPerMillionMicros, pricing.cacheWritePerMillionMicros);
  return Math.max(quoted ?? 0, Math.ceil((input + output) / 1_000_000));
}

export function calculateUpperBoundCostMicros(
  estimatedInputTokens: number,
  effectiveMaxOutputTokens: number,
  pricing: ModelPricingRates,
): number {
  const worstInputRate = Math.max(
    pricing.inputPerMillionMicros,
    pricing.cacheReadPerMillionMicros,
    pricing.cacheWritePerMillionMicros,
  );
  const worstOutputRate = Math.max(
    pricing.outputPerMillionMicros,
    pricing.reasoningPerMillionMicros ?? pricing.outputPerMillionMicros,
  );
  const raw =
    Math.max(0, estimatedInputTokens) * worstInputRate +
    Math.max(0, effectiveMaxOutputTokens) * worstOutputRate;
  return Math.ceil(raw / 1_000_000);
}

// ─── Attempt-Level BudgetLease (§4.2 1.2, 3.3, 5.3 S5) ───

export function isHardBudgetExceeded(snap: BudgetSnapshot): boolean {
  if (snap.ancestorHardBudgetExceeded === true) {
    return true;
  }
  return (
    snap.hardBudget &&
    ((snap.maxTotalTokens !== undefined &&
      snap.consumedTokens + snap.reservedPendingTokens + (snap.transferredOutTokens ?? 0) >
        snap.maxTotalTokens) ||
      (snap.maxCostMicros !== undefined &&
        snap.consumedCostMicros +
          snap.reservedPendingCostMicros +
          (snap.transferredOutCostMicros ?? 0) >
          snap.maxCostMicros))
  );
}

/** The same estimate is charged at the root and at each child slice. */
export function reservationAmounts(req: BudgetReservationRequest, requireCost: boolean) {
  const reservedTokens = Math.ceil(req.estimatedInputTokens) + Math.ceil(req.effectiveMaxOutputTokens);
  if (!Number.isSafeInteger(reservedTokens) || req.estimatedInputTokens < 0 ||
    !Number.isSafeInteger(req.effectiveMaxOutputTokens) || req.effectiveMaxOutputTokens < 0) return;
  const explicit = req.explicitCostMicros;
  const cost = explicit !== undefined && Number.isFinite(explicit) && explicit >= 0
    ? Math.ceil(explicit)
    : req.pricing && calculateUpperBoundCostMicros(req.estimatedInputTokens, req.effectiveMaxOutputTokens, req.pricing);
  const costKnown = req.pricingKnown && cost !== undefined && Number.isSafeInteger(cost) && cost >= 0;
  if (requireCost && !costKnown) return;
  return {
    reservedTokens,
    reservedCostMicros: costKnown ? cost : 0,
    costKnown,
  };
}

// Internal to the journal and lease. A reusable lease may outlive its journal.
export const onLocalAttemptResolved = Symbol("onLocalAttemptResolved");
export const DEFAULT_RECONCILE_WINDOW_MS = 60_000;
const outsideJournal = Symbol("outsideJournal");
export const submitting = Symbol("submitting");

interface PendingReservation {
  readonly attemptId: string;
  submittingTo?: object;
  reservedTokens: number;
  reservedCostMicros: number;
  readonly costKnown: boolean;
  conservativeRetained: boolean;
  reconcileDeadlineMs?: number;
  onResolved?: WeakRef<() => void>;
}

type BudgetTerms = Pick<BudgetSnapshot, "hardBudget" | "maxTotalTokens" | "maxCostMicros">;

/** A verified inclusive total settles at the higher rate when the split is unknown. */
export function billableUsage(input: BudgetSettlementInput) {
  const { usage, pricing } = input;
  const tokens = usage ? usage.totalInputTokens + usage.outputTokens : 0;
  const costMicros = usage && usageCostMicros(usage, pricing);
  const complete = !input.terminalUsageMissing && usage?.authoritative === true;
  return { tokens, costMicros, complete };
}

export function retainedAmounts(hold: { reservedTokens: number; reservedCostMicros?: number },
  usage: { tokens: number; costMicros?: number }) {
  return {
    reservedTokens: Math.max(hold.reservedTokens, usage.tokens),
    ...((hold.reservedCostMicros !== undefined || usage.costMicros !== undefined) &&
      { reservedCostMicros: Math.max(hold.reservedCostMicros ?? 0, usage.costMicros ?? 0) }),
  };
}
type LeaseScope = PersistedBudgetScopeCap & { readonly declaredId?: string; readonly transferred?: true };

/** Keep the public account identifier as the root key. Every descendant key
 * contains that root and is strictly longer. Only a transfer crosses a null edge. */
export function childScopeId(root: string, parent: string, leaseId: string): string {
  const path = parent === root ? [root] : JSON.parse(parent) as (string | null)[];
  return JSON.stringify([...path, leaseId]);
}

export function detachedScopeId(root: string, leaseId: string): string {
  return JSON.stringify([root, null, leaseId]);
}

export function childLeaseName(scopeId: string): string {
  return (JSON.parse(scopeId) as string[]).at(-1)!;
}

export const runLeaseId = (runId: string) => `run:${runId}`;
export const transferLeaseId = (runId: string) => `detached:${runId}`;

/** Reservations and transfers see the same already-paid amounts and outstanding slices. */
export function accountUsage(doc: RootBudgetCoordDoc,
  paying: ReadonlySet<string>, subtree?: ReadonlySet<string>, replacingAttempt?: string,
  purpose: "admission" | "settlement" = "admission") {
  const usageByScopeId = new Map<string, { tokens: number; cost: number }>();
  for (const [scope, paid] of Object.entries(doc.retiredByScopeId ?? {})) {
    usageByScopeId.set(scope, { tokens: paid.tokens, cost: paid.costUnknown && purpose === "admission" ? Infinity : paid.costMicros });
  }
  let globalTokens = usageByScopeId.get(doc.rootLeaseId)?.tokens ?? 0;
  let globalCost = usageByScopeId.get(doc.rootLeaseId)?.cost ?? 0;
  const extraPreDetachIds = new Set<string>();
  const outside = Object.values(doc.promotedByRunId).find(p => p.ownScopeId === doc.rootLeaseId);
  const excluded = outside && new Set(outside.preDetachAttemptIds);
  for (const att of Object.values(doc.attempts)) {
    if (subtree?.has(att.runId)) extraPreDetachIds.add(att.attemptId);
    if (att.status === "released" || att.attemptId === replacingAttempt) continue;
    if (excluded?.has(att.attemptId)) continue;
    const tokens = att.status === "settled" ? (att.actualTokens ?? 0) : att.reservedTokens;
    // Unknown cost forbids new spending, but cannot prove that a completed
    // request exceeded its limit. Compare the known lower bound on settlement.
    const cost = (att.status === "settled" ? att.actualCostMicros : att.reservedCostMicros) ??
      (purpose === "admission" ? Infinity : 0);
    globalTokens += tokens;
    globalCost += cost;
    for (const sid of att.scopeIds) {
      const used = usageByScopeId.get(sid) ?? { tokens: 0, cost: 0 };
      used.tokens += tokens;
      used.cost += cost;
      usageByScopeId.set(sid, used);
    }
  }
  for (const owner of Object.values(doc.promotedByRunId)) {
    if (paying.has(owner.ownScopeId)) continue;
    const used = usageByScopeId.get(owner.ownScopeId);
    const nested = doc.detachedOutByScopeId[owner.ownScopeId];
    globalTokens += Math.max(0, (owner.transferredTokens ?? 0) - (used?.tokens ?? 0) - (nested?.tokens ?? 0));
    globalCost += Math.max(0, (owner.transferredCostMicros ?? 0) - (used?.cost ?? 0) - (nested?.costMicros ?? 0));
  }
  const charged = (sid: string, local?: InMemoryBudgetLease, authority?: object) => {
    // The global balance already includes the unused part of each other
    // detached allocation. Adding the original transfer again would bill it twice.
    const extra = local?.[outsideJournal](sid, doc, replacingAttempt, authority);
    const used = usageByScopeId.get(sid);
    const out = doc.detachedOutByScopeId[sid];
    const tokens = sid === doc.rootLeaseId ? globalTokens : (used?.tokens ?? 0) + (out?.tokens ?? 0);
    const cost = sid === doc.rootLeaseId ? globalCost : (used?.cost ?? 0) + (out?.costMicros ?? 0);
    return { tokens: tokens + (extra?.tokens ?? 0), cost: cost + (extra?.cost ?? 0) };
  };
  return { charged, extraPreDetachIds };
}

/** The effective payer is the nearest promotion plus the surviving foreground slices. */
export function activeScopes(doc: Pick<RootBudgetCoordDoc, "rootLeaseId" | "runs" | "promotedByRunId">,
  runId: string, attemptId?: string) {
  const leaf = Object.hasOwn(doc.runs, runId) ? doc.runs[runId] : undefined;
  const path: string[] = [];
  let node = leaf;
  const seen = new Set<string>();
  while (node) {
    const id = node.runId;
    const promotion = Object.hasOwn(doc.promotedByRunId, id) ? doc.promotedByRunId[id] : undefined;
    if (promotion && (attemptId === undefined || !promotion.preDetachAttemptIds.includes(attemptId))) {
      return { promotion, scopes: [doc.rootLeaseId, ...(promotion.ownScopeId === doc.rootLeaseId
      ? [] : [promotion.ownScopeId]), ...path.reverse()] };
    }
    const parent: string | undefined = node.parentRunId;
    if (parent === undefined || seen.has(parent) || !Object.hasOwn(doc.runs, parent)) break;
    seen.add(parent);
    path.push(node.lineageScopes.at(-1)?.scopeId ?? childScopeId(doc.rootLeaseId, doc.rootLeaseId, runLeaseId(id)));
    node = doc.runs[parent];
  }
  const scopes = leaf?.lineageScopes.map(s => s.scopeId);
  return { promotion: undefined, scopes: scopes?.length ? scopes : [doc.rootLeaseId,
    ...(leaf?.parentRunId !== undefined ? [childScopeId(doc.rootLeaseId, doc.rootLeaseId, runLeaseId(runId))] : [])] };
}

/** Called on the committed coordination row under the same lock as the execution start. */
export function sharedBudgetExceeded(row: Readonly<Record<string, unknown>> | undefined, runId: string,
  purpose: "admission" | "settlement" = "admission"): boolean {
  if (!row) return false;
  const doc = row as unknown as RootBudgetCoordDoc;
  const paying = new Set(activeScopes(doc, runId).scopes);
  const { charged } = accountUsage(doc, paying, undefined, undefined, purpose);
  for (const id of paying) {
    const cap = Object.hasOwn(doc.scopeCaps, id) ? doc.scopeCaps[id] : undefined;
    if (!cap || cap.hardBudget === false) continue;
    const { tokens, cost } = charged(id);
    if ((cap.maxTotalTokens !== undefined && tokens > cap.maxTotalTokens) ||
        (cap.maxCostMicros !== undefined && cost > cap.maxCostMicros)) return true;
  }
  return false;
}

export function legacyScopePath(path: readonly PersistedBudgetScopeCap[], transfer?: string) {
  if (path.length < 2) return path;
  const root = path[0]!.scopeId;
  let parent = root;
  return path.map((cap, index) => {
    if (!index) return cap;
    parent = index === 1 && cap.scopeId === transfer
      ? detachedScopeId(root, transfer) : childScopeId(root, parent, cap.scopeId);
    return { ...cap, scopeId: parent };
  });
}

/** A soft layer identifies a payer. Its reference amounts are never ceilings. */
export function budgetScope(scopeId: string, hardBudget: boolean, maxTotalTokens?: number, maxCostMicros?: number) {
  return {
    scopeId, hardBudget,
    ...(hardBudget && maxTotalTokens !== undefined && { maxTotalTokens }),
    ...(hardBudget && maxCostMicros !== undefined && { maxCostMicros }),
  };
}

/** Old single-root records may have no path. An ambiguous old root stays
 * constrained unless its own original declaration establishes otherwise. */
export function recordedBudgetScopes(spec: PersistedBudgetSpec, childId?: string, original?: PersistedBudgetScopeCap,
  legacyTransfer?: string) {
  const path = spec.lineageScopes;
  if (path?.length && path[0]!.hardBudget !== undefined) {
    return spec.scopeKeyVersion === 2 ? path : legacyScopePath(path, legacyTransfer);
  }
  const rootId = spec.rootLeaseId;
  const root = path?.[0];
  const single = childId === undefined && (path?.length ?? 1) === 1;
  const rootScope = rootId !== undefined && budgetScope(rootId,
    original?.scopeId === rootId ? original.hardBudget ?? spec.hardBudget : !spec.externalRoot && spec.hardBudget,
    root?.maxTotalTokens ?? spec.rootMaxTotalTokens ?? (single ? spec.maxTotalTokens : undefined),
    root?.maxCostMicros ?? spec.rootMaxCostMicros ?? (single ? spec.maxCostMicros : undefined));
  const result: PersistedBudgetScopeCap[] = rootScope ? [rootScope] : [];
  for (const s of path?.slice(1) ?? []) {
    result.push(budgetScope(s.scopeId, s.hardBudget ?? (s.maxTotalTokens !== undefined || s.maxCostMicros !== undefined),
      s.maxTotalTokens, s.maxCostMicros));
  }
  if (!path?.length && childId !== undefined) result.push(budgetScope(runLeaseId(childId), spec.hardBudget,
    spec.maxTotalTokens, spec.maxCostMicros));
  return legacyScopePath(result, legacyTransfer);
}

export function transferredScope(scopeId: string, transfer: { transferredTokens?: number; transferredCostMicros?: number }) {
  return budgetScope(scopeId, true, transfer.transferredTokens, transfer.transferredCostMicros);
}

function transferable(...values: (number | undefined)[]): number | undefined {
  const present = values.filter((value): value is number => value !== undefined && Number.isFinite(value));
  return present.length ? Math.max(0, Math.floor(Math.min(...present))) : undefined;
}

export function previewBudgetTransfer(
  requested: Slice | undefined,
  headroom: { remainingTokens?: number; remainingCostMicros?: number;
    childRemainingTokens?: number; childRemainingCostMicros?: number },
) {
  const transferredTokens = transferable(requested?.maxTotalTokens,
    headroom.remainingTokens, headroom.childRemainingTokens);
  const transferredCostMicros = transferable(requested?.maxCostMicros,
    headroom.remainingCostMicros, headroom.childRemainingCostMicros);
  return {
    ...(transferredTokens !== undefined && { transferredTokens }),
    ...(transferredCostMicros !== undefined && { transferredCostMicros }),
  };
}

export interface InMemoryBudgetLeaseOptions {
  readonly leaseId?: string;
  readonly maxTotalTokens?: number;
  readonly maxCostMicros?: number;
  readonly hardBudget?: boolean;
  readonly parent?: InMemoryBudgetLease;
  /** Preserves original root lease identity for detached slices whose parent link was severed after upfront ancestor deduction. */
  readonly originRootBudgetInfo?: {
    readonly rootLeaseId: string;
    readonly rootHardBudget?: boolean;
    readonly rootMaxTotalTokens?: number;
    readonly rootMaxCostMicros?: number;
  };
  /** Default reconciliation window (ms) for missing-terminal-frame conservative reservations (default 60_000). */
  readonly defaultReconcileWindowMs?: number;
}

/**
 * Attempt-level hierarchical BudgetLease enforcing:
 *   - Full-input (incl. cacheRead + cacheWrite) + effectiveMaxOutputTokens atomic reservation;
 *   - Shared root cap rollup across parent and all spawned sub-runs (zero overrun under concurrent trees);
 *   - Pre-send rejection under hard budget when remote cost upper bound cannot be verified;
 *   - Conservative retention of upper-bound reservation when terminal usage frame is missing
 *     (NEVER released on cancel!);
 *   - Single-transfer unused slice carving for same-authority atomic `detachSubRun` (`transferId` idempotent).
 */
export class InMemoryBudgetLease implements BudgetLease {
  readonly leaseId: string;
  private scopeId: string;
  /** A generated runtime ID must not become part of the caller's retry identity. */
  readonly declaredLeaseId?: string;
  private maxTotalTokens?: number;
  private maxCostMicros?: number;
  private readonly hardBudget: boolean;
  private runOnly: boolean;
  private parent?: InMemoryBudgetLease;
  private readonly originRootBudgetInfo?: InMemoryBudgetLeaseOptions["originRootBudgetInfo"] & { readonly generated?: boolean };
  readonly defaultReconcileWindowMs: number;
  private consumedTokens = 0;
  private consumedCostMicros = 0;
  private retired?: WeakMap<object, { tokens: number; costMicros: number }>;
  private transferredOutTokens = 0;
  private transferredOutCostMicros = 0;
  private unreconciledClosedCount = 0;
  private readonly restoredTransferIds = new Set<string>();
  private readonly pending = new Map<string, PendingReservation>();
  private readonly settledAttempts = new Map<
    string,
    { readonly tokens: number; readonly costMicros: number; readonly conservative?: true }
  >();
  private readonly releasedAttempts = new Set<string>();
  private readonly completedTransfers = new Map<
    string,
    {
      readonly transferredTokens?: number;
      readonly transferredCostMicros?: number;
      readonly detachedLease: InMemoryBudgetLease;
    }
  >();

  constructor(options: InMemoryBudgetLeaseOptions = {}) {
    assertCeiling("maxTotalTokens", options.maxTotalTokens);
    assertCeiling("maxCostMicros", options.maxCostMicros);
    this.declaredLeaseId = options.leaseId;
    this.leaseId = options.leaseId ?? crypto.randomUUID();
    this.scopeId = options.parent
      ? childScopeId(options.parent.getRootBudgetInfo().rootLeaseId, options.parent.scopeId, this.leaseId)
      : options.originRootBudgetInfo
        ? detachedScopeId(options.originRootBudgetInfo.rootLeaseId, this.leaseId) : this.leaseId;
    this.maxTotalTokens = options.maxTotalTokens;
    this.maxCostMicros = options.maxCostMicros;
    this.hardBudget = options.hardBudget ?? true;
    this.runOnly = !this.hardBudget && options.parent?.runOnly === true;
    this.parent = options.parent;
    this.originRootBudgetInfo = options.originRootBudgetInfo;
    this.defaultReconcileWindowMs = Math.max(1,
      options.defaultReconcileWindowMs ?? this.parent?.defaultReconcileWindowMs ?? DEFAULT_RECONCILE_WINDOW_MS);
  }

  /** The engine's default meter has neither a limit nor an account outside its run. */
  static forRun(): InMemoryBudgetLease {
    const meter = new InMemoryBudgetLease({ hardBudget: false });
    meter.runOnly = true;
    return meter;
  }

  get isRunOnly(): boolean {
    return this.runOnly;
  }

  getRootBudgetInfo() {
    let root: InMemoryBudgetLease = this;
    while (root.parent) root = root.parent;
    return root.originRootBudgetInfo ?? {
      rootLeaseId: root.leaseId, rootHardBudget: root.hardBudget,
      ...(root.hardBudget && root.maxTotalTokens !== undefined && { rootMaxTotalTokens: root.maxTotalTokens }),
      ...(root.hardBudget && root.maxCostMicros !== undefined && { rootMaxCostMicros: root.maxCostMicros }),
    };
  }

  /** Ordered declarations for admission, reservations and recovery. Only the
   * caller's opening digest needs soft reference amounts. */
  getLineageScopes(includeReferences = false, includeOrigin = true): readonly LeaseScope[] {
    const scopes: LeaseScope[] = [];
    const add = (scopeId: string, declaredId: string | undefined, hardBudget: boolean,
      maxTotalTokens?: number, maxCostMicros?: number, transferred = false) => {
      scopes.push(includeReferences ? {
        scopeId, declaredId, hardBudget, ...(transferred && { transferred: true }),
        ...(maxTotalTokens !== undefined && { maxTotalTokens }),
        ...(maxCostMicros !== undefined && { maxCostMicros }),
      } : budgetScope(scopeId, hardBudget, maxTotalTokens, maxCostMicros));
    };
    for (let node: InMemoryBudgetLease | undefined = this; node; node = node.parent) {
      const origin = node.originRootBudgetInfo;
      add(node.scopeId, node.declaredLeaseId, node.hardBudget, node.maxTotalTokens, node.maxCostMicros, !!origin);
      if (includeOrigin && !node.parent && origin) {
        add(origin.rootLeaseId, origin.generated ? undefined : origin.rootLeaseId,
          origin.rootHardBudget ?? true, origin.rootMaxTotalTokens, origin.rootMaxCostMicros);
      }
    }
    return scopes.reverse();
  }

  static fromTransfer(childRunId: string | undefined, transfer: {
    transferredTokens?: number; transferredCostMicros?: number;
  }, origin?: LeaseScope, defaultReconcileWindowMs?: number): InMemoryBudgetLease {
    const { scopeId, ...terms } = transferredScope(transferLeaseId(childRunId ?? ""), transfer);
    return new InMemoryBudgetLease({
      leaseId: childRunId !== undefined ? scopeId : undefined, ...terms, defaultReconcileWindowMs,
      ...(origin && { originRootBudgetInfo: {
        rootLeaseId: origin.scopeId, rootHardBudget: origin.hardBudget,
        ...("declaredId" in origin && origin.declaredId === undefined && { generated: true }),
        rootMaxTotalTokens: origin.maxTotalTokens, rootMaxCostMicros: origin.maxCostMicros,
      } }),
    });
  }

  /**
   * Walks `this -> parent -> ... -> root` to find the deepest in-memory lease node whose full
   * lineage scope path is a prefix of (or exact match to) `targetScopeIds`.
   * A disjoint sibling branch (e.g. `orig -> run:sibling`) NEVER matches `P` (`[orig]`) or `C`
   * (`[orig, run:c]`) as itself; the walk steps up to the shared ancestor `orig`, keeping the
   * uninvolved sibling completely uncontaminated while shared ancestors stay accurately accounted.
   */
  findMatchingAncestorForScopes(
    targetScopeIds: readonly string[], includeOrigin = true,
  ): { readonly node: InMemoryBudgetLease; readonly isExactScope: boolean } | undefined {
    for (let node: InMemoryBudgetLease | undefined = this; node; node = node.parent) {
      const scopes = node.getLineageScopes(false, includeOrigin);
      if (scopes.every((scope, i) => scope.scopeId === targetScopeIds[i])) {
        return { node, isExactScope: scopes.length === targetScopeIds.length };
      }
    }
    return undefined;
  }

  /** Caller reservations and debits can predate the journal. Never count a
   * mirror of a journal attempt, its retired balance or its transfer twice. */
  [outsideJournal](scope: string, doc: RootBudgetCoordDoc, replacing?: string, authority?: object) {
    let node: InMemoryBudgetLease | undefined = this;
    while (node && node.scopeId !== scope) node = node.parent;
    if (!node) return;
    // Retiring per-attempt detail never resets this lease's lifetime spend.
    const absorbed = authority && node.retired?.get(authority);
    let tokens = node.consumedTokens - (absorbed?.tokens ?? 0);
    let cost = node.consumedCostMicros - (absorbed?.costMicros ?? 0);
    for (const [id, paid] of node.settledAttempts) {
      if (id !== replacing && !Object.hasOwn(doc.attempts, id)) continue;
      tokens -= paid.tokens;
      cost -= paid.costMicros;
    }
    for (const [id, hold] of node.pending) {
      if (id === replacing || Object.hasOwn(doc.attempts, id) ||
        (authority && hold.submittingTo === authority)) continue;
      tokens += hold.reservedTokens;
      cost += hold.reservedCostMicros;
    }
    const transferred = doc.detachedOutByScopeId[scope];
    tokens += Math.max(0, node.transferredOutTokens - (transferred?.tokens ?? 0));
    cost += Math.max(0, node.transferredOutCostMicros - (transferred?.costMicros ?? 0));
    return { tokens: Math.max(0, tokens), cost: Math.max(0, cost) };
  }

  // During a joint commit only independent accounts must exclude these
  // funds. The submitting journal orders its own attempts and transfers by CAS.
  [submitting](to: object, attemptId: string, reservedTokens: number, reservedCostMicros?: number) {
    const hold: PendingReservation = { attemptId, reservedTokens, reservedCostMicros: reservedCostMicros ?? 0,
      costKnown: reservedCostMicros !== undefined, conservativeRetained: false, submittingTo: to };
    for (let node: InMemoryBudgetLease | undefined = this; node; node = node.parent) {
      if (!node.pending.has(attemptId)) node.pending.set(attemptId, hold);
    }
    return (accepted: boolean) => {
      for (let node: InMemoryBudgetLease | undefined = this; node; node = node.parent) {
        if (node.pending.get(attemptId) !== hold) continue;
        if (accepted) node.pending.set(attemptId, { ...hold, submittingTo: undefined });
        else node.pending.delete(attemptId);
      }
    };
  }

  getTrackedAttemptIds(): readonly string[] {
    return [...this.settledAttempts.keys(), ...[...this.pending.values()].filter(p => !p.submittingTo).map(p => p.attemptId)];
  }


  /** A projection of an intent is not proof that this lease paid or released its reservation. */
  canRetireLocalAttempt(id: string, intent?: PersistedBudgetIntentRecord): boolean {
    const pending = this.pending.get(id);
    if (pending) return this.runOnly && pending.conservativeRetained &&
      (!intent || (intent.status === "reserved" && intent.conservativeSettled === true));
    const paid = this.settledAttempts.get(id);
    if (paid?.conservative) return !intent || (intent.conservativeSettled === true &&
      intent.reconcileDeadlineMs !== undefined && Date.now() >= intent.reconcileDeadlineMs &&
      intent.reservedTokens === paid.tokens && (intent.reservedCostMicros ?? 0) === paid.costMicros);
    if (intent?.conservativeSettled) return false;
    if (paid) return !this.releasedAttempts.has(id) &&
      (!intent || (intent.status === "settled" && intent.actualTokens === paid.tokens &&
        (intent.actualCostMicros ?? 0) === paid.costMicros));
    return this.releasedAttempts.has(id) && (!intent || (intent.status === "released" &&
      intent.actualTokens === undefined && intent.actualCostMicros === undefined));
  }

  /** Only the original reservation can wake its journal. Removal consumes the notification. */
  [onLocalAttemptResolved](id: string, notify: () => void): void {
    const pending = this.pending.get(id);
    if (pending) pending.onResolved = new WeakRef(notify);
  }

  /** No new authority balance is needed for a lease which already owns the charge. */
  retireLocalAttempt(attemptId: string): void {
    if (this.pending.has(attemptId)) return;
    if (this.settledAttempts.delete(attemptId) || this.releasedAttempts.delete(attemptId)) {
      this.parent?.retireLocalAttempt(attemptId);
    }
  }

  /** Replace the retiring attempts with this authority's cumulative charge, once per payer. */
  adoptRetiredUsage(authority: object, total: { tokens: number; costMicros: number } | undefined,
    attempts: Iterable<string> = []): void {
    for (const id of attempts) {
      const settled = this.settledAttempts.get(id);
      if (settled && total) {
        this.consumedTokens -= settled.tokens;
        this.consumedCostMicros -= settled.costMicros;
      }
      this.settledAttempts.delete(id);
      this.pending.delete(id);
      this.releasedAttempts.delete(id);
    }
    if (!total) return;
    const prior = this.retired?.get(authority);
    if (prior && (prior.tokens > total.tokens || prior.costMicros > total.costMicros)) return;
    this.consumedTokens += total.tokens - (prior?.tokens ?? 0);
    this.consumedCostMicros += total.costMicros - (prior?.costMicros ?? 0);
    (this.retired ??= new WeakMap()).set(authority, total);
  }

  reserve(req: BudgetReservationRequest, grant?: BudgetReservationReceipt): BudgetReservationReceipt {
    this.closeExpiredHere(Date.now());
    if (this.releasedAttempts.has(req.attemptId)) {
      return {
        granted: false,
        reason: "budget_exceeded",
        reservedTokens: 0,
      };
    }
    const alreadySettled = this.settledAttempts.get(req.attemptId);
    if (alreadySettled) {
      return {
        granted: true,
        reservedTokens: alreadySettled.tokens,
        reservedCostMicros: alreadySettled.costMicros,
      };
    }
    const existing = this.pending.get(req.attemptId);
    if (existing && !grant) {
      return {
        granted: true,
        reservedTokens: existing.reservedTokens,
        ...(existing.costKnown && { reservedCostMicros: existing.reservedCostMicros }),
      };
    }

    const bounds = reservationAmounts(req, this.hardBudget && this.maxCostMicros !== undefined);
    if (!bounds) return { granted: false, reason: "cost_upper_bound_unverifiable", reservedTokens: 0 };
    // Rechecking a payer's grant replaces this attempt's estimate, never another attempt's hold.
    const reservedTokens = Math.max(bounds.reservedTokens, grant?.reservedTokens ?? 0);
    const reservedCostMicros = Math.max(bounds.reservedCostMicros, grant?.reservedCostMicros ?? 0);
    const costKnown = bounds.costKnown || grant?.reservedCostMicros !== undefined;
    if (grant && (!existing || !Number.isSafeInteger(reservedTokens) || !Number.isSafeInteger(reservedCostMicros))) {
      return { granted: false, reason: "budget_exceeded", reservedTokens: 0 };
    }

    if (this.hardBudget && this.maxTotalTokens !== undefined) {
      const projected =
        this.consumedTokens +
        this.transferredOutTokens +
        this.pendingTokenTotal() - (existing?.reservedTokens ?? 0) +
        reservedTokens;
      if (projected > this.maxTotalTokens) {
        return {
          granted: false,
          reason: "budget_exceeded",
          reservedTokens: 0,
        };
      }
    }

    if (this.hardBudget && this.maxCostMicros !== undefined) {
      const projectedCost =
        this.consumedCostMicros +
        this.transferredOutCostMicros +
        this.pendingCostTotal() - (existing?.reservedCostMicros ?? 0) +
        reservedCostMicros;
      if (projectedCost > this.maxCostMicros) {
        return {
          granted: false,
          reason: "budget_exceeded",
          reservedTokens: 0,
        };
      }
    }

    // Propagate atomically to root/parent lease first.
    if (this.parent) {
      const parentReceipt = this.parent.reserve(req, grant);
      if (!parentReceipt.granted) {
        return parentReceipt;
      }
    }

    this.pending.set(req.attemptId, {
      attemptId: req.attemptId,
      reservedTokens,
      reservedCostMicros,
      costKnown,
      conservativeRetained: false,
    });
    return {
      granted: true,
      reservedTokens,
      ...(costKnown && { reservedCostMicros }),
    };
  }

  settlementDeadline(attemptId: string) {
    return this.pending.get(attemptId)?.reconcileDeadlineMs ?? Date.now() + this.defaultReconcileWindowMs;
  }

  settle(input: BudgetSettlementInput): void {
    this.closeExpiredHere(Date.now());
    const { attemptId } = input;
    const hold = this.pending.get(attemptId);
    // A promoted run may be recovering a charge from its former payer.
    if (!hold) return;
    const usage = billableUsage(input);
    if (!usage.complete) {
      hold.conservativeRetained = true;
      hold.reconcileDeadlineMs ??= input.reconcileDeadlineMs ?? this.settlementDeadline(attemptId);
      Object.assign(hold, retainedAmounts(hold, usage));
      this.parent?.settle({ ...input, reconcileDeadlineMs: hold.reconcileDeadlineMs });
      return;
    }
    const { tokens, costMicros = 0 } = usage;
    this.consumedTokens += tokens;
    this.consumedCostMicros += costMicros;
    this.settledAttempts.set(attemptId, { tokens, costMicros });
    this.pending.delete(attemptId);
    this.parent?.settle(input);
    hold.onResolved?.deref()?.();
  }

  releaseUndelivered(attemptId: string, pendingOnly = false): void {
    if (this.settledAttempts.has(attemptId) || this.releasedAttempts.has(attemptId)) {
      return;
    }
    const res = this.pending.get(attemptId);
    if ((pendingOnly && !res) || res?.conservativeRetained) {
      return;
    }
    if (res) {
      this.pending.delete(attemptId);
    }
    // Tombstone even when invoked before a delayed reserve() completes so late grant is idempotently rejected.
    this.releasedAttempts.add(attemptId);
    this.parent?.releaseUndelivered(attemptId, pendingOnly);
    res?.onResolved?.deref()?.();
  }

  deriveChildLease(slice: {
    readonly childRunId: string;
    readonly maxTotalTokens?: number;
    readonly maxCostMicros?: number;
    readonly leaseId?: string;
    readonly hardBudget?: boolean;
  }): InMemoryBudgetLease {
    return new InMemoryBudgetLease({
      leaseId: slice.leaseId ?? runLeaseId(slice.childRunId),
      maxTotalTokens: slice.maxTotalTokens,
      maxCostMicros: slice.maxCostMicros,
      hardBudget: slice.hardBudget ?? (slice.maxTotalTokens !== undefined || slice.maxCostMicros !== undefined),
      parent: this,
      defaultReconcileWindowMs: this.defaultReconcileWindowMs,
    });
  }

  /** Reattaching after promotion changes the current payer, not the accepted
   * descendant's own identity or its accrued charges. */
  restoreChildLease(scope: PersistedBudgetScopeCap): InMemoryBudgetLease {
    const leaseId = childLeaseName(scope.scopeId);
    const child = this.deriveChildLease({ ...scope, childRunId: leaseId, leaseId });
    child.scopeId = scope.scopeId;
    return child;
  }

  /**
   * Closes any expired conservative missing-terminal-frame reservations at their upper bound
   * (marking them consumed so accounting converges without ever releasing them on cancel).
   */
  closeExpiredUnreconciled(nowMs = Date.now()): number {
    const closed = this.closeExpiredHere(nowMs);
    this.parent?.closeExpiredUnreconciled(nowMs);
    return closed;
  }

  private closeExpiredHere(nowMs: number): number {
    let closed = 0;
    for (const [attemptId, res] of this.pending.entries()) {
      if (
        res.conservativeRetained &&
        res.reconcileDeadlineMs !== undefined &&
        nowMs >= res.reconcileDeadlineMs
      ) {
        this.consumedTokens += res.reservedTokens;
        this.consumedCostMicros += res.reservedCostMicros;
        this.settledAttempts.set(attemptId, {
          tokens: res.reservedTokens,
          costMicros: res.reservedCostMicros,
          conservative: true,
        });
        this.pending.delete(attemptId);
        this.unreconciledClosedCount += 1;
        res.onResolved?.deref()?.();
        closed += 1;
      }
    }
    return closed;
  }

  get closedUnreconciledAttemptCount(): number {
    this.closeExpiredHere(Date.now());
    return this.unreconciledClosedCount;
  }

  // Hydration replays the same snapshot through several scopes and then the run itself.
  // Let all synchronous batches finish before folding their attempt details.
  private removeRestoredReservation(id: string): void {
    const notify = this.pending.get(id)?.onResolved?.deref();
    this.pending.delete(id);
    if (notify) queueMicrotask(notify);
  }

  /**
   * Re-hydrates persisted `budget_intent` records after a crash/restart so BOTH previously settled
   * usage AND unsettled conservative pending reservations (e.g. SIGKILL before `turn_end`) remain
   * accounted on this lease and any ancestor root lease (idempotent per `attemptId`).
   */
  restorePersistedAttempts(records: readonly PersistedBudgetIntentRecord[]): void {
    this.closeExpiredHere(Date.now());
    for (const rec of records) {
      if (rec.status === "released") {
        if (!this.settledAttempts.has(rec.attemptId)) {
          this.removeRestoredReservation(rec.attemptId);
          this.releasedAttempts.add(rec.attemptId);
        }
        this.parent?.restorePersistedAttempts([rec]);
        continue;
      }
      if (rec.status === "settled") {
        if (this.settledAttempts.has(rec.attemptId)) continue;
        const actualTokens = rec.actualTokens ?? 0;
        const actualCost = rec.actualCostMicros ?? 0;
        this.removeRestoredReservation(rec.attemptId);
        this.consumedTokens += actualTokens;
        this.consumedCostMicros += actualCost;
        this.settledAttempts.set(rec.attemptId, { tokens: actualTokens, costMicros: actualCost,
          ...(rec.usageUnknown && { conservative: true }) });
        if (rec.usageUnknown) this.unreconciledClosedCount++;
        this.parent?.restorePersistedAttempts([rec]);
        continue;
      }
      // `reserved` or `pending` without settlement -> restore conservative pending reservation!
      if (this.settledAttempts.has(rec.attemptId) || this.releasedAttempts.has(rec.attemptId)) continue;
      const previous = this.pending.get(rec.attemptId);
      const reservedTokens = Math.max(
        0,
        Math.ceil(rec.reservedTokens ?? rec.estimatedInputTokens + rec.effectiveMaxOutputTokens),
      );
      const reservedCostMicros = Math.max(0, Math.ceil(rec.reservedCostMicros ?? 0));
      this.pending.set(rec.attemptId, {
        attemptId: rec.attemptId,
        reservedTokens: Math.max(previous?.reservedTokens ?? 0, reservedTokens),
        reservedCostMicros: Math.max(previous?.reservedCostMicros ?? 0, reservedCostMicros),
        costKnown: rec.reservedCostMicros !== undefined,
        conservativeRetained: !!rec.conservativeSettled || (!rec.undelivered && (previous?.conservativeRetained ?? true)),
        onResolved: previous?.onResolved,
        reconcileDeadlineMs: previous?.reconcileDeadlineMs ?? rec.reconcileDeadlineMs,
      });
      this.parent?.restorePersistedAttempts([rec]);
    }
  }

  /** Re-applies persisted transferred-out budget slices idempotently on cold recovery of a parent run. */
  applyPersistedTransferOut(tokens?: number, costMicros?: number, transferId?: string): void {
    if (transferId !== undefined) {
      if (this.restoredTransferIds.has(transferId)) return;
      this.restoredTransferIds.add(transferId);
    }
    if (tokens !== undefined && Number.isFinite(tokens) && tokens > 0) {
      this.transferredOutTokens += Math.floor(tokens);
    }
    if (costMicros !== undefined && Number.isFinite(costMicros) && costMicros > 0) {
      this.transferredOutCostMicros += Math.floor(costMicros);
    }
  }

  /** Returns cumulative tokens & cost already carved out to detached background descendants. */
  getTransferredOutTotals(): { readonly tokens: number; readonly costMicros: number } {
    return {
      tokens: this.transferredOutTokens,
      costMicros: this.transferredOutCostMicros,
    };
  }

  /** Standalone leases have no journal. Only the authoritative coordinator may carve a journal-bound slice. */
  transferUnusedSliceOnce(input: {
    readonly transferId: string;
    readonly childRunId?: string;
    readonly childLease?: BudgetLease;
    readonly requestedMaxTotalTokens?: number;
    readonly requestedMaxCostMicros?: number;
  }) {
    const existing = this.completedTransfers.get(input.transferId);
    if (existing) return existing;

    let remainingTokens: number | undefined;
    let remainingCostMicros: number | undefined;
    for (let node: InMemoryBudgetLease | undefined = this; node; node = node.parent) {
      if (!node.hardBudget) continue;
      node.closeExpiredHere(Date.now());
      if (node.maxTotalTokens !== undefined) remainingTokens = transferable(remainingTokens,
        node.maxTotalTokens - node.consumedTokens - node.transferredOutTokens - node.pendingTokenTotal());
      if (node.maxCostMicros !== undefined) remainingCostMicros = transferable(remainingCostMicros,
        node.maxCostMicros - node.consumedCostMicros - node.transferredOutCostMicros - node.pendingCostTotal());
    }

    const child = input.childLease?.snapshot();
    const { transferredTokens, transferredCostMicros } = previewBudgetTransfer(
      { maxTotalTokens: input.requestedMaxTotalTokens, maxCostMicros: input.requestedMaxCostMicros },
      {
        remainingTokens, remainingCostMicros,
        childRemainingTokens: child?.hardBudget && child.maxTotalTokens !== undefined
          ? child.maxTotalTokens - child.consumedTokens - child.reservedPendingTokens - (child.transferredOutTokens ?? 0) : undefined,
        childRemainingCostMicros: child?.hardBudget && child.maxCostMicros !== undefined
          ? child.maxCostMicros - child.consumedCostMicros - child.reservedPendingCostMicros - (child.transferredOutCostMicros ?? 0) : undefined,
      },
    );
    this.ensureCommittedExternalTransfer({
      transferId: input.transferId, childRunId: input.childRunId,
      committedTokens: transferredTokens, committedCostMicros: transferredCostMicros,
    });
    return this.completedTransfers.get(input.transferId)!;
  }

  /**
   * Idempotently realizes an already-committed journal detach transfer (`transferId`) without
   * double-deducting `transferredOut` or re-clamping against post-deduction remaining headroom!
   */
  ensureCommittedExternalTransfer(input: {
    readonly transferId: string;
    readonly childRunId?: string;
    readonly committedTokens?: number;
    readonly committedCostMicros?: number;
  }): InMemoryBudgetLease {
    const existing = this.completedTransfers.get(input.transferId);
    if (existing) {
      return existing.detachedLease;
    }
    let anc: InMemoryBudgetLease | undefined = this;
    while (anc) {
      anc.applyPersistedTransferOut(
        input.committedTokens,
        input.committedCostMicros,
        input.transferId,
      );
      anc = anc.parent;
    }
    const detachedLease = InMemoryBudgetLease.fromTransfer(input.childRunId, {
      transferredTokens: input.committedTokens, transferredCostMicros: input.committedCostMicros,
    }, this.getLineageScopes(true)[0], this.defaultReconcileWindowMs);
    this.completedTransfers.set(input.transferId, {
      ...(input.committedTokens !== undefined ? { transferredTokens: input.committedTokens } : {}),
      ...(input.committedCostMicros !== undefined
        ? { transferredCostMicros: input.committedCostMicros }
        : {}),
      detachedLease,
    });
    return detachedLease;
  }

  snapshot(): BudgetSnapshot {
    this.closeExpiredHere(Date.now());
    const parent = this.parent?.snapshot();
    const ancestorExceeded = parent !== undefined && isHardBudgetExceeded(parent);
    // The path can require metering without making this node's soft reference a ceiling.
    const showBounds = this.hardBudget || !parent?.hardBudget;
    return {
      ...(showBounds && this.maxTotalTokens !== undefined ? { maxTotalTokens: this.maxTotalTokens } : {}),
      ...(showBounds && this.maxCostMicros !== undefined ? { maxCostMicros: this.maxCostMicros } : {}),
      hardBudget: this.hardBudget || Boolean(parent?.hardBudget),
      consumedTokens: this.consumedTokens,
      reservedPendingTokens: this.pendingTokenTotal(true),
      consumedCostMicros: this.consumedCostMicros,
      reservedPendingCostMicros: this.pendingCostTotal(true),
      ...(this.transferredOutTokens > 0
        ? { transferredOutTokens: this.transferredOutTokens }
        : {}),
      ...(this.transferredOutCostMicros > 0
        ? { transferredOutCostMicros: this.transferredOutCostMicros }
        : {}),
      ...(ancestorExceeded ? { ancestorHardBudgetExceeded: true } : {}),
    };
  }

  private pendingTokenTotal(committedOnly = false): number {
    let total = 0;
    for (const p of this.pending.values()) {
      if (!committedOnly || !p.submittingTo) total += p.reservedTokens;
    }
    return total;
  }

  private pendingCostTotal(committedOnly = false): number {
    let total = 0;
    for (const p of this.pending.values()) {
      if (!committedOnly || !p.submittingTo) total += p.reservedCostMicros;
    }
    return total;
  }
}

// ─── Default Zero-Escalation PolicyGate (§4.2 1.2) ───

export interface DefaultPolicyGateOptions {
  readonly allowedTools?: Iterable<string>;
  readonly terminateAfterTools?: Iterable<string>;
  readonly approvalRequiredTools?: Iterable<string>;
}

/**
 * Default zero-implicit-escalation PolicyGate:
 *   - Only allows tools explicitly present in the granted tool list;
 *   - Supports real-time revocation (immediately blocks post-discovery/post-plan dispatches);
 *   - Supports pre-dispatch `terminateAfterCall: true` binding on non-pure_read calls.
 */
export class DefaultPolicyGate implements PolicyGate {
  private readonly declared: Set<string>;
  private allowed: Set<string>;
  private readonly revoked = new Set<string>();
  private readonly terminateAfter: Set<string>;
  private readonly requireApproval: Set<string>;
  private revCounter = 1;

  constructor(options: DefaultPolicyGateOptions = {}) {
    this.declared = new Set(options.allowedTools ?? []);
    this.allowed = this.declared;
    this.terminateAfter = new Set(options.terminateAfterTools ?? []);
    this.requireApproval = new Set(options.approvalRequiredTools ?? []);
  }

  policyRev(): string {
    return `policy-rev-${this.revCounter}`;
  }

  getDeclaredTools(): readonly string[] {
    return [...this.declared].sort((a, b) => a.localeCompare(b, "en-US"));
  }

  getAllowedTools(): readonly string[] {
    return [...this.allowed].filter(name => !this.revoked.has(name)).sort((a, b) => a.localeCompare(b, "en-US"));
  }

  ruleTerms() {
    return {
      ...(this.requireApproval.size && { approvalRequiredTools: [...this.requireApproval].sort() }),
      ...(this.terminateAfter.size && { terminateAfterTools: [...this.terminateAfter].sort() }),
    };
  }

  get authorityId(): string | undefined {
    if (!this.hasApprovalOrTerminateRules()) return undefined;
    return JSON.stringify(["default", [...this.requireApproval].sort(), [...this.terminateAfter].sort()]);
  }

  hasApprovalOrTerminateRules(): boolean {
    return this.requireApproval.size > 0 || this.terminateAfter.size > 0;
  }

  grantTool(toolName: string): void {
    if (this.allowed === this.declared && !this.allowed.has(toolName)) this.allowed = new Set(this.declared);
    this.allowed.add(toolName);
    this.revoked.delete(toolName);
    this.revCounter += 1;
  }

  revokeTool(toolName?: string): void {
    if (toolName) {
      this.revoked.add(toolName);
    } else {
      for (const name of this.allowed) {
        this.revoked.add(name);
      }
    }
    this.revCounter += 1;
  }

  revokeAll(): void {
    for (const name of this.allowed) {
      this.revoked.add(name);
    }
    this.revCounter += 1;
  }

  authorize(ctx: PolicyAuthorizationContext): PolicyDecision {
    const rev = this.policyRev();
    if (this.revoked.has(ctx.toolName)) {
      return {
        decision: "deny",
        reason: `Permission revoked for tool "${ctx.toolName}".`,
        policyRev: rev,
      };
    }
    if (!this.allowed.has(ctx.toolName)) {
      return ungrantedTool(ctx.toolName, rev);
    }
    const terminate = this.terminateAfter.has(ctx.toolName) && ctx.effectClass !== "pure_read";
    if (this.requireApproval.has(ctx.toolName)) {
      return {
        decision: "require_approval",
        policyRev: rev,
        ...(terminate ? { terminateAfterCall: true } : {}),
        ticket: {
          requestId: `appr-${ctx.callKey}`,
          toolName: ctx.toolName,
          toolVersion: ctx.toolVersion,
          targetResources: ctx.targetResources,
          effectClass: ctx.effectClass,
          argsDigest: ctx.argsDigest,
          deadlineMs: Date.now() + 60_000,
          requiresCrossRestartDurability: true,
        },
      };
    }
    return {
      decision: "allow",
      policyRev: rev,
      ...(terminate ? { terminateAfterCall: true } : {}),
    };
  }

  reauthorizeOnAcquire(
    ctx: PolicyAuthorizationContext & { readonly approvedRequestId?: string },
  ): PolicyDecision {
    const decision = this.authorize(ctx);
    if (decision.decision !== "require_approval" || decision.ticket.requestId !== ctx.approvedRequestId)
      return decision;
    return { decision: "allow", policyRev: decision.policyRev,
      ...(decision.terminateAfterCall && { terminateAfterCall: true }) };
  }
}

/**
 * Cross-engine / cross-process shared-root budget arbiter wrapping an `InMemoryBudgetLease`
 * when backed by a durable `JournalPort` supporting `reserveSharedRootBudget`:
 *   - Updates the underlying `InMemoryBudgetLease` in place (preserving caller `snapshot()` &
 *     foreground child slice derivation semantics);
 *   - Atomically arbitrates global root & run-slice ceilings inside `FileTransactionalJournal`'s
 *     exclusive transaction lock so two cold-resuming engine instances can NEVER double-spend
 *     a shared root budget!
 */
export class JournalBackedSharedBudgetLease implements BudgetLease {
  constructor(
    readonly innerLease: InMemoryBudgetLease,
    private readonly journal: JournalPort,
    private readonly coordinator: SharedBudgetLineageCoordinator,
  ) {}

  getRootBudgetInfo(): {
    readonly rootLeaseId: string;
    readonly rootMaxTotalTokens?: number;
    readonly rootMaxCostMicros?: number;
  } {
    return this.innerLease.getRootBudgetInfo();
  }

  getLineageScopes(): readonly PersistedBudgetScopeCap[] {
    return this.innerLease.getLineageScopes();
  }

  get canReserveAtomically(): boolean {
    return this.journal.commitMultiRun !== undefined;
  }

  async reserve(
    req: BudgetReservationRequest & { tokenUpperBoundKnown?: boolean }, writerEpoch?: number,
    grant?: BudgetReservationReceipt, external = false, channel?: RunCommitChannel,
    resolvePayer?: () => Promise<JournalBackedSharedBudgetLease>,
  ): Promise<BudgetReservationReceipt> {
    // For a joint reservation the journal owns the grant. Do not expose a
    // speculative hold on the foreground lease while the transaction is in flight.
    let owner: JournalBackedSharedBudgetLease = this;
    const local = channel ? undefined : await this.innerLease.reserve(req, grant);
    const bounds = local ?? reservationAmounts(req, false);
    if (!bounds) return { granted: false, reason: "budget_exceeded", reservedTokens: 0 };
    const lineageScopes = this.innerLease.getLineageScopes();
    try {
      const sharedRes = await this.coordinator.reserveSharedRootBudget({
        rootLeaseId: lineageScopes[0]!.scopeId,
        writerEpoch,
        external,
        ...(channel && { reservation: { channel, request: req, lease: this.innerLease,
          rebind: resolvePayer && (async () => {
            owner = await resolvePayer();
            return owner.innerLease;
          }),
        } }),
        recheck: grant !== undefined,
        runId: req.runId,
        attemptId: req.attemptId,
        reservedTokens: bounds.reservedTokens,
        reservedCostMicros: "costKnown" in bounds && !bounds.costKnown ? undefined : bounds.reservedCostMicros,
        tokenUpperBoundKnown: req.tokenUpperBoundKnown,
        localDenial: local && !local.granted ? local.reason ?? "budget_exceeded" : undefined,
        lineageScopes,
      });
      if (!sharedRes.granted) {
        if (!grant && local?.granted) this.innerLease.releaseUndelivered(req.attemptId);
        return sharedRes;
      }
      const receipt = local ?? sharedRes;
      const revoke = () => owner.releaseUndelivered(req.attemptId);
      if (writerEpoch !== undefined && !this.journal.isDurable) {
        this.coordinator.trackLocalAttempt(req.runId, req.attemptId, owner.innerLease, writerEpoch);
      }
      return { ...receipt, revoke };
    } catch (err) {
      if (!grant && local?.granted) this.innerLease.releaseUndelivered(req.attemptId);
      throw err;
    }
  }

  async settle(input: BudgetSettlementInput, outcome?: import("./contracts.js").JournalTransactionOperation): Promise<void> {
    const usage = billableUsage(input);
    const reconcileDeadlineMs = usage.complete ? undefined :
      input.reconcileDeadlineMs ?? this.innerLease.settlementDeadline(input.attemptId);
    this.innerLease.settle({ ...input, reconcileDeadlineMs });
    await this.coordinator.settleSharedRootBudget({
      rootLeaseId: this.innerLease.getRootBudgetInfo().rootLeaseId, attemptId: input.attemptId,
      actualTokens: usage.tokens, actualCostMicros: usage.costMicros,
      conservativeRetained: !usage.complete, reconcileDeadlineMs, outcome,
    });
  }

  async checkSharedBalance(runId: string): Promise<boolean> {
    const root = this.innerLease.getRootBudgetInfo().rootLeaseId;
    return this.coordinator.isHardBudgetExceeded(root, runId);
  }

  async releaseUndelivered(attemptId: string): Promise<void> {
    this.innerLease.releaseUndelivered(attemptId, !this.journal.isDurable);
    const rootInfo = this.innerLease.getRootBudgetInfo();
    await this.coordinator.releaseSharedRootBudget({
      rootLeaseId: rootInfo.rootLeaseId,
      attemptId,
    });
  }

  deriveChildLease(slice: {
    readonly childRunId: string;
    readonly maxTotalTokens?: number;
    readonly maxCostMicros?: number;
  }): BudgetLease {
    const childInner = this.innerLease.deriveChildLease(slice);
    return wrapWithSharedJournalRootBudget(childInner, this.journal, this.coordinator);
  }

  snapshot(): BudgetSnapshot {
    return this.innerLease.snapshot();
  }
}

type Slice = NonNullable<SubRunSpec["budgetSlice"]>;
type ChildBudget = Slice & { readonly childRunId: string };
type Meter = InMemoryBudgetLease | JournalBackedSharedBudgetLease;

export function freezeBudgetSlice(slice: Slice): Slice {
  const { maxTotalTokens, maxCostMicros } = slice;
  for (const n of [maxTotalTokens, maxCostMicros]) {
    if (n !== undefined && (!Number.isSafeInteger(n) || n < 0)) {
      throw new RangeError("Child budget ceilings must be nonnegative safe integers.");
    }
  }
  return Object.freeze({
    ...(maxTotalTokens !== undefined && { maxTotalTokens }),
    ...(maxCostMicros !== undefined && { maxCostMicros }),
  });
}

// A hard external account uses the same admission meter as its children. It remains
// the sole payer. The meter protects known charges while the payer is unreachable.
const externalMeters = new WeakMap<BudgetLease, InMemoryBudgetLease>();

export function bindOpeningBudget(lease: BudgetLease) {
  if (lease instanceof InMemoryBudgetLease || lease instanceof JournalBackedSharedBudgetLease ||
      lease instanceof ExternalBudgetLease) return lease;
  const limits = lease.snapshot();
  let meter = externalMeters.get(lease);
  if (!meter && limits.hardBudget && (limits.maxTotalTokens !== undefined || limits.maxCostMicros !== undefined)) {
    meter = new InMemoryBudgetLease({
      ...(lease.authorityId !== undefined && { leaseId: JSON.stringify(["external", lease.authorityId]) }),
      hardBudget: true, maxTotalTokens: limits.maxTotalTokens, maxCostMicros: limits.maxCostMicros,
    });
    externalMeters.set(lease, meter);
  }
  return new ExternalBudgetLease(lease, lease, meter, limits);
}

export function deriveChildBudget(parent: BudgetLease, childRunId: string, slice?: Slice): BudgetLease {
  return bindOpeningBudget(parent).deriveChildLease(Object.freeze({ childRunId, ...slice }));
}

/** Only the external account pays. A child meter retains usage for subsequent limits. */
export class ExternalBudgetLease implements BudgetLease {
  readonly authorityId?: string;
  readonly terms: BudgetTerms;

  constructor(
    readonly root: BudgetLease,
    readonly payer = root,
    readonly meter?: Meter,
    accepted?: PersistedBudgetSpec["externalRoot"],
  ) {
    this.authorityId = root.authorityId;
    const { hardBudget, maxTotalTokens, maxCostMicros } = accepted ?? root.snapshot();
    this.terms = { hardBudget, ...(maxTotalTokens !== undefined && { maxTotalTokens }),
      ...(maxCostMicros !== undefined && { maxCostMicros }) };
  }

  deriveChildLease(slice: ChildBudget): ExternalBudgetLease {
    const delegated = this.payer.deriveChildLease?.(slice);
    // An implementation lease may carry a stricter limit, but cannot replace the external account.
    const payer = delegated && delegated.authorityId === this.authorityId && !unwrapInMemoryBudgetLease(delegated)
      ? delegated : this.payer;
    const extra = delegated && delegated !== this.payer ? delegated.snapshot() : undefined;
    const tighten = (requested?: number, additional?: number) =>
      !extra?.hardBudget || additional === undefined ? requested :
        requested === undefined ? additional : Math.min(requested, additional);
    const maxTotalTokens = tighten(slice.maxTotalTokens, extra?.maxTotalTokens);
    const maxCostMicros = tighten(slice.maxCostMicros, extra?.maxCostMicros);
    // Even an initially uncapped child can be rebound to a stricter client after compaction.
    const local = unwrapInMemoryBudgetLease(this.meter) ?? InMemoryBudgetLease.forRun();
    const meter = local.deriveChildLease({ childRunId: slice.childRunId, maxTotalTokens, maxCostMicros });
    return new ExternalBudgetLease(this.root, payer, meter, this.terms);
  }

  async reserve(req: BudgetReservationRequest, epoch?: number): Promise<BudgetReservationReceipt> {
    const { payer, meter } = this;
    const root = this.root.snapshot();
    const live = payer === this.root ? root : payer.snapshot();
    if (isHardBudgetExceeded(root) || isHardBudgetExceeded(live)) {
      return { granted: false, reason: "budget_exceeded", reservedTokens: 0 };
    }
    if (!reservationAmounts(req, [this.terms, root, live].some(s => s.hardBudget && s.maxCostMicros !== undefined))) {
      return { granted: false, reason: "cost_upper_bound_unverifiable", reservedTokens: 0 };
    }
    if (!meter) return payer.reserve(req);
    const hold = (grant?: BudgetReservationReceipt) => meter instanceof JournalBackedSharedBudgetLease
      ? meter.reserve(req, epoch, grant, true) : meter.reserve(req, grant);
    const estimate = await hold();
    if (!estimate.granted) return estimate;
    if (req.abortSignal?.aborted) {
      await meter.releaseUndelivered(req.attemptId);
      return { granted: false, reason: "budget_exceeded", reservedTokens: 0 };
    }
    const receipt = await payer.reserve(req);
    if (!receipt.granted) {
      await meter.releaseUndelivered(req.attemptId);
      return receipt;
    }
    // The normal bounded reconciler also owns an oversized or late grant.
    const revoke = async () => {
      if (receipt.revoke) await receipt.revoke();
      else await payer.releaseUndelivered(req.attemptId);
      await meter.releaseUndelivered(req.attemptId);
    };
    const checked = await hold(receipt);
    return { ...checked, revoke };
  }

  async releaseUndelivered(id: string): Promise<void> {
    await this.payer.releaseUndelivered(id);
    await this.meter?.releaseUndelivered(id);
  }

  async pay(input: BudgetSettlementInput): Promise<void> {
    const { complete, costMicros } = billableUsage(input);
    await this.payer.settle(complete && costMicros !== undefined && input.usage
      ? { ...input, usage: { ...input.usage, costMicros } } : { ...input, terminalUsageMissing: !complete });
  }

  async settle(input: BudgetSettlementInput): Promise<void> {
    await this.pay(input);
    await this.meter?.settle(input);
  }

  snapshot(): BudgetSnapshot {
    const root = this.root.snapshot();
    if (!this.meter && this.payer === this.root) return root;
    const live = this.payer === this.root ? root : this.payer.snapshot();
    const current = this.meter?.snapshot() ?? live;
    const { maxTotalTokens: _tokens, maxCostMicros: _cost, ...unbounded } = current;
    return {
      ...(current.hardBudget || (!root.hardBudget && !live.hardBudget) ? current : unbounded),
      hardBudget: current.hardBudget || root.hardBudget || live.hardBudget,
      ...((isHardBudgetExceeded(root) || isHardBudgetExceeded(live)) && { ancestorHardBudgetExceeded: true }),
    };
  }
}

export function unwrapInMemoryBudgetLease(
  lease: BudgetLease | undefined,
): InMemoryBudgetLease | undefined {
  if (!lease) return undefined;
  if (lease instanceof InMemoryBudgetLease) return lease;
  if (lease instanceof JournalBackedSharedBudgetLease) return lease.innerLease;
  return undefined;
}

export async function paymentSnapshot(lease: BudgetLease, runId: string): Promise<BudgetSnapshot> {
  const local = lease.snapshot();
  const meter = lease instanceof ExternalBudgetLease ? lease.meter : lease;
  if (!(meter instanceof JournalBackedSharedBudgetLease) || isHardBudgetExceeded(local) ||
      !await meter.checkSharedBalance(runId)) return local;
  return { ...local, ancestorHardBudgetExceeded: true };
}

export function wrapWithSharedJournalRootBudget(
  lease: BudgetLease,
  journal: JournalPort,
  coordinator: SharedBudgetLineageCoordinator,
): BudgetLease {
  const local = lease instanceof ExternalBudgetLease ? lease.meter : lease;
  if (!(local instanceof InMemoryBudgetLease) || local === lease && local.isRunOnly) return lease;
  // Every shared meter participates in the same expiry and retirement protocol.
  coordinator.bindMemoryLease(local);
  const meter = new JournalBackedSharedBudgetLease(local, journal, coordinator);
  return lease instanceof ExternalBudgetLease ? new ExternalBudgetLease(lease.root, lease.payer, meter, lease.terms) : meter;
}
