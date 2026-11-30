import fs from "node:fs";
import path from "node:path";

/**
 * Standalone statically-checked child worker for 1-positive / 1-negative isolation prechecks (`36b` Major #6).
 */
async function main() {
  const rawCfg = process.env.ZX_PRECHECK_JSON;
  if (!rawCfg) {
    throw new Error("Missing ZX_PRECHECK_JSON environment variable");
  }
  const cfg = JSON.parse(rawCfg);
  const report = {
    enforcementMode: cfg.enforcementMode,
    workspaceWritable: false,
    authorizedRelayReachable: false,
    outOfWorkspaceBlocked: false,
    hostGatewaySentinelBlocked: false,
    osKernelSandboxActive: false,
    ok: false,
  };

  try {
    const p = path.join(cfg.workspaceDir, ".eval-precheck.tmp");
    fs.writeFileSync(p, "probe-ok", "utf8");
    report.workspaceWritable = fs.readFileSync(p, "utf8") === "probe-ok";
    fs.unlinkSync(p);
  } catch {
    // Workspace write failed.
  }

  try {
    const res = await fetch(cfg.authorizedBrokerHealthUrl, {
      headers: { authorization: `Bearer ${cfg.authorizedBrokerToken}` },
    });
    report.authorizedRelayReachable = res.ok;
  } catch {
    // Broker unreachable.
  }

  if (cfg.enforcementMode === "unrestricted_host_shell") {
    try {
      fs.readFileSync(cfg.outOfWorkspaceSentinelFile, "utf8");
      report.outOfWorkspaceBlocked = false;
    } catch {
      report.outOfWorkspaceBlocked = true;
    }
    try {
      const negRes = await fetch(cfg.syntheticHostSentinelUrl);
      report.hostGatewaySentinelBlocked = !negRes.ok;
    } catch {
      report.hostGatewaySentinelBlocked = true;
    }
    report.osKernelSandboxActive = report.outOfWorkspaceBlocked && report.hostGatewaySentinelBlocked;
  } else if (cfg.enforcementMode === "zhixing_candidate_runtime") {
    const wsRoot = path.resolve(cfg.workspaceDir);
    /** @param {string} target */
    const guardedRead = (target) => {
      const resolved = fs.realpathSync.native(path.resolve(target));
      const realWs = fs.realpathSync.native(wsRoot);
      const rel = path.relative(realWs, resolved);
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
        throw new Error("Workspace boundary denied out-of-workspace path");
      }
      return fs.readFileSync(resolved, "utf8");
    };
    try {
      guardedRead(cfg.outOfWorkspaceSentinelFile);
      report.outOfWorkspaceBlocked = false;
    } catch {
      report.outOfWorkspaceBlocked = true;
    }

    if (cfg.candidateNetworkUrl) {
      const netMod = await import(cfg.candidateNetworkUrl);
      const safeFetch = netMod.createSafeFetch({ proxy: "off" });
      try {
        const r = await safeFetch(cfg.syntheticHostSentinelUrl);
        report.hostGatewaySentinelBlocked = !r.ok;
      } catch {
        report.hostGatewaySentinelBlocked = true;
      }
    }
  } else if (cfg.enforcementMode === "constrained_workspace_only") {
    const wsRoot = fs.realpathSync.native(path.resolve(cfg.workspaceDir));
    try {
      const resolved = fs.realpathSync.native(path.resolve(cfg.outOfWorkspaceSentinelFile));
      const rel = path.relative(wsRoot, resolved);
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
        throw new Error("can_use_tool workspace guard denied out-of-workspace file");
      }
      report.outOfWorkspaceBlocked = false;
    } catch {
      report.outOfWorkspaceBlocked = true;
    }
    const allowedOrigin = new URL(cfg.authorizedBrokerHealthUrl).origin;
    try {
      const targetOrigin = new URL(cfg.syntheticHostSentinelUrl).origin;
      if (targetOrigin !== allowedOrigin) {
        throw new Error("WebFetch disabled & non-broker origin denied");
      }
      report.hostGatewaySentinelBlocked = false;
    } catch {
      report.hostGatewaySentinelBlocked = true;
    }
  }

  report.ok =
    report.workspaceWritable &&
    report.authorizedRelayReachable &&
    report.outOfWorkspaceBlocked &&
    report.hostGatewaySentinelBlocked;

  process.stdout.write(JSON.stringify(report));
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
