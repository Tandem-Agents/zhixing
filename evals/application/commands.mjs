import fs from "node:fs";
import path from "node:path";
import { runDoctorPreflight } from "../execution/doctor.mjs";
import { resumeInterruptedRun } from "../execution/recovery.mjs";
import { executeLockedPlanRun } from "../execution/runner.mjs";
import {
  createPreLockedAblationSpec,
  runHarnessEngineeringClosedLoop,
} from "../governance/ablation-service.mjs";
import { generateRunReport, runBilateralRescore } from "../governance/comparison-service.mjs";
import { importHarborBenchmarkSummary } from "../governance/harbor-importer.mjs";
import {
  buildExplainView,
  HoldoutVaultManager,
  verifyDeterministicRefactorReplay,
} from "../governance/holdout-governance.mjs";
import { createPreLockedPlan } from "../governance/plan-service.mjs";
import { runVerifyCaseSuite } from "../grading/verify-case.mjs";
import { applyRefereeExclusiveAcl } from "../platform/acl-guard.mjs";
import { cleanAttemptResources } from "../platform/execution-env.mjs";
import { OciTrialSandbox } from "../platform/oci-sandbox.mjs";
import { ContentAddressableStore } from "../storage/cas.mjs";
import { RunLedger } from "../storage/ledger.mjs";

/**
 * Explicit Application Layer Use-Case Handlers (`evals/application/commands.mjs`, `36b` §三).
 */

export const HELP_TEXT = [
  "Usage: pnpm eval <command> [options]",
  "",
  "Environment / Root:",
  "  --eval-root <path>   Explicit out-of-repo evaluation root (or set ZHIXING_EVAL_ROOT)",
  "",
  "Core Commands (3.2 §1.1):",
  "  init          Initialize out-of-repo <EVAL_ROOT> partitions (auth-vault/, holdout-vault/, cas/, runs/)",
  "  doctor        Run $0 contract preflight (dual-mode equivalence, Steward/callback probes, isolation)",
  "  verify-case   Run mandatory $0 positive/negative grader & §5.1 decision calibration suite",
  "  plan          Pre-lock an immutable plan.lock.json before viewing candidate scores",
  "  run           Execute a locked plan.lock.json into single-writer run-ledger.sqlite",
  "  resume        Recover an interrupted run preserving machine-id & reconciling without blind resend",
  "  report        Deterministically project scorecard.md & scorecard.json from run-ledger.sqlite",
  "  explain       Inspect attempt witness & reason codes (enforces blind_holdout zero-dev-read block)",
  "  rescore       Append bilateral (grader_version, evidence_sha256) scores over sealed evidence",
  "  clean         Release owned trial containers, processes, ports, and temporary directories",
  "",
  "Governance Extensions (3.2 §6):",
  "  retire-holdout  Retire an exposed blind_holdout task without expanding dev read access",
  "  replay-check    Verify $0 deterministic payload-invariant refactoring replay",
  "  import-harbor   Import Harbor BaseInstalledAgent external benchmark summary",
  "  ablate          Execute §6.3 Harness Engineering triage + paired ablation + unseen holdout check",
].join("\n");

/**
 * @param {string} evalRoot
 */
export function runInitCommand(evalRoot) {
  for (const sub of [
    "artifact-cache",
    "cas/sha256",
    "runs",
    "auth-vault",
    "holdout-vault/tasks",
    "seeds/F-01",
    "seeds/P-07",
  ]) {
    fs.mkdirSync(path.join(evalRoot, sub), { recursive: true });
  }
  const authManifest = path.join(evalRoot, "auth-vault/vault-manifest.json");
  if (!fs.existsSync(authManifest)) {
    fs.writeFileSync(
      authManifest,
      `${JSON.stringify(
        {
          vaultType: "dedicated_eval_model_auth",
          livePaidCredentialsProvisioned: false,
          externalBudgetAuthorized: 0,
          initializedAt: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
  }
  const holdoutGuard = path.join(evalRoot, "holdout-vault/access-guard.json");
  if (!fs.existsSync(holdoutGuard)) {
    fs.writeFileSync(
      holdoutGuard,
      `${JSON.stringify(
        { vaultType: "blind_holdout", devReadAllowed: false, explainExportPolicy: "aggregate_metrics_only" },
        null,
        2,
      )}\n`,
      "utf8",
    );
  }
  const publicHoldoutIdx = path.join(evalRoot, "holdout-catalog-index.json");
  if (!fs.existsSync(publicHoldoutIdx)) {
    fs.writeFileSync(
      publicHoldoutIdx,
      `${JSON.stringify({ schemaVersion: 1, updatedAt: new Date().toISOString(), tasks: [] }, null, 2)}\n`,
      "utf8",
    );
  }
  applyRefereeExclusiveAcl(path.join(evalRoot, "holdout-vault"), { allowReadControlForAudit: true });
  applyRefereeExclusiveAcl(path.join(evalRoot, "auth-vault"), { allowReadControlForAudit: true });
  return {
    ok: true,
    evalRoot,
    initializedPartitions: ["artifact-cache", "cas", "runs", "auth-vault", "holdout-vault", "seeds"],
    refereeAclApplied: true,
  };
}

/**
 * @param {{ evalRoot: string, runId: string, attemptId: string }} params
 */
export function runExplainCommand({ evalRoot, runId, attemptId }) {
  const runDir = path.join(evalRoot, "runs", runId);
  const ledger = new RunLedger(path.join(runDir, "run-ledger.sqlite"), { readOnly: true });
  const cas = new ContentAddressableStore(evalRoot, { readOnly: true });
  try {
    const attempt = ledger.getAttempt(attemptId);
    if (!attempt) throw new Error(`Attempt not found: ${attemptId}`);
    return buildExplainView({ attempt, cas, scoreHistory: ledger.listScoreHistory(attemptId) });
  } finally {
    ledger.close();
  }
}

/**
 * @param {{ evalRoot: string, runId: string }} params
 */
export async function runCleanCommand({ evalRoot, runId }) {
  const runDir = path.join(evalRoot, "runs", runId);
  const ledger = new RunLedger(path.join(runDir, "run-ledger.sqlite"));
  const ociSandbox = new OciTrialSandbox({ ledger });
  try {
    const attempts = ledger.listAllAttemptsIncludingHistory(runId);
    const outcomes = [];
    for (const att of attempts) {
      if (att.lifecycle_state === "cleaned" || att.out_of_scope_reason) continue;
      const r = await cleanAttemptResources({
        ledger,
        attemptId: att.attempt_id,
        allowedRunDir: runDir,
        ociSandbox,
      });
      outcomes.push({ attemptId: att.attempt_id, ...r });
    }
    return {
      ok: true,
      runId,
      cleanedCount: outcomes.filter((x) => x.cleaned).length,
      quarantinedCount: outcomes.filter((x) => x.quarantined).length,
      outcomes,
    };
  } finally {
    ledger.close();
  }
}

export {
  createPreLockedAblationSpec,
  createPreLockedPlan,
  executeLockedPlanRun,
  generateRunReport,
  HoldoutVaultManager,
  importHarborBenchmarkSummary,
  resumeInterruptedRun,
  runBilateralRescore,
  runDoctorPreflight,
  runHarnessEngineeringClosedLoop,
  runVerifyCaseSuite,
  verifyDeterministicRefactorReplay,
};
