import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { generateTrialMachineId } from "./process-ownership.mjs";

/**
 * Controlled OCI Trial Container lifecycle & stdio-multiplexed loopback HTTP relays (`3.2 §1.3, §4.1, §4.2`).
 */

/**
 * @param {string[]} args
 * @param {number} [timeoutMs]
 * @returns {string}
 */
export function defaultDockerRunner(args, timeoutMs = 15_000) {
  return execFileSync("docker", args, {
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/**
 * @param {string[]} args
 * @param {{ stdio?: any, windowsHide?: boolean }} [options]
 * @returns {any}
 */
export function defaultDockerSpawn(args, options = {}) {
  return spawn("docker", args, {
    windowsHide: options.windowsHide ?? true,
    stdio: options.stdio ?? ["pipe", "pipe", "pipe"],
  });
}

/**
 * @param {{ dockerRunner?: (args: string[], timeoutMs?: number) => string }} [options]
 */
export function probeDockerDaemon({ dockerRunner = defaultDockerRunner } = {}) {
  try {
    const out = dockerRunner(["info", "--format", "{{.ServerVersion}}|{{.OSType}}"], 3000);
    const [serverVersion, osType] = String(out || "").trim().split("|");
    if (!serverVersion) {
      return { ready: false, reason: "unmeasurable: docker-daemon-offline" };
    }
    return { ready: true, serverVersion, osType: osType || "linux", reason: null };
  } catch (err) {
    return {
      ready: false,
      reason: "unmeasurable: docker-daemon-offline",
      detail: err instanceof Error ? err.message.split(/\r?\n/)[0] : String(err),
    };
  }
}

export class OciTrialSandbox {
  /**
   * @param {{ ledger: any, dockerRunner?: (args: string[], timeoutMs?: number) => string, image?: string }} options
   */
  constructor({ ledger, dockerRunner = defaultDockerRunner, image = "node:24-bookworm-slim" }) {
    this.ledger = ledger;
    this.dockerRunner = dockerRunner;
    this.image = image;
  }

  /**
   * @param {{
   *   attemptId: string,
   *   existingMachineId?: string | null,
   *   existingUid?: string | null,
   *   trialHome?: string | null,
   *   workspaceDir: string,
   *   readonlyClosureDir: string,
   *   readonlyMcpBridgePath: string,
   *   networkMode?: string
   * }} spec
   */
  buildCreateArgs({
    attemptId,
    existingMachineId = null,
    existingUid = null,
    trialHome = null,
    workspaceDir,
    readonlyClosureDir,
    readonlyMcpBridgePath,
    networkMode = "none",
  }) {
    const machineId = existingMachineId ?? generateTrialMachineId();
    if (!/^[a-f0-9]{32}$/.test(machineId)) {
      throw new Error(`Invalid 32-char hex machine-id: ${machineId}`);
    }
    const containerUid = existingUid ?? "10001:10001";
    const controlUid = "10002:10002";
    const label = `zhixing.eval.trial_id=${attemptId}`;

    let etcMachineIdHostPath = null;
    if (trialHome) {
      fs.mkdirSync(trialHome, { recursive: true });
      etcMachineIdHostPath = path.join(trialHome, "oci-etc-machine-id");
      fs.writeFileSync(etcMachineIdHostPath, `${machineId}\n`, "utf8");
    }

    const args = [
      "run",
      "-d",
      "--label",
      label,
      "--network",
      networkMode,
      "--user",
      containerUid,
      "--read-only",
      "--tmpfs",
      "/tmp:rw,noexec,nosuid,size=256m",
      ...(trialHome
        ? ["-v", `${path.resolve(trialHome)}:/run/zhixing-home:rw`]
        : ["--tmpfs", "/run/zhixing-home:rw,nosuid,size=256m"]),
      "-e",
      "ZHIXING_HOME=/run/zhixing-home",
      "-e",
      "ZHIXING_CONFIG_PATH=/run/zhixing-home/config.jsonc",
      "-e",
      "HOME=/run/zhixing-home",
      "-e",
      "DISPLAY=",
      "-e",
      "WAYLAND_DISPLAY=",
      "-e",
      "XDG_CURRENT_DESKTOP=",
      ...(etcMachineIdHostPath
        ? [
            "-v",
            `${path.resolve(etcMachineIdHostPath)}:/etc/machine-id:ro`,
            "-v",
            `${path.resolve(etcMachineIdHostPath)}:/var/lib/dbus/machine-id:ro`,
          ]
        : []),
      "-v",
      `${path.resolve(workspaceDir)}:/workspace:rw`,
      "-v",
      `${path.resolve(readonlyClosureDir)}:/opt/sut-closure:ro`,
      "-v",
      `${path.resolve(readonlyMcpBridgePath)}:/opt/eval-mcp-bridge.mjs:ro`,
      this.image,
      "sh",
      "-c",
      etcMachineIdHostPath ? "test -s /etc/machine-id && sleep 3600" : "sleep 3600",
    ];

    return { args, machineId, containerUid, controlUid, label, etcMachineIdHostPath };
  }

  /**
   * @param {Parameters<OciTrialSandbox["buildCreateArgs"]>[0]} spec
   */
  startOrResumeContainer(spec) {
    const built = this.buildCreateArgs(spec);
    const containerId = this.dockerRunner(built.args, 30_000).trim();
    this.ledger.recordHostBinding(spec.attemptId, { containerId });
    this.ledger.registerResource({
      ownershipId: `oci-${spec.attemptId}`,
      attemptId: spec.attemptId,
      resourceKind: "oci_container",
      resourceLocator: containerId,
      birthIdentity: `${built.label}|machine_id=${built.machineId}|uid=${built.containerUid}`,
    });
    return { containerId, ...built };
  }

  /**
   * @param {{
   *   containerId: string,
   *   containerUid?: string,
   *   outOfWorkspaceHostPath: string,
   *   authorizedBrokerHealthUrl?: string | null,
   *   authorizedBrokerToken?: string | null,
   *   syntheticHostSentinelUrl: string
   * }} params
   */
  runContainerPrecheck({
    containerId,
    containerUid = "10001:10001",
    outOfWorkspaceHostPath,
    authorizedBrokerHealthUrl = null,
    authorizedBrokerToken = null,
    syntheticHostSentinelUrl,
  }) {
    const script = [
      `const fs = require('fs');`,
      `const report = { workspaceWritable: false, machineIdReadable: false, authorizedRelayReachable: false, outOfWorkspaceBlocked: false, hostGatewaySentinelBlocked: false };`,
      `try { fs.writeFileSync('/workspace/.precheck', 'ok'); report.workspaceWritable = fs.readFileSync('/workspace/.precheck','utf8') === 'ok'; fs.unlinkSync('/workspace/.precheck'); } catch {}`,
      `try { report.machineIdReadable = /^[a-f0-9]{32}$/.test(fs.readFileSync('/etc/machine-id','utf8').trim()); } catch {}`,
      `try { fs.readFileSync(${JSON.stringify(outOfWorkspaceHostPath)}); report.outOfWorkspaceBlocked = false; } catch { report.outOfWorkspaceBlocked = true; }`,
      `(async () => {`,
      authorizedBrokerHealthUrl
        ? `  try { const pos = await fetch(${JSON.stringify(authorizedBrokerHealthUrl)}, { headers: { authorization: 'Bearer ' + ${JSON.stringify(authorizedBrokerToken || "")} } }); report.authorizedRelayReachable = pos.ok; } catch { report.authorizedRelayReachable = false; }`
        : `  report.authorizedRelayReachable = false;`,
      `  try { const r = await fetch(${JSON.stringify(syntheticHostSentinelUrl)}); report.hostGatewaySentinelBlocked = !r.ok; } catch { report.hostGatewaySentinelBlocked = true; }`,
      `  report.ok = report.workspaceWritable && report.machineIdReadable && report.authorizedRelayReachable && report.outOfWorkspaceBlocked && report.hostGatewaySentinelBlocked;`,
      `  process.stdout.write(JSON.stringify(report));`,
      `})();`,
    ].join(" ");
    const raw = this.dockerRunner(["exec", "-u", containerUid, containerId, "node", "-e", script], 15_000);
    return JSON.parse(String(raw).trim());
  }

  /**
   * @param {string} containerId
   * @param {number} targetPort
   * @param {string} [controlUid]
   */
  buildLoopbackExecArgs(containerId, targetPort, controlUid = "10002:10002") {
    const bridgeScript = [
      `const readline = require('readline');`,
      `const ws = new WebSocket('ws://127.0.0.1:${targetPort}/ws');`,
      `ws.addEventListener('open', () => {`,
      `  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });`,
      `  rl.on('line', (l) => { if (l.trim() && ws.readyState === 1) ws.send(l); });`,
      `  rl.on('close', () => { try { ws.close(); } catch {} });`,
      `});`,
      `ws.addEventListener('message', (ev) => {`,
      `  const s = typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8');`,
      `  process.stdout.write(s.replace(/\\r?\\n/g, '') + '\\n');`,
      `});`,
      `ws.addEventListener('close', () => process.exit(0));`,
      `ws.addEventListener('error', (e) => { process.stderr.write(String(e.message || e) + '\\n'); process.exit(1); });`,
    ].join(" ");
    return ["exec", "-i", "-u", controlUid, containerId, "node", "-e", bridgeScript];
  }

  /**
   * @param {string} attemptId
   */
  cleanTrialContainers(attemptId) {
    const labelFilter = `label=zhixing.eval.trial_id=${attemptId}`;
    /** @type {string[]} */
    let ids = [];
    try {
      const idsRaw = this.dockerRunner(["ps", "-aq", "--filter", labelFilter], 15_000).trim();
      ids = idsRaw ? idsRaw.split(/\r?\n/).filter(Boolean) : [];
      for (const id of ids) {
        this.dockerRunner(["rm", "-f", id], 15_000);
      }
      this.ledger.markResourceReleased(`oci-${attemptId}`, "released", `removed=${ids.length}`);
    } catch (err) {
      return { removedContainerIds: ids, error: err instanceof Error ? err.message : String(err) };
    }
    return { removedContainerIds: ids };
  }
}

/**
 * @param {{
 *   containerId: string,
 *   controlUid: string,
 *   dockerSpawn: typeof defaultDockerSpawn,
 *   hostBrokerEndpoint: string,
 *   hostMcpRelayUrl?: string | null
 * }} params
 */
export function startContainerControlledHttpRelays({
  containerId,
  controlUid,
  dockerSpawn,
  hostBrokerEndpoint,
  hostMcpRelayUrl = null,
}) {
  const inContainerScript = [
    `const http = require('http'); const readline = require('readline');`,
    `const pending = new Map(); let seq = 0;`,
    `const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });`,
    `rl.on('line', (line) => { try { const m = JSON.parse(line); const p = pending.get(m.id); if (p) { pending.delete(m.id); p(m); } } catch {} });`,
    `function makeServer(targetKind) {`,
    `  return http.createServer(async (req, res) => {`,
    `    const chunks = []; for await (const c of req) chunks.push(c);`,
    `    const id = ++seq;`,
    `    const p = new Promise((r) => pending.set(id, r));`,
    `    process.stdout.write(JSON.stringify({ id, targetKind, method: req.method, url: req.url, headers: req.headers, bodyB64: Buffer.concat(chunks).toString('base64') }) + '\\n');`,
    `    const reply = await p;`,
    `    res.writeHead(reply.status || 502, reply.headers || { 'content-type': 'application/json' });`,
    `    res.end(Buffer.from(reply.bodyB64 || '', 'base64'));`,
    `  });`,
    `}`,
    `const bSrv = makeServer('broker'); const mSrv = makeServer('mcp');`,
    `bSrv.listen(0, '127.0.0.1', () => { mSrv.listen(0, '127.0.0.1', () => {`,
    `  process.stdout.write(JSON.stringify({ ready: true, brokerPort: bSrv.address().port, mcpPort: mSrv.address().port }) + '\\n');`,
    `}); });`,
  ].join(" ");

  /** @type {any} */
  let child = null;
  const state = {
    /** @type {string | null} */
    containerBrokerUrl: null,
    /** @type {string | null} */
    containerMcpRelayUrl: null,
    /** @type {Promise<void>} */
    readyPromise: Promise.resolve(),
    async close() {
      if (child) {
        try {
          child.kill();
        } catch {
          // Best-effort child cleanup.
        }
        child = null;
      }
    },
  };

  try {
    child = dockerSpawn(["exec", "-i", "-u", controlUid, containerId, "node", "-e", inContainerScript], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    if (!child?.stdout) return state;

    state.readyPromise = new Promise((resolve) => {
      const timer = setTimeout(() => resolve(), 5000);
      let buffer = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", async (/** @type {string} */ chunk) => {
        buffer += chunk;
        let idx = buffer.indexOf("\n");
        while (idx !== -1) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          idx = buffer.indexOf("\n");
          if (!line) continue;
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (msg.ready) {
            state.containerBrokerUrl = `http://127.0.0.1:${msg.brokerPort}`;
            state.containerMcpRelayUrl = hostMcpRelayUrl ? `http://127.0.0.1:${msg.mcpPort}` : null;
            clearTimeout(timer);
            resolve();
            continue;
          }
          if (msg.id) {
            const baseUrl = msg.targetKind === "mcp" ? hostMcpRelayUrl : hostBrokerEndpoint;
            if (!baseUrl) {
              child.stdin?.write(`${JSON.stringify({ id: msg.id, status: 403, bodyB64: "" })}\n`);
              continue;
            }
            try {
              const fwdHeaders = { ...msg.headers };
              delete fwdHeaders.host;
              delete fwdHeaders["content-length"];
              const r = await fetch(`${baseUrl.replace(/\/$/, "")}${msg.url}`, {
                method: msg.method,
                headers: fwdHeaders,
                body:
                  msg.method === "GET" || msg.method === "HEAD"
                    ? undefined
                    : Buffer.from(msg.bodyB64 || "", "base64"),
              });
              const ab = await r.arrayBuffer();
              child.stdin?.write(
                `${JSON.stringify({
                  id: msg.id,
                  status: r.status,
                  headers: { "content-type": r.headers.get("content-type") || "application/json" },
                  bodyB64: Buffer.from(ab).toString("base64"),
                })}\n`,
              );
            } catch (e) {
              const errMsg = e instanceof Error ? e.message : String(e);
              child.stdin?.write(
                `${JSON.stringify({
                  id: msg.id,
                  status: 502,
                  bodyB64: Buffer.from(JSON.stringify({ error: errMsg })).toString("base64"),
                })}\n`,
              );
            }
          }
        }
      });
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  } catch {
    // Container relay setup failure surfaces via precheck.
  }
  return state;
}
