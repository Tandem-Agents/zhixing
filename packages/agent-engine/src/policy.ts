import { intersectTerms, ungrantedTool } from "./policy-terms.js";
import type { PolicyTerms, PolicyAuthorizationContext, PolicyDecision, PolicyGate, UnattendedApprovalPolicy } from "./contracts.js";
import { composedPolicy, intersectPolicyDecisions, recheckPolicy } from "./tool-invocation-pipeline.js";

/**
 * Live monotonic permission intersection for sub-runs (§4.2 4.1, Scenario 5):
 *   - Child effective permission is ALWAYS `ParentLivePolicy ∩ ChildProfile` (monotonic narrowing only);
 *   - While attached in foreground, per-parent `revoke_permission` immediately blocks unstarted child calls;
 *   - After same-authority `detachSubRun`, parent ordinary cancel no longer kills the child, while the
 *     shared global `PolicyGate` STILL enforces real-time revocations on every unstarted child call.
 */
export class IntersectedSubRunPolicyGate implements PolicyGate {
  readonly [composedPolicy] = true;
  private detached?: PolicyGate;
  private get parent(): PolicyGate { return this.detached ?? this.opts.parentPolicyGate; }
  markDetached(): void { this.detached ??= this.parent; }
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

  getStaticAllowedTools(initial = false): readonly string[] | undefined {
    const sets: ReadonlySet<string>[] = [];
    if (this.childAllowedTools) sets.push(this.childAllowedTools);
    if (!initial && this.backgroundAllowedTools) sets.push(this.backgroundAllowedTools);
    for (const gate of [this.parent, this.opts.childPolicyGate]) {
      if (!gate) continue;
      const candidate = gate as PolicyGate & {
        getDeclaredTools?: () => readonly string[];
        getAllowedTools?: () => readonly string[];
      };
      const names = gate instanceof IntersectedSubRunPolicyGate
        ? gate.getStaticAllowedTools(initial)
        : initial ? candidate.getDeclaredTools?.() : candidate.getAllowedTools?.();
      if (names) sets.push(new Set(names));
    }
    if (sets.length === 0) return undefined;
    let intersection = [...sets[0]!];
    for (let i = 1; i < sets.length; i++) {
      const s = sets[i]!;
      intersection = intersection.filter((name) => s.has(name));
    }
    return intersection.sort((a, b) => a.localeCompare(b, "en-US"));
  }

  // Static ceilings are frozen in the header. Only live authorities must be rebound.
  private needsBinding(gate?: PolicyGate): boolean {
    if (!gate) return false;
    if (gate instanceof IntersectedSubRunPolicyGate) return gate.requiresExternalAuthority();
    const rules = (gate as PolicyGate & { hasApprovalOrTerminateRules?: () => boolean }).hasApprovalOrTerminateRules;
    return typeof rules !== "function" || rules.call(gate);
  }

  get authorityId(): string | undefined {
    const parent = this.parent, child = this.opts.childPolicyGate;
    if (!this.needsBinding(child)) return parent.authorityId;
    if (!this.needsBinding(parent)) return child?.authorityId;
    return JSON.stringify([parent.authorityId ?? null, child?.authorityId ?? null]);
  }

  terms(declare: (gate: PolicyGate) => PolicyTerms): PolicyTerms {
    const parent = declare(this.parent);
    const child = this.opts.childPolicyGate;
    const combined = child && child !== this.parent ? intersectTerms(parent, declare(child), true) : parent;
    return { ...combined, allowedTools: this.getStaticAllowedTools() };
  }

  requiresExternalAuthority(): boolean {
    return this.needsBinding(this.parent) || this.needsBinding(this.opts.childPolicyGate);
  }

  policyRev(): string {
    const pRev = this.parent.policyRev?.() ?? "p0";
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

  authorize(ctx: PolicyAuthorizationContext): Promise<PolicyDecision> {
    return this.evaluate(ctx.toolName, gate => gate.authorize(ctx));
  }

  reauthorizeOnAcquire(
    ctx: PolicyAuthorizationContext & { readonly approvedRequestId?: string },
  ): Promise<PolicyDecision> {
    return this.evaluate(ctx.toolName, gate => recheckPolicy(gate, ctx));
  }

  private async evaluate(toolName: string, decide: (gate: PolicyGate) => PolicyDecision | Promise<PolicyDecision>): Promise<PolicyDecision> {
    const localBlock = this.checkLocalAndCeiling(toolName);
    if (localBlock) return localBlock;
    const parent = await decide(this.parent);
    if (parent.decision === "deny" || !this.opts.childPolicyGate) return parent;
    return intersectPolicyDecisions(parent, await decide(this.opts.childPolicyGate), this.policyRev());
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
      return ungrantedTool(toolName, rev);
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

/** Intersect the disposition of a pending approval once, when the child is accepted. */
export function childApprovalPolicy(parent?: UnattendedApprovalPolicy, child?: UnattendedApprovalPolicy): UnattendedApprovalPolicy | undefined {
  if (!child || parent?.mode === "auto_deny") return parent;
  if (child.mode === "auto_deny") return child;
  const profile = (policy?: UnattendedApprovalPolicy) =>
    policy?.mode === "narrow_allow_within_profile" ? policy.allowedTools : undefined;
  const approval = (policy?: UnattendedApprovalPolicy) => !policy ? "interactive" as const :
    policy.mode === "park_for_assignee" ? policy : policy.mode === "narrow_allow_within_profile" ? policy.approval : undefined;
  const left = profile(parent), right = profile(child);
  const allowedTools = left && right ? left.filter(name => right.includes(name)) : left ?? right;
  const a = approval(parent), b = approval(child);
  if (a && b && a !== "interactive" && b !== "interactive" && a.assignee !== b.assignee)
    return { mode: "auto_deny", reason: "Approval assignees disagree." };
  const ticket = a && a !== "interactive" ? a : b;
  if (ticket && ticket !== "interactive") {
    const required = {
      assignee: ticket.assignee,
      maxApprovalWaitMs: Math.min(ticket.maxApprovalWaitMs, b && b !== "interactive" ? b.maxApprovalWaitMs : Infinity),
    };
    return allowedTools ? { mode: "narrow_allow_within_profile", allowedTools, approval: required }
      : { mode: "park_for_assignee", ...required };
  }
  return { mode: "narrow_allow_within_profile", allowedTools: allowedTools ?? [], ...((a || b) && { approval: "interactive" as const }) };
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
): PolicyGate & { [composedPolicy]: true } {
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
    if (narrowAllowed && !narrowAllowed.has(toolName)) {
      return {
        decision: "deny",
        reason: `Unattended narrow profile denied approval-required tool "${toolName}".`,
        policyRev: decision.policyRev,
      };
    }
    const approval = policy.mode === "park_for_assignee" ? policy : policy.approval;
    if (!approval) return {
      decision: "allow", policyRev: decision.policyRev,
      ...(decision.terminateAfterCall ? { terminateAfterCall: true } : {}),
    };
    if (approval === "interactive") return decision;
    const maxDeadline = Date.now() + Math.max(1, Math.floor(approval.maxApprovalWaitMs));
    const boundedDeadline =
      Number.isFinite(decision.ticket.deadlineMs) && decision.ticket.deadlineMs > 0
        ? Math.min(decision.ticket.deadlineMs, maxDeadline)
        : maxDeadline;
    return {
      ...decision,
      ticket: {
        ...decision.ticket,
        subject: approval.assignee,
        deadlineMs: boundedDeadline,
        requiresCrossRestartDurability: true,
      },
    };
  };

  return {
    [composedPolicy]: true,
    authorityId: baseGate.authorityId,
    policyRev: () => baseGate.policyRev?.() ?? "unattended-rev-1",
    revokeTool: (toolName) => baseGate.revokeTool?.(toolName),
    async authorize(ctx) {
      const dec = await baseGate.authorize(ctx);
      return transform(dec, ctx.toolName);
    },
    async reauthorizeOnAcquire(ctx) {
      const dec = await recheckPolicy(baseGate, ctx);
      if (ctx.approvedRequestId !== undefined && policy.mode === "narrow_allow_within_profile" && !policy.approval) return dec;
      return transform(dec, ctx.toolName);
    },
  };
}
