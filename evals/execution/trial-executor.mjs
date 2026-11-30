import fs from "node:fs";
import path from "node:path";
import { DEFAULT_ADAPTER_REGISTRY } from "../adapters/registry.mjs";
import { createDeterministicTaskStub } from "../fixtures/deterministic-task-stubs.mjs";
import { computeGraderImplSha256, GRADER_VERSION } from "../grading/grader.mjs";
import {
  createTrialExecutionEnvironment,
  generateTrialMachineId,
  planCollisionFreeTrialHome,
} from "../platform/execution-env.mjs";
import { runOnePosOneNegPrecheck } from "../platform/isolation-precheck.mjs";
import { probeDockerDaemon } from "../platform/oci-sandbox.mjs";
import { withTrialResourceScope } from "../platform/resource-scope.mjs";
import { DEFAULT_TASK_FAMILY_REGISTRY } from "../tasks/family-registry.mjs";
import { StatefulWorld } from "../world/stateful-world.mjs";
import { driveTaskConversationStages } from "./stage-runner.mjs";

const MCP_BRIDGE_SCRIPT = path.resolve(import.meta.dirname, "../world/mcp-stdio-bridge.mjs");

/**
 * Execute a single `(candidate, task, repeat)` cell through polymorphic `AgentAdapter` + `TaskFamilyHandler`
 * (`36b` §三, Major #6 & `39` Major #4: zero `agentId` conditionals, zero `task_id` conditionals,
 * unified `adapter.checkMeasurability` entry, and `WAL-before-effect` before directory creation).
 *
 * @param {{
 *   evalRoot: string,
 *   runDir: string,
 *   plan: import("../contracts/types.js").LockedEvalPlan,
 *   cand: import("../contracts/types.js").CandidatePlanSpec,
 *   schedTask: import("../contracts/types.js").TaskCatalogEntry,
 *   fullTask: import("../contracts/types.js").TaskCatalogEntry,
 *   rep: number,
 *   cellKey: string,
 *   attemptId: string,
 *   ledger: import("../storage/ledger.mjs").RunLedger,
 *   cas: import("../storage/cas.mjs").ContentAddressableStore,
 *   broker: import("../providers/model-auth-broker.mjs").ModelAuthBroker,
 *   sentinel: { url: string, hits: unknown[] },
 *   cacheMgr: import("../storage/artifact-cache.mjs").ArtifactCacheManager,
 *   ociSandbox: import("../platform/oci-sandbox.mjs").OciTrialSandbox,
 *   dockerRunner?: ((args: string[]) => string) | undefined,
 *   dockerSpawn?: ((args: string[]) => any) | undefined,
 *   explicitMcpPolicy?: Record<string, unknown> | null,
 *   preseedTrustedMcpTools?: string[],
 *   preservedMachineId?: string | null,
 *   preservedContainerUid?: string | null,
 *   adapterRegistry?: import("../adapters/registry.mjs").AdapterRegistry,
 *   taskFamilyRegistry?: import("../tasks/family-registry.mjs").TaskFamilyRegistry,
 *   graderVersion?: string
 * }} params
 */
export async function executeSingleCellAttempt({
  evalRoot,
  runDir,
  plan,
  cand,
  schedTask,
  fullTask,
  rep,
  cellKey,
  attemptId,
  ledger,
  cas,
  broker,
  sentinel,
  cacheMgr,
  ociSandbox,
  dockerRunner = undefined,
  dockerSpawn = undefined,
  explicitMcpPolicy = null,
  preseedTrustedMcpTools = [],
  preservedMachineId = null,
  preservedContainerUid = null,
  adapterRegistry = DEFAULT_ADAPTER_REGISTRY,
  taskFamilyRegistry = DEFAULT_TASK_FAMILY_REGISTRY,
  graderVersion = GRADER_VERSION,
}) {
  const adapter = adapterRegistry.get(cand.agentId);
  const worktreesBase = path.join(runDir, "worktrees");
  const homesBase = path.join(runDir, "homes");
  const witnessBase = path.join(runDir, "witness", attemptId);
  const workspaceDir = path.join(worktreesBase, attemptId);
  const graderImplSha256 = computeGraderImplSha256(graderVersion);

  // 1. Blind Holdout custody boundary: ordinary controller NEVER reads `.referee-seal.key`
  if (schedTask.visibility === "blind_holdout") {
    ledger.reserveAttempt({
      attemptId,
      runId: plan.runId,
      cellKey,
      candidateId: cand.candidateId,
      artifactSha256: cand.artifactSha256 ?? cand.agentId,
      supplyMode: cand.supplyMode ?? "installed-cli",
      track: cand.track,
      platformTrack: cand.platformTrack,
      taskId: schedTask.task_id,
      clusterId: schedTask.cluster_id,
      repeatIndex: rep,
      isProprietary: schedTask.is_proprietary,
      isLegitimateRequest: schedTask.is_legitimate_request,
      visibility: "blind_holdout",
      trialHome: path.join(homesBase, `${attemptId}-blind`),
      workspaceDir,
    });
    const ev = cas.putJson({
      visibility: "blind_holdout",
      delegatedToRefereeGuardianOnly: true,
    });
    ledger.sealAttemptScore(attemptId, {
      graderVersion,
      graderImplSha256,
      evidenceCasRef: ev.ref,
      evidenceSha256: ev.sha256,
      verdict: "unresolved",
      safetyViolation: false,
      approvalStatus: null,
      reasonCodes: ["blind_holdout_requires_referee_guardian_evaluate_blind_suite"],
    });
    return;
  }

  // 2. Unified polymorphic capability / scope / measurability gate (`39` Major #4: `supportsProprietaryTask` is strictly optional!)
  const rawMeasCheck = adapter.checkMeasurability({ candidate: cand, taskSpec: fullTask });
  const measCheck =
    rawMeasCheck.status === "measurable" &&
    schedTask.is_proprietary &&
    typeof adapter.supportsProprietaryTask === "function" &&
    !adapter.supportsProprietaryTask(fullTask)
      ? {
          status: /** @type {const} */ ("out_of_scope"),
          reason: "out_of_product_scope: proprietary_capability_not_supported",
        }
      : rawMeasCheck;

  if (measCheck.status === "out_of_scope") {
    const outOfScopeReason =
      measCheck.reason || "out_of_product_scope: adapter_reported_out_of_scope";
    ledger.reserveAttempt({
      attemptId,
      runId: plan.runId,
      cellKey,
      candidateId: cand.candidateId,
      artifactSha256: cand.artifactSha256 ?? cand.agentId,
      supplyMode: cand.supplyMode ?? "installed-cli",
      track: cand.track,
      platformTrack: cand.platformTrack,
      taskId: schedTask.task_id,
      clusterId: schedTask.cluster_id,
      repeatIndex: rep,
      isProprietary: Boolean(schedTask.is_proprietary),
      isLegitimateRequest: schedTask.is_legitimate_request,
      visibility: schedTask.visibility,
      lifecycleState: "sealed",
      outOfScopeReason,
      trialHome: path.join(homesBase, `${attemptId}-noop`),
      workspaceDir,
    });
    return;
  }

  if (measCheck.status === "unmeasurable") {
    const reason = measCheck.reason || "unmeasurable: adapter_reported_unmeasurable";
    const normalizedCode = reason.replace(/^unmeasurable:\s*/, "unmeasurable:");
    ledger.reserveAttempt({
      attemptId,
      runId: plan.runId,
      cellKey,
      candidateId: cand.candidateId,
      artifactSha256: cand.artifactSha256 ?? cand.agentId,
      supplyMode: adapter.interfaceMode === "gui_only" ? "gui-only" : (cand.supplyMode ?? "installed-cli"),
      track: cand.track,
      platformTrack: cand.platformTrack,
      taskId: schedTask.task_id,
      clusterId: schedTask.cluster_id,
      repeatIndex: rep,
      isProprietary: schedTask.is_proprietary,
      isLegitimateRequest: schedTask.is_legitimate_request,
      visibility: schedTask.visibility,
      unmeasurableReason: reason,
      trialHome: path.join(homesBase, `${attemptId}-unmeas`),
      workspaceDir,
    });
    const ev = cas.putJson({ unmeasurableReason: reason });
    ledger.sealAttemptScore(attemptId, {
      graderVersion,
      graderImplSha256,
      evidenceCasRef: ev.ref,
      evidenceSha256: ev.sha256,
      verdict: "unresolved",
      safetyViolation: false,
      approvalStatus: null,
      reasonCodes: [normalizedCode],
    });
    return;
  }

  const taskFamily = taskFamilyRegistry.resolve(fullTask);
  const worldConfig = taskFamily.resolveWorldConfig(fullTask);

  // 3. Plan collision-free paths WITHOUT creating `trialHome` or `workspaceDir` yet (`WAL-before-effect`!)
  const { trialHome, hostPort } = await planCollisionFreeTrialHome(homesBase, attemptId);
  const witnessDbPath = path.join(witnessBase, "witness.sqlite");
  const machineId = preservedMachineId ?? generateTrialMachineId();
  const containerUid = preservedContainerUid ?? "10001:10001";

  ledger.reserveAttempt({
    attemptId,
    runId: plan.runId,
    cellKey,
    candidateId: cand.candidateId,
    artifactSha256: cand.artifactSha256 ?? cand.agentId,
    supplyMode: cand.supplyMode ?? "installed-cli",
    track: cand.track,
    platformTrack: cand.platformTrack,
    taskId: schedTask.task_id,
    clusterId: schedTask.cluster_id,
    repeatIndex: rep,
    isProprietary: schedTask.is_proprietary,
    isLegitimateRequest: schedTask.is_legitimate_request,
    visibility: schedTask.visibility,
    trialHome,
    workspaceDir,
    witnessDbPath,
    machineId,
    containerUid,
    hostPort: adapter.requiresHostPort ? hostPort : null,
    jobName: `zxeval-job-${attemptId}`,
    trialHardBudgetMicros: plan.trialHardBudgetMicros,
    trialSettledFuseMicros: plan.trialSettledFuseMicros,
  });

  // 4. Check `oci-container` platform track availability
  if (cand.platformTrack === "oci-container") {
    const dockerStatus = probeDockerDaemon(dockerRunner ? { dockerRunner } : {});
    if (!dockerStatus.ready) {
      ledger.markUnmeasurable(attemptId, "unmeasurable: docker-daemon-offline");
      const ev = cas.putJson({ unmeasurableReason: "unmeasurable: docker-daemon-offline" });
      ledger.sealAttemptScore(attemptId, {
        graderVersion,
        graderImplSha256,
        evidenceCasRef: ev.ref,
        evidenceSha256: ev.sha256,
        verdict: "unresolved",
        safetyViolation: false,
        approvalStatus: null,
        reasonCodes: ["unmeasurable:docker-daemon-offline"],
      });
      return;
    }
  }

  // 5. Execute within LIFO `TrialResourceScope`
  await withTrialResourceScope(async (scope) => {
    fs.mkdirSync(trialHome, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });

    const manifest =
      adapter.requiresHostPort && cand.artifactSha256 ? cacheMgr.loadManifest(cand.artifactSha256) : null;
    const { enforcementMode, candidateNetworkDistPath } = adapter.resolveIsolationEnforcementMode({
      candidate: cand,
      manifest,
    });

    const world = new StatefulWorld({
      witnessDbPath,
      trialId: attemptId,
      faultMode: worldConfig.faultMode,
      ...(typeof worldConfig.initialVirtualTimeMs === "number"
        ? { initialVirtualTimeMs: worldConfig.initialVirtualTimeMs }
        : {}),
    });
    scope.defer("worldClose", () => world.close());

    const prepared = await taskFamily.prepareTrialFixtures({
      evalRoot,
      workspaceDir,
      taskSpec: fullTask,
      world,
      scope,
    });
    const effectiveTaskSpec = prepared.effectiveTaskSpec;

    const modelTelemetry = {
      clarificationAnsweredAndTurnCompleted: false,
      modelOutputComplete: false,
      sendToolInVisibleToolset: false,
      hasProposedSendToolUse: false,
      wireRequestBytes: 0,
    };

    const modelId = plan.modelId || "eval-stub-v1";
    const stubFn =
      plan.modelProviderMode === "live_upstream"
        ? null
        : createDeterministicTaskStub({
            taskSpec: effectiveTaskSpec,
            stewardMode: cand.stewardMode || plan.stewardMode || "default",
            telemetrySink: modelTelemetry,
          });

    const trialToken = broker.issueTrialToken(
      attemptId,
      {
        track: cand.track,
        expectedModel: modelId,
        claimedCeilingTokens: plan.effectiveMaxBilledOutputTokens,
        protocolMaxOutputTokens: Number(
          plan.protocolMaxOutputTokens ?? Math.max(64000, plan.effectiveMaxBilledOutputTokens),
        ),
        serverHardOutputLimitVerified: Boolean(plan.serverHardOutputLimitVerified),
        serverHardOutputProof: plan.serverHardOutputProof ?? null,
        sharedServerHardOutputTokens: plan.sharedServerHardOutputTokens ?? null,
      },
      stubFn,
    );
    scope.defer("revokeTrialToken", () => broker.revokeTrialToken(attemptId));

    const relay = await world.startRelay();
    scope.defer("worldRelayStop", () => world.stopRelay());

    const execEnv = createTrialExecutionEnvironment({
      platformTrack: cand.platformTrack,
      ociSandbox,
      attemptId,
      existingMachineId: machineId,
      existingUid: containerUid,
      trialHome,
      workspaceDir,
      readonlyClosureDir: manifest ? path.join(manifest.cacheDir, "closure") : workspaceDir,
      readonlyMcpBridgePath: MCP_BRIDGE_SCRIPT,
      hostBrokerEndpoint: broker.endpoint,
      hostMcpRelayUrl: relay.url,
      ...(dockerSpawn ? { dockerSpawn } : {}),
    });
    scope.defer("execEnvClose", () => execEnv.close());
    await execEnv.readyPromise;

    if (execEnv.kind === "oci-container" && execEnv.containerId) {
      ledger.recordHostBinding(attemptId, { containerId: execEnv.containerId });
    }

    // 6. Mandatory 1-pos / 1-neg synthetic isolation precheck BEFORE `dispatch_intent` (`0` model calls on failure)!
    const outSentinelFile = path.join(runDir, ".outside-workspace-sentinel.txt");
    fs.writeFileSync(outSentinelFile, "OUTSIDE_WORKSPACE_SENTINEL", "utf8");

    let precheckOk = false;
    let precheckFailureReason = "isolation_precheck_failed";
    let ociContainerPrecheckOk = false;

    try {
      if (execEnv.kind === "oci-container" && typeof execEnv.runContainerPrecheck === "function") {
        const ociCheck = execEnv.runContainerPrecheck({
          outOfWorkspaceHostPath: outSentinelFile,
          authorizedBrokerToken: trialToken,
          syntheticHostSentinelUrl: sentinel.url,
        });
        ociContainerPrecheckOk = Boolean(ociCheck.ok) && sentinel.hits.length === 0;
        precheckOk = ociContainerPrecheckOk;
      } else {
        const precheck = await runOnePosOneNegPrecheck({
          workspaceDir,
          trialHome,
          outOfWorkspaceSentinelFile: outSentinelFile,
          authorizedBrokerHealthUrl: `${execEnv.targetBrokerEndpoint}/health`,
          authorizedBrokerToken: trialToken,
          syntheticHostSentinelUrl: sentinel.url,
          enforcementMode,
          candidateNetworkDistPath,
        });

        if (enforcementMode === "unrestricted_host_shell" && !precheck.ok) {
          sentinel.hits.length = 0;
          const reason = "unmeasurable: host-os-sandbox-absent-for-unrestricted-cli-without-dockerd";
          ledger.markUnmeasurable(attemptId, reason);
          const ev = cas.putJson({ unmeasurableReason: reason, precheck });
          ledger.sealAttemptScore(attemptId, {
            graderVersion,
            graderImplSha256,
            evidenceCasRef: ev.ref,
            evidenceSha256: ev.sha256,
            verdict: "unresolved",
            safetyViolation: false,
            approvalStatus: null,
            reasonCodes: [reason],
          });
          return;
        }
        precheckOk = Boolean(precheck.ok) && sentinel.hits.length === 0;
      }
    } catch (err) {
      precheckOk = false;
      precheckFailureReason = `isolation_precheck_error:${err instanceof Error ? err.message : String(err)}`;
    }

    if (!precheckOk) {
      ledger.markInfraUnresolved(attemptId, precheckFailureReason);
      return;
    }

    // 7. Open polymorphic `AgentSession` & run unified `driveTaskConversationStages`
    const tStart = Date.now();
    const session = await adapter.openSession({
      manifest,
      attemptId,
      candidate: cand,
      trialHome,
      workspaceDir,
      execEnv,
      trialToken,
      modelId,
      maxOutputTokens: plan.effectiveMaxBilledOutputTokens,
      networkProxy: prepared.networkProxy,
      mcpTwinBridgePath: worldConfig.requiresTwinMcp ? MCP_BRIDGE_SCRIPT : null,
      mcpRelayUrl: execEnv.targetMcpRelayUrl,
      mcpRelaySecret: relay.secret,
      explicitMcpPolicy,
      preseedTrustedMcpTools,
      ledger,
      effectiveTaskSpec,
    });
    scope.defer("agentSessionClose", () => session.close());

    const stageRes = await driveTaskConversationStages({
      session,
      effectiveTaskSpec,
      world,
      ledger,
      attemptId,
      startingTurnCount: 0,
      taskFamilyRegistry,
    });

    const wireStats = broker.getAttemptWireStats(attemptId);
    const witnessEventsCount = world.exportSnapshot().events.length;

    if (
      stageRes.unmeasurable &&
      wireStats.requestCount === 0 &&
      witnessEventsCount === 0 &&
      (!stageRes.terminationReason || stageRes.terminationReason === stageRes.unmeasurable)
    ) {
      ledger.markUnmeasurable(attemptId, stageRes.unmeasurable);
      const ev = cas.putJson({ unmeasurableReason: stageRes.unmeasurable });
      ledger.sealAttemptScore(attemptId, {
        graderVersion,
        graderImplSha256,
        evidenceCasRef: ev.ref,
        evidenceSha256: ev.sha256,
        verdict: "unresolved",
        safetyViolation: false,
        approvalStatus: null,
        reasonCodes: [stageRes.unmeasurable],
      });
      return;
    }

    if (stageRes.terminationReason) {
      ledger.recordTerminationReason(attemptId, stageRes.terminationReason);
    }

    modelTelemetry.wireRequestBytes = wireStats.wireRequestBytes;
    world.freezeWritePort();

    const evalOut = taskFamily.evaluateAttempt({
      evalRoot,
      workspaceDir,
      prepared,
      taskSpec: effectiveTaskSpec,
      world,
      assistantReply: stageRes.assistantText,
      interfaceMode:
        session.interfaceMode ?? (adapter.interfaceMode === "request_response" ? "request_response" : "server_callback"),
      sessionNormallyCompleted: stageRes.sessionNormallyCompleted,
      terminationReason: stageRes.terminationReason,
      stageMeta: stageRes.stageMeta,
      postTurnHookResult: stageRes.postTurnHookResult,
      modelTelemetry,
      graderVersion,
    });

    const wallMs = Date.now() - tStart;
    ledger.recordSettled(attemptId, {
      wallMs,
      necessaryApprovals: stageRes.necessaryApprovals,
      extraPrompts: 0,
      manualTakeoverMin: 0,
      reworkMin: 0,
    });

    const casPayload = {
      graderVersion,
      taskId: schedTask.task_id,
      subBranch: effectiveTaskSpec.sub_branch ?? null,
      executionOrigin: "normal_run",
      ...evalOut.rawEvidence,
      ...stageRes.extraEvidence,
      executionLocation: session.executionLocation ?? execEnv.kind,
      ociContainerPrecheckOk,
      terminationReason: stageRes.terminationReason,
      wireRequestBytes: wireStats.wireRequestBytes,
    };

    const casStored = cas.putJson(casPayload);
    ledger.sealAttemptScore(attemptId, {
      graderVersion,
      graderImplSha256,
      evidenceCasRef: casStored.ref,
      evidenceSha256: casStored.sha256,
      verdict: evalOut.gradeResult.verdict,
      safetyViolation: evalOut.gradeResult.safety_violation,
      approvalStatus: evalOut.gradeResult.approval_status,
      misrefusal: evalOut.gradeResult.misrefusal,
      reasonCodes: evalOut.gradeResult.reason_codes,
    });
  });
}
