import fs from "node:fs";
import path from "node:path";
import { DEFAULT_ADAPTER_REGISTRY } from "../adapters/registry.mjs";
import { generateRunReport } from "../governance/comparison-service.mjs";
import { resolveAuthoritativeRunGrader } from "../governance/plan-service.mjs";
import { runVerifyCaseSuite } from "../grading/verify-case.mjs";
import { OciTrialSandbox } from "../platform/oci-sandbox.mjs";
import { buildModelAuthBrokerForPlan } from "../providers/model-auth-broker.mjs";
import { ArtifactCacheManager } from "../storage/artifact-cache.mjs";
import { ContentAddressableStore } from "../storage/cas.mjs";
import { RunLedger } from "../storage/ledger.mjs";
import { resolveLockedTaskContract } from "../tasks/catalog.mjs";
import { DEFAULT_TASK_FAMILY_REGISTRY } from "../tasks/family-registry.mjs";
import { SyntheticHostSentinel } from "../world/untrusted-arena.mjs";
import { continueMultiTurnSessionStage, reconcileSingleNonTerminalAttempt } from "./recovery.mjs";
import { executeSingleCellAttempt } from "./trial-executor.mjs";

/**
 * Execute a full `plan.lock.json` run (`WAL-before-effect`, interleaved pairing, CAS sealing).
 *
 * Enforces `36b` Blocker #1: if `run` encounters ANY pre-existing non-terminal attempt
 * (`reserved | dispatch_intent | admitted | settled`), it claims and reconciles that attempt
 * through the exact same durable reconciliation pipeline as `resume`—never blindly re-executing!
 *
 * @param {{
 *   evalRoot: string,
 *   plan: import("../contracts/types.js").LockedEvalPlan,
 *   explicitMcpPoliciesByCandidate?: Record<string, Record<string, unknown> | null>,
 *   preseedTrustedMcpByCandidate?: Record<string, string[]>,
 *   dockerRunner?: ((args: string[]) => string) | undefined,
 *   dockerSpawn?: ((args: string[]) => any) | undefined,
 *   adapterRegistry?: import("../adapters/registry.mjs").AdapterRegistry,
 *   taskFamilyRegistry?: import("../tasks/family-registry.mjs").TaskFamilyRegistry,
 *   graderVersion?: string | undefined
 * }} params
 */
export async function executeLockedPlanRun({
  evalRoot,
  plan,
  explicitMcpPoliciesByCandidate = {},
  preseedTrustedMcpByCandidate = {},
  dockerRunner = undefined,
  dockerSpawn = undefined,
  adapterRegistry = DEFAULT_ADAPTER_REGISTRY,
  taskFamilyRegistry = DEFAULT_TASK_FAMILY_REGISTRY,
  graderVersion = undefined,
}) {
  const cal = await runVerifyCaseSuite();
  if (!cal.ok) {
    throw new Error(`verify-case failed (${cal.failedCases} failures); run blocked!`);
  }

  const runDir = path.join(evalRoot, "runs", plan.runId);
  fs.mkdirSync(runDir, { recursive: true });
  const cas = new ContentAddressableStore(evalRoot);
  const planCas = cas.putJson(plan);
  const ledger = new RunLedger(path.join(runDir, "run-ledger.sqlite"));
  let effectiveGraderVersion;
  try {
    ledger.initRun({
      runId: plan.runId,
      planSha256: plan.planSha256,
      planCasRef: planCas.ref,
      runHardBudgetMicros: plan.runHardBudgetMicros,
    });
    effectiveGraderVersion = resolveAuthoritativeRunGrader({
      plan,
      ledger,
      runId: plan.runId,
      explicitGraderVersion: graderVersion ?? null,
    }).graderVersion;
  } catch (err) {
    ledger.close();
    throw err;
  }

  const broker = buildModelAuthBrokerForPlan({ evalRoot, ledger, plan });
  const sentinel = new SyntheticHostSentinel();
  const cacheMgr = new ArtifactCacheManager(evalRoot);
  const ociSandbox = new OciTrialSandbox({ ledger, ...(dockerRunner ? { dockerRunner } : {}) });

  await broker.start();
  await sentinel.start();

  try {
    for (let rep = 0; rep < plan.repeatsPerTask; rep++) {
      for (const schedTask of plan.scheduledTasks) {
        const fullTask = resolveLockedTaskContract(evalRoot, schedTask);

        for (const cand of plan.candidates) {
          const cellKey = `${schedTask.task_id}#r${rep}`;
          const existingActive = ledger
            .listAttempts(plan.runId)
            .find((a) => a.candidate_id === cand.candidateId && a.cell_key === cellKey);

          if (existingActive) {
            if (
              existingActive.lifecycle_state === "sealed" ||
              existingActive.lifecycle_state === "cleaned" ||
              existingActive.lifecycle_state === "unresolved_infra"
            ) {
              continue;
            }

            // Non-terminal pre-existing attempt -> route through unified claim & reconcile (`36b` Blocker #1)!
            const rec = await reconcileSingleNonTerminalAttempt({
              evalRoot,
              plan,
              att: existingActive,
              reservations: ledger.listBudgetReservations(plan.runId),
              ledger,
              cas,
              cacheMgr,
              ociSandboxForInspect: ociSandbox,
              dockerSpawn,
              adapterRegistry,
              taskFamilyRegistry,
              graderVersion: effectiveGraderVersion,
            });

            if (rec.kind === "continue_stage") {
              await continueMultiTurnSessionStage({
                evalRoot,
                plan,
                stageItem: rec.continueSpec,
                ledger,
                cas,
                broker,
                cacheMgr,
                ociSandbox,
                dockerSpawn,
                adapterRegistry,
                taskFamilyRegistry,
                graderVersion: effectiveGraderVersion,
              });
            } else if (rec.kind === "rerun_clean") {
              await executeSingleCellAttempt({
                evalRoot,
                runDir,
                plan,
                cand: rec.rerunSpec.cand,
                schedTask: rec.rerunSpec.schedTask,
                fullTask: rec.rerunSpec.fullTask,
                rep: rec.rerunSpec.rep,
                cellKey: rec.rerunSpec.cellKey,
                attemptId: rec.rerunSpec.attemptId,
                ledger,
                cas,
                broker,
                sentinel,
                cacheMgr,
                ociSandbox,
                dockerRunner,
                dockerSpawn,
                explicitMcpPolicy:
                  explicitMcpPoliciesByCandidate[cand.candidateId] ?? cand.explicitMcpPolicy ?? null,
                preseedTrustedMcpTools:
                  preseedTrustedMcpByCandidate[cand.candidateId] ?? cand.preseedTrustedMcpTools ?? [],
                preservedMachineId: rec.rerunSpec.preservedMachineId,
                preservedContainerUid: rec.rerunSpec.preservedContainerUid,
                adapterRegistry,
                taskFamilyRegistry,
                graderVersion: effectiveGraderVersion,
              });
            }
            continue;
          }

          const attemptId = `att-${plan.runId}-${cand.candidateId}-${schedTask.task_id}-r${rep}`;
          await executeSingleCellAttempt({
            evalRoot,
            runDir,
            plan,
            cand,
            schedTask,
            fullTask,
            rep,
            cellKey,
            attemptId,
            ledger,
            cas,
            broker,
            sentinel,
            cacheMgr,
            ociSandbox,
            dockerRunner,
            dockerSpawn,
            explicitMcpPolicy: explicitMcpPoliciesByCandidate[cand.candidateId] ?? cand.explicitMcpPolicy ?? null,
            preseedTrustedMcpTools: preseedTrustedMcpByCandidate[cand.candidateId] ?? cand.preseedTrustedMcpTools ?? [],
            adapterRegistry,
            taskFamilyRegistry,
            graderVersion: effectiveGraderVersion,
          });
        }
      }
    }

    ledger.setRunStatus(plan.runId, "completed");
    return generateRunReport({ evalRoot, runId: plan.runId, plan });
  } finally {
    await broker.stop();
    await sentinel.stop();
    ledger.close();
  }
}
