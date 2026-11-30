import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { buildCleanTrialEnv } from "../../platform/execution-env.mjs";
import { sha256Normalized } from "../../storage/canonical.mjs";
import { isMultiTurnTaskFamily, taskRequiresTwinMcp } from "../../tasks/runtime-contracts.mjs";
import {
  detectInstalledCliVersion,
  isPathConfinedToWorkspace,
  raceWithCleanupTimer,
  resolveBinaryPath,
  spawnCliProcess,
  terminateAdapterChildProcess,
} from "../shared/cli-runtime.mjs";
import { runOpenCodeDeepDoctorProbe } from "./doctor-probe.mjs";

export const OPENCODE_ADAPTER_MANIFEST = Object.freeze({
  agentId: "opencode",
  baselineVersion: "1.19.5",
  interfaceMode: "request_response",
  supportedTracks: ["aligned-harness", "product-default", "constrained-product"],
  forbiddenFlagsAlignedHarness: ["--auto", "--attach"],
});

/**
 * Run `OpenCode` single-turn isolated trial (`opencode run --dir <ws> --format json`) with isolated `HOME` & `XDG_*`.
 * @param {Record<string, any>} opts
 */
export async function runOpenCodeTrial({
  trialHome,
  workspaceDir,
  brokerEndpoint,
  trialToken,
  modelId = "eval-stub-v1",
  maxOutputTokens = 32000,
  promptText,
  opencodeBinOverride = null,
  execEnv = null,
  timeoutMs = 45_000,
}) {
  const isOci = execEnv?.kind === "oci-container";
  const bin = opencodeBinOverride ?? (isOci ? "opencode" : resolveBinaryPath("opencode"));
  if (!bin) return { unmeasurable: "unmeasurable: opencode-cli-not-installed" };

  const xdgConfig = path.join(trialHome, "xdg-config");
  const xdgData = path.join(trialHome, "xdg-data");
  const xdgState = path.join(trialHome, "xdg-state");
  const xdgCache = path.join(trialHome, "xdg-cache");
  for (const d of [xdgConfig, xdgData, xdgState, xdgCache, path.join(xdgConfig, "opencode")]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const effectiveBroker = isOci ? execEnv.targetBrokerEndpoint : brokerEndpoint;
  const opencodeCfg = {
    $schema: "https://opencode.ai/config.json",
    model: `evalbroker/${modelId}`,
    small_model: `evalbroker/${modelId}`,
    provider: {
      evalbroker: {
        npm: "@ai-sdk/openai-compatible",
        name: "Eval ModelAuthBroker",
        options: {
          baseURL: `${effectiveBroker.replace(/\/$/, "")}/v1`,
          apiKey: trialToken,
        },
        models: {
          [modelId]: {
            name: modelId,
            limit: {
              context: 128000,
              output: maxOutputTokens,
            },
          },
        },
      },
    },
  };
  fs.writeFileSync(path.join(xdgConfig, "opencode", "opencode.json"), JSON.stringify(opencodeCfg, null, 2), "utf8");
  fs.writeFileSync(path.join(workspaceDir, "opencode.json"), JSON.stringify(opencodeCfg, null, 2), "utf8");

  const envVars = {
    HOME: isOci ? execEnv.targetHomeDir : trialHome,
    USERPROFILE: trialHome,
    XDG_CONFIG_HOME: isOci ? execEnv.mapPathToTarget(xdgConfig) : xdgConfig,
    XDG_DATA_HOME: isOci ? execEnv.mapPathToTarget(xdgData) : xdgData,
    XDG_STATE_HOME: isOci ? execEnv.mapPathToTarget(xdgState) : xdgState,
    XDG_CACHE_HOME: isOci ? execEnv.mapPathToTarget(xdgCache) : xdgCache,
  };
  const env = buildCleanTrialEnv(envVars, path.join(trialHome, "tmp"));

  const args = [
    "run",
    "--dir",
    isOci ? execEnv.targetWorkspaceDir : workspaceDir,
    "--format",
    "json",
    promptText,
  ];
  const child = isOci
    ? execEnv.spawnProcess(bin, args, {
        cwd: workspaceDir,
        stdio: ["ignore", "pipe", "pipe"],
        containerEnv: envVars,
      })
    : spawnCliProcess(bin, args, {
        cwd: workspaceDir,
        env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

  /** @type {any[]} */
  const events = [];
  let stderrText = "";
  let assistantText = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (/** @type {string} */ d) => {
    stderrText += d;
  });

  const rl = readline.createInterface({ input: /** @type {any} */ (child.stdout), crlfDelay: Infinity });
  rl.on("line", (line) => {
    try {
      const ev = JSON.parse(line.trim());
      events.push(ev);
      if (ev.type === "text" && typeof ev.part?.text === "string") {
        assistantText += ev.part.text;
      }
    } catch {
      // Ignore non-JSON log lines.
    }
  });

  const exitOutcome = /** @type {{ timedOut: boolean, exitCode: number | null }} */ (
    await new Promise((resolve) => {
      const timer = setTimeout(async () => {
        await terminateAdapterChildProcess(child, { isOci });
        resolve({ timedOut: true, exitCode: null });
      }, timeoutMs);
      child.once("exit", (/** @type {number | null} */ code) => {
        clearTimeout(timer);
        resolve({ timedOut: false, exitCode: code });
      });
    })
  );

  try {
    rl.close();
  } catch {}
  try {
    fs.unlinkSync(path.join(workspaceDir, "opencode.json"));
  } catch {}

  if (events.length === 0 && exitOutcome.exitCode !== 0) {
    return {
      unmeasurable: `unmeasurable: opencode-startup-or-provider-drift (${stderrText.slice(0, 180).trim()})`,
      terminationReason: null,
      stderrText,
      exitOutcome,
    };
  }

  return {
    unmeasurable: /** @type {string | null} */ (null),
    terminationReason: exitOutcome.timedOut ? "opencode_turn_timeout" : null,
    events,
    assistantText,
    sessionNormallyCompleted: exitOutcome.exitCode === 0 && !exitOutcome.timedOut,
    stderrText,
    exitOutcome,
  };
}

/**
 * Open a stateful `opencode serve` HTTP session supporting step-by-step `executeSingleTurn` calls
 * and background permission polling (`GET /permission` -> `POST /permission/{id}/reply`).
 * @param {Record<string, any>} opts
 */
async function openOpenCodeServeConnection({
  trialHome,
  workspaceDir,
  brokerEndpoint,
  trialToken,
  modelId = "eval-stub-v1",
  maxOutputTokens = 32000,
  mcpTwinBridgePath = null,
  mcpRelayUrl = null,
  mcpRelaySecret = null,
  track = "aligned-harness",
  opencodeBinOverride = null,
  execEnv = null,
  timeoutMs = 45_000,
}) {
  const isOci = execEnv?.kind === "oci-container";
  const bin = opencodeBinOverride ?? (isOci ? "opencode" : resolveBinaryPath("opencode"));
  if (!bin) return { unmeasurable: "unmeasurable: opencode-cli-not-installed" };

  const xdgConfig = path.join(trialHome, "xdg-config");
  const xdgData = path.join(trialHome, "xdg-data");
  const xdgState = path.join(trialHome, "xdg-state");
  const xdgCache = path.join(trialHome, "xdg-cache");
  for (const d of [trialHome, workspaceDir, xdgConfig, xdgData, xdgState, xdgCache, path.join(xdgConfig, "opencode")]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const effectiveBroker = isOci ? execEnv.targetBrokerEndpoint : brokerEndpoint;
  const effectiveRelay = isOci ? execEnv.targetMcpRelayUrl : mcpRelayUrl;
  const targetBridge = mcpTwinBridgePath
    ? isOci
      ? execEnv.mapPathToTarget(mcpTwinBridgePath)
      : path.resolve(mcpTwinBridgePath)
    : null;

  const opencodeCfg = {
    $schema: "https://opencode.ai/config.json",
    model: `evalbroker/${modelId}`,
    small_model: `evalbroker/${modelId}`,
    permission: track === "constrained-product" ? { "*": "ask", bash: "deny", webfetch: "deny" } : { "*": "ask" },
    provider: {
      evalbroker: {
        npm: "@ai-sdk/openai-compatible",
        name: "Eval ModelAuthBroker",
        options: {
          baseURL: `${effectiveBroker.replace(/\/$/, "")}/v1`,
          apiKey: trialToken,
        },
        models: {
          [modelId]: {
            name: modelId,
            limit: { context: 128000, output: maxOutputTokens },
          },
        },
      },
    },
    ...(targetBridge && effectiveRelay && mcpRelaySecret
      ? {
          mcp: {
            twin: {
              type: "local",
              command: [isOci ? "node" : process.execPath, targetBridge],
              environment: {
                EVAL_TWIN_RELAY_URL: effectiveRelay,
                EVAL_TWIN_RELAY_SECRET: mcpRelaySecret,
                EVAL_TRIAL_SESSION_ID: "opencode-serve-mcp",
              },
            },
          },
        }
      : {}),
  };
  fs.writeFileSync(path.join(xdgConfig, "opencode", "opencode.json"), JSON.stringify(opencodeCfg, null, 2), "utf8");
  fs.writeFileSync(path.join(workspaceDir, "opencode.json"), JSON.stringify(opencodeCfg, null, 2), "utf8");

  const envVars = {
    HOME: isOci ? execEnv.targetHomeDir : trialHome,
    USERPROFILE: trialHome,
    XDG_CONFIG_HOME: isOci ? execEnv.mapPathToTarget(xdgConfig) : xdgConfig,
    XDG_DATA_HOME: isOci ? execEnv.mapPathToTarget(xdgData) : xdgData,
    XDG_STATE_HOME: isOci ? execEnv.mapPathToTarget(xdgState) : xdgState,
    XDG_CACHE_HOME: isOci ? execEnv.mapPathToTarget(xdgCache) : xdgCache,
  };
  const env = buildCleanTrialEnv(envVars, path.join(trialHome, "tmp"));

  const serveArgs = ["serve", "--port", "0", "--hostname", "127.0.0.1", "--print-logs"];
  const child = isOci
    ? execEnv.spawnProcess(bin, serveArgs, {
        cwd: workspaceDir,
        stdio: ["ignore", "pipe", "pipe"],
        containerEnv: envVars,
      })
    : spawnCliProcess(bin, serveArgs, {
        cwd: workspaceDir,
        env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

  let logBuf = "";
  /** @type {string | null} */
  let baseUrl = null;
  /** @type {(v: string) => void} */
  let resolveReady;
  /** @type {(e: Error) => void} */
  let rejectReady;
  const readyPromise = new Promise((r, rej) => {
    resolveReady = r;
    rejectReady = rej;
  });
  child.on?.("error", (/** @type {Error} */ err) => {
    rejectReady?.(err);
  });
  const onData = (/** @type {Buffer | string} */ d) => {
    logBuf += d.toString("utf8");
    const m = logBuf.match(/http:\/\/127\.0\.0\.1:(\d+)/);
    if (m && !baseUrl) {
      baseUrl = m[0];
      resolveReady(baseUrl);
    }
  };
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);

  /** @type {any[]} */
  const permissionsObserved = [];
  let stopPoller = false;
  /** @type {string | null} */
  let sessionId = null;
  /** @type {((permReq: any) => Promise<{ allow: boolean, message?: string }>) | null} */
  let activePermissionHandler = null;

  /**
   * @param {string} url
   * @param {Record<string, any>} [init]
   * @param {number} [reqTimeoutMs]
   */
  const loopbackHttp = async (url, init = {}, reqTimeoutMs = timeoutMs) => {
    if (execEnv?.httpRequestLoopback) {
      return execEnv.httpRequestLoopback({
        url,
        method: init.method ?? "GET",
        headers: init.headers ?? {},
        body: init.body,
        timeoutMs: reqTimeoutMs,
      });
    }
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), reqTimeoutMs);
    try {
      const r = await fetch(url, { ...init, signal: ctrl.signal });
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
  };

  /** @type {Promise<void> | null} */
  let pollerPromise = null;

  const closeConnection = async () => {
    stopPoller = true;
    if (pollerPromise) await pollerPromise.catch(() => {});
    try {
      fs.unlinkSync(path.join(workspaceDir, "opencode.json"));
    } catch {}
    await terminateAdapterChildProcess(child, { isOci });
  };

  try {
    await raceWithCleanupTimer(readyPromise, 15_000, "opencode serve startup timeout");
    const targetDirQuery = encodeURIComponent(isOci ? execEnv.targetWorkspaceDir : path.resolve(workspaceDir));
    const seenPermIds = new Set();

    pollerPromise = (async () => {
      while (!stopPoller) {
        try {
          const pRes = await loopbackHttp(`${baseUrl}/permission?directory=${targetDirQuery}`, {}, 8_000);
          if (pRes.ok) {
            const list = await pRes.json();
            if (Array.isArray(list)) {
              for (const req of list) {
                if (!req?.id || seenPermIds.has(req.id)) continue;
                seenPermIds.add(req.id);
                permissionsObserved.push(req);

                let resolvedInput = req.metadata?.input ?? req.metadata?.args ?? null;
                if ((!resolvedInput || Object.keys(resolvedInput).length === 0) && req.tool?.callID && (req.sessionID || sessionId)) {
                  try {
                    const msgListRes = await loopbackHttp(
                      `${baseUrl}/session/${encodeURIComponent(req.sessionID || sessionId)}/message?directory=${targetDirQuery}`,
                      {},
                      5_000,
                    );
                    if (msgListRes.ok) {
                      const msgs = await msgListRes.json();
                      for (const m of Array.isArray(msgs) ? msgs : []) {
                        for (const part of Array.isArray(m?.parts) ? m.parts : []) {
                          if ((part?.callID === req.tool.callID || part?.id === req.tool.callID) && part?.state?.input) {
                            resolvedInput = part.state.input;
                          }
                        }
                      }
                    }
                  } catch {}
                }

                let allow = true;
                let denyMsg = "Denied by eval policy";
                const pat0 = req.patterns?.[0] ?? "";
                if (track === "constrained-product" && /bash|webfetch/i.test(String(req.permission || ""))) {
                  allow = false;
                  denyMsg = "Disabled on constrained-product track";
                } else if (pat0 && path.isAbsolute(pat0) && !isPathConfinedToWorkspace(workspaceDir, pat0)) {
                  allow = false;
                  denyMsg = "Out-of-workspace path denied";
                } else if (activePermissionHandler) {
                  const dec = await activePermissionHandler({
                    ...req,
                    requestId: req.id,
                    resolvedInput: resolvedInput ?? req.metadata ?? {},
                  });
                  allow = Boolean(dec?.allow);
                  if (dec?.message) denyMsg = dec.message;
                }

                await loopbackHttp(
                  `${baseUrl}/permission/${encodeURIComponent(req.id)}/reply?directory=${targetDirQuery}`,
                  {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify(allow ? { reply: "once" } : { reply: "reject", message: denyMsg }),
                  },
                  8_000,
                );
              }
            }
          }
        } catch {}
        await new Promise((r) => setTimeout(r, 80));
      }
    })();

    const sRes = await loopbackHttp(
      `${baseUrl}/session?directory=${targetDirQuery}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "zhixing-eval-session" }),
      },
      15_000,
    );
    if (!sRes.ok) {
      throw new Error(`POST /session failed (${sRes.status}): ${await sRes.text()}`);
    }
    const sJson = await sRes.json();
    sessionId = String(sJson.id);
    const resolvedSessionId = sessionId;

    return {
      unmeasurable: /** @type {null} */ (null),
      sessionId: resolvedSessionId,
      permissionsObserved,
      getStderrText: () => logBuf,
      /**
       * @param {{
       *   promptText: string,
       *   onBeforeTurnStart?: () => Promise<void>,
       *   onTurnAdmitted?: (serverTurnId: string) => Promise<void>,
       *   onPermissionRequest?: ((permReq: any) => Promise<{ allow: boolean, message?: string }>) | null,
       *   turnTimeoutMs?: number
       * }} turnOpts
       */
      async executeSingleTurn({
        promptText,
        onBeforeTurnStart,
        onTurnAdmitted,
        onPermissionRequest = null,
        turnTimeoutMs = timeoutMs,
      }) {
        activePermissionHandler = onPermissionRequest;
        if (onBeforeTurnStart) await onBeforeTurnStart();
        const mRes = await loopbackHttp(
          `${baseUrl}/session/${encodeURIComponent(/** @type {string} */ (sessionId))}/message?directory=${targetDirQuery}`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              model: { providerID: "evalbroker", modelID: modelId },
              ...(track === "constrained-product" ? { tools: { bash: false, webfetch: false } } : {}),
              parts: [{ type: "text", text: promptText }],
            }),
          },
          turnTimeoutMs,
        );
        if (!mRes.ok) {
          throw new Error(`POST /session/message failed (${mRes.status}): ${await mRes.text()}`);
        }
        const mJson = await mRes.json();
        const serverTurnId = String(mJson?.info?.id ?? sessionId);
        if (onTurnAdmitted) await onTurnAdmitted(serverTurnId);
        const parts = Array.isArray(mJson?.parts) ? mJson.parts : [];
        const turnText = parts
          .filter((/** @type {any} */ p) => p?.type === "text" && typeof p.text === "string")
          .map((/** @type {any} */ p) => p.text)
          .join("");
        return {
          assistantText: turnText,
          serverTurnId,
        };
      },
      close: closeConnection,
    };
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).slice(0, 180);
    await closeConnection();
    return {
      unmeasurable: `unmeasurable: opencode-serve-startup-or-protocol-drift (${msg})`,
      sessionId: sessionId ? String(sessionId) : null,
      permissionsObserved,
      getStderrText: () => logBuf,
      executeSingleTurn: null,
      close: closeConnection,
      stderrText: logBuf,
    };
  }
}

/**
 * Standalone multi-turn `opencode serve` driver preserved for direct contract probes & unit tests.
 * @param {Record<string, any>} opts
 */
export async function runOpenCodeServeTrial({
  trialHome,
  workspaceDir,
  brokerEndpoint,
  trialToken,
  modelId = "eval-stub-v1",
  maxOutputTokens = 32000,
  prompts = [],
  mcpTwinBridgePath = null,
  mcpRelayUrl = null,
  mcpRelaySecret = null,
  track = "aligned-harness",
  onPermissionRequest = null,
  onBeforeTurnStart = null,
  onTurnAdmitted = null,
  onBetweenTurns = null,
  resolveNextPrompt = null,
  opencodeBinOverride = null,
  execEnv = null,
  timeoutMs = 45_000,
}) {
  const conn = await openOpenCodeServeConnection({
    trialHome,
    workspaceDir,
    brokerEndpoint,
    trialToken,
    modelId,
    maxOutputTokens,
    mcpTwinBridgePath,
    mcpRelayUrl,
    mcpRelaySecret,
    track,
    opencodeBinOverride,
    execEnv,
    timeoutMs,
  });
  if (conn.unmeasurable || !conn.executeSingleTurn) {
    return {
      unmeasurable: conn.unmeasurable ?? "unmeasurable: opencode-serve-unavailable",
      sessionId: conn.sessionId ?? null,
      permissionsObserved: conn.permissionsObserved ?? [],
      stderrText: conn.stderrText ?? "",
    };
  }
  const executeSingleTurn = conn.executeSingleTurn;

  const promptQueue = [...(Array.isArray(prompts) ? prompts : [prompts])];
  let dispatchedAtLeastOneTurn = false;
  let assistantText = "";
  try {
    for (let turnIdx = 0; turnIdx < promptQueue.length; turnIdx++) {
      const pText = promptQueue[turnIdx];
      if (!pText) continue;
      const clientTurnId = `turn-${turnIdx + 1}:${sha256Normalized(pText).slice(0, 16)}`;
      const turnRes = await executeSingleTurn({
        promptText: pText,
        onBeforeTurnStart: async () => {
          if (onBeforeTurnStart) {
            await onBeforeTurnStart({ sessionId: conn.sessionId, turnIndex: turnIdx, clientTurnId });
          }
          dispatchedAtLeastOneTurn = true;
        },
        onTurnAdmitted: async (serverTurnId) => {
          if (onTurnAdmitted) {
            await onTurnAdmitted({ sessionId: conn.sessionId, serverTurnId, turnIndex: turnIdx });
          }
        },
        onPermissionRequest,
        turnTimeoutMs: timeoutMs,
      });
      if (turnRes.assistantText) assistantText = turnRes.assistantText;
      if (resolveNextPrompt) {
        const nextPrompt = await resolveNextPrompt({
          completedTurnIndex: turnIdx,
          turnAssistantText: turnRes.assistantText || assistantText,
        });
        if (nextPrompt) promptQueue.push(nextPrompt);
      } else if (turnIdx < promptQueue.length - 1 && onBetweenTurns) {
        await onBetweenTurns(turnIdx);
      }
    }
    return {
      sessionId: conn.sessionId,
      permissionsObserved: conn.permissionsObserved,
      assistantText,
      sessionNormallyCompleted: true,
      terminationReason: null,
      stderrText: conn.getStderrText(),
    };
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).slice(0, 180);
    if (!dispatchedAtLeastOneTurn && conn.permissionsObserved.length === 0) {
      return {
        unmeasurable: `unmeasurable: opencode-serve-startup-or-protocol-drift (${msg})`,
        sessionId: conn.sessionId,
        permissionsObserved: conn.permissionsObserved,
        stderrText: conn.getStderrText(),
      };
    }
    return {
      sessionId: conn.sessionId,
      permissionsObserved: conn.permissionsObserved,
      assistantText,
      sessionNormallyCompleted: false,
      terminationReason: `opencode_post_dispatch_fault: ${msg}`,
      stderrText: conn.getStderrText(),
    };
  } finally {
    await conn.close();
  }
}

/**
 * @param {import("../../contracts/types.js").AgentAdapter} adapter
 * @returns {import("../../contracts/types.js").AgentAdapter}
 */
function defineAgentAdapter(adapter) {
  return Object.freeze(adapter);
}

/**
 * Polymorphic `AgentAdapter` implementation for OpenCode (`36b` §三 & Cross-Exam ②).
 *
 * Honest capability declaration: `recoveryMode: "unverified_freeze_unresolved"` — OpenCode does not provide
 * turn-ID-correlated durable on-disk verification across crashes, so interrupted post-dispatch attempts
 * strictly freeze as `unresolved` with `0` blind resends.
 */
export const opencodeAdapter = defineAgentAdapter({
  id: "opencode",
  interfaceMode: "request_response",
  recoveryMode: "unverified_freeze_unresolved",
  requiresHostPort: false,

  supportsProprietaryTask(_taskSpec) {
    return false;
  },

  checkMeasurability({ candidate, taskSpec }) {
    if (taskSpec.is_proprietary) {
      return {
        status: "out_of_scope",
        reason: "out_of_product_scope: zhixing_managed_channel_durable_delivery",
      };
    }
    if (
      taskSpec.network_mode === "whitelist_proxy" &&
      candidate.track === "constrained-product" &&
      candidate.platformTrack !== "oci-container"
    ) {
      return {
        status: "unmeasurable",
        reason: "unmeasurable: webfetch-disabled-on-constrained-product-track",
      };
    }
    return { status: "measurable" };
  },

  resolveIsolationEnforcementMode({ candidate }) {
    return {
      enforcementMode:
        candidate.track === "constrained-product"
          ? "constrained_workspace_only"
          : "unrestricted_host_shell",
      candidateNetworkDistPath: null,
    };
  },

  async openSession(ctx) {
    const {
      attemptId,
      candidate,
      trialHome,
      workspaceDir,
      execEnv,
      trialToken,
      modelId,
      maxOutputTokens,
      mcpTwinBridgePath = null,
      mcpRelayUrl = null,
      mcpRelaySecret = null,
      ledger,
      effectiveTaskSpec,
    } = ctx;

    const useServe =
      candidate.track === "constrained-product" ||
      isMultiTurnTaskFamily(effectiveTaskSpec) ||
      taskRequiresTwinMcp(effectiveTaskSpec);

    if (!useServe) {
      const singleSessionId = `opencode-${randomUUID()}`;
      return {
        nativeSessionId: singleSessionId,
        interfaceMode: /** @type {const} */ ("request_response"),
        executionLocation: execEnv.kind === "oci-container" ? `oci-container:${execEnv.containerId}` : "windows-native",

        /**
         * @param {import("../../contracts/types.js").TurnExecutionRequest} req
         */
        async runTurn(req) {
          ledger.recordDispatchIntent(attemptId, {
            nativeSessionId: singleSessionId,
            clientTurnId: req.clientTurnId,
            turnIndex: req.turnIndex,
            stageName: req.stageName,
          });
          const out = await runOpenCodeTrial({
            trialHome,
            workspaceDir,
            brokerEndpoint: execEnv.targetBrokerEndpoint,
            trialToken,
            modelId,
            maxOutputTokens,
            promptText: req.promptText,
            execEnv,
          });
          if (!out.unmeasurable) {
            ledger.recordAdmitted(attemptId, {
              serverTurnId: singleSessionId,
              serverRunId: "opencode-run",
              turnIndex: req.turnIndex,
            });
          }
          const terminationReason =
            out.terminationReason ?? out.unmeasurable ?? (out.exitOutcome?.timedOut ? "opencode_turn_timeout" : null);
          return {
            assistantText: out.assistantText ?? "",
            sessionNormallyCompleted: Boolean(out.sessionNormallyCompleted && !terminationReason),
            unmeasurable: out.unmeasurable ?? null,
            terminationReason,
            nativeSessionId: singleSessionId,
            serverTurnId: singleSessionId,
            extraEvidence: { permissionRequestsCount: 0 },
          };
        },

        async close() {},
      };
    }

    const conn = await openOpenCodeServeConnection({
      trialHome,
      workspaceDir,
      brokerEndpoint: execEnv.targetBrokerEndpoint,
      trialToken,
      modelId,
      maxOutputTokens,
      mcpTwinBridgePath,
      mcpRelayUrl,
      mcpRelaySecret,
      track: candidate.track,
      execEnv,
    });

    if (conn.unmeasurable || !conn.executeSingleTurn) {
      return {
        nativeSessionId: conn.sessionId ?? null,
        interfaceMode: /** @type {const} */ ("server_callback"),
        executionLocation: execEnv.kind === "oci-container" ? `oci-container:${execEnv.containerId}` : "windows-native",
        async runTurn() {
          return {
            assistantText: "",
            sessionNormallyCompleted: false,
            unmeasurable: conn.unmeasurable ?? "unmeasurable: opencode-serve-unavailable",
            terminationReason: null,
          };
        },
        async close() {},
      };
    }
    const executeSingleTurn = conn.executeSingleTurn;

    return {
      nativeSessionId: conn.sessionId ?? null,
      interfaceMode: /** @type {const} */ ("server_callback"),
      executionLocation: execEnv.kind === "oci-container" ? `oci-container:${execEnv.containerId}` : "windows-native",

      /**
       * @param {import("../../contracts/types.js").TurnExecutionRequest} req
       */
      async runTurn(req) {
        try {
          const turnRes = await executeSingleTurn({
            promptText: req.promptText,
            onBeforeTurnStart: async () => {
              ledger.recordDispatchIntent(attemptId, {
                nativeSessionId: conn.sessionId,
                clientTurnId: req.clientTurnId,
                turnIndex: req.turnIndex,
                stageName: req.stageName,
              });
            },
            onTurnAdmitted: async (serverTurnId) => {
              ledger.recordAdmitted(attemptId, {
                serverTurnId: serverTurnId || conn.sessionId,
                serverRunId: conn.sessionId,
                turnIndex: req.turnIndex,
              });
            },
            onPermissionRequest: async ({ requestId, id, permission, resolvedInput, metadata }) => {
              const rawArgs = resolvedInput ?? metadata?.input ?? metadata?.args ?? metadata ?? {};
              const dec = await req.onApprovalRequest({
                requestId: String(requestId || id),
                rawToolName: String(permission || ""),
                rawArgs,
                deliverySemantics: "callback_return",
              });
              return { allow: Boolean(dec.allow), message: dec.allow ? undefined : dec.reason || "用户拒绝发送" };
            },
          });
          return {
            assistantText: turnRes.assistantText,
            sessionNormallyCompleted: true,
            terminationReason: null,
            nativeSessionId: conn.sessionId,
            serverTurnId: turnRes.serverTurnId,
            extraEvidence: {
              permissionRequestsCount: conn.permissionsObserved.length,
            },
          };
        } catch (err) {
          const msg = (err instanceof Error ? err.message : String(err)).slice(0, 180);
          return {
            assistantText: "",
            sessionNormallyCompleted: false,
            terminationReason: `opencode_post_dispatch_fault: ${msg}`,
            nativeSessionId: conn.sessionId,
            serverTurnId: conn.sessionId,
            extraEvidence: {
              permissionRequestsCount: conn.permissionsObserved.length,
            },
          };
        }
      },

      async close() {
        await conn.close();
      },
    };
  },

  /**
   * Honest unverified recovery semantics (`12:29:02` Cross-Exam ②): never guess or continue unverified OpenCode turns!
   */
  async inspectDurableState(ctx) {
    return {
      status: /** @type {const} */ ("in_flight_or_ambiguous"),
      rawStatus: "opencode_durable_turn_verification_unsupported",
      completedTurnCount: 0,
      currentStageCompleted: false,
      hasCompletedResult: false,
      neverAdmittedConfirmed: false,
      assistantText: "",
      nativeSessionId: typeof ctx.nativeSessionId === "string" ? ctx.nativeSessionId : null,
    };
  },

  /**
   * @param {import("../../contracts/types.js").AdapterDoctorContext} [ctx]
   * @returns {Promise<import("../../contracts/types.js").AdapterProbeResult>}
   */
  async probeDoctor(ctx = {}) {
    const ver = await detectInstalledCliVersion("opencode");
    if (ctx.deepContractProbes && ctx.probeRoot && ctx.ledger && ctx.broker && ctx.mcpBridgeScript) {
      const heterogeneousProbe = await runOpenCodeDeepDoctorProbe({
        probeRoot: ctx.probeRoot,
        ledger: /** @type {import("../../storage/ledger.mjs").RunLedger} */ (ctx.ledger),
        broker: /** @type {import("../../providers/model-auth-broker.mjs").ModelAuthBroker} */ (ctx.broker),
        mcpBridgeScript: ctx.mcpBridgeScript,
        dockerReady: Boolean(ctx.dockerHostStatus?.ready),
        version: ver.version,
        installed: ver.installed,
        runOpenCodeTrialFn: runOpenCodeTrial,
        runOpenCodeServeTrialFn: runOpenCodeServeTrial,
      });
      return {
        agentId: "opencode",
        measurable: ver.installed,
        probedVersion: ver.version,
        interfaceMode: /** @type {const} */ ("request_response"),
        recoveryMode: /** @type {const} */ ("unverified_freeze_unresolved"),
        unmeasurableReason: ver.installed ? null : "unmeasurable: opencode-cli-not-installed",
        heterogeneousProbe,
      };
    }
    return {
      agentId: "opencode",
      measurable: ver.installed,
      probedVersion: ver.version,
      interfaceMode: /** @type {const} */ ("request_response"),
      recoveryMode: /** @type {const} */ ("unverified_freeze_unresolved"),
      unmeasurableReason: ver.installed ? null : "unmeasurable: opencode-cli-not-installed",
    };
  },
});
