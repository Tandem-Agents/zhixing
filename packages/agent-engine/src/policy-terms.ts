import type { PolicyDecision, PolicyTerms } from "./contracts.js";

export function ungrantedTool(toolName: string, policyRev: string): PolicyDecision {
  return { decision: "deny", reason: `Tool "${toolName}" is not explicitly granted in policy.`, policyRev };
}

function union(a?: readonly string[], b?: readonly string[]) {
  return a?.length || b?.length ? [...new Set([...(a ?? []), ...(b ?? [])])].sort() : undefined;
}

/** Permissions only narrow. Approval and termination obligations accumulate.
 * Independent dynamic gates must be supplied together, in delegation order. */
export function intersectTerms(a: PolicyTerms, b: PolicyTerms, independent = false): PolicyTerms {
  const allowedTools = a.allowedTools && b.allowedTools
    ? a.allowedTools.filter(name => b.allowedTools!.includes(name)) : a.allowedTools ?? b.allowedTools;
  const approvalRequiredTools = union(a.approvalRequiredTools, b.approvalRequiredTools);
  const terminateAfterTools = union(a.terminateAfterTools, b.terminateAfterTools);
  const both = a.policyAuthorityRequired && b.policyAuthorityRequired;
  const policyAuthorityId = both && (independent || a.policyAuthorityId !== b.policyAuthorityId)
    ? JSON.stringify([a.policyAuthorityId ?? null, b.policyAuthorityId ?? null])
    : a.policyAuthorityId ?? b.policyAuthorityId;
  return {
    ...(allowedTools && { allowedTools }), ...(approvalRequiredTools && { approvalRequiredTools }),
    ...(terminateAfterTools && { terminateAfterTools }),
    policyAuthorityRequired: !!(a.policyAuthorityRequired || b.policyAuthorityRequired),
    ...(policyAuthorityId !== undefined && { policyAuthorityId }),
  };
}
