import { beginAtAuthority } from "./start-admission.js";
import { JournalOperationFailure } from "./journal-state-reducer.js";
import crypto from "node:crypto";
import {
  type AdmitStart,
  ExecutionStartRefusedError,
  StaleWriterEpochError,
  type ApprovalTicketSpec,
  type ArtifactSpillPort,
  type EngineToolSpec,
  type FrozenStepToolSnapshot,
  type InputPart,
  type NestedBatchItemResult,
  type NestedToolInvocationOutcome,
  type NormalizedResourceKey,
  type PolicyDecision,
  type PolicyGate,
  type ToolCompletedOutcome,
  type ToolEffectClass,
  type ToolExecutionOutcome,
  type ToolSettlementItem,
} from "./contracts.js";
import {
  canonicalJsonStringify,
  normalizeJsonSchemaDeterministically,
  validateToolArgsObject,
} from "./schema-validator.js";
import {
  BoundedToolAbortError,
  NON_COOPERATIVE_ABORT_GRACE_MS,
  type LateToolExecutionResult,
} from "./writer-liveness.js";

export function sha256Hex(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

export function computeArgsDigest(args: Readonly<Record<string, unknown>>): string {
  return sha256Hex(canonicalJsonStringify(args));
}

export function isNotStartedErrorFlag(notStartedReason?: string): boolean {
  return notStartedReason !== "terminated_by_peer_call";
}

export function computeFrozenToolSnapshot(
  spec: EngineToolSpec,
  opts?: { readonly isMetaTool?: boolean; readonly isMetaWrapper?: boolean },
): FrozenStepToolSnapshot {
  const schemaDigest = sha256Hex(
    canonicalJsonStringify(normalizeJsonSchemaDeterministically(spec.schema)),
  );
  return {
    ...(spec.version !== undefined ? { version: spec.version } : {}),
    effectClass: spec.effectClass ?? "external",
    conflictDomain: spec.conflictDomain ?? "*",
    schemaDigest,
    ...(spec.maxOutputBytes !== undefined ? {maxOutputBytes: spec.maxOutputBytes} : {}),
    ...(opts?.isMetaTool ? { isMetaTool: true } : {}),
    ...(opts?.isMetaWrapper ? { isMetaWrapper: true } : {}),
  };
}

export type LiveToolIntegrityCheckResult =
  | { readonly ok: true; readonly spec: EngineToolSpec }
  | {
      readonly ok: false;
      readonly status: "error" | "denied";
      readonly notStartedReason: "tool_removed" | "tool_changed";
      readonly text: string;
    };

export function verifyLiveToolIntegrity(input: {
  readonly toolName: string;
  readonly spec: EngineToolSpec | undefined;
  readonly frozenSnapshot?: FrozenStepToolSnapshot;
  readonly activeStepToolSnapshots?: Readonly<Record<string, FrozenStepToolSnapshot>>;
  readonly expectedVersion?: string;
  readonly expectedEffectClass?: ToolEffectClass;
  readonly isNested?: boolean;
  readonly expectMetaWrapper?: boolean;
  readonly metaToolNames?: ReadonlySet<string>;
  readonly metaBatchWrapperNames?: ReadonlySet<string>;
}): LiveToolIntegrityCheckResult {
  const {
    toolName,
    spec,
    activeStepToolSnapshots,
    expectedVersion,
    expectedEffectClass,
    isNested = false,
    expectMetaWrapper = false,
    metaToolNames,
    metaBatchWrapperNames,
  } = input;
  const frozenSnap = input.frozenSnapshot ?? activeStepToolSnapshots?.[toolName];

  if (
    (activeStepToolSnapshots !== undefined &&
      (frozenSnap === undefined || (isNested && frozenSnap.isMetaTool === true))) ||
    (isNested && metaToolNames?.has(toolName) === true)
  ) {
    return {
      ok: false,
      status: "error",
      notStartedReason: "tool_removed",
      text: isNested
        ? `Unknown or unavailable nested tool "${toolName}".`
        : `Unknown tool "${toolName}".`,
    };
  }

  if (!spec) {
    return {
      ok: false,
      status: "denied",
      notStartedReason: "tool_removed",
      text: `Tool "${toolName}" is not registered on resumed engine.`,
    };
  }

  const liveIsMetaTool = expectMetaWrapper || metaToolNames?.has(toolName) === true;
  const liveIsMetaWrapper =
    metaBatchWrapperNames !== undefined
      ? metaBatchWrapperNames.has(toolName)
      : spec.isBatchWrapper === true;

  if (expectMetaWrapper && !liveIsMetaWrapper) {
    return {
      ok: false,
      status: "denied",
      notStartedReason: "tool_changed",
      text: `Tool "${toolName}" changed identity and is no longer a meta batch wrapper; refused pre-dispatch.`,
    };
  }

  if (frozenSnap) {
    const liveFrozen = computeFrozenToolSnapshot(spec, {
      ...(liveIsMetaTool ? { isMetaTool: true } : {}),
      ...(liveIsMetaWrapper ? { isMetaWrapper: true } : {}),
    });
    const definitionMismatch =
      (expectMetaWrapper && frozenSnap.isMetaWrapper !== true) ||
      spec.version !== frozenSnap.version ||
      liveFrozen.effectClass !== frozenSnap.effectClass ||
      liveFrozen.conflictDomain !== frozenSnap.conflictDomain ||
      liveFrozen.schemaDigest !== frozenSnap.schemaDigest ||
      (!expectMetaWrapper &&
        (Boolean(frozenSnap.isMetaTool) !== (metaToolNames?.has(toolName) === true) ||
          Boolean(frozenSnap.isMetaWrapper) !== liveIsMetaWrapper));
    if (definitionMismatch) {
      return {
        ok: false,
        status: "denied",
        notStartedReason: "tool_changed",
        text: `Tool "${toolName}" definition changed from frozen step declaration; refused pre-dispatch.`,
      };
    }
    return { ok: true, spec };
  }

  if (!expectMetaWrapper && liveIsMetaWrapper) {
    return {
      ok: false,
      status: "denied",
      notStartedReason: "tool_changed",
      text: `Tool "${toolName}" changed identity to a meta batch wrapper; refused pre-dispatch.`,
    };
  }
  if (expectedVersion !== undefined && spec.version !== expectedVersion) {
    return {
      ok: false,
      status: "denied",
      notStartedReason: "tool_changed",
      text: `Tool "${toolName}" version changed (expected "${expectedVersion}", actual "${spec.version ?? "unversioned"}"); refused pre-dispatch.`,
    };
  }
  if (
    expectedEffectClass !== undefined &&
    (spec.effectClass ?? "external") !== expectedEffectClass
  ) {
    return {
      ok: false,
      status: "denied",
      notStartedReason: "tool_changed",
      text: `Tool "${toolName}" effectClass changed before execution.`,
    };
  }
  return { ok: true, spec };
}

export function checkLiveCatalogSpecUnchanged(
  frozenSpec: EngineToolSpec,
  liveSpec: EngineToolSpec | undefined,
  isMetaTool: boolean,
): { readonly ok: true } | { readonly ok: false; readonly reason: string; readonly code: string } {
  if (isMetaTool) return { ok: true };
  if (!liveSpec) {
    return {
      ok: false,
      code: "tool_removed",
      reason: `Tool "${frozenSpec.name}" was removed from the live catalog before execution.`,
    };
  }
  if ((liveSpec.version ?? "") !== (frozenSpec.version ?? "")) {
    return {
      ok: false,
      code: "tool_changed",
      reason: `Tool "${frozenSpec.name}" version changed from "${frozenSpec.version ?? ""}" to "${liveSpec.version ?? ""}" before execution.`,
    };
  }
  if ((liveSpec.effectClass ?? "external") !== (frozenSpec.effectClass ?? "external")) {
    return {
      ok: false,
      code: "tool_changed",
      reason: `Tool "${frozenSpec.name}" effectClass changed before execution.`,
    };
  }
  if ((liveSpec.conflictDomain ?? "*") !== (frozenSpec.conflictDomain ?? "*")) {
    return {
      ok: false,
      code: "tool_changed",
      reason: `Tool "${frozenSpec.name}" conflictDomain changed before execution.`,
    };
  }
  const prevSchema = canonicalJsonStringify(normalizeJsonSchemaDeterministically(frozenSpec.schema));
  const liveSchema = canonicalJsonStringify(normalizeJsonSchemaDeterministically(liveSpec.schema));
  if (prevSchema !== liveSchema) {
    return {
      ok: false,
      code: "tool_changed",
      reason: `Tool "${frozenSpec.name}" schema changed before execution.`,
    };
  }
  return { ok: true };
}

export async function resolveToolTargetResources(
  spec: EngineToolSpec,
  args: Readonly<Record<string, unknown>>,
  conflictDomain: string,
  mode: "fallback_domain_wildcard" | "propagate_error" = "fallback_domain_wildcard",
): Promise<readonly NormalizedResourceKey[]> {
  if (!spec.resolveResources) {
    return [`domain:${conflictDomain}:*`];
  }
  if (mode === "propagate_error") {
    const resolved = await spec.resolveResources(args);
    return resolved.length > 0 ? [...new Set(resolved)].sort() : [`domain:${conflictDomain}:*`];
  }
  try {
    const resolved = await spec.resolveResources(args);
    return resolved.length > 0 ? [...new Set(resolved)].sort() : [`domain:${conflictDomain}:*`];
  } catch {
    return [`domain:${conflictDomain}:*`];
  }
}

export function sameNormalizedResourceKeySet(
  a: readonly NormalizedResourceKey[],
  b: readonly NormalizedResourceKey[],
): boolean {
  const setA = new Set(a);
  const setB = new Set(b);
  if (setA.size !== setB.size) return false;
  for (const key of setA) {
    if (!setB.has(key)) return false;
  }
  return true;
}

export function isApprovalTicketExpired(
  ticket: ApprovalTicketSpec | undefined,
  nowMs = Date.now(),
): boolean {
  return (
    ticket !== undefined &&
    Number.isFinite(ticket.deadlineMs) &&
    ticket.deadlineMs > 0 &&
    nowMs >= ticket.deadlineMs
  );
}

async function canAutoBindInspectedVersion(
  spec: EngineToolSpec,
  args: Readonly<Record<string, unknown>>,
  inspectedVersion: string,
): Promise<boolean> {
  if (!spec.canEnforceCasPrecondition || (spec.effectClass ?? "external") === "pure_read") {
    return true;
  }
  try {
    const cap = await spec.canEnforceCasPrecondition(args, inspectedVersion);
    return typeof cap === "boolean" ? cap : cap.supported;
  } catch {
    return false;
  }
}

export async function bindInspectedResourceVersionToTicket(
  spec: EngineToolSpec,
  args: Readonly<Record<string, unknown>>,
  ticket: ApprovalTicketSpec,
): Promise<ApprovalTicketSpec> {
  if (ticket.expectedResourceVersion !== undefined || !spec.inspectResourceVersion) {
    return ticket;
  }
  try {
    const inspectedVersion = await spec.inspectResourceVersion(args);
    if (
      inspectedVersion !== undefined &&
      (await canAutoBindInspectedVersion(spec, args, inspectedVersion))
    ) {
      return {
        ...ticket,
        expectedResourceVersion: inspectedVersion,
      };
    }
  } catch {
    // Leave undefined on inspection failure; post-acquire re-check fails closed where required.
  }
  return ticket;
}

export function tightenEffectiveApprovalTicket(
  approved: ApprovalTicketSpec,
  fresh?: ApprovalTicketSpec,
): ApprovalTicketSpec {
  if (!fresh) return approved;
  const approvedHasDeadline = Number.isFinite(approved.deadlineMs) && approved.deadlineMs > 0;
  const freshHasDeadline = Number.isFinite(fresh.deadlineMs) && fresh.deadlineMs > 0;
  const effectiveDeadlineMs =
    approvedHasDeadline && freshHasDeadline
      ? Math.min(approved.deadlineMs, fresh.deadlineMs)
      : freshHasDeadline
        ? fresh.deadlineMs
        : approved.deadlineMs;
  const effectiveVersion = fresh.expectedResourceVersion ?? approved.expectedResourceVersion;
  if (
    effectiveDeadlineMs === approved.deadlineMs &&
    effectiveVersion === approved.expectedResourceVersion
  ) {
    return approved;
  }
  return {
    ...approved,
    deadlineMs: effectiveDeadlineMs,
    ...(effectiveVersion !== undefined ? { expectedResourceVersion: effectiveVersion } : {}),
  };
}

export function isApprovalTicketCoveringFreshTicket(
  approved: ApprovalTicketSpec,
  fresh: ApprovalTicketSpec,
  isDurableJournal: boolean,
  nowMs = Date.now(),
): boolean {
  if (isApprovalTicketExpired(approved, nowMs) || isApprovalTicketExpired(fresh, nowMs)) {
    return false;
  }
  if (!isDurableJournal && fresh.requiresCrossRestartDurability !== false) {
    return false;
  }
  if (fresh.toolName !== approved.toolName) return false;
  if (fresh.toolVersion !== undefined && fresh.toolVersion !== approved.toolVersion) {
    return false;
  }
  if (fresh.effectClass !== approved.effectClass) return false;
  if (fresh.subject !== undefined && fresh.subject !== approved.subject) return false;
  if (fresh.argsDigest !== approved.argsDigest) return false;
  if (!sameNormalizedResourceKeySet(approved.targetResources, fresh.targetResources)) {
    return false;
  }
  if (
    fresh.expectedResourceVersion !== undefined &&
    fresh.expectedResourceVersion !== approved.expectedResourceVersion
  ) {
    return false;
  }
  return true;
}

export async function revalidateEditedApprovalArgs(input: {
  readonly runId: string;
  readonly callKey: string;
  readonly writerEpoch: number;
  readonly spec: EngineToolSpec;
  readonly editedArgs: Readonly<Record<string, unknown>>;
  readonly conflictDomain: string;
  readonly effectClass: ToolEffectClass;
  readonly policyGate: PolicyGate;
  readonly approvedTicket?: ApprovalTicketSpec;
  readonly isDurableJournal?: boolean;
  readonly previousTargetResources?: readonly NormalizedResourceKey[];
  readonly previousExpectedResourceVersion?: string;
  readonly resolveResourcesMode?: "fallback_domain_wildcard" | "propagate_error";
}): Promise<
  | {
      readonly ok: true;
      readonly args: Readonly<Record<string, unknown>>;
      readonly argsDigest: string;
      readonly targetResources: readonly NormalizedResourceKey[];
      readonly terminateAfterCall: boolean;
      readonly expectedResourceVersion?: string;
      readonly refreshedApprovedTicket?: ApprovalTicketSpec;
    }
  | {
      readonly ok: false;
      readonly status: "error" | "denied";
      readonly notStartedReason:
        | "edited_args_schema_invalid"
        | "policy_gate_error"
        | "edited_args_policy_denied";
      readonly text: string;
    }
> {
  const validated = validateToolArgsObject(input.editedArgs, input.spec.schema);
  if (!validated.ok || !validated.value) {
    return {
      ok: false,
      status: "error",
      notStartedReason: "edited_args_schema_invalid",
      text: validated.error ?? "Edited approval arguments failed JSON Schema validation.",
    };
  }
  const newArgs = validated.value;
  const newArgsDigest = computeArgsDigest(newArgs);
  const newTargetResources = await resolveToolTargetResources(
    input.spec,
    newArgs,
    input.conflictDomain,
    input.resolveResourcesMode ?? "fallback_domain_wildcard",
  );

  let nextExpectedVersion: string | undefined;
  if (
    input.previousExpectedResourceVersion !== undefined &&
    input.previousTargetResources !== undefined &&
    sameNormalizedResourceKeySet(input.previousTargetResources, newTargetResources)
  ) {
    nextExpectedVersion = input.previousExpectedResourceVersion;
  } else if (input.spec.inspectResourceVersion) {
    try {
      const candidate = await input.spec.inspectResourceVersion(newArgs);
      if (
        candidate !== undefined &&
        (await canAutoBindInspectedVersion(input.spec, newArgs, candidate))
      ) {
        nextExpectedVersion = candidate;
      }
    } catch {
      nextExpectedVersion = undefined;
    }
  }

  let decision: PolicyDecision;
  try {
    decision = await input.policyGate.authorize({
      runId: input.runId,
      callKey: input.callKey,
      toolName: input.spec.name,
      toolVersion: input.spec.version,
      effectClass: input.effectClass,
      conflictDomain: input.conflictDomain,
      targetResources: newTargetResources,
      args: newArgs,
      argsDigest: newArgsDigest,
      writerEpoch: input.writerEpoch,
      ...(nextExpectedVersion !== undefined
        ? { expectedResourceVersion: nextExpectedVersion }
        : {}),
    });
  } catch (err) {
    return {
      ok: false,
      status: "denied",
      notStartedReason: "policy_gate_error",
      text: `Policy re-check on edited approval args failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  let candidateRefreshedTicket: ApprovalTicketSpec | undefined;
  if (input.approvedTicket) {
    const { expectedResourceVersion: _oldVersion, ...restTicket } = input.approvedTicket;
    candidateRefreshedTicket = {
      ...restTicket,
      argsDigest: newArgsDigest,
      targetResources: newTargetResources,
      ...(nextExpectedVersion !== undefined
        ? { expectedResourceVersion: nextExpectedVersion }
        : {}),
    };
  }

  let refreshedApprovedTicket = candidateRefreshedTicket;
  let terminateAfterCall = false;
  if (decision.decision === "deny") {
    return {
      ok: false,
      status: "denied",
      notStartedReason: "edited_args_policy_denied",
      text: `Edited approval arguments denied by policy: ${decision.reason}`,
    };
  }
  if (decision.decision === "require_approval") {
    if (
      !candidateRefreshedTicket ||
      !isApprovalTicketCoveringFreshTicket(
        candidateRefreshedTicket,
        decision.ticket,
        input.isDurableJournal ?? true,
      )
    ) {
      return {
        ok: false,
        status: "denied",
        notStartedReason: "edited_args_policy_denied",
        text: `Edited approval arguments require fresh approval (${decision.ticket.requestId}); refused fail-closed.`,
      };
    }
    refreshedApprovedTicket = tightenEffectiveApprovalTicket(
      candidateRefreshedTicket,
      decision.ticket,
    );
    nextExpectedVersion = refreshedApprovedTicket.expectedResourceVersion ?? nextExpectedVersion;
  } else {
    terminateAfterCall = decision.terminateAfterCall === true && input.effectClass !== "pure_read";
  }

  return {
    ok: true,
    args: newArgs,
    argsDigest: newArgsDigest,
    targetResources: newTargetResources,
    terminateAfterCall,
    ...(nextExpectedVersion !== undefined ? { expectedResourceVersion: nextExpectedVersion } : {}),
    ...(refreshedApprovedTicket ? { refreshedApprovedTicket } : {}),
  };
}

export type PostAcquirePolicyMode =
  | { readonly kind: "post_allow_acquire" }
  | {
      readonly kind: "post_approval_acquire";
      readonly approvedTicket: ApprovalTicketSpec;
      readonly wasEdited: boolean;
      readonly isDurableJournal: boolean;
      readonly nowMs?: number;
      readonly getNowMs?: () => number;
    }
  | {
      readonly kind: "cold_unapproved_acquire";
      readonly alreadyDispatchedBeforeCrash: boolean;
      readonly allowParkOnApproval: boolean;
      readonly initialAuthorizeDenyReason?: "policy_denied" | "policy_denied_on_acquire";
    };

export type PostAcquirePolicyEvaluation =
  | {
      readonly ok: true;
      readonly terminateAfterCall: boolean;
      readonly expectedResourceVersion?: string;
      readonly effectiveApprovalTicket?: ApprovalTicketSpec;
    }
  | {
      readonly ok: false;
      readonly kind: "park_approval";
      readonly ticket: ApprovalTicketSpec;
      readonly terminateAfterCall: boolean;
    }
  | {
      readonly ok: false;
      readonly kind: "denied";
      readonly status: "denied" | "cancelled";
      readonly notStartedReason:
        | "policy_gate_error"
        | "policy_denied"
        | "policy_denied_on_acquire"
        | "reauthorization_requires_approval"
        | "approval_expired";
      readonly text: string;
    };

export async function evaluatePostAcquirePolicy(input: {
  readonly mode: PostAcquirePolicyMode;
  readonly runId: string;
  readonly callKey: string;
  readonly writerEpoch: number;
  readonly toolName: string;
  readonly toolVersion?: string;
  readonly effectClass: ToolEffectClass;
  readonly conflictDomain: string;
  readonly targetResources: readonly NormalizedResourceKey[];
  readonly args: Readonly<Record<string, unknown>>;
  readonly argsDigest: string;
  readonly expectedResourceVersion?: string;
  readonly priorTerminateAfterCall: boolean;
  readonly policyGate: PolicyGate;
}): Promise<PostAcquirePolicyEvaluation> {
  const isNonRead = input.effectClass !== "pure_read";
  let terminateAfterCall = input.priorTerminateAfterCall && isNonRead;
  let effectiveExpectedVersion = input.expectedResourceVersion;

  const baseCtx = {
    runId: input.runId,
    callKey: input.callKey,
    toolName: input.toolName,
    toolVersion: input.toolVersion,
    effectClass: input.effectClass,
    conflictDomain: input.conflictDomain,
    targetResources: input.targetResources,
    args: input.args,
    argsDigest: input.argsDigest,
    writerEpoch: input.writerEpoch,
    ...(effectiveExpectedVersion !== undefined
      ? { expectedResourceVersion: effectiveExpectedVersion }
      : {}),
  };

  if (input.mode.kind === "post_allow_acquire") {
    let reauth: PolicyDecision;
    try {
      reauth = input.policyGate.reauthorizeOnAcquire
        ? await input.policyGate.reauthorizeOnAcquire(baseCtx)
        : await input.policyGate.authorize(baseCtx);
    } catch (err) {
      return {
        ok: false,
        kind: "denied",
        status: "denied",
        notStartedReason: "policy_gate_error",
        text: `Policy reauthorization error: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (reauth.decision === "deny") {
      return {
        ok: false,
        kind: "denied",
        status: "denied",
        notStartedReason: "policy_denied_on_acquire",
        text: `Permission denied on acquire: ${reauth.reason}`,
      };
    }
    if (reauth.decision === "require_approval") {
      return {
        ok: false,
        kind: "denied",
        status: "denied",
        notStartedReason: "reauthorization_requires_approval",
        text: `Reauthorization on acquire requires fresh approval (${reauth.ticket.requestId}); refused fail-closed without executing.`,
      };
    }
    if (reauth.terminateAfterCall === true && isNonRead) {
      terminateAfterCall = true;
    }
    return {
      ok: true,
      terminateAfterCall,
      ...(effectiveExpectedVersion !== undefined
        ? { expectedResourceVersion: effectiveExpectedVersion }
        : {}),
    };
  }

  if (input.mode.kind === "post_approval_acquire") {
    const { approvedTicket, isDurableJournal, nowMs, getNowMs } = input.mode;
    const readNow = (): number => (getNowMs ? getNowMs() : (nowMs ?? Date.now()));
    if (isApprovalTicketExpired(approvedTicket, readNow())) {
      return {
        ok: false,
        kind: "denied",
        status: "cancelled",
        notStartedReason: "approval_expired",
        text: `Approval request "${approvedTicket.requestId}" expired before execution.`,
      };
    }
    const authWithReqId = {
      ...baseCtx,
      approvedRequestId: approvedTicket.requestId,
    };
    if (input.policyGate.reauthorizeOnAcquire) {
      let reauth: PolicyDecision;
      try {
        reauth = await input.policyGate.reauthorizeOnAcquire(authWithReqId);
      } catch (err) {
        return {
          ok: false,
          kind: "denied",
          status: "denied",
          notStartedReason: "policy_gate_error",
          text: `Policy reauthorization error: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      if (reauth.decision === "deny") {
        return {
          ok: false,
          kind: "denied",
          status: "denied",
          notStartedReason: "policy_denied_on_acquire",
          text: `Permission denied on acquire: ${reauth.reason}`,
        };
      }
      if (isApprovalTicketExpired(approvedTicket, readNow())) {
        return {
          ok: false,
          kind: "denied",
          status: "cancelled",
          notStartedReason: "approval_expired",
          text: `Approval request "${approvedTicket.requestId}" expired before execution.`,
        };
      }
      if (reauth.decision === "require_approval") {
        return {
          ok: false,
          kind: "denied",
          status: "denied",
          notStartedReason: "reauthorization_requires_approval",
          text: `Reauthorization on acquire requires fresh approval (${reauth.ticket.requestId}); refused fail-closed without executing.`,
        };
      }
      if (reauth.terminateAfterCall === true && isNonRead) {
        terminateAfterCall = true;
      }
      return {
        ok: true,
        terminateAfterCall,
        effectiveApprovalTicket: approvedTicket,
        ...(effectiveExpectedVersion !== undefined
          ? { expectedResourceVersion: effectiveExpectedVersion }
          : {}),
      };
    }

    let fallbackAuth: PolicyDecision;
    try {
      fallbackAuth = await input.policyGate.authorize(baseCtx);
    } catch (err) {
      return {
        ok: false,
        kind: "denied",
        status: "denied",
        notStartedReason: "policy_gate_error",
        text: `Policy reauthorization error: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (fallbackAuth.decision === "deny") {
      return {
        ok: false,
        kind: "denied",
        status: "denied",
        notStartedReason: "policy_denied_on_acquire",
        text: `Permission denied on acquire: ${fallbackAuth.reason}`,
      };
    }
    const postAuthNow = readNow();
    if (isApprovalTicketExpired(approvedTicket, postAuthNow)) {
      return {
        ok: false,
        kind: "denied",
        status: "cancelled",
        notStartedReason: "approval_expired",
        text: `Approval request "${approvedTicket.requestId}" expired before execution.`,
      };
    }
    if (fallbackAuth.decision === "allow") {
      if (fallbackAuth.terminateAfterCall === true && isNonRead) {
        terminateAfterCall = true;
      }
      return {
        ok: true,
        terminateAfterCall,
        effectiveApprovalTicket: approvedTicket,
        ...(effectiveExpectedVersion !== undefined
          ? { expectedResourceVersion: effectiveExpectedVersion }
          : {}),
      };
    }
    if (
      !isApprovalTicketCoveringFreshTicket(
        approvedTicket,
        fallbackAuth.ticket,
        isDurableJournal,
        postAuthNow,
      )
    ) {
      return {
        ok: false,
        kind: "denied",
        status: "denied",
        notStartedReason: "reauthorization_requires_approval",
        text: `Reauthorization on acquire requires fresh approval (${fallbackAuth.ticket.requestId}) not covered by "${approvedTicket.requestId}"; refused fail-closed without executing.`,
      };
    }
    const effectiveApprovalTicket = tightenEffectiveApprovalTicket(
      approvedTicket,
      fallbackAuth.ticket,
    );
    effectiveExpectedVersion =
      effectiveApprovalTicket.expectedResourceVersion ?? effectiveExpectedVersion;
    return {
      ok: true,
      terminateAfterCall,
      effectiveApprovalTicket,
      ...(effectiveExpectedVersion !== undefined
        ? { expectedResourceVersion: effectiveExpectedVersion }
        : {}),
    };
  }

  const { alreadyDispatchedBeforeCrash, allowParkOnApproval, initialAuthorizeDenyReason } =
    input.mode;
  let reauthorizeRan = false;
  let decision: PolicyDecision;
  try {
    if (alreadyDispatchedBeforeCrash && input.policyGate.reauthorizeOnAcquire) {
      reauthorizeRan = true;
      decision = await input.policyGate.reauthorizeOnAcquire(baseCtx);
    } else {
      decision = await input.policyGate.authorize(baseCtx);
      if (decision.decision === "allow") {
        if (decision.terminateAfterCall === true && isNonRead) {
          terminateAfterCall = true;
        }
        if (input.policyGate.reauthorizeOnAcquire) {
          reauthorizeRan = true;
          decision = await input.policyGate.reauthorizeOnAcquire(baseCtx);
        }
      }
    }
  } catch (err) {
    return {
      ok: false,
      kind: "denied",
      status: "denied",
      notStartedReason: "policy_gate_error",
      text: `Policy reauthorization error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (decision.decision === "require_approval" && allowParkOnApproval) {
    return {
      ok: false,
      kind: "park_approval",
      ticket: decision.ticket,
      terminateAfterCall,
    };
  }
  if (decision.decision === "deny") {
    return {
      ok: false,
      kind: "denied",
      status: "denied",
      notStartedReason: reauthorizeRan
        ? "policy_denied_on_acquire"
        : (initialAuthorizeDenyReason ?? "policy_denied_on_acquire"),
      text: `Permission denied on acquire: ${decision.reason}`,
    };
  }
  if (decision.decision === "require_approval") {
    return {
      ok: false,
      kind: "denied",
      status: "denied",
      notStartedReason: "reauthorization_requires_approval",
      text: `Reauthorization on acquire required fresh approval (${decision.ticket.requestId}).`,
    };
  }
  if (decision.terminateAfterCall === true && isNonRead) {
    terminateAfterCall = true;
  }
  return {
    ok: true,
    terminateAfterCall,
    ...(effectiveExpectedVersion !== undefined
      ? { expectedResourceVersion: effectiveExpectedVersion }
      : {}),
  };
}

export async function verifyExpectedResourceVersionPrecondition(
  spec: EngineToolSpec,
  effectClass: ToolEffectClass,
  args: Readonly<Record<string, unknown>>,
  expectedResourceVersion: string | undefined,
): Promise<
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly status: "denied";
      readonly notStartedReason: "resource_version_changed" | "cas_precondition_unsupported";
      readonly text: string;
    }
> {
  const explicitArgExpectedVersion =
    (spec.supportsCasPrecondition === true || spec.canEnforceCasPrecondition !== undefined) &&
    typeof args["expectedResourceVersion"] === "string" &&
    args["expectedResourceVersion"].length > 0
      ? args["expectedResourceVersion"]
      : undefined;
  const effectiveCasPrecondition = expectedResourceVersion ?? explicitArgExpectedVersion;
  if (effectiveCasPrecondition === undefined) {
    return { ok: true };
  }
  if (effectClass !== "pure_read") {
    if (spec.supportsCasPrecondition !== true) {
      return {
        ok: false,
        status: "denied",
        notStartedReason: "cas_precondition_unsupported",
        text: `Tool "${spec.name}" lacks CAS/exclusive precondition capability for expectedResourceVersion="${effectiveCasPrecondition}"; refused before dispatch.`,
      };
    }
    if (spec.canEnforceCasPrecondition) {
      try {
        const cap = await spec.canEnforceCasPrecondition(args, effectiveCasPrecondition);
        const supported = typeof cap === "boolean" ? cap : cap.supported;
        const reason = typeof cap === "object" && cap !== null ? cap.reason : undefined;
        if (!supported) {
          return {
            ok: false,
            status: "denied",
            notStartedReason: "cas_precondition_unsupported",
            text:
              reason ??
              `Tool "${spec.name}" cannot enforce CAS/exclusive precondition expectedResourceVersion="${effectiveCasPrecondition}" for target; refused before dispatch with zero side effects.`,
          };
        }
      } catch (err) {
        return {
          ok: false,
          status: "denied",
          notStartedReason: "cas_precondition_unsupported",
          text: `CAS capability check failed for "${spec.name}": ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
  }
  if (expectedResourceVersion !== undefined && spec.inspectResourceVersion) {
    try {
      const liveVersion = await spec.inspectResourceVersion(args);
      if (liveVersion !== undefined && liveVersion !== expectedResourceVersion) {
        return {
          ok: false,
          status: "denied",
          notStartedReason: "resource_version_changed",
          text: `Target resource version changed while awaiting approval (expected "${expectedResourceVersion}", actual "${liveVersion}"); refused before dispatch without overwriting external edits.`,
        };
      }
    } catch {
      // Tool execution will perform its own atomic CAS verification under lock.
    }
  }
  return { ok: true };
}

export function applyCallTerminateBinding(
  settlement: ToolSettlementItem,
  boundTerminateAfterCall: boolean,
): ToolSettlementItem {
  if (!boundTerminateAfterCall) {
    return settlement;
  }
  const callFailed = settlement.status !== "ok";
  if (
    settlement.triggeredTerminateAfterCall === true &&
    (!callFailed || settlement.terminateCallFailed === true)
  ) {
    return settlement;
  }
  return {
    ...settlement,
    triggeredTerminateAfterCall: true,
    ...(callFailed ? { terminateCallFailed: true } : {}),
  };
}

/** Limit the final inline text independently from the full artifact and its effect receipt. */
export async function enforceToolMaxOutputBytes(
  spec: Pick<EngineToolSpec, "maxOutputBytes"> | undefined, outcome: ToolCompletedOutcome, spillPort?: ArtifactSpillPort,
): Promise<ToolCompletedOutcome> {
  const limit = spec?.maxOutputBytes;
  if (limit === undefined || !Number.isFinite(limit)) return outcome;
  const cap = Math.max(0, Math.floor(limit));
  const text = typeof outcome.content === "string";
  const parts: readonly InputPart[] = typeof outcome.content === "string" ? [{type:"text",text:outcome.content}] : outcome.content;
  const bytes = parts.map(p => p.type === "text" ? Buffer.from(p.text,"utf8") : undefined);
  const total = bytes.reduce((n,b) => n + (b?.length ?? 0), 0);
  if (total <= cap) return outcome;
  let remaining = cap;
  const view = parts.map((part,i): InputPart => {
    const chunk = bytes[i];
    if (!chunk) return part;
    if (chunk.length <= remaining) { remaining -= chunk.length; return part; }
    const prefix = new TextDecoder("utf-8", {ignoreBOM:true}).decode(chunk.subarray(0,remaining), {stream:true});
    remaining = 0;
    return {type:"text",text:prefix};
  });
  const clipped: ToolCompletedOutcome = {...outcome, content:text && view[0]?.type === "text" ? view[0].text : view, outputTruncated:true};
  if (outcome.outputTruncated || outcome.spillRef || outcome.spillStatus) return clipped;
  const chunks = bytes.filter((b): b is NonNullable<typeof b> => b !== undefined);
  const hash = crypto.createHash("sha256");
  for (const chunk of chunks) hash.update(chunk);
  const full = {...clipped, outputSha256:hash.digest("hex"), totalOutputBytes:total};
  if (!spillPort) return full;
  try {
    const spillRef = await spillPort.writeSpill({chunks,totalBytes:total,sha256:full.outputSha256});
    return {...full,spillStatus:"spilled",spillRef};
  } catch (err) {
    return {...full,spillStatus:"spill_failed",spillError:err instanceof Error ? err.message : String(err)};
  }
}

export async function limitSettlementOutput(
  settlement: ToolSettlementItem, maxOutputBytes?: number, spillPort?: ArtifactSpillPort,
): Promise<ToolSettlementItem> {
  if (maxOutputBytes === undefined) return settlement;
  const out = await enforceToolMaxOutputBytes({maxOutputBytes}, {...settlement,kind:"completed"}, spillPort);
  if (out.content === settlement.content) return settlement;
  const {kind: _kind, content, ...metadata} = out;
  return {...settlement,...metadata,content:typeof content === "string" ? [{type:"text",text:content}] : content};
}

/**
 * Shared bounded-abort tool execution wrapper used identically across live `CausalToolScheduler`
 * and `DurableRecoveryOrchestrator` so `spec.timeoutMs`, 50ms non-cooperative cancellation grace,
 * `emitProgress`, and kernel `maxOutputBytes` truncation/spill never drift between live and recovery.
 */
export interface ParentToolDelegation {
  invoke(
    name: string,
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
    lease?: import("./resource-lock.js").ResourceLockLease,
  ): Promise<NestedToolInvocationOutcome>;
  drain(): Promise<void>;
}

interface BoundedExecutionInput {
  readonly parentDelegation?: ParentToolDelegation;
  readonly dataLease?: import("./resource-lock.js").ResourceLockLease;
  readonly admitStart?: AdmitStart;
  readonly checkLocalStart?: () => void;
  readonly runId: string;
  readonly writerEpoch: number;
  readonly spec: EngineToolSpec;
  readonly args: Readonly<Record<string, unknown>>;
  readonly callKey: string;
  readonly dispatchPermit: string;
  readonly effectIdempotencyKey: string;
  readonly expectedResourceVersion?: string;
  readonly parentAbortSignal: AbortSignal;
  readonly isPeerTerminating?: () => boolean;
  readonly spillPort?: ArtifactSpillPort;
  readonly isMetaBatchWrapper?: boolean;
  readonly onToolProgress?: (callKey: string, delta: string) => void;
  readonly onAboutToInvoke?: () => void;
  readonly invokeNestedTool?: (name: string, args: Readonly<Record<string, unknown>>, signal: AbortSignal) => Promise<ToolSettlementItem>;
  readonly nestedPlan?: import("./contracts.js").NestedBatchPlan;
  readonly incrementalBatchPlan?: true;
  readonly persistPlan?: (plan: import("./contracts.js").NestedBatchPlan, incremental?: true) => Promise<void>;
  readonly invokeNestedToolWithPark?: (name: string, args: Readonly<Record<string, unknown>>, signal: AbortSignal,
    index: number, remaining: import("./contracts.js").NestedBatchPlan, prior: readonly NestedBatchItemResult[]) => Promise<NestedToolInvocationOutcome>;
}

export function runBoundedToolExecution(
  input: BoundedExecutionInput & { readonly isMetaBatchWrapper?: false },
): Promise<Exclude<ToolExecutionOutcome, { kind: "nested_batch" }>>;
export function runBoundedToolExecution(
  input: BoundedExecutionInput,
): Promise<ToolExecutionOutcome>;
export function runBoundedToolExecution(
  input: BoundedExecutionInput,
): Promise<ToolExecutionOutcome> {
  const started = beginAtAuthority(
    input.admitStart,
    {
      kind: "tool",
      runId: input.runId,
      writerEpoch: input.writerEpoch,
      toolName: input.spec.name,
    },
    input.parentAbortSignal,
    () => {
      input.checkLocalStart?.();
      const scope = input.parentDelegation;
      return executeBoundedNow(
        scope
          ? {
              ...input,
              invokeNestedToolWithPark: (name, args, signal) =>
                scope.invoke(name, args, signal, input.dataLease),
            }
          : input,
      );
    },
  );
  return input.parentDelegation ? started.finally(() => input.parentDelegation!.drain()) : started;
}

function nestedSettlement(outcome:NestedToolInvocationOutcome,name:string):ToolSettlementItem {
  if (outcome.kind==="settled") return outcome.settlement;
  return {kind:"tool_settlement",seq:0,callKey:outcome.record.callKey,providerCallId:outcome.record.providerCallId,
    toolName:name,status:"cancelled",content:[{type:"text",text:"Nested tool parked durably."}],isError:true,notStartedReason:"cancelled_before_dispatch"};
}

/** Maps a declarative wrapper's actual calls to one durable sequence on both hot and cold entry. */
function createBatchScope(
  input: BoundedExecutionInput,
  signal: AbortSignal,
  childSignal: () => AbortSignal,
) {
  type Plan = import("./contracts.js").NestedBatchPlan;
  const priorPlan = input.nestedPlan ?? [];
  const results: NestedBatchItemResult[] = [];
  const requested: Array<Plan[number]> = [];
  let declared = false;
  let parked = false;
  let childFailure: unknown;
  let closed = false;
  let pendingHooks = 0;
  const persist = async (plan: Plan, incremental?: true) => {
    try {
      await input.persistPlan?.(plan, incremental);
    } catch (err) {
      childFailure = err;
      throw err;
    }
  };
  let tail = Promise.resolve();
  const sameLeaf = (a: Plan[number], b: Plan[number]) =>
    a.name === b.name && computeArgsDigest(a.args) === computeArgsDigest(b.args);
  function dispatch(entry: Plan[number], remaining: Plan): Promise<NestedToolInvocationOutcome> {
    if (closed) return Promise.reject(new Error("The wrapper has already returned."));
    const index = requested.length;
    requested.push(entry);
    const work = tail.then(async () => {
      if (closed) throw new Error("The wrapper has already returned.");
      if (parked) throw new Error("The batch is parked.");
      if (priorPlan[index] && !sameLeaf(priorPlan[index]!, entry))
        throw new Error("The recovered leaf identity has changed.");
      if (!declared && index >= priorPlan.length)
        await persist(requested.slice(0, index + 1), true);
      try {
        const outcome = await input.invokeNestedToolWithPark!(
          entry.name,
          entry.args,
          childSignal(),
          index,
          remaining,
          [...results],
        );
        if (outcome.kind === "settled")
          results.push(toNestedBatchItemResult(entry.name, outcome.settlement));
        else parked = true;
        return outcome;
      } catch (err) {
        childFailure = err;
        throw err;
      }
    });
    tail = work.then(() => undefined);
    void tail.catch(() => undefined);
    return work;
  }
  const legacy = (name: string, args: Readonly<Record<string, unknown>>) => {
    if (declared || (input.nestedPlan && !input.incrementalBatchPlan))
      throw new Error("Nested calls cannot extend a declared batch.");
    return dispatch({ name, args }, []);
  };
  const hooks: Pick<
    import("./contracts.js").ToolExecutionRuntimeContext,
    "runBatch" | "invokeNestedTool" | "invokeNestedToolWithPark"
  > = {
    runBatch: async (calls) => {
      if (declared || requested.length) throw new Error("A wrapper may declare one ordered batch.");
      declared = true;
      if (input.incrementalBatchPlan)
        throw new Error("A declared batch cannot replace the recorded leaf sequence.");
      if (
        input.nestedPlan &&
        (priorPlan.length !== calls.length || priorPlan.some((p, i) => !sameLeaf(p, calls[i]!)))
      ) {
        throw new Error("The recovered batch plan has changed.");
      }
      if (!input.nestedPlan) await persist(calls);
      for (const [index, entry] of calls.entries()) {
        const remaining = calls.slice(index + 1);
        const outcome = await dispatch(entry, remaining);
        if (outcome.kind !== "settled")
          return {
            kind: "nested_batch",
            results: [...results],
            parked: { outcome, remainingCalls: remaining },
          };
      }
      return {
        kind: "nested_batch",
        results: [...results],
        ...(signal.aborted ? { wrapperError: "Batch execution stopped." } : {}),
      };
    },
    invokeNestedToolWithPark: legacy,
    invokeNestedTool: async (name,args) => nestedSettlement(await legacy(name,args),name),
  };
  function track<T>(start: () => Promise<T>): Promise<T> {
    if (closed) throw new Error("The wrapper has already returned.");
    pendingHooks++;
    try {
      const operation = start();
      void operation.then(
        () => {
          pendingHooks--;
        },
        () => {
          pendingHooks--;
        },
      );
      return operation;
    } catch (error) {
      pendingHooks--;
      throw error;
    }
  }
  return {
    hooks: {
      runBatch: (calls: Plan) => track(() => hooks.runBatch!(calls)),
      invokeNestedTool: (name: string, args: Readonly<Record<string, unknown>>) =>
        track(() => hooks.invokeNestedTool!(name, args)),
      invokeNestedToolWithPark: (name: string, args: Readonly<Record<string, unknown>>) =>
        track(() => hooks.invokeNestedToolWithPark!(name, args)),
    },
    results,
    close() {
      closed = true;
    },
    checkReturned(outcome: string | ToolExecutionOutcome) {
      if (pendingHooks && !signal.aborted)
        throw new Error("The wrapper returned before its nested calls settled.");
      if (!parked && !signal.aborted && requested.length < priorPlan.length)
        throw new Error("The wrapper omitted recorded leaf calls.");
      if (signal.aborted && typeof outcome !== "string" && outcome.kind === "nested_batch")
        throw new Error("Batch execution stopped.");
    },
    canSettleFailure(error: unknown) {
      return (
        results.length > 0 &&
        error !== childFailure &&
        !(error instanceof BoundedToolAbortError) &&
        !(error instanceof StaleWriterEpochError) &&
        !(error instanceof JournalOperationFailure)
      );
    },
  };
}

async function executeBoundedNow(input: BoundedExecutionInput): Promise<ToolExecutionOutcome> {
  if (input.parentAbortSignal.aborted) throw new ExecutionStartRefusedError("cancelled_before_dispatch", "cancelled", "Cancelled before tool startup.");
  const toolAbort = new AbortController();
  let abortKind: "timeout" | "peer_terminated" | "run_abort" | undefined;
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  let graceHandle: ReturnType<typeof setTimeout> | undefined;
  let execSettled = false;
  let triggerGrace!: (reason: BoundedToolAbortError) => void;

  const graceRace = new Promise<never>((_, reject) => {
    triggerGrace = (reason) => {
      if (graceHandle !== undefined) return;
      graceHandle = setTimeout(() => {
        reject(reason);
      }, NON_COOPERATIVE_ABORT_GRACE_MS);
    };
  });

  let resolveExec!: (value: ToolExecutionOutcome | string | PromiseLike<ToolExecutionOutcome | string>) => void;
  let rejectExec!: (err: unknown) => void;
  const execPromise = new Promise<ToolExecutionOutcome | string>((resolve, reject) => {
    resolveExec = resolve;
    rejectExec = reject;
  });
  const onExecOutcome: Promise<LateToolExecutionResult> = execPromise.then(
    (outcome) => {
      execSettled = true;
      return { kind: "resolved" as const, outcome };
    },
    (error) => {
      execSettled = true;
      return { kind: "rejected" as const, error };
    },
  );

  const isStillRunning = (): boolean => !execSettled;

  const onParentAbort = (): void => {
    abortKind = input.isPeerTerminating?.() === true ? "peer_terminated" : "run_abort";
    const err = new BoundedToolAbortError(
      abortKind === "peer_terminated"
        ? `Tool "${input.spec.name}" aborted due to sibling terminateAfterCall.`
        : `Tool "${input.spec.name}" aborted.`,
      abortKind,
      onExecOutcome,
      isStillRunning,
    );
    toolAbort.abort(err);
    triggerGrace(err);
  };

  input.parentAbortSignal.addEventListener("abort", onParentAbort, { once: true });
  if (input.parentAbortSignal.aborted) {
    onParentAbort();
  }

  if (input.spec.timeoutMs !== undefined && input.spec.timeoutMs > 0) {
    timeoutHandle = setTimeout(() => {
      abortKind = "timeout";
      const err = new BoundedToolAbortError(
        `Tool "${input.spec.name}" timed out after ${input.spec.timeoutMs}ms.`,
        "timeout",
        onExecOutcome,
        isStillRunning,
      );
      toolAbort.abort(err);
      triggerGrace(err);
    }, input.spec.timeoutMs);
  }

  let parentReturned = false;
  let childAbort: AbortController | undefined;
  let linkedSignal: AbortSignal | undefined;
  const childSignal = (): AbortSignal => {
    if (parentReturned) throw new Error("The parent invocation has ended.");
    if (!linkedSignal) {
      childAbort = new AbortController();
      linkedSignal = AbortSignal.any([toolAbort.signal, childAbort.signal]);
    }
    return linkedSignal;
  };
  const batch =
    input.isMetaBatchWrapper && input.invokeNestedToolWithPark
      ? createBatchScope(input, toolAbort.signal, childSignal)
      : undefined;
  const closeChildren = () => {
    if (parentReturned) return;
    parentReturned = true;
    batch?.close();
    childAbort?.abort(new DOMException("Parent invocation ended.", "AbortError"));
  };
  input.onAboutToInvoke?.();

  try {
    const invoked = input.spec.execute(input.args, {
      runId: input.runId,
      callKey: input.callKey,
      writerEpoch: input.writerEpoch,
      dispatchPermit: input.dispatchPermit,
      effectIdempotencyKey: input.effectIdempotencyKey,
      abortSignal: toolAbort.signal,
      ...(input.spillPort ? { spillPort: input.spillPort } : {}),
      ...(input.expectedResourceVersion !== undefined
        ? { expectedResourceVersion: input.expectedResourceVersion }
        : {}),
      emitProgress: (delta) => input.onToolProgress?.(input.callKey, delta),
      ...(batch ? batch.hooks : {
        ...(input.invokeNestedToolWithPark ? {
          invokeNestedToolWithPark: (name:string,args:Readonly<Record<string,unknown>>) =>
            input.invokeNestedToolWithPark!(name,args,childSignal(),0,[],[]),
          invokeNestedTool: async (name:string,args:Readonly<Record<string,unknown>>) =>
            nestedSettlement(await input.invokeNestedToolWithPark!(name,args,childSignal(),0,[],[]),name),
        } : input.invokeNestedTool ? {
          invokeNestedTool:(name:string,args:Readonly<Record<string,unknown>>) => input.invokeNestedTool!(name,args,childSignal()),
        } : {}),
      }),
    });
    if (
      (batch || input.invokeNestedTool || input.invokeNestedToolWithPark) &&
      invoked &&
      typeof invoked === "object" &&
      "then" in invoked
    ) {
      resolveExec(Promise.resolve(invoked).finally(closeChildren));
    } else {
      closeChildren();
      resolveExec(invoked);
    }
  } catch (syncErr) {
    closeChildren();
    rejectExec(syncErr);
  }

  let rawOutcome: ToolExecutionOutcome | string;
  try {
    rawOutcome = await Promise.race([execPromise, graceRace]);
    batch?.checkReturned(rawOutcome);
  } catch (err) {
    if (!(err instanceof BoundedToolAbortError)) {
      execSettled = true;
    }
    if (abortKind === "timeout" && !(err instanceof BoundedToolAbortError) && !batch?.canSettleFailure(err)) {
      throw new BoundedToolAbortError(
        `Tool "${input.spec.name}" timed out after ${input.spec.timeoutMs}ms.`,
        "timeout",
        onExecOutcome,
        isStillRunning,
        err,
      );
    }
    if (!batch || !batch.canSettleFailure(err)) throw err;
    rawOutcome = {kind:"nested_batch", results:batch.results, wrapperError:err instanceof Error ? err.message : String(err)};
  } finally {
    closeChildren();
    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
    if (graceHandle !== undefined) clearTimeout(graceHandle);
    input.parentAbortSignal.removeEventListener("abort", onParentAbort);
  }

  const normalized: ToolExecutionOutcome =
    typeof rawOutcome === "string"
      ? { kind: "completed", content: rawOutcome, isError: false }
      : rawOutcome;

  if (normalized.kind === "nested_batch" && !input.isMetaBatchWrapper) {
    throw new Error(`Tool "${input.spec.name}" returned a nested batch without wrapper authority.`);
  }
  if (normalized.kind === "completed" && !input.isMetaBatchWrapper) {
    return enforceToolMaxOutputBytes(input.spec, normalized, input.spillPort);
  }
  return normalized;
}

export function extractSettlementText(settlement: ToolSettlementItem): string {
  return settlement.content
    .map((p) => (p.type === "text" ? p.text : `[media:${p.media.mediaId}]`))
    .join("\n");
}

export function toNestedBatchItemResult(
  name: string,
  settlement: ToolSettlementItem,
): NestedBatchItemResult {
  return {
    name,
    status: settlement.status,
    output: extractSettlementText(settlement),
    ...(settlement.notStartedReason ? { notStartedReason: settlement.notStartedReason } : {}),
  };
}

export function applyUncertainOverridesToBatchResults(
  results: readonly NestedBatchItemResult[],
  uncertainOverrides?: ReadonlyMap<number, string>,
): readonly NestedBatchItemResult[] {
  if (!uncertainOverrides || uncertainOverrides.size === 0) {
    return results;
  }
  let changed = false;
  const next = results.map((item, idx) => {
    const reason = uncertainOverrides.get(idx);
    if (reason !== undefined && item.status === "ok") {
      changed = true;
      return {
        ...item,
        status: "uncertain",
        output: reason,
      };
    }
    return item;
  });
  return changed ? next : results;
}

export function summarizeNestedBatchResults(results: readonly NestedBatchItemResult[], wrapperError?: string): {
  readonly hasUncertain: boolean;
  readonly hasError: boolean;
  readonly content: readonly InputPart[];
} {
  const hasUncertain = results.some((r) => r.status === "uncertain");
  const hasError = results.some(
    (r) =>
      r.status === "error" ||
      r.status === "denied" ||
      (r.status === "cancelled" && r.notStartedReason !== "terminated_by_peer_call"),
  );
  return {
    hasUncertain,
    hasError,
    content: [{ type: "text", text: JSON.stringify({ results, ...(wrapperError !== undefined ? {error:wrapperError} : {}) }) }],
  };
}

export function buildNestedBatchWrapperSettlement(input: {
  readonly seq: number;
  readonly callKey: string;
  readonly providerCallId: string;
  readonly batchToolName: string;
  readonly results: readonly NestedBatchItemResult[];
  readonly wrapperTerminateAfterCall?: boolean;
  readonly leafTriggeredTerminate?: boolean;
  readonly leafTerminateFailed?: boolean;
  readonly forceFailedStatus?: boolean;
  readonly wrapperError?: string;
}): {
  readonly settlement: ToolSettlementItem;
  readonly terminateTriggered: boolean;
  readonly terminateFailed: boolean;
} {
  const { hasUncertain, hasError, content } = summarizeNestedBatchResults(input.results,input.wrapperError);
  const isErr = input.forceFailedStatus === true || input.wrapperError !== undefined || hasUncertain || hasError;
  const terminateTriggered =
    input.wrapperTerminateAfterCall === true || input.leafTriggeredTerminate === true;
  const terminateFailed =
    terminateTriggered &&
    (input.leafTerminateFailed === true ||
      (input.wrapperTerminateAfterCall === true && isErr));

  return {
    terminateTriggered,
    terminateFailed,
    settlement: {
      kind: "tool_settlement",
      seq: input.seq,
      callKey: input.callKey,
      providerCallId: input.providerCallId,
      toolName: input.batchToolName,
      status: hasUncertain ? "uncertain" : isErr ? "error" : "ok",
      isMetaWrapper: true,
      ...(terminateTriggered
        ? {
            triggeredTerminateAfterCall: true,
            ...(terminateFailed ? { terminateCallFailed: true } : {}),
          }
        : {}),
      content,
      isError: isErr,
    },
  };
}
