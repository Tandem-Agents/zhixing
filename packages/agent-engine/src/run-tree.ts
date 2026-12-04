import { recordedParent, isCurrentWriter, childMembership } from "./journal-state-reducer.js";
import crypto from "node:crypto";
import { isHardBudgetExceeded } from "./attempt-budget.js";
import { attemptsBeforeLocalPromotion, SharedBudgetLineageCoordinator } from "./budget-lineage.js";
import {
  CrossAuthorityMigrationError,
  DurabilityRequiredError,
  IdempotencyConflictError,
  SubRunLimitExceededError,
  StaleWriterEpochError,
  VersionConflictError,
  type BudgetLease,
  type BudgetReservationReceipt,
  type BudgetReservationRequest,
  type BudgetSettlementInput,
  type BudgetSnapshot,
  type CanonicalItem,
  type DetachSubRunReceipt,
  type DetachSubRunRequest,
  type EngineLimits,
  type EngineRunSpec,
  type FactEvent,
  type JournalPort,
  type JournalRunSnapshot,
  type PolicyAuthorizationContext,
  type PolicyDecision,
  type PolicyGate,
  type RunHandle,
  type RunTerminal,
  type SubRunSpec,
  type UnattendedApprovalPolicy,
  type UnconfirmedEffectRecord,
} from "./contracts.js";
import { deepCloneAndFreeze } from "./memory-journal.js";
import {
  InMemoryBudgetLease,
  calculateUpperBoundCostMicros,
  calculateUsageCostMicros,
  unwrapInMemoryBudgetLease,
} from "./retry-and-budget.js";
import { canonicalJsonStringify } from "./schema-validator.js";

export const DEFAULT_MAX_SUBRUN_DEPTH = 2;
export const DEFAULT_MAX_ACTIVE_SUBRUNS = 4;

/**
 * Alias highlighting hierarchical shared-root budget accounting across parent + sub-runs.
 */
export const HierarchicalBudgetLease = InMemoryBudgetLease;

/**
 * Child budget-slice wrapper used when a custom `BudgetLease` port does not implement
 * `deriveChildLease`: enforces the child's own `maxTotalTokens` / `maxCostMicros` ceiling locally
 * while delegating every reservation/settlement/release atomically to the parent lease!
 */
class SlicedChildBudgetLease implements BudgetLease {
  private readonly maxTotalTokens?: number;
  private readonly maxCostMicros?: number;
  private consumedTokens = 0;
  private consumedCostMicros = 0;
  private readonly pending = new Map<
    string,
    { reservedTokens: number; reservedCostMicros: number; settled: boolean }
  >();
  private readonly settledAttempts = new Set<string>();

  constructor(
    private readonly parentLease: BudgetLease,
    slice: { readonly maxTotalTokens?: number; readonly maxCostMicros?: number },
  ) {
    this.maxTotalTokens = slice.maxTotalTokens;
    this.maxCostMicros = slice.maxCostMicros;
  }

  async reserve(req: BudgetReservationRequest): Promise<BudgetReservationReceipt> {
    if (this.settledAttempts.has(req.attemptId)) {
      return { granted: true, reservedTokens: 0 };
    }
    const existing = this.pending.get(req.attemptId);
    if (existing) {
      return {
        granted: true,
        reservedTokens: existing.reservedTokens,
        reservedCostMicros: existing.reservedCostMicros,
      };
    }

    const parentSnap = this.parentLease.snapshot();
    const hardBudget = parentSnap.hardBudget;
    const neededTokens =
      Math.max(0, Math.ceil(req.estimatedInputTokens)) +
      Math.max(0, Math.ceil(req.effectiveMaxOutputTokens));
    const hasExplicitCost =
      req.explicitCostMicros !== undefined && Number.isFinite(req.explicitCostMicros);
    const neededCost = hasExplicitCost
      ? Math.max(0, Math.ceil(req.explicitCostMicros!))
      : req.pricing !== undefined
        ? calculateUpperBoundCostMicros(
            req.estimatedInputTokens,
            req.effectiveMaxOutputTokens,
            req.pricing,
          )
        : 0;

    if (
      this.maxCostMicros !== undefined &&
      hardBudget &&
      (!req.pricingKnown || (!req.pricing && !hasExplicitCost))
    ) {
      return { granted: false, reason: "cost_upper_bound_unverifiable", reservedTokens: 0 };
    }
    if (this.maxTotalTokens !== undefined) {
      const pendingTokens = [...this.pending.values()].reduce(
        (sum, p) => sum + (p.settled ? 0 : p.reservedTokens),
        0,
      );
      if (this.consumedTokens + pendingTokens + neededTokens > this.maxTotalTokens) {
        return { granted: false, reason: "budget_exceeded", reservedTokens: 0 };
      }
    }
    if (this.maxCostMicros !== undefined) {
      const pendingCost = [...this.pending.values()].reduce(
        (sum, p) => sum + (p.settled ? 0 : p.reservedCostMicros),
        0,
      );
      if (this.consumedCostMicros + pendingCost + neededCost > this.maxCostMicros) {
        return { granted: false, reason: "budget_exceeded", reservedTokens: 0 };
      }
    }

    // Synchronously reserve provisional slice occupancy BEFORE awaiting `parentLease.reserve(req)`
    // so concurrent child/grandchild reservations can NEVER overshoot the slice cap across async boundaries!
    const provisionalEntry = {
      reservedTokens: neededTokens,
      reservedCostMicros: neededCost,
      settled: false,
    };
    this.pending.set(req.attemptId, provisionalEntry);

    let parentReceipt: BudgetReservationReceipt;
    try {
      parentReceipt = await this.parentLease.reserve(req);
    } catch (err) {
      this.pending.delete(req.attemptId);
      throw err;
    }
    if (!parentReceipt.granted) {
      this.pending.delete(req.attemptId);
      return parentReceipt;
    }

    const finalTokens = Math.max(neededTokens, parentReceipt.reservedTokens);
    const finalCost = Math.max(neededCost, parentReceipt.reservedCostMicros ?? 0);
    provisionalEntry.reservedTokens = finalTokens;
    provisionalEntry.reservedCostMicros = finalCost;

    // Re-check slice ceilings in case parent granted a larger conservative reservation than estimated locally.
    const totalPendingTokens = [...this.pending.values()].reduce(
      (sum, p) => sum + (p.settled ? 0 : p.reservedTokens),
      0,
    );
    const totalPendingCost = [...this.pending.values()].reduce(
      (sum, p) => sum + (p.settled ? 0 : p.reservedCostMicros),
      0,
    );
    const exceedsTokenSlice =
      this.maxTotalTokens !== undefined && this.consumedTokens + totalPendingTokens > this.maxTotalTokens;
    const exceedsCostSlice =
      this.maxCostMicros !== undefined && this.consumedCostMicros + totalPendingCost > this.maxCostMicros;
    if (exceedsTokenSlice || exceedsCostSlice) {
      this.pending.delete(req.attemptId);
      if (parentReceipt.revoke) {
        await parentReceipt.revoke();
      } else {
        await this.parentLease.releaseUndelivered(req.attemptId);
      }
      return { granted: false, reason: "budget_exceeded", reservedTokens: 0 };
    }

    return {
      ...parentReceipt,
      revoke: async () => {
        this.pending.delete(req.attemptId);
        if (parentReceipt.revoke) {
          await parentReceipt.revoke();
        } else {
          await this.parentLease.releaseUndelivered(req.attemptId);
        }
      },
    };
  }

  async settle(input: BudgetSettlementInput): Promise<void> {
    if (this.settledAttempts.has(input.attemptId)) return;
    const res = this.pending.get(input.attemptId);
    if (!input.terminalUsageMissing && input.usage && input.usage.authoritative) {
      const actualTokens = input.usage.totalInputTokens + input.usage.outputTokens;
      const actualCost =
        input.usage.costMicros !== undefined
          ? input.usage.costMicros
          : input.pricing
            ? calculateUsageCostMicros(input.usage, input.pricing)
            : 0;
      this.consumedTokens += actualTokens;
      this.consumedCostMicros += actualCost;
      this.settledAttempts.add(input.attemptId);
      if (res) {
        res.settled = true;
        this.pending.delete(input.attemptId);
      }
    }
    await this.parentLease.settle(input);
  }

  async releaseUndelivered(attemptId: string): Promise<void> {
    if (this.settledAttempts.has(attemptId)) return;
    this.pending.delete(attemptId);
    await this.parentLease.releaseUndelivered(attemptId);
  }

  deriveChildLease(slice: {
    readonly childRunId: string;
    readonly maxTotalTokens?: number;
    readonly maxCostMicros?: number;
  }): BudgetLease {
    return new SlicedChildBudgetLease(this, slice);
  }

  snapshot(): BudgetSnapshot {
    const parentSnap = this.parentLease.snapshot();
    const pendingTokens = [...this.pending.values()].reduce(
      (sum, p) => sum + (p.settled ? 0 : p.reservedTokens),
      0,
    );
    const pendingCost = [...this.pending.values()].reduce(
      (sum, p) => sum + (p.settled ? 0 : p.reservedCostMicros),
      0,
    );
    const ancestorExceeded = parentSnap.hardBudget && isHardBudgetExceeded(parentSnap);
    return {
      ...(this.maxTotalTokens !== undefined ? { maxTotalTokens: this.maxTotalTokens } : {}),
      ...(this.maxCostMicros !== undefined ? { maxCostMicros: this.maxCostMicros } : {}),
      hardBudget: parentSnap.hardBudget,
      ...(ancestorExceeded ? { ancestorHardBudgetExceeded: true } : {}),
      consumedTokens: this.consumedTokens,
      reservedPendingTokens: pendingTokens,
      consumedCostMicros: this.consumedCostMicros,
      reservedPendingCostMicros: pendingCost,
    };
  }

  getTrackedAttemptIds(): readonly string[] {
    return [...new Set([...this.settledAttempts.values(), ...this.pending.keys()])];
  }
}

/**
 * Live monotonic permission intersection for sub-runs (§4.2 4.1, Scenario 5):
 *   - Child effective permission is ALWAYS `ParentLivePolicy ∩ ChildProfile` (monotonic narrowing only);
 *   - While attached in foreground, per-parent `revoke_permission` immediately blocks unstarted child calls;
 *   - After same-authority `detachSubRun`, parent ordinary cancel no longer kills the child, while the
 *     shared global `PolicyGate` STILL enforces real-time revocations on every unstarted child call.
 */
export class IntersectedSubRunPolicyGate implements PolicyGate {
  private detached = false;
  markDetached(): void { this.detached = true; }
  private readonly childAllowedTools?: ReadonlySet<string>;
  private backgroundAllowedTools?: ReadonlySet<string>;
  private readonly localRevoked = new Set<string>();
  private localAllRevoked = false;
  private revBump = 0;

  constructor(
    private readonly opts: {
      readonly parentPolicyGate: PolicyGate;
      readonly isParentRunToolRevoked?: (toolName: string) => boolean;
      readonly isDetachedFromParentRun?: () => boolean;
      readonly childPolicyGate?: PolicyGate;
      readonly childAllowedTools?: readonly string[];
    },
  ) {
    if (opts.childAllowedTools !== undefined) {
      this.childAllowedTools = new Set(opts.childAllowedTools);
    }
  }

  /** Apply an optional narrower capability ceiling upon `detachSubRun` (never widens permissions). */
  applyBackgroundCeiling(allowedTools?: readonly string[]): void {
    if (!allowedTools) return;
    this.backgroundAllowedTools = new Set(allowedTools);
    this.revBump += 1;
  }

  getStaticAllowedTools(): readonly string[] | undefined {
    const sets: ReadonlySet<string>[] = [];
    if (this.childAllowedTools) sets.push(this.childAllowedTools);
    if (this.backgroundAllowedTools) sets.push(this.backgroundAllowedTools);
    const parentGate = this.opts.parentPolicyGate;
    if (parentGate instanceof IntersectedSubRunPolicyGate) {
      const pAllowed = parentGate.getStaticAllowedTools();
      if (pAllowed) sets.push(new Set(pAllowed));
    } else if ("getAllowedTools" in parentGate && typeof (parentGate as { getAllowedTools?: unknown }).getAllowedTools === "function") {
      sets.push(new Set((parentGate as { getAllowedTools: () => readonly string[] }).getAllowedTools()));
    }
    const childGate = this.opts.childPolicyGate;
    if (childGate instanceof IntersectedSubRunPolicyGate) {
      const cAllowed = childGate.getStaticAllowedTools();
      if (cAllowed) sets.push(new Set(cAllowed));
    } else if (childGate && "getAllowedTools" in childGate && typeof (childGate as { getAllowedTools?: unknown }).getAllowedTools === "function") {
      sets.push(new Set((childGate as { getAllowedTools: () => readonly string[] }).getAllowedTools()));
    }
    if (sets.length === 0) return undefined;
    let intersection = [...sets[0]!];
    for (let i = 1; i < sets.length; i++) {
      const s = sets[i]!;
      intersection = intersection.filter((name) => s.has(name));
    }
    return intersection.sort((a, b) => a.localeCompare(b, "en-US"));
  }

  requiresExternalAuthority(): boolean {
    const checkGate = (g?: PolicyGate): boolean => {
      if (!g) return false;
      if (g instanceof IntersectedSubRunPolicyGate) return g.requiresExternalAuthority();
      if ("hasApprovalOrTerminateRules" in g && typeof (g as { hasApprovalOrTerminateRules?: unknown }).hasApprovalOrTerminateRules === "function") {
        return (g as { hasApprovalOrTerminateRules: () => boolean }).hasApprovalOrTerminateRules();
      }
      return true;
    };
    return checkGate(this.opts.parentPolicyGate) || checkGate(this.opts.childPolicyGate);
  }

  policyRev(): string {
    const pRev = this.opts.parentPolicyGate.policyRev?.() ?? "p0";
    const cRev = this.opts.childPolicyGate?.policyRev?.() ?? "c0";
    return `${pRev}&${cRev}&r${this.revBump}`;
  }

  revokeTool(toolName?: string): void {
    if (toolName) {
      this.localRevoked.add(toolName);
    } else {
      this.localAllRevoked = true;
    }
    this.opts.childPolicyGate?.revokeTool?.(toolName);
    this.revBump += 1;
  }

  async authorize(ctx: PolicyAuthorizationContext): Promise<PolicyDecision> {
    const localBlock = this.checkLocalAndCeiling(ctx.toolName);
    if (localBlock) return localBlock;

    const parentDec = await this.opts.parentPolicyGate.authorize(ctx);
    if (parentDec.decision === "deny") {
      return parentDec;
    }

    if (!this.opts.childPolicyGate) {
      return parentDec;
    }

    const childDec = await this.opts.childPolicyGate.authorize(ctx);
    return intersectPolicyDecisions(parentDec, childDec, this.policyRev());
  }

  async reauthorizeOnAcquire(
    ctx: PolicyAuthorizationContext & { readonly approvedRequestId?: string },
  ): Promise<PolicyDecision> {
    const localBlock = this.checkLocalAndCeiling(ctx.toolName);
    if (localBlock) return localBlock;

    const parentDec = this.opts.parentPolicyGate.reauthorizeOnAcquire
      ? await this.opts.parentPolicyGate.reauthorizeOnAcquire(ctx)
      : await this.opts.parentPolicyGate.authorize(ctx);
    if (parentDec.decision === "deny") {
      return parentDec;
    }

    if (!this.opts.childPolicyGate) {
      return parentDec;
    }

    const childDec = this.opts.childPolicyGate.reauthorizeOnAcquire
      ? await this.opts.childPolicyGate.reauthorizeOnAcquire(ctx)
      : await this.opts.childPolicyGate.authorize(ctx);
    return intersectPolicyDecisions(parentDec, childDec, this.policyRev());
  }

  private checkLocalAndCeiling(toolName: string): PolicyDecision | undefined {
    const rev = this.policyRev();
    if (this.localAllRevoked || this.localRevoked.has(toolName)) {
      return {
        decision: "deny",
        reason: `Sub-run permission revoked for tool "${toolName}".`,
        policyRev: rev,
      };
    }
    if (this.childAllowedTools && !this.childAllowedTools.has(toolName)) {
      return {
        decision: "deny",
        reason: `Tool "${toolName}" is outside sub-run allowed profile.`,
        policyRev: rev,
      };
    }
    if (this.backgroundAllowedTools && !this.backgroundAllowedTools.has(toolName)) {
      return {
        decision: "deny",
        reason: `Tool "${toolName}" is outside detached background capability ceiling.`,
        policyRev: rev,
      };
    }
    if (!this.detached && !this.opts.isDetachedFromParentRun?.() && this.opts.isParentRunToolRevoked?.(toolName)) {
      return {
        decision: "deny",
        reason: `Parent run revoked permission for tool "${toolName}".`,
        policyRev: rev,
      };
    }
    return undefined;
  }
}

function intersectPolicyDecisions(
  parentDec: PolicyDecision,
  childDec: PolicyDecision,
  policyRev: string,
): PolicyDecision {
  if (parentDec.decision === "deny") return parentDec;
  if (childDec.decision === "deny") return childDec;
  if (parentDec.decision === "require_approval") return parentDec;
  if (childDec.decision === "require_approval") return childDec;
  return {
    decision: "allow",
    policyRev,
    ...(parentDec.terminateAfterCall || childDec.terminateAfterCall
      ? { terminateAfterCall: true }
      : {}),
  };
}

/**
 * Wraps any `PolicyGate` with declarative unattended approval handling (§4.2 4.1):
 *   - NEVER overrides an explicit `deny` from `baseGate` (zero privilege escalation);
 *   - Handles `require_approval` according to `auto_deny`, `park_for_assignee` (with explicit
 *     assignee + bounded deadline), or `narrow_allow_within_profile`.
 */
export function wrapPolicyGateWithUnattendedPolicy(
  baseGate: PolicyGate,
  policy: UnattendedApprovalPolicy,
): PolicyGate {
  const narrowAllowed =
    policy.mode === "narrow_allow_within_profile" ? new Set(policy.allowedTools) : undefined;

  const transform = (decision: PolicyDecision, toolName: string): PolicyDecision => {
    if (decision.decision !== "require_approval") {
      return decision;
    }
    if (policy.mode === "auto_deny") {
      return {
        decision: "deny",
        reason:
          policy.reason ??
          `Unattended run policy auto-denied approval-required tool "${toolName}".`,
        policyRev: decision.policyRev,
      };
    }
    if (policy.mode === "narrow_allow_within_profile") {
      if (narrowAllowed?.has(toolName)) {
        return {
          decision: "allow",
          policyRev: decision.policyRev,
        };
      }
      return {
        decision: "deny",
        reason: `Unattended narrow profile denied approval-required tool "${toolName}".`,
        policyRev: decision.policyRev,
      };
    }
    const maxDeadline = Date.now() + Math.max(1, Math.floor(policy.maxApprovalWaitMs));
    const boundedDeadline =
      Number.isFinite(decision.ticket.deadlineMs) && decision.ticket.deadlineMs > 0
        ? Math.min(decision.ticket.deadlineMs, maxDeadline)
        : maxDeadline;
    return {
      decision: "require_approval",
      policyRev: decision.policyRev,
      ticket: {
        ...decision.ticket,
        subject: policy.assignee,
        deadlineMs: boundedDeadline,
        requiresCrossRestartDurability: true,
      },
    };
  };

  return {
    policyRev: () => baseGate.policyRev?.() ?? "unattended-rev-1",
    revokeTool: (toolName) => baseGate.revokeTool?.(toolName),
    async authorize(ctx) {
      const dec = await baseGate.authorize(ctx);
      return transform(dec, ctx.toolName);
    },
    async reauthorizeOnAcquire(ctx) {
      const dec = baseGate.reauthorizeOnAcquire
        ? await baseGate.reauthorizeOnAcquire(ctx)
        : await baseGate.authorize(ctx);
      if (dec.decision === "deny") return dec;
      if (dec.decision === "require_approval" && policy.mode === "narrow_allow_within_profile") {
        return transform(dec, ctx.toolName);
      }
      return dec;
    },
  };
}

export interface ManagedSubRunLink {
  readonly parentRunId: string;
  readonly childRunId: string;
  readonly depth: number;
  readonly intersectedGate: IntersectedSubRunPolicyGate;
  childLease: BudgetLease;
  readonly ownBudgetSlice?: {
    readonly maxTotalTokens?: number;
    readonly maxCostMicros?: number;
  };
  readonly handle: RunHandle;
  detached: boolean;
  transferId?: string;
  controllerId?: string;
}

export interface RunTreeParentAccessor {
  readonly runId: string;
  readonly depth: number;
  readonly spec: EngineRunSpec;
  readonly limits?: EngineLimits;
  readonly policyGate: PolicyGate;
  readonly budgetLease: BudgetLease;
  readonly isToolRevoked: (toolName: string) => boolean;
  readonly getCommittedItemsSnapshot: () => readonly CanonicalItem[];
  readonly getVersionAndEpoch: () => {
    readonly version: number;
    readonly writerEpoch: number;
    readonly closed: boolean;
    readonly cancelAccepted: boolean;
  };
  readonly nextSeq: () => number;
  readonly syncCommittedVersion: (newVersion: number, fact: FactEvent) => void;
  readonly reconcileExternalSnapshot?: (snap: JournalRunSnapshot) => Promise<void>;
}

export interface RunTreeChildAccessor {
  readonly runId: string;
  readonly getVersionAndEpoch: () => {
    readonly version: number;
    readonly writerEpoch: number;
    readonly closed: boolean;
  };
  readonly nextSeq: () => number;
  readonly syncCommittedVersion: (newVersion: number, fact: FactEvent) => void;
  readonly reconcileExternalSnapshot?: (snap: JournalRunSnapshot) => Promise<void>;
  readonly applyDetachedBudgetLease: (
    lease: BudgetLease,
    backgroundDeadlineMs?: number,
    transferId?: string,
  ) => void;
}

/**
 * Coordinates 4-form governed run trees (`spawnSubRun`, foreground cancel cascade,
 * and same-authority multi-run single-transaction `detachSubRun`) (§4.2 4.1, Scenario 5).
 */
interface PendingSpawnEntry {
  readonly childRunId: string;
  committed?: boolean;
  stoppedReason?: string;
  readonly settledPromise: Promise<void>;
  readonly markSettled: () => void;
}

export class RunTreeCoordinator {
  private readonly foregroundChildrenByParent = new Map<string, Map<string, ManagedSubRunLink>>();
  private readonly pendingSpawnsByParent = new Map<string, Map<string, PendingSpawnEntry>>();
  private readonly linksByChildId = new Map<string, ManagedSubRunLink>();
  constructor(
    private readonly journal: JournalPort,
    private readonly budgetCoordinator: SharedBudgetLineageCoordinator = new SharedBudgetLineageCoordinator(
      journal,
    ),
  ) {}

  getSubRunLink(childRunId: string): ManagedSubRunLink | undefined {
    return this.linksByChildId.get(childRunId);
  }

  getForegroundChildren(parentRunId: string): readonly ManagedSubRunLink[] {
    const map = this.foregroundChildrenByParent.get(parentRunId);
    if (!map) return [];
    return [...map.values()].filter((link) => !link.detached);
  }

  /**
   * Recursively re-homes the budget leases of all non-detached foreground descendants (`G`, `GG`, ...)
   * onto a parent's newly detached background slice lease (`detached:<parentRunId>`) so post-detach
   * descendant spend is accounted directly against the enclosing detached slice!
   */
  rehomeForegroundDescendantsBudget(input: {
    readonly parentRunId: string;
    readonly parentDetachedLease: BudgetLease;
    readonly transferId?: string;
    readonly wrapLease: (lease: BudgetLease) => BudgetLease;
    readonly onDescendantRehomed: (
      descendantRunId: string,
      rehomedLease: BudgetLease,
      transferId?: string,
    ) => void;
  }): void {
    const children = this.getForegroundChildren(input.parentRunId);
    if (children.length === 0) return;
    const parentInner = unwrapInMemoryBudgetLease(input.parentDetachedLease);
    for (const descLink of children) {
      let nextDescBase: BudgetLease;
      if (parentInner) {
        nextDescBase = parentInner.deriveChildLease({
          childRunId: descLink.childRunId,
          leaseId: `run:${descLink.childRunId}`,
          ...(descLink.ownBudgetSlice?.maxTotalTokens !== undefined
            ? { maxTotalTokens: descLink.ownBudgetSlice.maxTotalTokens }
            : {}),
          ...(descLink.ownBudgetSlice?.maxCostMicros !== undefined
            ? { maxCostMicros: descLink.ownBudgetSlice.maxCostMicros }
            : {}),
        });
      } else if (input.parentDetachedLease.deriveChildLease) {
        nextDescBase = input.parentDetachedLease.deriveChildLease({
          childRunId: descLink.childRunId,
          ...(descLink.ownBudgetSlice?.maxTotalTokens !== undefined
            ? { maxTotalTokens: descLink.ownBudgetSlice.maxTotalTokens }
            : {}),
          ...(descLink.ownBudgetSlice?.maxCostMicros !== undefined
            ? { maxCostMicros: descLink.ownBudgetSlice.maxCostMicros }
            : {}),
        });
      } else if (
        descLink.ownBudgetSlice &&
        (descLink.ownBudgetSlice.maxTotalTokens !== undefined ||
          descLink.ownBudgetSlice.maxCostMicros !== undefined)
      ) {
        nextDescBase = new SlicedChildBudgetLease(
          input.parentDetachedLease,
          descLink.ownBudgetSlice,
        );
      } else {
        nextDescBase = input.parentDetachedLease;
      }
      const wrappedDescLease = input.wrapLease(nextDescBase);
      descLink.childLease = wrappedDescLease;
      input.onDescendantRehomed(descLink.childRunId, wrappedDescLease, input.transferId);
      this.rehomeForegroundDescendantsBudget({
        parentRunId: descLink.childRunId,
        parentDetachedLease: nextDescBase,
        ...(input.transferId !== undefined ? { transferId: input.transferId } : {}),
        wrapLease: input.wrapLease,
        onDescendantRehomed: input.onDescendantRehomed,
      });
    }
  }

  hasPendingSpawns(parentRunId: string): boolean {
    return (this.pendingSpawnsByParent.get(parentRunId)?.size ?? 0) > 0;
  }

  hasUnstoppedPendingSpawns(parentRunId: string): boolean {
    const map = this.pendingSpawnsByParent.get(parentRunId);
    if (!map) return false;
    for (const entry of map.values()) {
      if (entry.stoppedReason === undefined) return true;
    }
    return false;
  }

  isPendingSpawnStopped(parentRunId: string, childRunId: string): string | undefined {
    return this.pendingSpawnsByParent.get(parentRunId)?.get(childRunId)?.stoppedReason;
  }

  /**
   * Marks all in-flight `spawnSubRun` calls for `parentRunId` as stopped and waits up to `graceMs`
   * for them to settle before parent seals terminal; returns any childRunIds still unsettled after grace.
   */
  async stopAndDrainPendingSpawns(
    parentRunId: string,
    reason: string,
    graceMs = 250,
  ): Promise<readonly string[]> {
    const map = this.pendingSpawnsByParent.get(parentRunId);
    if (!map || map.size === 0) return [];
    const entries = [...map.values()];
    for (const entry of entries) {
      if (!entry.stoppedReason) {
        entry.stoppedReason = reason;
      }
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all(entries.map((e) => e.settledPromise)),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(20, graceMs));
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    const stillPending: string[] = [];
    const current = this.pendingSpawnsByParent.get(parentRunId);
    for (const entry of entries) {
      if (current?.get(entry.childRunId) === entry && !entry.committed) {
        stillPending.push(entry.childRunId);
      }
    }
    return stillPending;
  }

  /**
   * Synchronously validates depth & active-subrun limits AND atomically reserves a spawn slot
   * so concurrent `spawnSubRun` calls can NEVER race past `maxActiveSubRuns` or escape parent seal!
   */
  /** Bind a child's persisted open identity to its parent before any child driver starts. */
  async commitForegroundCreation(
    parent: RunTreeParentAccessor,
    child: {
      runId: string;
      inputId: string;
      payloadDigest: string;
      writerEpoch: number;
      initialEntries?: readonly import("./contracts.js").RunOpeningEntry[];
      persistedSpec?: import("./contracts.js").PersistedRunSpecHeader;
    },
    relation: { depth: number; contextMode: "isolated" | "fork_prefix" },
    stopped: () => boolean,
    verifyExisting: () => Promise<unknown>,
  ): Promise<{ created: boolean; detached: boolean }> {
    if (!this.journal.commitMultiRun)
      throw new Error("Sub-run creation requires an atomic multi-run journal.");
    for (let pass = 0; ; pass++) {
      const snapshot = await this.journal.snapshot(parent.runId);
      if (
        !snapshot ||
        snapshot.closed ||
        snapshot.cancelAccepted ||
        snapshot.writerEpoch !== parent.getVersionAndEpoch().writerEpoch ||
        stopped()
      ) {
        throw new Error("The parent can no longer create a foreground child.");
      }
      await parent.reconcileExternalSnapshot?.(snapshot);
      const existing = await this.journal.snapshot(child.runId);
      const membership = childMembership(snapshot.facts).get(child.runId);
      if (existing) {
        if (
          (existing.parentRunId ?? existing.persistedSpec?.parentRunId) !== parent.runId ||
          existing.openInputId !== child.inputId
        ) {
          throw new IdempotencyConflictError(
            child.runId,
            "The existing child belongs to a different spawn request.",
          );
        }
        const original = snapshot.facts.find(f => f.type === "subrun_spawned" && f.childRunId === child.runId && f.childInputId === child.inputId);
        if (original?.type === "subrun_spawned" && original.contextMode !== relation.contextMode)
          throw new IdempotencyConflictError(child.inputId, "The original child has a different context mode.");
        await verifyExisting();
        if (membership === "foreground" || membership === "detached")
          return { created: false, detached: membership === "detached" || existing.closed };
      } else if (
        membership === "foreground" &&
        snapshot.facts.some(
          (f) =>
            f.type === "subrun_spawned" &&
            f.childRunId === child.runId &&
            f.childInputId !== undefined,
        )
      ) {
        throw new Error("The journal is missing a previously committed named child.");
      }
      const fact: FactEvent = {
        channel: "fact",
        runId: parent.runId,
        seq: parent.nextSeq(),
        version: snapshot.version + 1,
        type: "subrun_spawned",
        childRunId: child.runId,
        childInputId: child.inputId,
        ...relation,
      };
      try {
        await this.journal.commitMultiRun([
          {
            runId: parent.runId,
            expectedVersion: snapshot.version,
            writerEpoch: snapshot.writerEpoch,
            entries: [{ kind: "fact", event: fact }],
          },
          existing
            ? {
                runId: child.runId,
                expectedVersion: existing.version,
                writerEpoch: existing.writerEpoch,
                entries: [],
              }
            : {
                runId: child.runId,
                expectedVersion: -1,
                writerEpoch: child.writerEpoch,
                entries: child.initialEntries ?? [],
                create: {
                  inputId: child.inputId,
                  payloadDigest: child.payloadDigest,
                  persistedSpec: child.persistedSpec,
                },
              },
        ]);
        parent.syncCommittedVersion(fact.version, fact);
        return { created: !existing, detached: existing?.closed === true };
      } catch (error) {
        if (error instanceof VersionConflictError && pass < 7 && error.expectedVersion !== -1)
          continue;
        // Resolve lost acknowledgements against both committed identities.
        const p = await this.journal.snapshot(parent.runId),
          c = await this.journal.snapshot(child.runId);
        if (
          !p ||
          !c ||
          (c.parentRunId ?? c.persistedSpec?.parentRunId) !== parent.runId ||
          c.openInputId !== child.inputId ||
          !p.facts.some(
            (f) =>
              f.type === "subrun_spawned" &&
              f.childRunId === child.runId &&
              f.childInputId === child.inputId,
          )
        ) {
          if (
            !c &&
            error instanceof VersionConflictError &&
            error.expectedVersion === -1 &&
            error.actualVersion === -1
          ) {
            throw new Error(
              "The journal cannot conditionally create a named child in a multi-run transaction.",
              { cause: error },
            );
          }
          throw error;
        }
        await verifyExisting();
        await parent.reconcileExternalSnapshot?.(p);
        return {
          created: !(error instanceof VersionConflictError) && c.version === (child.initialEntries?.length ?? 0) && !c.closed && c.writerEpoch === child.writerEpoch,
          detached: childMembership(p.facts).get(child.runId) === "detached" || c.closed,
        };
      }
    }
  }

  pendingSpawn(parentRunId: string, childRunId: string): Promise<void> | undefined {
    return this.pendingSpawnsByParent.get(parentRunId)?.get(childRunId)?.settledPromise;
  }

  reserveSpawnSlot(
    parent: RunTreeParentAccessor,
    childRunId: string,
    defaultLimits?: EngineLimits,
    knownForegroundIds?: ReadonlySet<string>,
  ): {
    readonly nextDepth: number;
    readonly isParentStopping: () => string | undefined;
    readonly releaseReservation: () => void;
    readonly markCommitted: () => void;
  } {
    const maxDepth =
      parent.limits?.maxSubRunDepth ??
      defaultLimits?.maxSubRunDepth ??
      DEFAULT_MAX_SUBRUN_DEPTH;
    const nextDepth = parent.depth + 1;
    if (nextDepth > maxDepth) {
      throw new SubRunLimitExceededError("max_depth", maxDepth, nextDepth);
    }

    const maxActive =
      parent.limits?.maxActiveSubRuns ??
      defaultLimits?.maxActiveSubRuns ??
      DEFAULT_MAX_ACTIVE_SUBRUNS;
    const pending = this.pendingSpawnsByParent.get(parent.runId) ?? new Map<string, PendingSpawnEntry>();
    const members = new Set(knownForegroundIds);
    for (const child of this.getForegroundChildren(parent.runId)) members.add(child.childRunId);
    for (const id of pending.keys()) members.add(id);
    const activeCount = members.size;
    if (activeCount >= maxActive && !members.has(childRunId)) {
      throw new SubRunLimitExceededError("max_active_subruns", maxActive, activeCount + 1);
    }
    let markSettled!: () => void;
    const settledPromise = new Promise<void>((resolve) => {
      markSettled = resolve;
    });
    const entry: PendingSpawnEntry = {
      childRunId,
      settledPromise,
      markSettled,
    };
    this.pendingSpawnsByParent.set(parent.runId, pending);
    pending.set(childRunId, entry);
    let released = false;
    return {
      nextDepth,
      isParentStopping: () => entry.stoppedReason,
      markCommitted: () => { entry.committed=true; },
      releaseReservation: () => {
        if (released) return;
        released = true;
        const pMap = this.pendingSpawnsByParent.get(parent.runId);
        if (pMap?.get(childRunId) === entry) {
          pMap.delete(childRunId);
          if (pMap.size === 0) {
            this.pendingSpawnsByParent.delete(parent.runId);
          }
        }
        entry.markSettled();
      },
    };
  }

  validateSpawnLimits(parent: RunTreeParentAccessor, defaultLimits?: EngineLimits): number {
    const maxDepth =
      parent.limits?.maxSubRunDepth ??
      defaultLimits?.maxSubRunDepth ??
      DEFAULT_MAX_SUBRUN_DEPTH;
    const nextDepth = parent.depth + 1;
    if (nextDepth > maxDepth) {
      throw new SubRunLimitExceededError("max_depth", maxDepth, nextDepth);
    }

    const maxActive =
      parent.limits?.maxActiveSubRuns ??
      defaultLimits?.maxActiveSubRuns ??
      DEFAULT_MAX_ACTIVE_SUBRUNS;
    const pendingCount = this.pendingSpawnsByParent.get(parent.runId)?.size ?? 0;
    const activeCount = this.getForegroundChildren(parent.runId).length + pendingCount;
    if (activeCount >= maxActive) {
      throw new SubRunLimitExceededError("max_active_subruns", maxActive, activeCount + 1);
    }
    return nextDepth;
  }

  buildChildRunSpec(input: {
    readonly parent: RunTreeParentAccessor;
    readonly subSpec: SubRunSpec;
    readonly nextDepth: number;
    readonly originalPrefix?: readonly CanonicalItem[];
  }): {
    readonly childRunSpec: EngineRunSpec;
    readonly intersectedGate: IntersectedSubRunPolicyGate;
    readonly childLease: BudgetLease;
    readonly contextMode: "isolated" | "fork_prefix";
  } {
    const { parent, subSpec, nextDepth } = input;
    const contextMode: "isolated" | "fork_prefix" =
      subSpec.contextMode === "fork_prefix" && subSpec.allowForkPrefix === true
        ? "fork_prefix"
        : "isolated";

    if (subSpec.contextMode === "fork_prefix" && subSpec.allowForkPrefix !== true) {
      throw new Error(
        `Sub-run "${subSpec.runId}" requested contextMode="fork_prefix" without explicit allowForkPrefix=true authorization.`,
      );
    }

    // Intersect tool list (child can only select a subset of tools it provides/inherits).
    const parentTools = parent.spec.tools ?? [];
    const candidateTools = subSpec.tools ?? parentTools;
    const allowedSet = subSpec.allowedTools ? new Set(subSpec.allowedTools) : undefined;
    const filteredTools = allowedSet
      ? candidateTools.filter((t) => allowedSet.has(t.name))
      : candidateTools;

    const intersectedGate = new IntersectedSubRunPolicyGate({
      parentPolicyGate: parent.policyGate,
      isParentRunToolRevoked: parent.isToolRevoked,
      childPolicyGate: subSpec.policyGate,
      ...(subSpec.allowedTools ? { childAllowedTools: subSpec.allowedTools } : {}),
    });

    // Expose setter via link registration below; link.detached stays source of truth.
    const childLease: BudgetLease = parent.budgetLease.deriveChildLease
      ? parent.budgetLease.deriveChildLease({
          childRunId: subSpec.runId,
          ...(subSpec.budgetSlice?.maxTotalTokens !== undefined
            ? { maxTotalTokens: subSpec.budgetSlice.maxTotalTokens }
            : {}),
          ...(subSpec.budgetSlice?.maxCostMicros !== undefined
            ? { maxCostMicros: subSpec.budgetSlice.maxCostMicros }
            : {}),
        })
      : subSpec.budgetSlice &&
          (subSpec.budgetSlice.maxTotalTokens !== undefined ||
            subSpec.budgetSlice.maxCostMicros !== undefined)
        ? new SlicedChildBudgetLease(parent.budgetLease, subSpec.budgetSlice)
        : parent.budgetLease;

    const initialHistoryItems =
      contextMode === "fork_prefix"
        ? input.originalPrefix ?? deepCloneAndFreeze(parent.getCommittedItemsSnapshot())
        : undefined;

    const childRunSpec: EngineRunSpec = {
      target: subSpec.target ?? parent.spec.target,
      ...(subSpec.systemPrompt !== undefined
        ? { systemPrompt: subSpec.systemPrompt }
        : parent.spec.systemPrompt !== undefined
          ? { systemPrompt: parent.spec.systemPrompt }
          : {}),
      input: subSpec.input,
      tools: filteredTools,
      ...(parent.spec.maxOutputTokens !== undefined
        ? { maxOutputTokens: parent.spec.maxOutputTokens }
        : {}),
      ...(parent.spec.pricing ? { pricing: parent.spec.pricing } : {}),
      ...(parent.spec.pricingKnown !== undefined ? { pricingKnown: parent.spec.pricingKnown } : {}),
      ...(parent.spec.lossyModalityPolicy
        ? { lossyModalityPolicy: parent.spec.lossyModalityPolicy }
        : {}),
      limits: {
        ...parent.spec.limits,
        ...subSpec.limits,
        maxSubRunDepth: Math.min(parent.limits?.maxSubRunDepth ?? DEFAULT_MAX_SUBRUN_DEPTH, subSpec.limits?.maxSubRunDepth ?? Infinity),
        maxActiveSubRuns: Math.min(parent.limits?.maxActiveSubRuns ?? DEFAULT_MAX_ACTIVE_SUBRUNS, subSpec.limits?.maxActiveSubRuns ?? Infinity),
      },
      governance: {
        policyGate: intersectedGate,
        budgetLease: childLease,
      },
      ...(subSpec.unattendedPolicy ? { unattendedPolicy: subSpec.unattendedPolicy } : {}),
      ...(subSpec.metadata ? { metadata: subSpec.metadata } : {}),
      parentRunId: parent.runId,
      subRunDepth: nextDepth,
      ...(initialHistoryItems ? { initialHistoryItems } : {}),
    };

    return { childRunSpec, intersectedGate, childLease, contextMode };
  }

  registerForegroundChild(link: ManagedSubRunLink, onSealed?: () => void): void {
    let set = this.foregroundChildrenByParent.get(link.parentRunId);
    if (!set) {
      set = new Map();
      this.foregroundChildrenByParent.set(link.parentRunId, set);
    }
    set.set(link.childRunId, link);
    this.linksByChildId.set(link.childRunId, link);

    const release = (sealed: boolean) => {
      if (this.linksByChildId.get(link.childRunId) !== link) return;
      this.linksByChildId.delete(link.childRunId);
      this.removeForeground(link.parentRunId, link.childRunId);
      if (sealed) onSealed?.();
    };
    void link.handle.waitForTerminal().then(() => release(true), () => release(false));
  }

  private detachLink(link: ManagedSubRunLink, transferId: string, controllerId?: string, allowedTools?: readonly string[]): void {
    link.detached = true;
    link.transferId = transferId;
    if (controllerId !== undefined) link.controllerId = controllerId;
    this.removeForeground(link.parentRunId, link.childRunId);
    link.intersectedGate.markDetached();
    if (allowedTools) link.intersectedGate.applyBackgroundCeiling(allowedTools);
  }

  private removeForeground(parent: string, child: string): void {
    const children = this.foregroundChildrenByParent.get(parent);
    if (!children) return;
    children.delete(child);
    if (!children.size) this.foregroundChildrenByParent.delete(parent);
  }

  /**
   * Synchronizes in-memory foreground link / policy gate state when another engine instance on
   * the SAME authority committed `subrun_detached_from_parent` or `subrun_promoted_to_background`.
   */
  syncExternalDetachFact(fact: FactEvent): ManagedSubRunLink | undefined {
    if (fact.type === "subrun_detached_from_parent") {
      const link = this.linksByChildId.get(fact.childRunId);
      if (link) {
        this.detachLink(link, fact.transferId);
      }
      return link;
    }
    if (fact.type === "subrun_promoted_to_background") {
      const link = this.linksByChildId.get(fact.runId);
      if (link) {
        this.detachLink(link, fact.transferId, fact.controllerId, fact.allowedTools);
      }
      return link;
    }
    return undefined;
  }

  /**
   * Cascades parent stop/cancellation to ALL non-detached foreground children (both in-memory and
   * cold-recovered from `subrun_spawned` facts) and waits bounded grace for their `RunTerminal`.
   */
  async cascadeCancelForegroundChildren(input: {
    readonly parentRunId: string;
    readonly reason: string;
    readonly cancelChild: (
      childRunId: string,
      commandId: string,
      reason: string,
    ) => Promise<unknown>;
    readonly extraForegroundChildIds?: readonly string[];
    readonly waitForChildTerminal?: (childRunId: string) => Promise<RunTerminal | undefined>;
    readonly graceMs?: number;
  }): Promise<
    readonly {
      readonly childRunId: string;
      readonly terminal?: RunTerminal;
      readonly notForeground?: true;
    }[]
  > {
    const hotChildren = this.getForegroundChildren(input.parentRunId);
    const byId = new Map<string, ManagedSubRunLink | undefined>();
    for (const link of hotChildren) {
      byId.set(link.childRunId, link);
    }
    for (const extraId of input.extraForegroundChildIds ?? []) {
      const existingLink = this.linksByChildId.get(extraId);
      if (existingLink?.detached) continue;
      if (!byId.has(extraId)) {
        byId.set(extraId, existingLink);
      }
    }
    if (byId.size === 0) return [];
    const graceMs = Math.max(50, input.graceMs ?? (this.journal.isDurable ? 1_500 : 500));

    const results = await Promise.all(
      [...byId.entries()].map(async ([childRunId, link]) => {
        let expired = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const stop = async (): Promise<{
          childRunId: string;
          terminal?: RunTerminal;
          notForeground?: true;
        }> => {
          if (link?.detached) return { childRunId, notForeground: true };
          if (this.journal.isDurable || !link) {
            const child = await this.journal.snapshot(childRunId);
            if (!child) return { childRunId };
            const owner = recordedParent(child);
            if (owner !== undefined && owner !== input.parentRunId)
              return { childRunId, notForeground: true };
            if (!link && owner === undefined) return { childRunId };
            const promoted = child.facts.find((f) => f.type === "subrun_promoted_to_background");
            if (promoted) {
              this.syncExternalDetachFact(promoted);
              return { childRunId, notForeground: true };
            }
            if (child.terminal) return { childRunId, terminal: child.terminal };
          }
          if (expired) return { childRunId };
          try {
            await input.cancelChild(
              childRunId,
              `cascade-cancel:${input.parentRunId}:${childRunId}`,
              input.reason,
            );
          } catch {
            /* A concurrently sealed child can still provide its terminal. */
          }
          if (expired) return { childRunId };
          const term = link
            ? await link.handle.waitForTerminal()
            : input.waitForChildTerminal
              ? await input.waitForChildTerminal(childRunId)
              : (await this.journal.snapshot(childRunId))?.terminal;
          return { childRunId, ...(term ? { terminal: term } : {}) };
        };
        try {
          return await Promise.race([
            stop().catch(() => ({ childRunId, terminal: undefined, notForeground: undefined })),
            new Promise<{ childRunId: string; terminal?: RunTerminal; notForeground?: true }>(
              (resolve) => {
                timer = setTimeout(() => {
                  expired = true;
                  resolve({ childRunId });
                }, graceMs);
              },
            ),
          ]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      }),
    );
    return results;
  }

  /**
   * Stops in-flight spawns, cascades parent stop/terminal to all non-detached foreground children,
   * and records any unsettled or unconfirmed foreground child effects onto `unconfirmedEffects`.
   */
  async teardownBeforeParentTerminal(input: {
    readonly parentRunId: string;
    readonly reason: string;
    readonly knownForegroundChildIds: ReadonlySet<string>;
    readonly unconfirmedEffects: UnconfirmedEffectRecord[];
    readonly cancelChild: (
      childRunId: string,
      commandId: string,
      reason: string,
    ) => Promise<unknown>;
    readonly waitForChildTerminal: (childRunId: string) => Promise<RunTerminal | undefined>;
  }): Promise<void> {
    const hungPendingSpawns = await this.stopAndDrainPendingSpawns(
      input.parentRunId,
      input.reason,
      250,
    );
    const hungPendingSet = new Set(hungPendingSpawns);
    const existingKeysPre = new Set(input.unconfirmedEffects.map((u) => u.callKey));
    for (const childRunId of hungPendingSpawns) {
      const key = `subrun:${childRunId}`;
      if (!existingKeysPre.has(key)) {
        existingKeysPre.add(key);
        input.unconfirmedEffects.push({
          callKey: key,
          toolName: "spawnSubRun",
          effectIdempotencyKey: `${input.parentRunId}:${key}`,
          targetResources: [`domain:subrun:${childRunId}`],
          reason: `In-flight foreground sub-run spawn "${childRunId}" did not settle within bounded teardown grace.`,
        });
      }
    }

    const extraForegroundChildIds = new Set<string>(input.knownForegroundChildIds);
    for (const hungId of hungPendingSet) {
      extraForegroundChildIds.delete(hungId);
    }
    if (this.journal.isDurable) {
      try {
        const snap = await this.journal.snapshot(input.parentRunId);
        if (snap) {
          for (const [id, relation] of childMembership(snap.facts)) {
            if (relation === "foreground" && !hungPendingSet.has(id)) extraForegroundChildIds.add(id);
            else extraForegroundChildIds.delete(id);
          }
        }
      } catch {
        // Fallback to hot + knownForegroundChildIds
      }
    }

    const childResults = await this.cascadeCancelForegroundChildren({
      parentRunId: input.parentRunId,
      reason: input.reason,
      extraForegroundChildIds: [...extraForegroundChildIds],
      cancelChild: input.cancelChild,
      waitForChildTerminal: input.waitForChildTerminal,
    });
    const existingKeys = new Set(input.unconfirmedEffects.map((u) => u.callKey));
    for (const cr of childResults) {
      if (cr.notForeground) continue;
      if (cr.terminal && cr.terminal.unconfirmedEffects.length > 0) {
        for (const u of cr.terminal.unconfirmedEffects) {
          if (!existingKeys.has(u.callKey)) {
            existingKeys.add(u.callKey);
            input.unconfirmedEffects.push(u);
          }
        }
      } else if (!cr.terminal) {
        if (this.linksByChildId.get(cr.childRunId)?.detached) continue;
        const key = `subrun:${cr.childRunId}`;
        if (!existingKeys.has(key)) {
          existingKeys.add(key);
          input.unconfirmedEffects.push({
            callKey: key,
            toolName: "spawnSubRun",
            effectIdempotencyKey: `${input.parentRunId}:${key}`,
            targetResources: [`domain:subrun:${cr.childRunId}`],
            reason: `Foreground sub-run "${cr.childRunId}" did not finish within bounded cancel grace.`,
          });
        }
      }
    }
  }

  /**
   * Same-authority single-transaction atomic `detachSubRun` (§4.2 4.1, Scenario 5):
   *   - Deterministically rejects cross-authority mid-run hot migration (`CrossAuthorityMigrationError`);
   *   - Converges idempotently on `transferId` even after process restart / lost confirmation;
   *   - Atomically validates `(parent: active & !cancelAccepted)` AND `(child: active & !closed)` in ONE
   *     `journal.commitMultiRun([parentOp, childOp])` transaction (zero prepare tables, zero tombstones).
   */
  async detachSubRun(input: {
    readonly req: DetachSubRunRequest;
    readonly withOrderedRunLocks: <T>(runIds: readonly string[], fn: () => Promise<T>) => Promise<T>;
    readonly getParent: () => RunTreeParentAccessor | undefined;
    readonly getChild: () => RunTreeChildAccessor | undefined;
    readonly parkedParentBudgetLease?: BudgetLease;
    readonly getBudgetLeaseAt?: (runId: string, writerEpoch: number) => BudgetLease | undefined;
    readonly unverifiedDefaultBudgetLease?: BudgetLease;
    readonly onParkedChildDetached?: (
      lease: BudgetLease,
      fact: FactEvent,
      childSnap?: JournalRunSnapshot,
    ) => void;
  }): Promise<DetachSubRunReceipt> {
    const { req } = input;

    // 1. Non-durable MemoryJournal CANNOT promise durable background handoff (§4.2 1.2)!
    if (!this.journal.isDurable || typeof this.journal.commitMultiRun !== "function") {
      throw new DurabilityRequiredError("background_handoff", req.childRunId);
    }

    const sameTargetJournal =
      req.targetJournal === undefined ||
      req.targetJournal === this.journal ||
      (this.journal.authorityId !== undefined &&
        req.targetJournal.authorityId !== undefined &&
        req.targetJournal.authorityId === this.journal.authorityId);
    const sameTargetAuthorityId =
      req.targetAuthorityId === undefined ||
      (this.journal.authorityId !== undefined &&
        req.targetAuthorityId === this.journal.authorityId);

    return input.withOrderedRunLocks([req.parentRunId, req.childRunId], async () => {
      const requestDigest = computeDetachRequestDigest(req);

      // Resolve a retry from the bilateral committed facts and transfer index.
      const currentRuntime = <T extends RunTreeParentAccessor | RunTreeChildAccessor>(local: T | undefined, snap: JournalRunSnapshot | undefined) =>
        local && isCurrentWriter(snap, local.getVersionAndEpoch().writerEpoch) ? local : undefined;
      const budgetAt = (id: string, epoch: number | undefined, fallback?: BudgetLease) =>
        input.getBudgetLeaseAt ? (epoch === undefined ? undefined : input.getBudgetLeaseAt(id, epoch)) : fallback;
      const maxCasAttempts = 24;
      for (let casAttempt = 0; casAttempt < maxCasAttempts; casAttempt++) {
        try {
          const {
            parentSnap,
            childSnap,
            committed: alreadyCommittedOnJournal,
          } = await this.readConsistentTransferPairSnapshots(req, requestDigest);
          if (alreadyCommittedOnJournal) {
            if (!sameTargetJournal || !sameTargetAuthorityId) {
              throw new IdempotencyConflictError(
                req.transferId,
                `Transfer "${req.transferId}" was already committed with different authority parameters.`,
              );
            }
            const parent = currentRuntime(input.getParent(), parentSnap);
            const child = currentRuntime(input.getChild(), childSnap);
            const link = this.linksByChildId.get(req.childRunId);
            const parentEv = (parentSnap?.facts ?? []).find(
              (f): f is Extract<FactEvent, { type: "subrun_detached_from_parent" }> =>
                f.type === "subrun_detached_from_parent" && f.transferId === req.transferId,
            );
            const childEv = (childSnap?.facts ?? []).find(
              (f): f is Extract<FactEvent, { type: "subrun_promoted_to_background" }> =>
                f.type === "subrun_promoted_to_background" && f.transferId === req.transferId,
            );
            if (parent && parentSnap) {
              if (parent.reconcileExternalSnapshot) {
                await parent.reconcileExternalSnapshot(parentSnap);
              } else if (parentEv) {
                parent.syncCommittedVersion(parentSnap.version, parentEv);
              }
            }
            if (child && childSnap) {
              if (child.reconcileExternalSnapshot) {
                await child.reconcileExternalSnapshot(childSnap);
              } else if (childEv) {
                child.syncCommittedVersion(childSnap.version, childEv);
              }
            }
            const committedTokens =
              childEv?.transferredTokens ??
              parentEv?.transferredTokens ??
              req.backgroundLimits?.maxTotalTokens;
            const committedCost =
              childEv?.transferredCostMicros ??
              parentEv?.transferredCostMicros ??
              req.backgroundLimits?.maxCostMicros;
            const committedDeadlineMs = childEv?.deadlineMs ?? req.backgroundLimits?.deadlineMs;
            const committedAllowedTools =
              childEv?.allowedTools ?? req.backgroundLimits?.allowedTools;
            const committedControllerId = childEv?.controllerId ?? req.controllerId;

            const hydrateDetachedLeaseFromChildSnap = (lease: InMemoryBudgetLease): void => {
              if (!childSnap || !childEv) return;
              const preSet = attemptsBeforeLocalPromotion(childEv.version, childEv.preDetachAttemptIds, childSnap.budgetIntents);
              const activeChildEpoch = child?.getVersionAndEpoch().writerEpoch;
              const postIntents = Object.values(childSnap.budgetIntents ?? {}).filter(
                (rec) =>
                  !preSet.has(rec.attemptId) &&
                  !(
                    rec.status === "pending" &&
                    activeChildEpoch !== undefined &&
                    rec.writerEpoch === activeChildEpoch
                  ),
              );
              if (postIntents.length > 0) {
                lease.restorePersistedAttempts(postIntents);
              }
              for (const f of childSnap.facts) {
                if (f.type === "subrun_detached_from_parent" && f.version >= childEv.version) {
                  lease.applyPersistedTransferOut(
                    f.transferredTokens,
                    f.transferredCostMicros,
                    f.transferId,
                  );
                }
              }
            };

            const retryOwnership = resolveDetachParentBudgetOwnership(
              parent,
              budgetAt(req.parentRunId, parentSnap?.writerEpoch, input.parkedParentBudgetLease),
              input.unverifiedDefaultBudgetLease,
              parentSnap,
            );
            const effectiveRetryParentLease = retryOwnership.directParentLease;
            const innerParentLease = unwrapInMemoryBudgetLease(effectiveRetryParentLease);
            const retryRequiresExternalBudget =
              parentSnap?.persistedSpec?.budgetSpec?.externalAuthorityRequired === true;
            if (effectiveRetryParentLease && innerParentLease && !retryRequiresExternalBudget) {
              const detachedLease = innerParentLease.ensureCommittedExternalTransfer({
                transferId: req.transferId,
                childRunId: req.childRunId,
                ...(committedTokens !== undefined ? { committedTokens } : {}),
                ...(committedCost !== undefined ? { committedCostMicros: committedCost } : {}),
              });
              hydrateDetachedLeaseFromChildSnap(detachedLease);
              if (child) {
                child.applyDetachedBudgetLease(detachedLease, committedDeadlineMs, req.transferId);
              } else if (childEv) {
                input.onParkedChildDetached?.(detachedLease, childEv, childSnap);
              }
            } else {
              if (retryOwnership.sharedRootDefaultLease && !retryRequiresExternalBudget) {
                retryOwnership.sharedRootDefaultLease.ensureCommittedExternalTransfer({
                  transferId: req.transferId,
                  childRunId: req.childRunId,
                  ...(committedTokens !== undefined ? { committedTokens } : {}),
                  ...(committedCost !== undefined ? { committedCostMicros: committedCost } : {}),
                });
              }
              if (committedTokens !== undefined || committedCost !== undefined) {
                const detachedCustomLease = new InMemoryBudgetLease({
                  leaseId: `detached:${req.childRunId}`,
                  hardBudget:
                    effectiveRetryParentLease?.snapshot().hardBudget ??
                    parentSnap?.persistedSpec?.budgetSpec?.hardBudget ??
                    true,
                  ...(committedTokens !== undefined ? { maxTotalTokens: committedTokens } : {}),
                  ...(committedCost !== undefined ? { maxCostMicros: committedCost } : {}),
                });
                hydrateDetachedLeaseFromChildSnap(detachedCustomLease);
                if (child) {
                  child.applyDetachedBudgetLease(
                    detachedCustomLease,
                    committedDeadlineMs,
                    req.transferId,
                  );
                } else if (childEv) {
                  input.onParkedChildDetached?.(detachedCustomLease, childEv, childSnap);
                }
              }
            }
            if (link && !link.detached) {
              this.detachLink(link, req.transferId, committedControllerId, committedAllowedTools);
            }
            return alreadyCommittedOnJournal;
          }

          await this.budgetCoordinator.assertTransferNotConflictingOnOtherPair({
            transferId: req.transferId,
            parentRunId: req.parentRunId,
            childRunId: req.childRunId,
            controllerId: req.controllerId,
            requestDigest,
          });

          // 3. Reject cross-authority mid-run hot migration OR independent external-ledger balance transfer
          //    without a shared single-transaction commit point BEFORE any external call or state mutation (§4.2 4.1).
          if (!sameTargetJournal || !sameTargetAuthorityId) {
            throw new CrossAuthorityMigrationError(req.parentRunId, req.childRunId);
          }

          const parent = currentRuntime(input.getParent(), parentSnap);
          const child = currentRuntime(input.getChild(), childSnap);
          const link = this.linksByChildId.get(req.childRunId);
          const parentOwnership = resolveDetachParentBudgetOwnership(
            parent,
            budgetAt(req.parentRunId, parentSnap?.writerEpoch, input.parkedParentBudgetLease),
            input.unverifiedDefaultBudgetLease,
            parentSnap,
          );
          const effectiveParentBudgetLease = parentOwnership.directParentLease;
          const innerParentLease = unwrapInMemoryBudgetLease(effectiveParentBudgetLease);
          const parentRequiresExternalBudget =
            parentSnap?.persistedSpec?.budgetSpec?.externalAuthorityRequired === true;

          if (
            (effectiveParentBudgetLease !== undefined && !innerParentLease) ||
            parentRequiresExternalBudget
          ) {
            throw new CrossAuthorityMigrationError(
              req.parentRunId,
              req.childRunId,
              `Mid-run detachSubRun rejected for parent="${req.parentRunId}" child="${req.childRunId}": parent budget is governed by an independent external BudgetLease without a single-transaction commit point with JournalPort.`,
            );
          }

          // Reconcile hot parent/child if external journal version advanced since last local write.
          if (
            parent &&
            parentSnap &&
            parentSnap.version > parent.getVersionAndEpoch().version &&
            parent.reconcileExternalSnapshot
          ) {
            await parent.reconcileExternalSnapshot(parentSnap);
          }
          if (
            child &&
            childSnap &&
            childSnap.version > child.getVersionAndEpoch().version &&
            child.reconcileExternalSnapshot
          ) {
            await child.reconcileExternalSnapshot(childSnap);
          }

          // 4. Validate authoritative preconditions on both parent and child BEFORE budget transfer or commit.
          const parentCancelled = parentSnap?.cancelAccepted || parent?.getVersionAndEpoch().cancelAccepted;
          if (parentCancelled) {
            return {
              transferId: req.transferId,
              parentRunId: req.parentRunId,
              childRunId: req.childRunId,
              detached: false,
              reason: "parent_cancelled",
            };
          }
          if (!parentSnap || parentSnap.closed || parent?.getVersionAndEpoch().closed) {
            return {
              transferId: req.transferId,
              parentRunId: req.parentRunId,
              childRunId: req.childRunId,
              detached: false,
              reason: "parent_closed",
            };
          }

          if (!childSnap || childSnap.closed || child?.getVersionAndEpoch().closed) {
            return {
              transferId: req.transferId,
              parentRunId: req.parentRunId,
              childRunId: req.childRunId,
              detached: false,
              reason: "child_terminal",
            };
          }

          const isValidParentChild =
            (link && link.parentRunId === req.parentRunId) ||
            recordedParent(childSnap) === req.parentRunId;
          if (!isValidParentChild) {
            return {
              transferId: req.transferId,
              parentRunId: req.parentRunId,
              childRunId: req.childRunId,
              detached: false,
              reason: "not_foreground_child",
            };
          }

          const childAlreadyDetachedOnJournal =
            (childSnap?.facts ?? []).some((f) => f.type === "subrun_promoted_to_background") ||
            (parentSnap?.facts ?? []).some(
              (f) => f.type === "subrun_detached_from_parent" && f.childRunId === req.childRunId,
            );
          if (link?.detached || childAlreadyDetachedOnJournal) {
            const sameTransferCommitted =
              (link?.detached && link.transferId === req.transferId) ||
              (parentSnap?.facts ?? []).some(
                (f) => f.type === "subrun_detached_from_parent" && f.transferId === req.transferId,
              ) ||
              (childSnap?.facts ?? []).some(
                (f) => f.type === "subrun_promoted_to_background" && f.transferId === req.transferId,
              );
            if (sameTransferCommitted && casAttempt + 1 < maxCasAttempts) {
              continue;
            }
            return {
              transferId: req.transferId,
              parentRunId: req.parentRunId,
              childRunId: req.childRunId,
              detached: false,
              reason: "already_detached",
            };
          }

          // The transfer amount, membership and commit preconditions all belong to the sampled pair.
          let previewTransferredTokens = req.backgroundLimits?.maxTotalTokens;
          let previewTransferredCost = req.backgroundLimits?.maxCostMicros;
          const childLease = budgetAt(req.childRunId, childSnap.writerEpoch, link?.childLease);
          const parentBs = parentSnap?.persistedSpec?.budgetSpec;
          const childPersistedBudget = childSnap?.persistedSpec?.budgetSpec;

          const coordPrep = await this.budgetCoordinator.prepareDetachCoordination({
            ...(parentBs?.rootLeaseId ? { rootLeaseId: parentBs.rootLeaseId } : {}),
            parentRunId: req.parentRunId,
            childRunId: req.childRunId,
            transferId: req.transferId,
            controllerId: req.controllerId,
            requestDigest,
            knownSnapshots: new Map([
              ...(parentSnap ? [[req.parentRunId, parentSnap] as const] : []),
              ...(childSnap ? [[req.childRunId, childSnap] as const] : []),
            ]),
          });

          const persistedChildAccounted = coordPrep.childSubtreeAccounted;
          const persistedChildDetachedOut = computePersistedDetachedOut(childSnap);
          const fallbackChildAccounted =
            childPersistedBudget !== undefined
              ? {
                  ...(childPersistedBudget.maxTotalTokens !== undefined
                    ? { maxTotalTokens: childPersistedBudget.maxTotalTokens }
                    : {}),
                  ...(childPersistedBudget.maxCostMicros !== undefined
                    ? { maxCostMicros: childPersistedBudget.maxCostMicros }
                    : {}),
                  accountedTokens: persistedChildAccounted.tokens,
                  accountedCostMicros: persistedChildAccounted.costMicros,
                }
              : undefined;

          const minDefined = (...vals: (number | undefined)[]): number | undefined => {
            const present = vals.filter((v): v is number => v !== undefined && Number.isFinite(v));
            if (present.length === 0) return undefined;
            return Math.max(0, Math.floor(Math.min(...present)));
          };

          if (effectiveParentBudgetLease && innerParentLease) {
            const preview = innerParentLease.previewTransferUnusedSlice({
              childLease,
              ...(fallbackChildAccounted ? { fallbackChildAccounted } : {}),
              fallbackChildTransferredOutTokens: persistedChildDetachedOut.tokens,
              fallbackChildTransferredOutCostMicros: persistedChildDetachedOut.costMicros,
              requestedMaxTotalTokens: req.backgroundLimits?.maxTotalTokens,
              requestedMaxCostMicros: req.backgroundLimits?.maxCostMicros,
            });
            previewTransferredTokens = minDefined(
              preview.transferredTokens,
              coordPrep.headroom.remainingTokens,
              coordPrep.headroom.childRemainingTokens,
            );
            previewTransferredCost = minDefined(
              preview.transferredCostMicros,
              coordPrep.headroom.remainingCostMicros,
              coordPrep.headroom.childRemainingCostMicros,
            );
          } else if (parentBs !== undefined || childPersistedBudget !== undefined) {
            const parentHeadroom = coordPrep.headroom;
            const childUnusedTokens = minDefined(
              childPersistedBudget?.maxTotalTokens !== undefined
                ? Math.max(0, childPersistedBudget.maxTotalTokens - persistedChildAccounted.tokens)
                : undefined,
              parentHeadroom.childRemainingTokens,
            );
            const childUnusedCost = minDefined(
              childPersistedBudget?.maxCostMicros !== undefined
                ? Math.max(0, childPersistedBudget.maxCostMicros - persistedChildAccounted.costMicros)
                : undefined,
              parentHeadroom.childRemainingCostMicros,
            );
            previewTransferredTokens = minDefined(
              childUnusedTokens,
              req.backgroundLimits?.maxTotalTokens,
              parentHeadroom.remainingTokens,
            );
            previewTransferredCost = minDefined(
              childUnusedCost,
              req.backgroundLimits?.maxCostMicros,
              parentHeadroom.remainingCostMicros,
            );
            if (parentOwnership.sharedRootDefaultLease) {
              const rootSnap = parentOwnership.sharedRootDefaultLease.snapshot();
              const rootOut = parentOwnership.sharedRootDefaultLease.getTransferredOutTotals();
              const rootRemTokens =
                rootSnap.maxTotalTokens !== undefined
                  ? Math.max(
                      0,
                      rootSnap.maxTotalTokens -
                        rootSnap.consumedTokens -
                        rootSnap.reservedPendingTokens -
                        rootOut.tokens,
                    )
                  : undefined;
              const rootRemCost =
                rootSnap.maxCostMicros !== undefined
                  ? Math.max(
                      0,
                      rootSnap.maxCostMicros -
                        rootSnap.consumedCostMicros -
                        rootSnap.reservedPendingCostMicros -
                        rootOut.costMicros,
                    )
                  : undefined;
              previewTransferredTokens = minDefined(previewTransferredTokens, rootRemTokens);
              previewTransferredCost = minDefined(previewTransferredCost, rootRemCost);
            }
          }

          const preDetachSet = new Set<string>(coordPrep.extraPreDetachAttemptIds);
          const addTrackedFromLease = (lease: BudgetLease | undefined): void => {
            const trackedFn = (
              lease as unknown as { getTrackedAttemptIds?: () => readonly string[] }
            )?.getTrackedAttemptIds;
            if (typeof trackedFn === "function") {
              for (const attemptId of trackedFn.call(lease)) {
                preDetachSet.add(attemptId);
              }
            }
          };
          addTrackedFromLease(childLease);
          const foreground = new Set(coordPrep.foregroundDescendantRunIds);
          for (const guard of coordPrep.budgetReadGuards) {
            if (foreground.has(guard.runId)) {
              addTrackedFromLease(budgetAt(guard.runId, guard.writerEpoch, this.linksByChildId.get(guard.runId)?.childLease));
            }
          }
          const preDetachAttemptIds = [...preDetachSet];
          const nextParentVersion = parentSnap.version + 1;
          const nextChildVersion = childSnap.version + 1;
          const parentFact: FactEvent = {
            channel: "fact",
            runId: req.parentRunId,
            seq: parent ? parent.nextSeq() : computeSnapshotMaxSeq(parentSnap) + 1,
            version: nextParentVersion,
            type: "subrun_detached_from_parent",
            transferId: req.transferId,
            childRunId: req.childRunId,
            requestDigest,
            ...(previewTransferredTokens !== undefined
              ? { transferredTokens: previewTransferredTokens }
              : {}),
            ...(previewTransferredCost !== undefined
              ? { transferredCostMicros: previewTransferredCost }
              : {}),
          };
          const childFact: FactEvent = {
            channel: "fact",
            runId: req.childRunId,
            seq: child ? child.nextSeq() : computeSnapshotMaxSeq(childSnap) + 1,
            version: nextChildVersion,
            type: "subrun_promoted_to_background",
            transferId: req.transferId,
            parentRunId: req.parentRunId,
            controllerId: req.controllerId,
            requestDigest,
            ...(previewTransferredTokens !== undefined
              ? { transferredTokens: previewTransferredTokens }
              : {}),
            ...(previewTransferredCost !== undefined
              ? { transferredCostMicros: previewTransferredCost }
              : {}),
            ...(req.backgroundLimits?.deadlineMs !== undefined
              ? { deadlineMs: req.backgroundLimits.deadlineMs }
              : {}),
            ...(req.backgroundLimits?.allowedTools
              ? { allowedTools: [...req.backgroundLimits.allowedTools] }
              : {}),
            ...(preDetachAttemptIds.length > 0 ? { preDetachAttemptIds } : {}),
            preDetachTransferIds: coordPrep.preDetachTransferIds,
          };

          // 5. Single atomic multi-run conditional journal commit across parent, child, foreground
          //    descendants, and shared budget / transfer coordination streams!
          const readGuards = coordPrep.budgetReadGuards.filter(
            (g) => g.runId !== req.parentRunId && g.runId !== req.childRunId,
          );
          const coordOps = coordPrep.buildCoordCommitOps({
            ...(previewTransferredTokens !== undefined
              ? { transferredTokens: previewTransferredTokens }
              : {}),
            ...(previewTransferredCost !== undefined
              ? { transferredCostMicros: previewTransferredCost }
              : {}),
            preDetachAttemptIds,
          });
          try {
            await this.journal.commitMultiRun!([
              {
                runId: req.parentRunId,
                expectedVersion: parentSnap.version,
                writerEpoch: parentSnap.writerEpoch,
                entries: [{ kind: "fact", event: parentFact }],
              },
              {
                runId: req.childRunId,
                expectedVersion: childSnap.version,
                writerEpoch: childSnap.writerEpoch,
                entries: [{ kind: "fact", event: childFact }],
              },
              ...readGuards,
              ...coordOps,
            ]);
          } catch (commitErr) {
            if (commitErr instanceof VersionConflictError && casAttempt + 1 < maxCasAttempts) {
              await new Promise((r) => setTimeout(r, 10));
              continue;
            }
            throw commitErr;
          }

          // 6. Commit succeeded! Synchronize in-memory state & execute once-only budget slice deduction.
          parent?.syncCommittedVersion(nextParentVersion, parentFact);
          child?.syncCommittedVersion(nextChildVersion, childFact);

          const originLease = innerParentLease ?? parentOwnership.sharedRootDefaultLease;
          if (originLease) {
            const detachedLease = originLease.ensureCommittedExternalTransfer({
              transferId: req.transferId,
              childRunId: req.childRunId,
              committedTokens: parentFact.transferredTokens,
              committedCostMicros: parentFact.transferredCostMicros,
            });
            if (child) child.applyDetachedBudgetLease(detachedLease, req.backgroundLimits?.deadlineMs, req.transferId);
            else input.onParkedChildDetached?.(detachedLease, childFact, childSnap);
          }

          if (link) {
            this.detachLink(link, req.transferId, req.controllerId, req.backgroundLimits?.allowedTools);
          }

          const receipt: DetachSubRunReceipt = {
            transferId: req.transferId,
            parentRunId: req.parentRunId,
            childRunId: req.childRunId,
            detached: true,
            controllerId: req.controllerId,
            ...(parentFact.transferredTokens !== undefined
              ? { transferredTokens: parentFact.transferredTokens }
              : {}),
            ...(parentFact.transferredCostMicros !== undefined
              ? { transferredCostMicros: parentFact.transferredCostMicros }
              : {}),
            parentVersion: nextParentVersion,
            childVersion: nextChildVersion,
          };
          return receipt;
        } catch (casLoopErr) {
          if ((casLoopErr instanceof VersionConflictError || casLoopErr instanceof StaleWriterEpochError) && casAttempt + 1 < maxCasAttempts) {
            await new Promise((r) => setTimeout(r, 10));
            continue;
          }
          throw casLoopErr;
        }
      }
      throw new VersionConflictError(req.childRunId, -1, -1);
    });
  }

  private async readConsistentTransferPairSnapshots(
    req: DetachSubRunRequest,
    requestDigest: string,
  ): Promise<{
    readonly parentSnap: JournalRunSnapshot | undefined;
    readonly childSnap: JournalRunSnapshot | undefined;
    readonly committed: DetachSubRunReceipt | undefined;
  }> {
    let lastParentSnap: JournalRunSnapshot | undefined;
    let lastChildSnap: JournalRunSnapshot | undefined;
    for (let attempt = 0; attempt < 4; attempt++) {
      const [parentSnap, childSnap] = await Promise.all([
        this.journal.snapshot(req.parentRunId),
        this.journal.snapshot(req.childRunId),
      ]);
      lastParentSnap = parentSnap;
      lastChildSnap = childSnap;
      const parentEv = (parentSnap?.facts ?? []).find(
        (f): f is Extract<FactEvent, { type: "subrun_detached_from_parent" }> =>
          f.type === "subrun_detached_from_parent" && f.transferId === req.transferId,
      );
      const childEv = (childSnap?.facts ?? []).find(
        (f): f is Extract<FactEvent, { type: "subrun_promoted_to_background" }> =>
          f.type === "subrun_promoted_to_background" && f.transferId === req.transferId,
      );
      if (!parentEv && !childEv) {
        return { parentSnap, childSnap, committed: undefined };
      }
      if (parentEv && childEv) {
        return {
          parentSnap,
          childSnap,
          committed: this.findCommittedTransferInSnapshots(
            req,
            requestDigest,
            parentSnap?.facts ?? [],
            childSnap?.facts ?? [],
          ),
        };
      }
      // Single-sided observation: if the visible side already points to a DIFFERENT partner run,
      // it is a genuine cross-pair conflict; otherwise a peer `commitMultiRun` landed right between
      // our two `snapshot()` calls — immediately re-read both to observe the atomic post-tx state!
      if (
        (parentEv && parentEv.childRunId !== req.childRunId) ||
        (childEv && childEv.parentRunId !== req.parentRunId)
      ) {
        break;
      }
    }
    return {
      parentSnap: lastParentSnap,
      childSnap: lastChildSnap,
      committed: this.findCommittedTransferInSnapshots(
        req,
        requestDigest,
        lastParentSnap?.facts ?? [],
        lastChildSnap?.facts ?? [],
      ),
    };
  }

  private findCommittedTransferInSnapshots(
    req: DetachSubRunRequest,
    requestDigest: string,
    parentFacts: readonly FactEvent[],
    childFacts: readonly FactEvent[],
  ): DetachSubRunReceipt | undefined {
    const parentEv = parentFacts.find(
      (f): f is Extract<FactEvent, { type: "subrun_detached_from_parent" }> =>
        f.type === "subrun_detached_from_parent" && f.transferId === req.transferId,
    );
    const childEv = childFacts.find(
      (f): f is Extract<FactEvent, { type: "subrun_promoted_to_background" }> =>
        f.type === "subrun_promoted_to_background" && f.transferId === req.transferId,
    );
    if (!parentEv && !childEv) return undefined;

    // Require BOTH bilateral facts AND exact identity + immutable requestDigest consistency!
    if (!parentEv || !childEv) {
      throw new IdempotencyConflictError(
        req.transferId,
        `Transfer "${req.transferId}" was already committed on a different (parentRunId, childRunId) pair.`,
      );
    }
    if (
      parentEv.childRunId !== req.childRunId ||
      childEv.parentRunId !== req.parentRunId ||
      childEv.controllerId !== req.controllerId
    ) {
      throw new IdempotencyConflictError(
        req.transferId,
        `Transfer "${req.transferId}" was already committed for (parent="${childEv.parentRunId}", child="${parentEv.childRunId}", controller="${childEv.controllerId}").`,
      );
    }
    if (
      (parentEv.requestDigest !== undefined && parentEv.requestDigest !== requestDigest) ||
      (childEv.requestDigest !== undefined && childEv.requestDigest !== requestDigest)
    ) {
      throw new IdempotencyConflictError(
        req.transferId,
        `Transfer "${req.transferId}" was already committed with different backgroundLimits or authority parameters.`,
      );
    }

    return {
      transferId: req.transferId,
      parentRunId: req.parentRunId,
      childRunId: req.childRunId,
      detached: true,
      controllerId: childEv.controllerId,
      ...(childEv.transferredTokens !== undefined
        ? { transferredTokens: childEv.transferredTokens }
        : parentEv.transferredTokens !== undefined
          ? { transferredTokens: parentEv.transferredTokens }
          : {}),
      ...(childEv.transferredCostMicros !== undefined
        ? { transferredCostMicros: childEv.transferredCostMicros }
        : parentEv.transferredCostMicros !== undefined
          ? { transferredCostMicros: parentEv.transferredCostMicros }
          : {}),
      parentVersion: parentEv.version,
      childVersion: childEv.version,
    };
  }
}

function resolveDetachParentBudgetOwnership(
  parent: RunTreeParentAccessor | undefined,
  parkedParentBudgetLease: BudgetLease | undefined,
  unverifiedDefaultBudgetLease: BudgetLease | undefined,
  parentSnap: JournalRunSnapshot | undefined,
): {
  readonly directParentLease: BudgetLease | undefined;
  readonly sharedRootDefaultLease: InMemoryBudgetLease | undefined;
} {
  if (parent?.budgetLease) {
    return { directParentLease: parent.budgetLease, sharedRootDefaultLease: undefined };
  }
  if (parkedParentBudgetLease) {
    return { directParentLease: parkedParentBudgetLease, sharedRootDefaultLease: undefined };
  }
  const parentBs = parentSnap?.persistedSpec?.budgetSpec;
  const parentPromoted = (parentSnap?.facts ?? []).some(
    (f) => f.type === "subrun_promoted_to_background",
  );
  if (
    !unverifiedDefaultBudgetLease ||
    !parentBs ||
    parentBs.externalAuthorityRequired === true ||
    !parentBs.rootLeaseId ||
    parentPromoted
  ) {
    return { directParentLease: undefined, sharedRootDefaultLease: undefined };
  }
  const candidateInner = unwrapInMemoryBudgetLease(unverifiedDefaultBudgetLease);
  if (!candidateInner || candidateInner.getRootBudgetInfo().rootLeaseId !== parentBs.rootLeaseId) {
    return { directParentLease: undefined, sharedRootDefaultLease: undefined };
  }
  const targetParentScopeIds: readonly string[] =
    parentBs.lineageScopes && parentBs.lineageScopes.length > 0
      ? parentBs.lineageScopes.map((s) => s.scopeId)
      : recordedParent(parentSnap) === undefined
        ? [parentBs.rootLeaseId]
        : [parentBs.rootLeaseId, `run:${parentSnap.runId}`];
  const match = candidateInner.findMatchingAncestorForScopes(targetParentScopeIds);
  if (!match) {
    return { directParentLease: undefined, sharedRootDefaultLease: undefined };
  }
  if (match.isExactScope) {
    return { directParentLease: match.node, sharedRootDefaultLease: undefined };
  }
  return { directParentLease: undefined, sharedRootDefaultLease: match.node };
}

function computeSnapshotMaxSeq(snap: JournalRunSnapshot | undefined): number {
  if (!snap) return 0;
  let maxSeq = 0;
  for (const item of snap.items) {
    if (item.seq > maxSeq) maxSeq = item.seq;
  }
  for (const fact of snap.facts) {
    if (fact.seq > maxSeq) maxSeq = fact.seq;
  }
  return maxSeq;
}

function computePersistedDetachedOut(snap: JournalRunSnapshot | undefined): {
  readonly tokens: number;
  readonly costMicros: number;
} {
  if (!snap) return { tokens: 0, costMicros: 0 };
  let tokens = 0;
  let costMicros = 0;
  for (const f of snap.facts) {
    if (f.type === "subrun_detached_from_parent") {
      tokens += Math.max(0, Math.floor(f.transferredTokens ?? 0));
      costMicros += Math.max(0, Math.floor(f.transferredCostMicros ?? 0));
    }
  }
  return { tokens, costMicros };
}

function computeDetachRequestDigest(req: DetachSubRunRequest): string {
  const payload = {
    parentRunId: req.parentRunId,
    childRunId: req.childRunId,
    controllerId: req.controllerId,
    targetAuthorityId: req.targetAuthorityId ?? null,
    backgroundLimits: {
      deadlineMs: req.backgroundLimits?.deadlineMs ?? null,
      maxTotalTokens: req.backgroundLimits?.maxTotalTokens ?? null,
      maxCostMicros: req.backgroundLimits?.maxCostMicros ?? null,
      allowedTools: req.backgroundLimits?.allowedTools
        ? [...req.backgroundLimits.allowedTools].sort((a, b) => a.localeCompare(b, "en-US"))
        : null,
    },
  };
  return crypto.createHash("sha256").update(canonicalJsonStringify(payload), "utf8").digest("hex");
}
