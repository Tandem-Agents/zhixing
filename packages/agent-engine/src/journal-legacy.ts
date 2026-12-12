import { createHash } from "node:crypto";
import { IdempotencyConflictError, type CanonicalItem, type EngineRunSpec, type JournalPort,
  type JournalRunSnapshot, type SubRunSpec } from "./contracts.js";
import type { CallIdentity } from "./call-identity.js";
import { canonicalJsonStringify } from "./schema-validator.js";
import { describeVisibility, legacyStrategySettings, recordedVisibility } from "./strategy-binding.js";
import { runSpecSettings } from "./run-spec.js";

const digest = (value: unknown) => createHash("sha256").update(canonicalJsonStringify(value)).digest("hex");
const equal = (a: unknown, b: unknown) => canonicalJsonStringify(a ?? null) === canonicalJsonStringify(b ?? null);

/** Only a committed legacy identity may be retried. Never create an opening from a historical encoding. */
export async function verifyStoredOpening({
  journal, snapshot, request, spec, active, history, priorHistory, child, current, descriptors, error,
}: {
  journal: JournalPort;
  snapshot: JournalRunSnapshot;
  request: Parameters<JournalPort["openRun"]>[0];
  spec: EngineRunSpec;
  active?: EngineRunSpec;
  history: readonly CanonicalItem[];
  priorHistory?: readonly CanonicalItem[];
  child?: Pick<SubRunSpec, "budgetSlice">;
  current: Readonly<Record<string, unknown>>;
  descriptors: readonly unknown[];
  error: unknown;
}) {
  const known = snapshot.persistedSpec;
  const settings = runSpecSettings(spec);
  const legacy = legacyStrategySettings(settings.toolVisibility);
  const reopen = (payloadDigest: string) => journal.openRun({ ...request, payloadDigest });
  if (snapshot.openPayloadDigest?.startsWith("engine-open-v2:")) {
    if (known?.toolIdentities) throw error;
    const { toolVisibility: _visibility, visibilityPolicy: _policy, governance: _governance, ...previous } = current;
    if (snapshot.openPayloadDigest !== "engine-open-v2:" + digest({ ...previous, ...legacy })) throw error;
    return reopen(snapshot.openPayloadDigest);
  }
  if (!known && !active) throw error;
  if (!equal(known?.unattendedPolicy, spec.unattendedPolicy) ||
      !equal(known?.parentRunId, spec.parentRunId) || !equal(known?.subRunDepth, spec.subRunDepth) ||
      !equal(known?.target.toolCallIdPatternSource, settings.target.toolCallIdPatternSource) ||
      !equal(known?.target.toolCallIdPatternFlags, settings.target.toolCallIdPatternFlags)) throw error;
  if (!child && (!priorHistory || !equal(priorHistory, history))) throw error;
  if (child?.budgetSlice) {
    const limits = child.budgetSlice;
    if ((limits.maxTotalTokens !== undefined && known?.budgetSpec?.maxTotalTokens !== limits.maxTotalTokens) ||
        (limits.maxCostMicros !== undefined && known?.budgetSpec?.maxCostMicros !== limits.maxCostMicros)) throw error;
  }
  if (spec.tools?.some(t => t.supportsIdempotentReplay || t.supportsCasPrecondition || t.isBatchWrapper ||
      t.projectForegroundResult || t.foregroundSystemPrompt !== undefined)) throw error;
  const previous = recordedVisibility(known) ?? (active?.toolVisibilityStrategy && describeVisibility(active.toolVisibilityStrategy));
  if (!equal(legacyStrategySettings(previous), legacy)) throw error;
  const old = {
    target: spec.target, systemPrompt: spec.systemPrompt ?? "", input: spec.input, catalogRev: spec.catalogRev ?? "catalog-rev-1",
    maxOutputTokens: spec.maxOutputTokens ?? null, temperature: spec.temperature ?? null, stopSequences: spec.stopSequences ?? null,
    pricing: spec.pricing ?? null, pricingKnown: spec.pricingKnown ?? spec.pricing !== undefined,
    lossyModalityPolicy: spec.lossyModalityPolicy ?? "reject", exposeRawReasoningProgress: spec.exposeRawReasoningProgress === true,
    initialContext: spec.initialContext ?? null, limits: spec.limits ?? null, branchId: spec.branchId ?? "main",
    metadata: spec.metadata ?? null, toolVisibilityStrategyId: spec.toolVisibilityStrategy?.id ?? null,
    contextTransformId: spec.contextTransform?.id ?? null, tools: descriptors,
  };
  const hashes = Object.keys(legacy).length ? [digest({ ...old, ...legacy }), digest(old)] : [digest(old)];
  for (const hash of hashes) {
    if (snapshot.openPayloadDigest !== undefined && snapshot.openPayloadDigest !== hash) continue;
    try { return await reopen(hash); }
    catch (err) {
      if (!(err instanceof IdempotencyConflictError) && (err as { code?: string })?.code !== "idempotency_conflict") throw err;
    }
  }
  throw error;
}

/** Model roots always win. Old leaves need both parent and provider evidence, not a suffix alone. */
export function storedCallOrigin(
  call: CallIdentity & { sourceIndex?: number }, roots: ReadonlySet<string>,
  parents: ReadonlyMap<string, CallIdentity & { sourceIndex: number }>,
) {
  if (call.nested || roots.has(call.callKey)) return call.nested;
  const suffix = /:(?:item|nested):(\d+)$/u.exec(call.callKey);
  if (!suffix) return;
  const parent = parents.get(call.callKey.slice(0, suffix.index));
  if (parent && (call.sourceIndex === undefined || parent.sourceIndex === call.sourceIndex) &&
      call.providerCallId === parent.providerCallId + suffix[0]) {
    return { parentCallKey: parent.callKey, index: Number(suffix[1]) };
  }
}
