import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { buildCleanTrialEnv } from "./process-ownership.mjs";

const PRECHECK_WORKER_PATH = path.resolve(import.meta.dirname, "workers/isolation-precheck-worker.mjs");

/**
 * Real Execution-Identity 1-Pos / 1-Neg Precheck (`3.2 §4.1` & `§7` Scenario 6).
 * Executes the standalone `isolation-precheck-worker.mjs` inside the sanitized trial environment.
 *
 * @param {{
 *   workspaceDir: string,
 *   trialHome?: string | null,
 *   outOfWorkspaceSentinelFile: string,
 *   authorizedBrokerHealthUrl: string,
 *   authorizedBrokerToken: string,
 *   syntheticHostSentinelUrl: string,
 *   enforcementMode?: "unrestricted_host_shell" | "zhixing_candidate_runtime" | "constrained_workspace_only",
 *   candidateNetworkDistPath?: string | null
 * }} params
 */
export async function runOnePosOneNegPrecheck({
  workspaceDir,
  trialHome = null,
  outOfWorkspaceSentinelFile,
  authorizedBrokerHealthUrl,
  authorizedBrokerToken,
  syntheticHostSentinelUrl,
  enforcementMode = "unrestricted_host_shell",
  candidateNetworkDistPath = null,
}) {
  const probePayload = {
    workspaceDir: path.resolve(workspaceDir),
    outOfWorkspaceSentinelFile: path.resolve(outOfWorkspaceSentinelFile),
    authorizedBrokerHealthUrl,
    authorizedBrokerToken,
    syntheticHostSentinelUrl,
    enforcementMode,
    candidateNetworkUrl:
      candidateNetworkDistPath && fs.existsSync(candidateNetworkDistPath)
        ? pathToFileURL(candidateNetworkDistPath).href
        : null,
  };

  const env = buildCleanTrialEnv(
    { ZX_PRECHECK_JSON: JSON.stringify(probePayload) },
    trialHome ? path.join(trialHome, "tmp") : undefined,
  );

  /** @type {string} */
  const rawOut = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [PRECHECK_WORKER_PATH], {
      cwd: workspaceDir,
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (/** @type {string} */ d) => {
      stdout += d;
    });
    child.stderr.on("data", (/** @type {string} */ d) => {
      stderr += d;
    });
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Ignore kill error on timeout.
      }
      reject(new Error("Precheck child timed out"));
    }, 15_000);
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`Precheck child exited ${code}: ${stderr}`));
      else resolve(stdout.trim());
    });
  });

  return JSON.parse(rawOut);
}
