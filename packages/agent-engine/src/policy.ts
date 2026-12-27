import { DefaultPolicyGate } from "./retry-and-budget.js";
import { defaultApprovalTicket, intersectTerms, ungrantedTool } from "./policy-terms.js";
import type { PolicyTerms, PolicyAuthorizationContext, PolicyDecision, PolicyGate, UnattendedApprovalPolicy } from "./contracts.js";
import { composed, composedPolicy, inheritedApproval, intersectPolicyDecisions, recheckPolicy, repeatedAuthorization } from "./tool-invocation-pipeline.js";

/** Only the built-in decision methods can be reconstructed from static rules. */
function customDecisions(gate: PolicyGate) {
  const base: PolicyGate | undefined = gate instanceof DefaultPolicyGate ? DefaultPolicyGate.prototype
    : gate instanceof IntersectedSubRunPolicyGate ? IntersectedSubRunPolicyGate.prototype : undefined;
  return !base || gate.authorize !== base.authorize || gate.reauthorizeOnAcquire !== base.reauthorizeOnAcquire ||
    gate.denyStart !== base.denyStart;
}

const unattendedSource = Symbol("unattendedSource");
export const approvalScope = Symbol("approvalScope");
type Bounds = NonNullable<PolicyTerms["approvalBounds"]>;
type Profile = Bounds[number]["policies"][number];
type Requirement = Extract<Profile, string>;
type Check = PolicyAuthorizationContext & { readonly approvedRequestId?: string };
interface Sources {
  readonly dynamic: Bounds;
  readonly builtin: { readonly bounds: Bounds; requested: boolean };
}

function wrapper(gate: PolicyGate & {
  [composedPolicy]?: PolicyGate;
  [unattendedSource]?: { baseGate: PolicyGate; policy: UnattendedApprovalPolicy };
}) {
  const original = gate[composedPolicy];
  if (original && original.authorize === gate.authorize && original.reauthorizeOnAcquire === gate.reauthorizeOnAcquire &&
      original.denyStart === gate.denyStart) return gate[unattendedSource];
}

/** A built-in profile only disposes of the answer. Its issuer stays the same. */
export function policyIssuer(gate: PolicyGate): PolicyGate {
  const profile = wrapper(gate);
  return profile ? policyIssuer(profile.baseGate) : gate;
}

/** A retry names the original grant. A claim must preserve all restrictions in force at acceptance. */
export function policyDeclaration(
  gate: PolicyGate, initial = false, requirement?: Requirement, profiles: readonly Profile[] = [],
): PolicyTerms {
  const policies: readonly Profile[] = requirement ? [requirement] : profiles;
  const wrapped = wrapper(gate);
  if (wrapped) {
    // A declared profile answers its own requests before the run's default applies.
    const outer = requirement === "pending" ? [] : policies;
    const terms = policyDeclaration(wrapped.baseGate, initial, undefined, [wrapped.policy, ...outer]);
    return initial ? { ...terms, approvalBounds: [{ branch: [], policies: [wrapped.policy] }, ...(terms.approvalBounds ?? [])] } : terms;
  }
  if (gate instanceof IntersectedSubRunPolicyGate) {
    const terms = gate.terms(part => policyDeclaration(part, initial, requirement, profiles), initial);
    if (initial || !customDecisions(gate)) return terms;
    // A replacement method hides the separate answers of its delegates.
    return { ...terms, approvalBounds: [...(terms.approvalBounds ?? []), { branch: [], policies }] };
  }
  const builtin = gate instanceof DefaultPolicyGate;
  const policyAuthorityRequired = customDecisions(gate) || (initial && builtin && gate.hasApprovalOrTerminateRules());
  const rules = !initial && builtin ? gate.ruleTerms() : undefined;
  const tools = rules?.approvalRequiredTools;
  const approvalBounds: Bounds | undefined = !initial && (tools || (policyAuthorityRequired && policies.length))
    ? [{ ...(policyAuthorityRequired && { branch: [] }), ...(tools && { tools }), policies }] : undefined;
  return {
    ...(builtin && { allowedTools: initial ? gate.getDeclaredTools() : gate.getAllowedTools() }),
    ...rules, ...(approvalBounds && { approvalBounds }), policyAuthorityRequired,
    ...((initial || policyAuthorityRequired) && gate.authorityId !== undefined && { policyAuthorityId: gate.authorityId }),
  };
}

function branch(sources: Sources, edge: 0 | 1): Sources {
  return { builtin: sources.builtin, dynamic: sources.dynamic.flatMap(bound =>
    !bound.branch?.length ? [bound] : bound.branch[0] === edge ? [{ ...bound, branch: bound.branch.slice(1) }] : []) };
}

/** Preserve the source's own request if it made one. A static obligation
 * supplies the missing request only when that authority now answers allow. */
function applyBounds(answer: PolicyDecision, ctx: Check, acquired: boolean, bounds: Bounds, required = false) {
  if (answer.decision === "deny") return answer;
  if (answer.decision === "allow" && !answer.autoApproved &&
      (required || bounds.some(b => b.tools?.includes(ctx.toolName)))) {
    answer = { ...answer, decision: "require_approval", ticket: defaultApprovalTicket(ctx),
      ...(acquired && { [repeatedAuthorization]: true }) };
  }
  // Check the issuer's response before any other epoch's profile can answer it.
  if (bounds.some(b => b.policies.includes("pending"))) answer = disposition(answer, ctx, "pending");
  for (const bound of bounds) for (const policy of bound.policies)
    if (policy !== "pending") answer = disposition(answer, ctx, policy);
  // An opaque callback cannot prove which of several authorities made the request.
  return bounds.some(b => b.branch?.length) ? disposition(answer, ctx, "interactive") : answer;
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
      readonly [approvalScope]?: Requirement | PolicyTerms;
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

  // Keep both delegation positions even when they share a policy port.
  private declarations(declare: (gate: PolicyGate) => PolicyTerms) {
    const gate = this.parent, parent = declare(gate);
    const child = this.opts.childPolicyGate;
    return [parent, child && (child === gate ? parent : declare(child))] as const;
  }

  private inherited(declare: (gate: PolicyGate) => PolicyTerms) {
    const [parent, child] = this.declarations(declare);
    return child ? intersectTerms(parent, child, true) : parent;
  }

  get authorityId(): string | undefined {
    return this.inherited(gate => policyDeclaration(gate, true)).policyAuthorityId;
  }

  terms(declare: (gate: PolicyGate) => PolicyTerms, initial = false): PolicyTerms {
    const ceiling = !initial && this.localAllRevoked ? [] : this.childAllowedTools;
    const background = !initial && this.backgroundAllowedTools;
    const scope = ceiling && background ? [...ceiling].filter(name => background.has(name)) : ceiling || background;
    const inherited = this.inherited(declare);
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
    const seen = new Set<PolicyGate>();
    const check = (source?: PolicyGate): string | undefined => {
      if (!source) return;
      const gate = policyIssuer(source);
      if (seen.has(gate)) return;
      seen.add(gate);
      if (gate instanceof IntersectedSubRunPolicyGate && gate.denyStart === IntersectedSubRunPolicyGate.prototype.denyStart)
        return gate.parentVeto(args[0]) ?? check(gate.parent) ?? check(gate.opts.childPolicyGate);
      return gate.denyStart?.(...args);
    };
    return this.parentVeto(args[0]) ?? check(this.parent) ?? check(this.opts.childPolicyGate);
  }

  authorize(ctx: PolicyAuthorizationContext): Promise<PolicyDecision> {
    return this.evaluate(ctx, false);
  }

  reauthorizeOnAcquire(
    ctx: PolicyAuthorizationContext & { readonly approvedRequestId?: string },
  ): Promise<PolicyDecision> {
    return this.evaluate(ctx, true);
  }

  private async evaluate(ctx: Check, acquired: boolean, incoming?: Sources,
    answers = new Map<PolicyGate, PolicyDecision>()): Promise<PolicyDecision> {
    const { toolName } = ctx;
    const localBlock = this.checkLocalAndCeiling(toolName);
    if (localBlock) return localBlock;
    const scope = this.opts[approvalScope];
    const terms = typeof scope === "object" ? scope : undefined;
    const rules = terms?.approvalBounds;
    const sources = incoming ?? (rules && {
      dynamic: rules.filter(b => b.branch),
      builtin: { bounds: rules.filter(b => !b.branch && b.tools?.includes(toolName)), requested: false },
    });
    const parent = this.parent, child = this.opts.childPolicyGate;
    // terms() appends a veto last. It can refuse a tool but never asks for a receipt.
    const delegates = sources && this.attachedVeto ? branch(sources, 0) : sources;
    const split = delegates?.dynamic.length && child &&
      this.declarations(policyDeclaration).every(part => part?.policyAuthorityRequired);
    let result = await this.decideFor(parent, ctx, acquired, answers, split ? branch(delegates, 0) : delegates);
    if (typeof scope === "string") result = disposition(result, ctx, scope);
    if (child && result.decision !== "deny") {
      const next = await this.decideFor(child, ctx, acquired, answers, split ? branch(delegates, 1) : delegates);
      result = intersectPolicyDecisions(result, next, this.policyRev());
    }
    if (result.decision === "deny") return result;
    // A static-only authority can be restored from its declaration without a port.
    const builtin = sources?.builtin;
    if (!incoming && builtin?.bounds.length && !builtin.requested) {
      const request = applyBounds({ decision: "allow", policyRev: this.policyRev() }, ctx, acquired, builtin.bounds);
      result = intersectPolicyDecisions(result, request, this.policyRev());
    }
    return result.decision !== "deny" && ctx.effectClass !== "pure_read" && terms?.terminateAfterTools?.includes(toolName)
      ? { ...result, terminateAfterCall: true } : result;
  }

  private async decideFor(gate: PolicyGate, ctx: Check, acquired: boolean,
    answers: Map<PolicyGate, PolicyDecision>, sources?: Sources): Promise<PolicyDecision> {
    const wrapped = wrapper(gate);
    if (wrapped) {
      const result = await this.decideFor(wrapped.baseGate, ctx, acquired, answers, sources);
      return disposition(result, ctx, wrapped.policy);
    }
    const external = customDecisions(gate);
    if (gate instanceof IntersectedSubRunPolicyGate && !external) return gate.evaluate(ctx, acquired, sources, answers);
    // One issuer can mint only one ticket per check. Apply each position's bounds
    // to its raw answer independently. Acquisition always starts a fresh check.
    const result = answers.get(gate) ?? await (acquired ? recheckPolicy(gate, ctx) : gate.authorize(ctx));
    answers.set(gate, result);
    if (external) {
      const declared = gate instanceof DefaultPolicyGate && gate.ruleTerms().approvalRequiredTools?.includes(ctx.toolName);
      return applyBounds(result, ctx, acquired, sources?.dynamic ?? [], declared);
    }
    if (!sources || result.decision !== "require_approval") return result;
    sources.builtin.requested = true;
    return applyBounds(result, ctx, acquired, sources.builtin.bounds);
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

/** Only explicit profiles govern a child's own requests. A default interactive
 * parent protects the requests it actually makes, including on acquisition. */
export function childApprovalPolicy(parent?: UnattendedApprovalPolicy, child?: UnattendedApprovalPolicy): UnattendedApprovalPolicy | undefined {
  if (!child || parent?.mode === "auto_deny") return parent;
  if (!parent || child.mode === "auto_deny") return child;
  const left = parent.mode === "narrow_allow_within_profile" ? parent.allowedTools : undefined;
  const right = child.mode === "narrow_allow_within_profile" ? child.allowedTools : undefined;
  const allowedTools = left && right ? left.filter(name => right.includes(name)) : left ?? right;
  const a = parent.mode === "park_for_assignee" ? parent : parent.approval;
  const b = child.mode === "park_for_assignee" ? child : child.approval;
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

/** An automatic answer still carries the underlying request. Once a policy
 * requires a person, later policies may only restrict that approval. */
function disposition(decision: PolicyDecision, ctx: Check, policy: Profile): PolicyDecision {
  const { toolName } = ctx;
  if (policy === "pending" && decision.decision !== "require_approval") return decision;
  if (decision.decision === "allow" && decision.autoApproved) {
    const { autoApproved, ...conditions } = decision;
    // Reapplying a stricter profile to a settled request is not a fresh
    // challenge by the acquire hook. The prior receipt still has to match.
    decision = { ...conditions, decision: "require_approval", ticket: autoApproved,
      ...(ctx.approvedRequestId !== undefined && { [repeatedAuthorization]: true }) };
  }
  if (decision.decision !== "require_approval") return decision;
  const { policyRev, ticket } = decision;
  const deny = (reason: string): PolicyDecision => ({ decision: "deny", policyRev, reason });
  if (!ticket) return deny("The approval request has no ticket.");
  if (typeof policy === "string") {
    const required = { ...decision, [inheritedApproval]: true };
    return required;
  }
  if (policy.mode === "auto_deny")
    return deny(policy.reason ?? `Unattended run policy auto-denied approval-required tool "${toolName}".`);
  if (policy.mode === "narrow_allow_within_profile" && !policy.allowedTools.includes(toolName))
    return deny(`Unattended narrow profile denied approval-required tool "${toolName}".`);
  const approval = policy.mode === "park_for_assignee" ? policy : policy.approval;
  if (!approval) {
    // An acquire hook that explicitly asks again did not accept the submitted receipt.
    if (inheritedApproval in decision || (ctx.approvedRequestId !== undefined && !(repeatedAuthorization in decision))) return decision;
    const { ticket: autoApproved, ...conditions } = decision;
    return { ...conditions, decision: "allow", autoApproved };
  }
  if (approval === "interactive") return disposition(decision, ctx, approval);
  if (inheritedApproval in decision && ticket.subject !== undefined && ticket.subject !== approval.assignee)
    return deny("Approval assignees disagree.");
  const limit = Date.now() + Math.max(1, Math.floor(approval.maxApprovalWaitMs));
  if (!approval.assignee.trim() || !Number.isFinite(limit)) return deny("Invalid approval assignment.");
  const deadlineMs = Number.isFinite(ticket.deadlineMs) && ticket.deadlineMs > 0
    ? Math.min(ticket.deadlineMs, limit) : limit;
  const assigned = { ...decision, [inheritedApproval]: true,
    ticket: { ...ticket, subject: approval.assignee, deadlineMs, requiresCrossRestartDurability: true } };
  return assigned;
}

export function wrapPolicyGateWithUnattendedPolicy(
  baseGate: PolicyGate,
  input: UnattendedApprovalPolicy,
): PolicyGate {
  const policy: UnattendedApprovalPolicy = input.mode === "narrow_allow_within_profile"
    ? { ...input, allowedTools: [...input.allowedTools],
      ...(typeof input.approval === "object" && { approval: { ...input.approval } }) } : { ...input };
  return Object.assign(composed({
    authorityId: baseGate.authorityId,
    denyStart: baseGate.denyStart?.bind(baseGate),
    policyRev: () => baseGate.policyRev?.() ?? "unattended-rev-1",
    revokeTool: (toolName) => baseGate.revokeTool?.(toolName),
    async authorize(ctx) {
      return disposition(await baseGate.authorize(ctx), ctx, policy);
    },
    async reauthorizeOnAcquire(ctx) {
      return disposition(await recheckPolicy(baseGate, ctx), ctx, policy);
    },
  }), { [unattendedSource]: { baseGate, policy } });
}
