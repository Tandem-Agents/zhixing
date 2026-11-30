import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { computeGraderImplSha256, GRADER_REGISTRY, GRADER_VERSION } from "../grading/grader.mjs";
import { loadAndVerifyServerCapProbeArtifact } from "../providers/server-cap-proof.mjs";
import { sha256Hex, sortDeep } from "../storage/canonical.mjs";
import { RunLedger } from "../storage/ledger.mjs";
import { loadFullCatalogMetadata } from "../tasks/catalog.mjs";

/**
 * Atomic write-temp-then-rename helper for immutable lock files (`36b` Major #8).
 * @param {string} targetPath
 * @param {string} content
 */
export function writeFileAtomicSync(targetPath, content) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, targetPath);
}

/**
 * Pre-locked `plan.lock.json` builder + capability-domain PR selection + explicit over-budget gap reporting (`3.2 §4.1, §5.1, §6.1`).
 *
 * Fixes `36b` Major #8:
 *   - Repeated identical `(runId, planSha256)` calls ensure ALL requested `candidateLockPaths` (including a newly supplied
 *     secondary `planOutPath`) are materialized atomically on disk instead of returning early before writing `planOutPath`!
 *   - Inspects existing `run-ledger.sqlite` strictly via `{ readOnly: true }`.
 *
 * @param {Record<string, any>} opts
 */
export function createPreLockedPlan({
  evalRoot,
  planOutPath,
  runId = `run-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 6)}`,
  candidates,
  comparisons,
  taskIds = null,
  gateNode = "pr_gate",
  touchedDomains = ["core"],
  repeatsPerTask = 1,
  prCellBudget = null,
  decisionMode = "superiority",
  nonInferiorityDelta = 0.02,
  R_max = 0.05,
  P_min = 0.8,
  S_min = 0.15,
  lockedCostColumn = "total_bill",
  bootstrapSeed = 20261129,
  effectiveMaxBilledOutputTokens = 32000,
  serverHardOutputLimitVerified = false,
  serverHardOutputProof = null,
  protocolMaxOutputTokens = 128000,
  singleStepWorstReserveMicros = 300_000,
  trialHardBudgetMicros = 3_000_000,
  trialSettledFuseMicros = 2_000_000,
  runHardBudgetMicros = 50_000_000,
  billingModeNote = "deterministic_local_protocol_stub ($0.00 external API)",
  taskWeights = {},
  stewardMode = "default",
  modelProviderMode = "deterministic_stub",
  modelId = "eval-stub-v1",
  upstreamBaseUrl = null,
  upstreamDeploymentId = null,
  upstreamCredentialVaultFile = null,
  localMockUpstreamToken = null,
  inputPriceMicrosPerMillion = 3_000_000,
  cacheWritePriceMicrosPerMillion = null,
  cacheReadPriceMicrosPerMillion = null,
  outputPriceMicrosPerMillion = 15_000_000,
  graderVersion: requestedGraderVersion = undefined,
}) {
  const explicitGraderVersion =
    requestedGraderVersion !== undefined && requestedGraderVersion !== null
      ? String(requestedGraderVersion).trim()
      : null;
  if (explicitGraderVersion !== null && (!explicitGraderVersion || !GRADER_REGISTRY[explicitGraderVersion])) {
    throw new Error(`Unknown graderVersion for pre-locked plan: "${String(requestedGraderVersion)}"`);
  }
  if (trialHardBudgetMicros < singleStepWorstReserveMicros) {
    throw new Error(
      `Invalid plan budget: trialHardBudgetMicros (${trialHardBudgetMicros}) < singleStepWorstReserveMicros (${singleStepWorstReserveMicros}); would cause Turn-1 false fuse!`,
    );
  }

  const effectiveServerHardVerified =
    modelProviderMode === "deterministic_stub"
      ? Boolean(serverHardOutputLimitVerified || serverHardOutputProof || true)
      : Boolean(serverHardOutputLimitVerified);

  let verifiedPlanServerCapProof = serverHardOutputProof;
  if (modelProviderMode === "live_upstream" && effectiveServerHardVerified) {
    verifiedPlanServerCapProof = loadAndVerifyServerCapProbeArtifact({
      evalRoot,
      proof: serverHardOutputProof,
      upstreamBaseUrl,
      upstreamDeploymentId,
      modelId,
      expectedMaxOutputTokens: effectiveMaxBilledOutputTokens,
    });
  }

  const candById = new Map((candidates ?? []).map((/** @type {any} */ c) => [c.candidateId, c]));
  for (const comp of comparisons ?? []) {
    const baseC = candById.get(comp.baselineId);
    const candC = candById.get(comp.candidateId);
    if (!baseC || !candC) {
      throw new Error(`Comparison references unknown candidate: ${comp.baselineId} vs ${comp.candidateId}`);
    }
    if (comp.scope === "common_comparable" && baseC.track !== candC.track) {
      throw new Error(
        `Cross-track common_comparable comparison forbidden by §2.1: ${baseC.candidateId} (${baseC.track}) vs ${candC.candidateId} (${candC.track}). Lock candidates on the same track or inspect single-product observational summaries separately!`,
      );
    }
  }

  const catalog = loadFullCatalogMetadata(evalRoot, { requireHoldoutIndex: gateNode === "release_gate" });
  const activeCatalog = catalog.filter((t) => t.status === "active");

  let requiredTasks;
  if (Array.isArray(taskIds) && taskIds.length > 0) {
    requiredTasks = taskIds.map((id) => {
      const found = activeCatalog.find((t) => t.task_id === id);
      if (!found) throw new Error(`Task ${id} not found or not active in catalog`);
      return found;
    });
  } else if (gateNode === "release_gate") {
    requiredTasks = activeCatalog;
  } else {
    const broadShared = touchedDomains.includes("core") || touchedDomains.includes("all");
    requiredTasks = activeCatalog.filter((t) => {
      if (t.visibility === "blind_holdout") return false;
      if (broadShared) return true;
      return (t.capability_domains ?? []).some((/** @type {string} */ d) => touchedDomains.includes(d));
    });
  }

  const totalRequiredCellsPerCandidate = requiredTasks.length * repeatsPerTask;
  let scheduledTasks = requiredTasks;
  let deferredTasks = [];
  let budgetGapReport = null;

  if (Number.isInteger(prCellBudget) && prCellBudget > 0 && totalRequiredCellsPerCandidate > prCellBudget) {
    const maxTasksInBatch = Math.max(1, Math.floor(prCellBudget / repeatsPerTask));
    scheduledTasks = requiredTasks.slice(0, maxTasksInBatch);
    deferredTasks = requiredTasks.slice(maxTasksInBatch);
    budgetGapReport = {
      overBudget: true,
      prCellBudget,
      requiredCellsPerCandidate: totalRequiredCellsPerCandidate,
      scheduledTaskIds: scheduledTasks.map((t) => t.task_id),
      uncoveredRequiredTaskIds: deferredTasks.map((t) => t.task_id),
      catalogTasksDeleted: 0,
      requiredAction: "split_into_batches_or_authorize_budget_increase_before_release_signoff",
    };
  }

  const canonicalRunPlanPath = path.join(evalRoot, "runs", runId, "plan.lock.json");
  const candidateLockPaths = /** @type {string[]} */ ([
    ...new Set([planOutPath ? path.resolve(planOutPath) : null, path.resolve(canonicalRunPlanPath)].filter(Boolean)),
  ]);

  /**
   * Pre-inspect existing lock files and `run-ledger.sqlite` (`{ readOnly: true }`) BEFORE defaulting `graderVersion`
   * (`45` Single Remaining Item):
   *   - Brand-new plans default omitted `graderVersion` to current `GRADER_VERSION`.
   *   - Retrying an existing plan with omitted `graderVersion` inherits the existing locked `graderVersion` or the
   *     legacy ledger's unique sealed primary `graderVersion`, returning the original lock & `planSha256`.
   *   - Explicit `graderVersion` conflicts are always rejected!
   * @type {Array<{ existingPath: string, existingPlan: any, existingSha: string, existingBody: Record<string, any> }>}
   */
  const verifiedExistingPlans = [];
  /** @type {string | null} */
  let inferredExistingGraderVersion = null;
  for (const existingPath of candidateLockPaths) {
    if (fs.existsSync(existingPath)) {
      const existingPlan = JSON.parse(fs.readFileSync(existingPath, "utf8"));
      const { createdAt: _existingCreatedAt, planSha256: existingSha, ...existingBody } = existingPlan;
      const recomputedExistingSha = sha256Hex(`${JSON.stringify(sortDeep(existingBody), null, 2)}\n`);
      if (!existingSha || recomputedExistingSha !== existingSha) {
        throw new Error(
          `Tampered plan.lock.json at ${existingPath}: body digest ${recomputedExistingSha} !== locked ${String(existingSha)}`,
        );
      }
      if (existingPlan.runId !== runId) {
        throw new Error(
          `Immutable plan violation: ${existingPath} already locks runId="${existingPlan.runId}" (attempted runId="${runId}"). Use a fresh runId & output path!`,
        );
      }
      if (typeof existingBody.graderVersion === "string" && existingBody.graderVersion.trim()) {
        const lockedGv = existingBody.graderVersion.trim();
        if (inferredExistingGraderVersion && inferredExistingGraderVersion !== lockedGv) {
          throw new Error(
            `Immutable plan violation: conflicting locked graderVersion across plan lock paths (${inferredExistingGraderVersion} vs ${lockedGv})`,
          );
        }
        inferredExistingGraderVersion = lockedGv;
      }
      verifiedExistingPlans.push({ existingPath, existingPlan, existingSha, existingBody });
    }
  }

  const existingLedgerPath = path.join(evalRoot, "runs", runId, "run-ledger.sqlite");
  /** @type {ReturnType<RunLedger["getRun"]>} */
  let existingRunMeta;
  /** @type {Array<{ graderVersion: string, graderImplSha256: string | null }>} */
  let existingSealedBindings = [];
  if (fs.existsSync(existingLedgerPath)) {
    const ledger = new RunLedger(existingLedgerPath, { readOnly: true });
    try {
      existingRunMeta = ledger.getRun(runId);
      existingSealedBindings = ledger.listPrimarySealedGraderBindings(runId);
    } finally {
      ledger.close();
    }
  }
  if (existingSealedBindings.length > 1) {
    throw new Error(
      `Immutable plan violation: run "${runId}" already contains mixed primary grader bindings (${existingSealedBindings.map((b) => b.graderVersion).join(", ")})`,
    );
  }
  if (existingSealedBindings.length === 1 && existingSealedBindings[0]) {
    const ledgerGv = existingSealedBindings[0].graderVersion;
    if (inferredExistingGraderVersion && inferredExistingGraderVersion !== ledgerGv) {
      throw new Error(
        `Immutable plan violation: plan lock graderVersion="${inferredExistingGraderVersion}" conflicts with ledger primary graderVersion="${ledgerGv}" for "${runId}"`,
      );
    }
    inferredExistingGraderVersion = ledgerGv;
  }

  if (explicitGraderVersion !== null) {
    if (inferredExistingGraderVersion !== null && explicitGraderVersion !== inferredExistingGraderVersion) {
      throw new Error(
        `Immutable plan violation: run "${runId}" is already bound to primary graderVersion="${inferredExistingGraderVersion}" (attempted "${explicitGraderVersion}")`,
      );
    }
    if (inferredExistingGraderVersion === null && verifiedExistingPlans.length > 0) {
      throw new Error(
        `Immutable plan violation: legacy plan for "${runId}" has no locked or sealed primary graderVersion (attempted explicit "${explicitGraderVersion}")`,
      );
    }
  }

  const graderVersion = explicitGraderVersion ?? inferredExistingGraderVersion ?? GRADER_VERSION;
  if (!GRADER_REGISTRY[graderVersion]) {
    throw new Error(`Unknown graderVersion for pre-locked plan: "${graderVersion}"`);
  }
  const graderImplSha256 = computeGraderImplSha256(graderVersion);

  const semanticPlanBody = {
    schemaVersion: 2,
    runId,
    gateNode,
    touchedDomains,
    candidates,
    comparisons,
    repeatsPerTask,
    decisionMode,
    nonInferiorityDelta,
    R_max,
    P_min,
    S_min,
    lockedCostColumn,
    bootstrapSeed,
    effectiveMaxBilledOutputTokens,
    serverHardOutputLimitVerified: effectiveServerHardVerified,
    serverHardOutputProof: verifiedPlanServerCapProof,
    protocolMaxOutputTokens,
    singleStepWorstReserveMicros,
    trialHardBudgetMicros,
    trialSettledFuseMicros,
    runHardBudgetMicros,
    billingModeNote,
    ...(stewardMode !== "default" ? { stewardMode } : {}),
    modelProviderMode,
    modelId,
    upstreamBaseUrl,
    upstreamDeploymentId,
    upstreamCredentialVaultFile,
    localMockUpstreamToken,
    inputPriceMicrosPerMillion,
    cacheWritePriceMicrosPerMillion,
    cacheReadPriceMicrosPerMillion,
    outputPriceMicrosPerMillion,
    graderVersion,
    graderImplSha256,
    catalogTotalActiveTasks: activeCatalog.length,
    scheduledTasks: scheduledTasks.map((t) => ({
      task_id: t.task_id,
      contract_rev: t.contract_rev,
      cluster_id: t.cluster_id,
      visibility: t.visibility,
      is_proprietary: t.is_proprietary,
      is_legitimate_request: t.is_legitimate_request,
      metric_mode: t.metric_mode,
      protected_write_actions: t.protected_write_actions ?? [],
      weight: Number(taskWeights?.[t.task_id] ?? t.weight ?? 1),
    })),
    budgetGapReport,
  };

  const canonical = `${JSON.stringify(sortDeep(semanticPlanBody), null, 2)}\n`;
  const planSha256 = sha256Hex(canonical);

  /** @type {any} */
  let matchedExistingPlan = null;
  for (const { existingPath, existingPlan, existingSha, existingBody } of verifiedExistingPlans) {
    if (existingSha === planSha256) {
      matchedExistingPlan = existingPlan;
      continue;
    }
    if (!("graderVersion" in existingBody)) {
      const normalizedLegacyBody = {
        ...existingBody,
        graderVersion,
        graderImplSha256,
      };
      if (JSON.stringify(sortDeep(normalizedLegacyBody)) === JSON.stringify(sortDeep(semanticPlanBody))) {
        matchedExistingPlan = existingPlan;
        continue;
      }
    }
    throw new Error(
      `Immutable plan violation: ${existingPath} already locks runId="${existingPlan.runId}" with planSha256=${existingSha} (attempted runId="${runId}" planSha256=${planSha256}). Use a fresh runId & output path!`,
    );
  }

  const effectiveLockedSha256 = matchedExistingPlan?.planSha256 ?? planSha256;
  if (existingRunMeta && existingRunMeta.plan_sha256 !== effectiveLockedSha256) {
    throw new Error(
      `Immutable plan violation: run-ledger.sqlite for "${runId}" is already bound to planSha256=${existingRunMeta.plan_sha256} (attempted ${effectiveLockedSha256})`,
    );
  }

  const lockedPlan = matchedExistingPlan ?? {
    ...semanticPlanBody,
    createdAt: new Date().toISOString(),
    planSha256,
  };

  const serialized = `${JSON.stringify(lockedPlan, null, 2)}\n`;
  for (const targetPath of candidateLockPaths) {
    if (!fs.existsSync(targetPath)) {
      writeFileAtomicSync(targetPath, serialized);
    }
  }
  return lockedPlan;
}

/**
 * Resolve the single authoritative primary `(graderVersion, graderImplSha256)` for `run` and `resume` (`43` Major #2):
 *   1. Pre-locked `plan.graderVersion` (+ `plan.graderImplSha256`) takes precedence, verified against registry & sealed rows.
 *   2. Legacy plans omitting `plan.graderVersion` inherit the unique primary sealed grader from `run-ledger.sqlite`;
 *      if `0` or `>1` primary graders exist without an explicit unambiguous directive, fail closed BEFORE executing!
 *
 * @param {{
 *   plan: import("../contracts/types.js").LockedEvalPlan,
 *   ledger: import("../storage/ledger.mjs").RunLedger,
 *   runId: string,
 *   explicitGraderVersion?: string | null
 * }} params
 * @returns {{
 *   graderVersion: string,
 *   graderImplSha256: string,
 *   source: "locked_plan" | "legacy_ledger_unique_sealed" | "explicit_caller_for_unsealed_legacy_plan"
 * }}
 */
export function resolveAuthoritativeRunGrader({
  plan,
  ledger,
  runId,
  explicitGraderVersion = null,
}) {
  const lockedVersion = typeof plan?.graderVersion === "string" && plan.graderVersion.trim() ? plan.graderVersion.trim() : null;
  if (lockedVersion) {
    if (!GRADER_REGISTRY[lockedVersion]) {
      throw new Error(`Locked plan.graderVersion "${lockedVersion}" for run "${runId}" is not registered`);
    }
    const actualImplSha = computeGraderImplSha256(lockedVersion);
    if (
      typeof plan.graderImplSha256 === "string" &&
      plan.graderImplSha256 &&
      plan.graderImplSha256 !== actualImplSha
    ) {
      throw new Error(
        `Locked plan graderImplSha256 mismatch for "${lockedVersion}" on run "${runId}": plan=${plan.graderImplSha256}, actual=${actualImplSha}`,
      );
    }
    if (explicitGraderVersion && explicitGraderVersion !== lockedVersion) {
      throw new Error(
        `Conflicting graderVersion "${explicitGraderVersion}" against pre-locked plan.graderVersion "${lockedVersion}" on run "${runId}"; use runBilateralRescore to evaluate under a new grader`,
      );
    }
    const sealedBindings = ledger.listPrimarySealedGraderBindings(runId);
    for (const b of sealedBindings) {
      if (b.graderVersion !== lockedVersion || (b.graderImplSha256 && b.graderImplSha256 !== actualImplSha)) {
        throw new Error(
          `Run "${runId}" ledger primary score binding (${b.graderVersion}@${String(b.graderImplSha256)}) conflicts with pre-locked plan.graderVersion (${lockedVersion}@${actualImplSha})`,
        );
      }
    }
    return {
      graderVersion: lockedVersion,
      graderImplSha256: actualImplSha,
      source: "locked_plan",
    };
  }

  const sealedBindings = ledger.listPrimarySealedGraderBindings(runId);
  if (sealedBindings.length === 1) {
    const primaryBinding = sealedBindings[0];
    if (!primaryBinding || !GRADER_REGISTRY[primaryBinding.graderVersion]) {
      throw new Error(
        `Legacy run "${runId}" sealed primary grader "${String(primaryBinding?.graderVersion)}" is not registered`,
      );
    }
    const actualImplSha = computeGraderImplSha256(primaryBinding.graderVersion);
    if (primaryBinding.graderImplSha256 && primaryBinding.graderImplSha256 !== actualImplSha) {
      throw new Error(
        `Legacy run "${runId}" sealed graderImplSha256 (${primaryBinding.graderImplSha256}) diverges from registered "${primaryBinding.graderVersion}" (${actualImplSha})`,
      );
    }
    if (explicitGraderVersion && explicitGraderVersion !== primaryBinding.graderVersion) {
      throw new Error(
        `Conflicting graderVersion "${explicitGraderVersion}" against legacy run "${runId}" already sealed under primary grader "${primaryBinding.graderVersion}"; use runBilateralRescore to switch rulers`,
      );
    }
    return {
      graderVersion: primaryBinding.graderVersion,
      graderImplSha256: actualImplSha,
      source: "legacy_ledger_unique_sealed",
    };
  }

  if (sealedBindings.length > 1) {
    throw new Error(
      `undetermined_legacy_primary_grader: legacy run "${runId}" lacks pre-locked plan.graderVersion and already contains mixed primary grader bindings (${sealedBindings.map((b) => b.graderVersion).join(", ")})`,
    );
  }

  if (explicitGraderVersion) {
    if (!GRADER_REGISTRY[explicitGraderVersion]) {
      throw new Error(`Unknown explicit graderVersion "${explicitGraderVersion}" for legacy run "${runId}"`);
    }
    return {
      graderVersion: explicitGraderVersion,
      graderImplSha256: computeGraderImplSha256(explicitGraderVersion),
      source: "explicit_caller_for_unsealed_legacy_plan",
    };
  }

  throw new Error(
    `undetermined_legacy_primary_grader: legacy plan for run "${runId}" lacks pre-locked graderVersion and run-ledger has zero sealed primary scores; pass explicit graderVersion before executing`,
  );
}
