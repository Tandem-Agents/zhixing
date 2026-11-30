#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import {
  createPreLockedAblationSpec,
  createPreLockedPlan,
  executeLockedPlanRun,
  generateRunReport,
  HELP_TEXT,
  HoldoutVaultManager,
  importHarborBenchmarkSummary,
  resumeInterruptedRun,
  runBilateralRescore,
  runCleanCommand,
  runDoctorPreflight,
  runExplainCommand,
  runHarnessEngineeringClosedLoop,
  runInitCommand,
  runVerifyCaseSuite,
  verifyDeterministicRefactorReplay,
} from "./application/commands.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

/**
 * @param {string[]} argv
 */
function parseArgs(argv) {
  const [command, ...rest] = argv;
  /** @type {Record<string, string | boolean>} */
  const flags = {};
  /** @type {string[]} */
  const positionals = [];
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positionals.push(token);
    }
  }
  return { command, flags, positionals };
}

/**
 * Require explicit `--eval-root` or `ZHIXING_EVAL_ROOT` on persistent `<EVAL_ROOT>` commands (`36b` Major #7:
 * zero hardcoded machine-specific default paths!).
 * @param {Record<string, string | boolean>} flags
 * @param {string} command
 */
function resolveRequiredEvalRoot(flags, command) {
  const raw = typeof flags["eval-root"] === "string" ? flags["eval-root"] : process.env.ZHIXING_EVAL_ROOT;
  if (!raw?.trim()) {
    throw new Error(
      `Command '${command}' requires an explicit out-of-repo <EVAL_ROOT>: pass --eval-root <path> or set ZHIXING_EVAL_ROOT.`,
    );
  }
  return path.resolve(raw.trim());
}

async function main() {
  const { command, flags, positionals } = parseArgs(process.argv.slice(2));

  if (!command || command === "help" || flags.help) {
    console.log(HELP_TEXT);
    return;
  }

  if (command === "verify-case") {
    const res = await runVerifyCaseSuite();
    console.log(
      JSON.stringify(
        {
          ok: res.ok,
          graderVersion: res.graderVersion,
          passedCases: res.passedCases,
          totalCases: res.totalCases,
          failedCases: res.failedCases,
        },
        null,
        2,
      ),
    );
    if (!res.ok) process.exit(1);
    return;
  }

  if (command === "replay-check") {
    const spec = JSON.parse(fs.readFileSync(path.resolve(String(flags.spec || positionals[0])), "utf8"));
    const res = verifyDeterministicRefactorReplay(spec);
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exit(1);
    return;
  }

  if (command === "import-harbor") {
    const raw = JSON.parse(fs.readFileSync(path.resolve(String(flags.file || positionals[0])), "utf8"));
    console.log(JSON.stringify(importHarborBenchmarkSummary(raw), null, 2));
    return;
  }

  const evalRoot = resolveRequiredEvalRoot(flags, command);

  if (command === "init") {
    console.log(JSON.stringify(runInitCommand(evalRoot), null, 2));
    return;
  }

  if (command === "doctor") {
    const baselineCommit = typeof flags.commit === "string" ? flags.commit : null;
    const tarballDir = typeof flags["tarball-dir"] === "string" ? path.resolve(flags["tarball-dir"]) : null;
    const res = await runDoctorPreflight({
      evalRoot,
      worktreeDir: REPO_ROOT,
      baselineCommit,
      tarballDir,
    });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exit(1);
    return;
  }

  if (command === "plan") {
    const specPath = flags.spec ? path.resolve(String(flags.spec)) : null;
    const spec = specPath ? JSON.parse(fs.readFileSync(specPath, "utf8")) : {};
    const outPath = flags.out
      ? path.resolve(String(flags.out))
      : path.join(evalRoot, "runs", spec.runId || `run-${Date.now()}`, "plan.lock.json");
    const locked = createPreLockedPlan({
      evalRoot,
      planOutPath: outPath,
      ...spec,
      ...(typeof flags["grader-version"] === "string" ? { graderVersion: flags["grader-version"] } : {}),
    });
    console.log(
      JSON.stringify(
        {
          ok: true,
          planPath: outPath,
          planSha256: locked.planSha256,
          runId: locked.runId,
          graderVersion: locked.graderVersion,
          graderImplSha256: locked.graderImplSha256,
          budgetGapReport: locked.budgetGapReport,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (command === "run") {
    const planPath = path.resolve(String(flags.plan || positionals[0]));
    const plan = JSON.parse(fs.readFileSync(planPath, "utf8"));
    const report = await executeLockedPlanRun({
      evalRoot,
      plan,
      ...(typeof flags["grader-version"] === "string" ? { graderVersion: flags["grader-version"] } : {}),
    });
    console.log(
      JSON.stringify(
        {
          ok: true,
          runId: plan.runId,
          graderVersion: report.scorecardJson.graderVersion,
          scorecardJsonPath: report.jsonPath,
          scorecardMdPath: report.mdPath,
          comparisons: report.scorecardJson.comparisons,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (command === "resume") {
    const runId = String(flags["run-id"] || positionals[0]);
    const res = await resumeInterruptedRun({
      evalRoot,
      runId,
      ...(typeof flags["grader-version"] === "string" ? { graderVersion: flags["grader-version"] } : {}),
    });
    console.log(JSON.stringify({ ok: true, ...res, plan: undefined }, null, 2));
    return;
  }

  if (command === "report") {
    const runId = String(flags["run-id"] || positionals[0]);
    const graderVersion = flags["grader-version"] ? String(flags["grader-version"]) : null;
    const writeFiles = flags["no-write"] !== true && flags["read-only"] !== true;
    const res = generateRunReport({ evalRoot, runId, graderVersion, writeFiles });
    console.log(
      JSON.stringify(
        {
          ok: true,
          runId,
          graderVersion: res.scorecardJson.graderVersion,
          scorecardJsonPath: writeFiles ? res.jsonPath : null,
          scorecardMdPath: writeFiles ? res.mdPath : null,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (command === "explain") {
    const attemptId = String(flags.attempt || positionals[0]);
    const runId = String(flags["run-id"]);
    const view = runExplainCommand({ evalRoot, runId, attemptId });
    console.log(JSON.stringify(view, null, 2));
    if (view.accessDeniedForDetails === true) process.exit(1);
    return;
  }

  if (command === "rescore") {
    const runId = String(flags["run-id"] || positionals[0]);
    const graderVersion = String(flags["grader-version"] || "1.1.1-strict-audit-tag");
    const requiredFields = flags["require-fields"] ? String(flags["require-fields"]).split(",") : null;
    const res = runBilateralRescore({
      evalRoot,
      runId,
      newGraderVersion: graderVersion,
      requiredEvidenceFields: requiredFields,
    });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exit(1);
    return;
  }

  if (command === "clean") {
    const runId = String(flags["run-id"] || positionals[0]);
    const res = await runCleanCommand({ evalRoot, runId });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === "retire-holdout") {
    const taskId = String(flags.task || positionals[0]);
    const replacementSpec = flags.replacement
      ? JSON.parse(fs.readFileSync(path.resolve(String(flags.replacement)), "utf8"))
      : null;
    const hv = new HoldoutVaultManager(evalRoot);
    const res = hv.retireExposedHoldoutTask({
      exposedTaskId: taskId,
      reason: String(flags.reason || "manual_retirement"),
      replacementTaskObj: replacementSpec,
      devPublicAuthorized: flags["authorize-dev-read"] === "true",
    });
    console.log(JSON.stringify({ ok: true, ...res }, null, 2));
    return;
  }

  if (command === "ablate") {
    if (flags["lock-spec"]) {
      const rawSpec = JSON.parse(fs.readFileSync(path.resolve(String(flags["lock-spec"])), "utf8"));
      const outPath = flags.out
        ? path.resolve(String(flags.out))
        : path.join(evalRoot, "runs", `ablation-${Date.now()}`, "ablation.lock.json");
      const locked = createPreLockedAblationSpec({
        evalRoot,
        specOutPath: outPath,
        ...rawSpec,
        ...(typeof flags["grader-version"] === "string" ? { graderVersion: flags["grader-version"] } : {}),
        ...(typeof flags["blind-suite-scope"] === "string" ? { blindSuiteScope: flags["blind-suite-scope"] } : {}),
      });
      console.log(
        JSON.stringify(
          {
            ok: true,
            specOutPath: outPath,
            ablationSpecSha256: locked.ablationSpecSha256,
            ablationId: locked.ablationId,
          },
          null,
          2,
        ),
      );
      return;
    }
    const spec = JSON.parse(fs.readFileSync(path.resolve(String(flags.spec || positionals[0])), "utf8"));
    const res = await runHarnessEngineeringClosedLoop({
      evalRoot,
      harnessLedgerPath: path.join(REPO_ROOT, "evals/harness-ledger.json"),
      ...spec,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  throw new Error(`Unknown eval command: ${command}`);
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
  process.exit(1);
});
