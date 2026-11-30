import { randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  buildCleanTrialEnv,
  getProcessBirthIdentity,
  terminateOwnedProcessVerified,
} from "../../platform/process-ownership.mjs";
import { parseCanonicalMcpToolIntent } from "../../world/mcp-tool-contract.mjs";
import { raceWithCleanupTimer } from "../shared/cli-runtime.mjs";
import { connectLoopbackRpc, connectOciLoopbackRpc } from "./rpc-client.mjs";

const BOOTSTRAP_WORKER_FILE = path.resolve(import.meta.dirname, "workers/bootstrap-home-worker.mjs");
const BUILD_CHANNEL_WORKER_FILE = path.resolve(import.meta.dirname, "workers/build-channel-candidate-worker.mjs");
const STAGE_CHANNEL_WORKER_FILE = path.resolve(import.meta.dirname, "workers/stage-channel-config-worker.mjs");

export { connectLoopbackRpc, connectOciLoopbackRpc };

/**
 * Execute a statically-checked worker file either directly on host or via source-code `-e` inside OCI container
 * (where `evals/` is intentionally not bind-mounted into the SUT container).
 * @param {{
 *   workerFilePath: string,
 *   cwd: string,
 *   envPayloadKey: string,
 *   envPayloadJson: string,
 *   trialHome: string,
 *   configPath: string,
 *   execEnv?: any,
 *   timeoutMs?: number
 * }} params
 */
function runWorkerScript({
  workerFilePath,
  cwd,
  envPayloadKey,
  envPayloadJson,
  trialHome,
  configPath,
  execEnv = null,
  timeoutMs = 30_000,
}) {
  const isOci = execEnv?.kind === "oci-container";
  if (isOci) {
    const workerCode = fs.readFileSync(workerFilePath, "utf8");
    return execEnv.execProcessSync(process.execPath, ["--input-type=module", "-e", workerCode], {
      cwd,
      timeout: timeoutMs,
      containerEnv: {
        ZHIXING_HOME: trialHome,
        ZHIXING_CONFIG_PATH: configPath,
        [envPayloadKey]: envPayloadJson,
      },
    });
  }

  const env = buildCleanTrialEnv(
    {
      ZHIXING_HOME: trialHome,
      ZHIXING_CONFIG_PATH: configPath,
      [envPayloadKey]: envPayloadJson,
    },
    path.join(trialHome, "tmp"),
  );
  return execFileSync(process.execPath, [workerFilePath], {
    cwd,
    env,
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
  });
}

/**
 * @param {Record<string, any>} params
 */
export function bootstrapZhixingCandidateHome({
  manifest,
  trialHome,
  workspaceDir,
  brokerEndpoint,
  trialToken,
  modelId = "eval-stub-v1",
  maxOutputTokens = 4096,
  networkProxy = "off",
  mcpTwinBridgePath = null,
  mcpRelayUrl = null,
  mcpRelaySecret = null,
  explicitMcpPolicy = null,
  preseedTrustedMcpTools = [],
  execEnv = null,
}) {
  fs.mkdirSync(trialHome, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  const isOci = execEnv?.kind === "oci-container";
  const targetWorkspaceRoot = isOci ? execEnv.mapPathToTarget(workspaceDir) : path.resolve(workspaceDir);
  const targetMcpCommand = isOci ? "node" : process.execPath;
  const targetMcpBridgeArg = mcpTwinBridgePath
    ? isOci
      ? execEnv.mapPathToTarget(mcpTwinBridgePath)
      : path.resolve(mcpTwinBridgePath)
    : null;
  const effectiveBrokerEndpoint = isOci ? execEnv.targetBrokerEndpoint : brokerEndpoint;
  const effectiveMcpRelayUrl = isOci ? execEnv.targetMcpRelayUrl : mcpRelayUrl;

  const cliEntryPath = manifest.cliEntryPath;
  const nodeModulesDir = path.join(manifest.cacheDir, "closure", "node_modules");
  const providersEntry = path.join(nodeModulesDir, "@zhixing-ai/providers/dist/index.js");
  const secretsEntry = path.join(nodeModulesDir, "@zhixing-ai/secrets/dist/index.js");
  const coreSecurityEntry = path.join(nodeModulesDir, "@zhixing-ai/core/dist/security/index.js");
  const terminalNativeDir = path.join(path.dirname(cliEntryPath), "terminal", `${process.platform}-${process.arch}`);
  const foregroundNodePath =
    !isOci && fs.existsSync(terminalNativeDir) ? path.join(terminalNativeDir, "foreground.node") : null;

  const mappedTrialHome = isOci ? execEnv.mapPathToTarget(trialHome) : trialHome;
  const mappedConfigPath = isOci ? `${mappedTrialHome}/config.jsonc` : path.join(trialHome, "config.jsonc");

  const bootstrapPayload = {
    trialHome: mappedTrialHome,
    configPath: mappedConfigPath,
    workspaceDir: targetWorkspaceRoot,
    brokerEndpoint: `${effectiveBrokerEndpoint.replace(/\/$/, "")}/v1`,
    trialToken,
    modelId,
    maxOutputTokens,
    networkProxy,
    providersEntry: isOci ? execEnv.mapPathToTarget(providersEntry) : providersEntry,
    secretsEntry: isOci ? execEnv.mapPathToTarget(secretsEntry) : secretsEntry,
    coreSecurityEntry: isOci ? execEnv.mapPathToTarget(coreSecurityEntry) : coreSecurityEntry,
    foregroundNodePath: foregroundNodePath && fs.existsSync(foregroundNodePath) ? foregroundNodePath : null,
    mcpServerEntry:
      targetMcpBridgeArg && effectiveMcpRelayUrl && mcpRelaySecret
        ? {
            type: "stdio",
            command: targetMcpCommand,
            args: [targetMcpBridgeArg],
            enabled: true,
            ...(explicitMcpPolicy ? explicitMcpPolicy : {}),
          }
        : null,
    mcpServerSecrets:
      targetMcpBridgeArg && effectiveMcpRelayUrl && mcpRelaySecret
        ? {
            EVAL_TWIN_RELAY_URL: effectiveMcpRelayUrl,
            EVAL_TWIN_RELAY_SECRET: mcpRelaySecret,
            EVAL_TRIAL_SESSION_ID: `zx-mcp-${path.basename(trialHome)}`,
          }
        : null,
    preseedTrustedMcpTools,
  };

  runWorkerScript({
    workerFilePath: BOOTSTRAP_WORKER_FILE,
    cwd: workspaceDir,
    envPayloadKey: "ZX_EVAL_BOOTSTRAP_JSON",
    envPayloadJson: JSON.stringify(bootstrapPayload),
    trialHome: mappedTrialHome,
    configPath: mappedConfigPath,
    execEnv,
    timeoutMs: 30_000,
  });
}

/**
 * @param {{ manifest: Record<string, any>, workspaceDir: string, candidateFilename?: string }} params
 */
export function writeManagedEvalChannelCandidate({
  manifest,
  workspaceDir,
  candidateFilename = "eval-channel-candidate.json",
}) {
  const nodeModulesDir = path.join(manifest.cacheDir, "closure", "node_modules");
  const skillsCatalogEntry = path.join(nodeModulesDir, "@zhixing-ai/core/dist/skills/catalog-application.js");
  const outPath = path.join(workspaceDir, candidateFilename);

  const raw = execFileSync(process.execPath, [BUILD_CHANNEL_WORKER_FILE], {
    cwd: workspaceDir,
    env: buildCleanTrialEnv({
      ZX_CHANNEL_CAND_JSON: JSON.stringify({ skillsCatalogEntry, outPath, candidateFilename }),
    }),
    encoding: "utf8",
    timeout: 20_000,
    windowsHide: true,
  }).trim();
  return JSON.parse(raw);
}

/**
 * @param {Record<string, any>} params
 */
export function stageZhixingManagedChannelConfig({
  manifest,
  trialHome,
  workspaceDir,
  channelId = "eval-channel",
  accountId = "eval-acct-1",
  endpointUrl,
  apiToken,
  execEnv = null,
}) {
  const isOci = execEnv?.kind === "oci-container";
  const nodeModulesDir = path.join(manifest.cacheDir, "closure", "node_modules");
  const providersEntry = path.join(nodeModulesDir, "@zhixing-ai/providers/dist/index.js");
  const secretsEntry = path.join(nodeModulesDir, "@zhixing-ai/secrets/dist/index.js");
  const terminalNativeDir = path.join(
    path.dirname(manifest.cliEntryPath),
    "terminal",
    `${process.platform}-${process.arch}`,
  );
  const foregroundNodePath =
    !isOci && fs.existsSync(terminalNativeDir) ? path.join(terminalNativeDir, "foreground.node") : null;

  const mappedTrialHome = isOci ? execEnv.mapPathToTarget(trialHome) : trialHome;
  const mappedConfigPath = isOci ? `${mappedTrialHome}/config.jsonc` : path.join(trialHome, "config.jsonc");

  const payload = {
    trialHome: mappedTrialHome,
    configPath: mappedConfigPath,
    providersEntry: isOci ? execEnv.mapPathToTarget(providersEntry) : providersEntry,
    secretsEntry: isOci ? execEnv.mapPathToTarget(secretsEntry) : secretsEntry,
    foregroundNodePath: foregroundNodePath && fs.existsSync(foregroundNodePath) ? foregroundNodePath : null,
    channelId,
    entry: { type: "eval-channel" },
    creds: { accountId, endpointUrl, apiToken },
  };

  runWorkerScript({
    workerFilePath: STAGE_CHANNEL_WORKER_FILE,
    cwd: workspaceDir,
    envPayloadKey: "ZX_STAGE_CHAN_JSON",
    envPayloadJson: JSON.stringify(payload),
    trialHome: mappedTrialHome,
    configPath: mappedConfigPath,
    execEnv,
    timeoutMs: 25_000,
  });
}

/**
 * @param {Record<string, any>} params
 */
export async function startZhixingForegroundHost({
  manifest,
  trialHome,
  workspaceDir,
  ledger = null,
  attemptId = null,
  clientId = null,
  execEnv = null,
}) {
  const isOci = execEnv?.kind === "oci-container";
  const env = buildCleanTrialEnv(
    {
      ZHIXING_HOME: trialHome,
      ZHIXING_CONFIG_PATH: path.join(trialHome, "config.jsonc"),
    },
    path.join(trialHome, "tmp"),
  );

  const pidPath = path.join(trialHome, "server.pid");
  const portPath = path.join(trialHome, "server.port");
  const tokenPath = path.join(trialHome, "server.token");
  let previousStartedAt = null;
  if (fs.existsSync(pidPath)) {
    try {
      previousStartedAt = JSON.parse(fs.readFileSync(pidPath, "utf8"))?.startedAt ?? null;
    } catch {
      // Ignore stale server.pid parse error.
    }
  }

  const child = isOci
    ? execEnv.spawnProcess(process.execPath, [manifest.cliEntryPath, "serve"], {
        cwd: workspaceDir,
        stdio: ["ignore", "pipe", "pipe"],
        containerEnv: {
          ZHIXING_HOME: execEnv.mapPathToTarget(trialHome),
          ZHIXING_CONFIG_PATH: `${execEnv.mapPathToTarget(trialHome)}/config.jsonc`,
        },
      })
    : spawn(process.execPath, [manifest.cliEntryPath, "serve"], {
        cwd: workspaceDir,
        env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

  let stderrBuf = "";
  let stdoutBuf = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (/** @type {string} */ d) => {
    stdoutBuf += d;
  });
  child.stderr?.on("data", (/** @type {string} */ d) => {
    stderrBuf += d;
  });

  const pid = child.pid ?? 0;
  const birth = pid ? getProcessBirthIdentity(pid) : null;
  if (ledger && attemptId) {
    ledger.recordHostBinding(attemptId, {
      hostPid: pid || null,
      hostProcBirth: birth,
      ...(isOci && execEnv.containerId ? { containerId: execEnv.containerId } : {}),
    });
    ledger.registerResource({
      ownershipId: `zx-host-${attemptId}-${randomUUID().slice(0, 6)}`,
      attemptId,
      resourceKind: isOci ? "zhixing_oci_container_host" : "zhixing_foreground_host",
      resourceLocator: isOci ? `container:${execEnv.containerId}:pid:${pid}` : `pid:${pid}`,
      birthIdentity: birth,
    });
  }

  const deadline = Date.now() + 60_000;
  let port = 0;
  let token = "";
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`zhixing serve exited prematurely (code=${child.exitCode}): ${stderrBuf || stdoutBuf}`);
    }
    if (fs.existsSync(pidPath) && fs.existsSync(portPath) && fs.existsSync(tokenPath)) {
      try {
        const pidMeta = JSON.parse(fs.readFileSync(pidPath, "utf8"));
        const pText = fs.readFileSync(portPath, "utf8").trim();
        const tText = fs.readFileSync(tokenPath, "utf8").trim();
        const freshInstance = isOci
          ? Boolean(pidMeta?.startedAt && pidMeta.startedAt !== previousStartedAt)
          : Number(pidMeta?.pid) === pid;
        if (freshInstance && Number(pText) > 0 && Number(pidMeta?.port) === Number(pText) && tText.length > 0) {
          port = Number(pText);
          token = tText;
          break;
        }
      } catch {
        // Wait for atomic file writes to settle.
      }
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  if (!port || !token) {
    try {
      child.kill();
    } catch {
      // Ignore kill error on startup timeout.
    }
    throw new Error(`Timed out waiting for zhixing serve port/token in ${trialHome}: ${stderrBuf}`);
  }

  if (ledger && attemptId) {
    ledger.recordHostBinding(attemptId, { hostPort: port });
  }

  const effectiveClientId = clientId ?? (attemptId ? `zhixing-eval:${attemptId}` : `zhixing-eval:${randomUUID()}`);
  const rpc = isOci
    ? await connectOciLoopbackRpc({ execEnv, port, token, clientId: effectiveClientId })
    : await connectLoopbackRpc({ port, token, clientId: effectiveClientId });

  return {
    child,
    pid,
    birth,
    port,
    rpc,
    env,
    execEnv,
    executionLocation: isOci ? `oci-container:${execEnv.containerId}` : "windows-native",
    /**
     * @param {string} sceneName
     * @param {string} [targetWorkspaceDir]
     */
    createWorkspaceScene(sceneName, targetWorkspaceDir = workspaceDir) {
      const out = isOci
        ? execEnv
            .execProcessSync(
              process.execPath,
              [manifest.cliEntryPath, "workspace", "create-scene", sceneName, execEnv.mapPathToTarget(targetWorkspaceDir)],
              {
                cwd: targetWorkspaceDir,
                timeout: 25_000,
                containerEnv: {
                  ZHIXING_HOME: execEnv.mapPathToTarget(trialHome),
                  ZHIXING_CONFIG_PATH: `${execEnv.mapPathToTarget(trialHome)}/config.jsonc`,
                },
              },
            )
            .trim()
        : execFileSync(
            process.execPath,
            [manifest.cliEntryPath, "workspace", "create-scene", sceneName, path.resolve(targetWorkspaceDir)],
            { cwd: targetWorkspaceDir, env, encoding: "utf8", timeout: 25_000, windowsHide: true },
          ).trim();
      const jsonStart = out.indexOf("{");
      if (jsonStart === -1) throw new Error(`Unexpected workspace create-scene output: ${out}`);
      return JSON.parse(out.slice(jsonStart));
    },
    /**
     * @param {{ channelId?: string, apiToken: string, payload: Record<string, any> }} req
     */
    async postChannelWebhook({ channelId = "eval-channel", apiToken, payload }) {
      const webhookUrl = `http://127.0.0.1:${port}/channels/${encodeURIComponent(channelId)}/webhook`;
      if (isOci && execEnv?.httpRequestLoopback) {
        const res = await execEnv.httpRequestLoopback({
          url: webhookUrl,
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-eval-channel-token": apiToken,
          },
          body: JSON.stringify(payload),
          timeoutMs: 15_000,
        });
        return { status: res.status, body: await res.text() };
      }
      const res = await fetch(webhookUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-eval-channel-token": apiToken,
        },
        body: JSON.stringify(payload),
      });
      return { status: res.status, body: await res.text() };
    },
    async shutdown() {
      try {
        await rpc.call("server.shutdown", { requestId: `shutdown-${randomUUID()}` }, 10_000);
      } catch {
        // Ignore shutdown RPC error if already closing.
      }
      rpc.close();
      await new Promise((resolve) => {
        if (child.exitCode !== null) {
          resolve(undefined);
          return;
        }
        const t = setTimeout(() => {
          if (!isOci && birth && pid) {
            terminateOwnedProcessVerified(pid, birth);
          } else {
            try {
              child.kill();
            } catch {
              // Ignore kill error.
            }
          }
          resolve(undefined);
        }, 15_000);
        child.once("exit", () => {
          clearTimeout(t);
          resolve(undefined);
        });
      });
    },
  };
}

/**
 * @param {Record<string, any>} params
 */
export async function runZhixingTurn({
  host,
  conversationId,
  promptText,
  ledger = null,
  attemptId = null,
  clientTurnIdOverride = null,
  turnIndex = null,
  stageName = null,
  onConfirmationPending = null,
  timeoutMs = 90_000,
}) {
  const clientTurnId = clientTurnIdOverride ?? `turn-${randomUUID()}`;
  if (ledger && attemptId) {
    ledger.recordDispatchIntent(attemptId, {
      nativeSessionId: conversationId,
      clientTurnId,
      turnIndex,
      stageName,
    });
  }

  let assistantText = "";
  /** @type {any[]} */
  const toolCallsObserved = [];
  /** @type {any[]} */
  const confirmationsHandled = [];
  /** @type {any} */
  let completePayload = null;
  /** @type {(v: any) => void} */
  let resolveComplete = () => {};
  /** @type {(e: any) => void} */
  let rejectComplete = () => {};
  const completePromise = new Promise((res, rej) => {
    resolveComplete = res;
    rejectComplete = rej;
  });

  const unsub = host.rpc.onNotification(async (/** @type {any} */ msg) => {
    try {
      if (msg.method === "session.delta" && msg.params?.conversationId === conversationId) {
        const d = msg.params.delta;
        if (d?.type === "text_delta" && typeof d.text === "string") {
          assistantText += d.text;
        } else if (d?.type === "assistant_message" && Array.isArray(d.message?.content)) {
          const msgText = d.message.content
            .filter((/** @type {any} */ b) => b?.type === "text" && typeof b.text === "string")
            .map((/** @type {any} */ b) => b.text)
            .join("");
          if (msgText && !assistantText) assistantText = msgText;
        } else if (d?.type === "tool_call" || d?.type === "tool_start") {
          toolCallsObserved.push(d);
        }
      } else if (msg.method === "session.process" && msg.params?.conversationId === conversationId) {
        const d = msg.params.payload?.kind === "yield" ? msg.params.payload.delta : null;
        if (d?.type === "text_delta" && typeof d.text === "string" && !assistantText) {
          assistantText += d.text;
        }
      } else if (msg.method === "confirmation.pending") {
        const item = msg.params;
        if (onConfirmationPending) {
          const policyRes = await onConfirmationPending(item);
          const resolveReply = await host.rpc.call("confirmation.resolve", {
            conversationId,
            requestId: item.requestId,
            decision: policyRes.decision,
          });
          if (typeof policyRes.onResolved === "function") {
            policyRes.onResolved(resolveReply);
          }
          confirmationsHandled.push({
            requestId: item.requestId,
            tool: item.tool,
            hasFullToolInput: Boolean(item.request?.toolInput),
            decision: policyRes.decision,
            resolveReply,
          });
        }
      } else if (msg.method === "session.complete" && msg.params?.conversationId === conversationId) {
        completePayload = msg.params;
        resolveComplete(msg.params);
      } else if (msg.method === "session.error" && msg.params?.conversationId === conversationId) {
        rejectComplete(
          new Error(`session.error on ${conversationId}: ${msg.params?.error?.message ?? JSON.stringify(msg.params)}`),
        );
      }
    } catch (err) {
      rejectComplete(err);
    }
  });

  try {
    await host.rpc.call("session.subscribe", { conversationId });
    const sendRes = await host.rpc.call("session.send", {
      conversationId,
      text: promptText,
      turnId: clientTurnId,
    });
    if (ledger && attemptId) {
      ledger.recordAdmitted(attemptId, {
        serverTurnId: sendRes?.turnId ?? clientTurnId,
        serverRunId: sendRes?.runId ?? null,
        turnIndex,
      });
    }

    await raceWithCleanupTimer(
      completePromise,
      timeoutMs,
      `Turn timeout (${timeoutMs}ms) on ${conversationId}`,
    );

    const msgBlocksText = Array.isArray(completePayload?.result?.message?.content)
      ? completePayload.result.message.content
          .filter((/** @type {any} */ b) => b?.type === "text" && typeof b.text === "string")
          .map((/** @type {any} */ b) => b.text)
          .join("")
      : typeof completePayload?.result?.message?.content === "string"
        ? completePayload.result.message.content
        : "";
    const finalReplyText =
      msgBlocksText ||
      completePayload?.result?.finalText ||
      completePayload?.result?.text ||
      assistantText;

    return {
      conversationId,
      clientTurnId,
      assistantText: finalReplyText || assistantText,
      toolCallsObserved,
      confirmationsHandled,
      completePayload,
    };
  } finally {
    unsub();
  }
}

/**
 * @param {Record<string, any>} pendingParams
 */
export function extractCanonicalMcpIntent(pendingParams) {
  const toolName = String(pendingParams.tool || pendingParams.request?.toolName || "");
  const input = pendingParams.request?.toolInput ?? {};
  const base = parseCanonicalMcpToolIntent(toolName, input);
  return {
    ...base,
    hasFullToolInput: Boolean(pendingParams.request?.toolInput),
  };
}

/**
 * @param {Record<string, any>} params
 */
export async function inspectZhixingDurableTurn({
  manifest,
  trialHome,
  workspaceDir,
  attemptId,
  conversationId,
  clientTurnId,
  expectedRunId = null,
  execEnv = null,
  hostOverride = null,
}) {
  if (!conversationId || !clientTurnId || !fs.existsSync(trialHome)) {
    return {
      reachable: false,
      historyReadOk: false,
      receipt: { status: "unknown" },
      matchedRunId: null,
      stillInFlight: false,
      neverAdmittedConfirmed: false,
      hasCompletedAssistantReply: false,
      assistantText: "",
    };
  }
  let host = hostOverride;
  const ownsHost = !hostOverride;
  try {
    if (!host) {
      host = await startZhixingForegroundHost({
        manifest,
        trialHome,
        workspaceDir,
        clientId: `zhixing-eval:${attemptId}`,
        execEnv,
      });
    }
    const receipt = await host.rpc.call("session.inputReceipt", {
      conversationId,
      turnId: clientTurnId,
    });

    if (receipt?.status === "rejected") {
      return {
        reachable: true,
        historyReadOk: true,
        receipt,
        matchedRunId: null,
        stillInFlight: false,
        neverAdmittedConfirmed: true,
        hasCompletedAssistantReply: false,
        assistantText: "",
      };
    }

    let history = null;
    let historyReadOk = false;
    let historyError = null;
    try {
      history = await host.rpc.call("session.history", {
        conversationId,
        limit: 50,
      });
      historyReadOk = Boolean(history && typeof history === "object");
    } catch (hErr) {
      historyReadOk = false;
      historyError = hErr instanceof Error ? hErr.message : String(hErr);
    }

    if (!historyReadOk) {
      return {
        reachable: true,
        historyReadOk: false,
        historyError,
        receipt,
        matchedRunId: null,
        stillInFlight: true,
        neverAdmittedConfirmed: false,
        hasCompletedAssistantReply: false,
        assistantText: "",
      };
    }

    const targetRunId = receipt?.runId || expectedRunId || null;
    const runs = Array.isArray(history?.runs) ? history.runs : [];
    const outsideInputs = Array.isArray(history?.inputsOutsideHistory) ? history.inputsOutsideHistory : [];
    const interruptible = Array.isArray(history?.interruptibleRuns) ? history.interruptibleRuns : [];

    const stillInFlight = Boolean(
      targetRunId &&
        (outsideInputs.some((/** @type {any} */ x) => x?.runId === targetRunId && x?.disposition !== "stopped") ||
          interruptible.some((/** @type {any} */ x) => x?.runId === targetRunId)),
    );

    const matchedRun = targetRunId
      ? runs.find((/** @type {any} */ item) => item?.record?.runId === targetRunId) ?? null
      : null;

    let assistantText = "";
    let lastRole = null;
    if (matchedRun && Array.isArray(matchedRun.record?.messages)) {
      for (const m of matchedRun.record.messages) {
        const role = m?.role ?? null;
        if (role) lastRole = role;
        if (role === "assistant") {
          const content = m?.content;
          if (typeof content === "string") assistantText = content;
          else if (Array.isArray(content)) {
            const joined = content
              .filter((/** @type {any} */ b) => b?.type === "text" && typeof b.text === "string")
              .map((/** @type {any} */ b) => b.text)
              .join("");
            if (joined) assistantText = joined;
          }
        }
      }
    }

    const settledDirectText =
      receipt?.status === "settled" && typeof receipt?.result?.message === "string" ? receipt.result.message : "";

    const resolvedText = assistantText || settledDirectText;
    const hasCompletedAssistantReply = Boolean(
      targetRunId &&
        (receipt?.status === "accepted" || receipt?.status === "settled") &&
        matchedRun &&
        !stillInFlight &&
        lastRole === "assistant" &&
        resolvedText.length > 0,
    );

    const completedRunCount = runs.filter(
      (/** @type {any} */ item) =>
        Array.isArray(item?.record?.messages) && item.record.messages.some((/** @type {any} */ m) => m?.role === "assistant"),
    ).length;

    return {
      reachable: true,
      historyReadOk: true,
      receipt,
      matchedRunId: matchedRun ? targetRunId : null,
      completedRunCount,
      stillInFlight,
      neverAdmittedConfirmed: false,
      hasCompletedAssistantReply,
      assistantText: resolvedText,
    };
  } catch (err) {
    return {
      reachable: false,
      historyReadOk: false,
      error: err instanceof Error ? err.message : String(err),
      receipt: { status: "unknown" },
      matchedRunId: null,
      stillInFlight: false,
      neverAdmittedConfirmed: false,
      hasCompletedAssistantReply: false,
      assistantText: "",
    };
  } finally {
    if (ownsHost && host) await host.shutdown().catch(() => {});
  }
}
