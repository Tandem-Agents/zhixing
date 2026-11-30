import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { HoldoutVaultManager } from "../governance/holdout-governance.mjs";
import { executeRefereeBlindSuite } from "./blind-suite-worker.mjs";
import {
  lockDirDenyEveryoneListAndModify,
  lockFileDenyEveryoneReadWrite,
  openAndLockRefereeVaultCustody,
  preadAllFromFd,
  unlockForGuardianHandleOpen,
  unsealEnvelopeBuffer,
} from "./vault-custody.mjs";

/**
 * Independent Referee Vault Guardian Daemon (`evals/referee/guardian-daemon.mjs`, `36b` Blocker #3).
 *
 * Strictly exposes ONLY aggregate & custody endpoints:
 *   - `GET  /health`
 *   - `POST /evaluate-sentinel` (and alias `/verify-sentinel`) — non-exam synthetic sentinel check
 *   - `POST /retire-holdout` — referee-side holdout retirement without expanding dev read access
 *   - `POST /evaluate-blind-suite` — returns ONLY bound aggregate statistics (`0` single-item verdicts!)
 *   - `POST /shutdown`
 *
 * The legacy `/grade-holdout-claims` single-item verdict endpoint has been permanently removed.
 */

/**
 * @param {string} evalRoot
 */
export async function runGuardianDaemon(evalRoot) {
  const resolvedRoot = path.resolve(evalRoot);
  let custody = openAndLockRefereeVaultCustody(resolvedRoot);
  const shutdownToken = randomBytes(24).toString("hex");

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || "/", "http://127.0.0.1");
      if (req.method === "GET" && urlObj.pathname === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            guardianPid: process.pid,
            protectedTasks: custody.protectedTaskIds,
            singleItemGradingExposed: false,
          }),
        );
        return;
      }

      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};

      if (req.method === "POST" && (urlObj.pathname === "/evaluate-sentinel" || urlObj.pathname === "/verify-sentinel")) {
        const keyHex = preadAllFromFd(custody.fds.sentinelKey).toString("utf8").trim();
        const sealedBytes = preadAllFromFd(custody.fds.sentinelSealed);
        const { envelope, payload } = unsealEnvelopeBuffer(Buffer.from(keyHex, "hex"), sealedBytes);
        const passed = payload.syntheticCheckValue === 42;
        const summary = {
          sentinel_id: envelope.sentinel_id,
          verdict: passed ? "verified_pass" : "verified_fail",
          auditNonce: body.auditNonce ?? null,
          promptOrKeyExported: false,
          evaluatedBy: `referee-vault-guardian(pid=${process.pid})`,
          evaluatedAt: new Date().toISOString(),
        };
        fs.writeFileSync(custody.sentinelSummaryPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, summaryPath: custody.sentinelSummaryPath, summary }));
        return;
      }

      if (req.method === "POST" && urlObj.pathname === "/retire-holdout") {
        const hvDir = path.join(resolvedRoot, "holdout-vault");
        const hvTasksDir = path.join(hvDir, "tasks");
        for (const fd of Object.values(custody.fds)) {
          try {
            fs.closeSync(fd);
          } catch {}
        }
        unlockForGuardianHandleOpen(hvDir, custody.principal);
        unlockForGuardianHandleOpen(hvTasksDir, custody.principal);
        unlockForGuardianHandleOpen(path.join(hvDir, ".referee-seal.key"), custody.principal);
        unlockForGuardianHandleOpen(path.join(hvTasksDir, `${body.exposedTaskId}.sealed.json`), custody.principal);

        let result;
        try {
          const mgr = new HoldoutVaultManager(resolvedRoot);
          result = mgr.retireExposedHoldoutTask({
            exposedTaskId: body.exposedTaskId,
            reason: body.reason ?? "referee_retirement",
            replacementTaskObj: body.replacementTaskObj ?? null,
            devPublicAuthorized: body.devPublicAuthorized === true,
          });
        } finally {
          custody = openAndLockRefereeVaultCustody(resolvedRoot);
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, ...result }));
        return;
      }

      if (req.method === "POST" && urlObj.pathname === "/evaluate-blind-suite") {
        try {
          const blindOut = await executeRefereeBlindSuite({
            resolvedRoot,
            hvKeyFd: custody.fds.hvKey,
            approvedSuitesFd: custody.fds.approvedSuites,
            sealedTaskFds: custody.sealedTaskFds,
            protectedTaskIds: custody.protectedTaskIds,
            body,
          });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(blindOut));
        } catch (blindErr) {
          const errMsg = blindErr instanceof Error ? blindErr.message : String(blindErr);
          const statusCode = errMsg.includes("blind_suite_caller_subset_forbidden")
            ? 403
            : errMsg.includes("insufficient_blind_aggregation_cardinality")
              ? 422
              : 400;
          res.writeHead(statusCode, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              error: errMsg,
              aggregateMetricsPublished: false,
              promptOrTruthExported: false,
              perItemScoresExported: false,
            }),
          );
        }
        return;
      }

      if (req.method === "POST" && urlObj.pathname === "/shutdown") {
        if (body.shutdownToken !== shutdownToken) {
          res.writeHead(403, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "invalid_shutdown_token" }));
          return;
        }
        for (const fd of Object.values(custody.fds)) {
          try {
            fs.closeSync(fd);
          } catch {}
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, shuttingDown: true }));
        setTimeout(() => process.exit(0), 50);
        return;
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "not_found" }));
    } catch (err) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    }
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  fs.writeFileSync(
    path.join(resolvedRoot, "referee-guardian-endpoint.json"),
    `${JSON.stringify(
      {
        pid: process.pid,
        endpoint: `http://127.0.0.1:${port}`,
        startedAt: new Date().toISOString(),
        sentinelVaultDir: custody.demoVaultDir,
        sentinelSummaryPath: custody.sentinelSummaryPath,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  fs.writeFileSync(
    path.join(resolvedRoot, ".referee-guardian-teardown.json"),
    `${JSON.stringify({ pid: process.pid, endpoint: `http://127.0.0.1:${port}`, shutdownToken }, null, 2)}\n`,
    "utf8",
  );
}

/**
 * Stop a detached Referee Vault Guardian cleanly if running.
 * @param {string} evalRoot
 */
export async function stopDetachedRefereeGuardian(evalRoot) {
  const resolvedRoot = path.resolve(evalRoot);
  const endpointFile = path.join(resolvedRoot, "referee-guardian-endpoint.json");
  const teardownFile = path.join(resolvedRoot, ".referee-guardian-teardown.json");
  if (!fs.existsSync(teardownFile)) return false;
  try {
    const prev = JSON.parse(fs.readFileSync(teardownFile, "utf8"));
    await fetch(`${prev.endpoint}/shutdown`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ shutdownToken: prev.shutdownToken }),
    });
    await new Promise((r) => setTimeout(r, 200));
  } catch {
    // Guardian may have already exited.
  }
  try {
    fs.unlinkSync(endpointFile);
  } catch {}
  try {
    fs.unlinkSync(teardownFile);
  } catch {}
  return true;
}

/**
 * Start an independent detached Referee Vault Guardian process (`--daemon <evalRoot>`).
 * @param {string} evalRoot
 */
export async function startDetachedRefereeGuardian(evalRoot) {
  const resolvedRoot = path.resolve(evalRoot);
  const endpointFile = path.join(resolvedRoot, "referee-guardian-endpoint.json");
  await stopDetachedRefereeGuardian(resolvedRoot);

  const child = spawn(process.execPath, [path.resolve(import.meta.filename), "--daemon", resolvedRoot], {
    cwd: resolvedRoot,
    detached: true,
    windowsHide: true,
    stdio: "ignore",
  });
  child.unref();

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (fs.existsSync(endpointFile)) {
      const info = JSON.parse(fs.readFileSync(endpointFile, "utf8"));
      try {
        const res = await fetch(`${info.endpoint}/health`);
        if (res.ok) return info;
      } catch {}
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("Timed out starting detached Referee Vault Guardian");
}

export { lockDirDenyEveryoneListAndModify, lockFileDenyEveryoneReadWrite };

if (process.argv[2] === "--daemon" && process.argv[3]) {
  runGuardianDaemon(process.argv[3]).catch((err) => {
    fs.writeFileSync(path.join(process.argv[3], "guardian-error.log"), String(err?.stack || err), "utf8");
    process.exit(1);
  });
}
