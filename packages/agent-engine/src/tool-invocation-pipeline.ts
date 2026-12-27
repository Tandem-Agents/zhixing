import { JOB_QUERY_LIMIT_MS, type JobInspector } from "./job-actions.js";
import { resourceKeysWithin } from "./resource-lock.js";
import { requiresClosedTurn } from "./attempt-actions.js";
import { beginAtAuthority, dispatchStop, type DispatchFence, type PendingControl, refusal, startBlock } from "./start-admission.js";
import { racePromiseWithAbortSignal, readWhileActive } from "./stream-consumer.js";
import { boundedSpillPort, finishToolOutput, prepareToolOutput } from "./tool-output.js";
import { deepCloneAndFreeze, isEffectWriter, JournalOperationFailure, sameEffect } from "./journal-state-reducer.js";
import { activeToolTimeout, assertToolCapacity, isRunLimit, scheduleDeadline, NON_COOPERATIVE_ABORT_GRACE_MS } from "./run-limits.js";
import crypto from "node:crypto";
import {
  type AdmitStart,
  toolOperation,
  ExecutionStartRefusedError,
  StaleWriterEpochError,
  type ApprovalTicketSpec,
  type FactEvent,
  type JournalRecord, type JournalDispatchState, type ReconcileResult,
  type ArtifactSpillPort,
  type EngineToolSpec,
  type DurableParkedExternalJobRecord,
  type ForegroundPort,
  type FrozenStepToolSnapshot,
  type NestedBatchItemResult,
  type NestedToolInvocationOutcome,
  type NormalizedResourceKey,
  type PolicyAuthorizationContext,
  type PolicyDecision,
  type PolicyGate,
  type ToolDelegateOutcome,
  type ToolEffectClass,
  type ToolExecutionOutcome,
  type ToolExecutionRuntimeContext,
  type ToolSettlementItem,
  type UnconfirmedEffectRecord,
} from "./contracts.js";
import {
  canonicalJsonStringify,
  normalizeJsonSchemaDeterministically,
  validateToolArgsObject,
} from "./schema-validator.js";
import {
  BoundedToolAbortError,
  committedOutcome, completedFields, effectOutcomeOf, normalizeExecution, type WriterUpdate,
  type LateToolExecutionResult, type RunWriterLivenessGuard,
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

/** Freeze the effective claim. A resolver, even one returning no keys, requires local exclusion. */
function operationRules(spec: EngineToolSpec) {
  const rules = spec.operations;
  if (!rules?.ownerSerialized || (!spec.resolveResources && spec.conflictDomain && spec.conflictDomain !== "*")) return rules;
  const { ownerSerialized: _ignored, ...local } = rules;
  return local;
}

export function ownerSerializes(spec: EngineToolSpec, args?: Readonly<Record<string, unknown>>) {
  return toolOperation({ operations: operationRules(spec) }, args).ownerSerialized;
}

export function toolDeclaration(t: EngineToolSpec) {
  const operations = operationRules(t);
  return {
    name: t.name,
    description: t.description ?? "",
    version: t.version ?? "",
    effectClass: t.effectClass ?? "external",
    ...(operations && { operations }),
    conflictDomain: t.conflictDomain ?? "*",
    durabilityRequirement: t.durabilityRequirement ?? "memory_ok",
    executionMode: t.executionMode ?? "inline",
    ...(t.projectForegroundResult ? { projectsForegroundResult: true } : {}),
    ...(t.foregroundSystemPrompt !== undefined && { foregroundPromptDigest: sha256Hex(t.foregroundSystemPrompt) }),
    deferLoading: t.deferLoading === true,
    maxOutputBytes: t.maxOutputBytes ?? null,
    timeoutMs: t.timeoutMs ?? null,
    schema: normalizeJsonSchemaDeterministically(t.schema),
    supportsIdempotentReplay: t.supportsIdempotentReplay === true,
    supportsCasPrecondition: t.supportsCasPrecondition === true,
    isBatchWrapper: t.isBatchWrapper === true,
  };
}

export function computeFrozenToolSnapshot(
  spec: EngineToolSpec,
  opts?: { readonly isMetaTool?: boolean; readonly isMetaWrapper?: boolean },
): FrozenStepToolSnapshot {
  const binding = toolDeclaration(spec);
  return {
    ...(spec.version !== undefined && { version: spec.version }),
    effectClass: binding.effectClass,
    ...(binding.operations && { operations: binding.operations }),
    conflictDomain: binding.conflictDomain,
    ...(binding.executionMode === "foreground" && { foreground: true }),
    ...(binding.executionMode === "background_job" && { backgroundJob: true }),
    ...(binding.durabilityRequirement === "durable_journal_required" && { requiresDurability: true }),
    ...(binding.supportsIdempotentReplay && { supportsIdempotentReplay: true }),
    ...(binding.supportsCasPrecondition && { supportsCasPrecondition: true }),
    ...(binding.projectsForegroundResult && { projectsForegroundResult: true }),
    ...(binding.foregroundPromptDigest && { foregroundPromptDigest: binding.foregroundPromptDigest }),
    schemaDigest: sha256Hex(canonicalJsonStringify(binding.schema)),
    ...(binding.maxOutputBytes !== null && { maxOutputBytes: binding.maxOutputBytes }),
    ...(binding.timeoutMs !== null && { timeoutMs: binding.timeoutMs }),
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
  readonly changedBinding?: boolean;
  readonly frozenSnapshot?: FrozenStepToolSnapshot;
  readonly activeStepToolSnapshots?: Readonly<Record<string, FrozenStepToolSnapshot>>;
  readonly expectedVersion?: string;
  readonly expectedEffectClass?: ToolEffectClass;
  readonly args?: Readonly<Record<string, unknown>>;
  readonly isNested?: boolean;
  readonly expectMetaWrapper?: boolean;
  readonly metaToolNames?: ReadonlySet<string>;
  readonly metaBatchWrapperNames?: ReadonlySet<string>;
}): LiveToolIntegrityCheckResult {
  const { toolName, spec, activeStepToolSnapshots, expectedVersion, expectedEffectClass,
    isNested, expectMetaWrapper = false, metaToolNames, metaBatchWrapperNames } = input;
  const frozen = input.frozenSnapshot ?? (activeStepToolSnapshots && Object.hasOwn(activeStepToolSnapshots, toolName)
    ? activeStepToolSnapshots[toolName] : undefined);
  const removed = (text: string, status: "error" | "denied"): LiveToolIntegrityCheckResult =>
    ({ ok: false, status, notStartedReason: "tool_removed", text });
  const changed = (text: string): LiveToolIntegrityCheckResult =>
    ({ ok: false, status: "denied", notStartedReason: "tool_changed", text });

  if ((activeStepToolSnapshots !== undefined && (!frozen || isNested && frozen.isMetaTool)) ||
      (isNested && metaToolNames?.has(toolName)))
    return removed(isNested ? `Unknown or unavailable nested tool "${toolName}".` : `Unknown tool "${toolName}".`, "error");
  if (!spec) return input.changedBinding ? changed(`The implementation of "${toolName}" does not match the recorded catalog.`) : removed(`Tool "${toolName}" is not registered on this engine.`, "denied");

  const wrapper = metaBatchWrapperNames?.has(toolName) ?? spec.isBatchWrapper === true;
  if (expectMetaWrapper && !wrapper) return changed(`Tool "${toolName}" changed identity and is no longer a meta batch wrapper; refused pre-dispatch.`);
  if (frozen) {
    const live = computeFrozenToolSnapshot(spec, {
      isMetaTool: expectMetaWrapper ? !!frozen.isMetaTool : metaToolNames?.has(toolName),
      isMetaWrapper: wrapper,
    });
    if (canonicalJsonStringify(live) !== canonicalJsonStringify(frozen)) return changed(`Tool "${toolName}" definition changed from frozen step declaration; refused pre-dispatch.`);
  } else {
    if (!expectMetaWrapper && wrapper) return changed(`Tool "${toolName}" changed identity to a meta batch wrapper; refused pre-dispatch.`);
    if (expectedVersion !== undefined && spec.version !== expectedVersion)
      return changed(`Tool "${toolName}" version changed (expected "${expectedVersion}", actual "${spec.version ?? "unversioned"}"); refused pre-dispatch.`);
    if (expectedEffectClass !== undefined && toolOperation(spec, input.args).effectClass !== expectedEffectClass)
      return changed(`Tool "${toolName}" effectClass changed before execution.`);
  }
  return { ok: true, spec };
}

function domainBarrier(domain: string) {
  return ["domain:" + domain + ":*"];
}

function resolveToolTargetResources(
  spec: EngineToolSpec, args: Readonly<Record<string, unknown>>, domain: string,
) {
  if (!spec.resolveResources) return domainBarrier(domain);
  const keys = spec.resolveResources(args);
  const normalize = (values: readonly NormalizedResourceKey[]) =>
    values.length === 1 ? [values[0]!] : values.length ? [...new Set(values)].sort() : domainBarrier(domain);
  return Array.isArray(keys) ? normalize(keys) : Promise.resolve(keys).then(normalize);
}

/** A conservative domain is enough to refuse a call. Reads recheck under lock.
 * A failed write lookup cannot authorize an approval, intent or effect. */
export function locateToolTarget(
  spec: EngineToolSpec, args: Readonly<Record<string, unknown>>, domain: string,
) {
  const found = (targetResources: readonly NormalizedResourceKey[]) => ({ targetResources, targetError: undefined });
  const failed = (error: unknown) => ({
    targetResources: domainBarrier(domain), targetError: error instanceof Error ? error : new Error(String(error)),
  });
  try {
    const current = resolveToolTargetResources(spec, args, domain);
    return current instanceof Promise ? current.then(found, failed) : found(current);
  } catch (error) { return failed(error); }
}

function verifyLockedTarget(
  spec: EngineToolSpec, args: Readonly<Record<string, unknown>>, domain: string, authorized: readonly NormalizedResourceKey[],
) {
  const verify = (current: readonly NormalizedResourceKey[]) => {
    if (!sameNormalizedResourceKeySet(authorized, current))
      throw new ExecutionStartRefusedError("resource_identity_changed", "denied", "The locked target no longer matches the authorized invocation.");
    return current;
  };
  const current = resolveToolTargetResources(spec, args, domain);
  return current instanceof Promise ? current.then(verify) : verify(current);
}

export function sameNormalizedResourceKeySet(
  a: readonly NormalizedResourceKey[],
  b: readonly NormalizedResourceKey[],
): boolean {
  if (a.length === 1 && b.length === 1) return a[0] === b[0];
  const keys = new Set(a);
  for (const key of new Set(b)) if (!keys.delete(key)) return false;
  return !keys.size;
}

/** A job number belongs to its original implementation. Rebinding a catalog
 * can remove this lookup, but cannot redirect it or grant replay authority. */
export function originalTool(
  spec: EngineToolSpec | undefined, intent: Readonly<JournalDispatchState>, frozen?: FrozenStepToolSnapshot,
) {
  if (!spec || spec.name !== intent.toolName || toolOperation(spec, intent.args).effectClass !== intent.effectClass ||
      spec.version !== (intent.toolVersion ?? frozen?.version) ||
      (spec.conflictDomain ?? "*") !== intent.conflictDomain || ownerSerializes(spec, intent.args) !== !!intent.ownerSerialized) return;
  if (frozen && (computeFrozenToolSnapshot(spec).schemaDigest !== frozen.schemaDigest ||
      canonicalJsonStringify(operationRules(spec) ?? null) !== canonicalJsonStringify(frozen.operations ?? null))) return;
  return spec;
}

/** Hot and recovered jobs consult the same issued address. A notification
 * received while querying has priority. Once displaced or timed out, this
 * reader can hand on proof, but cannot decide the historical outcome. */
export async function queryEffect(
  candidate: EngineToolSpec | undefined, intent: Readonly<JournalDispatchState>, guard: RunWriterLivenessGuard,
  options: { frozen?: FrozenStepToolSnapshot; until?: number; inspect?: JobInspector; readReceipt?: import("./contracts.js").ReadEffectReceipt },
) {
  const { callKey, jobId, acceptedJob, targetResources, args } = intent;
  const unknown: ReconcileResult = { state: "unknown" };
  const until = options.until ?? Date.now() + JOB_QUERY_LIMIT_MS;
  const late = (answer: ReconcileResult) => {
    const id = jobId ?? answer.jobId;
    if (id !== undefined && answer.state === "running" && answer.controlHandle &&
        !answer.writerStopped && intent.dispatchPermit && options.inspect) {
      void guard.finishLateJob({
        kind: "accepted", jobId: id, ownerEpoch: intent.writerEpoch, controlHandle: answer.controlHandle,
        targetResources: acceptedJob?.targetResources ?? targetResources,
        deadlineMs: acceptedJob?.deadlineMs ?? answer.deadlineMs ?? until,
        finalCommitEpochFenced: answer.finalCommitEpochFenced,
      }, { callKey, dispatchPermit: intent.dispatchPermit, inspectJob: options.inspect }).catch(() => undefined);
    } else void guard.relayProof(answer.state === "committed" || answer.state === "running"
      ? { ...intent, jobId: id } : intent, answer,
      answer.state === "committed" ? committedOutcome(intent.toolName, answer.outcome) : undefined);
  };
  const accept = (answer: ReconcileResult) => {
    if (jobId !== undefined && answer.jobId !== undefined && answer.jobId !== jobId) return unknown;
    if (!sameEffect(intent, answer.outcome)) return unknown;
    if (Date.now() < until) return answer;
    late(answer);
    return unknown;
  };
  const read = async (): Promise<ReconcileResult> => {
    if (jobId !== undefined && acceptedJob && !candidate?.reconcile) return { state: "running", jobId };
    const spec = originalTool(candidate, intent, options.frozen);
    if (Date.now() >= until) return unknown;
    if (!spec?.reconcile) {
      if (jobId !== undefined || !options.readReceipt || !intent.dispatchPermit) return unknown;
      const { toolName, effectClass, conflictDomain, effectIdempotencyKey, dispatchPermit, writerEpoch } = intent;
      const receipt = await options.readReceipt({ callKey, toolName, effectClass, conflictDomain, effectIdempotencyKey, dispatchPermit, writerEpoch });
      // This authority can confirm an effect or a stop. It cannot authorize
      // a first write, redirect execution to another job or transfer control.
      if (receipt.state === "committed") return accept(receipt);
      return accept({ state: "unknown", outcome: receipt.outcome,
        writerStopped: receipt.writerStopped, finalCommitEpochFenced: receipt.finalCommitEpochFenced });
    }
    // Call keys survive a change to the target itself. Job numbers do not.
    if (jobId !== undefined) {
      if (acceptedJob && (acceptedJob.ownerEpoch !== intent.writerEpoch ||
          !resourceKeysWithin(targetResources, acceptedJob.targetResources))) return unknown;
      if (spec.resolveResources && !args) return unknown;
      const current = await resolveToolTargetResources(spec, args ?? {}, intent.conflictDomain);
      if (Date.now() >= until || !sameNormalizedResourceKeySet(current, targetResources)) return unknown;
    }
    return accept(await (jobId !== undefined || intent.executionMode === "background_job" || !args
      ? spec.reconcile(jobId ?? callKey)
      : spec.reconcile(callKey, deepCloneAndFreeze(args))));
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const result = await Promise.race([
    read().catch(() => unknown),
    new Promise<ReconcileResult>(resolve => { timer = setTimeout(() => resolve(unknown), Math.max(0, until - Date.now())); }),
  ]).finally(() => clearTimeout(timer));
  const discovered = jobId ?? (result.state === "running" || result.state === "committed" ? result.jobId : undefined);
  if (discovered !== undefined && options.inspect) {
    try {
      const latest = await options.inspect(callKey, discovered);
      if (latest.kind === "receipt") return {
        receipt: latest, result: {
          state: "committed" as const, jobId: discovered, outcome: latest.outcome,
          writerStopped: latest.writerStopped || result.writerStopped, finalCommitEpochFenced: result.finalCommitEpochFenced,
        } satisfies ReconcileResult,
      };
    } catch (error) {
      late(result);
      throw error;
    }
  }
  return { result };
}

/** Resolve the last race between an accepted completion and interruption.
 * Re-read only the receipt on conflict, never repeat a query or a stop. */
export async function finishInterruptedJob(
  guard: RunWriterLivenessGuard, owner: Parameters<RunWriterLivenessGuard["publish"]>[0],
  inspect: JobInspector, draft: ToolSettlementItem, writer: WriterUpdate & { jobId: string },
  output: Pick<Parameters<typeof finishToolOutput>[1], "limit" | "port" | "deadline" | "signal" | "attach">,
) {
  const { snapshot } = prepareToolOutput(draft, output.limit);
  const receipt = await guard.publish(owner,
    { ...writer, settledSnapshot: snapshot, effectOutcome: "uncertain" as const }, inspect.commitMissing);
  const stopped = writer.writerLiveness === "terminated_verified" || receipt?.writerStopped === true;
  if (!receipt) return { settlement: snapshot, stopped };
  const { kind, seq, callKey, providerCallId, toolName, nested } = draft;
  const known = applyCallTerminateBinding({
    kind, seq, callKey, providerCallId, toolName, ...(nested && { nested }), ...completedFields(receipt.outcome),
  }, !!draft.triggeredTerminateAfterCall);
  const settlement = await finishToolOutput(known, {
    ...output,
    persist: settledSnapshot => guard.publish(owner, {
      ...writer, settledSnapshot, effectOutcome: effectOutcomeOf(settledSnapshot),
      writerLiveness: stopped ? "terminated_verified" : "alive",
    }, receipt.commit),
  });
  return { settlement, stopped };
}

function approvalDeadline(ticket?: ApprovalTicketSpec) {
  return ticket && ticket.deadlineMs > 0 && Number.isFinite(ticket.deadlineMs) ? ticket.deadlineMs : undefined;
}

export function isApprovalTicketExpired(ticket: ApprovalTicketSpec | undefined, nowMs = Date.now()) {
  const deadline = approvalDeadline(ticket);
  return deadline !== undefined && nowMs >= deadline;
}

/** An inspector promises to identify the version, including a missing file.
 * An unavailable version is not an unconditional approval. */
async function inspectedVersion(spec: EngineToolSpec, args: Readonly<Record<string, unknown>>) {
  try {
    const value = await spec.inspectResourceVersion?.(args);
    if (value === null || (typeof value === "string" && value.length)) return value;
  } catch { /* An unreadable target cannot be approved. */ }
}

const unreadableVersion = {
  ok: false, status: "denied", notStartedReason: "resource_version_changed",
  text: "Could not verify the target version required for this approval.",
} as const;

export type EffectiveApproval = ApprovalTicketSpec & { readonly automatic?: true };

function snapshotTicket(proposal: ApprovalTicketSpec): ApprovalTicketSpec {
  // A policy may return a structural superset. Never publish live request capabilities.
  const { requestedAtMs, toolName, toolVersion, targetResources, effectClass, expectedResourceVersion, argsDigest } = proposal;
  return {
    ...approvalIdentity(proposal), toolName, targetResources: [...targetResources], effectClass, argsDigest,
    ...(requestedAtMs !== undefined && { requestedAtMs }), ...(toolVersion !== undefined && { toolVersion }),
    ...(expectedResourceVersion !== undefined && { expectedResourceVersion }),
  };
}

export function bindInspectedResourceVersionToTicket(
  spec: EngineToolSpec, args: Readonly<Record<string, unknown>>, proposal: ApprovalTicketSpec,
): Promise<ApprovalTicketSpec | typeof unreadableVersion> {
  return bindVersion(spec, args, snapshotTicket(proposal));
}

async function bindVersion(
  spec: EngineToolSpec, args: Readonly<Record<string, unknown>>, ticket: EffectiveApproval,
) {
  if (ticket.expectedResourceVersion !== undefined || !spec.inspectResourceVersion) return ticket;
  const version = await inspectedVersion(spec, args);
  if (version === null) return ticket;
  return version ? { ...ticket, expectedResourceVersion: version } : unreadableVersion;
}

function tightenEffectiveApprovalTicket(
  approved: ApprovalTicketSpec,
  fresh?: ApprovalTicketSpec,
): ApprovalTicketSpec {
  if (!fresh) return approved;
  const effectiveDeadlineMs = (approvalDeadline(fresh) ?? Infinity) < (approvalDeadline(approved) ?? Infinity)
    ? fresh.deadlineMs : approved.deadlineMs;
  const effectiveVersion = fresh.expectedResourceVersion ?? approved.expectedResourceVersion;
  if (effectiveDeadlineMs === approved.deadlineMs && effectiveVersion === approved.expectedResourceVersion) return approved;
  return {
    ...approved,
    deadlineMs: effectiveDeadlineMs,
    ...(effectiveVersion !== undefined ? { expectedResourceVersion: effectiveVersion } : {}),
  };
}

function isApprovalTicketCoveringFreshTicket(
  approved: ApprovalTicketSpec,
  fresh: ApprovalTicketSpec,
  isDurableJournal: boolean,
  nowMs = Date.now(),
): boolean {
  return !isApprovalTicketExpired(approved, nowMs) && !isApprovalTicketExpired(fresh, nowMs) &&
    (isDurableJournal || fresh.requiresCrossRestartDurability === false) && coversApprovalScope(approved, fresh);
}

export function coversApprovalScope(approved: ApprovalTicketSpec, fresh: ApprovalTicketSpec): boolean {
  return fresh.toolName === approved.toolName && fresh.effectClass === approved.effectClass &&
    fresh.argsDigest === approved.argsDigest && (fresh.subject === undefined || fresh.subject === approved.subject) &&
    (fresh.toolVersion === undefined || fresh.toolVersion === approved.toolVersion) &&
    (fresh.expectedResourceVersion === undefined || fresh.expectedResourceVersion === approved.expectedResourceVersion) &&
    sameNormalizedResourceKeySet(approved.targetResources, fresh.targetResources);
}

// One effect must satisfy both decisions. Concurrent authorities must also
// agree on the request ID. A later check may renew an ID, never widen scope.
function commonApproval(a: EffectiveApproval, b: ApprovalTicketSpec): EffectiveApproval | undefined {
  const ticket = {
    ...tightenEffectiveApprovalTicket(a, b),
    subject: a.subject ?? b.subject,
    toolVersion: a.toolVersion ?? b.toolVersion,
    requiresCrossRestartDurability: a.requiresCrossRestartDurability !== false || b.requiresCrossRestartDurability !== false,
  };
  return coversApprovalScope(ticket, a) && coversApprovalScope(ticket, b) ? ticket : undefined;
}

function profileGrant(
  previous: EffectiveApproval | undefined, fresh: ApprovalTicketSpec,
  context: Pick<PolicyAuthorizationContext, "toolName" | "toolVersion" | "effectClass" | "targetResources" | "argsDigest" | "expectedResourceVersion">,
  now: number,
) {
  if (isApprovalTicketExpired(fresh, now)) return startBlock("approval_expired");
  const ticket = previous ? commonApproval(previous, fresh) : { ...snapshotTicket(fresh), automatic: true as const };
  if (!ticket || !coversApprovalScope({ ...ticket, ...context,
    expectedResourceVersion: context.expectedResourceVersion ?? ticket.expectedResourceVersion }, ticket)) {
    return { blocked: true, status: "denied", notStartedReason: "reauthorization_requires_approval",
      text: "The profile approval does not cover this invocation." } as const;
  }
  return context.expectedResourceVersion !== undefined && ticket.expectedResourceVersion === undefined
    ? { ...ticket, expectedResourceVersion: context.expectedResourceVersion } : ticket;
}

// Only the leaf that repeats authorize() can mark an approval as reusable.
// Wrappers may implement reauthorizeOnAcquire even when their leaves do not.
export const repeatedAuthorization = Symbol("repeatedAuthorization");
// A jointly requested ticket can be narrowed, but its human approver cannot be waived.
export const inheritedApproval = Symbol("inheritedApproval");
// A recheck covers only the decision methods it was composed with.
export const composedPolicy = Symbol("composedPolicy");

export function composed(gate: PolicyGate) {
  return { ...gate, [composedPolicy]: gate };
}

export async function recheckPolicy(
  gate: PolicyGate & { [composedPolicy]?: PolicyGate },
  ctx: PolicyAuthorizationContext & { readonly approvedRequestId?: string },
): Promise<PolicyDecision> {
  const original = gate[composedPolicy];
  if (gate.reauthorizeOnAcquire && original?.authorize === gate.authorize &&
      original.reauthorizeOnAcquire === gate.reauthorizeOnAcquire) return gate.reauthorizeOnAcquire(ctx);
  const { approvedRequestId: _id, ...authorization } = ctx;
  const current = await gate.authorize(authorization);
  if (current.decision === "deny") return current;
  const grant = current.decision === "require_approval" ? { ...current, [repeatedAuthorization]: true } : current;
  if (!gate.reauthorizeOnAcquire) return grant;
  // The acquire hook can narrow a current grant. It cannot replace an
  // approval, even on a resumed call with a ticket issued by a prior port.
  const acquired = await gate.reauthorizeOnAcquire(ctx);
  return intersectPolicyDecisions(grant, acquired, acquired.policyRev);
}

export function intersectPolicyDecisions(
  parent: PolicyDecision,
  child: PolicyDecision,
  policyRev: string,
): PolicyDecision {
  if (parent.decision === "deny") return parent;
  if (child.decision === "deny") return child;
  const binding = parent.terminateAfterCall || child.terminateAfterCall ? { terminateAfterCall: true } : {};
  const a = parent.decision === "allow" ? parent.autoApproved : parent.ticket;
  const b = child.decision === "allow" ? child.autoApproved : child.ticket;
  if (!a && parent.decision === "allow") return { ...child, policyRev, ...binding };
  if (!b && child.decision === "allow") return { ...parent, policyRev, ...binding };

  // A single receipt can settle only one jointly requested approval. Different
  // checks of that same request may narrow its lifetime or add a precondition.
  const ticket = a && b && a.requestId === b.requestId && commonApproval(a, b);
  if (!ticket) {
    return { decision: "deny", policyRev, reason: "The policies require distinct approvals." };
  }
  const request = parent.decision === "allow" ||
    (child.decision === "require_approval" && repeatedAuthorization in parent) ? child : parent;
  if (request.decision === "allow") return { decision: "allow", policyRev, autoApproved: ticket, ...binding };
  const human = inheritedApproval in parent || inheritedApproval in child;
  return { ...request, ticket, policyRev, ...binding, ...(human && { [inheritedApproval]: true }) };
}

export type PostAcquirePolicyEvaluation =
  | {
      readonly ok: true;
      readonly terminateAfterCall: boolean;
      readonly expectedResourceVersion?: string;
      readonly effectiveApprovalTicket?: EffectiveApproval;
    }

  | {
      readonly ok: false;
      readonly kind: "denied";
      readonly status: "denied" | "cancelled";
      readonly firstApproval?: { ticket: ApprovalTicketSpec; terminateAfterCall: boolean };
      readonly notStartedReason:
        | "policy_gate_error"
        | "policy_denied"
        | "policy_denied_on_acquire"
        | "reauthorization_requires_approval"
        | "approval_expired";
      readonly text: string;
    };

export async function evaluatePostAcquirePolicy(input: Omit<PolicyAuthorizationContext, "modelCharges"> & {
  readonly approvedTicket?: EffectiveApproval;
  readonly isDurableJournal: boolean;
  readonly getNowMs?: () => number;

  readonly priorTerminateAfterCall: boolean;
  readonly policyGate: PolicyGate;
}): Promise<PostAcquirePolicyEvaluation> {
  const { policyGate, priorTerminateAfterCall, isDurableJournal, getNowMs = Date.now,
    approvedTicket, ...ctx } = input;
  const expired = () => ({ ok: false, kind: "denied", ...startBlock("approval_expired") } as const);
  if (isApprovalTicketExpired(approvedTicket, getNowMs())) return expired();
  if (approvedTicket && !coversApprovalScope({ ...approvedTicket, ...ctx }, approvedTicket)) {
    return {
      ok: false, kind: "denied", status: "denied", notStartedReason: "reauthorization_requires_approval",
      text: "The approval does not cover the invocation to be dispatched.",
    };
  }
  let decision: PolicyDecision;
  try {
    decision = await recheckPolicy(policyGate, approvedTicket && !approvedTicket.automatic
      ? { ...ctx, approvedRequestId: approvedTicket.requestId } : ctx);
  } catch (err) {
    return {
      ok: false, kind: "denied", status: "denied", notStartedReason: "policy_gate_error",
      text: `Policy reauthorization error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (decision.decision === "deny") {
    return {
      ok: false, kind: "denied", status: "denied", notStartedReason: "policy_denied_on_acquire",
      text: `Permission denied on acquire: ${decision.reason}`,
    };
  }
  const now = getNowMs();
  if (isApprovalTicketExpired(approvedTicket, now)) return expired();
  const terminateAfterCall = input.effectClass !== "pure_read" && (priorTerminateAfterCall || decision.terminateAfterCall === true);
  let ticket = approvedTicket;
  if (decision.decision === "allow" && decision.autoApproved) {
    const bound = profileGrant(ticket, decision.autoApproved, ctx, now);
    if ("blocked" in bound) return { ok: false, kind: "denied", ...bound };
    ticket = bound;
  } else if (decision.decision === "require_approval") {
    // A first request can leave the lock for approval. An existing approval cannot authorize a different ticket.
    if (!ticket || ticket.automatic || !(repeatedAuthorization in decision) ||
        !isApprovalTicketCoveringFreshTicket(ticket, decision.ticket, isDurableJournal, now)) {
      const first = !ticket ? decision.ticket : ticket.automatic ? commonApproval(decision.ticket, ticket) : undefined;
      return {
        ok: false, kind: "denied", status: "denied", notStartedReason: "reauthorization_requires_approval",
        ...(first && { firstApproval: { ticket: first, terminateAfterCall } }),
        text: `Reauthorization on acquire requires fresh approval (${decision.ticket.requestId}).`,
      };
    }
    ticket = tightenEffectiveApprovalTicket(ticket, decision.ticket);
  }
  return {
    ok: true,
    terminateAfterCall,
    expectedResourceVersion: ticket?.expectedResourceVersion ?? input.expectedResourceVersion,
    effectiveApprovalTicket: ticket,
  };
}

export async function verifyExpectedResourceVersionPrecondition(
  spec: EngineToolSpec,
  effectClass: ToolEffectClass,
  args: Readonly<Record<string, unknown>>,
  expectedResourceVersion: string | undefined,
  signal: AbortSignal,
): Promise<
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly status: "denied";
      readonly notStartedReason: "resource_version_changed" | "cas_precondition_unsupported";
      readonly text: string;
    }
> {
  const version = args["expectedResourceVersion"];
  const explicit = typeof version === "string" && version.length ? version : undefined;
  if (explicit && expectedResourceVersion !== undefined && explicit !== expectedResourceVersion)
    return { ...unreadableVersion, text: "The requested target version differs from the approved version." };
  const effectiveCasPrecondition = expectedResourceVersion ?? explicit;
  if (effectiveCasPrecondition === undefined) return { ok: true };
  if (effectClass !== "pure_read") {
    const unsupported = (text: string) => ({
      ok: false, status: "denied", notStartedReason: "cas_precondition_unsupported", text,
    } as const);
    if (spec.supportsCasPrecondition !== true) return unsupported(
      `Tool "${spec.name}" lacks CAS/exclusive precondition capability for expectedResourceVersion="${effectiveCasPrecondition}"; refused before dispatch.`);
    if (spec.canEnforceCasPrecondition) {
      try {
        const cap = await spec.canEnforceCasPrecondition(args, effectiveCasPrecondition);
        if (!(typeof cap === "boolean" ? cap : cap.supported))
          return unsupported((typeof cap === "object" ? cap.reason : undefined) ??
            `Tool "${spec.name}" cannot enforce CAS/exclusive precondition expectedResourceVersion="${effectiveCasPrecondition}" for target; refused before dispatch with zero side effects.`);
      } catch (err) {
        return unsupported(`CAS capability check failed for "${spec.name}": ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  if (spec.inspectResourceVersion && !signal.aborted) {
    const liveVersion = await inspectedVersion(spec, args);
    if (!liveVersion) return unreadableVersion;
    if (liveVersion !== effectiveCasPrecondition) return {
      ...unreadableVersion, text: "Target resource version changed while awaiting approval.",
    };
  }
  return { ok: true };
}

export type StartBlock = {
  readonly blocked: true;
  readonly status: "cancelled" | "denied";
  readonly notStartedReason: string;
  readonly text: string;
};

/** Only a gate that actually composes parent decisions can attest those epochs. */
export const resolveAuthority = Symbol("resolveAuthority");
export interface AuthorityView {
  readonly gate: PolicyGate;
  readonly parents?: Readonly<Record<string, number>>;
  current(): boolean;
}

export interface ToolStartControl extends Partial<PendingControl> {
  readonly usageLimit?: import("./contracts.js").UsageLimitCode;
  readonly attemptView?: () => PolicyAuthorizationContext["attempt"];
  readonly getDeadlineAtMs?: () => number | undefined;
  readonly admitStart?: AdmitStart;
  readonly isDurableJournal: boolean;
  readonly policyGate: PolicyGate & { [resolveAuthority]?: () => AuthorityView; [composedPolicy]?: PolicyGate };
  readonly isDispatchFenced?: () => DispatchFence;
  readonly isToolRevoked?: (name: string) => boolean;
  readonly onRevocation?: (check: () => void) => () => void;
  readonly isGovernanceAuthorityMissing?: () => boolean;
  readonly isHardBudgetExceeded?: () => boolean;
  readonly getNowMs?: () => number;
  readonly getLiveToolSpec?: (name: string) => EngineToolSpec | undefined;
  readonly isTerminating?: () => boolean;
  readonly isDurabilityBlocked?: () => boolean;
  readonly mutationsLocked?: boolean;
}

interface InvocationScope {
  readonly effectClass?: ToolEffectClass;
  readonly limitApproval?: (ticket?: ApprovalTicketSpec) => void;
  readonly isMetaTool?: boolean;
  readonly isMetaBatchWrapper?: boolean;
  readonly readOnlyParent?: boolean;
  readonly ordinaryChild?: boolean;
  readonly blockedByPredecessor?: () => boolean;
}

/** These decisions can change while a start is waiting outside the execution segment. */
export function withdrawnStart(
  control: ToolStartControl, toolName: string, blockedByPredecessor?: () => boolean,
): StartBlock | undefined {
  if (control.isTerminating?.()) return {
    blocked: true, status: "cancelled", notStartedReason: "terminated_by_peer_call",
    text: "A sibling call stopped further dispatch.",
  };
  if (control.usageLimit) return startBlock(control.usageLimit);
  if (control.isDurabilityBlocked?.()) return {
    blocked: true, status: "cancelled", notStartedReason: "durability_required",
    text: "A sibling call requires a durable journal.",
  };
  if (blockedByPredecessor?.()) return {
    blocked: true, status: "cancelled", notStartedReason: "predecessor_uncertain",
    text: "Only independent reads can proceed while a preceding effect is uncertain.",
  };
  if (control.isToolRevoked?.(toolName)) return startBlock("permission_revoked");
  if (control.policyGate.denyStart && control.attemptView) {
    try {
      const attempt = control.attemptView();
      const text = attempt && control.policyGate.denyStart(toolName, attempt);
      if (text !== undefined) return { blocked: true, status: "denied", notStartedReason: "policy_denied", text };
    } catch {
      return { blocked: true, status: "denied", notStartedReason: "policy_gate_error", text: "Cannot verify current permission." };
    }
  }
}

function evaluateToolStart(
  control: ToolStartControl, spec: EngineToolSpec, signal: AbortSignal, scope: InvocationScope,
  ticket?: ApprovalTicketSpec,
): StartBlock | { readonly blocked: false } {
  const toolName = spec.name;
  const isMutation = requiresClosedTurn(scope.effectClass ?? spec.effectClass, scope.isMetaBatchWrapper);
  const withdrawn = withdrawnStart(control, toolName, scope.blockedByPredecessor);
  if (withdrawn) return withdrawn;
  if (signal.aborted && signal.reason instanceof ExecutionStartRefusedError) {
    const { reason, status, message } = signal.reason;
    return { blocked: true, status, notStartedReason: reason, text: message };
  }
  const deadline = control.getDeadlineAtMs?.();
  if (deadline !== undefined && Date.now() >= deadline) return startBlock("deadline_exceeded");
  if (scope.ordinaryChild && (spec.executionMode === "foreground" || spec.executionMode === "background_job")) return {
    blocked: true, status: "denied", notStartedReason: spec.executionMode === "foreground"
      ? "foreground_requires_declarative_batch" : "background_requires_declarative_batch",
    text: "A nested handoff requires a declared batch.",
  };
  if (isMutation && scope.readOnlyParent) return {
    blocked: true, status: "denied", notStartedReason: "read_only_parent",
    text: "A pure read cannot invoke a tool with side effects.",
  };
  if (!control.isDurableJournal &&
    (spec.executionMode === "background_job" || spec.durabilityRequirement === "durable_journal_required")) return {
    blocked: true, status: "denied", notStartedReason: "durability_required",
    text: "This tool requires a durable journal.",
  };
  const stopped = dispatchStop(control, signal);
  if (stopped) return stopped;
  if (control.isGovernanceAuthorityMissing?.()) return {
    blocked: true, status: "denied", notStartedReason: "governance_authority_missing",
    text: "Required external governance or budget authority is unavailable.",
  };
  if (!scope.isMetaTool && control.getLiveToolSpec) {
    const live = control.getLiveToolSpec(toolName);
    if (live !== spec) {
      const check = verifyLiveToolIntegrity({ toolName, spec: live, frozenSnapshot: computeFrozenToolSnapshot(spec) });
      if (!check.ok) return { blocked: true, status: "denied", notStartedReason: check.notStartedReason, text: check.text };
    }
  }
  if (ticket && isApprovalTicketExpired(ticket, control.getNowMs?.())) return startBlock("approval_expired");
  if (isMutation && control.isHardBudgetExceeded?.()) return startBlock("budget_exceeded");
  if (isMutation && control.mutationsLocked) return {
    blocked: true, status: "cancelled", notStartedReason: "truncated_before_turn_end",
    text: "The model turn has not released mutations.",
  };
  if (!control.admitStart) {
    const error = ExecutionStartRefusedError.unavailable();
    return { blocked: true, status: error.status, notStartedReason: error.reason, text: error.message };
  }
  return { blocked: false };
}

export function refusedFields(block: { status: StartBlock["status"] | "error"; notStartedReason: string; text: string }) {
  return {
    status: block.status, notStartedReason: block.notStartedReason,
    content: [{ type: "text" as const, text: block.text }], isError: isNotStartedErrorFlag(block.notStartedReason),
  };
}

type DispatchIntent = Extract<JournalRecord["entry"], { kind: "dispatch_intent" }>;
function approvalIdentity(ticket: ApprovalTicketSpec) {
  const { requestId, deadlineMs, subject, requiresCrossRestartDurability } = ticket;
  return {
    requestId, deadlineMs,
    ...(subject !== undefined ? { subject } : {}),
    ...(requiresCrossRestartDurability !== undefined ? { requiresCrossRestartDurability } : {}),
  };
}

export function dispatchApproval(ticket: EffectiveApproval): NonNullable<DispatchIntent["approval"]> {
  return { ...approvalIdentity(ticket), ...(ticket.automatic && { automatic: true }) };
}

export function sameDispatchApproval(a: DispatchIntent["approval"], b: DispatchIntent["approval"]) {
  return a?.requestId === b?.requestId && a?.deadlineMs === b?.deadlineMs && a?.subject === b?.subject &&
    a?.automatic === b?.automatic && a?.requiresCrossRestartDurability === b?.requiresCrossRestartDurability;
}

export type DispatchInfo = Omit<DispatchIntent, "kind" | "effectOutcome" | "writerLiveness" | "effectClass" | "argsDigest"> & {
  readonly writerEpoch?: number;
  readonly foregroundSnapshot?: FrozenStepToolSnapshot;
  readonly effectClass: ToolEffectClass;
  readonly argsDigest: string;
  readonly abortSignal?: AbortSignal;
  readonly shouldAbort?: () => boolean;
};

export function dispatchEntries(info: DispatchInfo, runId: string, writerEpoch: number, seq: number) {
  const { shouldAbort: _check, abortSignal: _signal, writerEpoch: _epoch, foregroundSnapshot, ...call } = info;
  const intent: DispatchIntent = {
    ...call, kind: "dispatch_intent",
    effectOutcome: info.isMetaWrapper ? "committed" : "pending",
    writerLiveness: isEffectWriter(info) ? "alive" : "terminated_verified",
  };
  const fact: FactEvent = {
    channel: "fact", runId, seq, version: 0, type: "tool_dispatched", writerEpoch,
    callKey: info.callKey, dispatchPermit: info.dispatchPermit, toolName: info.toolName,
    ...(info.isMetaWrapper ? { isMetaWrapper: true } : {}),
    providerCallId: info.providerCallId,
    ...(info.nested ? { nested: info.nested } : { args: info.args, atMs: Date.now() }),
    ...(info.foreground ? { foreground: true } : {}),
    ...(foregroundSnapshot ? { foregroundSnapshot } : {}),
    effectClass: info.effectClass, targetResources: info.targetResources, effectIdempotencyKey: info.effectIdempotencyKey,
  };
  return { intent, fact };
}

export function applyCallTerminateBinding(
  settlement: ToolSettlementItem,
  boundTerminateAfterCall: boolean,
): ToolSettlementItem {
  const callFailed = settlement.status !== "ok";
  if (!boundTerminateAfterCall || (settlement.triggeredTerminateAfterCall && (!callFailed || settlement.terminateCallFailed)))
    return settlement;
  return {
    ...settlement,
    triggeredTerminateAfterCall: true,
    ...(callFailed ? { terminateCallFailed: true } : {}),
  };
}

export interface ParentToolDelegation {
  invoke(
    name: string,
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
    lease?: import("./resource-lock.js").ResourceLockLease,
    declaredBatch?: boolean,
    finalLeaf?: boolean,
  ): Promise<NestedToolInvocationOutcome>;
  drain(): Promise<void>;
}

interface BoundedExecutionInput {
  readonly targetResources?: readonly NormalizedResourceKey[];
  readonly parentDelegation?: ParentToolDelegation;
  readonly dataLease?: import("./resource-lock.js").ResourceLockLease;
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
  readonly onAboutToInvoke?: (deadline: number) => void;
  readonly invokeNestedTool?: (name: string, args: Readonly<Record<string, unknown>>, signal: AbortSignal) => Promise<ToolSettlementItem>;
  readonly nestedPlan?: import("./contracts.js").NestedBatchPlan;
  readonly incrementalBatchPlan?: true;
  readonly persistPlan?: (plan: import("./contracts.js").NestedBatchPlan, incremental?: true) => Promise<void>;
  readonly invokeNestedToolWithPark?: (name: string, args: Readonly<Record<string, unknown>>, signal: AbortSignal,
    index: number, remaining: import("./contracts.js").NestedBatchPlan, prior: readonly NestedBatchItemResult[],
    declaredBatch?: boolean, finalLeaf?: boolean) => Promise<NestedToolInvocationOutcome>;
}

type AcquiredApproval = Extract<PostAcquirePolicyEvaluation, { ok: true }>;
type ApprovalRequest = NonNullable<Extract<PostAcquirePolicyEvaluation, { ok: false }>["firstApproval"]>;

export class FirstApprovalRequired extends ExecutionStartRefusedError {
  constructor(readonly request: ApprovalRequest, text: string) {
    super("reauthorization_requires_approval", "denied", text);
  }
}

/** One admission for a new execution, including a retry after an old effect has been reconciled. */
export function toolAdmission(
  control: ToolStartControl, spec: EngineToolSpec, signal: AbortSignal, scope: InvocationScope = {},
) {
  const check = (ticket?: ApprovalTicketSpec) => evaluateToolStart(control, spec, signal, scope, ticket);
  const cancelled = startBlock("cancelled_before_dispatch");
  const bindProfileVersion = async (ticket: EffectiveApproval, args: PolicyAuthorizationContext["args"]) => {
    const bound = await readWhileActive(signal, () => bindVersion(spec, args, ticket));
    const stopped = check(ticket);
    if (stopped.blocked) return stopped;
    if (!bound) return cancelled;
    return "notStartedReason" in bound ? { ...bound, blocked: true as const } : bound;
  };
  const wait = async (ticket?: ApprovalTicketSpec, active = signal) => {
    let failures = 0;
    for (;;) {
      const gate = check(ticket);
      if (gate.blocked || !control.isCancelPending?.()) return gate;
      if (active.aborted || !control.waitForPendingCancel) return cancelled;
      try {
        await readWhileActive(active, control.waitForPendingCancel);
        failures = 0;
      } catch {
        if (++failures > 8) return cancelled;
      }
    }
  };
  /** Every effect, including the first execution of a recovered intent, must
   * pass live authorization before it can queue for a target or execution slot. */
  async function prepare(
    call: Pick<PolicyAuthorizationContext, "runId" | "callKey" | "writerEpoch" | "conflictDomain" |
      "targetResources" | "args" | "argsDigest" | "expectedResourceVersion">,
    previous?: { readonly approvedTicket?: EffectiveApproval },
  ): Promise<StartBlock | { blocked: false; authorization: Exclude<PolicyDecision, { decision: "deny" }>;
    approvedTicket?: EffectiveApproval }> {
    const gate = await wait(previous?.approvedTicket);
    if (gate.blocked) return gate;
    let decision: PolicyDecision | undefined;
    try {
      decision = await readWhileActive(signal, () => control.policyGate.authorize({
        runId: call.runId, callKey: call.callKey, writerEpoch: call.writerEpoch,
        args: call.args, argsDigest: call.argsDigest, conflictDomain: call.conflictDomain, targetResources: call.targetResources,
        abortSignal: signal, attempt: control.attemptView?.(), toolName: spec.name, toolVersion: spec.version, effectClass: scope.effectClass ?? spec.effectClass ?? "external",
        ...(call.expectedResourceVersion !== undefined && { expectedResourceVersion: call.expectedResourceVersion }),
      }));
    } catch (err) {
      return { blocked: true, status: "denied", notStartedReason: "policy_gate_error",
        text: `Policy gate error: ${err instanceof Error ? err.message : String(err)}` };
    }
    const current = check(previous?.approvedTicket);
    if (current.blocked) return current;
    if (!decision || signal.aborted) return cancelled;
    if (decision.decision === "deny") return {
      blocked: true, status: "denied", notStartedReason: "policy_denied", text: `Permission denied: ${decision.reason}`,
    };
    let ticket = previous?.approvedTicket;
    if (decision.decision === "allow" && decision.autoApproved) {
      const grant = profileGrant(ticket, decision.autoApproved, {
        ...call, toolName: spec.name, toolVersion: spec.version, effectClass: scope.effectClass ?? spec.effectClass ?? "external",
      }, control.getNowMs?.() ?? Date.now());
      if ("blocked" in grant) return grant;
      ticket = grant;
    } else if (previous && decision.decision === "require_approval") {
      if (!ticket || ticket.automatic ||
          !isApprovalTicketCoveringFreshTicket(ticket, decision.ticket, control.isDurableJournal, control.getNowMs?.())) {
        return { blocked: true, status: "denied", notStartedReason: "reauthorization_requires_approval",
          text: "The original approval does not cover the requested effect." };
      }
      ticket = tightenEffectiveApprovalTicket(ticket, decision.ticket);
    }
    if (ticket) scope.limitApproval?.(ticket);
    if (ticket?.automatic && ticket.expectedResourceVersion === undefined && spec.inspectResourceVersion) {
      const bound = await bindProfileVersion(ticket, call.args);
      if ("blocked" in bound) return bound;
      ticket = bound;
    }
    return { blocked: false, authorization: decision, approvedTicket: ticket };
  }

  // An edit changes the approved arguments, never the effect class, subject or lifetime.
  // Use the same live admission before and after authorization as the original request.
  async function edit(call: Parameters<typeof prepare>[0], edited: PolicyAuthorizationContext["args"], approved: ApprovalTicketSpec):
    Promise<{ targetError: Error } | Parameters<typeof refusedFields>[0] |
      { args: typeof edited; ticket: ApprovalTicketSpec; terminateAfterCall: boolean }> {
    const { value: args, error } = validateToolArgsObject(edited, spec.schema);
    if (!args) return { status: "error", notStartedReason: "edited_args_schema_invalid",
      text: error ?? "Edited approval arguments failed JSON Schema validation." } as const;
    const denied = (text: string) => ({ status: "denied", notStartedReason: "edited_args_policy_denied", text } as const);
    if (toolOperation(spec, args).effectClass !== approved.effectClass)
      return denied("The edited operation requires a different effect authorization.");
    const { targetResources, targetError } = await locateToolTarget(spec, args, call.conflictDomain);
    if (targetError) return { targetError };
    signal.throwIfAborted();
    const { expectedResourceVersion: prior, ...terms } = approved;
    let version = prior;
    if (prior === undefined || !sameNormalizedResourceKeySet(approved.targetResources, targetResources)) {
      if (spec.inspectResourceVersion || prior !== undefined) {
        const current = await inspectedVersion(spec, args);
        if (current === undefined || (current === null && prior !== undefined)) return unreadableVersion;
        version = current ?? undefined;
      }
    }
    const binding = { argsDigest: computeArgsDigest(args), targetResources,
      ...(version !== undefined && { expectedResourceVersion: version }) };
    const ticket = { ...terms, ...binding };
    const grant = await prepare({ ...call, args, ...binding }, { approvedTicket: ticket });
    if (grant.blocked) return grant.notStartedReason === "policy_denied" || grant.notStartedReason === "reauthorization_requires_approval"
      ? denied(grant.text) : grant;
    const decision = grant.authorization;
    return { args, ticket: grant.approvedTicket!,
      terminateAfterCall: ticket.effectClass !== "pure_read" && decision.terminateAfterCall === true };
  }

  function refuse(block: Omit<StartBlock, "blocked">): never {
    throw refusal(block);
  }
  const start = async (
    execution: Omit<BoundedExecutionInput, "spec" | "parentAbortSignal" | "isMetaBatchWrapper">,
    identity: {
      readonly argsDigest: string;
      readonly targetResources: readonly NormalizedResourceKey[];
      readonly conflictDomain: string;
      readonly approvedTicket?: EffectiveApproval;
      readonly terminateAfterCall?: boolean;
    },
    commit?: (decision: AcquiredApproval, shouldAbort: () => boolean) => Promise<void | false>,
  ): Promise<ToolExecutionOutcome> => {
    const { runId, callKey, writerEpoch, args, expectedResourceVersion } = execution;
    const { argsDigest, targetResources, conflictDomain } = identity;
    const effectClass = scope.effectClass ?? spec.effectClass ?? "external";
    let ticket = identity.approvedTicket;
    // An adapter can verify that a queued operation never entered, but only
    // this gate can distinguish a cancellation from withdrawal of permission.
    const interrupted = (): never => {
      const gate = check(ticket);
      refuse(gate.blocked ? gate : cancelled);
    };
    const ready = async (active = signal) => {
      const gate = await wait(ticket, active);
      if (gate.blocked) refuse(gate);
    };
    const read = async <T>(fn: () => Promise<T>, active = signal): Promise<T> => {
      const value = await readWhileActive(active, fn);
      if (value === undefined) return interrupted();
      return value;
    };
    const checkTarget = async (active: AbortSignal) => {
      await ready(active);
      if (!spec.resolveResources && !ticket) return;
      if (active.aborted) interrupted();
      const target = verifyLockedTarget(spec, args, conflictDomain, targetResources);
      if (target instanceof Promise && (await racePromiseWithAbortSignal(target, active)).aborted) interrupted();
      await ready(active);
    };
    const checkVersion = async (decision: AcquiredApproval, active: AbortSignal) => {
      if (decision.expectedResourceVersion === undefined && args["expectedResourceVersion"] === undefined) return;
      const cas = await read(() => verifyExpectedResourceVersionPrecondition(
        spec, effectClass, args, decision.expectedResourceVersion, active,
      ), active);
      if (!cas.ok) refuse(cas);
      await ready(active);
    };
    // Retry only the checks preceding the first invocation. An intent that
    // has already committed retains its permit and cannot be committed twice.
    let committed: AcquiredApproval | undefined;
    let stale: ExecutionStartRefusedError | undefined;
    const changedAuthority = () => stale ??= new ExecutionStartRefusedError(
      "parent_authority_unavailable", "denied", "Authorization changed before execution.",
    );
    for (let pass = 0; pass < 8; pass++) {
      await checkTarget(signal);
      const view = control.policyGate[resolveAuthority]?.();
      const gate = view?.gate ?? control.policyGate;
      const revision = gate.policyRev?.();
      const changed = () => view?.current() === false || revision !== gate.policyRev?.();
      const evaluation = await read(() => evaluatePostAcquirePolicy({
        abortSignal: signal, attempt: control.attemptView?.(),
        approvedTicket: ticket, isDurableJournal: control.isDurableJournal, getNowMs: control.getNowMs,
        runId, callKey, writerEpoch, toolName: spec.name, toolVersion: spec.version,
        effectClass, conflictDomain, targetResources, args, argsDigest,
        expectedResourceVersion: ticket?.expectedResourceVersion ?? expectedResourceVersion,
        priorTerminateAfterCall: identity.terminateAfterCall === true, policyGate: gate,
      }));
      if (changed()) continue;
      if (!evaluation.ok) {
        if (!committed && evaluation.firstApproval) throw new FirstApprovalRequired(evaluation.firstApproval, evaluation.text);
        refuse(evaluation);
      }
      let decision = evaluation;
      const firstTicket = !ticket;
      ticket = decision.effectiveApprovalTicket;
      scope.limitApproval?.(ticket);
      await ready();
      if (firstTicket && ticket?.automatic && ticket.expectedResourceVersion === undefined && spec.inspectResourceVersion) {
        const bound = await bindProfileVersion(ticket, args);
        if ("blocked" in bound) refuse(bound);
        ticket = bound;
        decision = { ...decision, effectiveApprovalTicket: ticket, expectedResourceVersion: ticket.expectedResourceVersion };
      }
      await checkVersion(decision, signal);
      if (changed()) continue;
      if (!committed) {
        if (await commit?.(decision, () => check(ticket).blocked) === false) interrupted();
        committed = decision;
      } else if (committed.terminateAfterCall !== decision.terminateAfterCall ||
          committed.expectedResourceVersion !== decision.expectedResourceVersion ||
          !sameDispatchApproval(committed.effectiveApprovalTicket, ticket)) {
        refuse({ status: "denied", notStartedReason: "dispatch_superseded", text: "The committed execution binding changed." });
      }
      if (changed()) continue;
      let entered = false;
      const enter: EnterTool = (active, begin) => beginAtAuthority(control.admitStart, () => ({
        kind: "tool", runId, writerEpoch, toolName: spec.name, effectClass,
        callKey, dispatchPermit: execution.dispatchPermit, parentEpochs: view?.parents,
        ...(scope.isMetaTool && { strategyTool: true }),
        deadlineAtMs: control.getDeadlineAtMs?.(), approvalDeadlineMs: ticket?.deadlineMs,
      }), active, () => {
        const gate = check(ticket);
        if (gate.blocked) refuse(gate);
        if (changed()) throw changedAuthority();
        entered = true;
        return begin();
      }, control.isCancelPending, async () => {
        await checkTarget(active);
        await checkVersion(decision, active);
      });
      try {
        const parent = execution.parentDelegation;
        const started = enter(signal, () => executeBoundedNow({
          ...execution, spec, targetResources, parentAbortSignal: signal, isMetaBatchWrapper: scope.isMetaBatchWrapper,
          isPeerTerminating: control.isTerminating, expectedResourceVersion: decision.expectedResourceVersion,
          ...(parent && { invokeNestedToolWithPark: (name, args, signal, _index, _remaining, _prior, declared, finalLeaf) =>
            parent.invoke(name, args, signal, execution.dataLease, declared, finalLeaf) }),
        }, enter));
        try { return await started; }
        finally { if (parent) await parent.drain(); }
      } catch (error) {
        if (!(error instanceof ExecutionStartRefusedError)) throw error;
        if (error.reason === cancelled.notStartedReason) interrupted();
        if (entered || error.reason !== "parent_authority_unavailable" || (error !== stale && !changed())) throw error;
      }
    }
    throw changedAuthority();
  };
  return { wait, prepare, edit, start };
}

function nestedSettlement(outcome: NestedToolInvocationOutcome): ToolSettlementItem {
  if (outcome.kind !== "settled") throw new Error("An ordinary call cannot resume a parked tool.");
  return outcome.settlement;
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
  let declared: Promise<import("./contracts.js").ToolNestedBatchOutcome> | undefined;
  let parked: NonNullable<import("./contracts.js").ToolNestedBatchOutcome["parked"]> | undefined;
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
  function dispatch(entry: Plan[number], remaining: Plan, canPark: boolean): Promise<NestedToolInvocationOutcome> {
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
          canPark,
          declared && remaining.length === 0,
        );
        if (outcome.kind === "settled")
          results.push(toNestedBatchItemResult(entry.name, outcome.settlement));
        else parked = { outcome, remainingCalls: remaining };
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
  const legacy = (name: string, args: Readonly<Record<string, unknown>>, canPark: boolean) => {
    if (declared || (input.nestedPlan && !input.incrementalBatchPlan))
      throw new Error("Nested calls cannot extend a declared batch.");
    return dispatch({ name, args }, [], canPark);
  };
  const hooks: Pick<
    import("./contracts.js").ToolExecutionRuntimeContext,
    "runBatch" | "invokeNestedTool" | "invokeNestedToolWithPark"
  > = {
    runBatch: async (calls) => {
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
        const outcome = await dispatch(entry, remaining, true);
        if (outcome.kind !== "settled")
          return {
            kind: "nested_batch",
            results: [...results],
            parked: { outcome, remainingCalls: remaining },
          };
      }
      return { kind: "nested_batch", results: [...results] };
    },
    invokeNestedToolWithPark: (name, args) => legacy(name, args, true),
    invokeNestedTool: async (name, args) => nestedSettlement(await legacy(name, args, false)),
  };
  function track<T>(start: () => Promise<T>): Promise<T> {
    if (closed) throw new Error("The wrapper has already returned.");
    const operation = start();
    pendingHooks++;
    const completed = () => { pendingHooks--; };
    void operation.then(completed, completed);
    return operation;
  }
  return {
    hooks: {
      runBatch: (calls: Plan) => track(() => {
        if (declared || requested.length) throw new Error("A wrapper may declare one ordered batch.");
        declared = hooks.runBatch!(calls);
        return declared;
      }),
      invokeNestedTool: (name: string, args: Readonly<Record<string, unknown>>) =>
        track(() => hooks.invokeNestedTool!(name, args)),
      invokeNestedToolWithPark: (name: string, args: Readonly<Record<string, unknown>>) =>
        track(() => hooks.invokeNestedToolWithPark!(name, args)),
    },
    results,
    // Only the engine's own admitted leaves may finish after wrapper grace.
    // Never wait for a hung wrapper or an unacknowledged plan publication.
    get draining() { return pendingHooks && requested.length ? declared : undefined; },
    close() {
      closed = true;
    },
    waiting(outcome?: string | ToolExecutionOutcome): ToolExecutionOutcome | undefined {
      if (!parked) return;
      const returned = typeof outcome === "object" && outcome.kind === "nested_batch" ? outcome.parked : undefined;
      const remainingCalls = !declared && returned?.outcome.record.callKey === parked.outcome.record.callKey
        ? returned.remainingCalls : parked.remainingCalls;
      return { kind: "nested_batch", results: [...results], parked: { outcome: parked.outcome, remainingCalls } };
    },
    checkReturned(outcome: string | ToolExecutionOutcome) {
      if (pendingHooks && !signal.aborted)
        throw new Error("The wrapper returned before its nested calls settled.");
      if (!parked && !signal.aborted && requested.length < priorPlan.length)
        throw new Error("The wrapper omitted recorded leaf calls.");
      if (!declared && signal.aborted && typeof outcome !== "string" && outcome.kind === "nested_batch")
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

type EnterTool = <T>(signal: AbortSignal, begin: () => Promise<T>) => Promise<T>;
async function executeBoundedNow(input: BoundedExecutionInput, enter: EnterTool): Promise<ToolExecutionOutcome> {
  if (input.parentAbortSignal.aborted) throw refusal(startBlock("cancelled_before_dispatch"));
  const toolAbort = new AbortController();
  let abortKind: "timeout" | "peer_terminated" | "run_abort" | undefined;
  let cancelTimeout: (() => void) | undefined;
  let graceHandle: ReturnType<typeof setTimeout> | undefined;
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
    outcome => ({ kind: "resolved" as const, outcome }),
    error => ({ kind: "rejected" as const, error }),
  );

  const onParentAbort = (): void => {
    abortKind = input.isPeerTerminating?.() === true ? "peer_terminated" : "run_abort";
    const err = new BoundedToolAbortError(
      abortKind === "peer_terminated"
        ? `Tool "${input.spec.name}" aborted due to sibling terminateAfterCall.`
        : `Tool "${input.spec.name}" aborted.`,
      abortKind,
      onExecOutcome,
    );
    toolAbort.abort(err);
    triggerGrace(err);
  };

  input.parentAbortSignal.addEventListener("abort", onParentAbort, { once: true });
  if (input.parentAbortSignal.aborted) {
    onParentAbort();
  }

  const timeoutMs = activeToolTimeout(input.spec.timeoutMs);
  const deadline = Date.now() + timeoutMs;
  cancelTimeout = scheduleDeadline(deadline, () => {
    abortKind = "timeout";
    const err = new BoundedToolAbortError(
      `Tool "${input.spec.name}" timed out after ${timeoutMs}ms.`, "timeout", onExecOutcome,
    );
    toolAbort.abort(err);
    triggerGrace(err);
  });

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
  try {
    // A queue grant never carries a journal lock. A delayed adapter must
    // enter through the very same dispatch, including its parent bindings.
    const atStart = async <T>(begin: () => Promise<T>) => {
      const { spec, args, targetResources } = input;
      let entered = false;
      try {
        const active = childSignal();
        if (!active.aborted && spec.resolveResources && targetResources) {
          const current = verifyLockedTarget(spec, args, spec.conflictDomain ?? "*", targetResources);
          if (current instanceof Promise) await racePromiseWithAbortSignal(current, active);
        }
        return await enter(active, () => {
          if (Date.now() >= deadline) throw new ExecutionStartRefusedError("tool_timeout", "cancelled", "Tool timed out before entry.");
          entered = true;
          return begin();
        });
      } catch (error) {
        // A missing lookup or admission is a refusal only before control
        // passes to the operation. A lost response after entry proves nothing.
        if (entered) throw error;
        if (parentReturned) throw new ExecutionStartRefusedError("dispatch_superseded", "denied", "The invocation has ended.");
        if (error instanceof ExecutionStartRefusedError) throw error;
        throw new ExecutionStartRefusedError("dispatch_failed", "denied", "Could not verify the original dispatch before entry.");
      }
    };
    const runtime: ToolExecutionRuntimeContext = {
      atStart,
      runId: input.runId,
      callKey: input.callKey,
      writerEpoch: input.writerEpoch,
      dispatchPermit: input.dispatchPermit,
      effectIdempotencyKey: input.effectIdempotencyKey,
      abortSignal: toolAbort.signal,
      targetResources: input.targetResources?.slice(),
      deferOutput: true,
      maxInlineOutputBytes: input.spec.maxOutputBytes,
      ...(input.spillPort ? { spillPort: boundedSpillPort(input.spillPort, childSignal(), deadline) } : {}),
      ...(input.expectedResourceVersion !== undefined
        ? { expectedResourceVersion: input.expectedResourceVersion }
        : {}),
      emitProgress(delta) {
        if (!parentReturned && !toolAbort.signal.aborted) input.onToolProgress?.(input.callKey, delta);
      },
      ...(input.spec.executionMode === "foreground" ? {} : batch ? batch.hooks : {
        ...(input.invokeNestedToolWithPark ? {
          invokeNestedToolWithPark: (name:string,args:Readonly<Record<string,unknown>>) =>
            input.invokeNestedToolWithPark!(name,args,childSignal(),0,[],[]),
          invokeNestedTool: async (name:string,args:Readonly<Record<string,unknown>>) =>
            nestedSettlement(await input.invokeNestedToolWithPark!(name,args,childSignal(),0,[],[])),
        } : input.invokeNestedTool ? {
          invokeNestedTool:(name:string,args:Readonly<Record<string,unknown>>) => input.invokeNestedTool!(name,args,childSignal()),
        } : {}),
      }),
    };
    input.onAboutToInvoke?.(deadline);
    const invoked = input.spec.execute(input.args, runtime);
    // Even a leaf without nested tools owns its adapter's delayed atStart.
    if (invoked && typeof invoked === "object" && "then" in invoked) {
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
    // The driver still owns a result returned inside grace. Preserve the
    // accepted identity so a committed receipt can win over a concurrent stop.
    if (abortKind === "timeout" && typeof rawOutcome !== "string" && rawOutcome.kind === "accepted")
      rawOutcome = { ...rawOutcome, deadlineMs: Math.min(deadline, rawOutcome.deadlineMs) };
    const waiting = batch?.waiting(rawOutcome);
    if (waiting) return waiting;
    batch?.checkReturned(rawOutcome);
  } catch (err) {
    const waiting = batch?.waiting();
    if (waiting) return waiting;
    if (err instanceof BoundedToolAbortError && batch?.draining) return await batch.draining;
    if (abortKind === "timeout" && !(err instanceof BoundedToolAbortError) && !batch?.canSettleFailure(err)) {
      throw new BoundedToolAbortError(
        `Tool "${input.spec.name}" timed out after ${timeoutMs}ms.`,
        "timeout",
        undefined,
        err,
      );
    }
    if (!batch || !batch.canSettleFailure(err)) throw err;
    rawOutcome = {kind:"nested_batch", results:batch.results, wrapperError:err instanceof Error ? err.message : String(err)};
  } finally {
    closeChildren();
    cancelTimeout?.();
    if (graceHandle !== undefined) clearTimeout(graceHandle);
    input.parentAbortSignal.removeEventListener("abort", onParentAbort);
  }

  const normalized = normalizeExecution(rawOutcome);

  if (input.spec.executionMode === "foreground") {
    toolAbort.signal.throwIfAborted();
    if (input.isMetaBatchWrapper || normalized.kind !== "delegate") {
      throw new Error("A foreground tool must return a single delegate request.");
    }
    return validateDelegate(normalized);
  }
  if (normalized.kind === "delegate") {
    throw new Error(`Tool "${input.spec.name}" returned a delegate without foreground authority.`);
  }
  if (normalized.kind === "nested_batch" && !input.isMetaBatchWrapper) {
    throw new Error(`Tool "${input.spec.name}" returned a nested batch without wrapper authority.`);
  }
  return normalized;
}

function validateDelegate(request: ToolDelegateOutcome): ToolDelegateOutcome {
  const invalid = () => { throw new TypeError("Invalid foreground delegate request."); };
  function data(value: object, accepts: (key: string) => boolean, array = false) {
    if (!value || typeof value !== "object") return invalid();
    const proto = Object.getPrototypeOf(value);
    if (array ? !Array.isArray(value) || proto !== Array.prototype : proto !== Object.prototype && proto !== null) return invalid();
    for (const key of Reflect.ownKeys(value)) {
      if (array && key === "length") continue;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (typeof key !== "string" || !accepts(key) || !descriptor?.enumerable || !("value" in descriptor)) invalid();
    }
  }
  data(request, key => ["kind", "input", "allowedTools", "limits", "budgetSlice"].includes(key));
  if (typeof request.input !== "string") invalid();
  if (request.allowedTools !== undefined) {
    const {length} = request.allowedTools;
    data(request.allowedTools, key => /^(0|[1-9]\d*)$/.test(key) && Number(key) < length, true);
    for (const name of request.allowedTools) if (typeof name !== "string") invalid();
  }
  for (const part of ["limits", "budgetSlice"] as const) {
    const values = request[part];
    if (values === undefined) continue;
    data(values, key => part === "limits" ? isRunLimit(key)
      : key === "maxTotalTokens" || key === "maxCostMicros");
    for (const value of Object.values(values)) if (!Number.isSafeInteger(value) || value < 0) invalid();
  }
  assertToolCapacity(request.limits?.maxConcurrentTools);
  return structuredClone(request);
}

type ForegroundCall = Pick<DurableParkedExternalJobRecord, "sourceIndex" | "callKey" | "providerCallId" |
  "toolName" | "effectIdempotencyKey" | "conflictDomain" | "targetResources" | "terminateAfterCall"> & {
  readonly args: Readonly<Record<string, unknown>>;
};

export function interruptedForeground(childRunId: string) {
  return {
    status: "cancelled" as const, executionStarted: true as const, isError: true,
    content: [{type: "text" as const, text: `Stopped waiting for foreground child "${childRunId}".`}],
  };
}

/** Reuse the bound child's facts even when the parent has already persisted its formatted result. */
export async function inspectForeground(
  port: ForegroundPort, runId: string, callKey: string, childRunId: string,
  signal: AbortSignal, unconfirmed: (effect: UnconfirmedEffectRecord) => void,
) {
  const state = await port.inspect(runId, callKey, childRunId, signal);
  if (state !== "waiting" && state !== "detached") {
    if (state.runId !== childRunId) throw new Error("Mismatched foreground terminal.");
    for (const effect of state.unconfirmedEffects) unconfirmed(effect);
  }
  return state;
}

function foregroundError({ code, message, details }: import("./contracts.js").StructuredEngineError) {
  const { category, status, kind, timeoutMs, framesReceived, idleMs } = details ?? {};
  const safe = {
    ...(typeof category === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(category) && { category }),
    ...(typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 && { status }),
    ...(code === "deadline_exceeded" && kind === "model_idle_timeout" &&
      [timeoutMs, framesReceived, idleMs].every(v => typeof v === "number" && Number.isSafeInteger(v) && v >= 0) &&
      { kind, timeoutMs, framesReceived, idleMs }),
  };
  return { code, message, ...(Object.keys(safe).length && { details: safe }) };
}

/** Neither restoration nor completion of a bound child calls the original tool. */
export async function readForeground(
  port: ForegroundPort, runId: string, ownerEpoch: number, call: ForegroundCall,
  childRunId: string, signal: AbortSignal, unconfirmed: (effect: UnconfirmedEffectRecord) => void,
  project: EngineToolSpec["projectForegroundResult"] | null,
  inspectOnly = false,
) {
  const state = await inspectForeground(port, runId, call.callKey, childRunId,
    inspectOnly ? AbortSignal.abort() : signal, unconfirmed);
  if (state === "waiting") {
    if (signal.aborted) return { fields: interruptedForeground(childRunId) };
    const {sourceIndex, callKey, providerCallId, toolName, effectIdempotencyKey, conflictDomain, targetResources} = call;
    const job: DurableParkedExternalJobRecord = {
      sourceIndex, callKey, providerCallId, toolName, effectIdempotencyKey, conflictDomain, targetResources,
      ...(call.terminateAfterCall ? { terminateAfterCall: true } : {}),
      foregroundChildId: childRunId, jobId: childRunId, ownerEpoch, deadlineMs: 0,
    };
    return { job };
  }
  if (state === "detached") return {
    fields: completedFields({kind: "completed", content: JSON.stringify({status: state, childRunId})}),
  };
  const status = state.unconfirmedEffects.length ? "uncertain" : state.status;
  let content: string;
  let isError = status !== "completed";
  if (project === undefined) {
    content = status === "completed" ? state.finalOutputText :
      JSON.stringify({childRunId, status, code: state.error?.code, message: state.error?.message});
  } else {
    // A missing or failed formatter may have been filtering the output. Never reveal the raw fallback.
    content = JSON.stringify({ childRunId, status, projection: "unavailable" });
    try {
      const text: unknown = project?.(deepCloneAndFreeze({
        args: call.args, callKey: call.callKey, providerCallId: call.providerCallId, runId: childRunId, status,
        cancelAccepted: state.cancelAccepted, finalOutputText: state.finalOutputText,
        usage: state.usage, toolUses: state.settlements.filter(s => s.executionStarted).length,
        ...(state.error ? { error: foregroundError(state.error) } : {}),
        ...(state.durationMs !== undefined ? { durationMs: state.durationMs } : {}),
      }));
      if (typeof text === "string") content = text;
      else if (text instanceof Promise) void text.catch(() => undefined);
      else if (text && typeof text === "object" && "isError" in text && text.isError === true &&
        "text" in text && typeof text.text === "string") {
        content = text.text;
        isError = true;
      }
    } catch { /* Keep only the independently established status. */ }
  }
  const fields = completedFields({ kind: "completed", isError, content });
  return { fields: status === "uncertain" ? { ...fields, status: "uncertain" as const } : fields };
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

interface BatchResult {
  readonly results: readonly NestedBatchItemResult[];
  readonly wrapperTerminateAfterCall?: boolean;
  readonly leafTriggeredTerminate?: boolean;
  readonly leafTerminateFailed?: boolean;
  readonly forceFailedStatus?: boolean;
  readonly wrapperError?: string;
}

export function nestedBatchFields(input: BatchResult) {
  const { results, wrapperError } = input;
  const hasUncertain = results.some(item => item.status === "uncertain");
  const hasError = results.some(item => item.status === "error" || item.status === "denied" ||
    (item.status === "cancelled" && item.notStartedReason !== "terminated_by_peer_call"));
  const isErr = input.forceFailedStatus === true || input.wrapperError !== undefined || hasUncertain || hasError;
  const terminateTriggered =
    input.wrapperTerminateAfterCall === true || input.leafTriggeredTerminate === true;
  const terminateFailed =
    terminateTriggered &&
    (input.leafTerminateFailed === true ||
      (input.wrapperTerminateAfterCall === true && isErr));

  return {
    status: hasUncertain ? "uncertain" : isErr ? "error" : "ok",
    isMetaWrapper: true,
    ...(terminateTriggered && { triggeredTerminateAfterCall: true, ...(terminateFailed && { terminateCallFailed: true }) }),
    content: [{ type: "text", text: JSON.stringify({ results, error: wrapperError }) }],
    isError: isErr,
  } as const;
}

export function buildNestedBatchWrapperSettlement(input: BatchResult & {
  readonly seq: number;
  readonly callKey: string;
  readonly providerCallId: string;
  readonly batchToolName: string;
}): { readonly settlement: ToolSettlementItem } {
  return { settlement: {
    kind: "tool_settlement", seq: input.seq, callKey: input.callKey, providerCallId: input.providerCallId,
    toolName: input.batchToolName, ...nestedBatchFields(input),
  } };
}
