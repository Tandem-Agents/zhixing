import type { PolicyAuthorizationContext, PolicyDecision, PolicyTerms } from "./contracts.js";

export function ungrantedTool(toolName: string, policyRev: string): PolicyDecision {
  return { decision: "deny", reason: `Tool "${toolName}" is not explicitly granted in policy.`, policyRev };
}

export function defaultApprovalTicket(ctx: PolicyAuthorizationContext) {
  const { toolName, toolVersion, targetResources, effectClass, argsDigest } = ctx;
  return {
    requestId: "appr-" + ctx.callKey, toolName, toolVersion, targetResources, effectClass, argsDigest,
    deadlineMs: Date.now() + 60_000, requiresCrossRestartDurability: true,
  };
}

function union(a?: readonly string[], b?: readonly string[]) {
  return a?.length || b?.length ? [...new Set([...(a ?? []), ...(b ?? [])])].sort() : undefined;
}

/** Old records have a mandatory list but no proof of an automatic grant. */
export function approvalSources(terms: PolicyTerms): PolicyTerms["approvalBounds"] {
  return terms.approvalBounds ?? (terms.approvalRequiredTools?.length
    ? [{ tools: terms.approvalRequiredTools, policies: ["interactive"] }] : undefined);
}

/** Permissions only narrow. Approval and termination obligations accumulate.
 * Independent dynamic gates must be supplied together, in delegation order. */
export function intersectTerms(a: PolicyTerms, b: PolicyTerms, independent = false): PolicyTerms {
  const deniedTools = union(a.deniedTools, b.deniedTools);
  const ceiling = a.allowedTools && b.allowedTools
    ? a.allowedTools.filter(name => b.allowedTools!.includes(name)) : a.allowedTools ?? b.allowedTools;
  const allowedTools = deniedTools ? ceiling?.filter(name => !deniedTools.includes(name)) : ceiling;
  const approvalRequiredTools = union(a.approvalRequiredTools, b.approvalRequiredTools);
  const terminateAfterTools = union(a.terminateAfterTools, b.terminateAfterTools);
  const both = a.policyAuthorityRequired && b.policyAuthorityRequired;
  const join = both && (independent || a.policyAuthorityId !== b.policyAuthorityId);
  const policyAuthorityId = join
    ? JSON.stringify([a.policyAuthorityId ?? null, b.policyAuthorityId ?? null])
    : a.policyAuthorityId ?? b.policyAuthorityId;
  const side = (terms: PolicyTerms, edge: 0 | 1) => (approvalSources(terms) ?? []).map(bound =>
    join && bound.branch ? { ...bound, branch: [edge, ...bound.branch] } : bound);
  // Claims can repeat a binding. Do not multiply identical obligations on every epoch.
  const approvalBounds = (a.approvalBounds || b.approvalBounds || approvalRequiredTools) &&
    [...new Map([...side(a, 0), ...side(b, 1)].map(bound => [JSON.stringify(bound), bound])).values()];
  return {
    ...(allowedTools && { allowedTools }), ...(approvalRequiredTools && { approvalRequiredTools }),
    ...(approvalBounds && { approvalBounds }),
    ...(!allowedTools && deniedTools && { deniedTools }),
    ...(terminateAfterTools && { terminateAfterTools }),
    policyAuthorityRequired: !!(a.policyAuthorityRequired || b.policyAuthorityRequired),
    ...(policyAuthorityId !== undefined && { policyAuthorityId }),
    // A later claim can split a shared binding, never infer one from matching names.
    ...(a.strategySharesPolicy && { strategySharesPolicy: !join && (!b.policyAuthorityRequired || !!b.strategySharesPolicy) }),
  };
}
