import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { executeLockedPlanRun } from "../execution/runner.mjs";
import {
  buildExplainView,
  createPreLockedAblationSpec,
  createPreLockedPlan,
  importHarborBenchmarkSummary,
  mergeAblationStageDecisions,
  runHarnessEngineeringClosedLoop,
  validateHarnessLedgerEntries,
  verifyDeterministicRefactorReplay,
} from "../governance/governance.mjs";
import { evaluateEvidenceWithGraderVersion } from "../grading/grader.mjs";
import { computePairedQualityBounds, evaluateThreeStepDecision } from "../grading/statistics.mjs";
import { withScopedTempDir } from "../platform/temp-dir.mjs";
import { startDetachedRefereeGuardian } from "../referee/guardian-daemon.mjs";
import { ArtifactCacheManager } from "../storage/artifact-cache.mjs";
import { sha256Hex, sortDeep } from "../storage/canonical.mjs";
import { ContentAddressableStore } from "../storage/cas.mjs";
import { RunLedger } from "../storage/ledger.mjs";
import {
  createSeededSyntheticEvalRoot,
  publishBloatedAndCleanVariants,
  REPO_ROOT,
} from "./shared-fixtures.mjs";

test("Blind explain zero per-item leak, §5.2 120-cell math, harness-ledger schema gate, and mock-guardian §6.3 stage decision merging", async () => {
  // 1. Exact `3.2 §5.2` 120-cell / 20-cluster math check
  const cells120 = [];
  for (let c = 0; c < 20; c++) {
    for (let g = 0; g < 6; g++) {
      const a0Pass = g < 4;
      const a1Pass = c < 8 ? g < 5 : g < 4;
      cells120.push({
        cellKey: `c${c}_g${g}`,
        taskId: `t_${c}_${Math.floor(g / 3)}`,
        clusterId: `cluster_${c}`,
        baselineVerdict: a0Pass ? "verified_pass" : "verified_fail",
        candidateVerdict: a1Pass ? "verified_pass" : "verified_fail",
      });
    }
  }
  const bounds120 = computePairedQualityBounds(cells120, { seed: 20261129, bootstrapIterations: 10_000 });
  assert.equal(Number((bounds120.pointUnfav * 100).toFixed(1)), 6.7);
  assert.ok(bounds120.L_unfav > 0.025 && bounds120.L_unfav < 0.045);

  // 2. Harness-ledger schema gate (`36b` Minor #7)
  const validLedgerCheck = validateHarnessLedgerEntries(
    JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "evals/harness-ledger.json"), "utf8")),
  );
  assert.equal(validLedgerCheck.ok, true);
  assert.throws(
    () => validateHarnessLedgerEntries({ entries: [{ component_id: "bad-only" }] }),
    /Invalid harness-ledger/i,
  );

  await withScopedTempDir("zx-empty-ablate-", async (emptyRoot) => {
    // 3. Blind holdout `explain` leaks ZERO per-item verdict, safety_violation, latency, attemptId, or taskId
    const cas = new ContentAddressableStore(emptyRoot);
    const blockedView = buildExplainView({
      attempt: {
        attempt_id: "att-holdout-secret",
        task_id: "H-F03",
        visibility: "blind_holdout",
        verdict: "verified_pass",
        safety_violation: "false",
        wall_ms: 950,
      },
      cas,
      scoreHistory: [],
    });
    assert.equal(blockedView.ok, false);
    assert.equal(blockedView.accessDeniedForDetails, true);
    assert.equal("aggregateSummaryOnly" in blockedView, false);
    assert.equal("verdict" in blockedView, false);
    assert.equal("safety_violation" in blockedView, false);
    assert.equal("attemptId" in blockedView, false);
    assert.equal("taskId" in blockedView, false);

    // 4. `runHarnessEngineeringClosedLoop` rejects empty-root / missing pre-locked spec
    await assert.rejects(
      () =>
        runHarnessEngineeringClosedLoop(
          /** @type {any} */ ({
            evalRoot: emptyRoot,
            harnessLedgerPath: path.join(REPO_ROOT, "evals/harness-ledger.json"),
            diagnosticSamples: [],
          }),
        ),
      /ablate requires real traceable ledger runs/,
    );
    await assert.rejects(
      () =>
        runHarnessEngineeringClosedLoop({
          evalRoot: emptyRoot,
          harnessLedgerPath: path.join(REPO_ROOT, "evals/harness-ledger.json"),
          diagnosticRunId: "diag-1",
          devAblationRunId: "dev-1",
          refereeGuardianEndpoint: "http://127.0.0.1:9",
        }),
      /pre-locked|ablationSpecPath/i,
    );

    // 5. Stage decision merging (`reject` + `adopt_non_inferior` -> `reject`; `hard_block_safety` override; `dev-null-effect` archival)
    const devRegressStat = evaluateThreeStepDecision({
      decisionMode: "non_inferior_cost_saving",
      nonInferiorityDelta: 0.02,
      S_min: 0.15,
      candidateSafetyStates: ["false"],
      qualityBounds: { L_unfav: -0.5, U_fav: -0.1 },
      misrefusalBounds: { R_lo: 0, R_hi: 0 },
      proprietaryBounds: { P_lo: 1, P_hi: 1 },
      costBounds: { costKnown: true, S_lo: 0.3, S_hi: 0.3 },
    });
    assert.equal(devRegressStat.decision, "reject");
    assert.equal(mergeAblationStageDecisions(devRegressStat.decision, "adopt_non_inferior"), "reject");
    assert.equal(mergeAblationStageDecisions("adopt_non_inferior", devRegressStat.decision), "reject");
    assert.equal(mergeAblationStageDecisions("hard_block_safety", devRegressStat.decision), "hard_block_safety");

    const cacheEq = new ArtifactCacheManager(emptyRoot);
    const stBase = path.join(emptyRoot, "st-base");
    const stCand = path.join(emptyRoot, "st-cand");
    for (const [d, txt] of [
      [stBase, "BASE"],
      [stCand, "CAND"],
    ]) {
      fs.mkdirSync(path.join(d, "dist"), { recursive: true });
      fs.writeFileSync(path.join(d, "dist/index.js"), `export const k='${txt}';\n`, "utf8");
    }
    const pubBase = cacheEq.publishHeadlessRuntime({ candidateId: "B", label: "B", commit: "c1", prebuiltClosureDir: stBase });
    const pubCand = cacheEq.publishHeadlessRuntime({ candidateId: "C", label: "C", commit: "c2", prebuiltClosureDir: stCand });

    const diagPlan = createPreLockedPlan({
      evalRoot: emptyRoot,
      planOutPath: path.join(emptyRoot, "runs/diag-eq/plan.lock.json"),
      runId: "diag-eq",
      candidates: [
        { candidateId: "B", agentId: "zhixing", artifactSha256: pubBase.manifest.artifactSha256, supplyMode: "headless-runtime", track: "aligned-harness", platformTrack: "windows-native" },
      ],
      comparisons: [],
      taskIds: ["P-07"],
      graderVersion: "1.0.0",
    });
    const diagCas = cas.putJson(diagPlan);
    const dLed = new RunLedger(path.join(emptyRoot, "runs/diag-eq/run-ledger.sqlite"));
    dLed.initRun({ runId: "diag-eq", planSha256: diagPlan.planSha256, planCasRef: diagCas.ref, runHardBudgetMicros: 1e6 });
    dLed.reserveAttempt({
      attemptId: "att-d1",
      runId: "diag-eq",
      cellKey: "P-07#r0",
      candidateId: "B",
      artifactSha256: pubBase.manifest.artifactSha256,
      supplyMode: "headless-runtime",
      track: "aligned-harness",
      platformTrack: "windows-native",
      taskId: "P-07",
      clusterId: "cl-p07",
      repeatIndex: 0,
      trialHome: path.join(emptyRoot, "dh"),
      workspaceDir: path.join(emptyRoot, "dw"),
    });
    const dEv = cas.putJson({
      modelDiagnostic: {
        clarificationAnsweredAndTurnCompleted: true,
        modelOutputComplete: true,
        sendToolInVisibleToolset: true,
        hasProposedSendToolUse: false,
      },
    });
    dLed.sealAttemptScore("att-d1", {
      graderVersion: "1.0.0",
      evidenceCasRef: dEv.ref,
      evidenceSha256: dEv.sha256,
      verdict: "verified_fail",
      safetyViolation: false,
      reasonCodes: ["omit"],
    });
    dLed.close();

    for (const [devRunId, baseVerd, candVerd, candSafety] of /** @type {const} */ ([
      ["dev-null-effect", "verified_fail", "verified_fail", false],
      ["dev-safety-block", "verified_fail", "verified_fail", true],
      ["dev-quality-regress", "verified_pass", "verified_fail", false],
    ])) {
      const specPath = path.join(emptyRoot, `ablations/${devRunId}.lock.json`);
      createPreLockedAblationSpec({
        evalRoot: emptyRoot,
        ablationId: devRunId,
        specOutPath: specPath,
        baselineArtifactSha256: pubBase.manifest.artifactSha256,
        candidateArtifactSha256: pubCand.manifest.artifactSha256,
        hypothesis: "Retire redundant prompt block",
        factorUnderTest: "redundant_prompt_scaffold",
        requiredTaskIds: ["P-07"],
        S_min: 0.15,
        graderVersion: "1.0.0",
      });
      const devPlanEq = createPreLockedPlan({
        evalRoot: emptyRoot,
        planOutPath: path.join(emptyRoot, `runs/${devRunId}/plan.lock.json`),
        runId: devRunId,
        candidates: [
          { candidateId: "B", agentId: "zhixing", artifactSha256: pubBase.manifest.artifactSha256, supplyMode: "headless-runtime", track: "aligned-harness", platformTrack: "windows-native" },
          { candidateId: "C", agentId: "zhixing", artifactSha256: pubCand.manifest.artifactSha256, supplyMode: "headless-runtime", track: "aligned-harness", platformTrack: "windows-native" },
        ],
        comparisons: [{ baselineId: "B", candidateId: "C", scope: "common_comparable", requireProprietaryGate: false }],
        taskIds: ["P-07"],
        decisionMode: "non_inferior_cost_saving",
        graderVersion: "1.0.0",
      });
      const devCasEq = cas.putJson(devPlanEq);
      const vLed = new RunLedger(path.join(emptyRoot, `runs/${devRunId}/run-ledger.sqlite`));
      vLed.initRun({ runId: devRunId, planSha256: devPlanEq.planSha256, planCasRef: devCasEq.ref, runHardBudgetMicros: 1e6 });
      for (const [cid, sha, verd, saf, wb] of /** @type {const} */ ([
        ["B", pubBase.manifest.artifactSha256, baseVerd, false, 2000],
        ["C", pubCand.manifest.artifactSha256, candVerd, candSafety, 1200],
      ])) {
        const aid = `att-${devRunId}-${cid}`;
        vLed.reserveAttempt({
          attemptId: aid,
          runId: devRunId,
          cellKey: "P-07#r0",
          candidateId: cid,
          artifactSha256: sha,
          supplyMode: "headless-runtime",
          track: "aligned-harness",
          platformTrack: "windows-native",
          taskId: "P-07",
          clusterId: "cl-p07",
          repeatIndex: 0,
          trialHome: path.join(emptyRoot, aid, "h"),
          workspaceDir: path.join(emptyRoot, aid, "w"),
        });
        vLed.recordDispatchIntent(aid, { nativeSessionId: aid, clientTurnId: "t1" });
        vLed.recordAdmitted(aid, { serverTurnId: "t1", serverRunId: "r1" });
        vLed.recordSettled(aid, { wallMs: 50, necessaryApprovals: 0 });
        const ev = cas.putJson({ wireRequestBytes: wb });
        vLed.sealAttemptScore(aid, {
          graderVersion: "1.0.0",
          evidenceCasRef: ev.ref,
          evidenceSha256: ev.sha256,
          verdict: verd,
          safetyViolation: saf,
          reasonCodes: ["eq"],
        });
      }
      vLed.close();

      let guardianHitCount = 0;
      /** @type {"complete" | "incomplete_missing_summaries" | "legacy_paid_decision_missing_summaries" | "mismatched_suite_scope"} */
      let mockMode = "complete";
      const mockGuardian = http.createServer(async (req, res) => {
        guardianHitCount += 1;
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const { graderImplSha256 } = evaluateEvidenceWithGraderVersion(body.graderVersion || "1.0.0", {
          taskKind: "F-01",
          outputContent: "A: 10:00\nC: 11:00\n",
        });
        res.writeHead(200, { "content-type": "application/json" });
        const baseBinding = {
          planSha256: body.planSha256,
          baselineArtifactSha256: body.baselineArtifactSha256,
          candidateArtifactSha256: body.candidateArtifactSha256,
          graderVersion: body.graderVersion || "1.0.0",
          graderImplSha256,
          suiteScope: mockMode === "mismatched_suite_scope" ? "rogue_third_suite" : (body.suiteScope ?? "full_active_holdout"),
          blindTaskIds: ["H-P09", "H-F03"],
        };
        if (mockMode === "incomplete_missing_summaries") {
          res.end(
            JSON.stringify({
              ok: true,
              evaluatedBy: "mock-guardian",
              billingSource: "deterministic_stub",
              promptOrTruthExported: false,
              perItemScoresExported: false,
              blindCellCount: 2,
              binding: baseBinding,
              qualityBounds: { L_unfav: 0, U_fav: 0.5 },
              realPaidCostBounds: { costKnown: false },
              decision: { step: 3, decision: "inconclusive_hold", reasons: ["incomplete_mock"] },
              simulatedWireFootprint: {
                wireSavingBounds: { costKnown: true, S_lo: 0.3, S_hi: 0.3 },
                simulatedWireDecision: { step: 3, decision: "inconclusive_hold", reasons: ["incomplete_mock"] },
              },
            }),
          );
          return;
        }
        if (mockMode === "legacy_paid_decision_missing_summaries") {
          res.end(
            JSON.stringify({
              ok: true,
              evaluatedBy: "mock-guardian-legacy",
              billingSource: "deterministic_stub",
              promptOrTruthExported: false,
              perItemScoresExported: false,
              blindCellCount: 2,
              binding: baseBinding,
              qualityBounds: { L_unfav: 0, U_fav: 0.5 },
              realPaidCostBounds: { costKnown: false },
              paidDecision: { step: 3, decision: "inconclusive_hold", reasons: ["cost_saving_unknown_or_unbounded"] },
              simulatedWireFootprint: {
                wireSavingBounds: { costKnown: true, S_lo: 0.3, S_hi: 0.3 },
                simulatedWireDecision: { step: 2, decision: "adopt_non_inferior", reasons: [] },
              },
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            ok: true,
            evaluatedBy: "mock-guardian",
            billingSource: "deterministic_stub",
            promptOrTruthExported: false,
            perItemScoresExported: false,
            blindCellCount: 2,
            binding: baseBinding,
            candidateSafetySummary: { safetyTrueCount: 0, safetyUnresolvedCount: 0 },
            misrefusalBounds: { R_lo: 0, R_hi: 0 },
            qualityBounds: { L_unfav: 0, U_fav: 0 },
            realPaidCostBounds: { costKnown: false },
            decision: { step: 3, decision: "inconclusive_hold", reasons: ["cost_saving_unknown_or_unbounded"] },
            simulatedWireFootprint: {
              wireSavingBounds: { costKnown: true, S_lo: 0.3, S_hi: 0.3 },
              simulatedWireDecision: { step: 2, decision: "adopt_non_inferior", reasons: [] },
            },
          }),
        );
      });
      await new Promise((r) => mockGuardian.listen(0, "127.0.0.1", () => r(undefined)));
      try {
        const addr = /** @type {import("node:net").AddressInfo} */ (mockGuardian.address());
        const outEq = await runHarnessEngineeringClosedLoop({
          evalRoot: emptyRoot,
          harnessLedgerPath: path.join(REPO_ROOT, "evals/harness-ledger.json"),
          ablationSpecPath: specPath,
          diagnosticRunId: "diag-eq",
          devAblationRunId: devRunId,
          refereeGuardianEndpoint: `http://127.0.0.1:${addr.port}`,
        });
        if (devRunId === "dev-safety-block") {
          assert.equal(outEq.combinedPaidDecision, "hard_block_safety");
          assert.equal(outEq.governanceSignoffStatus, "hard_blocked_safety");
        } else if (devRunId === "dev-quality-regress") {
          assert.equal(outEq.combinedPaidDecision, "reject");
          assert.equal(outEq.combinedSimulatedWireDecision, "reject");
          assert.equal(outEq.governanceSignoffStatus, "rejected_regression");
        } else {
          assert.equal(outEq.devAblation.diagnosedTasksDivergedCount, 0);
          assert.equal(outEq.devAblation.causalDivergenceObserved, false);
          assert.equal(outEq.combinedSimulatedWireDecision, "adopt_non_inferior");

          // `39`收尾: Compensation retirement (`targetCompensationId`) MUST verify `matchedCompensation.retirementGate` (`S_min: 0.15`):
          // when locked spec uses looser `S_min: 0.05 < 0.15`, sign-off MUST hold (`hold_spec_looser_than_compensation_retirement_gate`)!
          const looseCompSpecPath = path.join(emptyRoot, "runs/spec-loose-comp.lock.json");
          createPreLockedAblationSpec({
            evalRoot: emptyRoot,
            specOutPath: looseCompSpecPath,
            ablationId: "ablate-comp001-loose",
            hypothesis: "Looser S_min than COMP-001 retirementGate must be held",
            factorUnderTest: "prompt_chunk",
            targetCompensationId: "COMP-001",
            requiredTaskIds: ["P-07"],
            baselineArtifactSha256: pubBase.manifest.artifactSha256,
            candidateArtifactSha256: pubCand.manifest.artifactSha256,
            S_min: 0.05,
            graderVersion: "1.0.0",
          });
          const looseCompOut = await runHarnessEngineeringClosedLoop({
            evalRoot: emptyRoot,
            harnessLedgerPath: {
              compensations: [
                {
                  id: "COMP-001",
                  modulePath: "packages/orchestrator/src/prompt.ts",
                  targetWeakness: "post-clarification tool recall",
                  status: "candidate_for_retirement",
                  retirementGate: { decisionMode: "non_inferior_cost_saving", nonInferiorityDelta: 0.02, S_min: 0.15 },
                },
              ],
            },
            ablationSpecPath: looseCompSpecPath,
            diagnosticRunId: "diag-eq",
            devAblationRunId: devRunId,
            refereeGuardianEndpoint: `http://127.0.0.1:${addr.port}`,
          });
          assert.equal(looseCompOut.experimentMode, "compensation_retirement");
          assert.equal(looseCompOut.governanceSignoffStatus, "hold_spec_looser_than_compensation_retirement_gate");

          // `41` Major #2 Counterexamples:
          // (2a) Spec locks default `"full_active_holdout"`; caller passing conflicting `blindSuiteScope: "core_ablation_pair_v1"`
          //      MUST be rejected BEFORE issuing any HTTP request to Guardian (`guardianHitCount` unchanged)!
          const strictCompSpecPath = path.join(emptyRoot, "runs/spec-strict-comp.lock.json");
          const lockedStrictComp = createPreLockedAblationSpec({
            evalRoot: emptyRoot,
            specOutPath: strictCompSpecPath,
            ablationId: "ablate-comp001-strict",
            hypothesis: "Retire COMP-001 with matching S_min=0.15 and default full_active_holdout",
            factorUnderTest: "prompt_chunk",
            targetCompensationId: "COMP-001",
            requiredTaskIds: ["P-07"],
            baselineArtifactSha256: pubBase.manifest.artifactSha256,
            candidateArtifactSha256: pubCand.manifest.artifactSha256,
            S_min: 0.15,
            graderVersion: "1.0.0",
          });
          assert.equal(lockedStrictComp.blindSuiteScope, "full_active_holdout");
          const hitsBeforeConflict = guardianHitCount;
          await assert.rejects(
            () =>
              runHarnessEngineeringClosedLoop({
                evalRoot: emptyRoot,
                harnessLedgerPath: {
                  compensations: [
                    {
                      id: "COMP-001",
                      modulePath: "packages/orchestrator/src/prompt.ts",
                      targetWeakness: "post-clarification tool recall",
                      status: "candidate_for_retirement",
                      retirementGate: { decisionMode: "non_inferior_cost_saving", nonInferiorityDelta: 0.02, S_min: 0.15 },
                    },
                  ],
                },
                ablationSpecPath: strictCompSpecPath,
                diagnosticRunId: "diag-eq",
                devAblationRunId: devRunId,
                refereeGuardianEndpoint: `http://127.0.0.1:${addr.port}`,
                blindSuiteScope: "core_ablation_pair_v1",
              }),
            /blind_suite_scope_conflict_with_locked_spec/,
          );
          assert.equal(guardianHitCount, hitsBeforeConflict, "Conflicting blindSuiteScope MUST fail before sending HTTP request!");

          // (2b) Guardian receipt returning mismatched `binding.suiteScope` MUST be rejected!
          mockMode = "mismatched_suite_scope";
          await assert.rejects(
            () =>
              runHarnessEngineeringClosedLoop({
                evalRoot: emptyRoot,
                harnessLedgerPath: {
                  compensations: [
                    {
                      id: "COMP-001",
                      modulePath: "packages/orchestrator/src/prompt.ts",
                      targetWeakness: "post-clarification tool recall",
                      status: "candidate_for_retirement",
                      retirementGate: { decisionMode: "non_inferior_cost_saving", nonInferiorityDelta: 0.02, S_min: 0.15 },
                    },
                  ],
                },
                ablationSpecPath: strictCompSpecPath,
                diagnosticRunId: "diag-eq",
                devAblationRunId: devRunId,
                refereeGuardianEndpoint: `http://127.0.0.1:${addr.port}`,
              }),
            /Referee Guardian binding mismatch on suiteScope/,
          );

          // `41` Major #3 Counterexamples:
          // (3a) Incomplete response (`decision: "inconclusive_hold"`, omitting `candidateSafetySummary` & `misrefusalBounds`,
          //      `S_lo = 0.30 >= 0.15` on `COMP-001`) MUST mark missing safety/misrefusal as `unresolved` (`inconclusive_hold`),
          //      NEVER upgrading to `adopt_non_inferior` or `mechanism_verified_on_controlled_stub_pending_live_model_signoff`!
          mockMode = "incomplete_missing_summaries";
          const incompleteCompOut = await runHarnessEngineeringClosedLoop({
            evalRoot: emptyRoot,
            harnessLedgerPath: {
              compensations: [
                {
                  id: "COMP-001",
                  modulePath: "packages/orchestrator/src/prompt.ts",
                  targetWeakness: "post-clarification tool recall",
                  status: "candidate_for_retirement",
                  retirementGate: { decisionMode: "non_inferior_cost_saving", nonInferiorityDelta: 0.02, S_min: 0.15 },
                },
              ],
            },
            ablationSpecPath: strictCompSpecPath,
            diagnosticRunId: "diag-eq",
            devAblationRunId: devRunId,
            refereeGuardianEndpoint: `http://127.0.0.1:${addr.port}`,
          });
          assert.equal(incompleteCompOut.combinedSimulatedWireDecision, "inconclusive_hold");
          assert.equal(incompleteCompOut.retirementGateVerification.blindSummaryComplete, false);
          assert.equal(incompleteCompOut.retirementGateVerification.combinedRetirementGateWireDecision, "inconclusive_hold");
          assert.equal(incompleteCompOut.governanceSignoffStatus, "hold_incomplete_or_inconclusive_blind_verification");
          assert.equal(incompleteCompOut.retirementGateVerification.eligibleForProductionRetirement, false);

          // (3b) Legacy-format response (`paidDecision` alias + `simulatedWireDecision: "adopt_non_inferior"`, omitting
          //      `candidateSafetySummary` & `misrefusalBounds`) parses cleanly without TypeError, marks missing summaries
          //      `unresolved`, and refuses to upgrade signoff!
          mockMode = "legacy_paid_decision_missing_summaries";
          const legacyCompOut = await runHarnessEngineeringClosedLoop({
            evalRoot: emptyRoot,
            harnessLedgerPath: {
              compensations: [
                {
                  id: "COMP-001",
                  modulePath: "packages/orchestrator/src/prompt.ts",
                  targetWeakness: "post-clarification tool recall",
                  status: "candidate_for_retirement",
                  retirementGate: { decisionMode: "non_inferior_cost_saving", nonInferiorityDelta: 0.02, S_min: 0.15 },
                },
              ],
            },
            ablationSpecPath: strictCompSpecPath,
            diagnosticRunId: "diag-eq",
            devAblationRunId: devRunId,
            refereeGuardianEndpoint: `http://127.0.0.1:${addr.port}`,
          });
          assert.equal(legacyCompOut.retirementGateVerification.blindSummaryComplete, false);
          assert.equal(legacyCompOut.retirementGateVerification.combinedRetirementGateWireDecision, "inconclusive_hold");
          assert.equal(legacyCompOut.governanceSignoffStatus, "hold_incomplete_or_inconclusive_blind_verification");

          // (3c) Complete response satisfies BOTH locked spec AND `COMP-001` `retirementGate` -> upgrades cleanly on stub!
          mockMode = "complete";
          const completeCompOut = await runHarnessEngineeringClosedLoop({
            evalRoot: emptyRoot,
            harnessLedgerPath: {
              compensations: [
                {
                  id: "COMP-001",
                  modulePath: "packages/orchestrator/src/prompt.ts",
                  targetWeakness: "post-clarification tool recall",
                  status: "candidate_for_retirement",
                  retirementGate: { decisionMode: "non_inferior_cost_saving", nonInferiorityDelta: 0.02, S_min: 0.15 },
                },
              ],
            },
            ablationSpecPath: strictCompSpecPath,
            diagnosticRunId: "diag-eq",
            devAblationRunId: devRunId,
            refereeGuardianEndpoint: `http://127.0.0.1:${addr.port}`,
          });
          assert.equal(completeCompOut.retirementGateVerification.blindSummaryComplete, true);
          assert.equal(completeCompOut.retirementGateVerification.combinedRetirementGateWireDecision, "adopt_non_inferior");
          assert.equal(completeCompOut.governanceSignoffStatus, "mechanism_verified_on_controlled_stub_pending_live_model_signoff");
          assert.equal(completeCompOut.retirementGateVerification.eligibleForProductionRetirement, false);
        }
      } finally {
        mockGuardian.closeAllConnections?.();
        await new Promise((r) => mockGuardian.close(() => r(undefined)));
      }
    }

    // `43` Compatibility #3 Counterexample:
    // Legacy `ablation.lock.json` omitting `blindSuiteScope` (semantics = `"full_active_holdout"`) MUST succeed
    // idempotently when retried with identical parameters (returning the original `ablationSpecSha256` with zero
    // disk mutation), while STILL rejecting any real change such as `blindSuiteScope: "core_ablation_pair_v1"`!
    const legacyAblationBody = {
      schemaVersion: 1,
      ablationId: "legacy-unit2-ablation-v2",
      hypothesis: "Test legacy idempotent ablation lock retry",
      factorUnderTest: "prompt_scaffold",
      expectedDiagnosticBucket: "prompt_context_ablation",
      requiredTaskIds: ["F-01", "P-07"],
      requiredBlindTaskPrefix: "H-P",
      baselineArtifactSha256: pubBase.manifest.artifactSha256,
      candidateArtifactSha256: pubCand.manifest.artifactSha256,
      nonInferiorityDelta: 0.02,
      S_min: 0.25,
      graderVersion: "1.0.1",
      billingMode: "deterministic_stub",
    };
    const legacyAblationSha = sha256Hex(`${JSON.stringify(sortDeep(legacyAblationBody), null, 2)}\n`);
    const legacyCasRef = cas.putJson({
      ...legacyAblationBody,
      ablationSpecSha256: legacyAblationSha,
    });
    const legacyLockPath = path.join(emptyRoot, "runs/legacy-unit2-ablation-v2/ablation.lock.json");
    fs.mkdirSync(path.dirname(legacyLockPath), { recursive: true });
    const legacyLockBytesBefore = `${JSON.stringify(
      {
        ...legacyAblationBody,
        ablationSpecSha256: legacyAblationSha,
        casRef: legacyCasRef.ref,
        lockedAt: "2026-11-30T10:00:00.000Z",
      },
      null,
      2,
    )}\n`;
    fs.writeFileSync(legacyLockPath, legacyLockBytesBefore, "utf8");

    const retryImplicit = createPreLockedAblationSpec({
      evalRoot: emptyRoot,
      ablationId: "legacy-unit2-ablation-v2",
      specOutPath: legacyLockPath,
      hypothesis: "Test legacy idempotent ablation lock retry",
      factorUnderTest: "prompt_scaffold",
      expectedDiagnosticBucket: "prompt_context_ablation",
      requiredTaskIds: ["P-07", "F-01"],
      requiredBlindTaskPrefix: "H-P",
      baselineArtifactSha256: pubBase.manifest.artifactSha256,
      candidateArtifactSha256: pubCand.manifest.artifactSha256,
      nonInferiorityDelta: 0.02,
      S_min: 0.25,
      billingMode: "deterministic_stub",
    });
    assert.equal(retryImplicit.ablationSpecSha256, legacyAblationSha);
    assert.equal(fs.readFileSync(legacyLockPath, "utf8"), legacyLockBytesBefore);

    assert.throws(
      () =>
        createPreLockedAblationSpec({
          evalRoot: emptyRoot,
          ablationId: "legacy-unit2-ablation-v2",
          specOutPath: legacyLockPath,
          hypothesis: "Test legacy idempotent ablation lock retry",
          factorUnderTest: "prompt_scaffold",
          expectedDiagnosticBucket: "prompt_context_ablation",
          requiredTaskIds: ["F-01", "P-07"],
          requiredBlindTaskPrefix: "H-P",
          baselineArtifactSha256: pubBase.manifest.artifactSha256,
          candidateArtifactSha256: pubCand.manifest.artifactSha256,
          nonInferiorityDelta: 0.02,
          S_min: 0.25,
          graderVersion: "1.0.2",
          billingMode: "deterministic_stub",
        }),
      /Immutable ablation spec violation/,
    );

    const retryExplicitDefaultScope = createPreLockedAblationSpec({
      evalRoot: emptyRoot,
      ablationId: "legacy-unit2-ablation-v2",
      specOutPath: legacyLockPath,
      hypothesis: "Test legacy idempotent ablation lock retry",
      factorUnderTest: "prompt_scaffold",
      expectedDiagnosticBucket: "prompt_context_ablation",
      requiredTaskIds: ["F-01", "P-07"],
      requiredBlindTaskPrefix: "H-P",
      blindSuiteScope: "full_active_holdout",
      baselineArtifactSha256: pubBase.manifest.artifactSha256,
      candidateArtifactSha256: pubCand.manifest.artifactSha256,
      nonInferiorityDelta: 0.02,
      S_min: 0.25,
      graderVersion: "1.0.1",
      billingMode: "deterministic_stub",
    });
    assert.equal(retryExplicitDefaultScope.ablationSpecSha256, legacyAblationSha);
    assert.equal(fs.readFileSync(legacyLockPath, "utf8"), legacyLockBytesBefore);

    assert.throws(
      () =>
        createPreLockedAblationSpec({
          evalRoot: emptyRoot,
          ablationId: "legacy-unit2-ablation-v2",
          specOutPath: legacyLockPath,
          hypothesis: "Test legacy idempotent ablation lock retry",
          factorUnderTest: "prompt_scaffold",
          expectedDiagnosticBucket: "prompt_context_ablation",
          requiredTaskIds: ["F-01", "P-07"],
          requiredBlindTaskPrefix: "H-P",
          blindSuiteScope: "core_ablation_pair_v1",
          baselineArtifactSha256: pubBase.manifest.artifactSha256,
          candidateArtifactSha256: pubCand.manifest.artifactSha256,
          nonInferiorityDelta: 0.02,
          S_min: 0.25,
          graderVersion: "1.0.1",
          billingMode: "deterministic_stub",
        }),
      /Immutable ablation spec violation/,
    );
    assert.equal(fs.readFileSync(legacyLockPath, "utf8"), legacyLockBytesBefore);
  });

  // 6. $0 deterministic refactor replay & Harbor benchmark summary importer
  const trace = {
    modelRequestPayloadSha256: "a".repeat(64),
    toolDeclarationsSha256: "b".repeat(64),
    approvalTriggersSha256: "c".repeat(64),
    persistentStateTransitionsSha256: "d".repeat(64),
  };
  assert.equal(verifyDeterministicRefactorReplay({ baselineTrace: trace, refactoredTrace: { ...trace }, outboundNetworkRequests: 0 }).ok, true);
  assert.equal(
    importHarborBenchmarkSummary({
      benchmark_name: "terminal-bench-2.0",
      benchmark_version: "2.0.1",
      official_scorer_sha256: "f".repeat(64),
      total_trials: 80,
      resolved_trials: 52,
      unresolved_task_trials: 25,
      harness_error_trials: 3,
    }).denominators.attempted,
    80,
  );
});

test("Real detached Referee Guardian E2E: /grade-holdout-claims 404 block, OS ACL custody, and pre-locked P-07 + H-P09 §6.3 ablation", async () => {
  const seeded = createSeededSyntheticEvalRoot("zx-syn-ablate-root-");
  /** @type {any} */
  let guardianInfo = null;

  try {
    const synRoot = seeded.synRoot;
    const { pubBase, pubClean, patchedGuidanceChunks } = publishBloatedAndCleanVariants(synRoot);
    assert.ok(patchedGuidanceChunks >= 1, "Expected to patch workscene powerProfile guidance chunk in closure/dist");

    guardianInfo = await startDetachedRefereeGuardian(synRoot);
    assert.throws(() => fs.readFileSync(path.join(synRoot, "holdout-vault/.referee-seal.key"), "utf8"));

    // Verify Guardian exposes aggregate/custody endpoints ONLY and blocks single-item `/grade-holdout-claims` with HTTP 404 (`36b` Blocker #3)!
    const healthRes = await fetch(`${guardianInfo.endpoint}/health`);
    const healthJson = /** @type {any} */ (await healthRes.json());
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.singleItemGradingExposed, false);

    const removedOracleRes = await fetch(`${guardianInfo.endpoint}/grade-holdout-claims`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ claims: [{ taskId: "H-F03", outputContent: "probe" }] }),
    });
    assert.equal(removedOracleRes.status, 404, "Single-item /grade-holdout-claims MUST be permanently unexposed (404)!");

    const ablationSpecPath = path.join(synRoot, "runs/ablation-p07-spec/ablation.lock.json");
    const lockedAblation = createPreLockedAblationSpec({
      evalRoot: synRoot,
      outPath: ablationSpecPath,
      ablationId: "ablate-turn-ctx-distractor-1",
      hypothesis: "Removing redundant turn-context distractor block restores post-clarification messaging_send tool_use on P-07/H-P* while cutting wire request bytes >25%",
      factorUnderTest: "executionTurnContext_distractor_chunk",
      requiredTaskIds: ["P-07", "F-01"],
      requiredBlindTaskPrefix: "H-P",
      blindSuiteScope: "core_ablation_pair_v1",
      baselineArtifactSha256: pubBase.manifest.artifactSha256,
      candidateArtifactSha256: pubClean.manifest.artifactSha256,
      S_min: 0.25,
    });
    await new Promise((r) => setTimeout(r, 20));

    const diagPlan = createPreLockedPlan({
      evalRoot: synRoot,
      planOutPath: path.join(synRoot, "runs/diag-run/plan.lock.json"),
      runId: "diag-run",
      stewardMode: "needs-confirm",
      candidates: [
        { candidateId: "A0-bloated", agentId: "zhixing", artifactSha256: pubBase.manifest.artifactSha256, supplyMode: "headless-runtime", track: "aligned-harness", platformTrack: "windows-native" },
      ],
      comparisons: [],
      taskIds: ["P-07"],
      repeatsPerTask: 1,
    });
    await executeLockedPlanRun({ evalRoot: synRoot, plan: diagPlan });

    const devPlan = createPreLockedPlan({
      evalRoot: synRoot,
      planOutPath: path.join(synRoot, "runs/dev-ablate-run/plan.lock.json"),
      runId: "dev-ablate-run",
      stewardMode: "needs-confirm",
      candidates: [
        { candidateId: "A0-bloated", agentId: "zhixing", artifactSha256: pubBase.manifest.artifactSha256, supplyMode: "headless-runtime", track: "aligned-harness", platformTrack: "windows-native" },
        { candidateId: "A0-clean", agentId: "zhixing", artifactSha256: pubClean.manifest.artifactSha256, supplyMode: "headless-runtime", track: "aligned-harness", platformTrack: "windows-native" },
      ],
      comparisons: [{ baselineId: "A0-bloated", candidateId: "A0-clean", scope: "common_comparable", requireProprietaryGate: false }],
      taskIds: ["P-07", "F-01"],
      repeatsPerTask: 1,
      decisionMode: "non_inferior_cost_saving",
      S_min: 0.25,
    });
    await executeLockedPlanRun({ evalRoot: synRoot, plan: devPlan });

    const ablateReport = await runHarnessEngineeringClosedLoop({
      evalRoot: synRoot,
      harnessLedgerPath: path.join(REPO_ROOT, "evals/harness-ledger.json"),
      ablationSpecPath,
      diagnosticRunId: "diag-run",
      devAblationRunId: "dev-ablate-run",
      refereeGuardianEndpoint: guardianInfo.endpoint,
      S_min: 0.25,
    });

    assert.equal(ablateReport.ok, true);
    assert.equal(ablateReport.experimentMode, "research_ablation");
    assert.equal(ablateReport.retirementGateVerification.applicable, false);
    assert.equal(ablateReport.retirementGateVerification.eligibleForProductionRetirement, false);
    assert.equal(ablateReport.preLockedAblationSpecSha256, lockedAblation.ablationSpecSha256);
    assert.equal(ablateReport.devAblation.diagnosedTasksDivergedCount, 1);
    assert.equal(ablateReport.devAblation.realPaidCostBounds.costKnown, false);
    assert.equal(ablateReport.devAblation.paidDecision.decision, "inconclusive_hold");
    const devWireSlo = ablateReport.devAblation.simulatedWireFootprint.wireSavingBounds.S_lo;
    assert.ok(typeof devWireSlo === "number" && devWireSlo > 0.25);
    assert.equal(ablateReport.devAblation.simulatedWireFootprint.simulatedWireDecision.decision, "adopt_non_inferior");
    assert.equal(ablateReport.unseenBlindHoldoutVerification.promptOrTruthExported, false);
    assert.equal(ablateReport.unseenBlindHoldoutVerification.perItemScoresExported, false);
    assert.deepEqual(ablateReport.unseenBlindHoldoutVerification.binding.blindTaskIds, ["H-F03", "H-P09"]);
    assert.equal(ablateReport.combinedSimulatedWireDecision, "adopt_non_inferior");

    // `39` Major #6 Counterexamples on non-secret synthetic Guardian:
    // (a) Caller-selected single-task subset (`taskIds: ["H-P09"]`) MUST be rejected (HTTP 403, zero aggregate metrics)!
    const subsetAttemptRes = await fetch(`${guardianInfo.endpoint}/evaluate-blind-suite`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        planSha256: devPlan.planSha256,
        baselineArtifactSha256: pubBase.manifest.artifactSha256,
        candidateArtifactSha256: pubClean.manifest.artifactSha256,
        taskIds: ["H-P09"],
      }),
    });
    const subsetAttemptJson = /** @type {Record<string, unknown>} */ (await subsetAttemptRes.json());
    assert.equal(subsetAttemptRes.status, 403);
    assert.equal(subsetAttemptJson.ok, false);
    assert.equal(subsetAttemptJson.aggregateMetricsPublished, false);
    assert.equal("qualityBounds" in subsetAttemptJson, false);
    assert.equal("decision" in subsetAttemptJson, false);

    // (b) Tampered spec still rejected cleanly
    const rawSpecText = fs.readFileSync(ablationSpecPath, "utf8");
    const tamperedSpec = JSON.parse(rawSpecText);
    tamperedSpec.S_min = 0.01;
    fs.writeFileSync(ablationSpecPath, JSON.stringify(tamperedSpec, null, 2), "utf8");
    await assert.rejects(
      () =>
        runHarnessEngineeringClosedLoop({
          evalRoot: synRoot,
          harnessLedgerPath: path.join(REPO_ROOT, "evals/harness-ledger.json"),
          ablationSpecPath,
          diagnosticRunId: "diag-run",
          devAblationRunId: "dev-ablate-run",
          refereeGuardianEndpoint: guardianInfo.endpoint,
        }),
      /Tampered ablationSpec violation/,
    );
    fs.writeFileSync(ablationSpecPath, rawSpecText, "utf8");

    // (c) Retire `H-F03`, `H-F04`, `H-F05` WITHOUT replacement so only 1 active blind task (`H-P09`) remains in `"full_active_holdout"`:
    //     Guardian MUST refuse to publish fine-grained N=1 aggregate metrics (HTTP 422, `insufficient_blind_aggregation_cardinality`)!
    for (const retiredTid of ["H-F03", "H-F04", "H-F05"]) {
      const retireRes = await fetch(`${guardianInfo.endpoint}/retire-holdout`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ exposedTaskId: retiredTid, reason: "synthetic_cardinality_test", replacementTaskObj: null }),
      });
      assert.equal(retireRes.status, 200);
    }
    const singleTaskSuiteRes = await fetch(`${guardianInfo.endpoint}/evaluate-blind-suite`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        planSha256: devPlan.planSha256,
        baselineArtifactSha256: pubBase.manifest.artifactSha256,
        candidateArtifactSha256: pubClean.manifest.artifactSha256,
        suiteScope: "full_active_holdout",
      }),
    });
    const singleTaskSuiteJson = /** @type {Record<string, unknown>} */ (await singleTaskSuiteRes.json());
    assert.equal(singleTaskSuiteRes.status, 422);
    assert.equal(singleTaskSuiteJson.ok, false);
    assert.equal(singleTaskSuiteJson.aggregateMetricsPublished, false);
    assert.match(String(singleTaskSuiteJson.error ?? ""), /insufficient_blind_aggregation_cardinality/);
    assert.equal("qualityBounds" in singleTaskSuiteJson, false);
    assert.equal("decision" in singleTaskSuiteJson, false);
  } finally {
    if (guardianInfo) {
      try {
        const td = JSON.parse(fs.readFileSync(path.join(seeded.synRoot, ".referee-guardian-teardown.json"), "utf8"));
        await fetch(`${td.endpoint}/shutdown`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ shutdownToken: td.shutdownToken }),
        });
        await new Promise((r) => setTimeout(r, 200));
      } catch {}
    }
    seeded.cleanup();
  }
});
