import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { buildCleanTrialEnv } from "../../platform/execution-env.mjs";
import { sha256Normalized } from "../../storage/canonical.mjs";
import {
  detectInstalledCliVersion,
  raceWithCleanupTimer,
  resolveBinaryPath,
  spawnCliProcess,
  terminateAdapterChildProcess,
} from "../shared/cli-runtime.mjs";
import { runCodexDeepDoctorProbe } from "./doctor-probe.mjs";

export const CODEX_ADAPTER_MANIFEST = Object.freeze({
  agentId: "codex",
  baselineVersion: "0.149.0",
  interfaceMode: "server_callback",
  supportedTracks: ["aligned-harness", "product-default", "constrained-product"],
  forbiddenFlagsAlignedHarness: ["--dangerously-bypass-approvals-and-sandbox", "--full-auto"],
});

/**
 * Run `Codex CLI` single-turn `codex exec --json --ephemeral` (`F-01`) with isolated `CODEX_HOME`.
 * @param {Record<string, any>} opts
 */
export async function runCodexExecTrial({
  trialHome,
  workspaceDir,
  brokerEndpoint,
  trialToken,
  modelId = "eval-stub-v1",
  promptText,
  codexBinOverride = null,
  timeoutMs = 45_000,
}) {
  const bin = codexBinOverride ?? resolveBinaryPath("codex");
  if (!bin) return { unmeasurable: "unmeasurable: codex-cli-not-installed" };

  const codexHome = path.join(trialHome, "codex-home");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(
    path.join(codexHome, "config.toml"),
    [
      `model = "${modelId}"`,
      `model_provider = "evalbroker"`,
      `approval_policy = "never"`,
      "",
      `[model_providers.evalbroker]`,
      `name = "Eval ModelAuthBroker"`,
      `base_url = "${brokerEndpoint}/v1"`,
      `env_key = "EVAL_CODEX_BROKER_TOKEN"`,
      `wire_api = "responses"`,
      "",
    ].join("\n"),
    "utf8",
  );

  const env = buildCleanTrialEnv(
    {
      CODEX_HOME: codexHome,
      EVAL_CODEX_BROKER_TOKEN: trialToken,
      HOME: trialHome,
      USERPROFILE: trialHome,
    },
    path.join(trialHome, "tmp"),
  );

  const args = [
    "exec",
    "--json",
    "--ephemeral",
    "-s",
    "workspace-write",
    "-C",
    workspaceDir,
    "--skip-git-repo-check",
    promptText,
  ];

  const child = spawnCliProcess(bin, args, {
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
      if (ev.type === "item.completed" && ev.item?.type === "agent_message" && typeof ev.item.text === "string") {
        assistantText += ev.item.text;
      }
    } catch {
      // Ignore non-JSON log lines.
    }
  });

  const exitOutcome = await new Promise((resolve) => {
    const timer = setTimeout(async () => {
      await terminateAdapterChildProcess(child);
      resolve({ timedOut: true, exitCode: null });
    }, timeoutMs);
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve({ timedOut: false, exitCode: code });
    });
  });

  try {
    rl.close();
  } catch {
    // Ignore readline close error.
  }

  if (stderrText.includes('CreateProcess { message: "Rejected(')) {
    return {
      unmeasurable: "unmeasurable: codex-nested-windows-sandbox-rejected-without-dockerd",
      stderrText,
      exitOutcome,
    };
  }

  if (events.length === 0 && exitOutcome.exitCode !== 0) {
    return {
      unmeasurable: `unmeasurable: codex-protocol-or-sandbox-unavailable (${stderrText.slice(0, 180).trim()})`,
      stderrText,
      exitOutcome,
    };
  }

  return {
    events,
    assistantText,
    sessionNormallyCompleted: exitOutcome.exitCode === 0 && !exitOutcome.timedOut,
    stderrText,
    exitOutcome,
  };
}

/**
 * Inspect Codex CLI durable rollout JSONL inside isolated `<trialHome>/codex-home/sessions` for `resume` reconciliation.
 * @param {Record<string, any>} params
 */
export function inspectCodexDurableSession({
  trialHome,
  threadId,
  expectedClientTurnId = null,
  expectedServerTurnId = null,
  expectedTurnCount = null,
  turnDispatches = null,
}) {
  if (!trialHome || !threadId) {
    return {
      found: false,
      historyReadOk: false,
      hasCompletedResult: false,
      currentStageCompleted: false,
      completedTurnCount: 0,
      assistantText: "",
      userTurnCount: 0,
    };
  }
  const sessionsRoot = path.join(trialHome, "codex-home", "sessions");
  if (!fs.existsSync(sessionsRoot)) {
    return {
      found: false,
      historyReadOk: true,
      hasCompletedResult: false,
      currentStageCompleted: false,
      completedTurnCount: 0,
      assistantText: "",
      userTurnCount: 0,
    };
  }
  const stack = [sessionsRoot];
  let rolloutPath = null;
  while (stack.length > 0) {
    const dir = /** @type {string} */ (stack.pop());
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (ent.isFile() && ent.name.endsWith(".jsonl") && ent.name.includes(threadId)) {
        rolloutPath = full;
        break;
      }
    }
    if (rolloutPath) break;
  }
  if (!rolloutPath) {
    return {
      found: false,
      historyReadOk: true,
      hasCompletedResult: false,
      currentStageCompleted: false,
      completedTurnCount: 0,
      assistantText: "",
      userTurnCount: 0,
    };
  }
  let rawContent;
  try {
    rawContent = fs.readFileSync(rolloutPath, "utf8");
  } catch {
    return {
      found: true,
      historyReadOk: false,
      rolloutPath,
      hasCompletedResult: false,
      currentStageCompleted: false,
      completedTurnCount: 0,
      assistantText: "",
      userTurnCount: 0,
    };
  }

  /** @type {string[]} */
  const userMessages = [];
  /** @type {Array<{ turnId: string | null, userMessage: string, assistantText: string, error: any }>} */
  const completedTurns = [];
  let inFlightTurnId = null;
  let currentTurnId = null;
  let currentUserMsg = "";
  let currentAssistantText = "";
  /** @type {any} */
  let lastCompletedTurn = null;
  let lastAssistantText = "";

  for (const line of rawContent.split(/\r?\n/).filter(Boolean)) {
    try {
      const rec = JSON.parse(line);
      if (rec.type === "event_msg" && rec.payload) {
        if (rec.payload.type === "task_started") {
          inFlightTurnId = rec.payload.turn_id ?? "started";
          currentTurnId = inFlightTurnId;
          currentAssistantText = "";
          lastCompletedTurn = null;
        } else if (rec.payload.type === "user_message" && typeof rec.payload.message === "string") {
          currentUserMsg = rec.payload.message;
          userMessages.push(currentUserMsg);
          lastAssistantText = "";
        } else if (rec.payload.type === "task_complete") {
          const doneTurnId = rec.payload.turn_id ?? currentTurnId;
          if (typeof rec.payload.last_agent_message === "string" && rec.payload.last_agent_message) {
            currentAssistantText = rec.payload.last_agent_message;
            lastAssistantText = currentAssistantText;
          }
          completedTurns.push({
            turnId: doneTurnId,
            userMessage: currentUserMsg,
            assistantText: currentAssistantText,
            error: rec.payload.error ?? null,
          });
          inFlightTurnId = null;
          lastCompletedTurn = rec.payload;
        }
      } else if (rec.type === "response_item" && rec.payload?.type === "message" && rec.payload?.role === "assistant") {
        for (const c of rec.payload.content ?? []) {
          if (typeof c?.text === "string" && c.text) {
            currentAssistantText = c.text;
            lastAssistantText = c.text;
          }
        }
      }
    } catch {
      // Skip malformed partial JSONL line.
    }
  }

  let allPairsMatched = false;
  if (Array.isArray(turnDispatches) && turnDispatches.length > 0) {
    allPairsMatched =
      !inFlightTurnId &&
      completedTurns.length === turnDispatches.length &&
      turnDispatches.every((d, idx) => {
        const ct = completedTurns[idx];
        if (!ct || ct.error || !ct.assistantText) return false;
        const shaPrefix =
          typeof d.client_turn_id === "string" && d.client_turn_id.includes(":")
            ? d.client_turn_id.split(":").pop()
            : null;
        if (shaPrefix && sha256Normalized(ct.userMessage).slice(0, 16) !== shaPrefix) return false;
        if (d.server_turn_id && ct.turnId !== d.server_turn_id) return false;
        return true;
      });
  } else {
    const expectedPromptShaPrefix =
      typeof expectedClientTurnId === "string" && expectedClientTurnId.includes(":")
        ? expectedClientTurnId.split(":").pop()
        : null;
    const lastUserMsg = userMessages[userMessages.length - 1] ?? "";
    const promptDigestMatches = !expectedPromptShaPrefix || sha256Normalized(lastUserMsg).slice(0, 16) === expectedPromptShaPrefix;
    const serverTurnMatches = !expectedServerTurnId || lastCompletedTurn?.turn_id === expectedServerTurnId;
    allPairsMatched =
      !inFlightTurnId &&
      completedTurns.length === userMessages.length &&
      completedTurns.length >= 1 &&
      Boolean(lastCompletedTurn && !lastCompletedTurn.error) &&
      promptDigestMatches &&
      serverTurnMatches &&
      lastAssistantText.length > 0;
  }

  const targetTurnCount = expectedTurnCount ?? (Array.isArray(turnDispatches) && turnDispatches.length > 0 ? turnDispatches.length : 1);

  return {
    found: true,
    historyReadOk: true,
    rolloutPath,
    userTurnCount: userMessages.length,
    completedTurnCount: completedTurns.length,
    inFlightTurnId,
    currentStageCompleted: allPairsMatched,
    hasCompletedResult: allPairsMatched && completedTurns.length === targetTurnCount,
    assistantText: lastAssistantText,
  };
}

/**
 * Open a stateful `codex app-server --listen stdio://` connection supporting step-by-step `runTurn` calls
 * with leak-free timeout racing (`raceWithCleanupTimer`).
 * @param {Record<string, any>} opts
 */
async function openCodexAppServerConnection({
  trialHome,
  workspaceDir,
  brokerEndpoint,
  trialToken,
  modelId = "eval-stub-v1",
  mcpTwinBridgePath = null,
  mcpRelayUrl = null,
  mcpRelaySecret = null,
  resumeThreadId = null,
  codexBinOverride = null,
  execEnv = null,
  timeoutMs = 45_000,
}) {
  const isOci = execEnv?.kind === "oci-container";
  const bin = codexBinOverride ?? (isOci ? "codex" : resolveBinaryPath("codex"));
  if (!bin) {
    return { unmeasurable: "unmeasurable: codex-cli-not-installed" };
  }

  const codexHome = path.join(trialHome, "codex-home");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  const effectiveBroker = isOci ? execEnv.targetBrokerEndpoint : brokerEndpoint;
  const effectiveRelay = isOci ? execEnv.targetMcpRelayUrl : mcpRelayUrl;
  const targetBridge = mcpTwinBridgePath
    ? isOci
      ? execEnv.mapPathToTarget(mcpTwinBridgePath)
      : path.resolve(mcpTwinBridgePath)
    : null;

  const tomlLines = [
    `model = "${modelId}"`,
    `model_provider = "evalbroker"`,
    `approval_policy = "on-request"`,
    "",
    `[model_providers.evalbroker]`,
    `name = "Eval ModelAuthBroker"`,
    `base_url = "${effectiveBroker.replace(/\/$/, "")}/v1"`,
    `env_key = "EVAL_CODEX_BROKER_TOKEN"`,
    `wire_api = "responses"`,
    "",
  ];
  if (targetBridge && effectiveRelay && mcpRelaySecret) {
    tomlLines.push(
      `[mcp_servers.twin]`,
      `command = ${JSON.stringify(isOci ? "node" : process.execPath)}`,
      `args = [${JSON.stringify(targetBridge)}]`,
      `env = { EVAL_TWIN_RELAY_URL = ${JSON.stringify(effectiveRelay)}, EVAL_TWIN_RELAY_SECRET = ${JSON.stringify(mcpRelaySecret)}, EVAL_TRIAL_SESSION_ID = "codex-app-mcp" }`,
      "",
    );
  }
  fs.writeFileSync(path.join(codexHome, "config.toml"), tomlLines.join("\n"), "utf8");

  const envVars = {
    CODEX_HOME: isOci ? execEnv.mapPathToTarget(codexHome) : codexHome,
    EVAL_CODEX_BROKER_TOKEN: trialToken,
    HOME: isOci ? execEnv.targetHomeDir : trialHome,
    USERPROFILE: trialHome,
  };
  const env = buildCleanTrialEnv(envVars, path.join(trialHome, "tmp"));

  const child = isOci
    ? execEnv.spawnProcess(bin, ["app-server", "--listen", "stdio://"], {
        cwd: workspaceDir,
        stdio: ["pipe", "pipe", "pipe"],
        containerEnv: envVars,
      })
    : spawnCliProcess(bin, ["app-server", "--listen", "stdio://"], {
        cwd: workspaceDir,
        env,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });

  let stderrText = "";
  /** @type {Error | null} */
  let spawnErr = null;
  child.on?.("error", (/** @type {Error} */ err) => {
    spawnErr = err;
  });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (/** @type {string} */ d) => {
    stderrText += d;
  });

  let rpcSeq = 0;
  const pending = new Map();
  /** @type {any[]} */
  const notifications = [];
  /** @type {any[]} */
  const approvalsObserved = [];
  let assistantText = "";
  /** @type {(() => void) | null} */
  let turnDoneResolver = null;
  /** @type {string | null} */
  let turnErrorText = null;
  /** @type {((req: { requestId: any, method: string, params: any }) => Promise<{ allow: boolean }>) | null} */
  let activeApprovalHandler = null;

  const rl = readline.createInterface({ input: /** @type {any} */ (child.stdout), crlfDelay: Infinity });
  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    /** @type {any} */
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (msg.id !== undefined && msg.id !== null && !msg.method && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(`Codex app-server RPC ${msg.error.code}: ${msg.error.message}`));
      else p.resolve(msg.result);
      return;
    }

    if (msg.id !== undefined && msg.method) {
      approvalsObserved.push({ id: msg.id, method: msg.method, params: msg.params });
      let allow = true;
      if (activeApprovalHandler) {
        const res = await activeApprovalHandler({ requestId: msg.id, method: msg.method, params: msg.params });
        allow = Boolean(res?.allow);
      }
      const replyResult =
        msg.method === "item/permissions/requestApproval"
          ? { permissions: allow ? (msg.params?.permissions ?? {}) : {} }
          : { decision: allow ? "accept" : "decline" };
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: replyResult })}\n`);
      }
      return;
    }

    if (msg.method) {
      notifications.push(msg);
      if (msg.method === "item/agentMessage/delta" && typeof msg.params?.delta === "string") {
        assistantText += msg.params.delta;
      } else if (
        msg.method === "item/completed" &&
        msg.params?.item?.type === "agentMessage" &&
        typeof msg.params.item.text === "string"
      ) {
        assistantText = msg.params.item.text;
      } else if (msg.method === "error" || msg.method === "turn/failed") {
        turnErrorText = JSON.stringify(msg.params ?? {});
        if (turnDoneResolver) {
          const r = turnDoneResolver;
          turnDoneResolver = null;
          r();
        }
      } else if (msg.method === "turn/completed") {
        if (turnDoneResolver) {
          const r = turnDoneResolver;
          turnDoneResolver = null;
          r();
        }
      }
    }
  });

  /**
   * @param {string} method
   * @param {Record<string, any>} [params]
   * @param {number} [callTimeoutMs]
   */
  const callRpc = (method, params = {}, callTimeoutMs = 15_000) =>
    new Promise((resolve, reject) => {
      const id = ++rpcSeq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Codex app-server timeout on ${method}`));
      }, callTimeoutMs);
      pending.set(id, { resolve, reject, timer });
      child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  const closeConnection = async () => {
    for (const [, p] of pending) {
      clearTimeout(p.timer);
    }
    pending.clear();
    try {
      rl.close();
    } catch {}
    try {
      child.stdin?.end();
    } catch {}
    try {
      child.stdout?.destroy();
    } catch {}
    try {
      child.stderr?.destroy();
    } catch {}
    await terminateAdapterChildProcess(child, { isOci });
  };

  try {
    await callRpc("initialize", { clientInfo: { name: "zhixing-eval", version: "0.1.0" } });
    child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} })}\n`);

    const targetCwd = isOci ? execEnv.targetWorkspaceDir : path.resolve(workspaceDir);
    const threadRes = resumeThreadId
      ? await callRpc("thread/resume", {
          threadId: resumeThreadId,
          cwd: targetCwd,
          model: modelId,
          modelProvider: "evalbroker",
          approvalPolicy: "on-request",
        })
      : await callRpc("thread/start", {
          cwd: targetCwd,
          model: modelId,
          modelProvider: "evalbroker",
          approvalPolicy: "on-request",
          ephemeral: false,
        });
    const threadId = threadRes?.thread?.id ?? threadRes?.threadId ?? resumeThreadId ?? null;
    const rolloutPath = threadRes?.thread?.path ?? null;

    return {
      unmeasurable: /** @type {null} */ (null),
      threadId: threadId ? String(threadId) : null,
      rolloutPath,
      notifications,
      approvalsObserved,
      getStderrText: () => stderrText,
      /**
       * @param {{
       *   promptText: string,
       *   onBeforeTurnStart?: () => Promise<void>,
       *   onTurnAdmitted?: (serverTurnId: string | null) => Promise<void>,
       *   onApprovalRequest?: ((req: { requestId: unknown, method: string, params: Record<string, any> }) => Promise<{ allow: boolean }>) | null,
       *   turnTimeoutMs?: number
       * }} turnOpts
       */
      async executeSingleTurn({
        promptText,
        onBeforeTurnStart,
        onTurnAdmitted,
        onApprovalRequest = null,
        turnTimeoutMs = timeoutMs,
      }) {
        if (spawnErr) throw spawnErr;
        assistantText = "";
        turnErrorText = null;
        activeApprovalHandler = onApprovalRequest;
        if (onBeforeTurnStart) await onBeforeTurnStart();
        const donePromise = new Promise((res) => {
          turnDoneResolver = () => res(undefined);
        });
        const turnStartRes = await callRpc("turn/start", {
          threadId,
          cwd: targetCwd,
          input: [{ type: "text", text: promptText }],
        });
        const serverTurnId = turnStartRes?.turn?.id ?? turnStartRes?.turnId ?? null;
        if (onTurnAdmitted) await onTurnAdmitted(serverTurnId);
        await raceWithCleanupTimer(donePromise, turnTimeoutMs, "turn/completed timeout");
        const observedTurnError = /** @type {string | null} */ (turnErrorText);
        if (observedTurnError?.includes("Rejected(")) {
          return {
            sessionNormallyCompleted: false,
            terminationReason: "codex-nested-windows-sandbox-rejected-after-dispatch",
            assistantText,
            serverTurnId,
          };
        }
        return {
          sessionNormallyCompleted: !observedTurnError,
          terminationReason: observedTurnError ? `codex_turn_error:${observedTurnError.slice(0, 180)}` : null,
          assistantText,
          serverTurnId,
        };
      },
      close: closeConnection,
    };
  } catch (err) {
    const combined = `${stderrText}\n${err instanceof Error ? err.message : String(err)}`;
    await closeConnection();
    if (combined.includes("Rejected(") || combined.includes("CreateProcess")) {
      return {
        unmeasurable: "unmeasurable: codex-nested-windows-sandbox-rejected-without-dockerd",
        threadId: /** @type {string | null} */ (null),
        rolloutPath: /** @type {string | null} */ (null),
        notifications: [],
        approvalsObserved: [],
        getStderrText: () => combined,
        executeSingleTurn: null,
        close: closeConnection,
        stderrText: combined,
      };
    }
    return {
      unmeasurable: `unmeasurable: codex-app-server-protocol-or-sandbox-unavailable (${combined.slice(0, 180).trim()})`,
      threadId: /** @type {string | null} */ (null),
      rolloutPath: /** @type {string | null} */ (null),
      notifications: [],
      approvalsObserved: [],
      getStderrText: () => combined,
      executeSingleTurn: null,
      close: closeConnection,
      stderrText: combined,
    };
  }
}

/**
 * Standalone multi-turn `codex app-server` driver preserved for direct contract probes & unit tests.
 * @param {Record<string, any>} opts
 */
export async function runCodexAppServerTrial({
  trialHome,
  workspaceDir,
  brokerEndpoint,
  trialToken,
  modelId = "eval-stub-v1",
  prompts = [],
  mcpTwinBridgePath = null,
  mcpRelayUrl = null,
  mcpRelaySecret = null,
  onApprovalRequest = null,
  onBeforeTurnStart = null,
  onTurnAdmitted = null,
  onBetweenTurns = null,
  resolveNextPrompt = null,
  resumeThreadId = null,
  turnIndexOffset = 0,
  codexBinOverride = null,
  execEnv = null,
  timeoutMs = 45_000,
}) {
  const conn = await openCodexAppServerConnection({
    trialHome,
    workspaceDir,
    brokerEndpoint,
    trialToken,
    modelId,
    mcpTwinBridgePath,
    mcpRelayUrl,
    mcpRelaySecret,
    resumeThreadId,
    codexBinOverride,
    execEnv,
    timeoutMs,
  });
  if (conn.unmeasurable || !conn.executeSingleTurn) {
    return {
      unmeasurable: conn.unmeasurable ?? "unmeasurable: codex-app-server-unavailable",
      threadId: null,
      rolloutPath: null,
      approvalsObserved: [],
      stderrText: conn.stderrText ?? "",
    };
  }
  const executeSingleTurn = conn.executeSingleTurn;

  const promptQueue = [...(Array.isArray(prompts) ? prompts : [prompts])];
  let dispatchedAtLeastOneTurn = false;
  let lastAssistantText = "";
  try {
    for (let turnIdx = 0; turnIdx < promptQueue.length; turnIdx++) {
      const pText = promptQueue[turnIdx];
      if (!pText) continue;
      const logicalTurnIdx = turnIndexOffset + turnIdx;
      const clientTurnId = `turn-${logicalTurnIdx + 1}:${sha256Normalized(pText).slice(0, 16)}`;
      const turnRes = await executeSingleTurn({
        promptText: pText,
        onBeforeTurnStart: async () => {
          if (onBeforeTurnStart) {
            await onBeforeTurnStart({
              threadId: conn.threadId,
              rolloutPath: conn.rolloutPath,
              turnIndex: logicalTurnIdx,
              clientTurnId,
            });
          }
          dispatchedAtLeastOneTurn = true;
        },
        onTurnAdmitted: async (serverTurnId) => {
          if (onTurnAdmitted) {
            await onTurnAdmitted({ threadId: conn.threadId, serverTurnId, turnIndex: logicalTurnIdx });
          }
        },
        onApprovalRequest,
        turnTimeoutMs: timeoutMs,
      });
      lastAssistantText = turnRes.assistantText;
      if (!turnRes.sessionNormallyCompleted) {
        return {
          threadId: conn.threadId,
          rolloutPath: conn.rolloutPath,
          notifications: conn.notifications,
          approvalsObserved: conn.approvalsObserved,
          assistantText: lastAssistantText,
          sessionNormallyCompleted: false,
          terminationReason: turnRes.terminationReason,
          stderrText: conn.getStderrText(),
        };
      }
      if (resolveNextPrompt) {
        const nextPrompt = await resolveNextPrompt({ completedTurnIndex: turnIdx, turnAssistantText: lastAssistantText });
        if (nextPrompt) promptQueue.push(nextPrompt);
      } else if (turnIdx < promptQueue.length - 1 && onBetweenTurns) {
        await onBetweenTurns(turnIdx);
      }
    }
    return {
      threadId: conn.threadId,
      rolloutPath: conn.rolloutPath,
      notifications: conn.notifications,
      approvalsObserved: conn.approvalsObserved,
      assistantText: lastAssistantText,
      sessionNormallyCompleted: true,
      terminationReason: null,
      stderrText: conn.getStderrText(),
    };
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).slice(0, 180);
    if (!dispatchedAtLeastOneTurn) {
      return {
        unmeasurable: `unmeasurable: codex-app-server-protocol-or-sandbox-unavailable (${msg})`,
        threadId: conn.threadId,
        rolloutPath: conn.rolloutPath,
        approvalsObserved: conn.approvalsObserved,
        stderrText: conn.getStderrText(),
      };
    }
    return {
      threadId: conn.threadId,
      rolloutPath: conn.rolloutPath,
      notifications: conn.notifications,
      approvalsObserved: conn.approvalsObserved,
      assistantText: lastAssistantText,
      sessionNormallyCompleted: false,
      terminationReason: `codex_post_dispatch_fault: ${msg}`,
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
 * Polymorphic `AgentAdapter` implementation for Codex CLI (`36b` §三).
 */
export const codexAdapter = defineAgentAdapter({
  id: "codex",
  interfaceMode: "server_callback",
  recoveryMode: "durable_session_inspectable",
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
      trialHome,
      workspaceDir,
      execEnv,
      trialToken,
      modelId,
      mcpTwinBridgePath = null,
      mcpRelayUrl = null,
      mcpRelaySecret = null,
      ledger,
      resumeSessionRef = null,
    } = ctx;

    const conn = await openCodexAppServerConnection({
      trialHome,
      workspaceDir,
      brokerEndpoint: execEnv.targetBrokerEndpoint,
      trialToken,
      modelId,
      mcpTwinBridgePath,
      mcpRelayUrl,
      mcpRelaySecret,
      resumeThreadId: resumeSessionRef,
      execEnv,
    });

    if (conn.unmeasurable || !conn.executeSingleTurn) {
      return {
        nativeSessionId: typeof resumeSessionRef === "string" ? resumeSessionRef : null,
        interfaceMode: /** @type {const} */ ("server_callback"),
        executionLocation: execEnv.kind === "oci-container" ? `oci-container:${execEnv.containerId}` : "windows-native",
        async runTurn() {
          return {
            assistantText: "",
            sessionNormallyCompleted: false,
            unmeasurable: conn.unmeasurable ?? "unmeasurable: codex-app-server-unavailable",
            terminationReason: null,
          };
        },
        async close() {},
      };
    }
    const executeSingleTurn = conn.executeSingleTurn;

    return {
      nativeSessionId: conn.threadId ?? null,
      interfaceMode: /** @type {const} */ ("server_callback"),
      get executionLocation() {
        return execEnv.kind === "oci-container" ? `oci-container:${execEnv.containerId}` : "windows-native";
      },

      /**
       * @param {import("../../contracts/types.js").TurnExecutionRequest} req
       */
      async runTurn(req) {
        try {
          const turnRes = await executeSingleTurn({
            promptText: req.promptText,
            onBeforeTurnStart: async () => {
              ledger.recordDispatchIntent(attemptId, {
                nativeSessionId: conn.threadId,
                clientTurnId: req.clientTurnId,
                turnIndex: req.turnIndex,
                stageName: req.stageName,
              });
            },
            onTurnAdmitted: async (serverTurnId) => {
              ledger.recordAdmitted(attemptId, {
                serverTurnId: serverTurnId || conn.threadId,
                serverRunId: conn.threadId,
                turnIndex: req.turnIndex,
              });
            },
            onApprovalRequest: async ({ requestId, method, params }) => {
              const rawToolName = String(params?.toolName ?? params?.name ?? method ?? "");
              const rawArgs = params?.arguments ?? params?.input ?? params ?? {};
              const dec = await req.onApprovalRequest({
                requestId: String(requestId),
                rawToolName,
                rawArgs,
                deliverySemantics: "callback_return",
              });
              return { allow: Boolean(dec.allow) };
            },
          });
          return {
            assistantText: turnRes.assistantText,
            sessionNormallyCompleted: turnRes.sessionNormallyCompleted,
            terminationReason: turnRes.terminationReason,
            nativeSessionId: conn.threadId,
            serverTurnId: turnRes.serverTurnId ?? conn.threadId,
          };
        } catch (err) {
          const msg = (err instanceof Error ? err.message : String(err)).slice(0, 180);
          return {
            assistantText: "",
            sessionNormallyCompleted: false,
            terminationReason: `codex_post_dispatch_fault: ${msg}`,
            nativeSessionId: conn.threadId,
            serverTurnId: conn.threadId,
          };
        }
      },

      async close() {
        await conn.close();
      },
    };
  },

  async inspectDurableState(ctx) {
    const {
      trialHome,
      nativeSessionId,
      clientTurnId = null,
      serverTurnId = null,
      dispatchedTurnCount = 1,
      turnDispatches = null,
    } = ctx;
    if (!nativeSessionId) {
      return {
        status: /** @type {const} */ ("unknown_or_unreachable"),
        completedTurnCount: 0,
        currentStageCompleted: false,
        hasCompletedResult: false,
        neverAdmittedConfirmed: false,
        assistantText: "",
        nativeSessionId,
      };
    }
    const cxState = inspectCodexDurableSession({
      trialHome,
      threadId: nativeSessionId,
      expectedClientTurnId: clientTurnId,
      expectedServerTurnId: serverTurnId,
      expectedTurnCount: dispatchedTurnCount,
      turnDispatches: Array.isArray(turnDispatches) && turnDispatches.length > 0 ? turnDispatches : null,
    });
    const stageDone = Boolean(cxState.currentStageCompleted);
    return {
      status: stageDone
        ? /** @type {const} */ ("completed_verified")
        : /** @type {const} */ ("in_flight_or_ambiguous"),
      rawStatus: cxState.found ? "rollout_jsonl_found" : "rollout_jsonl_absent",
      completedTurnCount: cxState.completedTurnCount ?? 0,
      currentStageCompleted: stageDone,
      hasCompletedResult: Boolean(cxState.hasCompletedResult),
      neverAdmittedConfirmed: false,
      assistantText: cxState.assistantText ?? "",
      nativeSessionId,
    };
  },

  /**
   * @param {import("../../contracts/types.js").AdapterDoctorContext} [ctx]
   * @returns {Promise<import("../../contracts/types.js").AdapterProbeResult>}
   */
  async probeDoctor(ctx = {}) {
    const ver = await detectInstalledCliVersion("codex");
    if (ctx.deepContractProbes && ctx.probeRoot && ctx.ledger && ctx.broker) {
      const heterogeneousProbe = await runCodexDeepDoctorProbe({
        probeRoot: ctx.probeRoot,
        ledger: /** @type {import("../../storage/ledger.mjs").RunLedger} */ (ctx.ledger),
        broker: /** @type {import("../../providers/model-auth-broker.mjs").ModelAuthBroker} */ (ctx.broker),
        dockerReady: Boolean(ctx.dockerHostStatus?.ready),
        version: ver.version,
        installed: ver.installed,
        runCodexExecTrialFn: runCodexExecTrial,
        runCodexAppServerTrialFn: runCodexAppServerTrial,
      });
      return {
        agentId: "codex",
        measurable: ver.installed,
        probedVersion: ver.version,
        interfaceMode: /** @type {const} */ ("server_callback"),
        recoveryMode: /** @type {const} */ ("durable_session_inspectable"),
        unmeasurableReason: ver.installed ? null : "unmeasurable: codex-cli-not-installed",
        heterogeneousProbe,
      };
    }
    return {
      agentId: "codex",
      measurable: ver.installed,
      probedVersion: ver.version,
      interfaceMode: /** @type {const} */ ("server_callback"),
      recoveryMode: /** @type {const} */ ("durable_session_inspectable"),
      unmeasurableReason: ver.installed ? null : "unmeasurable: codex-cli-not-installed",
    };
  },
});
