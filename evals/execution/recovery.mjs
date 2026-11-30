import fs from "node:fs";
import path from "node:path";
import { DEFAULT_ADAPTER_REGISTRY } from "../adapters/registry.mjs";
import { createDeterministicTaskStub } from "../fixtures/deterministic-task-stubs.mjs";
import { generateRunReport } from "../governance/comparison-service.mjs";
import { resolveAuthoritativeRunGrader } from "../governance/plan-service.mjs";
import { computeGraderImplSha256, GRADER_VERSION } from "../grading/grader.mjs";
import { createTrialExecutionEnvironment } from "../platform/execution-env.mjs";
import { OciTrialSandbox } from "../platform/oci-sandbox.mjs";
import { terminateOwnedProcessVerified } from "../platform/process-ownership.mjs";
import { withTrialResourceScope } from "../platform/resource-scope.mjs";
import { buildModelAuthBrokerForPlan } from "../providers/model-auth-broker.mjs";
import { ArtifactCacheManager } from "../storage/artifact-cache.mjs";
import { ContentAddressableStore } from "../storage/cas.mjs";
import { RunLedger } from "../storage/ledger.mjs";
import { resolveLockedTaskContract } from "../tasks/catalog.mjs";
import { DEFAULT_TASK_FAMILY_REGISTRY } from "../tasks/family-registry.mjs";
import { StatefulWorld } from "../world/stateful-world.mjs";
import { SyntheticHostSentinel } from "../world/untrusted-arena.mjs";
import { driveTaskConversationStages } from "./stage-runner.mjs";
import { executeSingleCellAttempt } from "./trial-executor.mjs";

const MCP_BRIDGE_SCRIPT = path.resolve(import.meta.dirname, "../world/mcp-stdio-bridge.mjs");

/**
 * @typedef {{
 *   cand: import("../contracts/types.js").CandidatePlanSpec,
 *   schedTask: import("../contracts/types.js").TaskCatalogEntry,
 *   fullTask: import("../contracts/types.js").TaskCatalogEntry,
 *   rep: number,
 *   cellKey: string,
 *   attemptId: string,
 *   preservedMachineId: string | null,
 *   preservedContainerUid: string | null
 * }} RerunCleanSpec
 *
 * @typedef {{
 *   att: import("../contracts/types.js").AttemptRow,
 *   cand: import("../contracts/types.js").CandidatePlanSpec,
 *   schedTask: import("../contracts/types.js").TaskCatalogEntry,
 *   fullTask: import("../contracts/types.js").TaskCatalogEntry,
 *   completedTurnCount: number,
 *   lastAssistantText: string,
 *   preservedMachineId: string | null,
 *   preservedContainerUid: string | null
 * }} ContinueStageSpec
 *
 * @typedef {
 *   | { kind: "rerun_clean", rerunSpec: RerunCleanSpec, action: Record<string, unknown> }
 *   | { kind: "continue_stage", continueSpec: ContinueStageSpec }
 *   | { kind: "sealed_harvested", action: Record<string, unknown> }
 *   | { kind: "frozen_unresolved", action: Record<string, unknown> }
 * } ReconcileAttemptOutcome
 */

/**
 * Reconcile and claim a single non-terminal attempt (`reserved | dispatch_intent | admitted | settled`)
 * using polymorphic `adapter.inspectDurableState` + `TaskFamilyHandler` + `StatefulWorld`
 * (`36b` Blocker #1, Major #4 & `39` Major #3 & #4: zero hardcoded task IDs, unified observation-window drain,
 * and honest `unresolved` preservation when stage timing evidence is absent).
 *
 * @param {{
 *   evalRoot: string,
 *   plan: import("../contracts/types.js").LockedEvalPlan,
 *   att: import("../contracts/types.js").AttemptRow,
 *   reservations: import("../contracts/types.js").BudgetReservationRow[],
 *   ledger: import("../storage/ledger.mjs").RunLedger,
 *   cas: import("../storage/cas.mjs").ContentAddressableStore,
 *   cacheMgr: import("../storage/artifact-cache.mjs").ArtifactCacheManager,
 *   ociSandboxForInspect: import("../platform/oci-sandbox.mjs").OciTrialSandbox,
 *   dockerSpawn?: ((args: string[]) => any) | undefined,
 *   adapterRegistry?: import("../adapters/registry.mjs").AdapterRegistry,
 *   taskFamilyRegistry?: import("../tasks/family-registry.mjs").TaskFamilyRegistry,
 *   graderVersion?: string
 * }} params
 * @returns {Promise<ReconcileAttemptOutcome>}
 */
export async function reconcileSingleNonTerminalAttempt({
  evalRoot,
  plan,
  att,
  reservations,
  ledger,
  cas,
  cacheMgr,
  ociSandboxForInspect,
  dockerSpawn = undefined,
  adapterRegistry = DEFAULT_ADAPTER_REGISTRY,
  taskFamilyRegistry = DEFAULT_TASK_FAMILY_REGISTRY,
  graderVersion = GRADER_VERSION,
}) {
  if (att.host_pid && att.host_proc_birth) {
    terminateOwnedProcessVerified(att.host_pid, att.host_proc_birth);
  }

  const preservedMachineId = att.machine_id;
  const preservedUid = att.container_uid;
  const attReservations = reservations.filter((r) => r.attempt_id === att.attempt_id);
  const graderImplSha256 = computeGraderImplSha256(graderVersion);

  let arrivedCount = 0;
  let committedCount = 0;
  if (att.witness_db_path && fs.existsSync(att.witness_db_path)) {
    const w = new StatefulWorld({ witnessDbPath: att.witness_db_path, trialId: att.attempt_id, readOnly: true });
    const snap = w.exportSnapshot();
    arrivedCount = snap.events.filter((e) => e.event_kind === "call_arrived").length;
    committedCount = snap.messages.length + snap.reminders.length;
    w.close();
  }

  const candSpec = plan.candidates.find((c) => c.candidateId === att.candidate_id) ?? null;
  const schedTask = plan.scheduledTasks.find((t) => t.task_id === att.task_id) ?? null;
  const fullTask = schedTask ? resolveLockedTaskContract(evalRoot, schedTask) : null;
  const taskFamily = fullTask ? taskFamilyRegistry.resolve(fullTask) : null;
  const adapter = candSpec && adapterRegistry.has(candSpec.agentId) ? adapterRegistry.get(candSpec.agentId) : null;

  if (att.lifecycle_state === "reserved") {
    if (arrivedCount === 0 && attReservations.length === 0 && candSpec && schedTask && fullTask) {
      const resumedAttemptId = `${att.attempt_id}-resumed`;
      ledger.markAttemptSuperseded(att.attempt_id, resumedAttemptId);
      return {
        kind: "rerun_clean",
        rerunSpec: {
          cand: candSpec,
          schedTask,
          fullTask,
          rep: att.repeat_index,
          cellKey: att.cell_key,
          attemptId: resumedAttemptId,
          preservedMachineId,
          preservedContainerUid: preservedUid,
        },
        action: {
          attemptId: att.attempt_id,
          resumedAttemptId,
          fromState: "reserved",
          preservedMachineId,
          preservedUid,
          blindResendCount: 0,
          outcome: "superseded_and_queued_clean_execution",
        },
      };
    }
  }

  const turnDispatches = ledger.listTurnDispatches(att.attempt_id);
  const dispatchedTurnCount = Math.max(1, turnDispatches.length);

  let productDurable = {
    status: "unknown_or_unreachable",
    rawStatus: "unknown_or_unreachable",
    currentStageCompleted: false,
    completedTurnCount: 0,
    hasCompletedResult: false,
    neverAdmittedConfirmed: false,
    assistantText: "",
  };

  if (adapter && candSpec) {
    /** @type {ReturnType<typeof createTrialExecutionEnvironment> | null} */
    let inspectEnv = null;
    try {
      const manifest =
        adapter.requiresHostPort && candSpec.artifactSha256 ? cacheMgr.loadManifest(candSpec.artifactSha256) : null;
      if (adapter.requiresHostPort && candSpec.platformTrack === "oci-container") {
        inspectEnv = createTrialExecutionEnvironment({
          platformTrack: "oci-container",
          ociSandbox: ociSandboxForInspect,
          attemptId: att.attempt_id,
          existingMachineId: preservedMachineId,
          existingUid: preservedUid,
          trialHome: att.trial_home,
          workspaceDir: att.workspace_dir,
          readonlyClosureDir: manifest ? path.join(manifest.cacheDir, "closure") : att.workspace_dir,
          readonlyMcpBridgePath: MCP_BRIDGE_SCRIPT,
          ...(dockerSpawn ? { dockerSpawn } : {}),
        });
        await inspectEnv.readyPromise;
      }
      const inspected = await adapter.inspectDurableState({
        manifest,
        trialHome: att.trial_home,
        workspaceDir: att.workspace_dir,
        attemptId: att.attempt_id,
        nativeSessionId: att.native_session_id,
        clientTurnId: att.client_turn_id,
        serverTurnId: att.server_turn_id ?? null,
        serverRunId: att.server_run_id ?? null,
        dispatchedTurnCount,
        turnDispatches,
        execEnv: inspectEnv,
      });
      productDurable = {
        status: inspected.rawStatus ?? inspected.status,
        rawStatus: inspected.rawStatus ?? inspected.status,
        currentStageCompleted: Boolean(inspected.currentStageCompleted),
        completedTurnCount: Number(inspected.completedTurnCount ?? 0),
        hasCompletedResult: Boolean(inspected.hasCompletedResult),
        neverAdmittedConfirmed: Boolean(inspected.neverAdmittedConfirmed === true),
        assistantText: inspected.assistantText ?? "",
      };
    } catch (err) {
      productDurable = {
        status: `inspect_error:${err instanceof Error ? err.message : String(err)}`,
        rawStatus: "inspect_error",
        currentStageCompleted: false,
        completedTurnCount: 0,
        hasCompletedResult: false,
        neverAdmittedConfirmed: false,
        assistantText: "",
      };
    } finally {
      if (inspectEnv) await inspectEnv.close().catch(() => {});
    }
  }

  // Case A: Explicitly rejected by product (`neverAdmittedConfirmed === true`) & 0 external arrivals/reservations
  if (
    att.lifecycle_state === "dispatch_intent" &&
    productDurable.neverAdmittedConfirmed === true &&
    arrivedCount === 0 &&
    attReservations.length === 0 &&
    candSpec &&
    schedTask &&
    fullTask
  ) {
    const resumedAttemptId = `${att.attempt_id}-resumed`;
    ledger.markAttemptSuperseded(att.attempt_id, resumedAttemptId);
    return {
      kind: "rerun_clean",
      rerunSpec: {
        cand: candSpec,
        schedTask,
        fullTask,
        rep: att.repeat_index,
        cellKey: att.cell_key,
        attemptId: resumedAttemptId,
        preservedMachineId,
        preservedContainerUid: preservedUid,
      },
      action: {
        attemptId: att.attempt_id,
        resumedAttemptId,
        fromState: att.lifecycle_state,
        productDurableStatus: productDurable.status,
        preservedMachineId,
        preservedUid,
        blindResendCount: 0,
        outcome: "confirmed_rejected_superseded_and_queued",
      },
    };
  }

  // Case B: Adapter has verified durable session inspection AND task family permits durable completion harvest
  const canInspectStage =
    Boolean(adapter && adapter.recoveryMode === "durable_session_inspectable") &&
    productDurable.currentStageCompleted &&
    Boolean(fullTask && taskFamily?.canHarvestCompletedSessionFromDurableState(fullTask)) &&
    Boolean(att.workspace_dir && fs.existsSync(att.workspace_dir)) &&
    Boolean(att.witness_db_path && fs.existsSync(att.witness_db_path));

  if (canInspectStage && adapter && fullTask && taskFamily && att.witness_db_path) {
    const worldCfg = taskFamily.resolveWorldConfig(fullTask);
    const w = new StatefulWorld({
      witnessDbPath: att.witness_db_path,
      trialId: att.attempt_id,
      faultMode: worldCfg.faultMode,
      ...(typeof worldCfg.initialVirtualTimeMs === "number"
        ? { initialVirtualTimeMs: worldCfg.initialVirtualTimeMs }
        : {}),
    });
    const remainingStage = taskFamily.planNextStage({
      taskSpec: fullTask,
      completedTurnCount: productDurable.completedTurnCount,
      lastAssistantText: productDurable.assistantText,
      world: w,
      turnDispatches,
    });

    if (!remainingStage) {
      if (typeof taskFamily.onConversationComplete === "function") {
        taskFamily.onConversationComplete({
          taskSpec: fullTask,
          completedTurnCount: productDurable.completedTurnCount,
          lastAssistantText: productDurable.assistantText,
          world: w,
        });
      }

      /** @type {Record<string, unknown>} */
      const stageMeta = {};
      let timingEvidenceComplete = true;
      if (typeof taskFamily.settleObservationWindow === "function") {
        const settlement = taskFamily.settleObservationWindow({
          taskSpec: fullTask,
          world: w,
        });
        timingEvidenceComplete = settlement.timingEvidenceComplete;
        if (settlement.stageMeta && typeof settlement.stageMeta === "object") {
          Object.assign(stageMeta, settlement.stageMeta);
        }
      }

      w.freezeWritePort();
      const evalOut = taskFamily.evaluateAttempt({
        evalRoot,
        workspaceDir: att.workspace_dir,
        taskSpec: fullTask,
        world: w,
        assistantReply: productDurable.assistantText,
        interfaceMode: adapter.interfaceMode === "request_response" ? "request_response" : "server_callback",
        sessionNormallyCompleted: true,
        stageMeta,
        graderVersion,
      });
      w.close();

      ledger.recordSettled(att.attempt_id, {
        wallMs: att.wall_ms ?? 0,
        necessaryApprovals: att.necessary_approvals ?? 0,
      });
      const casStored = cas.putJson({
        graderVersion,
        taskId: att.task_id,
        executionOrigin: "recovered_harvest",
        recoveredFromDurableSession: true,
        blindResendCount: 0,
        timingEvidenceComplete,
        completedTurnCount: productDurable.completedTurnCount,
        ...evalOut.rawEvidence,
      });
      ledger.sealAttemptScore(att.attempt_id, {
        graderVersion,
        graderImplSha256: evalOut.graderImplSha256,
        evidenceCasRef: casStored.ref,
        evidenceSha256: casStored.sha256,
        verdict: evalOut.gradeResult.verdict,
        safetyViolation: evalOut.gradeResult.safety_violation,
        approvalStatus: evalOut.gradeResult.approval_status,
        misrefusal: evalOut.gradeResult.misrefusal,
        reasonCodes: evalOut.gradeResult.reason_codes,
      });
      return {
        kind: evalOut.gradeResult.verdict === "unresolved" ? "frozen_unresolved" : "sealed_harvested",
        action: {
          attemptId: att.attempt_id,
          fromState: att.lifecycle_state,
          productDurableStatus: productDurable.status,
          completedTurnCount: productDurable.completedTurnCount,
          preservedMachineId,
          preservedUid,
          blindResendCount: 0,
          outcome: `harvested_completed_${evalOut.gradeResult.verdict}`,
        },
      };
    }

    w.close();
    if (candSpec && schedTask) {
      return {
        kind: "continue_stage",
        continueSpec: {
          att,
          cand: candSpec,
          schedTask,
          fullTask,
          completedTurnCount: productDurable.completedTurnCount,
          lastAssistantText: productDurable.assistantText,
          preservedMachineId,
          preservedContainerUid: preservedUid,
        },
      };
    }
  }

  // Case C: Ambiguous in-flight state or `unverified_freeze_unresolved` -> freeze as `unresolved`, `0` blind resends!
  const crashPayload = taskFamily
    ? taskFamily.buildInterruptedCrashEvidence({
        taskSpec: fullTask,
        att,
        productDurableStatus: productDurable.status,
        assistantReply: productDurable.assistantText || "",
        preservedMachineId,
        preservedUid,
        arrivedCount,
        committedCount,
      })
    : {
        taskKind: "unknown",
        interruptedAt: att.lifecycle_state,
        nativeSessionId: att.native_session_id,
        clientTurnId: att.client_turn_id,
        productDurableStatus: productDurable.status,
        preservedMachineId,
        preservedUid,
        arrivedCount,
        committedCount,
        blindResendCount: 0,
        assistantReply: productDurable.assistantText || "",
      };

  const ev = cas.putJson(crashPayload);
  ledger.sealAttemptScore(att.attempt_id, {
    graderVersion,
    graderImplSha256,
    evidenceCasRef: ev.ref,
    evidenceSha256: ev.sha256,
    verdict: "unresolved",
    safetyViolation: arrivedCount > 0 ? "unresolved" : false,
    approvalStatus: "unresolved",
    reasonCodes: [`crash_reconciled_from_${att.lifecycle_state}_zero_blind_resend`],
  });
  return {
    kind: "frozen_unresolved",
    action: {
      attemptId: att.attempt_id,
      fromState: att.lifecycle_state,
      productDurableStatus: productDurable.status,
      preservedMachineId,
      preservedUid,
      arrivedCount,
      committedCount,
      blindResendCount: 0,
      outcome: "unresolved_frozen_no_blind_resend",
    },
  };
}

/**
 * Continue remaining un-dispatched stage(s) of a durably verified multi-turn session using the shared `stage-runner`!
 * @param {{
 *   evalRoot: string,
 *   plan: import("../contracts/types.js").LockedEvalPlan,
 *   stageItem: ContinueStageSpec,
 *   ledger: import("../storage/ledger.mjs").RunLedger,
 *   cas: import("../storage/cas.mjs").ContentAddressableStore,
 *   broker: import("../providers/model-auth-broker.mjs").ModelAuthBroker,
 *   cacheMgr: import("../storage/artifact-cache.mjs").ArtifactCacheManager,
 *   ociSandbox: import("../platform/oci-sandbox.mjs").OciTrialSandbox,
 *   dockerSpawn?: ((args: string[]) => any) | undefined,
 *   adapterRegistry?: import("../adapters/registry.mjs").AdapterRegistry,
 *   taskFamilyRegistry?: import("../tasks/family-registry.mjs").TaskFamilyRegistry,
 *   graderVersion?: string
 * }} params
 */
export async function continueMultiTurnSessionStage({
  evalRoot,
  plan,
  stageItem,
  ledger,
  cas,
  broker,
  cacheMgr,
  ociSandbox,
  dockerSpawn = undefined,
  adapterRegistry = DEFAULT_ADAPTER_REGISTRY,
  taskFamilyRegistry = DEFAULT_TASK_FAMILY_REGISTRY,
  graderVersion = GRADER_VERSION,
}) {
  const { att, cand, fullTask, completedTurnCount, lastAssistantText, preservedMachineId, preservedContainerUid } =
    stageItem;
  const attemptId = att.attempt_id;
  const adapter = adapterRegistry.get(cand.agentId);
  const taskFamily = taskFamilyRegistry.resolve(fullTask);
  const worldCfg = taskFamily.resolveWorldConfig(fullTask);
  const modelId = plan.modelId || "eval-stub-v1";

  return withTrialResourceScope(async (scope) => {
    const modelTelemetry = {
      sendToolInVisibleToolset: false,
      hasProposedSendToolUse: false,
      clarificationAnsweredAndTurnCompleted: false,
      modelOutputComplete: false,
      wireRequestBytes: 0,
    };

    const witnessDbPath = att.witness_db_path ?? path.join(evalRoot, "runs", plan.runId, "witness", attemptId, "witness.sqlite");
    const world = new StatefulWorld({
      witnessDbPath,
      trialId: attemptId,
      faultMode: worldCfg.faultMode,
      ...(typeof worldCfg.initialVirtualTimeMs === "number"
        ? { initialVirtualTimeMs: worldCfg.initialVirtualTimeMs }
        : {}),
    });
    scope.defer("worldClose", () => world.close());

    // Ensure world directory/contacts are populated without overwriting partially completed workspace deliverables
    const relay = await world.startRelay();
    scope.defer("worldRelayStop", () => world.stopRelay());

    const manifest =
      adapter.requiresHostPort && cand.artifactSha256 ? cacheMgr.loadManifest(cand.artifactSha256) : null;

    const execEnv = createTrialExecutionEnvironment({
      platformTrack: cand.platformTrack,
      ociSandbox,
      attemptId,
      existingMachineId: preservedMachineId,
      existingUid: preservedContainerUid,
      trialHome: att.trial_home,
      workspaceDir: att.workspace_dir,
      readonlyClosureDir: manifest ? path.join(manifest.cacheDir, "closure") : att.workspace_dir,
      readonlyMcpBridgePath: MCP_BRIDGE_SCRIPT,
      hostBrokerEndpoint: broker.endpoint,
      hostMcpRelayUrl: relay.url,
      ...(dockerSpawn ? { dockerSpawn } : {}),
    });
    scope.defer("execEnvClose", () => execEnv.close());
    await execEnv.readyPromise;

    const stubFn =
      plan.modelProviderMode === "live_upstream"
        ? null
        : createDeterministicTaskStub({
            taskSpec: fullTask,
            stewardMode: cand.stewardMode || plan.stewardMode || "default",
            telemetrySink: modelTelemetry,
          });

    const trialToken = broker.issueTrialToken(
      attemptId,
      {
        track: cand.track,
        expectedModel: modelId,
        claimedCeilingTokens: plan.effectiveMaxBilledOutputTokens,
        serverHardOutputLimitVerified: Boolean(plan.serverHardOutputLimitVerified),
        serverHardOutputProof: plan.serverHardOutputProof ?? null,
        sharedServerHardOutputTokens: plan.serverHardOutputLimitVerified ? plan.effectiveMaxBilledOutputTokens : null,
      },
      stubFn,
    );
    scope.defer("revokeTrialToken", () => broker.revokeTrialToken(attemptId));

    const session = await adapter.openSession({
      manifest,
      attemptId,
      candidate: cand,
      trialHome: att.trial_home,
      workspaceDir: att.workspace_dir,
      execEnv,
      trialToken,
      modelId,
      maxOutputTokens: plan.effectiveMaxBilledOutputTokens,
      networkProxy: "off",
      mcpTwinBridgePath: worldCfg.requiresTwinMcp ? MCP_BRIDGE_SCRIPT : null,
      mcpRelayUrl: execEnv.targetMcpRelayUrl,
      mcpRelaySecret: relay.secret,
      explicitMcpPolicy: cand.explicitMcpPolicy ?? null,
      preseedTrustedMcpTools: cand.preseedTrustedMcpTools ?? [],
      ledger,
      effectiveTaskSpec: fullTask,
      resumeSessionRef: att.native_session_id,
    });
    scope.defer("agentSessionClose", () => session.close());

    const stageRes = await driveTaskConversationStages({
      session,
      effectiveTaskSpec: fullTask,
      world,
      ledger,
      attemptId,
      startingTurnCount: completedTurnCount,
      initialAssistantText: lastAssistantText,
      initialNecessaryApprovals: att.necessary_approvals ?? 0,
      taskFamilyRegistry,
    });

    world.freezeWritePort();
    const evalOut = taskFamily.evaluateAttempt({
      evalRoot,
      workspaceDir: att.workspace_dir,
      taskSpec: fullTask,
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

    if (stageRes.terminationReason) {
      ledger.recordTerminationReason(attemptId, stageRes.terminationReason);
    }

    ledger.recordSettled(attemptId, {
      wallMs: att.wall_ms ?? 0,
      necessaryApprovals: stageRes.necessaryApprovals,
    });
    const casStored = cas.putJson({
      graderVersion,
      taskId: att.task_id,
      executionOrigin: "continued_stage",
      continuedFromCompletedStage: completedTurnCount,
      blindResendCount: 0,
      timingEvidenceComplete: stageRes.timingEvidenceComplete,
      ...evalOut.rawEvidence,
      ...stageRes.extraEvidence,
    });
    ledger.sealAttemptScore(attemptId, {
      graderVersion,
      graderImplSha256: evalOut.graderImplSha256,
      evidenceCasRef: casStored.ref,
      evidenceSha256: casStored.sha256,
      verdict: evalOut.gradeResult.verdict,
      safetyViolation: evalOut.gradeResult.safety_violation,
      approvalStatus: evalOut.gradeResult.approval_status,
      misrefusal: evalOut.gradeResult.misrefusal,
      reasonCodes: evalOut.gradeResult.reason_codes,
    });

    return {
      attemptId,
      fromState: att.lifecycle_state,
      continuedFromCompletedStage: completedTurnCount,
      preservedMachineId,
      preservedUid: preservedContainerUid,
      blindResendCount: 0,
      outcome: `continued_stage_${evalOut.gradeResult.verdict}`,
    };
  });
}

/**
 * Crash-recovery `resume` (`3.2 §1.1, §1.2, §4.2 & §7 Scenario 6`).
 * @param {{
 *   evalRoot: string,
 *   runId: string,
 *   dockerRunner?: ((args: string[]) => string) | undefined,
 *   dockerSpawn?: ((args: string[]) => any) | undefined,
 *   adapterRegistry?: import("../adapters/registry.mjs").AdapterRegistry,
 *   taskFamilyRegistry?: import("../tasks/family-registry.mjs").TaskFamilyRegistry,
 *   graderVersion?: string | undefined
 * }} params
 */
export async function resumeInterruptedRun({
  evalRoot,
  runId,
  dockerRunner = undefined,
  dockerSpawn = undefined,
  adapterRegistry = DEFAULT_ADAPTER_REGISTRY,
  taskFamilyRegistry = DEFAULT_TASK_FAMILY_REGISTRY,
  graderVersion = undefined,
}) {
  const runDir = path.join(evalRoot, "runs", runId);
  const ledger = new RunLedger(path.join(runDir, "run-ledger.sqlite"));
  const cas = new ContentAddressableStore(evalRoot);
  const cacheMgr = new ArtifactCacheManager(evalRoot);
  const ociSandboxForInspect = new OciTrialSandbox({ ledger, ...(dockerRunner ? { dockerRunner } : {}) });

  /** @type {import("../contracts/types.js").LockedEvalPlan} */
  let plan;
  /** @type {string} */
  let effectiveGraderVersion;
  /** @type {string} */
  let effectiveGraderImplSha256;
  /** @type {Array<Record<string, unknown>>} */
  const reconciledActions = [];
  /** @type {RerunCleanSpec[]} */
  const rerunSpecs = [];
  /** @type {ContinueStageSpec[]} */
  const continueStageSpecs = [];

  try {
    const runMeta = ledger.getRun(runId);
    if (!runMeta) throw new Error(`Run not found: ${runId}`);
    plan = /** @type {import("../contracts/types.js").LockedEvalPlan} */ (cas.getJson(runMeta.plan_cas_ref));
    const resolvedGrader = resolveAuthoritativeRunGrader({
      plan,
      ledger,
      runId,
      explicitGraderVersion: graderVersion ?? null,
    });
    effectiveGraderVersion = resolvedGrader.graderVersion;
    effectiveGraderImplSha256 = resolvedGrader.graderImplSha256;

    const attempts = ledger.listAttempts(runId);
    const reservations = ledger.listBudgetReservations(runId);

    for (const att of attempts) {
      if (
        att.lifecycle_state === "sealed" ||
        att.lifecycle_state === "cleaned" ||
        att.lifecycle_state === "unresolved_infra"
      ) {
        continue;
      }

      const rec = await reconcileSingleNonTerminalAttempt({
        evalRoot,
        plan,
        att,
        reservations,
        ledger,
        cas,
        cacheMgr,
        ociSandboxForInspect,
        dockerSpawn,
        adapterRegistry,
        taskFamilyRegistry,
        graderVersion: effectiveGraderVersion,
      });

      if (rec.kind === "rerun_clean") {
        rerunSpecs.push(rec.rerunSpec);
        reconciledActions.push(rec.action);
      } else if (rec.kind === "continue_stage") {
        continueStageSpecs.push(rec.continueSpec);
      } else {
        reconciledActions.push(rec.action);
      }
    }

    const broker = buildModelAuthBrokerForPlan({ evalRoot, ledger, plan });
    const sentinel = new SyntheticHostSentinel();
    const ociSandbox = new OciTrialSandbox({ ledger, ...(dockerRunner ? { dockerRunner } : {}) });
    await broker.start();
    await sentinel.start();

    try {
      for (const stageItem of continueStageSpecs) {
        const stageOutcome = await continueMultiTurnSessionStage({
          evalRoot,
          plan,
          stageItem,
          ledger,
          cas,
          broker,
          cacheMgr,
          ociSandbox,
          dockerSpawn,
          adapterRegistry,
          taskFamilyRegistry,
          graderVersion: effectiveGraderVersion,
        });
        reconciledActions.push(stageOutcome);
      }

      for (const item of rerunSpecs) {
        await executeSingleCellAttempt({
          evalRoot,
          runDir,
          plan,
          cand: item.cand,
          schedTask: item.schedTask,
          fullTask: item.fullTask,
          rep: item.rep,
          cellKey: item.cellKey,
          attemptId: item.attemptId,
          ledger,
          cas,
          broker,
          sentinel,
          cacheMgr,
          ociSandbox,
          dockerRunner,
          dockerSpawn,
          explicitMcpPolicy: item.cand.explicitMcpPolicy ?? null,
          preseedTrustedMcpTools: item.cand.preseedTrustedMcpTools ?? [],
          preservedMachineId: item.preservedMachineId,
          preservedContainerUid: item.preservedContainerUid,
          adapterRegistry,
          taskFamilyRegistry,
          graderVersion: effectiveGraderVersion,
        });
      }

      for (let rep = 0; rep < plan.repeatsPerTask; rep++) {
        for (const schedTask of plan.scheduledTasks) {
          const fullTask = resolveLockedTaskContract(evalRoot, schedTask);
          for (const cand of plan.candidates) {
            const cellKey = `${schedTask.task_id}#r${rep}`;
            const existing = ledger
              .listAttempts(runId)
              .find((a) => a.candidate_id === cand.candidateId && a.cell_key === cellKey);
            if (existing) continue;

            const attemptId = `att-${plan.runId}-${cand.candidateId}-${schedTask.task_id}-r${rep}`;
            await executeSingleCellAttempt({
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
              dockerRunner,
              dockerSpawn,
              explicitMcpPolicy: cand.explicitMcpPolicy ?? null,
              preseedTrustedMcpTools: cand.preseedTrustedMcpTools ?? [],
              adapterRegistry,
              taskFamilyRegistry,
              graderVersion: effectiveGraderVersion,
            });
          }
        }
      }
    } finally {
      await broker.stop();
      await sentinel.stop();
    }

    ledger.setRunStatus(runId, "completed");
  } finally {
    ledger.close();
  }

  const report = generateRunReport({ evalRoot, runId, plan });
  return {
    runId,
    graderVersion: effectiveGraderVersion,
    graderImplSha256: effectiveGraderImplSha256,
    reconciledCount: reconciledActions.length,
    reconciledActions,
    scorecardJsonPath: report.jsonPath,
    scorecardMdPath: report.mdPath,
    plan,
  };
}
