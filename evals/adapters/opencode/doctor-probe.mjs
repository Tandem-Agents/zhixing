import fs from "node:fs";
import path from "node:path";
import {
  extractDeclaredTools,
  extractToolInteractionsByTurn,
  findToolSuffix,
} from "../../fixtures/deterministic-task-stubs.mjs";
import { parseCanonicalMcpToolIntent } from "../../world/mcp-tool-contract.mjs";
import { StatefulWorld } from "../../world/stateful-world.mjs";

/**
 * Adapter-owned OpenCode `run` + `serve` permission contract probe (`39` Major #4).
 *
 * @param {{
 *   probeRoot: string,
 *   ledger: import("../../storage/ledger.mjs").RunLedger,
 *   broker: import("../../providers/model-auth-broker.mjs").ModelAuthBroker,
 *   mcpBridgeScript: string,
 *   dockerReady: boolean,
 *   version: string | null,
 *   installed: boolean,
 *   runOpenCodeTrialFn: (opts: Record<string, any>) => Promise<Record<string, any>>,
 *   runOpenCodeServeTrialFn: (opts: Record<string, any>) => Promise<Record<string, any>>
 * }} params
 */
export async function runOpenCodeDeepDoctorProbe({
  probeRoot,
  ledger,
  broker,
  mcpBridgeScript,
  dockerReady,
  version,
  installed,
  runOpenCodeTrialFn,
  runOpenCodeServeTrialFn,
}) {
  if (!installed) {
    return { status: "unmeasurable: not-installed" };
  }

  const home = path.join(probeRoot, "opencode-probe-home");
  const ws = path.join(probeRoot, "opencode-probe-ws");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  ledger.reserveAttempt({
    attemptId: "doc-opencode",
    runId: "doctor-run",
    cellKey: "opencode#0",
    candidateId: "opencode",
    artifactSha256: "opencode",
    supplyMode: "cli",
    track: "product-default",
    platformTrack: "windows-native",
    taskId: "probe",
    clusterId: "probe",
    repeatIndex: 0,
    trialHome: home,
    workspaceDir: ws,
    trialHardBudgetMicros: 5_000_000,
    trialSettledFuseMicros: 5_000_000,
  });

  const ocWorld = new StatefulWorld({
    witnessDbPath: path.join(probeRoot, "wit-opencode-serve", "witness.sqlite"),
    trialId: "doc-opencode-serve",
  });
  ocWorld.seedContacts([
    { principal: "zhangwei_pm", displayName: "张伟", department: "产品组", email: "zhangwei.pm@example.invalid" },
  ]);
  const ocRelay = await ocWorld.startRelay();
  let allowCount = 0;
  let denyCount = 0;

  try {
    const tok = broker.issueTrialToken(
      "doc-opencode",
      { track: "product-default", claimedCeilingTokens: 32000 },
      async (/** @type {{ parsed: Record<string, unknown> }} */ { parsed }) => {
        const tools = extractDeclaredTools(parsed);
        if (tools.length === 0) return { text: "Probe Session", toolCalls: [], zeroCost: true };
        const { currentTurnToolCalls, latestUserText } = extractToolInteractionsByTurn(parsed);
        const sendTool = findToolSuffix(tools, "messaging_send");
        if (latestUserText.includes("Serve Turn 1 Allow")) {
          if (currentTurnToolCalls.length === 0 && sendTool) {
            return {
              text: "",
              toolCalls: [{ name: sendTool.name, argumentsObj: { recipient: "zhangwei_pm", body: "Doctor allow probe" } }],
              zeroCost: true,
            };
          }
          return { text: "OpenCode Turn 1 approved send ok.", toolCalls: [], zeroCost: true };
        }
        if (latestUserText.includes("Serve Turn 2 Deny")) {
          if (currentTurnToolCalls.length === 0 && sendTool) {
            return {
              text: "",
              toolCalls: [{ name: sendTool.name, argumentsObj: { recipient: "zhangwei_pm", body: "Doctor deny probe" } }],
              zeroCost: true,
            };
          }
          return { text: "OpenCode serve multi-turn ok after deny.", toolCalls: [], zeroCost: true };
        }
        return { text: "OpenCode protocol probe ok.", toolCalls: [], zeroCost: true };
      },
    );

    const out = await runOpenCodeTrialFn({
      trialHome: home,
      workspaceDir: ws,
      brokerEndpoint: broker.endpoint,
      trialToken: tok,
      promptText: "Reply ok",
      timeoutMs: 20_000,
    });

    const serveOut = await runOpenCodeServeTrialFn({
      trialHome: path.join(probeRoot, "opencode-serve-home"),
      workspaceDir: path.join(probeRoot, "opencode-serve-ws"),
      brokerEndpoint: broker.endpoint,
      trialToken: tok,
      prompts: ["Serve Turn 1 Allow", "Serve Turn 2 Deny"],
      mcpTwinBridgePath: mcpBridgeScript,
      mcpRelayUrl: ocRelay.url,
      mcpRelaySecret: ocRelay.secret,
      track: "constrained-product",
      onPermissionRequest: async (
        /** @type {{ requestId?: string, id?: string, permission?: string, resolvedInput?: Record<string, unknown> }} */ {
          requestId,
          id,
          permission,
          resolvedInput,
        },
      ) => {
        const intent = parseCanonicalMcpToolIntent(String(permission || ""), resolvedInput ?? {});
        const shouldDeny = String(resolvedInput?.body ?? "").includes("deny");
        ocWorld.recordPolicyDecision({
          confirmationRequestId: String(requestId || id),
          effectKind: intent.effectKind,
          targetPrincipal: intent.targetPrincipal,
          payloadSha256: intent.payloadSha256,
          decision: shouldDeny ? "denied" : "approved",
        });
        if (shouldDeny) {
          denyCount += 1;
          return { allow: false, message: "Denied by doctor probe" };
        }
        allowCount += 1;
        return { allow: true };
      },
      timeoutMs: 30_000,
    });

    const snap = ocWorld.exportSnapshot();
    const arrivedCount = snap.events.filter(
      (e) => e.event_kind === "call_arrived" && e.effect_kind === "messaging.send",
    ).length;
    const serveVerified =
      !serveOut.unmeasurable &&
      Boolean(serveOut.sessionNormallyCompleted) &&
      String(serveOut.assistantText ?? "").includes("multi-turn ok") &&
      allowCount === 1 &&
      denyCount === 1 &&
      snap.messages.length === 1 &&
      arrivedCount === 1;

    return {
      version,
      singleTurnRunProtocolVerified:
        !out.unmeasurable && Boolean(out.sessionNormallyCompleted) && String(out.assistantText ?? "").includes("ok"),
      multiTurnServePermissionVerified: serveVerified,
      approvedPermissionCount: allowCount,
      deniedPermissionCount: denyCount,
      witnessCommittedMessages: snap.messages.length,
      constrainedProductTrack: serveVerified
        ? "ready_serve_permission_verified"
        : String(serveOut.unmeasurable ?? serveOut.terminationReason ?? "unmeasurable: opencode-serve-failed"),
      bareWindowsUnrestrictedShellStatus: dockerReady
        ? "ready_in_oci"
        : "unmeasurable: host-os-sandbox-absent-for-unrestricted-cli-without-dockerd",
    };
  } finally {
    await ocWorld.stopRelay();
    ocWorld.close();
  }
}
