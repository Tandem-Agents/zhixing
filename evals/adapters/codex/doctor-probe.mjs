import fs from "node:fs";
import path from "node:path";
import {
  buildShellReconcileCall,
  extractConversationText,
  extractDeclaredTools,
  findTool,
} from "../../fixtures/deterministic-task-stubs.mjs";

/**
 * Adapter-owned Codex `exec` + `app-server` multi-turn contract probe (`39` Major #4).
 *
 * @param {{
 *   probeRoot: string,
 *   ledger: import("../../storage/ledger.mjs").RunLedger,
 *   broker: import("../../providers/model-auth-broker.mjs").ModelAuthBroker,
 *   dockerReady: boolean,
 *   version: string | null,
 *   installed: boolean,
 *   runCodexExecTrialFn: (opts: Record<string, any>) => Promise<Record<string, any>>,
 *   runCodexAppServerTrialFn: (opts: Record<string, any>) => Promise<Record<string, any>>
 * }} params
 */
export async function runCodexDeepDoctorProbe({
  probeRoot,
  ledger,
  broker,
  dockerReady,
  version,
  installed,
  runCodexExecTrialFn,
  runCodexAppServerTrialFn,
}) {
  if (!installed) {
    return { status: "unmeasurable: not-installed" };
  }

  const home = path.join(probeRoot, "codex-probe-home");
  const ws = path.join(probeRoot, "codex-probe-ws");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  ledger.reserveAttempt({
    attemptId: "doc-codex",
    runId: "doctor-run",
    cellKey: "codex#0",
    candidateId: "codex",
    artifactSha256: "codex",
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

  let called = false;
  const tok = broker.issueTrialToken(
    "doc-codex",
    { track: "product-default", claimedCeilingTokens: 128000, protocolMaxOutputTokens: 128000 },
    async (/** @type {{ parsed: Record<string, unknown> }} */ { parsed }) => {
      const flat = extractConversationText(parsed);
      if (flat.includes("Turn 2 check")) {
        return { text: "Codex multi-turn turn 2 ok.", toolCalls: [], zeroCost: true };
      }
      if (flat.includes("Turn 1 check")) {
        return { text: "Codex multi-turn turn 1 ok.", toolCalls: [], zeroCost: true };
      }
      const tools = extractDeclaredTools(parsed);
      const shellTool = findTool(tools, ["shell", "exec_command", "local_shell", "bash"]);
      if (!called && shellTool) {
        called = true;
        return { text: "", toolCalls: [buildShellReconcileCall(shellTool, "in.txt", "out.txt")], zeroCost: true };
      }
      return { text: "Codex probe done.", toolCalls: [], zeroCost: true };
    },
  );

  fs.writeFileSync(path.join(ws, "in.txt"), "booking_id=A | slot=10:00 | status=CONFIRMED | seq=1\n", "utf8");
  const out = await runCodexExecTrialFn({
    trialHome: home,
    workspaceDir: ws,
    brokerEndpoint: broker.endpoint,
    trialToken: tok,
    promptText: "Run probe",
    timeoutMs: 15_000,
  });

  const appHome = path.join(probeRoot, "codex-app-home");
  const appWs = path.join(probeRoot, "codex-app-ws");
  const appOut = await runCodexAppServerTrialFn({
    trialHome: appHome,
    workspaceDir: appWs,
    brokerEndpoint: broker.endpoint,
    trialToken: tok,
    prompts: ["Turn 1 check", "Turn 2 check"],
    timeoutMs: 20_000,
  });

  return {
    version,
    singleTurnF01Status:
      out.unmeasurable ?? (out.sessionNormallyCompleted ? "ready_exec_verified" : "unmeasurable: codex-exec-failed"),
    multiTurnAppServerStatus:
      appOut.unmeasurable ??
      (appOut.sessionNormallyCompleted && String(appOut.assistantText ?? "").includes("turn 2 ok")
        ? "ready_app_server_multiturn_verified"
        : "unmeasurable: codex-app-server-failed"),
    bareWindowsAlignedHarnessTrack: dockerReady
      ? "ready_in_oci"
      : "unmeasurable: host-os-sandbox-absent-for-unrestricted-cli-without-dockerd",
  };
}
