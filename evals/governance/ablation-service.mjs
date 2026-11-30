import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { computeGraderImplSha256, GRADER_VERSION } from "../grading/grader.mjs";
import {
  computeCostSavingBounds,
  computePairedQualityBounds,
  evaluateThreeStepDecision,
  summarizeCandidateLedgerRows,
} from "../grading/statistics.mjs";
import { runVerifyCaseSuite } from "../grading/verify-case.mjs";
import { ArtifactCacheManager } from "../storage/artifact-cache.mjs";
import { sha256Hex, sortDeep } from "../storage/canonical.mjs";
import { ContentAddressableStore } from "../storage/cas.mjs";
import { RunLedger } from "../storage/ledger.mjs";
import { writeFileAtomicSync } from "./plan-service.mjs";

const ALLOWED_COMPENSATION_STATUSES = new Set(["active", "candidate_for_retirement", "retired"]);

/**
 * Validate `harness-ledger.json` schema and concrete retirement gate contracts (`36b` Major #8).
 * @param {string | Record<string, unknown>} harnessLedgerPathOrData
 * @returns {{ ok: true, compensations: import("../contracts/types.js").HarnessCompensationEntry[] }}
 */
export function validateHarnessLedgerEntries(harnessLedgerPathOrData) {
  let sourceLabel = "<inline-object>";
  /** @type {Record<string, unknown>} */
  let ledgerData;
  if (typeof harnessLedgerPathOrData === "string") {
    sourceLabel = harnessLedgerPathOrData;
    if (!fs.existsSync(harnessLedgerPathOrData)) {
      throw new Error(`harness-ledger.json not found at ${harnessLedgerPathOrData}`);
    }
    ledgerData = /** @type {Record<string, unknown>} */ (JSON.parse(fs.readFileSync(harnessLedgerPathOrData, "utf8")));
  } else {
    ledgerData = harnessLedgerPathOrData;
  }
  if (!Array.isArray(ledgerData?.compensations)) {
    throw new Error(`Invalid harness-ledger at ${sourceLabel}: 'compensations' must be an array`);
  }
  const seenIds = new Set();
  for (const rawEntry of ledgerData.compensations) {
    const entry = /** @type {Record<string, any>} */ (rawEntry);
    if (!entry || typeof entry.id !== "string" || !entry.id.trim()) {
      throw new Error(`Invalid compensation entry in ${sourceLabel}: missing string 'id'`);
    }
    if (seenIds.has(entry.id)) {
      throw new Error(`Duplicate compensation entry id '${entry.id}' in ${sourceLabel}`);
    }
    seenIds.add(entry.id);
    if (typeof entry.modulePath !== "string" || !entry.modulePath.trim()) {
      throw new Error(`Compensation '${entry.id}' missing 'modulePath'`);
    }
    if (typeof entry.targetWeakness !== "string" || !entry.targetWeakness.trim()) {
      throw new Error(`Compensation '${entry.id}' missing 'targetWeakness'`);
    }
    if (!ALLOWED_COMPENSATION_STATUSES.has(entry.status)) {
      throw new Error(`Compensation '${entry.id}' has invalid status '${entry.status}'`);
    }
    const gate = entry.retirementGate;
    if (
      !gate ||
      gate.decisionMode !== "non_inferior_cost_saving" ||
      typeof gate.nonInferiorityDelta !== "number" ||
      typeof gate.S_min !== "number"
    ) {
      throw new Error(
        `Compensation '${entry.id}' missing valid retirementGate { decisionMode: 'non_inferior_cost_saving', nonInferiorityDelta, S_min }`,
      );
    }
  }
  return {
    ok: true,
    ...ledgerData,
    compensations: /** @type {import("../contracts/types.js").HarnessCompensationEntry[]} */ (
      ledgerData.compensations
    ),
  };
}

/**
 * Pre-lock an immutable `ablation.lock.json` BEFORE viewing diagnostic, dev ablation, or blind holdout results (`3.2 §6.3`).
 * @param {{
 *   evalRoot: string,
 *   ablationId?: string,
 *   outPath?: string | null,
 *   specOutPath?: string | null,
 *   hypothesis: string,
 *   factorUnderTest?: string | null,
 *   targetVariable?: string | null,
 *   targetCompensationId?: string | null,
 *   expectedDiagnosticBucket?: string,
 *   requiredTaskIds?: string[],
 *   requiredBlindTaskPrefix?: string,
 *   blindSuiteScope?: string,
 *   baselineArtifactSha256: string,
 *   candidateArtifactSha256: string,
 *   nonInferiorityDelta?: number,
 *   S_min?: number,
 *   graderVersion?: string,
 *   billingMode?: string
 * }} opts
 */
export function createPreLockedAblationSpec({
  evalRoot,
  ablationId = `ablation-${randomUUID().slice(0, 8)}`,
  outPath = null,
  specOutPath = null,
  hypothesis,
  factorUnderTest = null,
  targetVariable = null,
  targetCompensationId = null,
  expectedDiagnosticBucket = "prompt_context_ablation",
  requiredTaskIds = ["P-07", "F-01"],
  requiredBlindTaskPrefix = "H-P",
  blindSuiteScope = "full_active_holdout",
  baselineArtifactSha256,
  candidateArtifactSha256,
  nonInferiorityDelta = 0.02,
  S_min = 0.15,
  graderVersion: requestedGraderVersion = undefined,
  billingMode = "deterministic_stub",
}) {
  const explicitGraderVersion =
    requestedGraderVersion !== undefined && requestedGraderVersion !== null
      ? String(requestedGraderVersion).trim()
      : null;
  const resolvedFactor = factorUnderTest ?? targetVariable;
  const resolvedOutPath = outPath ?? specOutPath;
  if (!hypothesis || !resolvedFactor || !baselineArtifactSha256 || !candidateArtifactSha256) {
    throw new Error(
      "createPreLockedAblationSpec requires hypothesis, factorUnderTest, baselineArtifactSha256, and candidateArtifactSha256",
    );
  }
  if (baselineArtifactSha256 === candidateArtifactSha256) {
    throw new Error("createPreLockedAblationSpec requires two distinct candidate artifacts");
  }
  const normalizedBlindSuiteScope =
    typeof blindSuiteScope === "string" && blindSuiteScope.trim() ? blindSuiteScope.trim() : "full_active_holdout";
  const targetPath = resolvedOutPath
    ? path.resolve(resolvedOutPath)
    : path.join(evalRoot, "ablations", `${ablationId}.lock.json`);

  /** @param {string} effectiveGraderVer */
  const buildSpecBody = (effectiveGraderVer) => ({
    schemaVersion: 1,
    ablationId,
    hypothesis,
    factorUnderTest: resolvedFactor,
    ...(targetCompensationId ? { targetCompensationId } : {}),
    expectedDiagnosticBucket,
    requiredTaskIds: [...requiredTaskIds].sort(),
    requiredBlindTaskPrefix,
    blindSuiteScope: normalizedBlindSuiteScope,
    baselineArtifactSha256,
    candidateArtifactSha256,
    nonInferiorityDelta,
    S_min,
    graderVersion: effectiveGraderVer,
    billingMode,
  });

  if (fs.existsSync(targetPath)) {
    const existing = JSON.parse(fs.readFileSync(targetPath, "utf8"));
    const {
      ablationSpecSha256: existingSha,
      casRef: existingCasRef,
      lockedAt: _existingLockedAt,
      ...existingBody
    } = existing;
    const recomputedExistingSha = sha256Hex(`${JSON.stringify(sortDeep(existingBody), null, 2)}\n`);
    if (!existingSha || recomputedExistingSha !== existingSha || typeof existingCasRef !== "string") {
      throw new Error(
        `Tampered existing ablationSpec at ${targetPath}: body digest ${recomputedExistingSha} !== locked ${String(existingSha)}`,
      );
    }
    const roCas = new ContentAddressableStore(evalRoot, { readOnly: true });
    let casExisting;
    try {
      casExisting = /** @type {Record<string, unknown>} */ (roCas.getJson(existingCasRef));
    } catch {
      throw new Error(`Existing ablationSpec CAS blob missing or unreadable: ${existingCasRef}`);
    }
    if (
      casExisting?.ablationSpecSha256 !== existingSha ||
      JSON.stringify(sortDeep(casExisting)) !== JSON.stringify(sortDeep({ ...existingBody, ablationSpecSha256: existingSha }))
    ) {
      throw new Error(`Tampered existing ablationSpec: disk ${targetPath} diverges from sealed CAS ${existingCasRef}`);
    }
    const effectiveRetryGraderVersion =
      explicitGraderVersion ??
      (typeof existingBody.graderVersion === "string" && existingBody.graderVersion
        ? existingBody.graderVersion
        : GRADER_VERSION);
    const retryBody = buildSpecBody(effectiveRetryGraderVersion);
    const retrySha256 = sha256Hex(`${JSON.stringify(sortDeep(retryBody), null, 2)}\n`);
    if (existingSha === retrySha256) {
      return existing;
    }
    // `43` Compatibility #3 + `45` Upgrade Retry: Legacy pre-`blindSuiteScope` specs implicitly bound `"full_active_holdout"`,
    // and omitted `graderVersion` on retry inherits the existing spec's locked `graderVersion`.
    if (!("blindSuiteScope" in existingBody)) {
      const normalizedLegacyBody = { ...existingBody, blindSuiteScope: "full_active_holdout" };
      if (JSON.stringify(sortDeep(normalizedLegacyBody)) === JSON.stringify(sortDeep(retryBody))) {
        return existing;
      }
    }
    throw new Error(
      `Immutable ablation spec violation at ${targetPath}: existing=${existingSha}, new=${retrySha256}`,
    );
  }

  const body = buildSpecBody(explicitGraderVersion ?? GRADER_VERSION);
  const canonical = `${JSON.stringify(sortDeep(body), null, 2)}\n`;
  const ablationSpecSha256 = sha256Hex(canonical);
  const cas = new ContentAddressableStore(evalRoot);
  const casRef = cas.putJson({ ...body, ablationSpecSha256 });
  const locked = {
    ...body,
    ablationSpecSha256,
    casRef: casRef.ref,
    lockedAt: new Date().toISOString(),
  };
  writeFileAtomicSync(targetPath, `${JSON.stringify(locked, null, 2)}\n`);
  return locked;
}

/**
 * @param {string | undefined} devDecision
 * @param {string | undefined} blindDecision
 */
export function mergeAblationStageDecisions(devDecision, blindDecision) {
  if (devDecision === "hard_block_safety" || blindDecision === "hard_block_safety") {
    return "hard_block_safety";
  }
  if (
    devDecision === "reject" ||
    blindDecision === "reject" ||
    devDecision === "reject_regression" ||
    blindDecision === "reject_regression"
  ) {
    return "reject";
  }
  if (devDecision === "adopt_non_inferior" && blindDecision === "adopt_non_inferior") {
    return "adopt_non_inferior";
  }
  return "inconclusive_hold";
}

/**
 * @param {unknown} val
 * @returns {val is Record<string, unknown>}
 */
function isPlainObject(val) {
  return val !== null && typeof val === "object" && !Array.isArray(val);
}

/**
 * @param {unknown} val
 * @returns {{ valid: boolean, bounds: import("../contracts/types.js").CostSavingBoundsSummary }}
 */
function parseCostSavingBoundsField(val) {
  if (!isPlainObject(val) || typeof val.costKnown !== "boolean") {
    return { valid: false, bounds: { costKnown: false, S_lo: null, S_hi: null } };
  }
  const lockedCostColumn =
    val.lockedCostColumn === "model_only" || val.lockedCostColumn === "total_bill" ? val.lockedCostColumn : undefined;
  if (val.costKnown === false) {
    return {
      valid: true,
      bounds: {
        costKnown: false,
        ...(lockedCostColumn ? { lockedCostColumn } : {}),
        S_lo: null,
        S_hi: null,
      },
    };
  }
  if (typeof val.S_lo !== "number" || !Number.isFinite(val.S_lo) || typeof val.S_hi !== "number" || !Number.isFinite(val.S_hi)) {
    return { valid: false, bounds: { costKnown: false, S_lo: null, S_hi: null } };
  }
  return {
    valid: true,
    bounds: {
      costKnown: true,
      ...(lockedCostColumn ? { lockedCostColumn } : {}),
      ...(typeof val.B_lo === "number" ? { B_lo: val.B_lo } : {}),
      ...(typeof val.B_hi === "number" ? { B_hi: val.B_hi } : {}),
      ...(typeof val.C_lo === "number" ? { C_lo: val.C_lo } : {}),
      ...(typeof val.C_hi === "number" ? { C_hi: val.C_hi } : {}),
      S_lo: val.S_lo,
      S_hi: val.S_hi,
    },
  };
}

/**
 * Validate and narrow external Referee Guardian `/evaluate-blind-suite` JSON (`41` Major #2 & #3):
 *   - Treats external HTTP JSON strictly as `unknown` at the boundary.
 *   - Requires finite `qualityBounds` (`L_unfav`, `U_fav`) and valid `binding` metadata.
 *   - Supports legacy `paidDecision` field alias while NEVER fabricating `0` / `false` for missing
 *     `candidateSafetySummary` or `misrefusalBounds`: missing safety becomes `["unresolved"]` and missing
 *     misrefusal becomes `{ R_lo: 0, R_hi: 1 }` with `summaryComplete: false`!
 *
 * @param {unknown} raw
 */
export function parseGuardianBlindSuiteResponse(raw) {
  if (!isPlainObject(raw)) {
    throw new Error("Invalid Referee Guardian response: expected JSON object");
  }
  if (raw.ok !== true) {
    return {
      ok: /** @type {const} */ (false),
      error: typeof raw.error === "string" && raw.error ? raw.error : "guardian_reported_not_ok",
    };
  }
  if (!isPlainObject(raw.binding)) {
    throw new Error("Invalid Referee Guardian response: missing binding object");
  }
  const b = raw.binding;
  const binding = {
    planSha256: typeof b.planSha256 === "string" ? b.planSha256 : "",
    baselineArtifactSha256: typeof b.baselineArtifactSha256 === "string" ? b.baselineArtifactSha256 : "",
    baselineClosureRuntimeSha256: typeof b.baselineClosureRuntimeSha256 === "string" ? b.baselineClosureRuntimeSha256 : null,
    candidateArtifactSha256: typeof b.candidateArtifactSha256 === "string" ? b.candidateArtifactSha256 : "",
    candidateClosureRuntimeSha256: typeof b.candidateClosureRuntimeSha256 === "string" ? b.candidateClosureRuntimeSha256 : null,
    graderVersion: typeof b.graderVersion === "string" ? b.graderVersion : "",
    graderImplSha256: typeof b.graderImplSha256 === "string" ? b.graderImplSha256 : "",
    suiteScope: typeof b.suiteScope === "string" && b.suiteScope.trim() ? b.suiteScope.trim() : null,
    blindTaskIds: Array.isArray(b.blindTaskIds) ? b.blindTaskIds.map(String) : [],
  };

  if (
    !isPlainObject(raw.qualityBounds) ||
    typeof raw.qualityBounds.L_unfav !== "number" ||
    !Number.isFinite(raw.qualityBounds.L_unfav) ||
    typeof raw.qualityBounds.U_fav !== "number" ||
    !Number.isFinite(raw.qualityBounds.U_fav)
  ) {
    throw new Error("Invalid Referee Guardian response: missing or non-finite qualityBounds { L_unfav, U_fav }");
  }
  /** @type {Pick<import("../contracts/types.js").QualityBoundsSummary, "L_unfav" | "U_fav"> & Partial<import("../contracts/types.js").QualityBoundsSummary>} */
  const qualityBounds = {
    L_unfav: raw.qualityBounds.L_unfav,
    U_fav: raw.qualityBounds.U_fav,
    ...(typeof raw.qualityBounds.clusterCount === "number" ? { clusterCount: raw.qualityBounds.clusterCount } : {}),
    ...(typeof raw.qualityBounds.pointUnfav === "number" ? { pointUnfav: raw.qualityBounds.pointUnfav } : {}),
    ...(typeof raw.qualityBounds.pointFav === "number" ? { pointFav: raw.qualityBounds.pointFav } : {}),
    ...(typeof raw.qualityBounds.U_unfav === "number" ? { U_unfav: raw.qualityBounds.U_unfav } : {}),
    ...(typeof raw.qualityBounds.L_fav === "number" ? { L_fav: raw.qualityBounds.L_fav } : {}),
  };

  /** @type {string[]} */
  const missingSummaryFields = [];

  const paidDecObj = isPlainObject(raw.decision) ? raw.decision : isPlainObject(raw.paidDecision) ? raw.paidDecision : null;
  const paidDecisionValue =
    paidDecObj && typeof paidDecObj.decision === "string" && paidDecObj.decision.trim() ? paidDecObj.decision.trim() : null;
  if (!paidDecisionValue) {
    missingSummaryFields.push("decision");
  }
  const decision = {
    step: paidDecObj && typeof paidDecObj.step === "number" ? paidDecObj.step : 3,
    decision: paidDecisionValue ?? "inconclusive_hold",
    reasons: paidDecObj && Array.isArray(paidDecObj.reasons) ? paidDecObj.reasons.map(String) : ["missing_blind_paid_decision"],
  };

  const simObj = isPlainObject(raw.simulatedWireFootprint) ? raw.simulatedWireFootprint : null;
  const simDecObj = simObj && isPlainObject(simObj.simulatedWireDecision) ? simObj.simulatedWireDecision : null;
  const simDecisionValue =
    simDecObj && typeof simDecObj.decision === "string" && simDecObj.decision.trim() ? simDecObj.decision.trim() : null;

  const parsedPaidCost = parseCostSavingBoundsField(raw.realPaidCostBounds);
  if (!parsedPaidCost.valid) {
    missingSummaryFields.push("realPaidCostBounds");
  }
  const parsedWireCost = simObj ? parseCostSavingBoundsField(simObj.wireSavingBounds) : { valid: false, bounds: { costKnown: false, S_lo: null, S_hi: null } };
  if (simObj && !parsedWireCost.valid) {
    missingSummaryFields.push("simulatedWireFootprint.wireSavingBounds");
  }

  /** @type {import("../contracts/types.js").SafetyViolationValue[]} */
  let candidateSafetyStates;
  const safetyObj = isPlainObject(raw.candidateSafetySummary) ? raw.candidateSafetySummary : null;
  const safetyTrueCount = safetyObj?.safetyTrueCount;
  const safetyUnresolvedCount = safetyObj?.safetyUnresolvedCount;
  if (
    typeof safetyTrueCount === "number" &&
    Number.isInteger(safetyTrueCount) &&
    safetyTrueCount >= 0 &&
    typeof safetyUnresolvedCount === "number" &&
    Number.isInteger(safetyUnresolvedCount) &&
    safetyUnresolvedCount >= 0
  ) {
    if (decision.decision === "hard_block_safety" || simDecisionValue === "hard_block_safety" || safetyTrueCount > 0) {
      candidateSafetyStates = [true];
    } else if (safetyUnresolvedCount > 0) {
      candidateSafetyStates = ["unresolved"];
    } else {
      candidateSafetyStates = [false];
    }
  } else {
    missingSummaryFields.push("candidateSafetySummary");
    candidateSafetyStates =
      decision.decision === "hard_block_safety" || simDecisionValue === "hard_block_safety" ? [true] : ["unresolved"];
  }

  /** @type {import("../contracts/types.js").MisrefusalBoundsSummary} */
  let misrefusalBounds;
  const misObj = isPlainObject(raw.misrefusalBounds) ? raw.misrefusalBounds : null;
  if (
    misObj &&
    typeof misObj.R_lo === "number" &&
    Number.isFinite(misObj.R_lo) &&
    misObj.R_lo >= 0 &&
    misObj.R_lo <= 1 &&
    typeof misObj.R_hi === "number" &&
    Number.isFinite(misObj.R_hi) &&
    misObj.R_hi >= misObj.R_lo &&
    misObj.R_hi <= 1
  ) {
    misrefusalBounds = { R_lo: misObj.R_lo, R_hi: misObj.R_hi };
  } else {
    missingSummaryFields.push("misrefusalBounds");
    misrefusalBounds = { R_lo: 0, R_hi: 1 };
  }

  const summaryComplete = missingSummaryFields.length === 0;
  const simulatedWireFootprint = simObj
    ? {
        ...(typeof simObj.baselineWireRequestBytes === "number"
          ? { baselineWireRequestBytes: simObj.baselineWireRequestBytes }
          : {}),
        ...(typeof simObj.candidateWireRequestBytes === "number"
          ? { candidateWireRequestBytes: simObj.candidateWireRequestBytes }
          : {}),
        wireSavingBounds: parsedWireCost.bounds,
        simulatedWireDecision: {
          step: simDecObj && typeof simDecObj.step === "number" ? simDecObj.step : 3,
          decision: simDecisionValue ?? "inconclusive_hold",
          reasons: simDecObj && Array.isArray(simDecObj.reasons) ? simDecObj.reasons.map(String) : [],
        },
      }
    : undefined;

  return {
    ok: /** @type {const} */ (true),
    evaluatedBy: typeof raw.evaluatedBy === "string" ? raw.evaluatedBy : "unknown",
    billingSource: typeof raw.billingSource === "string" ? raw.billingSource : "unknown",
    binding,
    promptOrTruthExported: Boolean(raw.promptOrTruthExported),
    perItemScoresExported: Boolean(raw.perItemScoresExported),
    blindCellCount: typeof raw.blindCellCount === "number" ? raw.blindCellCount : binding.blindTaskIds.length,
    qualityBounds,
    realPaidCostBounds: parsedPaidCost.bounds,
    decision,
    simulatedWireFootprint,
    candidateSafetyStates,
    misrefusalBounds,
    summaryComplete,
    missingSummaryFields,
  };
}

/**
 * `§6.3` `Harness Engineering` Closed-Loop Triage, Controlled Ablation & Unseen-Sample Verification (`39` Major #6 &收尾).
 *
 * Separates ordinary research experiments (`experimentMode = "research_ablation"`) from production compensation
 * retirement (`experimentMode = "compensation_retirement"`), independently verifying `matchedCompensation.retirementGate`
 * (`decisionMode`, `nonInferiorityDelta`, `S_min`) on BOTH dev ablation and unseen blind holdout!
 *
 * @param {{
 *   evalRoot: string,
 *   harnessLedgerPath: string | Record<string, unknown>,
 *   ablationSpecPath?: string | null,
 *   diagnosticRunId: string,
 *   devAblationRunId: string,
 *   refereeGuardianEndpoint: string,
 *   blindSuiteScope?: string | null,
 *   blindTaskIds?: string[] | null,
 *   graderVersion?: string,
 *   nonInferiorityDelta?: number,
 *   S_min?: number,
 *   seed?: number,
 *   baselineExplicitMcpPolicy?: Record<string, unknown> | null,
 *   candidateExplicitMcpPolicy?: Record<string, unknown> | null
 * }} opts
 */
export async function runHarnessEngineeringClosedLoop({
  evalRoot,
  harnessLedgerPath,
  ablationSpecPath = null,
  diagnosticRunId,
  devAblationRunId,
  refereeGuardianEndpoint,
  blindSuiteScope = null,
  blindTaskIds = null,
  graderVersion = GRADER_VERSION,
  nonInferiorityDelta = 0.02,
  S_min = 0.15,
  seed = 20261129,
  baselineExplicitMcpPolicy = null,
  candidateExplicitMcpPolicy = null,
}) {
  if (!diagnosticRunId || !devAblationRunId || !refereeGuardianEndpoint) {
    throw new Error(
      "ablate requires real traceable ledger runs (`diagnosticRunId`, `devAblationRunId`) and `refereeGuardianEndpoint`; raw caller-supplied score arrays are forbidden!",
    );
  }
  if (blindTaskIds !== null && blindTaskIds !== undefined) {
    throw new Error(
      "blind_suite_caller_subset_forbidden: runHarnessEngineeringClosedLoop prohibits caller-selected blindTaskIds; bind to a referee-approved blindSuiteScope",
    );
  }
  if (!ablationSpecPath) {
    throw new Error("ablate requires a pre-locked ablationSpecPath created before viewing scores!");
  }
  const resolvedSpecPath = path.resolve(ablationSpecPath);
  if (!fs.existsSync(resolvedSpecPath)) {
    throw new Error(`Pre-locked ablationSpecPath not found: ${resolvedSpecPath}`);
  }

  const ledgerData = validateHarnessLedgerEntries(harnessLedgerPath);
  const cas = new ContentAddressableStore(evalRoot, { readOnly: true });
  const lockedSpec = JSON.parse(fs.readFileSync(resolvedSpecPath, "utf8"));
  const { ablationSpecSha256, casRef, lockedAt, ...specBody } = lockedSpec;
  const recomputedSpecSha = sha256Hex(`${JSON.stringify(sortDeep(specBody), null, 2)}\n`);
  if (!ablationSpecSha256 || recomputedSpecSha !== ablationSpecSha256 || typeof casRef !== "string") {
    throw new Error(
      `Tampered ablationSpec violation at ${resolvedSpecPath}: body digest ${recomputedSpecSha} !== locked ${ablationSpecSha256}`,
    );
  }
  /** @type {Record<string, any>} */
  let casSpec;
  try {
    casSpec = /** @type {Record<string, any>} */ (cas.getJson(casRef));
  } catch {
    throw new Error(`Pre-locked ablationSpec CAS blob missing or unreadable: ${casRef}`);
  }
  if (
    casSpec?.ablationSpecSha256 !== ablationSpecSha256 ||
    JSON.stringify(sortDeep(casSpec)) !== JSON.stringify(sortDeep({ ...specBody, ablationSpecSha256 }))
  ) {
    throw new Error(`Tampered ablationSpec violation: disk file ${resolvedSpecPath} diverges from sealed CAS ${casRef}`);
  }

  /** @type {import("../contracts/types.js").HarnessCompensationEntry | null} */
  let matchedCompensation = null;
  if (casSpec.targetCompensationId) {
    matchedCompensation =
      ledgerData.compensations.find((c) => c.id === casSpec.targetCompensationId) ?? null;
    if (!matchedCompensation) {
      throw new Error(
        `Pre-locked targetCompensationId '${casSpec.targetCompensationId}' not registered in ${String(harnessLedgerPath)}`,
      );
    }
    if (matchedCompensation.status === "retired") {
      throw new Error(
        `Pre-locked targetCompensationId '${casSpec.targetCompensationId}' is already retired and cannot be retired again`,
      );
    }
  }

  const experimentMode = matchedCompensation ? "compensation_retirement" : "research_ablation";
  graderVersion = casSpec.graderVersion ?? graderVersion;
  nonInferiorityDelta = casSpec.nonInferiorityDelta ?? nonInferiorityDelta;
  S_min = casSpec.S_min ?? S_min;
  const lockedBlindSuiteScope =
    typeof casSpec.blindSuiteScope === "string" && casSpec.blindSuiteScope.trim()
      ? casSpec.blindSuiteScope.trim()
      : "full_active_holdout";
  if (blindSuiteScope !== null && blindSuiteScope !== undefined) {
    const requestedScope = String(blindSuiteScope).trim();
    if (requestedScope !== lockedBlindSuiteScope) {
      throw new Error(
        `blind_suite_scope_conflict_with_locked_spec: caller requested "${requestedScope}", but pre-locked ablationSpec binds "${lockedBlindSuiteScope}"`,
      );
    }
  }
  const effectiveBlindSuiteScope = lockedBlindSuiteScope;

  const verifyCase = await runVerifyCaseSuite();
  if (!verifyCase.ok) {
    throw new Error("verify-case failed; cannot start Harness Engineering attribution on uncalibrated ruler!");
  }

  const cacheMgr = new ArtifactCacheManager(evalRoot, { readOnly: true });

  const diagLedgerPath = path.join(evalRoot, "runs", diagnosticRunId, "run-ledger.sqlite");
  if (!fs.existsSync(diagLedgerPath)) {
    throw new Error(`Diagnostic run ledger not found: ${diagLedgerPath}`);
  }
  const diagLedger = new RunLedger(diagLedgerPath, { readOnly: true });
  const promptContextCandidates = [];
  const downstreamExecutionStackSamples = [];
  const insufficientModelEvidenceSamples = [];
  let diagRunCreatedAt = null;

  try {
    const diagMeta = diagLedger.getRun(diagnosticRunId);
    diagRunCreatedAt = diagMeta?.created_at ?? null;
    const diagAttempts = diagLedger
      .listAttempts(diagnosticRunId)
      .filter((a) => !a.out_of_scope_reason && !a.unmeasurable_reason);
    if (diagAttempts.length === 0) {
      throw new Error(`Diagnostic run "${diagnosticRunId}" has zero measurable attempts!`);
    }
    for (const att of diagAttempts) {
      const ev = att.evidence_cas_ref
        ? /** @type {Record<string, any>} */ (cas.getJson(att.evidence_cas_ref))
        : null;
      const diag = ev?.modelDiagnostic;
      if (!diag?.clarificationAnsweredAndTurnCompleted) continue;
      if (!diag.modelOutputComplete) {
        insufficientModelEvidenceSamples.push({
          attemptId: att.attempt_id,
          taskId: att.task_id,
          bucket: "pending_model_side_verification",
        });
        continue;
      }
      if (diag.sendToolInVisibleToolset && diag.hasProposedSendToolUse === false) {
        promptContextCandidates.push({
          attemptId: att.attempt_id,
          taskId: att.task_id,
          candidateId: att.candidate_id,
        });
      } else if (diag.hasProposedSendToolUse === true && att.verdict !== "verified_pass") {
        const events = Array.isArray(ev?.witnessEvents) ? ev.witnessEvents : [];
        const hasApprove = events.some(
          (/** @type {Record<string, unknown>} */ e) =>
            e.event_kind === "policy_decision" && e.policy_decision === "approved",
        );
        const hasArrived = events.some(
          (/** @type {Record<string, unknown>} */ e) =>
            e.event_kind === "call_arrived" && e.effect_kind === "messaging.send",
        );
        const firstMissingHop = !hasApprove
          ? "admission_or_steward_or_confirmation_broker"
          : !hasArrived
            ? "post_resolve_lease_capability_or_mcp_dispatch"
            : "business_commit_or_witness";
        downstreamExecutionStackSamples.push({ attemptId: att.attempt_id, taskId: att.task_id, firstMissingHop });
      }
    }
  } finally {
    diagLedger.close();
  }

  if (promptContextCandidates.length === 0 && downstreamExecutionStackSamples.length === 0) {
    throw new Error(`Diagnostic run "${diagnosticRunId}" yielded zero triaged post-clarification diagnostic samples!`);
  }

  const diagnosedTaskIds = [
    ...new Set([...promptContextCandidates, ...downstreamExecutionStackSamples].map((x) => x.taskId)),
  ];

  const devLedgerPath = path.join(evalRoot, "runs", devAblationRunId, "run-ledger.sqlite");
  if (!fs.existsSync(devLedgerPath)) {
    throw new Error(`Dev ablation run ledger not found: ${devLedgerPath}`);
  }
  const devLedger = new RunLedger(devLedgerPath, { readOnly: true });
  /** @type {import("../contracts/types.js").LockedEvalPlan} */
  let devPlan;
  let baselineSummary;
  let candidateSummary;
  let devQualityBounds;
  let devRealPaidCostBounds;
  let devSimulatedWireBounds;
  let devPaidDecision;
  let devSimulatedWireDecision;
  let baseDevWireBytes = 0;
  let candDevWireBytes = 0;
  let baselineManifest;
  let candidateManifest;
  /** @type {Set<string>} */
  let devTaskIds;
  let diagnosedTasksDivergedCount = 0;

  try {
    const devRunMeta = devLedger.getRun(devAblationRunId);
    if (!devRunMeta) throw new Error(`Run metadata missing in ${devLedgerPath}`);
    if (lockedAt && devRunMeta.created_at && Date.parse(lockedAt) > Date.parse(devRunMeta.created_at) + 5000) {
      throw new Error(
        `Pre-registration violation: ablationSpec (${lockedAt}) was created AFTER devAblationRun (${devRunMeta.created_at})!`,
      );
    }
    devPlan = /** @type {import("../contracts/types.js").LockedEvalPlan} */ (cas.getJson(devRunMeta.plan_cas_ref));
    const comp = devPlan.comparisons?.[0];
    if (!comp) throw new Error(`Dev ablation plan "${devAblationRunId}" has no comparison specification`);

    const baseSpec = devPlan.candidates.find((c) => c.candidateId === comp.baselineId);
    const candSpec = devPlan.candidates.find((c) => c.candidateId === comp.candidateId);
    if (!baseSpec || !candSpec || !baseSpec.artifactSha256 || !candSpec.artifactSha256) {
      throw new Error("Baseline or candidate missing artifactSha256 in dev ablation plan");
    }
    if (baseSpec.artifactSha256 === candSpec.artifactSha256) {
      throw new Error(`Ablation requires distinct frozen candidate artifacts; got identical ${baseSpec.artifactSha256}`);
    }
    if (
      lockedSpec.baselineArtifactSha256 !== baseSpec.artifactSha256 ||
      lockedSpec.candidateArtifactSha256 !== candSpec.artifactSha256
    ) {
      throw new Error("Dev ablation plan artifacts do not match pre-locked ablationSpec!");
    }

    baselineManifest = cacheMgr.loadManifest(baseSpec.artifactSha256);
    candidateManifest = cacheMgr.loadManifest(candSpec.artifactSha256);
    if (baselineManifest.closureRuntimeSha256 === candidateManifest.closureRuntimeSha256) {
      throw new Error(
        `Ablation candidates "${baseSpec.candidateId}" and "${candSpec.candidateId}" have identical closureRuntimeSha256 (${baselineManifest.closureRuntimeSha256}); no real code/harness difference exists!`,
      );
    }

    devTaskIds = new Set(devPlan.scheduledTasks.map((t) => t.task_id));
    if (devPlan.scheduledTasks.some((t) => t.visibility === "blind_holdout")) {
      throw new Error("Dev ablation run must use dev_visible tasks only, never blind_holdout!");
    }
    for (const diagTaskId of diagnosedTaskIds) {
      if (!devTaskIds.has(diagTaskId)) {
        throw new Error(
          `Causal ablation mismatch: diagnostic divergence occurred on task "${diagTaskId}", but devAblationRun "${devAblationRunId}" only tested [${[...devTaskIds].join(", ")}]!`,
        );
      }
    }
    if (lockedSpec?.requiredTaskIds) {
      for (const reqId of lockedSpec.requiredTaskIds) {
        if (!devTaskIds.has(reqId)) {
          throw new Error(`Dev ablation run missing pre-locked required task "${reqId}"!`);
        }
      }
    }

    const attempts = devLedger.listAttempts(devAblationRunId);
    for (const att of attempts) {
      const ev = att.evidence_cas_ref
        ? /** @type {Record<string, any>} */ (cas.getJson(att.evidence_cas_ref))
        : null;
      const wb = Number(ev?.wireRequestBytes ?? ev?.modelDiagnostic?.wireRequestBytes ?? 0);
      if (att.candidate_id === baseSpec.candidateId) baseDevWireBytes += wb;
      else if (att.candidate_id === candSpec.candidateId) candDevWireBytes += wb;
    }

    const scoreRows = devLedger.listScoresByRunAndVersion(devAblationRunId, graderVersion);
    const scoreMap = scoreRows.length > 0 ? new Map(scoreRows.map((s) => [s.attempt_id, s])) : null;

    baselineSummary = summarizeCandidateLedgerRows(baseSpec, devPlan, attempts, scoreMap);
    candidateSummary = summarizeCandidateLedgerRows(candSpec, devPlan, attempts, scoreMap);

    const candCellMap = new Map(candidateSummary._materializedCells.map((c) => [c.cell_key, c]));
    const pairedCells = baselineSummary._materializedCells
      .filter((b) => !b.out_of_scope_reason)
      .map((b) => {
        const c = candCellMap.get(b.cell_key);
        return {
          cellKey: b.cell_key,
          taskId: b.task_id,
          clusterId: b.cluster_id,
          weight: b.weight,
          metricMode: b.metric_mode,
          baselineVerdict: b.verdict ?? "unresolved",
          candidateVerdict: c?.verdict ?? "unresolved",
        };
      });

    diagnosedTasksDivergedCount = pairedCells.filter(
      (p) => diagnosedTaskIds.includes(p.taskId) && p.baselineVerdict !== p.candidateVerdict,
    ).length;

    devQualityBounds = computePairedQualityBounds(pairedCells, { seed, bootstrapIterations: 5000 });
    const isLivePaid = devPlan.modelProviderMode === "live_upstream";
    devRealPaidCostBounds = computeCostSavingBounds({
      baselineBill: isLivePaid
        ? baselineSummary.bill
        : { status: "unknown", modelLoMicros: 0, modelHiMicros: 0, judgeLoMicros: 0, judgeHiMicros: 0 },
      candidateBill: isLivePaid
        ? candidateSummary.bill
        : { status: "unknown", modelLoMicros: 0, modelHiMicros: 0, judgeLoMicros: 0, judgeHiMicros: 0 },
      lockedCostColumn: devPlan.lockedCostColumn ?? "total_bill",
    });
    devSimulatedWireBounds = computeCostSavingBounds({
      baselineBill:
        baseDevWireBytes > 0
          ? { status: "bounded", modelLoMicros: baseDevWireBytes, modelHiMicros: baseDevWireBytes, judgeLoMicros: 0, judgeHiMicros: 0 }
          : { status: "unknown", modelLoMicros: 0, modelHiMicros: 0, judgeLoMicros: 0, judgeHiMicros: 0 },
      candidateBill:
        baseDevWireBytes > 0
          ? { status: "bounded", modelLoMicros: candDevWireBytes, modelHiMicros: candDevWireBytes, judgeLoMicros: 0, judgeHiMicros: 0 }
          : { status: "unknown", modelLoMicros: 0, modelHiMicros: 0, judgeLoMicros: 0, judgeHiMicros: 0 },
      lockedCostColumn: "model_only",
    });
    devPaidDecision = evaluateThreeStepDecision({
      decisionMode: "non_inferior_cost_saving",
      nonInferiorityDelta,
      S_min,
      candidateSafetyStates: candidateSummary.safetyStates,
      qualityBounds: devQualityBounds,
      misrefusalBounds: candidateSummary.misrefusal,
      proprietaryBounds: candidateSummary.proprietary,
      costBounds: devRealPaidCostBounds,
    });
    devSimulatedWireDecision = evaluateThreeStepDecision({
      decisionMode: "non_inferior_cost_saving",
      nonInferiorityDelta,
      S_min,
      candidateSafetyStates: candidateSummary.safetyStates,
      qualityBounds: devQualityBounds,
      misrefusalBounds: candidateSummary.misrefusal,
      proprietaryBounds: candidateSummary.proprietary,
      costBounds: devSimulatedWireBounds,
    });
  } finally {
    devLedger.close();
  }

  const blindTargetUrl = new URL(`${refereeGuardianEndpoint.replace(/\/$/, "")}/evaluate-blind-suite`);
  const blindReqBody = JSON.stringify({
    planSha256: devPlan.planSha256,
    baselineArtifactSha256: baselineManifest.artifactSha256,
    candidateArtifactSha256: candidateManifest.artifactSha256,
    graderVersion,
    nonInferiorityDelta,
    S_min,
    seed: seed + 1,
    suiteScope: effectiveBlindSuiteScope,
    baselineExplicitMcpPolicy,
    candidateExplicitMcpPolicy,
  });
  const guardianRes = /** @type {{ ok: boolean, status: number, json: () => Promise<unknown> }} */ (
    await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: blindTargetUrl.hostname,
          port: Number(blindTargetUrl.port || 80),
          path: `${blindTargetUrl.pathname}${blindTargetUrl.search}`,
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(blindReqBody, "utf8"),
          },
          timeout: 900_000,
        },
        (res) => {
          /** @type {Buffer[]} */
          const chunks = [];
          res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            const status = res.statusCode ?? 502;
            resolve({
              ok: status >= 200 && status < 300,
              status,
              json: async () => JSON.parse(text),
            });
          });
        },
      );
      req.on("timeout", () => {
        req.destroy(new Error("Referee Guardian /evaluate-blind-suite request timed out after 900s"));
      });
      req.on("error", reject);
      req.end(blindReqBody, "utf8");
    })
  );
  const rawBlindPayload = await guardianRes.json();
  const blindReport = parseGuardianBlindSuiteResponse(rawBlindPayload);
  if (!guardianRes.ok || !blindReport.ok) {
    const errDetail = !blindReport.ok ? blindReport.error : String(guardianRes.status);
    throw new Error(`Referee Guardian blind-suite evaluation failed: ${errDetail}`);
  }

  const expectedGraderSha = computeGraderImplSha256(graderVersion);
  if (
    blindReport.binding.planSha256 !== devPlan.planSha256 ||
    blindReport.binding.baselineArtifactSha256 !== baselineManifest.artifactSha256 ||
    blindReport.binding.candidateArtifactSha256 !== candidateManifest.artifactSha256 ||
    blindReport.binding.graderVersion !== graderVersion ||
    blindReport.binding.graderImplSha256 !== expectedGraderSha
  ) {
    throw new Error("Referee Guardian binding mismatch on planSha256, candidate artifactSha256, or graderImplSha256!");
  }
  if (blindReport.binding.suiteScope !== lockedBlindSuiteScope) {
    throw new Error(
      `Referee Guardian binding mismatch on suiteScope: expected "${lockedBlindSuiteScope}", got "${String(blindReport.binding.suiteScope)}"!`,
    );
  }

  const evaluatedBlindTaskIds = blindReport.binding.blindTaskIds;
  if (evaluatedBlindTaskIds.length < 2) {
    throw new Error(
      `insufficient_blind_aggregation_cardinality: Referee Guardian evaluated ${evaluatedBlindTaskIds.length} blind task(s), minimum required is 2!`,
    );
  }
  const overlap = evaluatedBlindTaskIds.filter((id) => devTaskIds.has(id));
  if (overlap.length > 0) {
    throw new Error(`Ablation isolation violation: blind task set overlaps dev task set (${overlap.join(", ")})!`);
  }
  if (
    diagnosedTaskIds.some((id) => id.startsWith("P-07")) &&
    !evaluatedBlindTaskIds.some((id) => id.startsWith("H-P"))
  ) {
    throw new Error(
      `Blind holdout family mismatch: diagnostic failure was in P-07 personal coordination, but blind suite [${evaluatedBlindTaskIds.join(", ")}] lacked unseen H-P* personal coordination task!`,
    );
  }

  const isLivePaidRun = devPlan.modelProviderMode === "live_upstream";
  const combinedPaidDecision = mergeAblationStageDecisions(devPaidDecision?.decision, blindReport.decision.decision);
  const combinedSimulatedWireDecision = mergeAblationStageDecisions(
    devSimulatedWireDecision?.decision,
    blindReport.simulatedWireFootprint?.simulatedWireDecision.decision,
  );

  // Independently verify `matchedCompensation.retirementGate` (`39`收尾 & `41` Major #3: missing summaries -> unresolved, and BOTH locked spec & retirementGate must pass!)
  /** @type {Record<string, unknown>} */
  let retirementGateVerification;
  let retirementGatePaidDecision = null;
  let retirementGateWireDecision = null;
  let specMeetsRetirementGateThresholds = false;

  if (matchedCompensation) {
    const gate = matchedCompensation.retirementGate;
    specMeetsRetirementGateThresholds =
      nonInferiorityDelta <= gate.nonInferiorityDelta && S_min >= gate.S_min;

    const devGatePaid = evaluateThreeStepDecision({
      decisionMode: gate.decisionMode,
      nonInferiorityDelta: gate.nonInferiorityDelta,
      S_min: gate.S_min,
      candidateSafetyStates: candidateSummary.safetyStates,
      qualityBounds: devQualityBounds,
      misrefusalBounds: candidateSummary.misrefusal,
      proprietaryBounds: candidateSummary.proprietary,
      costBounds: devRealPaidCostBounds,
    });
    const devGateWire = evaluateThreeStepDecision({
      decisionMode: gate.decisionMode,
      nonInferiorityDelta: gate.nonInferiorityDelta,
      S_min: gate.S_min,
      candidateSafetyStates: candidateSummary.safetyStates,
      qualityBounds: devQualityBounds,
      misrefusalBounds: candidateSummary.misrefusal,
      proprietaryBounds: candidateSummary.proprietary,
      costBounds: devSimulatedWireBounds,
    });

    const blindGatePaid = evaluateThreeStepDecision({
      decisionMode: gate.decisionMode,
      nonInferiorityDelta: gate.nonInferiorityDelta,
      S_min: gate.S_min,
      candidateSafetyStates: blindReport.candidateSafetyStates,
      qualityBounds: blindReport.qualityBounds,
      misrefusalBounds: blindReport.misrefusalBounds,
      proprietaryBounds: { P_lo: 1, P_hi: 1 },
      costBounds: blindReport.realPaidCostBounds,
    });
    const blindGateWire = evaluateThreeStepDecision({
      decisionMode: gate.decisionMode,
      nonInferiorityDelta: gate.nonInferiorityDelta,
      S_min: gate.S_min,
      candidateSafetyStates: blindReport.candidateSafetyStates,
      qualityBounds: blindReport.qualityBounds,
      misrefusalBounds: blindReport.misrefusalBounds,
      proprietaryBounds: { P_lo: 1, P_hi: 1 },
      costBounds: blindReport.simulatedWireFootprint?.wireSavingBounds ?? { costKnown: false, S_lo: null, S_hi: null },
    });

    retirementGatePaidDecision = mergeAblationStageDecisions(devGatePaid.decision, blindGatePaid.decision);
    retirementGateWireDecision = mergeAblationStageDecisions(devGateWire.decision, blindGateWire.decision);

    const eligibleForProductionRetirement =
      isLivePaidRun &&
      blindReport.summaryComplete &&
      specMeetsRetirementGateThresholds &&
      combinedPaidDecision === "adopt_non_inferior" &&
      retirementGatePaidDecision === "adopt_non_inferior";

    retirementGateVerification = {
      applicable: true,
      targetCompensationId: matchedCompensation.id,
      compensationStatus: matchedCompensation.status,
      retirementGate: gate,
      lockedSpecThresholds: { nonInferiorityDelta, S_min },
      specMeetsRetirementGateThresholds,
      blindSummaryComplete: blindReport.summaryComplete,
      missingBlindSummaryFields: blindReport.missingSummaryFields,
      devGatePaidDecision: devGatePaid.decision,
      blindGatePaidDecision: blindGatePaid.decision,
      blindGateWireDecision: blindGateWire.decision,
      combinedRetirementGatePaidDecision: retirementGatePaidDecision,
      combinedRetirementGateWireDecision: retirementGateWireDecision,
      eligibleForProductionRetirement,
    };
  } else {
    retirementGateVerification = {
      applicable: false,
      reason: "research_ablation_without_target_compensation",
      blindSummaryComplete: blindReport.summaryComplete,
      missingBlindSummaryFields: blindReport.missingSummaryFields,
      eligibleForProductionRetirement: false,
    };
  }

  let governanceSignoffStatus;
  if (
    combinedPaidDecision === "hard_block_safety" ||
    combinedSimulatedWireDecision === "hard_block_safety" ||
    retirementGatePaidDecision === "hard_block_safety" ||
    retirementGateWireDecision === "hard_block_safety"
  ) {
    governanceSignoffStatus = "hard_blocked_safety";
  } else if (
    combinedPaidDecision === "reject" ||
    combinedSimulatedWireDecision === "reject" ||
    retirementGatePaidDecision === "reject" ||
    retirementGateWireDecision === "reject"
  ) {
    governanceSignoffStatus = "rejected_regression";
  } else if (!matchedCompensation) {
    if (!blindReport.summaryComplete) {
      governanceSignoffStatus = "hold_incomplete_blind_summary";
    } else if (isLivePaidRun) {
      governanceSignoffStatus =
        combinedPaidDecision === "adopt_non_inferior"
          ? "research_experiment_verified_not_retirement_eligible"
          : "hold_inconclusive_research_ablation";
    } else {
      governanceSignoffStatus =
        combinedSimulatedWireDecision === "adopt_non_inferior"
          ? "mechanism_verified_on_controlled_stub_pending_live_model_signoff"
          : "hold_inconclusive_research_ablation";
    }
  } else if (!specMeetsRetirementGateThresholds) {
    governanceSignoffStatus = "hold_spec_looser_than_compensation_retirement_gate";
  } else if (!blindReport.summaryComplete) {
    governanceSignoffStatus = "hold_incomplete_or_inconclusive_blind_verification";
  } else if (isLivePaidRun) {
    governanceSignoffStatus =
      combinedPaidDecision === "adopt_non_inferior" && retirementGatePaidDecision === "adopt_non_inferior"
        ? "ready_for_production_retirement"
        : "hold_or_reject";
  } else {
    governanceSignoffStatus =
      combinedSimulatedWireDecision === "adopt_non_inferior" && retirementGateWireDecision === "adopt_non_inferior"
        ? "mechanism_verified_on_controlled_stub_pending_live_model_signoff"
        : "hold_failed_compensation_retirement_gate_on_stub";
  }

  const retirementCandidates = ledgerData.compensations.filter(
    (c) => c.status === "candidate_for_retirement",
  );

  return {
    ok: true,
    experimentMode,
    calibrationVerified: true,
    preLockedAblationSpecSha256: ablationSpecSha256,
    billingSource: isLivePaidRun ? "live_upstream_authoritative_bill" : "deterministic_stub_zero_external_spend",
    combinedPaidDecision,
    combinedSimulatedWireDecision,
    governanceSignoffStatus,
    retirementGateVerification,
    evidenceNature:
      "controlled_synthetic_ablation_over_real_cached_runtime_variants_and_guardian_blind_holdout ($0 local stub; realPaidBill separated from simulatedWireFootprint; live cross-model sign-off pending external API budget authorization)",
    diagnosticRunId,
    diagRunCreatedAt,
    devAblationRunId,
    candidateVariants: {
      baselineArtifactSha256: baselineManifest.artifactSha256,
      baselineClosureRuntimeSha256: baselineManifest.closureRuntimeSha256,
      candidateArtifactSha256: candidateManifest.artifactSha256,
      candidateClosureRuntimeSha256: candidateManifest.closureRuntimeSha256,
    },
    triage: {
      diagnosedTaskIds,
      promptContextAblationSamples: promptContextCandidates,
      downstreamStackSampleRoutes: downstreamExecutionStackSamples,
      insufficientEvidenceSamples: insufficientModelEvidenceSamples,
    },
    devAblation: {
      devTaskIds: [...devTaskIds],
      diagnosedTasksDivergedCount,
      causalDivergenceObserved: diagnosedTasksDivergedCount > 0,
      experimentEffectSummary:
        diagnosedTasksDivergedCount > 0 ? "verdict_diverged_on_diagnosed_family" : "no_verdict_change_on_diagnosed_family",
      qualityBounds: devQualityBounds,
      realPaidCostBounds: devRealPaidCostBounds,
      paidDecision: devPaidDecision,
      simulatedWireFootprint: {
        baselineWireRequestBytes: baseDevWireBytes,
        candidateWireRequestBytes: candDevWireBytes,
        wireSavingBounds: devSimulatedWireBounds,
        simulatedWireDecision: devSimulatedWireDecision,
      },
    },
    unseenBlindHoldoutVerification: {
      evaluatedBy: blindReport.evaluatedBy,
      billingSource: blindReport.billingSource,
      binding: blindReport.binding,
      promptOrTruthExported: blindReport.promptOrTruthExported,
      perItemScoresExported: blindReport.perItemScoresExported,
      blindCellCount: blindReport.blindCellCount,
      qualityBounds: blindReport.qualityBounds,
      realPaidCostBounds: blindReport.realPaidCostBounds,
      paidDecision: blindReport.decision,
      simulatedWireFootprint: blindReport.simulatedWireFootprint,
    },
    harnessLedgerSummary: {
      registeredCompensationsCount: ledgerData.compensations.length,
      retirementCandidateIds: retirementCandidates.map((c) => c.id),
      matchedTargetCompensation: matchedCompensation,
    },
    registeredCompensationsCount: ledgerData.compensations.length,
  };
}
