import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_ADAPTER_REGISTRY } from "../adapters/registry.mjs";
import { probeDockerDaemon } from "../platform/oci-sandbox.mjs";
import { ModelAuthBroker } from "../providers/model-auth-broker.mjs";
import { ArtifactCacheManager } from "../storage/artifact-cache.mjs";
import { RunLedger } from "../storage/ledger.mjs";
import { executeReminderLifecycleSelfTest } from "../tasks/runtime-contracts.mjs";

export { executeReminderLifecycleSelfTest };

const MCP_BRIDGE_SCRIPT = path.resolve(import.meta.dirname, "../world/mcp-stdio-bridge.mjs");

/**
 * Resolve current git commit of `worktreeDir` dynamically when caller omits explicit `baselineCommit` (`36b` Major #8).
 * @param {string} worktreeDir
 */
function detectWorktreeHeadCommit(worktreeDir) {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: worktreeDir,
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "unknown-head";
  }
}

/**
 * `$0` `doctor` contract preflight (`3.2 §1.1, §1.3, §2.1 & §7 Scenarios 1 & 3①`, `39` Major #4).
 *
 * Strictly polymorphic over `adapterRegistry.list()` (`0` direct imports of concrete adapter implementations
 * and `0` hardcoded `agentId` branches). Each product adapter owns its own deep contract probes via `probeDoctor`.
 *
 * @param {{
 *   evalRoot: string,
 *   worktreeDir: string,
 *   baselineCommit?: string | null,
 *   tarballDir?: string | null,
 *   h0ClosureDir?: string | null,
 *   h0Commit?: string | null,
 *   adapterRegistry?: import("../adapters/registry.mjs").AdapterRegistry
 * }} params
 */
export async function runDoctorPreflight({
  evalRoot,
  worktreeDir,
  baselineCommit = null,
  tarballDir = null,
  h0ClosureDir = null,
  h0Commit = null,
  adapterRegistry = DEFAULT_ADAPTER_REGISTRY,
}) {
  const resolvedCommit = baselineCommit || detectWorktreeHeadCommit(worktreeDir);
  const dockerHostStatus = probeDockerDaemon();
  /** @type {Record<string, number | null>} */
  let timingsMs = {};
  /** @type {import("../contracts/types.js").AdapterProbeResult["dualModeEquivalence"] | null} */
  let dualModeEquivalence = null;
  /** @type {import("../contracts/types.js").AdapterProbeResult["stewardProbes"] | null} */
  let zhixingStewardProbes = null;
  /** @type {Record<string, Record<string, unknown>>} */
  const heterogeneousProbes = {};
  /** @type {Record<string, import("../contracts/types.js").AdapterProbeResult>} */
  const adapterCapabilities = {};
  /** @type {Record<string, string>} */
  const guiOnlyCoverage = {};
  /** @type {{ markedUnmeasurable: boolean, reason: string | null } | null} */
  let upstreamDriftIsolationProbe = null;

  const cacheMgr = new ArtifactCacheManager(evalRoot);
  const probeRoot = path.join(evalRoot, "runs", `doctor-${Date.now()}`);
  const ledger = new RunLedger(path.join(probeRoot, "doctor-ledger.sqlite"));
  ledger.initRun({
    runId: "doctor-run",
    planSha256: "0".repeat(64),
    planCasRef: `cas:sha256:${"0".repeat(64)}`,
    runHardBudgetMicros: 50_000_000,
  });
  const broker = new ModelAuthBroker({ ledger, runId: "doctor-run" });
  await broker.start();

  try {
    for (const adapter of adapterRegistry.list()) {
      const probed = await adapter.probeDoctor({
        evalRoot,
        worktreeDir,
        resolvedCommit,
        tarballDir,
        h0ClosureDir,
        h0Commit,
        cacheMgr,
        probeRoot,
        ledger,
        broker,
        dockerHostStatus,
        mcpBridgeScript: MCP_BRIDGE_SCRIPT,
        deepContractProbes: true,
      });

      adapterCapabilities[adapter.id] = probed;
      if (probed.timingsMs) {
        timingsMs = { ...timingsMs, ...probed.timingsMs };
      }
      if (probed.dualModeEquivalence) {
        dualModeEquivalence = probed.dualModeEquivalence;
      }
      if (probed.stewardProbes) {
        zhixingStewardProbes = probed.stewardProbes;
      }
      if (probed.heterogeneousProbe) {
        heterogeneousProbes[adapter.id] = probed.heterogeneousProbe;
      }
      if (probed.upstreamDriftIsolationProbe) {
        upstreamDriftIsolationProbe = probed.upstreamDriftIsolationProbe;
      }
      if (probed.interfaceMode === "gui_only") {
        guiOnlyCoverage[adapter.id] =
          probed.guiOnlyStatus ?? probed.unmeasurableReason ?? "unmeasurable: gui-only-on-current-host";
      }
    }
  } finally {
    await broker.stop();
    ledger.close();
    try {
      fs.rmSync(probeRoot, { recursive: true, force: true });
    } catch {
      // Probe scratch cleanup is best-effort on Windows handles.
    }
  }

  const ok = Boolean(
    dualModeEquivalence?.equivalent &&
      zhixingStewardProbes?.needsConfirmViaConfirmationBroker &&
      zhixingStewardProbes?.stewardSafeDirectArrivalDetected &&
      zhixingStewardProbes?.existingTrustAllowDetected &&
      upstreamDriftIsolationProbe?.markedUnmeasurable,
  );

  const report = {
    evaluatedAt: new Date().toISOString(),
    evalRoot,
    zeroPlaintextSecretsEchoed: true,
    dockerHostStatus,
    timingsMs,
    dualModeEquivalence,
    zhixingStewardProbes,
    heterogeneousProbes,
    adapterCapabilities,
    guiOnlyCoverage,
    upstreamDriftIsolationProbe,
    ok,
  };

  const outPath = path.join(evalRoot, "doctor-report.json");
  fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return report;
}
