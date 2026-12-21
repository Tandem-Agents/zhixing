import crypto from "node:crypto";
import { getTotalTokens } from "./contracts.js";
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
  if (!pricing) return quoted;
  if (!usage.authoritative || usage.unattributedTokens) {
    return Math.max(quoted ?? 0, calculateUpperBoundCostMicros(totalInputTokens, outputTokens, pricing, usage.unattributedTokens));
  }
  if (quoted !== undefined) return quoted;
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
  return Math.ceil((input + output) / 1_000_000);
}

export function calculateUpperBoundCostMicros(
  estimatedInputTokens: number,
  effectiveMaxOutputTokens: number,
  pricing: ModelPricingRates,
  unattributedTokens = 0,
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
    Math.max(0, effectiveMaxOutputTokens) * worstOutputRate +
    Math.max(0, unattributedTokens) * Math.max(worstInputRate, worstOutputRate);
  return Math.ceil(raw / 1_000_000);
}

// ─── Attempt-Level BudgetLease (§4.2 1.2, 3.3, 5.3 S5) ───

type BudgetPurpose = "admission" | "settlement";
type Headroom = { tokens: number; cost: number; ancestorExceeded?: boolean };

// An unknown price prevents proving room for a new spend. Only known
// charges can prove that a request already sent exceeded its ceiling.
function chargeCost(cost: number, purpose: BudgetPurpose, unknown?: boolean) {
  return unknown && purpose === "admission" ? Infinity : cost;
}

function snapshotCost(snap: BudgetSnapshot, purpose: BudgetPurpose) {
  return chargeCost(snap.consumedCostMicros + snap.reservedPendingCostMicros + (snap.transferredOutCostMicros ?? 0),
    purpose, snap.costUnknown);
}

function unverifiedCostLimit(snap: BudgetSnapshot) {
  return snap.ancestorCostUnverifiable || (snap.hardBudget && snap.maxCostMicros !== undefined && snap.costUnknown);
}

function balance(snap: BudgetSnapshot, purpose: BudgetPurpose = "admission"): Headroom {
  return {
    tokens: snap.hardBudget && snap.maxTotalTokens !== undefined
      ? snap.maxTotalTokens - snap.consumedTokens - snap.reservedPendingTokens - (snap.transferredOutTokens ?? 0) : Infinity,
    cost: purpose === "admission" && unverifiedCostLimit(snap) ? -Infinity :
      snap.hardBudget && snap.maxCostMicros !== undefined ? snap.maxCostMicros - snapshotCost(snap, "settlement") : Infinity,
    ancestorExceeded: snap.ancestorHardBudgetExceeded,
  };
}

function tighter(left: Headroom, right: Headroom): Headroom {
  return { tokens: Math.min(left.tokens, right.tokens), cost: Math.min(left.cost, right.cost),
    ancestorExceeded: left.ancestorExceeded || right.ancestorExceeded };
}

function exhausted(room: Headroom) {
  return room.ancestorExceeded === true || room.tokens < 0 || room.cost < 0;
}

export function isHardBudgetExceeded(snap: BudgetSnapshot): boolean {
  return exhausted(balance(snap, "settlement"));
}

function admissionRoom(lease: BudgetLease) {
  const external = lease instanceof ExternalBudgetLease ? lease : undefined;
  const local = unwrapInMemoryBudgetLease(external ? external.meter : lease);
  if (!external) return local?.headroom() ?? balance(lease.snapshot());
  let room = balance(external.account());
  if (external.payer !== external.root) room = tighter(room, balance(external.payer.snapshot()));
  return local ? tighter(room, local.headroom()) : room;
}

export function budgetBlocksStart(lease: BudgetLease) {
  return exhausted(admissionRoom(lease));
}

/** Measure an adjustable output once. The authority rechecks the actual reservation atomically. */
export async function modelHeadroom(lease: BudgetLease, runId: string): Promise<Headroom> {
  const meter = lease instanceof ExternalBudgetLease ? lease.meter : lease;
  const room = admissionRoom(lease);
  return meter instanceof JournalBackedSharedBudgetLease ? tighter(room, await meter.headroom(runId)) : room;
}

export function affordableOutput(room: Headroom, input: number, limit: number, pricing?: ModelPricingRates) {
  let high = Math.min(limit, room.tokens - Math.ceil(input));
  if (!pricing || !Number.isFinite(room.cost)) return high;
  let low = 0;
  while (low < high) {
    const n = low + Math.ceil((high - low) / 2);
    if (calculateUpperBoundCostMicros(input, n, pricing) <= room.cost) low = n;
    else high = n - 1;
  }
  return low;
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
const accountBalance = Symbol("accountBalance");
const trackGrant = Symbol("trackGrant");
const acknowledged = Symbol("acknowledged");
type Claim = { tokens: number; costMicros: number; grantedTokens: number; grantedCost: number };
export const submitting = Symbol("submitting");

interface PendingReservation {
  readonly attemptId: string;
  submittingTo?: object;
  readonly commitment?: BudgetReservationRequest["commitment"];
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
  const tokens = usage ? getTotalTokens(usage) : 0;
  const costMicros = usage && usageCostMicros(usage, pricing);
  const complete = !input.terminalUsageMissing && usage?.authoritative === true && !usage.unattributedTokens;
  return { tokens, costMicros, complete };
}

type HeldAmounts = Pick<PersistedBudgetIntentRecord, "reservedTokens" | "reservedCostMicros" | "actualCostMicros">;

export function retainedAmounts(hold: HeldAmounts, usage: { tokens: number; costMicros?: number },
  quotedCostMicros = hold.reservedCostMicros): HeldAmounts {
  const reservedTokens = Math.max(hold.reservedTokens, usage.tokens);
  // A later breakdown can refine the price, down to the original grant.
  if (quotedCostMicros !== undefined)
    return { reservedTokens, reservedCostMicros: Math.max(quotedCostMicros, usage.costMicros ?? 0) };
  // A reading without a quote proves a minimum, even after expiry.
  return { reservedTokens, ...((hold.actualCostMicros !== undefined || usage.costMicros !== undefined) &&
    { actualCostMicros: Math.max(hold.actualCostMicros ?? 0, usage.costMicros ?? 0) }) };
}

export function attemptDebit(entry: HeldAmounts & Pick<PersistedBudgetIntentRecord, "status" | "usageUnknown" | "actualTokens">,
  purpose: BudgetPurpose = "settlement"): Debit {
  const settled = entry.status === "settled";
  const verified = settled && !entry.usageUnknown ? entry.actualCostMicros : entry.reservedCostMicros;
  return {
    tokens: settled ? entry.actualTokens ?? 0 : entry.reservedTokens,
    costMicros: chargeCost(Math.max(verified ?? 0, entry.actualCostMicros ?? 0), purpose, verified === undefined),
    costUnknown: verified === undefined,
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
  purpose: BudgetPurpose = "admission") {
  const usageByScopeId = new Map<string, { tokens: number; cost: number }>();
  for (const [scope, paid] of Object.entries(doc.retiredByScopeId ?? {})) {
    usageByScopeId.set(scope, { tokens: paid.tokens, cost: chargeCost(paid.costMicros, purpose, paid.costUnknown) });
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
    const { tokens, costMicros: cost } = attemptDebit(att, purpose);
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
    const source = binding(authority, doc.rootLeaseId, sid);
    const account = local?.[connectedAccount](sid) ?? source?.account.deref()?.current;
    const extra = account?.outside(doc, authority, replacingAttempt, source?.retired);
    const used = usageByScopeId.get(sid);
    const out = doc.detachedOutByScopeId[sid];
    const tokens = sid === doc.rootLeaseId ? globalTokens : (used?.tokens ?? 0) + (out?.tokens ?? 0);
    const cost = sid === doc.rootLeaseId ? globalCost : (used?.cost ?? 0) + (out?.costMicros ?? 0);
    return { tokens: tokens + (extra?.tokens ?? 0), cost: cost + chargeCost(extra?.costMicros ?? 0, purpose, extra?.costUnknown) };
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

/** Root client limits apply to existing total spend, not a fresh allowance
 * and not every client that happens to use this account. */
export function scopeCeiling(doc: RootBudgetCoordDoc, id: string, runId: string,
  local?: InMemoryBudgetLease, base = Object.hasOwn(doc.scopeCaps, id) ? doc.scopeCaps[id] : undefined) {
  const linked = local?.[connectedAccount](id);
  let tokens = Math.min(base?.maxTotalTokens ?? Infinity, linked?.maxTokens ?? Infinity);
  let cost = Math.min(base?.maxCostMicros ?? Infinity, linked?.maxCost ?? Infinity);
  if (id === doc.rootLeaseId) {
    let key: string | undefined = runId;
    let visited: Set<string> | undefined;
    while (key !== undefined && Object.hasOwn(doc.runs, key)) {
      const run: RootBudgetCoordDoc["runs"][string] = doc.runs[key]!;
      if (!run.clientCap) break;
      if (visited?.has(key)) throw new Error("Cyclic budget ancestry.");
      (visited ??= new Set()).add(key);
      tokens = Math.min(tokens, run.clientCap.maxTotalTokens ?? Infinity);
      cost = Math.min(cost, run.clientCap.maxCostMicros ?? Infinity);
      key = run.parentRunId;
    }
  }
  return tokens < Infinity || cost < Infinity
    ? budgetScope(id, true, tokens < Infinity ? tokens : undefined, cost < Infinity ? cost : undefined) : base;
}

/** Called on the committed coordination row under the same lock as the execution start. */
export function sharedBudgetExceeded(row: Readonly<Record<string, unknown>> | undefined, runId: string,
  purpose: BudgetPurpose = "admission", attemptId?: string, lease?: BudgetLease): boolean {
  return exhausted(sharedHeadroom(row, runId, purpose, attemptId, lease));
}

export function sharedHeadroom(row: Readonly<Record<string, unknown>> | undefined, runId: string,
  purpose: BudgetPurpose = "admission", attemptId?: string, lease?: BudgetLease): Headroom {
  const room = { tokens: Infinity, cost: Infinity };
  if (!row) return room;
  const doc = row as unknown as RootBudgetCoordDoc;
  const meter = lease instanceof ExternalBudgetLease ? lease.meter : lease;
  const local = meter instanceof JournalBackedSharedBudgetLease ? meter : undefined;
  const paying = new Set(activeScopes(doc, runId, attemptId).scopes);
  const { charged } = accountUsage(doc, paying, undefined, undefined, purpose);
  for (const id of paying) {
    const cap = scopeCeiling(doc, id, runId, local?.innerLease);
    if (!cap || cap.hardBudget === false) continue;
    let { tokens, cost } = charged(id, local?.innerLease, local?.accountingAuthority);
    if (id === doc.rootLeaseId && lease instanceof ExternalBudgetLease) {
      const payer = lease.account();
      tokens = Math.max(tokens, payer.consumedTokens + payer.reservedPendingTokens + (payer.transferredOutTokens ?? 0));
      cost = Math.max(cost, snapshotCost(payer, purpose));
    }
    if (cap.maxTotalTokens !== undefined) room.tokens = Math.min(room.tokens, cap.maxTotalTokens - tokens);
    if (cap.maxCostMicros !== undefined) room.cost = Math.min(room.cost, cap.maxCostMicros - cost);
  }
  return room;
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

/** Missing and soft reference amounts cannot relax an existing hard limit. */
export function narrowsBudget(current: PersistedBudgetScopeCap | undefined, next: PersistedBudgetScopeCap) {
  return next.hardBudget === true && (current?.hardBudget !== true ||
    (next.maxTotalTokens ?? Infinity) < (current.maxTotalTokens ?? Infinity) ||
    (next.maxCostMicros ?? Infinity) < (current.maxCostMicros ?? Infinity));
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
  const present = values.filter((value): value is number => value !== undefined && value < Infinity);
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

type Debit = { readonly tokens: number; readonly costMicros: number; readonly costUnknown?: boolean };
type Receipts = {
  readonly paid: Map<string, Debit>;
  readonly held: Map<string, PendingReservation>;
  readonly transfers: Map<string, Debit>;
  tokens: number;
  costMicros: number;
  costUnknown?: boolean;
};

// A lease links all ledgers on which it is used. A declared name links
// aliases only within one journal. Keep the receipts, never an engine or
// a journal, alive for as long as the connected account needs them.
type Binding = { readonly account: WeakRef<LiveAccount>; retired?: Debit; loaded?: true };
type AccountIndex = Map<string, Binding>;
const bindings = new WeakMap<object, AccountIndex>();
const retiredBindings = new FinalizationRegistry<{ registry: WeakRef<AccountIndex>; key: string }>(
  ({ registry, key }) => {
    const map = registry.deref();
    if (!map?.get(key)?.account.deref()) map?.delete(key);
  },
);

function binding(authority: object | undefined, root: string, scope: string) {
  return authority && bindings.get(authority)?.get(JSON.stringify([root, scope]));
}

/** Only pre-existing entries and direct journal grants lack a live lease
 * receipt. Import their original keys once, then consume later receipts by key. */
export function accountEntries(authority: object, doc: RootBudgetCoordDoc, scopes: Iterable<string>,
  update?: { readonly attemptId: string; readonly direct?: boolean }) {
  for (const sid of scopes) {
    const source = binding(authority, doc.rootLeaseId, sid);
    const account = source?.account.deref()?.current;
    if (!source || !account) continue;
    if (update) {
      if (update.direct || account.imported.has(update.attemptId)) account.accept(doc.attempts[update.attemptId]!);
      continue;
    }
    if (source.loaded) continue;
    source.loaded = true;
    const cap = doc.scopeCaps[sid];
    account.maxTokens = Math.min(account.maxTokens, cap?.maxTotalTokens ?? Infinity);
    account.maxCost = Math.min(account.maxCost, cap?.maxCostMicros ?? Infinity);
    const detached = new Set<string>();
    for (const move of Object.values(doc.promotedByRunId)) {
      if (move.ownScopeId !== doc.rootLeaseId) detached.add(move.ownScopeId);
      if (move.debitScopeIds?.includes(sid)) account.transferred(move.transferId, move);
    }
    for (const entry of Object.values(doc.attempts)) {
      if (!entry.scopeIds.includes(sid) || (sid === doc.rootLeaseId && entry.scopeIds.some(s => detached.has(s)))) continue;
      account.accept(entry);
    }
  }
}

class LiveAccount {
  private joined?: LiveAccount;
  readonly imported = new Map<string, RootBudgetCoordDoc["attempts"][string]>();
  readonly allocations = new Map<string, Debit>();

  accept(entry: RootBudgetCoordDoc["attempts"][string]) {
    if (entry.status === "released") this.imported.delete(entry.attemptId);
    else this.imported.set(entry.attemptId, entry);
  }

  transferred(id: string, move: { transferredTokens?: number; transferredCostMicros?: number }) {
    if (move.transferredTokens || move.transferredCostMicros)
      this.allocations.set(id, { tokens: move.transferredTokens ?? 0, costMicros: move.transferredCostMicros ?? 0 });
  }

  private readonly links = new Set<LiveAccount>();
  readonly receipts = new Set<Receipts>();
  private retiredTokens = 0;
  private retiredCost = 0;
  private unpriced = 0;
  maxTokens = Infinity;
  maxCost = Infinity;

  get current(): LiveAccount {
    return this.joined ? this.joined = this.joined.current : this;
  }

  static bind(authority: object, key: string, previous: LiveAccount | undefined, terms: BudgetTerms): LiveAccount {
    let registry = bindings.get(authority);
    if (!registry) bindings.set(authority, registry = new Map());
    const existing = registry.get(key)?.account.deref()?.current;
    const account = existing ?? previous ?? new LiveAccount();
    if (!existing) {
      registry.set(key, { account: new WeakRef(account) });
      retiredBindings.register(account, { registry: new WeakRef(registry), key });
    } else if (previous && previous !== existing) {
      for (const entry of previous.imported.values()) existing.accept(entry);
      for (const [id, debit] of previous.allocations) existing.allocations.set(id, debit);
      previous.imported.clear();
      previous.allocations.clear();
      for (const book of previous.receipts) existing.receipts.add(book);
      previous.receipts.clear();
      existing.retiredTokens += previous.retiredTokens;
      existing.retiredCost += previous.retiredCost;
      existing.unpriced += previous.unpriced;
      existing.maxTokens = Math.min(existing.maxTokens, previous.maxTokens);
      existing.maxCost = Math.min(existing.maxCost, previous.maxCost);
      previous.joined = existing;
      existing.links.add(previous);
    }
    if (terms.hardBudget) {
      account.maxTokens = Math.min(account.maxTokens, terms.maxTotalTokens ?? Infinity);
      account.maxCost = Math.min(account.maxCost, terms.maxCostMicros ?? Infinity);
    }
    return account;
  }

  retire(source: Binding, total: Debit) {
    const before = source.retired;
    this.retiredTokens += total.tokens - (before?.tokens ?? 0);
    this.retiredCost += total.costMicros - (before?.costMicros ?? 0);
    this.unpriced += Number(!!total.costUnknown) - Number(!!before?.costUnknown);
    source.retired = total;
  }

  /** A replacement writer can hold a projection of the very same charge.
   * Keep the original physical receipt separate until it really resolves. */
  outside(doc?: RootBudgetCoordDoc, authority?: object, replacing?: string, covered?: Debit): Debit {
    let tokens = this.retiredTokens - (covered?.tokens ?? 0);
    let costMicros = this.retiredCost - (covered?.costMicros ?? 0);
    let costUnknown = this.unpriced > Number(!!covered?.costUnknown);
    const add = (debit: Debit) => {
      tokens += debit.tokens;
      costMicros += debit.costMicros;
      costUnknown ||= !!debit.costUnknown;
    };
    const paid = new Map<string, Debit>();
    const held = new Map<string, Debit>();
    const transfers = new Set(doc?.recordedTransferIds);
    for (const book of this.receipts) {
      add(book);
      for (const [id, debit] of book.transfers) {
        if (!transfers.has(id)) { add(debit); transfers.add(id); }
      }
      for (const [id, debit] of book.paid) {
        if (id !== replacing && !doc?.attempts[id]) paid.set(id, debit);
      }
      for (const [id, hold] of book.held) {
        if (id === replacing || (hold.submittingTo && hold.submittingTo === authority)) continue;
        const row = doc?.attempts[id];
        if (row && row.status !== "reserved") continue;
        const prior = held.get(id);
        held.set(id, {
          tokens: Math.max(prior?.tokens ?? 0,
            Math.max(hold.reservedTokens, hold.commitment?.tokens ?? 0) - (row?.reservedTokens ?? 0)),
          costMicros: Math.max(prior?.costMicros ?? 0,
            Math.max(hold.reservedCostMicros, hold.commitment?.costMicros ?? 0) - (row?.reservedCostMicros ?? 0)),
          costUnknown: !hold.costKnown && !row,
        });
      }
    }
    for (const [id, debit] of this.allocations) if (!transfers.has(id)) add(debit);
    for (const [id, entry] of this.imported) {
      if (id === replacing || doc?.attempts[id] || paid.has(id) || held.has(id)) continue;
      add(attemptDebit(entry));
    }
    for (const debit of paid.values()) add(debit);
    for (const [id, debit] of held) if (!paid.has(id)) add(debit);
    return { tokens, costMicros, costUnknown };
  }
}

export const bindAccount = Symbol("bindAccount");
const connectedAccount = Symbol("connectedAccount");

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

// A wrapper can implement asynchronous reserve or settlement even when it
// passes instanceof. Only an engine-owned meter can join a local transaction.
const localMeters = new WeakSet<BudgetLease>();
export function isLocalMeter(lease: BudgetLease | undefined): lease is InMemoryBudgetLease {
  return !!lease && localMeters.has(lease);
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
  private readonly consumed = { tokens: 0, costMicros: 0, costUnknown: false };
  private retired?: WeakMap<object, Debit>;
  private transferredOutTokens = 0;
  private transferredOutCostMicros = 0;
  private unreconciledClosedCount = 0;
  private readonly restoredTransferIds = new Map<string, Debit>();
  private readonly pending = new Map<string, PendingReservation>();
  private readonly settledAttempts = new Map<
    string,
    Debit & { readonly conservative?: true }
  >();
  private readonly releasedAttempts = new Set<string>();
  private account?: LiveAccount;
  private readonly receipts: Receipts = {
    paid: this.settledAttempts, held: this.pending, transfers: this.restoredTransferIds, tokens: 0, costMicros: 0,
  };

  [bindAccount](authority: object) {
    const root = this.getRootBudgetInfo().rootLeaseId;
    for (let node: InMemoryBudgetLease | undefined = this; node; node = node.parent) {
      node.account = LiveAccount.bind(authority, JSON.stringify([root, node.scopeId]), node.account?.current, {
        hardBudget: node.hardBudget, maxTotalTokens: node.maxTotalTokens, maxCostMicros: node.maxCostMicros,
      });
      node.trackReceipts();
    }
  }

  private trackReceipts() {
    if (!this.account) return;
    const books = this.account.current.receipts;
    if (this.pending.size || this.settledAttempts.size || this.restoredTransferIds.size ||
        this.receipts.tokens || this.receipts.costMicros || this.receipts.costUnknown) books.add(this.receipts);
    else books.delete(this.receipts);
  }
  private readonly completedTransfers = new Map<
    string,
    {
      readonly transferredTokens?: number;
      readonly transferredCostMicros?: number;
      readonly detachedLease: InMemoryBudgetLease;
    }
  >();

  constructor(options: InMemoryBudgetLeaseOptions = {}) {
    if (new.target === InMemoryBudgetLease) localMeters.add(this);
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

  /** A grant and its live minimum describe the same attempt. Once the
   * payer acknowledges the debit, its snapshot is sufficient on its own. */
  private outstanding?: Map<string, Claim>;

  [trackGrant](id: string, quote?: ReturnType<typeof reservationAmounts>): Claim | undefined {
    if (this.parent) return this.parent[trackGrant](id, quote);
    const active = this.outstanding ??= new Map();
    if (quote) active.set(id, {
      tokens: quote.reservedTokens, costMicros: quote.reservedCostMicros, grantedTokens: 0, grantedCost: 0,
    });
    return active.get(id);
  }

  [acknowledged](id: string): void {
    if (this.parent) this.parent[acknowledged](id);
    else this.outstanding?.delete(id);
  }

  [accountBalance](paid: ReturnType<BudgetLease["snapshot"]>, terms: BudgetTerms): BudgetSnapshot {
    if (this.parent) return this.parent[accountBalance](paid, terms);
    const { pendingByAttempt, committed, ...totals } = paid;
    let tokens = 0, cost = 0;
    for (const [id, claim] of this.outstanding ?? []) {
      // Outside grants include debits unknown to this engine. Only subtract
      // a proven overlap, never offset a rise by someone else's reservation.
      const current = pendingByAttempt?.[id];
      if (claim.grantedTokens && !current && (pendingByAttempt || paid.reservedPendingTokens < claim.grantedTokens)) continue;
      tokens += Math.max(0, claim.tokens - (current?.reservedTokens ?? claim.grantedTokens));
      cost += Math.max(0, claim.costMicros - (current?.reservedCostMicros ?? claim.grantedCost));
    }
    const local = this.debit();
    const hardBudget = paid.hardBudget || terms.hardBudget;
    const maxTotalTokens = Math.min(paid.hardBudget ? paid.maxTotalTokens ?? Infinity : Infinity,
      terms.hardBudget ? terms.maxTotalTokens ?? Infinity : Infinity);
    const maxCostMicros = Math.min(paid.hardBudget ? paid.maxCostMicros ?? Infinity : Infinity,
      terms.hardBudget ? terms.maxCostMicros ?? Infinity : Infinity);
    return {
      ...totals, hardBudget,
      ...(local.costUnknown && { costUnknown: true }),
      maxTotalTokens: Number.isFinite(maxTotalTokens) ? maxTotalTokens : undefined,
      maxCostMicros: Number.isFinite(maxCostMicros) ? maxCostMicros : undefined,
      reservedPendingTokens: Math.max(paid.reservedPendingTokens + tokens,
        Math.max(committed?.tokens ?? 0, local.tokens) -
          paid.consumedTokens - (paid.transferredOutTokens ?? 0)),
      reservedPendingCostMicros: Math.max(paid.reservedPendingCostMicros + cost,
        Math.max(committed?.costMicros ?? 0, local.costMicros) -
          paid.consumedCostMicros - (paid.transferredOutCostMicros ?? 0)),
    };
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

  [connectedAccount](scope: string): LiveAccount | undefined {
    let node: InMemoryBudgetLease | undefined = this;
    while (node && node.scopeId !== scope) node = node.parent;
    return node?.account?.current;
  }

  private debit(replacing?: string): Debit {
    if (this.account) return this.account.current.outside(undefined, undefined, replacing);
    const held = this.pendingTotal(false, replacing);
    return {
      tokens: this.consumed.tokens + this.transferredOutTokens + held.tokens,
      costMicros: this.consumed.costMicros + this.transferredOutCostMicros + held.costMicros,
      costUnknown: this.consumed.costUnknown || held.costUnknown,
    };
  }

  private remaining(replacing?: string, used?: Debit, purpose: BudgetPurpose = "admission"): Headroom {
    const shared = this.account?.current;
    const own = this.hardBudget ? this : undefined;
    const limitTokens = shared?.maxTokens ?? own?.maxTotalTokens ?? Infinity;
    const limitCost = shared?.maxCost ?? own?.maxCostMicros ?? Infinity;
    if (limitTokens === Infinity && limitCost === Infinity) return { tokens: Infinity, cost: Infinity };
    const debit = used ?? this.debit(replacing);
    return { tokens: limitTokens === Infinity ? Infinity : limitTokens - debit.tokens,
      cost: limitCost === Infinity ? Infinity : limitCost - chargeCost(debit.costMicros, purpose, debit.costUnknown) };
  }

  // During a joint commit only independent accounts must exclude these
  // funds. The submitting journal orders its own attempts and transfers by CAS.
  [submitting](to: object, attemptId: string, reservedTokens: number, reservedCostMicros?: number) {
    const hold: PendingReservation = { attemptId, reservedTokens, reservedCostMicros: reservedCostMicros ?? 0,
      costKnown: reservedCostMicros !== undefined, conservativeRetained: false, submittingTo: to };
    for (let node: InMemoryBudgetLease | undefined = this; node; node = node.parent) {
      if (!node.pending.has(attemptId)) node.pending.set(attemptId, hold);
      node.trackReceipts();
    }
    return (accepted: boolean) => {
      for (let node: InMemoryBudgetLease | undefined = this; node; node = node.parent) {
        if (node.pending.get(attemptId) !== hold) continue;
        if (accepted) node.pending.set(attemptId, { ...hold, submittingTo: undefined });
        else node.pending.delete(attemptId);
        node.trackReceipts();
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
    if (paid && intent) {
      const expected = attemptDebit(intent);
      if (expected.tokens !== paid.tokens || expected.costMicros !== paid.costMicros ||
          expected.costUnknown !== paid.costUnknown) return false;
    }
    if (paid?.conservative) return !intent || (intent.conservativeSettled === true &&
      intent.reconcileDeadlineMs !== undefined && Date.now() >= intent.reconcileDeadlineMs);
    if (intent?.conservativeSettled) return false;
    if (paid) return !this.releasedAttempts.has(id) &&
      (!intent || (intent.status === "settled" && intent.actualTokens !== undefined));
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
    const payment = this.settledAttempts.get(attemptId);
    if (payment) {
      this.receipts.tokens += payment.tokens;
      this.receipts.costMicros += payment.costMicros;
      this.receipts.costUnknown ||= payment.costUnknown;
    }
    if (this.settledAttempts.delete(attemptId) || this.releasedAttempts.delete(attemptId)) {
      this.trackReceipts();
      this.parent?.retireLocalAttempt(attemptId);
    }
  }

  private recordPayment(id: string, payment: Debit & { readonly conservative?: true }) {
    this.consumed.tokens += payment.tokens;
    this.consumed.costMicros += payment.costMicros;
    this.consumed.costUnknown ||= !!payment.costUnknown;
    this.settledAttempts.set(id, payment);
  }

  /** Replace the retiring attempts with this authority's cumulative charge, once per payer. */
  adoptRetiredUsage(authority: object, total: Debit | undefined,
    attempts: Iterable<string> = []): void {
    for (const id of attempts) {
      this.account?.current.imported.delete(id);
      const settled = this.settledAttempts.get(id);
      if (settled && total) {
        this.consumed.tokens -= settled.tokens;
        this.consumed.costMicros -= settled.costMicros;
      }
      this.settledAttempts.delete(id);
      this.pending.delete(id);
      this.releasedAttempts.delete(id);
    }
    this.trackReceipts();
    if (!total) return;
    const prior = this.retired?.get(authority);
    if (prior && (prior.tokens > total.tokens || prior.costMicros > total.costMicros)) return;
    this.consumed.tokens += total.tokens - (prior?.tokens ?? 0);
    this.consumed.costMicros += total.costMicros - (prior?.costMicros ?? 0);
    this.consumed.costUnknown ||= !!total.costUnknown;
    (this.retired ??= new WeakMap()).set(authority, total);
    const source = binding(authority, this.getRootBudgetInfo().rootLeaseId, this.scopeId);
    if (source) this.account?.current.retire(source, total);
  }

  reserve(req: BudgetReservationRequest, grant?: BudgetReservationReceipt, rollback?: (() => void)[]): BudgetReservationReceipt {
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
        ...(!alreadySettled.costUnknown && { reservedCostMicros: alreadySettled.costMicros }),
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

    const room = this.remaining(req.attemptId);
    if (room.cost !== Infinity && (!costKnown || !Number.isFinite(room.cost)))
      return { granted: false, reason: "cost_upper_bound_unverifiable", reservedTokens: 0 };
    if (reservedTokens > room.tokens || reservedCostMicros > room.cost)
      return { granted: false, reason: "budget_exceeded", reservedTokens: 0 };

    // Propagate atomically to root/parent lease first.
    if (this.parent) {
      const parentReceipt = this.parent.reserve(req, grant, rollback);
      if (!parentReceipt.granted) {
        return parentReceipt;
      }
    }

    const pending = { attemptId: req.attemptId, reservedTokens, reservedCostMicros, costKnown,
      commitment: req.commitment, conservativeRetained: false };
    this.pending.set(req.attemptId, pending);
    this.trackReceipts();
    if (existing && rollback) rollback.push(() => {
      if (this.pending.get(req.attemptId) === pending && !pending.conservativeRetained) this.pending.set(req.attemptId, existing);
    });
    const { attemptId, pricing } = req;
    return {
      granted: true,
      reservedTokens,
      ...(costKnown && { reservedCostMicros }),
      observer: { observe: usage => this.retain(attemptId, {
        tokens: getTotalTokens(usage), costMicros: usageCostMicros(usage, pricing),
      }) },
    };
  }

  /** Raise an in-flight commitment on its original path. No deadline,
   * refund or payment is implied until the response is adjudicated. */
  retain(attemptId: string, amount: { tokens: number; costMicros?: number }): void {
    const hold = this.pending.get(attemptId);
    if (!hold || hold.conservativeRetained) return;
    Object.assign(hold, retainedAmounts(hold, amount));
    const claim = this.outstanding?.get(attemptId);
    if (claim) {
      claim.tokens = hold.reservedTokens;
      claim.costMicros = hold.reservedCostMicros;
    }
    this.parent?.retain(attemptId, amount);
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
    const claim = this.outstanding?.get(attemptId);
    if (claim) {
      claim.tokens = usage.complete ? usage.tokens : Math.max(hold.reservedTokens, usage.tokens);
      claim.costMicros = usage.complete ? usage.costMicros ?? 0 : Math.max(hold.reservedCostMicros, usage.costMicros ?? 0);
    }
    if (!usage.complete) {
      hold.conservativeRetained = true;
      hold.reconcileDeadlineMs ??= input.reconcileDeadlineMs ?? this.settlementDeadline(attemptId);
      Object.assign(hold, retainedAmounts(hold, usage, input.reservedCostMicros));
      this.parent?.settle({ ...input, reconcileDeadlineMs: hold.reconcileDeadlineMs });
      return;
    }
    const { tokens, costMicros = 0 } = usage;
    this.recordPayment(attemptId, { tokens, costMicros, costUnknown: usage.costMicros === undefined });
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
    this.outstanding?.delete(attemptId);
    this.trackReceipts();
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
        this.recordPayment(attemptId, {
          tokens: res.reservedTokens,
          costMicros: res.reservedCostMicros,
          conservative: true, costUnknown: !res.costKnown,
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
        this.removeRestoredReservation(rec.attemptId);
        this.recordPayment(rec.attemptId, { ...attemptDebit(rec), ...(rec.usageUnknown && { conservative: true }) });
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
      const debit = attemptDebit(rec);
      const reservedCostMicros = Math.max(0, Math.ceil(debit.costMicros));
      this.pending.set(rec.attemptId, {
        attemptId: rec.attemptId,
        reservedTokens: Math.max(previous?.reservedTokens ?? 0, reservedTokens),
        reservedCostMicros: Math.max(previous?.reservedCostMicros ?? 0, reservedCostMicros),
        costKnown: !debit.costUnknown,
        conservativeRetained: !!rec.conservativeSettled || (!rec.undelivered && (previous?.conservativeRetained ?? true)),
        onResolved: previous?.onResolved, commitment: previous?.commitment,
        reconcileDeadlineMs: previous?.reconcileDeadlineMs ?? rec.reconcileDeadlineMs,
      });
      this.parent?.restorePersistedAttempts([rec]);
    }
    this.trackReceipts();
  }

  /** Re-applies persisted transferred-out budget slices idempotently on cold recovery of a parent run. */
  applyPersistedTransferOut(tokens?: number, costMicros?: number, transferId?: string): void {
    if (transferId !== undefined) {
      if (this.restoredTransferIds.has(transferId)) return;
      this.restoredTransferIds.set(transferId, { tokens: tokens ?? 0, costMicros: costMicros ?? 0 });
    } else {
      this.receipts.tokens += tokens ?? 0;
      this.receipts.costMicros += costMicros ?? 0;
    }
    if (tokens !== undefined && Number.isFinite(tokens) && tokens > 0) {
      this.transferredOutTokens += Math.floor(tokens);
    }
    if (costMicros !== undefined && Number.isFinite(costMicros) && costMicros > 0) {
      this.transferredOutCostMicros += Math.floor(costMicros);
    }
    this.trackReceipts();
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
      node.closeExpiredHere(Date.now());
      const room = node.remaining();
      remainingTokens = transferable(remainingTokens, room.tokens);
      remainingCostMicros = transferable(remainingCostMicros, room.cost);
    }

    const child = input.childLease?.snapshot();
    const available = unwrapInMemoryBudgetLease(input.childLease)?.headroom() ?? (child && balance(child));
    const { transferredTokens, transferredCostMicros } = previewBudgetTransfer(
      { maxTotalTokens: input.requestedMaxTotalTokens, maxCostMicros: input.requestedMaxCostMicros },
      {
        remainingTokens, remainingCostMicros,
        childRemainingTokens: available?.tokens,
        childRemainingCostMicros: available?.cost,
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

  /** A request can shrink its output before reserve. The atomic reservation still decides admission. */
  headroom(): Headroom {
    this.closeExpiredHere(Date.now());
    const own = this.remaining();
    return this.parent ? tighter(own, this.parent.headroom()) : own;
  }

  snapshot(): ReturnType<BudgetLease["snapshot"]> {
    this.closeExpiredHere(Date.now());
    const parent = this.parent?.snapshot();
    const whole = this.account?.current.outside();
    const held = this.pendingTotal(true);
    const room = this.remaining(undefined, whole, "settlement");
    const ancestorExceeded = room.tokens < 0 || room.cost < 0 || (parent !== undefined && isHardBudgetExceeded(parent));
    const pendingByAttempt = this.pending.size && [...this.pending.values()].some(p => p.commitment)
      ? Object.create(null) as Record<string, { reservedTokens: number; reservedCostMicros: number }> : undefined;
    if (pendingByAttempt) for (const [id, grant] of this.pending) {
      if (!grant.submittingTo) pendingByAttempt[id] = {
        reservedTokens: grant.reservedTokens, reservedCostMicros: grant.reservedCostMicros,
      };
    }
    // A declared soft reference can never become a ceiling on another axis.
    const linked = this.account?.current;
    const limited = (linked?.maxTokens ?? Infinity) < Infinity || (linked?.maxCost ?? Infinity) < Infinity;
    const showBounds = this.hardBudget || (!limited && !parent?.hardBudget);
    const maxTotalTokens = linked && linked.maxTokens < Infinity ? linked.maxTokens : showBounds ? this.maxTotalTokens : undefined;
    const maxCostMicros = linked && linked.maxCost < Infinity ? linked.maxCost : showBounds ? this.maxCostMicros : undefined;
    return {
      ...(maxTotalTokens !== undefined && { maxTotalTokens }),
      ...(maxCostMicros !== undefined && { maxCostMicros }),
      hardBudget: this.hardBudget || limited || Boolean(parent?.hardBudget),
      consumedTokens: this.consumed.tokens,
      reservedPendingTokens: held.tokens,
      ...(pendingByAttempt && { pendingByAttempt }),
      ...(whole && { committed: { tokens: whole.tokens, costMicros: whole.costMicros } }),
      consumedCostMicros: this.consumed.costMicros,
      reservedPendingCostMicros: held.costMicros,
      ...((whole?.costUnknown ?? (held.costUnknown || this.consumed.costUnknown)) && { costUnknown: true }),
      ...(this.transferredOutTokens > 0
        ? { transferredOutTokens: this.transferredOutTokens }
        : {}),
      ...(this.transferredOutCostMicros > 0
        ? { transferredOutCostMicros: this.transferredOutCostMicros }
        : {}),
      ...(ancestorExceeded && { ancestorHardBudgetExceeded: true }),
      ...(parent && unverifiedCostLimit(parent) && { ancestorCostUnverifiable: true }),
    };
  }

  private pendingTotal(committedOnly: boolean, replacing?: string): Debit {
    let tokens = 0, costMicros = 0, costUnknown = false;
    for (const p of this.pending.values()) {
      if (p.attemptId === replacing || (committedOnly && p.submittingTo)) continue;
      tokens += committedOnly ? p.reservedTokens : Math.max(p.reservedTokens, p.commitment?.tokens ?? 0);
      costMicros += committedOnly ? p.reservedCostMicros : Math.max(p.reservedCostMicros, p.commitment?.costMicros ?? 0);
      costUnknown ||= !p.costKnown;
    }
    return { tokens, costMicros, costUnknown };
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
    // An extension is provisional until the same authority accepts it.
    // A refusal only undoes this increase, never the already sent request.
    const rollback = grant && !external ? [] as (() => void)[] : undefined;
    const local = channel ? undefined : this.innerLease.reserve(req, grant, rollback);
    const refused = () => {
      if (!grant && local?.granted) this.innerLease.releaseUndelivered(req.attemptId);
      for (const undo of rollback ?? []) undo();
    };
    const bounds = local ?? reservationAmounts(req, false);
    if (!bounds) return { granted: false, reason: "budget_exceeded", reservedTokens: 0 };
    const lineageScopes = this.innerLease.getLineageScopes();
    try {
      const sharedRes = await this.coordinator.reserveSharedRootBudget({
        rootLeaseId: lineageScopes[0]!.scopeId,
        writerEpoch,
        external,
        localLease: this.innerLease,
        ...(channel && { reservation: { channel, request: req,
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
        refused();
        return sharedRes;
      }
      const receipt = local ?? sharedRes;
      const revoke = () => owner.releaseUndelivered(req.attemptId);
      if (writerEpoch !== undefined && !this.journal.isDurable) {
        this.coordinator.trackLocalAttempt(req.runId, req.attemptId, owner.innerLease, writerEpoch);
      }
      return { ...receipt, revoke };
    } catch (err) {
      refused();
      throw err;
    }
  }

  retain(attemptId: string, amount: { tokens: number; costMicros?: number },
    outcome?: import("./contracts.js").JournalTransactionOperation) {
    return this.coordinator.settleSharedRootBudget({
      rootLeaseId: this.innerLease.getRootBudgetInfo().rootLeaseId, attemptId, inFlight: true,
      actualTokens: amount.tokens, actualCostMicros: amount.costMicros, outcome,
    });
  }

  async settle(input: BudgetSettlementInput, outcome?: import("./contracts.js").JournalTransactionOperation): Promise<void> {
    const usage = billableUsage(input);
    const reconcileDeadlineMs = usage.complete ? undefined :
      input.reconcileDeadlineMs ?? this.innerLease.settlementDeadline(input.attemptId);
    this.innerLease.settle({ ...input, reconcileDeadlineMs });
    await this.coordinator.settleSharedRootBudget({
      rootLeaseId: this.innerLease.getRootBudgetInfo().rootLeaseId, attemptId: input.attemptId,
      actualTokens: usage.tokens, actualCostMicros: usage.costMicros,
      conservativeRetained: !usage.complete, reconcileDeadlineMs, outcome, quotedCostMicros: input.reservedCostMicros,
    });
  }

  get accountingAuthority(): object { return this.coordinator.accountingAuthority; }

  headroom(runId: string) {
    return this.coordinator.headroom(this.innerLease.getRootBudgetInfo().rootLeaseId, runId, this);
  }

  async checkSharedBalance(runId: string): Promise<boolean> {
    const root = this.innerLease.getRootBudgetInfo().rootLeaseId;
    return this.coordinator.isHardBudgetExceeded(root, runId, this);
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
// The same external account can service several independent journals.
// A name alone must not pin the account after its last live client.
const namedAccounts = new Map<string, WeakRef<InMemoryBudgetLease>>();
const retiredAccounts = new FinalizationRegistry<string>(id => {
  if (!namedAccounts.get(id)?.deref()) namedAccounts.delete(id);
});

export function bindOpeningBudget(lease: BudgetLease) {
  if (isLocalMeter(lease) || lease instanceof JournalBackedSharedBudgetLease ||
      lease instanceof ExternalBudgetLease) return lease;
  const limits = lease.snapshot();
  const id = lease.authorityId;
  const named = id !== undefined ? namedAccounts.get(id)?.deref() : undefined;
  let meter = named ?? externalMeters.get(lease);
  if (!meter) {
    meter = new InMemoryBudgetLease({
      ...(lease.authorityId !== undefined && { leaseId: JSON.stringify(["external", lease.authorityId]) }),
      hardBudget: false,
    });
  }
  externalMeters.set(lease, meter);
  if (!named && id !== undefined) {
    namedAccounts.set(id, new WeakRef(meter));
    retiredAccounts.register(meter, id);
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

  account(): BudgetSnapshot {
    const root = this.root.snapshot();
    return unwrapInMemoryBudgetLease(this.meter)?.[accountBalance](root, this.terms) ?? root;
  }

  async reserve(req: BudgetReservationRequest): Promise<BudgetReservationReceipt> {
    const grant = await this.reserveAttempt(req);
    if (!grant.revoke) return grant;
    return { ...grant, revoke: async () => {
      await grant.revoke!();
      await this.meter?.releaseUndelivered(req.attemptId);
    } };
  }

  async reserveAttempt(req: BudgetReservationRequest, epoch?: number): Promise<BudgetReservationReceipt> {
    const { payer, meter } = this;
    const room = admissionRoom(this);
    const quote = reservationAmounts(req, room.cost !== Infinity);
    if (!quote || room.cost === -Infinity) return { granted: false, reason: "cost_upper_bound_unverifiable", reservedTokens: 0 };
    if (room.ancestorExceeded || quote.reservedTokens > room.tokens || quote.reservedCostMicros > room.cost)
      return { granted: false, reason: "budget_exceeded", reservedTokens: 0 };
    if (!meter) return payer.reserve(req);
    const hold = (grant?: BudgetReservationReceipt) => meter instanceof JournalBackedSharedBudgetLease
      ? meter.reserve(req, epoch, grant, true) : meter.reserve(req, grant);
    const local = unwrapInMemoryBudgetLease(meter)!;
    const claim = local[trackGrant](req.attemptId, quote)!;
    const estimate = await hold();
    if (!estimate.granted) {
      local[acknowledged](req.attemptId);
      return estimate;
    }
    if (req.abortSignal?.aborted) {
      await meter.releaseUndelivered(req.attemptId);
      return { granted: false, reason: "budget_exceeded", reservedTokens: 0 };
    }
    const commitment = Object.freeze({
      get tokens() { return claim.tokens; },
      get costMicros() { return claim.costMicros; },
    });
    const receipt = await payer.reserve({ ...req, commitment });
    if (!receipt.granted) {
      await meter.releaseUndelivered(req.attemptId);
      return receipt;
    }
    // A late or oversized grant still has to be withdrawn from its issuer.
    // The engine closes the local hold after that contact confirms.
    const revoke = () => receipt.revoke ? receipt.revoke() : payer.releaseUndelivered(req.attemptId);
    claim.grantedTokens = receipt.reservedTokens;
    claim.grantedCost = receipt.reservedCostMicros ?? quote.reservedCostMicros;
    const checked = await hold(receipt);
    const observer = receipt.observer;
    return { ...checked, revoke, ...(receipt.enter && { enter: receipt.enter }), ...(observer && {
      observer: {
        signal: observer.signal, reading: observer.reading,
        observe(usage) {
          const { tokens, costMicros } = claim;
          const confirm = () => {
            claim.grantedTokens = Math.max(claim.grantedTokens, tokens);
            claim.grantedCost = Math.max(claim.grantedCost, costMicros);
          };
          const result = observer.observe(usage);
          return result ? result.then(confirm) : confirm();
        },
      },
    }) };
  }

  async releaseUndelivered(id: string): Promise<void> {
    await this.payer.releaseUndelivered(id);
    await this.meter?.releaseUndelivered(id);
  }

  async pay(input: BudgetSettlementInput): Promise<void> {
    const { complete, costMicros } = billableUsage(input);
    await this.payer.settle(complete && costMicros !== undefined && input.usage
      ? { ...input, usage: { ...input.usage, costMicros } } : { ...input, terminalUsageMissing: !complete });
    unwrapInMemoryBudgetLease(this.meter)?.[acknowledged](input.attemptId);
  }

  async settle(input: BudgetSettlementInput): Promise<void> {
    await this.pay(input);
    await this.meter?.settle(input);
  }

  snapshot(): BudgetSnapshot {
    const root = this.account();
    if (this.payer === this.root && (unwrapInMemoryBudgetLease(this.meter)?.getLineageScopes().length ?? 1) === 1)
      return root;
    const live = this.payer === this.root ? root : this.payer.snapshot();
    const current = this.meter?.snapshot() ?? live;
    const { maxTotalTokens: _tokens, maxCostMicros: _cost, ...unbounded } = current;
    return {
      ...(current.hardBudget || (!root.hardBudget && !live.hardBudget) ? current : unbounded),
      hardBudget: current.hardBudget || root.hardBudget || live.hardBudget,
      ...((isHardBudgetExceeded(root) || isHardBudgetExceeded(live)) && { ancestorHardBudgetExceeded: true }),
      ...((unverifiedCostLimit(root) || unverifiedCostLimit(live)) && { ancestorCostUnverifiable: true }),
    };
  }
}

export function unwrapInMemoryBudgetLease(
  lease: BudgetLease | undefined,
): InMemoryBudgetLease | undefined {
  if (!lease) return undefined;
  if (isLocalMeter(lease)) return lease;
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
  if (!isLocalMeter(local) || local === lease && local.isRunOnly) return lease;
  // Every shared meter participates in the same expiry and retirement protocol.
  coordinator.bindMemoryLease(local);
  const meter = new JournalBackedSharedBudgetLease(local, journal, coordinator);
  return lease instanceof ExternalBudgetLease ? new ExternalBudgetLease(lease.root, lease.payer, meter, lease.terms) : meter;
}
