import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  defaultDockerSpawn,
  OciTrialSandbox,
  startContainerControlledHttpRelays,
} from "./oci-sandbox.mjs";
import {
  allocateCollisionFreeTrialHome,
  buildCleanTrialEnv,
  generateTrialMachineId,
  isSafeOwnedSubdirectory,
  isTcpPortFree,
  planCollisionFreeTrialHome,
  terminateOwnedProcessVerified,
} from "./process-ownership.mjs";

export {
  allocateCollisionFreeTrialHome,
  buildCleanTrialEnv,
  generateTrialMachineId,
  planCollisionFreeTrialHome,
};

/**
 * Unified Trial Execution Environment & Ownership-Verified Cleanup (`3.2 §1.3, §4.1, §4.2`).
 */

/**
 * @param {{
 *   platformTrack?: string,
 *   ociSandbox?: OciTrialSandbox | null,
 *   dockerSpawn?: (args: string[], options?: { stdio?: any, windowsHide?: boolean }) => any,
 *   attemptId: string,
 *   existingMachineId?: string | null,
 *   existingUid?: string | null,
 *   trialHome: string,
 *   workspaceDir: string,
 *   readonlyClosureDir?: string | null,
 *   readonlyMcpBridgePath?: string | null,
 *   hostBrokerEndpoint?: string,
 *   hostMcpRelayUrl?: string | null
 * }} params
 */
export function createTrialExecutionEnvironment({
  platformTrack = "windows-native",
  ociSandbox = null,
  dockerSpawn = defaultDockerSpawn,
  attemptId,
  existingMachineId = null,
  existingUid = null,
  trialHome,
  workspaceDir,
  readonlyClosureDir = null,
  readonlyMcpBridgePath = null,
  hostBrokerEndpoint = "http://127.0.0.1:9",
  hostMcpRelayUrl = null,
}) {
  const resolvedHome = path.resolve(trialHome);
  const resolvedWorkspace = path.resolve(workspaceDir);
  const resolvedClosure = readonlyClosureDir ? path.resolve(readonlyClosureDir) : null;
  const resolvedBridge = readonlyMcpBridgePath ? path.resolve(readonlyMcpBridgePath) : null;

  fs.mkdirSync(resolvedHome, { recursive: true });
  fs.mkdirSync(resolvedWorkspace, { recursive: true });

  if (platformTrack !== "oci-container") {
    return {
      kind: "windows-native",
      platformTrack: "windows-native",
      containerId: null,
      machineId: existingMachineId,
      containerUid: null,
      targetHomeDir: resolvedHome,
      targetWorkspaceDir: resolvedWorkspace,
      targetClosureDir: resolvedClosure,
      targetMcpBridgePath: resolvedBridge,
      targetBrokerEndpoint: hostBrokerEndpoint,
      targetMcpRelayUrl: hostMcpRelayUrl,
      readyPromise: Promise.resolve(),
      /** @param {string} p */
      mapPathToTarget(p) {
        if (!p) return p;
        const isHostPathLike =
          path.isAbsolute(p) ||
          /^[A-Za-z]:[\\/]/.test(p) ||
          p.includes("\\") ||
          p.startsWith("./") ||
          p.startsWith("../");
        return isHostPathLike ? path.resolve(p) : p;
      },
      /**
       * @param {string} cmd
       * @param {string[]} args
       * @param {Record<string, any>} [opts]
       */
      spawnProcess(cmd, args, opts = {}) {
        return spawn(cmd, args, {
          ...opts,
          cwd: opts.cwd ?? resolvedWorkspace,
          windowsHide: true,
        });
      },
      /**
       * @param {string} cmd
       * @param {string[]} args
       * @param {Record<string, any>} [opts]
       */
      execProcessSync(cmd, args, opts = {}) {
        return execFileSync(cmd, args, {
          ...opts,
          cwd: opts.cwd ?? resolvedWorkspace,
          encoding: "utf8",
          windowsHide: true,
        });
      },
      /**
       * @param {{ url: string, method?: string, headers?: Record<string, string>, body?: any, timeoutMs?: number }} req
       */
      async httpRequestLoopback({ url, method = "GET", headers = {}, body = undefined, timeoutMs = 30_000 }) {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
          const r = await fetch(url, { method, headers, body, signal: ctrl.signal });
          const text = await r.text();
          return {
            ok: r.ok,
            status: r.status,
            text: async () => text,
            json: async () => JSON.parse(text),
          };
        } finally {
          clearTimeout(t);
        }
      },
      async close() {},
    };
  }

  if (!ociSandbox) {
    throw new Error("oci-container execution environment requires an OciTrialSandbox instance");
  }

  const started = ociSandbox.startOrResumeContainer({
    attemptId,
    existingMachineId,
    existingUid,
    trialHome: resolvedHome,
    workspaceDir: resolvedWorkspace,
    readonlyClosureDir: resolvedClosure ?? resolvedWorkspace,
    readonlyMcpBridgePath: resolvedBridge ?? resolvedWorkspace,
  });
  const { containerId, machineId, containerUid, controlUid } = started;

  /** @param {unknown} s */
  const isAlreadyContainerPosixPath = (s) =>
    typeof s === "string" &&
    (s === "/workspace" ||
      s.startsWith("/workspace/") ||
      s === "/run/zhixing-home" ||
      s.startsWith("/run/zhixing-home/") ||
      s === "/opt/sut-closure" ||
      s.startsWith("/opt/sut-closure/") ||
      s === "/opt/eval-mcp-bridge.mjs" ||
      (process.platform === "win32" && s.startsWith("/") && !s.startsWith("//")));

  /** @param {unknown} s */
  const isHostPathString = (s) => {
    if (typeof s !== "string" || !s || isAlreadyContainerPosixPath(s)) return false;
    if (process.platform === "win32") {
      return (
        /^[A-Za-z]:[\\/]/.test(s) ||
        s.startsWith("\\\\") ||
        s.includes("\\") ||
        s.startsWith("./") ||
        s.startsWith("../")
      );
    }
    return path.posix.isAbsolute(s) || s.startsWith("./") || s.startsWith("../");
  };

  /** @param {string} hostPath */
  const mapPathToTarget = (hostPath) => {
    if (!hostPath || isAlreadyContainerPosixPath(hostPath) || !isHostPathString(hostPath)) return hostPath;
    const abs = path.resolve(hostPath);
    const norm = (/** @type {string} */ s) => (process.platform === "win32" ? s.toLowerCase() : s);
    if (norm(abs) === norm(resolvedWorkspace) || norm(abs).startsWith(norm(resolvedWorkspace) + path.sep)) {
      const suffix = abs.slice(resolvedWorkspace.length).replaceAll("\\", "/");
      return `/workspace${suffix}`;
    }
    if (norm(abs) === norm(resolvedHome) || norm(abs).startsWith(norm(resolvedHome) + path.sep)) {
      const suffix = abs.slice(resolvedHome.length).replaceAll("\\", "/");
      return `/run/zhixing-home${suffix}`;
    }
    if (resolvedClosure && (norm(abs) === norm(resolvedClosure) || norm(abs).startsWith(norm(resolvedClosure) + path.sep))) {
      const suffix = abs.slice(resolvedClosure.length).replaceAll("\\", "/");
      return `/opt/sut-closure${suffix}`;
    }
    if (resolvedBridge && norm(abs) === norm(resolvedBridge)) {
      return "/opt/eval-mcp-bridge.mjs";
    }
    return abs.replaceAll("\\", "/");
  };

  const relayState = startContainerControlledHttpRelays({
    containerId,
    controlUid,
    dockerSpawn,
    hostBrokerEndpoint,
    hostMcpRelayUrl,
  });

  return {
    kind: "oci-container",
    platformTrack: "oci-container",
    containerId,
    machineId,
    containerUid,
    controlUid,
    ociSandbox,
    dockerSpawn,
    targetHomeDir: "/run/zhixing-home",
    targetWorkspaceDir: "/workspace",
    targetClosureDir: "/opt/sut-closure",
    targetMcpBridgePath: "/opt/eval-mcp-bridge.mjs",
    get targetBrokerEndpoint() {
      return relayState.containerBrokerUrl ?? hostBrokerEndpoint;
    },
    get targetMcpRelayUrl() {
      return relayState.containerMcpRelayUrl ?? hostMcpRelayUrl;
    },
    readyPromise: relayState.readyPromise,
    mapPathToTarget,
    /**
     * @param {{ outOfWorkspaceHostPath: string, authorizedBrokerToken?: string | null, syntheticHostSentinelUrl: string }} p
     */
    runContainerPrecheck({ outOfWorkspaceHostPath, authorizedBrokerToken = null, syntheticHostSentinelUrl }) {
      return ociSandbox.runContainerPrecheck({
        containerId,
        containerUid,
        outOfWorkspaceHostPath,
        authorizedBrokerHealthUrl: `${this.targetBrokerEndpoint}/health`,
        authorizedBrokerToken,
        syntheticHostSentinelUrl,
      });
    },
    /**
     * @param {string} cmd
     * @param {string[]} args
     * @param {Record<string, any>} [opts]
     */
    spawnProcess(cmd, args, opts = {}) {
      const targetCmd = cmd === process.execPath ? "node" : isHostPathString(cmd) ? mapPathToTarget(cmd) : cmd;
      const targetArgs = (args ?? []).map((a) => (isHostPathString(a) ? mapPathToTarget(a) : a));
      const targetCwd = opts.cwd ? mapPathToTarget(opts.cwd) : "/workspace";
      const envArgs = [];
      for (const [k, v] of Object.entries(opts.containerEnv ?? {})) {
        if (v !== undefined && v !== null) {
          envArgs.push("-e", `${k}=${isHostPathString(v) ? mapPathToTarget(String(v)) : String(v)}`);
        }
      }
      return dockerSpawn(
        ["exec", "-i", "-u", containerUid, "-w", targetCwd, ...envArgs, containerId, targetCmd, ...targetArgs],
        { stdio: opts.stdio ?? ["pipe", "pipe", "pipe"], windowsHide: true },
      );
    },
    /**
     * @param {string} cmd
     * @param {string[]} args
     * @param {Record<string, any>} [opts]
     */
    execProcessSync(cmd, args, opts = {}) {
      const targetCmd = cmd === process.execPath ? "node" : isHostPathString(cmd) ? mapPathToTarget(cmd) : cmd;
      const targetArgs = (args ?? []).map((a) => (isHostPathString(a) ? mapPathToTarget(a) : a));
      const targetCwd = opts.cwd ? mapPathToTarget(opts.cwd) : "/workspace";
      const envArgs = [];
      for (const [k, v] of Object.entries(opts.containerEnv ?? {})) {
        if (v !== undefined && v !== null) {
          envArgs.push("-e", `${k}=${isHostPathString(v) ? mapPathToTarget(String(v)) : String(v)}`);
        }
      }
      return ociSandbox.dockerRunner(
        ["exec", "-u", containerUid, "-w", targetCwd, ...envArgs, containerId, targetCmd, ...targetArgs],
        opts.timeout ?? 25_000,
      );
    },
    /** @param {number} targetPort */
    spawnLoopbackWsBridge(targetPort) {
      const execArgs = ociSandbox.buildLoopbackExecArgs(containerId, targetPort, controlUid);
      return dockerSpawn(execArgs, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    },
    /**
     * @param {{ url: string, method?: string, headers?: Record<string, string>, body?: any, timeoutMs?: number }} req
     */
    async httpRequestLoopback({ url, method = "GET", headers = {}, body = undefined, timeoutMs = 30_000 }) {
      const inContainerFetch = [
        `let raw=''; process.stdin.setEncoding('utf8');`,
        `process.stdin.on('data',(c)=>{raw+=c;});`,
        `process.stdin.on('end',async()=>{`,
        `  try{`,
        `    const req=JSON.parse(raw);`,
        `    const ctrl=new AbortController(); const t=setTimeout(()=>ctrl.abort(), req.timeoutMs||30000);`,
        `    const r=await fetch(req.url,{method:req.method,headers:req.headers,body:req.bodyB64?Buffer.from(req.bodyB64,'base64'):undefined,signal:ctrl.signal});`,
        `    clearTimeout(t);`,
        `    const ab=await r.arrayBuffer();`,
        `    process.stdout.write(JSON.stringify({ok:r.ok,status:r.status,bodyB64:Buffer.from(ab).toString('base64')})+'\\n');`,
        `  }catch(e){`,
        `    process.stdout.write(JSON.stringify({error:String(e&&e.message||e)})+'\\n');`,
        `    process.exitCode=1;`,
        `  }`,
        `});`,
      ].join(" ");
      return new Promise((resolve, reject) => {
        const child = dockerSpawn(["exec", "-i", "-u", controlUid, containerId, "node", "-e", inContainerFetch], {
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
        let out = "";
        let err = "";
        const timer = setTimeout(() => {
          try {
            child.kill();
          } catch {
            // Ignore kill error on timeout.
          }
          reject(new Error(`Container loopback HTTP request timed out after ${timeoutMs}ms`));
        }, timeoutMs + 2000);
        child.stdout?.on("data", (/** @type {Buffer} */ d) => {
          out += d.toString("utf8");
        });
        child.stderr?.on("data", (/** @type {Buffer} */ d) => {
          err += d.toString("utf8");
        });
        child.on?.("error", (/** @type {Error} */ e) => {
          clearTimeout(timer);
          reject(e);
        });
        child.once?.("exit", () => {
          clearTimeout(timer);
          try {
            const parsed = JSON.parse(out.trim().split(/\r?\n/).pop() || "{}");
            if (parsed.error) {
              reject(new Error(parsed.error));
              return;
            }
            const text = Buffer.from(parsed.bodyB64 || "", "base64").toString("utf8");
            resolve({
              ok: Boolean(parsed.ok),
              status: Number(parsed.status || 502),
              text: async () => text,
              json: async () => JSON.parse(text),
            });
          } catch (parseErr) {
            const msg = parseErr instanceof Error ? parseErr.message : String(parseErr);
            reject(new Error(`Container loopback HTTP parse failed: ${err || out || msg}`));
          }
        });
        const bodyBuf =
          body === undefined || body === null
            ? null
            : Buffer.isBuffer(body)
              ? body
              : Buffer.from(String(body), "utf8");
        child.stdin?.end(
          JSON.stringify({
            url,
            method,
            headers,
            bodyB64: bodyBuf ? bodyBuf.toString("base64") : null,
            timeoutMs,
          }),
        );
      });
    },
    async close() {
      await relayState.close();
      ociSandbox.cleanTrialContainers(attemptId);
    },
  };
}

/**
 * Ownership-verified trial cleanup (`clean`, `3.2 §4.2`).
 * @param {{ ledger: any, attemptId: string, allowedRunDir?: string | null, ociSandbox?: OciTrialSandbox | null }} params
 */
export async function cleanAttemptResources({ ledger, attemptId, allowedRunDir = null, ociSandbox = null }) {
  const attempt = ledger.getAttempt(attemptId);
  if (!attempt) throw new Error(`Unknown attempt: ${attemptId}`);

  const resolvedRunDir = allowedRunDir ? path.resolve(allowedRunDir) : path.dirname(ledger.dbPath);
  const allowedHomesDir = path.join(resolvedRunDir, "homes");
  const allowedWorktreesDir = path.join(resolvedRunDir, "worktrees");

  /** @type {string[]} */
  const notes = [];
  let ownershipAmbiguousOrLocked = false;

  const effectiveOci = ociSandbox ?? (attempt.container_id ? new OciTrialSandbox({ ledger }) : null);
  if (attempt.container_id && effectiveOci) {
    const res = effectiveOci.cleanTrialContainers(attemptId);
    if (res.error) {
      ownershipAmbiguousOrLocked = true;
      notes.push(`oci_clean_failed:${res.error}`);
    } else {
      notes.push(`oci_removed:${res.removedContainerIds.length}`);
    }
  }

  if (attempt.host_pid) {
    if (!attempt.host_proc_birth) {
      ownershipAmbiguousOrLocked = true;
      notes.push("unverified_host_pid_preserved");
    } else {
      const term = terminateOwnedProcessVerified(Number(attempt.host_pid), String(attempt.host_proc_birth));
      notes.push(`proc:${term.reason}`);
      if (!term.terminated && term.reason.startsWith("pid_reused")) {
        // Original process exited and OS reused PID -> safe, never kill foreign process.
      } else if (!term.terminated) {
        ownershipAmbiguousOrLocked = true;
      }
    }
  }

  if (attempt.host_port) {
    let portFree = await isTcpPortFree(Number(attempt.host_port));
    if (!portFree) {
      await new Promise((r) => setTimeout(r, 400));
      portFree = await isTcpPortFree(Number(attempt.host_port));
    }
    if (!portFree) {
      ownershipAmbiguousOrLocked = true;
      notes.push(`port_still_occupied:${attempt.host_port}`);
    } else {
      notes.push(`port_released:${attempt.host_port}`);
    }
  }

  const homeSafe = !attempt.trial_home || isSafeOwnedSubdirectory(String(attempt.trial_home), allowedHomesDir);
  const wsSafe = !attempt.workspace_dir || isSafeOwnedSubdirectory(String(attempt.workspace_dir), allowedWorktreesDir);
  if (!homeSafe || !wsSafe) {
    ownershipAmbiguousOrLocked = true;
    notes.push(`unsafe_path_outside_allowed_run_roots:homeSafe=${homeSafe},wsSafe=${wsSafe}`);
  }

  if (ownershipAmbiguousOrLocked) {
    ledger.registerResource({
      ownershipId: `quarantine-${attemptId}`,
      attemptId,
      resourceKind: "quarantined_trial_dir",
      resourceLocator: String(attempt.trial_home || attempt.workspace_dir || "unknown"),
      notes: notes.join(";"),
    });
    return { cleaned: false, quarantined: true, notes };
  }

  try {
    for (const dir of [attempt.workspace_dir, attempt.trial_home]) {
      if (dir && fs.existsSync(String(dir))) {
        fs.rmSync(String(dir), { recursive: true, force: true });
      }
    }
  } catch (err) {
    ledger.registerResource({
      ownershipId: `quarantine-handle-${attemptId}`,
      attemptId,
      resourceKind: "quarantined_file_lock",
      resourceLocator: String(attempt.trial_home),
      notes: err instanceof Error ? err.message : String(err),
    });
    return { cleaned: false, quarantined: true, notes: [...notes, "file_handle_locked_quarantined"] };
  }

  for (const r of ledger.listResources(attemptId)) {
    if (r.status === "active") {
      ledger.markResourceReleased(r.ownership_id, "released", "verified_clean");
    }
  }
  ledger.markAttemptCleaned(attemptId);
  return { cleaned: true, quarantined: false, notes };
}
