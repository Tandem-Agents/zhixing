import crypto from "node:crypto";
import { isHardBudgetExceeded } from "./attempt-budget.js";
import { SharedBudgetLineageCoordinator } from "./budget-lineage.js";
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
      clearTimeout(timer);
      reject(new DOMException("Retry backoff aborted.", "AbortError"));
    };
    const timer = setTimeout(() => {
      abortSignal?.removeEventListener("abort", onAbort);
      resolve();
    }, bounded);
    if (abortSignal) {
      abortSignal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

export function computeRetryDelayMs(input: {
  readonly retryIndex: number;
  readonly retryAfterMs?: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly deadlineAtMs?: number;
  readonly nowMs: number;
}): { readonly allowed: boolean; readonly delayMs: number } {
  const exponential = Math.min(
    input.maxDelayMs,
    input.baseDelayMs * Math.pow(2, Math.max(0, input.retryIndex)),
  );
  const desired =
    typeof input.retryAfterMs === "number" && Number.isFinite(input.retryAfterMs) && input.retryAfterMs >= 0
      ? Math.max(input.retryAfterMs, 0)
      : exponential;

  if (input.deadlineAtMs !== undefined) {
    const remaining = input.deadlineAtMs - input.nowMs;
    if (remaining <= 0 || desired >= remaining) {
      return { allowed: false, delayMs: 0 };
    }
  }
  return { allowed: true, delayMs: Math.floor(desired) };
}

// ─── Cross-Protocol Mutually-Exclusive Cost Calculation ───

export function calculateUsageCostMicros(
  usage: NormalizedTokenUsage,
  pricing: ModelPricingRates,
): number {
  const reasTokens = Math.min(usage.outputTokens, Math.max(0, usage.reasoningTokens ?? 0));
  const nonReasOut = Math.max(0, usage.outputTokens - reasTokens);
  const reasRate = pricing.reasoningPerMillionMicros ?? pricing.outputPerMillionMicros;
  const raw =
    usage.uncachedInputTokens * pricing.inputPerMillionMicros +
    usage.cacheReadTokens * pricing.cacheReadPerMillionMicros +
    usage.cacheWriteTokens * pricing.cacheWritePerMillionMicros +
    nonReasOut * pricing.outputPerMillionMicros +
    reasTokens * reasRate;
  return Math.ceil(raw / 1_000_000);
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

interface PendingReservation {
  readonly attemptId: string;
  reservedTokens: number;
  reservedCostMicros: number;
  settled: boolean;
  conservativeRetained: boolean;
  readonly createdAtMs: number;
  reconcileDeadlineMs?: number;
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
  private maxTotalTokens?: number;
  private maxCostMicros?: number;
  private readonly hardBudget: boolean;
  private parent?: InMemoryBudgetLease;
  private readonly originRootBudgetInfo?: {
    readonly rootLeaseId: string;
    readonly rootMaxTotalTokens?: number;
    readonly rootMaxCostMicros?: number;
  };
  private readonly defaultReconcileWindowMs: number;
  private consumedTokens = 0;
  private consumedCostMicros = 0;
  private transferredOutTokens = 0;
  private transferredOutCostMicros = 0;
  private unreconciledClosedCount = 0;
  private readonly restoredTransferIds = new Set<string>();
  private readonly pending = new Map<string, PendingReservation>();
  private readonly settledAttempts = new Map<
    string,
    { readonly tokens: number; readonly costMicros: number }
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
    this.leaseId = options.leaseId ?? crypto.randomUUID();
    this.maxTotalTokens = options.maxTotalTokens;
    this.maxCostMicros = options.maxCostMicros;
    this.hardBudget = options.hardBudget ?? true;
    this.parent = options.parent;
    this.originRootBudgetInfo = options.originRootBudgetInfo;
    this.defaultReconcileWindowMs = Math.max(1, options.defaultReconcileWindowMs ?? 60_000);
  }

  /** Returns the stable identity and caps of the root lease anchoring this budget hierarchy. */
  getRootBudgetInfo(): {
    readonly rootLeaseId: string;
    readonly rootMaxTotalTokens?: number;
    readonly rootMaxCostMicros?: number;
  } {
    let cur: InMemoryBudgetLease = this;
    while (cur.parent) {
      cur = cur.parent;
    }
    if (cur.originRootBudgetInfo) {
      return cur.originRootBudgetInfo;
    }
    return {
      rootLeaseId: cur.leaseId,
      ...(cur.maxTotalTokens !== undefined ? { rootMaxTotalTokens: cur.maxTotalTokens } : {}),
      ...(cur.maxCostMicros !== undefined ? { rootMaxCostMicros: cur.maxCostMicros } : {}),
    };
  }

  /**
   * Returns the complete ordered ancestor-to-self budget scope chain (`root -> ... -> parent -> self`)
   * so cold recovery across multiple engines preserves EVERY intermediate subtree slice cap!
   */
  getLineageScopes(): readonly PersistedBudgetScopeCap[] {
    const chain: InMemoryBudgetLease[] = [];
    let cur: InMemoryBudgetLease | undefined = this;
    while (cur) {
      chain.push(cur);
      cur = cur.parent;
    }
    chain.reverse();
    const mapped: PersistedBudgetScopeCap[] = chain.map((node) => ({
      scopeId: node.leaseId,
      ...(node.maxTotalTokens !== undefined ? { maxTotalTokens: node.maxTotalTokens } : {}),
      ...(node.maxCostMicros !== undefined ? { maxCostMicros: node.maxCostMicros } : {}),
    }));
    const topOrigin = chain[0]?.originRootBudgetInfo;
    if (topOrigin && mapped[0]?.scopeId !== topOrigin.rootLeaseId) {
      return [
        {
          scopeId: topOrigin.rootLeaseId,
          ...(topOrigin.rootMaxTotalTokens !== undefined
            ? { maxTotalTokens: topOrigin.rootMaxTotalTokens }
            : {}),
          ...(topOrigin.rootMaxCostMicros !== undefined
            ? { maxCostMicros: topOrigin.rootMaxCostMicros }
            : {}),
        },
        ...mapped,
      ];
    }
    return mapped;
  }

  /**
   * Walks `this -> parent -> ... -> root` to find the deepest in-memory lease node whose full
   * lineage scope path is a prefix of (or exact match to) `targetScopeIds`.
   * A disjoint sibling branch (e.g. `orig -> run:sibling`) NEVER matches `P` (`[orig]`) or `C`
   * (`[orig, run:c]`) as itself; the walk steps up to the shared ancestor `orig`, keeping the
   * uninvolved sibling completely uncontaminated while shared ancestors stay accurately accounted.
   */
  findMatchingAncestorForScopes(
    targetScopeIds: readonly string[],
  ): { readonly node: InMemoryBudgetLease; readonly isExactScope: boolean } | undefined {
    if (targetScopeIds.length === 0) return undefined;
    let cur: InMemoryBudgetLease | undefined = this;
    while (cur) {
      const curScopes = cur.getLineageScopes();
      if (curScopes.length > 0 && curScopes.length <= targetScopeIds.length) {
        let matchesPrefix = true;
        for (let i = 0; i < curScopes.length; i++) {
          if (curScopes[i]!.scopeId !== targetScopeIds[i]) {
            matchesPrefix = false;
            break;
          }
        }
        if (matchesPrefix) {
          return {
            node: cur,
            isExactScope: curScopes.length === targetScopeIds.length,
          };
        }
      }
      cur = cur.parent;
    }
    return undefined;
  }

  /** Returns all attemptIds tracked (settled or pending) on this lease for pre-detach isolation. */
  getTrackedAttemptIds(): readonly string[] {
    return [...new Set([...this.settledAttempts.keys(), ...this.pending.keys()])];
  }

  reserve(req: BudgetReservationRequest): BudgetReservationReceipt {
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
    if (existing) {
      return {
        granted: true,
        reservedTokens: existing.reservedTokens,
        reservedCostMicros: existing.reservedCostMicros,
      };
    }

    const needCostCheck = this.maxCostMicros !== undefined;
    const hasExplicitCost =
      req.explicitCostMicros !== undefined && Number.isFinite(req.explicitCostMicros);
    if (
      needCostCheck &&
      this.hardBudget &&
      (!req.pricingKnown || (!req.pricing && !hasExplicitCost))
    ) {
      return {
        granted: false,
        reason: "cost_upper_bound_unverifiable",
        reservedTokens: 0,
      };
    }

    const reservedTokens =
      Math.max(0, Math.ceil(req.estimatedInputTokens)) +
      Math.max(0, Math.ceil(req.effectiveMaxOutputTokens));
    const reservedCostMicros = hasExplicitCost
      ? Math.max(0, Math.ceil(req.explicitCostMicros!))
      : req.pricing !== undefined
        ? calculateUpperBoundCostMicros(
            req.estimatedInputTokens,
            req.effectiveMaxOutputTokens,
            req.pricing,
          )
        : 0;

    if (this.hardBudget && this.maxTotalTokens !== undefined) {
      const projected =
        this.consumedTokens +
        this.transferredOutTokens +
        this.pendingTokenTotal() +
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
        this.pendingCostTotal() +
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
      const parentReceipt = this.parent.reserve(req);
      if (!parentReceipt.granted) {
        return parentReceipt;
      }
    }

    const now = Date.now();
    this.pending.set(req.attemptId, {
      attemptId: req.attemptId,
      reservedTokens,
      reservedCostMicros,
      settled: false,
      conservativeRetained: false,
      createdAtMs: now,
    });
    return {
      granted: true,
      reservedTokens,
      reservedCostMicros,
    };
  }

  settle(input: BudgetSettlementInput): void {
    // Permanent attempt-level idempotency: a settled attempt NEVER double-charges!
    if (this.settledAttempts.has(input.attemptId)) {
      return;
    }
    const res = this.pending.get(input.attemptId);
    if (res?.settled) return;

    if (input.terminalUsageMissing || !input.usage || !input.usage.authoritative) {
      // Conservative retention: keep upper-bound reservation pending; NEVER release on cancel or missing/partial usage!
      // If partial usage already exceeds the reserved upper bound, raise the conservative pending reservation.
      if (res) {
        res.conservativeRetained = true;
        if (res.reconcileDeadlineMs === undefined) {
          res.reconcileDeadlineMs = Date.now() + this.defaultReconcileWindowMs;
        }
        if (input.usage) {
          const partialTokens = input.usage.totalInputTokens + input.usage.outputTokens;
          if (partialTokens > res.reservedTokens) {
            res.reservedTokens = partialTokens;
          }
          const partialCost =
            input.usage.costMicros !== undefined
              ? input.usage.costMicros
              : input.pricing
                ? calculateUsageCostMicros(input.usage, input.pricing)
                : 0;
          if (partialCost > res.reservedCostMicros) {
            res.reservedCostMicros = partialCost;
          }
        }
      }
      this.parent?.settle(input);
      return;
    }

    const actualTokens = input.usage.totalInputTokens + input.usage.outputTokens;
    const actualCost =
      input.usage.costMicros !== undefined
        ? input.usage.costMicros
        : input.pricing
          ? calculateUsageCostMicros(input.usage, input.pricing)
          : 0;

    this.consumedTokens += actualTokens;
    this.consumedCostMicros += actualCost;
    this.settledAttempts.set(input.attemptId, { tokens: actualTokens, costMicros: actualCost });
    if (res) {
      res.settled = true;
      this.pending.delete(input.attemptId);
    }
    this.parent?.settle(input);
  }

  releaseUndelivered(attemptId: string): void {
    if (this.settledAttempts.has(attemptId) || this.releasedAttempts.has(attemptId)) {
      return;
    }
    const res = this.pending.get(attemptId);
    if (res?.settled || res?.conservativeRetained) {
      return;
    }
    if (res) {
      this.pending.delete(attemptId);
    }
    // Tombstone even when invoked before a delayed reserve() completes so late grant is idempotently rejected.
    this.releasedAttempts.add(attemptId);
    this.parent?.releaseUndelivered(attemptId);
  }

  deriveChildLease(slice: {
    readonly childRunId: string;
    readonly maxTotalTokens?: number;
    readonly maxCostMicros?: number;
    readonly leaseId?: string;
  }): InMemoryBudgetLease {
    return new InMemoryBudgetLease({
      leaseId: slice.leaseId ?? `run:${slice.childRunId}`,
      maxTotalTokens: slice.maxTotalTokens,
      maxCostMicros: slice.maxCostMicros,
      hardBudget: this.hardBudget,
      parent: this,
      defaultReconcileWindowMs: this.defaultReconcileWindowMs,
    });
  }

  /**
   * Closes any expired conservative missing-terminal-frame reservations at their upper bound
   * (marking them consumed so accounting converges without ever releasing them on cancel).
   */
  closeExpiredUnreconciled(nowMs = Date.now()): number {
    let closed = 0;
    for (const [attemptId, res] of this.pending.entries()) {
      if (
        res.conservativeRetained &&
        !res.settled &&
        res.reconcileDeadlineMs !== undefined &&
        nowMs >= res.reconcileDeadlineMs
      ) {
        res.settled = true;
        this.consumedTokens += res.reservedTokens;
        this.consumedCostMicros += res.reservedCostMicros;
        this.settledAttempts.set(attemptId, {
          tokens: res.reservedTokens,
          costMicros: res.reservedCostMicros,
        });
        this.pending.delete(attemptId);
        this.unreconciledClosedCount += 1;
        closed += 1;
      }
    }
    this.parent?.closeExpiredUnreconciled(nowMs);
    return closed;
  }

  get closedUnreconciledAttemptCount(): number {
    return this.unreconciledClosedCount;
  }

  /**
   * Re-hydrates persisted `budget_intent` records after a crash/restart so BOTH previously settled
   * usage AND unsettled conservative pending reservations (e.g. SIGKILL before `turn_end`) remain
   * accounted on this lease and any ancestor root lease (idempotent per `attemptId`).
   */
  restorePersistedAttempts(records: readonly PersistedBudgetIntentRecord[]): void {
    const now = Date.now();
    for (const rec of records) {
      if (rec.status === "released") {
        if (!this.settledAttempts.has(rec.attemptId)) {
          this.pending.delete(rec.attemptId);
          this.releasedAttempts.add(rec.attemptId);
        }
        this.parent?.restorePersistedAttempts([rec]);
        continue;
      }
      if (rec.status === "settled") {
        if (this.settledAttempts.has(rec.attemptId)) continue;
        const actualTokens = rec.actualTokens ?? 0;
        const actualCost = rec.actualCostMicros ?? 0;
        this.pending.delete(rec.attemptId);
        this.consumedTokens += actualTokens;
        this.consumedCostMicros += actualCost;
        this.settledAttempts.set(rec.attemptId, { tokens: actualTokens, costMicros: actualCost });
        this.parent?.restorePersistedAttempts([rec]);
        continue;
      }
      // `reserved` or `pending` without settlement -> restore conservative pending reservation!
      if (this.settledAttempts.has(rec.attemptId) || this.pending.has(rec.attemptId)) {
        continue;
      }
      const reservedTokens = Math.max(
        0,
        Math.ceil(rec.reservedTokens ?? rec.estimatedInputTokens + rec.effectiveMaxOutputTokens),
      );
      const reservedCostMicros = Math.max(0, Math.ceil(rec.reservedCostMicros ?? 0));
      this.pending.set(rec.attemptId, {
        attemptId: rec.attemptId,
        reservedTokens,
        reservedCostMicros,
        settled: false,
        conservativeRetained: true,
        createdAtMs: now,
        reconcileDeadlineMs: now + this.defaultReconcileWindowMs,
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

  /**
   * Pure read-only preview of the unused budget slice that would be carved out of this parent lease
   * for a foreground child detach (shared by `run-tree.ts` pre-commit facts and `transferUnusedSliceOnce`).
   */
  previewTransferUnusedSlice(input: {
    readonly childLease?: BudgetLease;
    readonly fallbackChildAccounted?: {
      readonly maxTotalTokens?: number;
      readonly maxCostMicros?: number;
      readonly accountedTokens: number;
      readonly accountedCostMicros: number;
    };
    readonly fallbackChildTransferredOutTokens?: number;
    readonly fallbackChildTransferredOutCostMicros?: number;
    readonly requestedMaxTotalTokens?: number;
    readonly requestedMaxCostMicros?: number;
  }): {
    readonly transferredTokens?: number;
    readonly transferredCostMicros?: number;
  } {
    const minDefined = (...vals: (number | undefined)[]): number | undefined => {
      const present = vals.filter((v): v is number => v !== undefined && Number.isFinite(v));
      if (present.length === 0) return undefined;
      return Math.max(0, Math.floor(Math.min(...present)));
    };

    // Walk the ENTIRE ancestor chain (`this -> parent -> ... -> root`) so an intermediate parent
    // can NEVER carve out more than any bounded ancestor's actual remaining headroom!
    let parentRemainingTokens: number | undefined;
    let parentRemainingCost: number | undefined;
    let anc: InMemoryBudgetLease | undefined = this;
    while (anc) {
      if (anc.maxTotalTokens !== undefined) {
        const remTok = Math.max(
          0,
          anc.maxTotalTokens -
            anc.consumedTokens -
            anc.transferredOutTokens -
            anc.pendingTokenTotal(),
        );
        parentRemainingTokens = minDefined(parentRemainingTokens, remTok);
      }
      if (anc.maxCostMicros !== undefined) {
        const remCost = Math.max(
          0,
          anc.maxCostMicros -
            anc.consumedCostMicros -
            anc.transferredOutCostMicros -
            anc.pendingCostTotal(),
        );
        parentRemainingCost = minDefined(parentRemainingCost, remCost);
      }
      anc = anc.parent;
    }

    const childSnap = input.childLease?.snapshot();
    const innerChild = unwrapInMemoryBudgetLease(input.childLease);
    const childTransferredOutTokens = Math.max(
      innerChild?.getTransferredOutTotals().tokens ?? 0,
      Math.max(0, Math.floor(input.fallbackChildTransferredOutTokens ?? 0)),
    );
    const childTransferredOutCost = Math.max(
      innerChild?.getTransferredOutTotals().costMicros ?? 0,
      Math.max(0, Math.floor(input.fallbackChildTransferredOutCostMicros ?? 0)),
    );
    const inMemChildUnusedTokens =
      childSnap?.maxTotalTokens !== undefined
        ? Math.max(
            0,
            childSnap.maxTotalTokens -
              childSnap.consumedTokens -
              childSnap.reservedPendingTokens -
              childTransferredOutTokens,
          )
        : undefined;
    const persistedChildUnusedTokens =
      input.fallbackChildAccounted?.maxTotalTokens !== undefined
        ? Math.max(
            0,
            input.fallbackChildAccounted.maxTotalTokens -
              input.fallbackChildAccounted.accountedTokens,
          )
        : undefined;
    const childUnusedTokens = minDefined(inMemChildUnusedTokens, persistedChildUnusedTokens);

    const inMemChildUnusedCost =
      childSnap?.maxCostMicros !== undefined
        ? Math.max(
            0,
            childSnap.maxCostMicros -
              childSnap.consumedCostMicros -
              childSnap.reservedPendingCostMicros -
              childTransferredOutCost,
          )
        : undefined;
    const persistedChildUnusedCost =
      input.fallbackChildAccounted?.maxCostMicros !== undefined
        ? Math.max(
            0,
            input.fallbackChildAccounted.maxCostMicros -
              input.fallbackChildAccounted.accountedCostMicros,
          )
        : undefined;
    const childUnusedCost = minDefined(inMemChildUnusedCost, persistedChildUnusedCost);

    const transferredTokens = minDefined(
      childUnusedTokens,
      input.requestedMaxTotalTokens,
      parentRemainingTokens,
    );
    const transferredCostMicros = minDefined(
      childUnusedCost,
      input.requestedMaxCostMicros,
      parentRemainingCost,
    );
    return {
      ...(transferredTokens !== undefined ? { transferredTokens } : {}),
      ...(transferredCostMicros !== undefined ? { transferredCostMicros } : {}),
    };
  }

  /**
   * Idempotently (by `transferId`) carves the unused budget slice of a foreground child lease out
   * of this parent lease for a detached background run (§4.2 4.1, Scenario 5):
   *   - Already-incurred usage stays accounted on this parent & root ledger;
   *   - Unused slice is deducted from this parent and every ancestor cap at most once;
   *   - Pre-detach `childLease` remains intact so in-flight pre-detach attempts settle actual
   *     usage onto original parent/root and refund reservation headroom.
   */
  transferUnusedSliceOnce(input: {
    readonly transferId: string;
    readonly childRunId?: string;
    readonly childLease?: BudgetLease;
    readonly fallbackChildAccounted?: {
      readonly maxTotalTokens?: number;
      readonly maxCostMicros?: number;
      readonly accountedTokens: number;
      readonly accountedCostMicros: number;
    };
    readonly fallbackChildTransferredOutTokens?: number;
    readonly fallbackChildTransferredOutCostMicros?: number;
    readonly requestedMaxTotalTokens?: number;
    readonly requestedMaxCostMicros?: number;
  }): {
    readonly transferredTokens?: number;
    readonly transferredCostMicros?: number;
    readonly detachedLease: InMemoryBudgetLease;
  } {
    const existing = this.completedTransfers.get(input.transferId);
    if (existing) {
      return existing;
    }

    const { transferredTokens, transferredCostMicros } = this.previewTransferUnusedSlice(input);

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
    const detachedLease = new InMemoryBudgetLease({
      ...(input.childRunId ? { leaseId: `detached:${input.childRunId}` } : {}),
      ...(input.committedTokens !== undefined ? { maxTotalTokens: input.committedTokens } : {}),
      ...(input.committedCostMicros !== undefined
        ? { maxCostMicros: input.committedCostMicros }
        : {}),
      hardBudget: this.hardBudget,
      originRootBudgetInfo: this.getRootBudgetInfo(),
      defaultReconcileWindowMs: this.defaultReconcileWindowMs,
    });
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
    const parent = this.parent?.snapshot();
    const ancestorExceeded = parent !== undefined && isHardBudgetExceeded(parent);
    return {
      ...(this.maxTotalTokens !== undefined ? { maxTotalTokens: this.maxTotalTokens } : {}),
      ...(this.maxCostMicros !== undefined ? { maxCostMicros: this.maxCostMicros } : {}),
      hardBudget: this.hardBudget || Boolean(parent?.hardBudget),
      consumedTokens: this.consumedTokens,
      reservedPendingTokens: this.pendingTokenTotal(),
      consumedCostMicros: this.consumedCostMicros,
      reservedPendingCostMicros: this.pendingCostTotal(),
      ...(this.transferredOutTokens > 0
        ? { transferredOutTokens: this.transferredOutTokens }
        : {}),
      ...(this.transferredOutCostMicros > 0
        ? { transferredOutCostMicros: this.transferredOutCostMicros }
        : {}),
      ...(ancestorExceeded ? { ancestorHardBudgetExceeded: true } : {}),
    };
  }

  private pendingTokenTotal(): number {
    let total = 0;
    for (const p of this.pending.values()) {
      if (!p.settled) total += p.reservedTokens;
    }
    return total;
  }

  private pendingCostTotal(): number {
    let total = 0;
    for (const p of this.pending.values()) {
      if (!p.settled) total += p.reservedCostMicros;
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
  private readonly allowed: Set<string>;
  private readonly revoked = new Set<string>();
  private readonly terminateAfter: Set<string>;
  private readonly requireApproval: Set<string>;
  private revCounter = 1;

  constructor(options: DefaultPolicyGateOptions = {}) {
    this.allowed = new Set(options.allowedTools ?? []);
    this.terminateAfter = new Set(options.terminateAfterTools ?? []);
    this.requireApproval = new Set(options.approvalRequiredTools ?? []);
  }

  policyRev(): string {
    return `policy-rev-${this.revCounter}`;
  }

  getAllowedTools(): readonly string[] {
    return [...this.allowed].sort((a, b) => a.localeCompare(b, "en-US"));
  }

  hasApprovalOrTerminateRules(): boolean {
    return this.requireApproval.size > 0 || this.terminateAfter.size > 0;
  }

  grantTool(toolName: string): void {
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
      return {
        decision: "deny",
        reason: `Tool "${ctx.toolName}" is not explicitly granted in policy.`,
        policyRev: rev,
      };
    }
    if (this.requireApproval.has(ctx.toolName)) {
      return {
        decision: "require_approval",
        policyRev: rev,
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
      ...(this.terminateAfter.has(ctx.toolName) && ctx.effectClass !== "pure_read"
        ? { terminateAfterCall: true }
        : {}),
    };
  }

  reauthorizeOnAcquire(
    ctx: PolicyAuthorizationContext & { readonly approvedRequestId?: string },
  ): PolicyDecision {
    const rev = this.policyRev();
    if (this.revoked.has(ctx.toolName) || !this.allowed.has(ctx.toolName)) {
      return {
        decision: "deny",
        reason: `Tool "${ctx.toolName}" authorization is no longer valid on lock acquisition.`,
        policyRev: rev,
      };
    }
    return {
      decision: "allow",
      policyRev: rev,
      ...(this.terminateAfter.has(ctx.toolName) && ctx.effectClass !== "pure_read"
        ? { terminateAfterCall: true }
        : {}),
    };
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
  private readonly coordinator: SharedBudgetLineageCoordinator;

  constructor(
    readonly innerLease: InMemoryBudgetLease,
    private readonly journal: JournalPort,
    coordinator?: SharedBudgetLineageCoordinator,
  ) {
    this.coordinator = coordinator ?? new SharedBudgetLineageCoordinator(journal);
  }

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

  getTrackedAttemptIds(): readonly string[] {
    return this.innerLease.getTrackedAttemptIds();
  }

  async reserve(req: BudgetReservationRequest): Promise<BudgetReservationReceipt> {
    const localReceipt = this.innerLease.reserve(req);
    if (!localReceipt.granted) {
      return localReceipt;
    }
    if (!this.journal.isDurable) {
      return localReceipt;
    }

    const rootInfo = this.innerLease.getRootBudgetInfo();
    const lineageScopes = this.innerLease.getLineageScopes();
    const localSnap = this.innerLease.snapshot();
    try {
      const sharedRes = await this.coordinator.reserveSharedRootBudget({
        rootLeaseId: rootInfo.rootLeaseId,
        runId: req.runId,
        attemptId: req.attemptId,
        reservedTokens: localReceipt.reservedTokens,
        reservedCostMicros: localReceipt.reservedCostMicros ?? 0,
        hardBudget: localSnap.hardBudget,
        ...(rootInfo.rootMaxTotalTokens !== undefined
          ? { rootMaxTotalTokens: rootInfo.rootMaxTotalTokens }
          : {}),
        ...(rootInfo.rootMaxCostMicros !== undefined
          ? { rootMaxCostMicros: rootInfo.rootMaxCostMicros }
          : {}),
        ...(localSnap.maxTotalTokens !== undefined
          ? { sliceMaxTotalTokens: localSnap.maxTotalTokens }
          : {}),
        ...(localSnap.maxCostMicros !== undefined
          ? { sliceMaxCostMicros: localSnap.maxCostMicros }
          : {}),
        lineageScopes,
      });
      if (!sharedRes.granted) {
        this.innerLease.releaseUndelivered(req.attemptId);
        return {
          granted: false,
          reason: sharedRes.reason ?? "budget_exceeded",
          reservedTokens: 0,
        };
      }
      return {
        granted: true,
        reservedTokens: localReceipt.reservedTokens,
        ...(localReceipt.reservedCostMicros !== undefined
          ? { reservedCostMicros: localReceipt.reservedCostMicros }
          : {}),
        revoke: async () => {
          this.innerLease.releaseUndelivered(req.attemptId);
          await this.coordinator.releaseSharedRootBudget({
            rootLeaseId: rootInfo.rootLeaseId,
            attemptId: req.attemptId,
          });
        },
      };
    } catch (err) {
      this.innerLease.releaseUndelivered(req.attemptId);
      throw err;
    }
  }

  async settle(input: BudgetSettlementInput): Promise<void> {
    this.innerLease.settle(input);
    if (!this.journal.isDurable) return;
    const rootInfo = this.innerLease.getRootBudgetInfo();
    if (!input.terminalUsageMissing && input.usage && input.usage.authoritative) {
      const actualTokens = input.usage.totalInputTokens + input.usage.outputTokens;
      const actualCost =
        input.usage.costMicros !== undefined
          ? input.usage.costMicros
          : input.pricing
            ? calculateUsageCostMicros(input.usage, input.pricing)
            : 0;
      await this.coordinator.settleSharedRootBudget({
        rootLeaseId: rootInfo.rootLeaseId,
        attemptId: input.attemptId,
        actualTokens,
        actualCostMicros: actualCost,
        conservativeRetained: false,
      });
    } else {
      await this.coordinator.settleSharedRootBudget({
        rootLeaseId: rootInfo.rootLeaseId,
        attemptId: input.attemptId,
        conservativeRetained: true,
      });
    }
  }

  async releaseUndelivered(attemptId: string): Promise<void> {
    this.innerLease.releaseUndelivered(attemptId);
    if (!this.journal.isDurable) return;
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

export function unwrapInMemoryBudgetLease(
  lease: BudgetLease | undefined,
): InMemoryBudgetLease | undefined {
  if (!lease) return undefined;
  if (lease instanceof InMemoryBudgetLease) return lease;
  if (lease instanceof JournalBackedSharedBudgetLease) return lease.innerLease;
  return undefined;
}

export function wrapWithSharedJournalRootBudget(
  lease: BudgetLease,
  journal: JournalPort,
  coordinator?: SharedBudgetLineageCoordinator,
): BudgetLease {
  if (!journal.isDurable) {
    return lease;
  }
  if (lease instanceof JournalBackedSharedBudgetLease) {
    return lease;
  }
  if (!(lease instanceof InMemoryBudgetLease)) {
    return lease;
  }
  const snap = lease.snapshot();
  const rootInfo = lease.getRootBudgetInfo();
  const hasBoundedCap =
    snap.hardBudget &&
    (rootInfo.rootMaxTotalTokens !== undefined ||
      rootInfo.rootMaxCostMicros !== undefined ||
      snap.maxTotalTokens !== undefined ||
      snap.maxCostMicros !== undefined ||
      lease
        .getLineageScopes()
        .some((s) => s.maxTotalTokens !== undefined || s.maxCostMicros !== undefined));
  if (!hasBoundedCap) {
    return lease;
  }
  return new JournalBackedSharedBudgetLease(lease, journal, coordinator);
}
