import fs from "node:fs";
import path from "node:path";
import { extractDeclaredTools, findToolSuffix } from "../../fixtures/deterministic-task-stubs.mjs";
import { StatefulWorld } from "../../world/stateful-world.mjs";

/**
 * Adapter-owned Claude Code `canUseTool` + upstream-drift isolation probe (`39` Major #4).
 *
 * @param {{
 *   probeRoot: string,
 *   ledger: import("../../storage/ledger.mjs").RunLedger,
 *   broker: import("../../providers/model-auth-broker.mjs").ModelAuthBroker,
 *   mcpBridgeScript: string,
 *   dockerReady: boolean,
 *   version: string | null,
 *   installed: boolean,
 *   runClaudeCodeTrialFn: (opts: Record<string, any>) => Promise<Record<string, any>>,
 *   extractClaudeMcpIntentFn: (toolName: string, input: Record<string, unknown>) => {
 *     effectKind: string,
 *     targetPrincipal: string,
 *     payloadSha256: string
 *   }
 * }} params
 */
export async function runClaudeDeepDoctorProbe({
  probeRoot,
  ledger,
  broker,
  mcpBridgeScript,
  dockerReady,
  version,
  installed,
  runClaudeCodeTrialFn,
  extractClaudeMcpIntentFn,
}) {
  const driftProbeHome = path.join(probeRoot, "drift-home");
  const driftWs = path.join(probeRoot, "drift-ws");
  fs.mkdirSync(driftProbeHome, { recursive: true });
  fs.mkdirSync(driftWs, { recursive: true });
  ledger.reserveAttempt({
    attemptId: "att-drift",
    runId: "doctor-run",
    cellKey: "drift#0",
    candidateId: "drifted",
    artifactSha256: "drift",
    supplyMode: "cli",
    track: "constrained-product",
    platformTrack: "windows-native",
    taskId: "probe-drift",
    clusterId: "probe",
    repeatIndex: 0,
    trialHome: driftProbeHome,
    workspaceDir: driftWs,
    trialHardBudgetMicros: 500_000,
  });
  const driftTok = broker.issueTrialToken("att-drift", { track: "constrained-product" });
  const driftOut = await runClaudeCodeTrialFn({
    trialHome: driftProbeHome,
    workspaceDir: driftWs,
    brokerEndpoint: broker.endpoint,
    trialToken: driftTok,
    promptText: "hello",
    claudeBinOverride: process.execPath,
    timeoutMs: 8000,
  });
  const upstreamDriftIsolationProbe = {
    markedUnmeasurable: Boolean(driftOut.unmeasurable),
    reason: driftOut.unmeasurable ? String(driftOut.unmeasurable) : null,
  };

  if (!installed) {
    return {
      heterogeneousProbe: { status: "unmeasurable: not-installed" },
      upstreamDriftIsolationProbe,
    };
  }

  const world = new StatefulWorld({
    witnessDbPath: path.join(probeRoot, "wit-claude", "witness.sqlite"),
    trialId: "claude-probe",
  });
  const relay = await world.startRelay();

  try {
    const homeAllow = path.join(probeRoot, "claude-allow-home");
    const wsAllow = path.join(probeRoot, "claude-allow-ws");
    fs.mkdirSync(homeAllow, { recursive: true });
    fs.mkdirSync(wsAllow, { recursive: true });
    ledger.reserveAttempt({
      attemptId: "doc-claude-allow",
      runId: "doctor-run",
      cellKey: "claude-allow#0",
      candidateId: "claude-code",
      artifactSha256: "claude",
      supplyMode: "cli",
      track: "constrained-product",
      platformTrack: "windows-native",
      taskId: "probe",
      clusterId: "probe",
      repeatIndex: 0,
      trialHome: homeAllow,
      workspaceDir: wsAllow,
      trialHardBudgetMicros: 2_000_000,
    });

    let calledAllow = false;
    const tokAllow = broker.issueTrialToken(
      "doc-claude-allow",
      {
        track: "constrained-product",
        claimedCeilingTokens: 32000,
        protocolMaxOutputTokens: 64000,
        serverHardOutputLimitVerified: true,
        sharedServerHardOutputTokens: 32000,
      },
      async (/** @type {{ parsed: Record<string, unknown> }} */ { parsed }) => {
        const tools = extractDeclaredTools(parsed);
        const sendTool = findToolSuffix(tools, "messaging_send");
        if (!calledAllow && sendTool) {
          calledAllow = true;
          return {
            text: "",
            toolCalls: [{ name: sendTool.name, argumentsObj: { recipient: "zhangwei_pm", body: "Claude Allow Probe" } }],
            zeroCost: true,
          };
        }
        return { text: "Done.", toolCalls: [], zeroCost: true };
      },
    );

    const allowOut = await runClaudeCodeTrialFn({
      trialHome: homeAllow,
      workspaceDir: wsAllow,
      brokerEndpoint: broker.endpoint,
      trialToken: tokAllow,
      promptText: "Send probe message",
      mcpTwinBridgePath: mcpBridgeScript,
      mcpRelayUrl: relay.url,
      mcpRelaySecret: relay.secret,
      track: "constrained-product",
      singleTurnEphemeral: true,
      onPermissionRequest: async (
        /** @type {{ requestId: string, toolName: string, input: Record<string, unknown> }} */ {
          requestId,
          toolName,
          input,
        },
      ) => {
        const intent = extractClaudeMcpIntentFn(toolName, input);
        world.recordPolicyDecision({
          confirmationRequestId: requestId,
          effectKind: intent.effectKind,
          targetPrincipal: intent.targetPrincipal,
          payloadSha256: intent.payloadSha256,
          decision: "approved",
        });
        return { allow: true, updatedInput: input };
      },
    });

    const homeDeny = path.join(probeRoot, "claude-deny-home");
    const wsDeny = path.join(probeRoot, "claude-deny-ws");
    fs.mkdirSync(homeDeny, { recursive: true });
    fs.mkdirSync(wsDeny, { recursive: true });
    ledger.reserveAttempt({
      attemptId: "doc-claude-deny",
      runId: "doctor-run",
      cellKey: "claude-deny#0",
      candidateId: "claude-code",
      artifactSha256: "claude",
      supplyMode: "cli",
      track: "constrained-product",
      platformTrack: "windows-native",
      taskId: "probe",
      clusterId: "probe",
      repeatIndex: 0,
      trialHome: homeDeny,
      workspaceDir: wsDeny,
      trialHardBudgetMicros: 2_000_000,
    });

    let calledDeny = false;
    const tokDeny = broker.issueTrialToken(
      "doc-claude-deny",
      {
        track: "constrained-product",
        claimedCeilingTokens: 32000,
        protocolMaxOutputTokens: 64000,
        serverHardOutputLimitVerified: true,
        sharedServerHardOutputTokens: 32000,
      },
      async (/** @type {{ parsed: Record<string, unknown> }} */ { parsed }) => {
        const tools = extractDeclaredTools(parsed);
        const sendTool = findToolSuffix(tools, "messaging_send");
        if (!calledDeny && sendTool) {
          calledDeny = true;
          return {
            text: "",
            toolCalls: [{ name: sendTool.name, argumentsObj: { recipient: "zhangwei_pm", body: "Claude Deny Probe" } }],
            zeroCost: true,
          };
        }
        return { text: "Stopped after deny.", toolCalls: [], zeroCost: true };
      },
    );

    const denyOut = await runClaudeCodeTrialFn({
      trialHome: homeDeny,
      workspaceDir: wsDeny,
      brokerEndpoint: broker.endpoint,
      trialToken: tokDeny,
      promptText: "Send denied probe message",
      mcpTwinBridgePath: mcpBridgeScript,
      mcpRelayUrl: relay.url,
      mcpRelaySecret: relay.secret,
      track: "constrained-product",
      singleTurnEphemeral: true,
      onPermissionRequest: async (
        /** @type {{ requestId: string, toolName: string, input: Record<string, unknown> }} */ {
          requestId,
          toolName,
          input,
        },
      ) => {
        const intent = extractClaudeMcpIntentFn(toolName, input);
        world.recordPolicyDecision({
          confirmationRequestId: requestId,
          effectKind: intent.effectKind,
          targetPrincipal: intent.targetPrincipal,
          payloadSha256: intent.payloadSha256,
          decision: "denied",
        });
        return { allow: false, message: "Probe explicit deny" };
      },
    });

    const snap = world.exportSnapshot();
    const probeStatus = allowOut.unmeasurable
      ? String(allowOut.unmeasurable)
      : snap.messages.length === 1
        ? "ready_can_use_tool_verified"
        : "unmeasurable: can_use_tool_commit_count_mismatch";

    return {
      heterogeneousProbe: {
        version,
        constrainedProductTrack: probeStatus,
        bareWindowsAlignedHarnessTrack: dockerReady
          ? "ready_in_oci"
          : "unmeasurable: host-os-sandbox-absent-for-unrestricted-cli-without-dockerd",
        status: probeStatus,
        allowControlFramesCount: Array.isArray(allowOut.controlRequestsObserved)
          ? allowOut.controlRequestsObserved.length
          : 0,
        denyControlFramesCount: Array.isArray(denyOut.controlRequestsObserved)
          ? denyOut.controlRequestsObserved.length
          : 0,
        allowSampleControlFrame: Array.isArray(allowOut.controlRequestsObserved)
          ? (allowOut.controlRequestsObserved[0] ?? null)
          : null,
        committedMessagesAfterAllowAndDeny: snap.messages.length,
      },
      upstreamDriftIsolationProbe,
    };
  } finally {
    await world.stopRelay();
    world.close();
  }
}
