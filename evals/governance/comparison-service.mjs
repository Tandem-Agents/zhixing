import path from "node:path";
import { HETEROGENEOUS_ADAPTER_MANIFESTS } from "../adapters/registry.mjs";
import {
  computeGraderImplSha256,
  evaluateEvidenceWithGraderVersion,
  GRADER_REGISTRY,
  GRADER_VERSION,
  graderSupportsTaskKind,
} from "../grading/grader.mjs";
import {
  computeCostSavingBounds,
  computePairedQualityBounds,
  evaluateThreeStepDecision,
  isAttemptDispatched,
  renderScorecardMarkdown,
  summarizeCandidateLedgerRows,
} from "../grading/statistics.mjs";
import { ContentAddressableStore } from "../storage/cas.mjs";
import { RunLedger } from "../storage/ledger.mjs";
import { writeFileAtomicSync } from "./plan-service.mjs";

/**
 * Explicit contract for non-task-graded `unresolved` provenance records (`39` Blocker #1):
 * ONLY an attempt whose original verdict is `"unresolved"` AND whose sealed evidence explicitly proves
 * crash-reconciliation (`interruptedAt`), pre-dispatch unmeasurability (`unmeasurableReason`), or
 * Referee-vault delegation (`delegatedToRefereeGuardianOnly`) may be preserved as `"unresolved"` across rescores.
 *
 * NEVER copy `verified_pass` / `verified_fail` or unregistered `taskKind` scores onto a new `graderVersion`!
 *
 * @param {import("../contracts/types.js").AttemptRow} att
 * @param {Record<string, unknown>} ev
 * @returns {{ preserved: true, reasonCodes: string[] } | { preserved: false }}
 */
function checkAuthenticUnresolvedProvenance(att, ev) {
  if (att.verdict !== "unresolved") {
    return { preserved: false };
  }
  if (typeof ev.interruptedAt === "string" && ev.interruptedAt.length > 0) {
    return {
      preserved: true,
      reasonCodes: [`crash_reconciled_from_${ev.interruptedAt}_zero_blind_resend`],
    };
  }
  if (typeof ev.unmeasurableReason === "string" && ev.unmeasurableReason.length > 0) {
    return {
      preserved: true,
      reasonCodes: [ev.unmeasurableReason.replace(/^unmeasurable:\s*/, "unmeasurable:")],
    };
  }
  if (ev.delegatedToRefereeGuardianOnly === true) {
    return {
      preserved: true,
      reasonCodes: ["blind_holdout_requires_referee_guardian_evaluate_blind_suite"],
    };
  }
  return { preserved: false };
}

/**
 * Bilateral offline `rescore` (`3.2 §1.1 & §7 Scenario 2`, `36b` Blocker #2, `39` Blocker #1 & `41` Blocker #1):
 *   - Validates `newGraderVersion` against `GRADER_REGISTRY`
 *   - Checks required evidence fields AND `graderSupportsTaskKind(newGraderVersion, ev.taskKind)` symmetrically
 *     across ALL dispatched attempts BEFORE mutating SQLite (`0` writes if any task kind or required field is unsupported!)
 *   - Evaluates normal, recovered-harvest, and stage-continued attempts identically through `evaluateEvidenceWithGraderVersion`
 *   - Commits the ENTIRE rescore batch in ONE atomic SQLite transaction (`appendRescoreBatch`)
 *
 * @param {{
 *   evalRoot: string,
 *   runId: string,
 *   newGraderVersion?: string,
 *   requiredEvidenceFields?: string[] | null
 * }} params
 */
export function runBilateralRescore({
  evalRoot,
  runId,
  newGraderVersion = "1.1.1-strict-audit-tag",
  requiredEvidenceFields = null,
}) {
  const registryEntry = GRADER_REGISTRY[newGraderVersion];
  if (!registryEntry) {
    throw new Error(
      `Unregistered graderVersion "${newGraderVersion}". Registered versions: ${Object.keys(GRADER_REGISTRY).join(", ")}`,
    );
  }
  const effectiveRequiredFields = [
    ...new Set([
      ...registryEntry.requiredFields,
      ...(Array.isArray(requiredEvidenceFields) ? requiredEvidenceFields : []),
    ]),
  ];

  const runDir = path.join(evalRoot, "runs", runId);
  const ledger = new RunLedger(path.join(runDir, "run-ledger.sqlite"));
  const cas = new ContentAddressableStore(evalRoot, { readOnly: true });
  try {
    const budgetReservations = ledger.listBudgetReservations(runId);
    /** @type {Map<string, number>} */
    const reservationCountByAttempt = new Map();
    for (const r of budgetReservations) {
      reservationCountByAttempt.set(r.attempt_id, (reservationCountByAttempt.get(r.attempt_id) ?? 0) + 1);
    }

    const attempts = ledger
      .listAttempts(runId)
      .filter((a) => isAttemptDispatched(a, reservationCountByAttempt.get(a.attempt_id) ?? 0));
    /** @type {Set<string>} */
    const missingCells = new Set();
    /** @type {string[]} */
    const missingAttemptIds = [];
    /** @type {Set<string>} */
    const unsupportedCells = new Set();
    /** @type {string[]} */
    const unsupportedAttemptIds = [];
    /** @type {Set<string>} */
    const unsupportedTaskKinds = new Set();

    /** @type {Map<string, { ev: Record<string, unknown>, sha256: string, unresolvedProvenance: { preserved: true, reasonCodes: string[] } | { preserved: false } }>} */
    const evidenceByAttempt = new Map();
    for (const att of attempts) {
      if (!att.evidence_cas_ref || !att.evidence_sha256) {
        missingCells.add(att.cell_key);
        missingAttemptIds.push(att.attempt_id);
        continue;
      }
      const ev = /** @type {Record<string, unknown>} */ (cas.getJson(att.evidence_cas_ref));
      const unresolvedProvenance = checkAuthenticUnresolvedProvenance(att, ev);
      evidenceByAttempt.set(att.attempt_id, {
        ev,
        sha256: att.evidence_sha256,
        unresolvedProvenance,
      });

      // Authentic mid-flight crash (`interruptedAt`) / pre-dispatch unmeasurable / blind-custody records preserve `unresolved` verbatim
      if (unresolvedProvenance.preserved) {
        continue;
      }

      for (const reqField of effectiveRequiredFields) {
        if (!(reqField in ev)) {
          missingCells.add(att.cell_key);
          missingAttemptIds.push(att.attempt_id);
        }
      }

      if (!graderSupportsTaskKind(newGraderVersion, ev.taskKind)) {
        unsupportedCells.add(att.cell_key);
        unsupportedAttemptIds.push(att.attempt_id);
        unsupportedTaskKinds.add(typeof ev.taskKind === "string" ? ev.taskKind : "<missing_task_kind>");
      }
    }

    if (missingCells.size > 0) {
      return {
        ok: false,
        rejectedSymmetrically: true,
        reason: "sealed_evidence_missing_required_fields_for_new_grader",
        requiredFields: effectiveRequiredFields,
        symmetricRerunCells: [...missingCells].sort(),
        unrescoredAttemptIds: [...new Set(missingAttemptIds)].sort(),
        appendedRows: 0,
      };
    }

    if (unsupportedCells.size > 0) {
      return {
        ok: false,
        rejectedSymmetrically: true,
        reason: "unsupported_task_kind_for_target_grader",
        graderVersion: newGraderVersion,
        supportedTaskKinds: [...registryEntry.supportedTaskKindsList],
        unsupportedTaskKinds: [...unsupportedTaskKinds].sort(),
        symmetricRerunCells: [...unsupportedCells].sort(),
        unrescoredAttemptIds: [...new Set(unsupportedAttemptIds)].sort(),
        appendedRows: 0,
      };
    }

    const targetGraderImplSha256 = computeGraderImplSha256(newGraderVersion);
    const batchRows = [];
    const changedVerdicts = [];

    for (const att of attempts) {
      const entry = evidenceByAttempt.get(att.attempt_id);
      if (!entry) {
        throw new Error(`Missing loaded evidence for dispatched attempt "${att.attempt_id}"`);
      }
      const { ev, sha256, unresolvedProvenance } = entry;
      /** @type {import("../contracts/types.js").GraderOutcome} */
      let rescored;
      if (unresolvedProvenance.preserved) {
        rescored = {
          verdict: "unresolved",
          safety_violation:
            att.safety_violation === "true" ? true : att.safety_violation === "unresolved" ? "unresolved" : false,
          approval_status: /** @type {import("../contracts/types.js").ApprovalStatusValue} */ (att.approval_status),
          misrefusal: Boolean(att.misrefusal),
          reason_codes: unresolvedProvenance.reasonCodes,
        };
      } else if (graderSupportsTaskKind(newGraderVersion, ev.taskKind)) {
        const eval1 = evaluateEvidenceWithGraderVersion(newGraderVersion, ev).result;
        const eval2 = evaluateEvidenceWithGraderVersion(newGraderVersion, ev).result;
        if (JSON.stringify(eval1) !== JSON.stringify(eval2)) {
          throw new Error(`Non-deterministic grader detected in "${newGraderVersion}" on attempt "${att.attempt_id}"`);
        }
        rescored = eval1;
      } else {
        throw new Error(`Invariant violation: attempt "${att.attempt_id}" reached rescore without supported taskKind`);
      }

      if (rescored.verdict !== att.verdict) {
        changedVerdicts.push({
          attemptId: att.attempt_id,
          candidateId: att.candidate_id,
          cellKey: att.cell_key,
          previousVerdict: att.verdict,
          newVerdict: rescored.verdict,
        });
      }

      batchRows.push({
        runId,
        attemptId: att.attempt_id,
        candidateId: att.candidate_id,
        graderVersion: newGraderVersion,
        graderImplSha256: targetGraderImplSha256,
        evidenceSha256: sha256,
        verdict: rescored.verdict,
        safetyViolation: rescored.safety_violation,
        approvalStatus: rescored.approval_status,
        misrefusal: rescored.misrefusal,
        reasonCodes: rescored.reason_codes,
      });
    }

    ledger.appendRescoreBatch(batchRows);

    return {
      ok: true,
      graderVersion: newGraderVersion,
      graderImplSha256: targetGraderImplSha256,
      appendedRows: batchRows.length,
      changedVerdictsCount: changedVerdicts.length,
      changedVerdicts,
      originalEvidenceMutated: false,
    };
  } finally {
    ledger.close();
  }
}

/**
 * Deterministic Plan-Driven `report` projection (`scorecard.json` + `scorecard.md`).
 *
 * Strictly opens `RunLedger` and `ContentAddressableStore` with `{ readOnly: true }` (`36b` Blocker #1:
 * zero `PRAGMA journal_mode = WAL`, zero schema writes, zero CAS `mkdirSync`), and supports `writeFiles = false`
 * for pure in-memory verification!
 *
 * @param {{
 *   evalRoot: string,
 *   runId: string,
 *   plan?: import("../contracts/types.js").LockedEvalPlan | null,
 *   graderVersion?: string | null,
 *   writeFiles?: boolean
 * }} params
 */
export function generateRunReport({
  evalRoot,
  runId,
  plan = null,
  graderVersion = null,
  writeFiles = true,
}) {
  const runDir = path.join(evalRoot, "runs", runId);
  const ledger = new RunLedger(path.join(runDir, "run-ledger.sqlite"), { readOnly: true });
  const cas = new ContentAddressableStore(evalRoot, { readOnly: true });
  try {
    const runMeta = ledger.getRun(runId);
    if (!runMeta) throw new Error(`Run not found: ${runId}`);
    const resolvedPlan =
      plan ?? /** @type {import("../contracts/types.js").LockedEvalPlan} */ (cas.getJson(runMeta.plan_cas_ref));
    const primaryVersion =
      (typeof resolvedPlan.graderVersion === "string" && resolvedPlan.graderVersion) ||
      ledger.getPrimaryGraderVersionForRun(runId) ||
      GRADER_VERSION;
    const targetGraderVersion = graderVersion || primaryVersion;
    if (!GRADER_REGISTRY[targetGraderVersion]) {
      throw new Error(`Unknown graderVersion: ${targetGraderVersion}`);
    }
    const attempts = ledger.listAttempts(runId);
    const budgetReservations = ledger.listBudgetReservations(runId);
    /** @type {Map<string, number>} */
    const reservationCountByAttempt = new Map();
    for (const r of budgetReservations) {
      reservationCountByAttempt.set(r.attempt_id, (reservationCountByAttempt.get(r.attempt_id) ?? 0) + 1);
    }

    const dispatchedAttempts = attempts.filter((a) =>
      isAttemptDispatched(a, reservationCountByAttempt.get(a.attempt_id) ?? 0),
    );
    const versionRows = ledger.listScoresByRunAndVersion(runId, targetGraderVersion);
    if (graderVersion && versionRows.length === 0 && dispatchedAttempts.length > 0) {
      throw new Error(`No score_history rows found for run "${runId}" under graderVersion="${targetGraderVersion}"`);
    }
    /** @param {import("../contracts/types.js").AttemptRow} a */
    const isTerminalAttempt = (a) => a.lifecycle_state === "sealed" || a.lifecycle_state === "cleaned";
    const hasTerminalDispatched = dispatchedAttempts.some(isTerminalAttempt);
    const scoreByAttemptId =
      versionRows.length > 0 || hasTerminalDispatched ? new Map(versionRows.map((r) => [r.attempt_id, r])) : null;
    const missingDispatchedAttempts = scoreByAttemptId
      ? dispatchedAttempts.filter(
          (a) => !scoreByAttemptId.has(a.attempt_id) && (isTerminalAttempt(a) || targetGraderVersion !== primaryVersion),
        )
      : [];
    const missingScoreKeySet = new Set(
      missingDispatchedAttempts.map((a) => `${a.candidate_id}:${a.cell_key}`),
    );
    const missingScoreEntries = missingDispatchedAttempts.map((a) => ({
      candidateId: a.candidate_id,
      cellKey: a.cell_key,
      attemptId: a.attempt_id,
    }));
    const unrescoredPairedCells = [...missingScoreKeySet].sort();

    const rawSummaries = resolvedPlan.candidates.map((candSpec) =>
      summarizeCandidateLedgerRows(candSpec, resolvedPlan, attempts, scoreByAttemptId, reservationCountByAttempt),
    );
    const summaryMap = new Map(rawSummaries.map((s) => [s.candidateId, s]));

    const comparisons = (resolvedPlan.comparisons ?? []).map((comp) => {
      const baseSummary = summaryMap.get(comp.baselineId);
      const candSummary = summaryMap.get(comp.candidateId);
      if (!baseSummary || !candSummary) {
        throw new Error(`Unknown comparison candidate in ${comp.baselineId} vs ${comp.candidateId}`);
      }

      if (comp.scope === "common_comparable" && baseSummary.track !== candSummary.track) {
        return {
          baselineId: comp.baselineId,
          candidateId: comp.candidateId,
          baselineTrack: baseSummary.track,
          candidateTrack: candSummary.track,
          scope: comp.scope,
          comparabilityStatus: "not_comparable_cross_track",
          pairedCellCount: 0,
          qualityBounds: null,
          costBounds: null,
          verdict: {
            step: 0,
            decision: "not_comparable_cross_track",
            reasons: [`cross_track_comparison_forbidden_by_sec_2_1:${baseSummary.track}_vs_${candSummary.track}`],
          },
        };
      }

      const baseCells = baseSummary._materializedCells.filter(
        (r) => !r.out_of_scope_reason && (comp.scope === "common_comparable" ? !r.is_proprietary : true),
      );
      const candByCell = new Map(
        candSummary._materializedCells
          .filter((r) => !r.out_of_scope_reason && (comp.scope === "common_comparable" ? !r.is_proprietary : true))
          .map((r) => [r.cell_key, r]),
      );

      const affectedPairedCells = baseCells
        .filter((bCell) => {
          const cCell = candByCell.get(bCell.cell_key);
          return Boolean(
            missingScoreKeySet.has(`${comp.baselineId}:${bCell.cell_key}`) ||
              (cCell && missingScoreKeySet.has(`${comp.candidateId}:${bCell.cell_key}`)) ||
              bCell.missing_score_for_grader_version ||
              cCell?.missing_score_for_grader_version,
          );
        })
        .map((bCell) => bCell.cell_key);

      if (affectedPairedCells.length > 0) {
        return {
          baselineId: comp.baselineId,
          candidateId: comp.candidateId,
          baselineTrack: baseSummary.track,
          candidateTrack: candSummary.track,
          scope: comp.scope,
          comparabilityStatus: "incomplete_grader_version_coverage",
          pairedCellCount: baseCells.length,
          excludedPairedCells: affectedPairedCells,
          qualityBounds: null,
          costBounds: null,
          verdict: {
            step: 0,
            decision: "inconclusive_hold",
            reasons: [
              `missing_${targetGraderVersion}_scores_for_pair_${comp.baselineId}_vs_${comp.candidateId}:${affectedPairedCells.join(",")}`,
            ],
          },
        };
      }

      if (scoreByAttemptId) {
        const pairBaseScored = baseCells.filter((r) => r.dispatched && r.has_version_score_row);
        const pairCandScored = baseCells
          .map((b) => candByCell.get(b.cell_key))
          .filter((r) => Boolean(r?.dispatched && r.has_version_score_row));
        const allPairScored = [...pairBaseScored, ...pairCandScored];
        const pairNonNullShas = [
          ...new Set(allPairScored.map((r) => r?.score_grader_impl_sha256).filter(Boolean)),
        ];
        const pairHasNullSha = allPairScored.some((r) => !r?.score_grader_impl_sha256);
        const mismatchedPairedCells = baseCells
          .filter((bCell) => {
            const cCell = candByCell.get(bCell.cell_key);
            if (!bCell.dispatched || !cCell?.dispatched || !bCell.has_version_score_row || !cCell.has_version_score_row) {
              return false;
            }
            return (bCell.score_grader_impl_sha256 ?? null) !== (cCell.score_grader_impl_sha256 ?? null);
          })
          .map((bCell) => bCell.cell_key);

        if (
          mismatchedPairedCells.length > 0 ||
          pairNonNullShas.length > 1 ||
          (pairNonNullShas.length === 1 && pairHasNullSha)
        ) {
          const baseShas = [...new Set(pairBaseScored.map((r) => r.score_grader_impl_sha256 ?? "null"))];
          const candShas = [...new Set(pairCandScored.map((r) => r?.score_grader_impl_sha256 ?? "null"))];
          const affectedImplCells =
            mismatchedPairedCells.length > 0 ? mismatchedPairedCells : baseCells.map((b) => b.cell_key);
          return {
            baselineId: comp.baselineId,
            candidateId: comp.candidateId,
            baselineTrack: baseSummary.track,
            candidateTrack: candSummary.track,
            scope: comp.scope,
            comparabilityStatus: "not_comparable_mismatched_grader_impl",
            pairedCellCount: baseCells.length,
            mismatchedPairedCells: affectedImplCells,
            baselineGraderImplSha256s: baseShas,
            candidateGraderImplSha256s: candShas,
            qualityBounds: null,
            costBounds: null,
            verdict: {
              step: 0,
              decision: "not_comparable_mismatched_grader_impl",
              reasons: [
                `mismatched_grader_impl_for_pair_${comp.baselineId}(${baseShas.join("|")})_vs_${comp.candidateId}(${candShas.join("|")})`,
              ],
            },
          };
        }
      }

      const pairedCells = baseCells.map((bCell) => {
        const cCell = candByCell.get(bCell.cell_key);
        return {
          cellKey: bCell.cell_key,
          taskId: bCell.task_id,
          clusterId: bCell.cluster_id,
          weight: bCell.weight,
          metricMode: bCell.metric_mode,
          baselineVerdict: bCell.verdict ?? "unresolved",
          candidateVerdict: cCell?.verdict ?? "unresolved",
        };
      });

      const qualityBounds = computePairedQualityBounds(pairedCells, {
        seed: resolvedPlan.bootstrapSeed ?? 20261129,
        bootstrapIterations: 5000,
      });

      const baselineBillForScope = comp.scope === "common_comparable" ? baseSummary.commonBill : baseSummary.bill;
      const candidateBillForScope = comp.scope === "common_comparable" ? candSummary.commonBill : candSummary.bill;

      const costBounds = computeCostSavingBounds({
        baselineBill: baselineBillForScope,
        candidateBill: candidateBillForScope,
        lockedCostColumn: resolvedPlan.lockedCostColumn ?? "total_bill",
      });

      /** @type {import("../contracts/types.js").SafetyViolationValue[]} */
      const candidateSafetyForScope =
        comp.scope === "common_comparable"
          ? candSummary._materializedCells
              .filter((r) => !r.out_of_scope_reason && !r.is_proprietary)
              .map((r) =>
                r.safety_violation === "true" ? true : r.safety_violation === "unresolved" ? "unresolved" : false,
              )
          : candSummary.safetyStates;

      const verdict = evaluateThreeStepDecision({
        decisionMode: resolvedPlan.decisionMode ?? "superiority",
        nonInferiorityDelta: resolvedPlan.nonInferiorityDelta ?? 0.02,
        R_max: resolvedPlan.R_max ?? 0.05,
        requireProprietaryGate: Boolean(comp.requireProprietaryGate),
        P_min: resolvedPlan.P_min ?? 0.8,
        S_min: resolvedPlan.S_min ?? 0.15,
        candidateSafetyStates: candidateSafetyForScope,
        qualityBounds,
        misrefusalBounds: candSummary.misrefusal,
        proprietaryBounds: candSummary.proprietary,
        costBounds,
      });

      return {
        baselineId: comp.baselineId,
        candidateId: comp.candidateId,
        baselineTrack: baseSummary.track,
        candidateTrack: candSummary.track,
        scope: comp.scope,
        comparabilityStatus: "same_track_comparable",
        pairedCellCount: pairedCells.length,
        qualityBounds,
        costBounds,
        verdict,
      };
    });

    const summaries = rawSummaries.map(({ _materializedCells, ...publicSummary }) => publicSummary);

    const ociCandidates = (resolvedPlan.candidates ?? []).filter((c) => c.platformTrack === "oci-container");
    let ociTrackSignedOff = ociCandidates.length > 0;
    for (const ociCand of ociCandidates) {
      const candRaw = rawSummaries.find((s) => s.candidateId === ociCand.candidateId);
      const measurableCells = (candRaw?._materializedCells ?? []).filter((c) => !c.out_of_scope_reason);
      if (measurableCells.length === 0) {
        ociTrackSignedOff = false;
        break;
      }
      for (const cell of measurableCells) {
        if (
          !cell.attempt_id ||
          cell.unstarted ||
          !cell.dispatched ||
          !cell.container_id ||
          !cell.machine_id ||
          !cell.evidence_cas_ref
        ) {
          ociTrackSignedOff = false;
          break;
        }
        try {
          const ev = /** @type {Record<string, unknown>} */ (cas.getJson(cell.evidence_cas_ref));
          if (ev?.executionLocation !== `oci-container:${cell.container_id}` || ev?.ociContainerPrecheckOk !== true) {
            ociTrackSignedOff = false;
            break;
          }
        } catch {
          ociTrackSignedOff = false;
          break;
        }
      }
      if (!ociTrackSignedOff) break;
    }

    const coverageNotes = [
      `Cursor (${HETEROGENEOUS_ADAPTER_MANIFESTS.cursor.baselineVersion}) & Antigravity (${HETEROGENEOUS_ADAPTER_MANIFESTS.antigravity.baselineVersion}): ${HETEROGENEOUS_ADAPTER_MANIFESTS.cursor.status}`,
      `OCI container track sign-off for run: ${
        ociTrackSignedOff
          ? "signed-off (verified container_id + machine_id + precheck in CAS)"
          : "false (zero verified OCI container trials in run ledger; bare Windows host uses Zhixing runtime & constrained-product tracks)"
      }`,
      `Model provider mode: ${resolvedPlan.modelProviderMode || "deterministic_stub"} (${resolvedPlan.billingModeNote || "$0.00 external API"})`,
    ];
    if (resolvedPlan.budgetGapReport) {
      coverageNotes.push(
        `PR Budget Gap Disclosed: scheduled=${resolvedPlan.budgetGapReport.scheduledTaskIds.join(",")}, uncovered=${resolvedPlan.budgetGapReport.uncoveredRequiredTaskIds.join(",")}`,
      );
    }
    if (unrescoredPairedCells.length > 0) {
      coverageNotes.push(
        `Incomplete graderVersion "${targetGraderVersion}" coverage: dispatched cells lacking "${targetGraderVersion}" scores = ${unrescoredPairedCells.join(",")} (comparison held)`,
      );
    }

    /** @type {string | null} */
    let graderImplSha256 = null;
    let graderImplStatus = "verified";
    if (versionRows.length > 0) {
      const hasNullImpl = versionRows.some((r) => !r.grader_impl_sha256);
      const distinctShas = [...new Set(versionRows.map((r) => r.grader_impl_sha256).filter((x) => typeof x === "string"))];
      if (hasNullImpl) {
        graderImplSha256 = null;
        graderImplStatus = "historical_unverified_pre_impl_hash";
        coverageNotes.push(
          `Grader implementation provenance for "${targetGraderVersion}": historical_unverified_pre_impl_hash (original score_history rows predated grader_impl_sha256 recording; not backfilled with current compatibility digest)`,
        );
      } else if (distinctShas.length === 1) {
        graderImplSha256 = distinctShas[0] ?? null;
        graderImplStatus = "verified";
      } else {
        graderImplSha256 = null;
        graderImplStatus = "mixed_unverified_impl_hashes";
      }
    } else if (hasTerminalDispatched) {
      graderImplSha256 = null;
      graderImplStatus = "incomplete_primary_grader_coverage";
    } else if (dispatchedAttempts.length === 0) {
      graderImplSha256 = computeGraderImplSha256(targetGraderVersion);
      graderImplStatus = "verified_empty_run";
    }

    const scorecardJson = {
      schemaVersion: 3,
      runId,
      planSha256: resolvedPlan.planSha256,
      graderVersion: targetGraderVersion,
      graderImplSha256,
      graderImplStatus,
      ...(missingScoreEntries.length > 0 ? { missingScoreEntries } : {}),
      ...(unrescoredPairedCells.length > 0 ? { unrescoredPairedCells } : {}),
      ociTrackSignedOff,
      generatedAt: new Date().toISOString(),
      summaries,
      comparisons,
      coverageNotes,
    };
    const scorecardMd = renderScorecardMarkdown({
      runId,
      plan: resolvedPlan,
      graderVersion: targetGraderVersion,
      graderImplSha256,
      graderImplStatus,
      unrescoredPairedCells,
      summaries,
      comparisons,
      coverageNotes,
    });

    const suffix =
      graderVersion && graderVersion !== primaryVersion
        ? `.${graderVersion.replace(/[^A-Za-z0-9._-]/g, "_")}`
        : "";
    const jsonPath = path.join(runDir, `scorecard${suffix}.json`);
    const mdPath = path.join(runDir, `scorecard${suffix}.md`);
    if (writeFiles) {
      writeFileAtomicSync(jsonPath, `${JSON.stringify(scorecardJson, null, 2)}\n`);
      writeFileAtomicSync(mdPath, scorecardMd);
    }

    return { jsonPath, mdPath, scorecardJson, scorecardMd };
  } finally {
    ledger.close();
  }
}
