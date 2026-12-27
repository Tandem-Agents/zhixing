import { DefaultPolicyGate } from "./retry-and-budget.js";
import { intersectTerms, ungrantedTool } from "./policy-terms.js";
import type { PolicyTerms, PolicyAuthorizationContext, PolicyDecision, PolicyGate, UnattendedApprovalPolicy } from "./contracts.js";
import { composed, composedPolicy, intersectPolicyDecisions, recheckPolicy } from "./tool-invocation-pipeline.js";

/** Only the built-in decision methods can be reconstructed from static rules. */
function customDecisions(gate: PolicyGate) {
  const base: PolicyGate | undefined = gate instanceof DefaultPolicyGate ? DefaultPolicyGate.prototype
    : gate instanceof IntersectedSubRunPolicyGate ? IntersectedSubRunPolicyGate.prototype : undefined;
  return !base || gate.authorize !== base.authorize || gate.reauthorizeOnAcquire !== base.reauthorizeOnAcquire ||
    gate.denyStart !== base.denyStart;
}

const unattendedSource = Symbol("unattendedSource");

/** A retry names the original grant. A claim must preserve all restrictions in force at acceptance. */
export function policyDeclaration(gate: PolicyGate, initial = false): PolicyTerms {
  if (gate instanceof IntersectedSubRunPolicyGate) return gate.terms(part => policyDeclaration(part, initial), initial);
  if (!initial && unattendedSource in gate) {
    const rules = policyDeclaration(gate[unattendedSource] as PolicyGate);
    return { ...rules, policyAuthorityRequired: true, policyAuthorityId: gate.authorityId };
  }
  const builtin = gate instanceof DefaultPolicyGate;
  const policyAuthorityRequired = customDecisions(gate) || (initial && builtin && gate.hasApprovalOrTerminateRules());
  return {
    ...(builtin && { allowedTools: initial ? gate.getDeclaredTools() : gate.getAllowedTools() }),
    ...(!initial && builtin && gate.ruleTerms()), policyAuthorityRequired,
    ...((initial || policyAuthorityRequired) && gate.authorityId !== undefined && { policyAuthorityId: gate.authorityId }),
  };
}

/** Detaching removes the foreground veto, never the shared global authority. */
export class IntersectedSubRunPolicyGate implements PolicyGate {
  readonly [composedPolicy]: PolicyGate = IntersectedSubRunPolicyGate.prototype;
  private detached?: PolicyGate;
  private get parent(): PolicyGate { return this.detached ?? this.opts.parentPolicyGate; }
  markDetached(): void { this.detached ??= this.parent; }
  private get attachedVeto() {
    return !!this.opts.isParentRunToolRevoked && !this.detached && !this.opts.isDetachedFromParentRun?.();
  }
  private parentVeto(name: string) {
    if (this.attachedVeto && this.opts.isParentRunToolRevoked!(name)) return `Parent run revoked permission for tool "${name}".`;
  }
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
    const prior = this.backgroundAllowedTools;
    this.backgroundAllowedTools = new Set(prior ? allowedTools.filter(name => prior.has(name)) : allowedTools);
    this.revBump += 1;
  }

  getStaticAllowedTools(initial = false): readonly string[] | undefined {
    return policyDeclaration(this, initial).allowedTools;
  }

  private inherited(declare: (gate: PolicyGate) => PolicyTerms, initial = false) {
    const parent = declare(this.parent);
    const child = this.opts.childPolicyGate;
    return child && (initial || child !== this.parent) ? intersectTerms(parent, child === this.parent ? parent : declare(child), true) : parent;
  }

  get authorityId(): string | undefined {
    return this.inherited(gate => policyDeclaration(gate, true), true).policyAuthorityId;
  }

  terms(declare: (gate: PolicyGate) => PolicyTerms, initial = false): PolicyTerms {
    const ceiling = !initial && this.localAllRevoked ? [] : this.childAllowedTools;
    const background = !initial && this.backgroundAllowedTools;
    const scope = ceiling && background ? [...ceiling].filter(name => background.has(name)) : ceiling || background;
    const inherited = this.inherited(declare, initial);
    const combined = intersectTerms(inherited, {
      ...(scope && { allowedTools: [...scope] }),
      ...(!initial && this.localRevoked.size && { deniedTools: [...this.localRevoked] }),
      ...(!initial && this.attachedVeto && { policyAuthorityRequired: true }),
    }, true);
    return {
      ...combined,
      ...(combined.allowedTools && { allowedTools: [...combined.allowedTools].sort((a, b) => a.localeCompare(b, "en-US")) }),
      ...(customDecisions(this) && { policyAuthorityRequired: true, policyAuthorityId: this.authorityId }),
    };
  }

  requiresExternalAuthority(): boolean {
    return !!policyDeclaration(this).policyAuthorityRequired;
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

  denyStart(...args: Parameters<NonNullable<PolicyGate["denyStart"]>>) {
    return this.parentVeto(args[0]) ??
      this.parent.denyStart?.(...args) ?? this.opts.childPolicyGate?.denyStart?.(...args);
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
    const policyRev = this.policyRev();
    const deny = (reason: string) => ({ decision: "deny", policyRev, reason } as const);
    if (this.localAllRevoked || this.localRevoked.has(toolName))
      return deny(`Sub-run permission revoked for tool "${toolName}".`);
    if (this.childAllowedTools && !this.childAllowedTools.has(toolName)) return ungrantedTool(toolName, policyRev);
    if (this.backgroundAllowedTools && !this.backgroundAllowedTools.has(toolName))
      return deny(`Tool "${toolName}" is outside detached background capability ceiling.`);
    const veto = this.parentVeto(toolName);
    if (veto) return deny(veto);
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

/** Unattended disposition applies to approval requests only, never to a denial. */
export function wrapPolicyGateWithUnattendedPolicy(
  baseGate: PolicyGate,
  policy: UnattendedApprovalPolicy,
): PolicyGate {
  const narrowAllowed = policy.mode === "narrow_allow_within_profile" ? new Set(policy.allowedTools) : undefined;

  const transform = (decision: PolicyDecision, toolName: string): PolicyDecision => {
    if (decision.decision !== "require_approval") return decision;
    const { policyRev } = decision;
    if (policy.mode === "auto_deny" || (narrowAllowed && !narrowAllowed.has(toolName))) {
      const reason = policy.mode === "auto_deny"
        ? policy.reason ?? `Unattended run policy auto-denied approval-required tool "${toolName}".`
        : `Unattended narrow profile denied approval-required tool "${toolName}".`;
      return { decision: "deny", reason, policyRev };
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

  return Object.assign(composed({
    authorityId: baseGate.authorityId,
    denyStart: baseGate.denyStart?.bind(baseGate),
    policyRev: () => baseGate.policyRev?.() ?? "unattended-rev-1",
    revokeTool: (toolName) => baseGate.revokeTool?.(toolName),
    async authorize(ctx) {
      return transform(await baseGate.authorize(ctx), ctx.toolName);
    },
    async reauthorizeOnAcquire(ctx) {
      const dec = await recheckPolicy(baseGate, ctx);
      if (ctx.approvedRequestId !== undefined && policy.mode === "narrow_allow_within_profile" && !policy.approval) return dec;
      return transform(dec, ctx.toolName);
    },
  }), { [unattendedSource]: baseGate });
}
