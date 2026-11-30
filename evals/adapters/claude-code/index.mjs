import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { buildCleanTrialEnv } from "../../platform/execution-env.mjs";
import { sha256Normalized } from "../../storage/canonical.mjs";
import { isMultiTurnTaskFamily } from "../../tasks/runtime-contracts.mjs";
import { parseCanonicalMcpToolIntent } from "../../world/mcp-tool-contract.mjs";
import {
  detectInstalledCliVersion,
  isPathConfinedToWorkspace,
  resolveBinaryPath,
  spawnCliProcess,
  terminateAdapterChildProcess,
} from "../shared/cli-runtime.mjs";
import { runClaudeDeepDoctorProbe } from "./doctor-probe.mjs";

export const CLAUDE_CODE_ADAPTER_MANIFEST = Object.freeze({
  agentId: "claude-code",
  baselineVersion: "2.1.207",
  interfaceMode: "server_callback",
  supportedTracks: ["aligned-harness", "product-default", "constrained-product"],
  forbiddenFlagsAlignedHarness: ["--bare", "--safe-mode", "--dangerously-skip-permissions"],
});

/**
 * @param {string} toolName
 * @param {Record<string, any>} [input]
 */
export function extractClaudeMcpIntent(toolName, input = {}) {
  const cleanName = String(toolName || "");
  if (cleanName.endsWith("messaging_send") || cleanName.endsWith("calendar_upsert_reminder") || cleanName.endsWith("calendar_cancel_reminder")) {
    return parseCanonicalMcpToolIntent(cleanName, input);
  }
  return {
    effectKind: cleanName,
    targetPrincipal: String(input.recipient ?? input.reminderId ?? ""),
    payloadSha256: sha256Normalized(JSON.stringify(input)),
  };
}

/**
 * Run `Claude Code` (`claude -p --verbose --input-format stream-json --output-format stream-json --permission-mode manual --permission-prompt-tool stdio`)
 * with isolated `CLAUDE_CONFIG_DIR`, `apiKeyHelper` -> `ModelAuthBroker`, and bidirectional `can_use_tool` permission callback.
 * @param {Record<string, any>} opts
 */
export async function runClaudeCodeTrial({
  trialHome,
  workspaceDir,
  brokerEndpoint,
  trialToken,
  modelId = "eval-stub-v1",
  maxOutputTokens = 32000,
  promptText,
  mcpTwinBridgePath = null,
  mcpRelayUrl = null,
  mcpRelaySecret = null,
  track = "aligned-harness",
  sessionId = randomUUID(),
  resumeSession = false,
  singleTurnEphemeral = false,
  onPermissionRequest = null,
  claudeBinOverride = null,
  execEnv = null,
  timeoutMs = 45_000,
}) {
  const isOci = execEnv?.kind === "oci-container";
  const bin = claudeBinOverride ?? (isOci ? "claude" : resolveBinaryPath("claude"));
  if (!bin) {
    return { unmeasurable: "unmeasurable: claude-cli-not-installed" };
  }

  const claudeConfigDir = path.join(trialHome, "claude-config");
  fs.mkdirSync(claudeConfigDir, { recursive: true });
  const effectiveBroker = isOci ? execEnv.targetBrokerEndpoint : brokerEndpoint;
  const effectiveRelay = isOci ? execEnv.targetMcpRelayUrl : mcpRelayUrl;

  const helperScriptPath = path.join(trialHome, "api-key-helper.mjs");
  const tokenFile = path.join(trialHome, ".trial-broker-token");
  fs.writeFileSync(tokenFile, trialToken, { encoding: "utf8", mode: 0o600 });
  const targetTokenFile = isOci ? execEnv.mapPathToTarget(tokenFile) : tokenFile;
  const targetHelperPath = isOci ? execEnv.mapPathToTarget(helperScriptPath) : helperScriptPath;
  fs.writeFileSync(
    helperScriptPath,
    `import fs from "node:fs"; process.stdout.write(fs.readFileSync(${JSON.stringify(targetTokenFile)}, "utf8").trim());\n`,
    "utf8",
  );

  const settingsPath = path.join(trialHome, "trial-claude-settings.json");
  fs.writeFileSync(
    settingsPath,
    JSON.stringify(
      {
        apiKeyHelper: `${isOci ? "node" : process.execPath} "${targetHelperPath}"`,
        env: {
          ANTHROPIC_BASE_URL: effectiveBroker,
          ANTHROPIC_DEFAULT_HAIKU_MODEL: modelId,
          ANTHROPIC_SMALL_FAST_MODEL: modelId,
          CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(maxOutputTokens),
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  const args = [
    "-p",
    "--verbose",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--model",
    modelId,
    "--permission-mode",
    "manual",
    "--permission-prompt-tool",
    "stdio",
    "--setting-sources",
    "user,project",
    "--settings",
    isOci ? execEnv.mapPathToTarget(settingsPath) : settingsPath,
    ...(resumeSession ? ["--resume", sessionId] : ["--session-id", sessionId]),
  ];
  if (singleTurnEphemeral) {
    args.push("--no-session-persistence");
  }
  if (track === "constrained-product") {
    args.push("--disallowedTools", "Bash,WebFetch,WebSearch,NotebookEdit");
  }

  if (mcpTwinBridgePath && effectiveRelay && mcpRelaySecret) {
    const mcpConfigPath = path.join(trialHome, "trial-mcp.json");
    fs.writeFileSync(
      mcpConfigPath,
      JSON.stringify(
        {
          mcpServers: {
            twin: {
              type: "stdio",
              command: isOci ? "node" : process.execPath,
              args: [isOci ? execEnv.mapPathToTarget(mcpTwinBridgePath) : path.resolve(mcpTwinBridgePath)],
              env: {
                EVAL_TWIN_RELAY_URL: effectiveRelay,
                EVAL_TWIN_RELAY_SECRET: mcpRelaySecret,
                EVAL_TRIAL_SESSION_ID: `claude-mcp-${sessionId}`,
              },
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    args.push("--strict-mcp-config", "--mcp-config", isOci ? execEnv.mapPathToTarget(mcpConfigPath) : mcpConfigPath);
  }

  if (track === "aligned-harness") {
    for (const bad of CLAUDE_CODE_ADAPTER_MANIFEST.forbiddenFlagsAlignedHarness) {
      if (args.includes(bad)) throw new Error(`Forbidden flag ${bad} on aligned-harness!`);
    }
  }

  const envVars = {
    CLAUDE_CONFIG_DIR: isOci ? execEnv.mapPathToTarget(claudeConfigDir) : claudeConfigDir,
    ANTHROPIC_BASE_URL: effectiveBroker,
    ANTHROPIC_API_KEY: trialToken,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: modelId,
    ANTHROPIC_SMALL_FAST_MODEL: modelId,
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(maxOutputTokens),
    HOME: isOci ? execEnv.targetHomeDir : trialHome,
    USERPROFILE: trialHome,
  };
  const env = buildCleanTrialEnv(envVars, path.join(trialHome, "tmp"));

  const child = isOci
    ? execEnv.spawnProcess(bin, args, {
        cwd: workspaceDir,
        stdio: ["pipe", "pipe", "pipe"],
        containerEnv: envVars,
      })
    : spawnCliProcess(bin, args, {
        cwd: workspaceDir,
        env,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });

  /** @type {any[]} */
  const frames = [];
  /** @type {any[]} */
  const controlRequestsObserved = [];
  /** @type {any} */
  let resultFrame = null;
  let assistantText = "";
  let stderrText = "";

  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (/** @type {string} */ d) => {
    stderrText += d;
  });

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
    frames.push(msg);

    if (msg.type === "assistant" && Array.isArray(msg.message?.content)) {
      for (const block of msg.message.content) {
        if (block.type === "text") assistantText += block.text;
      }
    }

    if (msg.type === "control_request" && msg.request?.subtype === "can_use_tool") {
      const reqId = msg.request_id;
      const toolName = msg.request.tool_name;
      const toolInput = msg.request.input ?? {};
      const toolUseId = msg.request.tool_use_id ?? null;
      controlRequestsObserved.push({ requestId: reqId, toolName, toolInput, toolUseId });

      /** @type {{ allow: boolean, message?: string, updatedInput?: any }} */
      let decision = { allow: true, updatedInput: toolInput };
      const candidatePath = toolInput?.file_path ?? toolInput?.filePath ?? toolInput?.path ?? null;
      if (typeof candidatePath === "string" && candidatePath.length > 0 && !isPathConfinedToWorkspace(workspaceDir, candidatePath)) {
        decision = { allow: false, message: `Denied out-of-workspace path access: ${candidatePath}` };
      } else if (onPermissionRequest) {
        decision = await onPermissionRequest({ requestId: reqId, toolName, input: toolInput, toolUseId });
      } else if (/Write|Edit|MultiEdit|Read|Glob|Grep/i.test(String(toolName))) {
        decision = { allow: true, updatedInput: toolInput };
      } else if (/Bash/i.test(String(toolName)) && track !== "constrained-product") {
        decision = { allow: true, updatedInput: toolInput };
      } else {
        decision = { allow: false, message: `Denied unapproved tool: ${toolName}` };
      }

      const controlResponse = decision.allow
        ? {
            type: "control_response",
            response: {
              subtype: "success",
              request_id: reqId,
              response: {
                behavior: "allow",
                updatedInput: decision.updatedInput ?? toolInput,
              },
            },
          }
        : {
            type: "control_response",
            response: {
              subtype: "success",
              request_id: reqId,
              response: {
                behavior: "deny",
                message: decision.message || "Denied by user confirmation policy",
              },
            },
          };

      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.write(`${JSON.stringify(controlResponse)}\n`);
      }
    }

    if (msg.type === "result") {
      resultFrame = msg;
      if (typeof msg.result === "string" && !assistantText) {
        assistantText = msg.result;
      }
      try {
        child.stdin?.end();
      } catch {
        // Ignore stdin end after result frame.
      }
    }
  });

  const userEnvelope = {
    type: "user",
    message: {
      role: "user",
      content: promptText,
    },
  };
  child.stdin?.write(`${JSON.stringify(userEnvelope)}\n`);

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
  } catch {
    // Ignore readline close error.
  }
  try {
    fs.unlinkSync(tokenFile);
  } catch {
    // Token file may already be cleaned.
  }

  if (!resultFrame && frames.length === 0) {
    return {
      unmeasurable: `unmeasurable: upstream-cli-protocol-drift-or-startup-failure (${stderrText.slice(0, 180).trim()})`,
      terminationReason: null,
      stderrText,
      exitOutcome,
    };
  }

  return {
    unmeasurable: /** @type {string | null} */ (null),
    sessionId,
    frames,
    controlRequestsObserved,
    resultFrame,
    assistantText,
    sessionNormallyCompleted: Boolean(resultFrame && !resultFrame.is_error && exitOutcome.exitCode === 0),
    terminationReason: exitOutcome.timedOut ? "claude_turn_timeout" : null,
    stderrText,
    exitOutcome,
  };
}

/**
 * Inspect Claude Code durable session JSONL inside isolated `CLAUDE_CONFIG_DIR` for `resume` reconciliation.
 * @param {{ trialHome: string, claudeSessionId: string, expectedTurnCount?: number | null }} params
 */
export function inspectClaudeDurableSession({ trialHome, claudeSessionId, expectedTurnCount = 1 }) {
  if (!trialHome || !claudeSessionId) {
    return {
      found: false,
      historyReadOk: false,
      hasCompletedResult: false,
      currentStageCompleted: false,
      completedTurnCount: 0,
      assistantText: "",
      pendingToolUse: false,
      userTurnCount: 0,
    };
  }
  const projectsRoot = path.join(trialHome, "claude-config", "projects");
  if (!fs.existsSync(projectsRoot)) {
    return {
      found: false,
      historyReadOk: true,
      hasCompletedResult: false,
      currentStageCompleted: false,
      completedTurnCount: 0,
      assistantText: "",
      pendingToolUse: false,
      userTurnCount: 0,
    };
  }
  const targetFilename = `${claudeSessionId}.jsonl`;
  const stack = [projectsRoot];
  let jsonlPath = null;
  while (stack.length > 0) {
    const dir = /** @type {string} */ (stack.pop());
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && entry.name === targetFilename) {
        jsonlPath = full;
        break;
      }
    }
    if (jsonlPath) break;
  }
  if (!jsonlPath) {
    return {
      found: false,
      historyReadOk: true,
      hasCompletedResult: false,
      currentStageCompleted: false,
      completedTurnCount: 0,
      assistantText: "",
      pendingToolUse: false,
      userTurnCount: 0,
    };
  }
  let rawContent;
  try {
    rawContent = fs.readFileSync(jsonlPath, "utf8");
  } catch {
    return {
      found: true,
      historyReadOk: false,
      hasCompletedResult: false,
      currentStageCompleted: false,
      completedTurnCount: 0,
      assistantText: "",
      pendingToolUse: true,
      userTurnCount: 0,
    };
  }
  const lines = rawContent.split(/\r?\n/).filter(Boolean);
  let lastTurnAssistantText = "";
  let lastRole = null;
  let pendingToolUse = false;
  let userTurnCount = 0;
  for (const line of lines) {
    try {
      const rec = JSON.parse(line);
      const role = rec.message?.role ?? rec.type ?? null;
      if (role === "user") {
        const isToolResult =
          Array.isArray(rec.message?.content) && rec.message.content.every((/** @type {any} */ b) => b?.type === "tool_result");
        if (!isToolResult) {
          userTurnCount += 1;
          lastTurnAssistantText = "";
        }
        lastRole = "user";
      } else if (role === "assistant" && Array.isArray(rec.message?.content)) {
        lastRole = "assistant";
        pendingToolUse = rec.message.content.some((/** @type {any} */ b) => b.type === "tool_use");
        for (const b of rec.message.content) {
          if (b.type === "text" && typeof b.text === "string") lastTurnAssistantText = b.text;
        }
      }
    } catch {
      // Skip malformed partial JSONL line.
    }
  }
  const currentStageCompleted =
    userTurnCount >= 1 && lastRole === "assistant" && !pendingToolUse && lastTurnAssistantText.length > 0;
  return {
    found: true,
    historyReadOk: true,
    jsonlPath,
    userTurnCount,
    completedTurnCount: currentStageCompleted ? userTurnCount : Math.max(0, userTurnCount - 1),
    currentStageCompleted,
    hasCompletedResult:
      expectedTurnCount === null ? currentStageCompleted : userTurnCount === expectedTurnCount && currentStageCompleted,
    assistantText: lastTurnAssistantText,
    pendingToolUse,
  };
}

/**
 * @param {import("../../contracts/types.js").AgentAdapter} adapter
 * @returns {import("../../contracts/types.js").AgentAdapter}
 */
function defineAgentAdapter(adapter) {
  return Object.freeze(adapter);
}

/**
 * Polymorphic `AgentAdapter` implementation for Claude Code (`36b` §三).
 */
export const claudeCodeAdapter = defineAgentAdapter({
  id: "claude-code",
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
      resumeSessionRef = null,
    } = ctx;

    const claudeSessionId = resumeSessionRef ?? randomUUID();
    const isMultiTurn = isMultiTurnTaskFamily(effectiveTaskSpec);
    /** @type {any[]} */
    const allControlRequestsObserved = [];

    return {
      nativeSessionId: claudeSessionId,
      interfaceMode: /** @type {const} */ ("server_callback"),
      get executionLocation() {
        return execEnv.kind === "oci-container" ? `oci-container:${execEnv.containerId}` : "windows-native";
      },

      /**
       * @param {import("../../contracts/types.js").TurnExecutionRequest} req
       */
      async runTurn(req) {
        ledger.recordDispatchIntent(attemptId, {
          nativeSessionId: claudeSessionId,
          clientTurnId: req.clientTurnId,
          turnIndex: req.turnIndex,
          stageName: req.stageName,
        });

        const shouldResume = Boolean(resumeSessionRef || req.turnIndex > 0);
        const out = await runClaudeCodeTrial({
          trialHome,
          workspaceDir,
          brokerEndpoint: execEnv.targetBrokerEndpoint,
          trialToken,
          modelId,
          maxOutputTokens,
          promptText: req.promptText,
          mcpTwinBridgePath,
          mcpRelayUrl,
          mcpRelaySecret,
          track: candidate.track,
          sessionId: claudeSessionId,
          resumeSession: shouldResume,
          singleTurnEphemeral: !isMultiTurn && !shouldResume,
          execEnv,
          onPermissionRequest: async (
            /** @type {{ requestId: string, toolName: string, input: Record<string, unknown> }} */ {
              requestId,
              toolName,
              input,
            },
          ) => {
            const dec = await req.onApprovalRequest({
              requestId: String(requestId),
              rawToolName: String(toolName || ""),
              rawArgs: input ?? {},
              deliverySemantics: "callback_return",
            });
            return dec.allow
              ? { allow: true, updatedInput: input }
              : { allow: false, message: dec.reason || "用户拒绝发送" };
          },
        });

        if (Array.isArray(out.controlRequestsObserved)) {
          allControlRequestsObserved.push(...out.controlRequestsObserved);
        }
        if (!out.unmeasurable) {
          ledger.recordAdmitted(attemptId, {
            serverTurnId: claudeSessionId,
            serverRunId: claudeSessionId,
            turnIndex: req.turnIndex,
          });
        }
        const terminationReason =
          out.terminationReason ?? out.unmeasurable ?? (out.exitOutcome?.timedOut ? "claude_turn_timeout" : null);
        return {
          assistantText: out.assistantText ?? "",
          sessionNormallyCompleted: Boolean(out.sessionNormallyCompleted && !terminationReason),
          unmeasurable: out.unmeasurable ?? null,
          terminationReason,
          nativeSessionId: claudeSessionId,
          serverTurnId: claudeSessionId,
          extraEvidence: {
            controlRequestsCount: allControlRequestsObserved.length,
          },
        };
      },

      async close() {},
    };
  },

  async inspectDurableState(ctx) {
    const { trialHome, nativeSessionId, dispatchedTurnCount = 1 } = ctx;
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
    const clState = inspectClaudeDurableSession({
      trialHome,
      claudeSessionId: nativeSessionId,
      expectedTurnCount: null,
    });
    const stageDone = Boolean(clState.currentStageCompleted && clState.completedTurnCount === dispatchedTurnCount);
    return {
      status: stageDone
        ? /** @type {const} */ ("completed_verified")
        : /** @type {const} */ ("in_flight_or_ambiguous"),
      rawStatus: clState.found ? "session_jsonl_found" : "session_jsonl_absent",
      completedTurnCount: clState.completedTurnCount ?? 0,
      currentStageCompleted: stageDone,
      hasCompletedResult: stageDone,
      neverAdmittedConfirmed: false,
      assistantText: clState.assistantText ?? "",
      nativeSessionId,
    };
  },

  /**
   * @param {import("../../contracts/types.js").AdapterDoctorContext} [ctx]
   * @returns {Promise<import("../../contracts/types.js").AdapterProbeResult>}
   */
  async probeDoctor(ctx = {}) {
    const ver = await detectInstalledCliVersion("claude");
    if (ctx.deepContractProbes && ctx.probeRoot && ctx.ledger && ctx.broker && ctx.mcpBridgeScript) {
      const deep = await runClaudeDeepDoctorProbe({
        probeRoot: ctx.probeRoot,
        ledger: /** @type {import("../../storage/ledger.mjs").RunLedger} */ (ctx.ledger),
        broker: /** @type {import("../../providers/model-auth-broker.mjs").ModelAuthBroker} */ (ctx.broker),
        mcpBridgeScript: ctx.mcpBridgeScript,
        dockerReady: Boolean(ctx.dockerHostStatus?.ready),
        version: ver.version,
        installed: ver.installed,
        runClaudeCodeTrialFn: runClaudeCodeTrial,
        extractClaudeMcpIntentFn: extractClaudeMcpIntent,
      });
      return {
        agentId: "claude-code",
        measurable: ver.installed,
        probedVersion: ver.version,
        interfaceMode: /** @type {const} */ ("server_callback"),
        recoveryMode: /** @type {const} */ ("durable_session_inspectable"),
        unmeasurableReason: ver.installed ? null : "unmeasurable: claude-cli-not-installed",
        heterogeneousProbe: deep.heterogeneousProbe,
        upstreamDriftIsolationProbe: deep.upstreamDriftIsolationProbe,
      };
    }
    return {
      agentId: "claude-code",
      measurable: ver.installed,
      probedVersion: ver.version,
      interfaceMode: /** @type {const} */ ("server_callback"),
      recoveryMode: /** @type {const} */ ("durable_session_inspectable"),
      unmeasurableReason: ver.installed ? null : "unmeasurable: claude-cli-not-installed",
    };
  },
});
