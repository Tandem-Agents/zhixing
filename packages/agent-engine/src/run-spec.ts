import type {
  BudgetLease, EngineLimits, EngineRunSpec, EngineToolSpec, FactEvent, InputPart, ModelTargetDescriptor,
  PersistedBudgetScopeCap, PersistedBudgetSpec, PersistedRunSpecHeader, PolicyAuthorizationContext, PolicyGate, PolicyTerms,
} from "./contracts.js";
import { assertCeiling } from "./run-limits.js";
import { deepCloneAndFreeze } from "./memory-journal.js";
import { DefaultPolicyGate, ExternalBudgetLease, budgetScope, narrowsBudget, recordedBudgetScopes, unwrapInMemoryBudgetLease } from "./retry-and-budget.js";
import { IntersectedSubRunPolicyGate, wrapPolicyGateWithUnattendedPolicy } from "./policy.js";
import { resourceKeysWithin } from "./resource-lock.js";
import { type AuthorityView, type ToolStartControl, composedPolicy, recheckPolicy, resolveAuthority } from "./tool-invocation-pipeline.js";
import { describeVisibility, textActionBinding } from "./strategy-binding.js";
import { assertSupportedToolSchema } from "./schema-validator.js";

/** An unverified estimate is neither a reservation bound nor a settlement rate. */
export function verifiedPricing(spec: Pick<EngineRunSpec, "pricing" | "pricingKnown">) {
  const rates = spec.pricing;
  if (spec.pricingKnown === false || !rates) return;
  return [rates.inputPerMillionMicros, rates.cacheReadPerMillionMicros, rates.cacheWritePerMillionMicros,
    rates.outputPerMillionMicros, rates.reasoningPerMillionMicros ?? rates.outputPerMillionMicros]
    .every(rate => Number.isFinite(rate) && rate >= 0) ? rates : undefined;
}

/** Opening, replacement and strategy extensions share one name space. */
export function freezeCatalog(
  tools: readonly EngineToolSpec[], bindings = new Map<string, EngineToolSpec>(),
): readonly EngineToolSpec[] {
  return Object.freeze(tools.map(source => {
    const tool = freezeToolSpecData(source);
    if (bindings.has(tool.name)) throw new TypeError(`Duplicate tool name "${tool.name}".`);
    assertSupportedToolSchema(tool.schema);
    bindings.set(tool.name, tool);
    return tool;
  }));
}

function freezeToolSpecData(tool: EngineToolSpec): EngineToolSpec {
  const project = tool.projectForegroundResult;
  if (tool.foregroundSystemPrompt !== undefined &&
      (tool.executionMode !== "foreground" || typeof tool.foregroundSystemPrompt !== "string")) {
    throw new TypeError("Only a foreground delegate can bind a system prompt.");
  }
  if (project !== undefined && (tool.executionMode !== "foreground" || typeof project !== "function")) {
    throw new TypeError("Only a foreground tool can register a result projection function.");
  }
  return Object.freeze({
    name: tool.name,
    ...(tool.description !== undefined ? { description: tool.description } : {}),
    schema: deepCloneAndFreeze(tool.schema),
    ...(tool.version !== undefined ? { version: tool.version } : {}),
    ...(tool.effectClass !== undefined ? { effectClass: tool.effectClass } : {}),
    ...(tool.operations && { operations: deepCloneAndFreeze(tool.operations) }),
    ...(tool.conflictDomain !== undefined ? { conflictDomain: tool.conflictDomain } : {}),
    ...(tool.durabilityRequirement !== undefined
      ? { durabilityRequirement: tool.durabilityRequirement }
      : {}),
    ...(tool.executionMode !== undefined ? { executionMode: tool.executionMode } : {}),
    ...(project ? { projectForegroundResult: project } : {}),
    ...(tool.foregroundSystemPrompt !== undefined && { foregroundSystemPrompt: tool.foregroundSystemPrompt }),
    ...(tool.supportsIdempotentReplay !== undefined
      ? { supportsIdempotentReplay: tool.supportsIdempotentReplay }
      : {}),
    ...(tool.supportsCasPrecondition !== undefined
      ? { supportsCasPrecondition: tool.supportsCasPrecondition }
      : {}),
    ...(tool.canEnforceCasPrecondition
      ? { canEnforceCasPrecondition: tool.canEnforceCasPrecondition }
      : {}),
    ...(tool.isBatchWrapper !== undefined ? { isBatchWrapper: tool.isBatchWrapper } : {}),
    ...(tool.deferLoading !== undefined ? { deferLoading: tool.deferLoading } : {}),
    ...(tool.maxOutputBytes !== undefined ? { maxOutputBytes: tool.maxOutputBytes } : {}),
    ...(tool.timeoutMs !== undefined ? { timeoutMs: tool.timeoutMs } : {}),
    ...(tool.resolveResources ? { resolveResources: tool.resolveResources } : {}),
    ...(tool.inspectResourceVersion
      ? { inspectResourceVersion: tool.inspectResourceVersion }
      : {}),
    ...(tool.describeBatch ? { describeBatch: tool.describeBatch } : {}),
    execute: tool.execute,
    ...(tool.reconcile ? { reconcile: tool.reconcile } : {}),
  });
}

function freezeModelTargetDescriptor(target: ModelTargetDescriptor): ModelTargetDescriptor {
  const cloned = deepCloneAndFreeze(target);
  if (target.toolCallIdPattern === undefined) {
    return cloned;
  }
  const statelessPattern = new RegExp(
    target.toolCallIdPattern.source,
    target.toolCallIdPattern.flags.replace(/[gy]/g, ""),
  );
  return Object.freeze({
    ...cloned,
    toolCallIdPattern: statelessPattern,
  });
}

// Only these data fields cross the run boundary. Ports and history have their own owners.
const settings = [
  "systemPrompt", "catalogRev", "maxOutputTokens", "temperature", "stopSequences",
  "pricing", "pricingKnown", "lossyModalityPolicy", "exposeRawReasoningProgress",
  "initialContext", "limits", "foregroundScope", "branchId", "metadata", "unattendedPolicy", "parentRunId", "subRunDepth",
] as const;

type Settings = Pick<EngineRunSpec, typeof settings[number]>;

function copySettings(spec: Settings): Settings {
  return Object.fromEntries(settings.flatMap(key => spec[key] === undefined ? [] : [[key, spec[key]]]));
}

export function idleWarningRatio(ratio?: number): number | undefined {
  if (ratio !== undefined && !(Number.isFinite(ratio) && ratio > 0 && ratio < 1))
    throw new RangeError("modelIdleWarnThresholdRatio must be in (0, 1).");
  return ratio;
}

export function freezeRunSpecData(
  spec: EngineRunSpec, input: readonly InputPart[], tools: readonly EngineToolSpec[], limits: EngineLimits,
): EngineRunSpec {
  assertCeiling("maxOutputTokens", spec.maxOutputTokens);
  assertCeiling("target.maxOutputTokens", spec.target.maxOutputTokens);
  assertCeiling("contextWindow", spec.target.contextWindow);
  return Object.freeze({
    ...deepCloneAndFreeze(copySettings(spec)),
    modelIdleWarnThresholdRatio: idleWarningRatio(spec.modelIdleWarnThresholdRatio),
    target: freezeModelTargetDescriptor(spec.target), limits, input, tools: Object.freeze(tools),
    ...(spec.governance ? { governance: Object.freeze({
      policyGate: spec.governance.policyGate, budgetLease: spec.governance.budgetLease,
    }) } : {}),
    ...(spec.toolVisibilityStrategy ? { toolVisibilityStrategy: spec.toolVisibilityStrategy } : {}),
    ...(spec.contextTransform ? { contextTransform: spec.contextTransform } : {}),
    ...(spec.initialHistoryItems ? { initialHistoryItems: deepCloneAndFreeze(spec.initialHistoryItems) } : {}),
  });
}

export function runSpecSettings(spec: EngineRunSpec): PersistedRunSpecHeader {
  const { toolCallIdPattern, ...rest } = spec.target;
  return {
    ...copySettings(spec),
    target: {
      ...rest,
      ...(toolCallIdPattern ? {
        toolCallIdPatternSource: toolCallIdPattern.source, toolCallIdPatternFlags: toolCallIdPattern.flags,
      } : {}),
    },
    ...(spec.toolVisibilityStrategy ? { toolVisibility: describeVisibility(spec.toolVisibilityStrategy) } : {}),
    ...(spec.contextTransform ? { contextTransformId: spec.contextTransform.id,
      textActionBinding: textActionBinding(spec.contextTransform) } : {}),
  };
}

type HeaderExtras = Pick<PersistedRunSpecHeader,
  keyof PolicyTerms |
  "autoGrantStrategyMetaTools" | "budgetSpec" | "toolIdentities"
> & { readonly effectiveLimits?: EngineLimits };

export function catalogVersions(tools: readonly EngineToolSpec[]) {
  return Object.fromEntries(tools.flatMap(tool => tool.version !== undefined ? [[tool.name, tool.version] as const] : []));
}

export function serializeRunSpecHeader(spec: EngineRunSpec, extras: HeaderExtras = {}): PersistedRunSpecHeader {
  const toolVersions = catalogVersions(spec.tools ?? []);
  const { effectiveLimits, ...governance } = extras;
  return {
    ...runSpecSettings(spec),
    ...governance,
    ...(effectiveLimits ? { limits: effectiveLimits } : {}),
    ...(extras.allowedTools ? { allowedTools: [...extras.allowedTools] } : {}),
    ...(Object.keys(toolVersions).length ? { toolVersions } : {}),
  };
}

export function deserializeModelTarget(
  headerTarget: PersistedRunSpecHeader["target"],
): ModelTargetDescriptor {
  const { toolCallIdPatternSource, toolCallIdPatternFlags, ...rest } = headerTarget;
  return {
    ...rest,
    ...(toolCallIdPatternSource !== undefined
      ? { toolCallIdPattern: new RegExp(toolCallIdPatternSource, toolCallIdPatternFlags ?? "") }
      : {}),
  };
}

export function requireRunHeader(header: PersistedRunSpecHeader | undefined): PersistedRunSpecHeader {
  const target = header?.target;
  // Early memory records retained a target stub solely for parent/deadline tracking.
  if (!header || !target ||
      [target.provider, target.endpoint, target.authDomain, target.protocol, target.model].some(x => typeof x !== "string") ||
      (header.autoGrantStrategyMetaTools !== undefined && !header.budgetSpec)) {
    throw new Error("Cannot resume without the accepted run specification.");
  }
  return header;
}

export function policyDeclaration(gate: PolicyGate, initial = false): PolicyTerms {
  // Opening request digests retain their original representation. Recovery
  // records executable rules separately from opaque external identities.
  if (!initial && gate instanceof DefaultPolicyGate) {
    return { allowedTools: gate.getAllowedTools(), ...gate.ruleTerms(), policyAuthorityRequired: false };
  }
  if (!initial && gate instanceof IntersectedSubRunPolicyGate) return gate.terms(policyDeclaration);
  const allowedTools = gate instanceof DefaultPolicyGate
    ? initial ? gate.getDeclaredTools() : gate.getAllowedTools()
    : gate instanceof IntersectedSubRunPolicyGate ? gate.getStaticAllowedTools(initial) : undefined;
  const policyAuthorityRequired = gate instanceof DefaultPolicyGate ? gate.hasApprovalOrTerminateRules()
    : gate instanceof IntersectedSubRunPolicyGate ? gate.requiresExternalAuthority() : true;
  return {
    ...(allowedTools ? { allowedTools } : {}),
    policyAuthorityRequired,
    ...(gate.authorityId !== undefined ? { policyAuthorityId: gate.authorityId } : {}),
  };
}

export function acceptedGovernance(gate: PolicyGate, lease: BudgetLease) {
  const external = lease instanceof ExternalBudgetLease ? lease : undefined;
  const inner = unwrapInMemoryBudgetLease(external?.meter ?? lease);
  const lineageScopes = inner?.getLineageScopes();
  const { hardBudget, maxTotalTokens, maxCostMicros } = external && lineageScopes?.length === 1
    ? external.terms : lineageScopes?.at(-1) ?? lease.snapshot();
  const budgetSpec: PersistedBudgetSpec = {
    hardBudget: hardBudget === true,
    ...(inner && inner.defaultReconcileWindowMs !== 60_000 && { reconcileWindowMs: inner.defaultReconcileWindowMs }),
    ...(maxTotalTokens !== undefined && { maxTotalTokens }),
    ...(maxCostMicros !== undefined && { maxCostMicros }),
    ...(lineageScopes && { rootLeaseId: lineageScopes[0]!.scopeId, scopeKeyVersion: 2 as const, lineageScopes }),
    ...((external || !inner) && {
      externalAuthorityRequired: true, ...(lease.authorityId !== undefined && { authorityId: lease.authorityId }),
      ...(external && (external.meter || external.payer !== external.root) && { externalRoot: external.terms }),
    }),
  };
  return { ...policyDeclaration(gate), budgetSpec };
}

/** Only explicit declarations are request data. Live balances and generated
 * lease IDs are for recovery, so retries do not depend on either. */
function openingBudget(lease: BudgetLease, accepted: PersistedBudgetSpec) {
  const local = unwrapInMemoryBudgetLease(lease instanceof ExternalBudgetLease ? lease.meter : lease);
  const { rootLeaseId: _root, lineageScopes: _path, scopeKeyVersion: _version, ...caps } = accepted;
  if (!local) return caps;
  const declared = local.getLineageScopes(true);
  if (declared.length === 1) {
    // Preserve the original digest for single-root requests.
    const { scopeId: _id, hardBudget, declaredId, ...bounds } = declared[0]!;
    return { ...caps, hardBudget, declaredId, ...bounds,
      rootMaxTotalTokens: bounds.maxTotalTokens, rootMaxCostMicros: bounds.maxCostMicros, scopes: [bounds] };
  }
  return {
    ...(accepted.externalAuthorityRequired && caps),
    ...(accepted.reconcileWindowMs !== undefined && { reconcileWindowMs: accepted.reconcileWindowMs }),
    scopes: declared.map(({ scopeId: _id, ...terms }) => terms),
  };
}

export function openingGovernance(
  request: EngineRunSpec["governance"], accepted: ReturnType<typeof acceptedGovernance>,
) {
  const lease = request?.budgetLease;
  return {
    ...(request?.policyGate ? { policy: policyDeclaration(request.policyGate, true) } : {}),
    ...(lease && { budget: openingBudget(lease, accepted.budgetSpec) }),
  };
}

const unavailablePolicy: PolicyGate = {
  authorize: () => ({ decision: "deny", policyRev: "unbound", reason: "The required policy authority is unavailable." }),
};

export interface ParentAuthority {
  readonly runId: string;
  readonly writerEpoch: number;
  readonly gate: PolicyGate;
  readonly revoked: (tool: string) => boolean;
}

/** A single invocation captures the actual foreground edges. A parked
 * or replaced driver is looked up again on the next check. */
export class ForegroundPolicy implements PolicyGate {
  readonly [composedPolicy] = true;
  constructor(public local: PolicyGate, private parent?: () => ParentAuthority | undefined) {}

  capture(globalOnly = false): AuthorityView {
    const read = this.parent;
    const binding = read?.();
    if (!binding) return { gate: read ? unavailablePolicy : this.local,
      current: () => this.parent === read && !read?.() };
    const ancestor = binding.gate instanceof ForegroundPolicy ? binding.gate.capture(globalOnly) : undefined;
    const gate = new IntersectedSubRunPolicyGate({
      parentPolicyGate: ancestor?.gate ?? binding.gate,
      childPolicyGate: this.local,
      isParentRunToolRevoked: globalOnly ? undefined : binding.revoked,
    });
    return {
      gate,
      parents: { ...ancestor?.parents, [binding.runId]: binding.writerEpoch },
      current: () => {
        const current = this.parent?.();
        return current?.writerEpoch === binding.writerEpoch && current.gate === binding.gate &&
          (ancestor?.current() ?? true);
      },
    };
  }

  policyRev() {
    const view = this.capture();
    return JSON.stringify([view.gate.policyRev?.(), view.parents]);
  }
  authorize(ctx: PolicyAuthorizationContext) { return this.capture().gate.authorize(ctx); }
  reauthorizeOnAcquire(ctx: PolicyAuthorizationContext & { approvedRequestId?: string }) {
    return recheckPolicy(this.capture().gate, ctx);
  }

  // Retain global restrictions at promotion, without any old run-local revocation callbacks.
  static promote(gate: PolicyGate, fact: FactEvent) {
    if (!(gate instanceof ForegroundPolicy) || !gate.parent || fact.type !== "subrun_promoted_to_background") return;
    const { allowedTools: allowed, retainedAuthorityId: required } = fact;
    const view = gate.capture(true);
    let frozen = view.gate;
    if (Object.entries(fact.retainedPolicyEpochs ?? {}).some(([id, epoch]) => view.parents?.[id] !== epoch))
      frozen = unavailablePolicy;
    if (required !== undefined) {
      const bound = policyDeclaration(frozen);
      if (!bound.policyAuthorityRequired || (required !== null && bound.policyAuthorityId !== required)) frozen = unavailablePolicy;
    }
    gate.parent = undefined;
    gate.local = enforceRecordedRules(allowed
      ? new IntersectedSubRunPolicyGate({ parentPolicyGate: frozen, childAllowedTools: allowed })
      : frozen, fact);
  }
}

/** A live policy can restrict a stored rule but cannot erase it. */
export function enforceRecordedRules(gate: PolicyGate, terms?: PolicyTerms): PolicyGate {
  if (!terms?.approvalRequiredTools?.length && !terms?.terminateAfterTools?.length) return gate;
  const bound = policyDeclaration(gate);
  const approvals = terms.approvalRequiredTools?.filter(name => !bound.approvalRequiredTools?.includes(name));
  const stops = terms.terminateAfterTools?.filter(name => !bound.terminateAfterTools?.includes(name));
  if (!approvals?.length && !stops?.length) return gate;
  return new IntersectedSubRunPolicyGate({
    parentPolicyGate: gate, childPolicyGate: new DefaultPolicyGate({
      allowedTools: terms.allowedTools ?? bound.allowedTools, approvalRequiredTools: approvals, terminateAfterTools: stops,
    }),
  });
}

function requestedGate(governance?: PolicyGate, strategy?: PolicyGate) {
  return governance && strategy && strategy !== governance
    ? new IntersectedSubRunPolicyGate({ parentPolicyGate: governance, childPolicyGate: strategy })
    : governance ?? strategy;
}

/** A port that cannot prove its standing authority must not rewrite that authority. */
export function claimPolicy(header: PolicyTerms | undefined, current: PolicyGate | undefined,
  governance?: PolicyGate, strategy?: PolicyGate) {
  const gate = requestedGate(governance, strategy);
  if (!gate) return;
  const terms = policyDeclaration(gate);
  if (!current && header?.policyAuthorityRequired && header.policyAuthorityId !== undefined &&
      terms.policyAuthorityId !== header.policyAuthorityId) return;
  return terms;
}

export function bindPolicy(
  spec: EngineRunSpec,
  supplied: PolicyGate | undefined,
  header?: PersistedRunSpecHeader,
  background?: readonly string[],
  current?: PolicyGate,
  implicit?: boolean,
): { policyGate: PolicyGate; baseGate: PolicyGate; autoGrantStrategyMetaTools: boolean } {
  if (current instanceof ForegroundPolicy) current = current.local;
  if (current === unavailablePolicy) current = undefined;
  // The retained authority already contains the original caller's gate.
  const restriction = spec.toolVisibilityStrategy?.policyGate;
  if (current && supplied === spec.governance?.policyGate) supplied = undefined;
  if (restriction && restriction !== current && (!current || restriction !== spec.governance?.policyGate))
    supplied = requestedGate(supplied, restriction);
  const ceiling = header?.allowedTools;
  const autoGrantStrategyMetaTools = !supplied && (!current || implicit === true) && !background &&
    (!header || (header.autoGrantStrategyMetaTools === true && !header.policyAuthorityRequired));
  // An explicit policy port can replace an unnamed external authority. For a
  // named authority (including built-in rules), require the same identity.
  // A same-source handoff replaces the live port, never its committed ceiling.
  if (current && supplied && supplied.authorityId !== undefined && current.authorityId === supplied.authorityId)
    current = undefined;
  const missing = !current && header?.policyAuthorityRequired &&
    (!supplied || (header.policyAuthorityId !== undefined && policyDeclaration(supplied).policyAuthorityId !== header.policyAuthorityId));
  if (missing) return { policyGate: unavailablePolicy, baseGate: unavailablePolicy, autoGrantStrategyMetaTools: false };
  const baseGate = current ?? supplied ?? new DefaultPolicyGate({ allowedTools: ceiling ?? spec.tools?.map(t => t.name) });
  const allowed = background && ceiling ? ceiling.filter(t => background.includes(t)) : background ?? ceiling;
  const intersect = (supplied && current && supplied !== current) || (allowed && (supplied || current));
  let gate = intersect ? new IntersectedSubRunPolicyGate({
    parentPolicyGate: baseGate,
    ...(current && supplied && current !== supplied ? { childPolicyGate: supplied } : {}),
    ...(allowed ? { childAllowedTools: allowed } : {}),
  }) : baseGate;
  gate = enforceRecordedRules(gate, header);
  return {
    policyGate: gate,
    baseGate,
    autoGrantStrategyMetaTools,
  };
}

/** Strategy helpers are eligible only in their own step, never as grants to later tools or children. */
export function stepPolicy(
  ctx: { readonly spec: EngineRunSpec; readonly policyGate: PolicyGate; readonly autoGrantStrategyMetaTools: boolean;
    readonly allToolsRevoked: boolean; readonly revokedTools: ReadonlySet<string> },
  metaNames: ReadonlySet<string>,
  modelCharges?: PolicyAuthorizationContext["modelCharges"],
): ToolStartControl["policyGate"] {
  const chain = ctx.policyGate;
  if (chain instanceof ForegroundPolicy) {
    const capture = () => {
      const view = chain.capture();
      const gate = stepPolicy({ spec: ctx.spec, policyGate: view.gate, autoGrantStrategyMetaTools: false,
        revokedTools: ctx.revokedTools, allToolsRevoked: ctx.allToolsRevoked }, metaNames, modelCharges);
      return { ...view, gate };
    };
    return {
      [resolveAuthority]: capture, [composedPolicy]: true,
      policyRev: () => chain.policyRev(),
      authorize: request => capture().gate.authorize(request),
      reauthorizeOnAcquire: request => recheckPolicy(capture().gate, request),
    };
  }
  // Retain the unwrapped authority across claims. Unattended disposition
  // applies once, after every restriction has participated in the decision.
  const gate = ctx.spec.unattendedPolicy
    ? wrapPolicyGateWithUnattendedPolicy(ctx.policyGate, ctx.spec.unattendedPolicy) : ctx.policyGate;
  const scope = ctx.spec.foregroundScope;
  const implicitMeta = ctx.autoGrantStrategyMetaTools && metaNames.size > 0;
  if (!scope && !implicitMeta && !modelCharges) return gate;
  const decide = (request: PolicyAuthorizationContext) => {
    const policyRev = gate.policyRev?.() ?? "p0";
    if (scope && ((scope.readOnly && request.effectClass !== "pure_read") ||
        !resourceKeysWithin(scope.resources, request.targetResources))) {
      return { decision: "deny" as const, policyRev, reason: "Outside the foreground delegation's resource or effect ceiling." };
    }
    if (implicitMeta && metaNames.has(request.toolName) && !ctx.allToolsRevoked && !ctx.revokedTools.has(request.toolName)) {
      return { decision: "allow" as const, policyRev };
    }
    return undefined;
  };
  return {
    [composedPolicy]: true,
    policyRev: () => gate.policyRev?.() ?? "p0",
    authorize: request => decide(request) ?? gate.authorize({ ...request, modelCharges }),
    reauthorizeOnAcquire: request => decide(request) ?? recheckPolicy(gate, { ...request, modelCharges }),
  };
}

/** A replacement client may serve the same account. An unrelated local lease cannot replace the recorded root. */
export function matchBudgetAuthority(
  recorded: PersistedBudgetSpec | undefined, candidate?: BudgetLease,
): {
  lease?: BudgetLease;
  root?: import("./retry-and-budget.js").InMemoryBudgetLease;
  restrictions?: readonly PersistedBudgetScopeCap[] | { readonly client: PersistedBudgetScopeCap };
} {
  if (!candidate) return {};
  const local = unwrapInMemoryBudgetLease(candidate);
  if (!recorded) return { lease: candidate };
  const path = recordedBudgetScopes(recorded);
  const restrictions = (offered: readonly PersistedBudgetScopeCap[]) =>
    offered.some((scope, i) => narrowsBudget(path[i], scope)) ? offered : undefined;
  const within = (value: number | undefined, cap: number | undefined) =>
    cap === undefined || (value !== undefined && value <= cap);
  if (recorded.externalAuthorityRequired) {
    const root = candidate instanceof ExternalBudgetLease ? candidate.root : candidate;
    if (local || (recorded.authorityId !== undefined && root.authorityId !== recorded.authorityId)) return {};
    const original = recorded.externalRoot ?? recorded;
    const live = root.snapshot();
    if (original.hardBudget && (!live.hardBudget ||
      !within(live.maxTotalTokens, original.maxTotalTokens) ||
      !within(live.maxCostMicros, original.maxCostMicros))) return {};
    const id = recorded.rootLeaseId;
    if (id === undefined) return { lease: candidate };
    const client = budgetScope(id, live.hardBudget, live.maxTotalTokens, live.maxCostMicros);
    const accepted = budgetScope(id, original.hardBudget, original.maxTotalTokens, original.maxCostMicros);
    return { lease: candidate, ...(narrowsBudget(accepted, client) && { restrictions: { client } }) };
  }
  if (!local || recorded.rootLeaseId === undefined) return {};
  // Match only the common ancestry. A sibling cannot replace this run's own slice.
  const root = local.findMatchingAncestorForScopes(path.map(scope => scope.scopeId))?.node;
  return root ? { root, restrictions: restrictions(root.getLineageScopes()) } : {};
}
