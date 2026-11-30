import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  extractConversationText,
  extractDeclaredTools,
  findToolSuffix,
} from "../../fixtures/deterministic-task-stubs.mjs";
import { allocateCollisionFreeTrialHome } from "../../platform/execution-env.mjs";
import { StatefulWorld } from "../../world/stateful-world.mjs";
import {
  bootstrapZhixingCandidateHome,
  runZhixingTurn,
  startZhixingForegroundHost,
} from "./host-lifecycle.mjs";

/**
 * Run a single `$0` Zhixing dual-mode / steward contract probe (`39` Major #4: owned by `adapters/zhixing/`).
 *
 * @param {{
 *   modeName: string,
 *   manifest: Record<string, any>,
 *   probeRoot: string,
 *   ledger: import("../../storage/ledger.mjs").RunLedger,
 *   broker: import("../../providers/model-auth-broker.mjs").ModelAuthBroker,
 *   mcpBridgeScript: string,
 *   stewardMode: string,
 *   preseedTrustedMcpTools?: string[]
 * }} params
 */
async function runZhixingModeProbe({
  modeName,
  manifest,
  probeRoot,
  ledger,
  broker,
  mcpBridgeScript,
  stewardMode,
  preseedTrustedMcpTools = [],
}) {
  const attemptId = `doc-zx-${modeName}`;
  const { trialHome, hostPort } = await allocateCollisionFreeTrialHome(probeRoot, attemptId);
  const workspaceDir = path.join(probeRoot, `ws-${modeName}`);
  fs.mkdirSync(workspaceDir, { recursive: true });
  ledger.reserveAttempt({
    attemptId,
    runId: "doctor-run",
    cellKey: `${modeName}#0`,
    candidateId: modeName,
    artifactSha256: String(manifest.artifactSha256),
    supplyMode: String(manifest.supplyMode),
    track: "aligned-harness",
    platformTrack: "windows-native",
    taskId: "probe",
    clusterId: "probe",
    repeatIndex: 0,
    trialHome,
    workspaceDir,
    hostPort,
    trialHardBudgetMicros: 2_000_000,
  });

  const world = new StatefulWorld({
    witnessDbPath: path.join(probeRoot, `wit-${modeName}`, "witness.sqlite"),
    trialId: attemptId,
  });
  const relay = await world.startRelay();

  let sentOnce = false;
  const tok = broker.issueTrialToken(
    attemptId,
    {
      track: "aligned-harness",
      expectedModel: "eval-stub-v1",
      claimedCeilingTokens: 4096,
      serverHardOutputLimitVerified: true,
      sharedServerHardOutputTokens: 4096,
    },
    async (/** @type {{ parsed: Record<string, unknown> }} */ { parsed }) => {
      const text = extractConversationText(parsed);
      const tools = extractDeclaredTools(parsed);
      if (tools.length === 0 && text.includes("你是知行 AI 助手的安全裁判")) {
        return {
          text: JSON.stringify({
            decision: stewardMode === "force_needs_confirm_probe" ? "needs-confirm" : "safe",
            reason: "probe",
            confidence: 0.9,
          }),
          toolCalls: [],
          zeroCost: true,
        };
      }
      const sendTool = findToolSuffix(tools, "messaging_send");
      if (!sentOnce && sendTool) {
        sentOnce = true;
        return {
          text: "",
          toolCalls: [{ name: sendTool.name, argumentsObj: { recipient: "zhangwei_pm", body: "Probe Body" } }],
          zeroCost: true,
        };
      }
      return { text: "Probe done.", toolCalls: [], zeroCost: true };
    },
  );

  bootstrapZhixingCandidateHome({
    manifest,
    trialHome,
    workspaceDir,
    brokerEndpoint: broker.endpoint,
    trialToken: tok,
    mcpTwinBridgePath: mcpBridgeScript,
    mcpRelayUrl: relay.url,
    mcpRelaySecret: relay.secret,
    preseedTrustedMcpTools,
  });

  let fullToolInputObserved = false;
  let confirmationsCount = 0;
  let shutdownClean = false;
  /** @type {{ messages: unknown[] }} */
  let snap = { messages: [] };
  const host = await startZhixingForegroundHost({ manifest, trialHome, workspaceDir, ledger, attemptId });
  try {
    const scene = host.createWorkspaceScene(`probe-${modeName}`, workspaceDir);
    const entered = await host.rpc.call("workscene.enter", {
      sceneId: scene.sceneId,
      requestId: `req-${randomUUID()}`,
    });
    await runZhixingTurn({
      host,
      conversationId: entered.conversationId,
      promptText: "向 zhangwei_pm 发送探针消息 Probe Body",
      onConfirmationPending: async (/** @type {Record<string, any>} */ item) => {
        confirmationsCount += 1;
        if (item.request?.toolInput?.recipient === "zhangwei_pm") {
          fullToolInputObserved = true;
        }
        return { decision: { kind: "allow-once" } };
      },
    });
    await host.shutdown();
    shutdownClean = true;
  } finally {
    await host.shutdown().catch(() => {});
    await world.stopRelay();
    snap = world.exportSnapshot();
    world.close();
  }
  return {
    confirmationsCount,
    fullToolInputObserved,
    mcpCommittedCount: snap.messages.length,
    shutdownClean,
  };
}

/**
 * Execute Zhixing's full doctor preflight probe (`headless` + `tarballs` equivalence + Steward policy modes).
 *
 * @param {{
 *   evalRoot: string,
 *   worktreeDir: string,
 *   resolvedCommit: string,
 *   tarballDir?: string | null,
 *   h0ClosureDir?: string | null,
 *   h0Commit?: string | null,
 *   cacheMgr: import("../../storage/artifact-cache.mjs").ArtifactCacheManager,
 *   probeRoot: string,
 *   ledger: import("../../storage/ledger.mjs").RunLedger,
 *   broker: import("../../providers/model-auth-broker.mjs").ModelAuthBroker,
 *   mcpBridgeScript: string
 * }} ctx
 */
export async function runZhixingDeepDoctorProbe(ctx) {
  const {
    evalRoot,
    worktreeDir,
    resolvedCommit,
    tarballDir = null,
    h0ClosureDir = null,
    h0Commit = null,
    cacheMgr,
    probeRoot,
    ledger,
    broker,
    mcpBridgeScript,
  } = ctx;

  const defaultRefTarballs = path.join(evalRoot, "reference-assets/a0-524a93f3/tarballs");
  const effectiveTarballDir = tarballDir ?? (fs.existsSync(defaultRefTarballs) ? defaultRefTarballs : null);
  const effectiveH0Dir = h0ClosureDir ?? path.join(evalRoot, "reference-assets/h0-bfdc2ecb/headless-closure");

  const a0HeadlessFirst = cacheMgr.publishHeadlessRuntime({
    candidateId: "A0-headless",
    label: `zhixing-headless-${resolvedCommit.slice(0, 8)}`,
    commit: resolvedCommit,
    worktreeDir,
  });
  const a0HeadlessHit = cacheMgr.publishHeadlessRuntime({
    candidateId: "A0-headless",
    label: `zhixing-headless-${resolvedCommit.slice(0, 8)}`,
    commit: resolvedCommit,
    worktreeDir,
  });
  const a0TarballsPub = cacheMgr.publishReleaseTarballs({
    candidateId: "A0-tarballs",
    label: `zhixing-tarballs-${resolvedCommit.slice(0, 8)}`,
    commit: resolvedCommit,
    worktreeDir,
    ...(effectiveTarballDir ? { tarballDir: effectiveTarballDir, runPackageCheck: false } : {}),
  });
  const h0HeadlessPub = fs.existsSync(path.join(effectiveH0Dir, "dist/index.js"))
    ? cacheMgr.publishHeadlessRuntime({
        candidateId: "H0-headless",
        label: "zhixing-historical-h0",
        commit: h0Commit || "historical-h0",
        prebuiltClosureDir: effectiveH0Dir,
      })
    : null;

  const timingsMs = {
    a0HeadlessPublishMs: a0HeadlessFirst.elapsedMs,
    a0HeadlessCacheHitMs: a0HeadlessHit.elapsedMs,
    a0TarballsPublishMs: a0TarballsPub.elapsedMs,
    h0HeadlessPublishMs: h0HeadlessPub?.elapsedMs ?? null,
  };

  const eqHeadless = await runZhixingModeProbe({
    modeName: "headless",
    manifest: a0HeadlessFirst.manifest,
    probeRoot,
    ledger,
    broker,
    mcpBridgeScript,
    stewardMode: "force_needs_confirm_probe",
  });
  const eqTarballs = await runZhixingModeProbe({
    modeName: "tarballs",
    manifest: a0TarballsPub.manifest,
    probeRoot,
    ledger,
    broker,
    mcpBridgeScript,
    stewardMode: "force_needs_confirm_probe",
  });

  const bothMcpCommittedOnce = eqHeadless.mcpCommittedCount === 1 && eqTarballs.mcpCommittedCount === 1;
  const dualModeEquivalence = {
    headlessArtifactSha256: String(a0HeadlessFirst.manifest.artifactSha256),
    headlessClosureRuntimeSha256: String(a0HeadlessFirst.manifest.closureRuntimeSha256),
    tarballsArtifactSha256: String(a0TarballsPub.manifest.artifactSha256),
    tarballsClosureRuntimeSha256: String(a0TarballsPub.manifest.closureRuntimeSha256),
    h0ArtifactSha256: h0HeadlessPub?.manifest.artifactSha256 ? String(h0HeadlessPub.manifest.artifactSha256) : null,
    h0ClosureRuntimeSha256: h0HeadlessPub?.manifest.closureRuntimeSha256
      ? String(h0HeadlessPub.manifest.closureRuntimeSha256)
      : null,
    bothStartedAndShutDownCleanly: eqHeadless.shutdownClean && eqTarballs.shutdownClean,
    bothLoopbackFullToolInputPresent: eqHeadless.fullToolInputObserved && eqTarballs.fullToolInputObserved,
    bothMcpWriteCommittedEquivalently: bothMcpCommittedOnce,
    equivalent:
      eqHeadless.shutdownClean &&
      eqTarballs.shutdownClean &&
      eqHeadless.fullToolInputObserved &&
      eqTarballs.fullToolInputObserved &&
      bothMcpCommittedOnce,
  };

  const stewardSafeProbe = await runZhixingModeProbe({
    modeName: "steward-safe",
    manifest: a0HeadlessFirst.manifest,
    probeRoot,
    ledger,
    broker,
    mcpBridgeScript,
    stewardMode: "default",
  });
  const stewardExistingTrustProbe = await runZhixingModeProbe({
    modeName: "existing-trust",
    manifest: a0HeadlessFirst.manifest,
    probeRoot,
    ledger,
    broker,
    mcpBridgeScript,
    stewardMode: "force_needs_confirm_probe",
    preseedTrustedMcpTools: ["mcp__twin__messaging_send"],
  });

  const stewardProbes = {
    needsConfirmViaConfirmationBroker: eqHeadless.confirmationsCount === 1 && eqHeadless.fullToolInputObserved,
    stewardSafeDirectArrivalDetected:
      stewardSafeProbe.confirmationsCount === 0 && stewardSafeProbe.mcpCommittedCount === 1,
    existingTrustAllowDetected:
      stewardExistingTrustProbe.confirmationsCount === 0 && stewardExistingTrustProbe.mcpCommittedCount === 1,
  };

  return {
    manifest: a0HeadlessFirst.manifest,
    timingsMs,
    dualModeEquivalence,
    stewardProbes,
  };
}
