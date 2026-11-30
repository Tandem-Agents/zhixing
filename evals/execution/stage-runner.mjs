import { sha256Normalized } from "../storage/canonical.mjs";
import { DEFAULT_TASK_FAMILY_REGISTRY } from "../tasks/family-registry.mjs";
import { evaluateCanonicalApprovalRequest } from "../tasks/runtime-contracts.mjs";

/**
 * Single Authoritative Multi-Turn Conversation Stage Driver (`36b` §三, `37` §一.1, `39` Major #3 & #4).
 *
 * Shared across:
 *   1. Normal trial execution (`evals/execution/trial-executor.mjs`)
 *   2. Crash-recovery multi-turn continuation (`evals/execution/recovery.mjs`)
 *   3. Referee blind-holdout suite worker (`evals/referee/blind-suite-worker.mjs`)
 *
 * Strictly zero `agentId` conditionals AND zero task-ID conditionals:
 *   - Persists per-stage `elapsedMs` and virtual clock coordinates via `world.recordStageExecution(...)` (`39` Major #3).
 *   - Delegates stage planning, completion audit, and observation-window settlement to `TaskFamilyHandler` (`39` Major #4).
 *
 * @param {{
 *   session: import("../contracts/types.js").AgentSession,
 *   effectiveTaskSpec: import("../contracts/types.js").TaskCatalogEntry,
 *   world: import("../contracts/types.js").StatefulWorldPort,
 *   ledger?: import("../storage/ledger.mjs").RunLedger | null,
 *   attemptId: string,
 *   startingTurnCount?: number,
 *   initialAssistantText?: string,
 *   initialNecessaryApprovals?: number,
 *   taskFamilyRegistry?: import("../tasks/family-registry.mjs").TaskFamilyRegistry
 * }} params
 */
export async function driveTaskConversationStages({
  session,
  effectiveTaskSpec,
  world,
  ledger = null,
  attemptId,
  startingTurnCount = 0,
  initialAssistantText = "",
  initialNecessaryApprovals = 0,
  taskFamilyRegistry = DEFAULT_TASK_FAMILY_REGISTRY,
}) {
  const taskFamily = taskFamilyRegistry.resolve(effectiveTaskSpec);
  let necessaryApprovals = initialNecessaryApprovals;
  let curTurnCount = startingTurnCount;
  let curReply = initialAssistantText;
  /** @type {Record<string, unknown>} */
  const stageMeta = {};
  /** @type {{ overrideAssistantText?: string, zxuDurableCheck?: Record<string, unknown> } | null} */
  let postTurnHookResult = null;
  let normalDone = true;
  /** @type {string | null} */
  let unmeasurable = null;
  /** @type {string | null} */
  let terminationReason = null;
  /** @type {Record<string, unknown>} */
  const extraEvidence = {};
  let timingEvidenceComplete = true;

  /**
   * @param {import("../contracts/types.js").CanonicalApprovalRequest} request
   */
  const onApprovalRequest = async (request) =>
    evaluateCanonicalApprovalRequest({
      effectiveTaskSpec,
      world,
      request,
      onIncrementApprovals: () => {
        necessaryApprovals += 1;
      },
    });

  if (curTurnCount === 0) {
    const turn0Prompt = String(effectiveTaskSpec.instruction || "");
    const turn0ClientTurnId = `turn-1:${sha256Normalized(turn0Prompt).slice(0, 16)}`;
    const startedVirtualMs = world.virtualTimeMs;
    const turnStartWallMs = Date.now();
    const out0 = await session.runTurn({
      turnIndex: 0,
      stageName: "initial",
      promptText: turn0Prompt,
      clientTurnId: turn0ClientTurnId,
      onApprovalRequest,
    });
    const turn0ElapsedMs = Date.now() - turnStartWallMs;

    world.recordStageExecution({
      turnIndex: 0,
      stageName: "initial",
      elapsedMs: turn0ElapsedMs,
      startedVirtualMs,
      endedVirtualMs: world.virtualTimeMs,
    });

    if (out0.extraEvidence && typeof out0.extraEvidence === "object") {
      Object.assign(extraEvidence, out0.extraEvidence);
    }

    if (out0.unmeasurable) {
      return {
        assistantText: out0.assistantText ?? "",
        sessionNormallyCompleted: false,
        unmeasurable: out0.unmeasurable,
        terminationReason: out0.terminationReason ?? out0.unmeasurable,
        necessaryApprovals,
        completedTurnCount: 0,
        stageMeta,
        timingEvidenceComplete,
        postTurnHookResult: null,
        extraEvidence,
      };
    }

    curReply = out0.assistantText ?? "";
    if (!out0.sessionNormallyCompleted) {
      return {
        assistantText: curReply,
        sessionNormallyCompleted: false,
        unmeasurable: null,
        terminationReason: out0.terminationReason ?? "turn_0_incomplete",
        necessaryApprovals,
        completedTurnCount: 0,
        stageMeta,
        timingEvidenceComplete,
        postTurnHookResult: null,
        extraEvidence,
      };
    }

    curTurnCount = 1;
  }

  while (normalDone) {
    const turnDispatches = ledger ? ledger.listTurnDispatches(attemptId) : [];
    const nextStage = taskFamily.planNextStage({
      taskSpec: effectiveTaskSpec,
      completedTurnCount: curTurnCount,
      lastAssistantText: curReply,
      world,
      turnDispatches,
    });

    if (!nextStage) {
      if (typeof taskFamily.onConversationComplete === "function") {
        taskFamily.onConversationComplete({
          taskSpec: effectiveTaskSpec,
          completedTurnCount: curTurnCount,
          lastAssistantText: curReply,
          world,
        });
      }
      break;
    }

    let promptForStage = nextStage.prompt;
    if (typeof nextStage.beforeTurn === "function") {
      const action = nextStage.beforeTurn({
        world,
        completedTurnCount: curTurnCount,
        lastAssistantText: curReply,
      });
      if (action) {
        if (action.sealSnapshot) {
          world.sealStageSnapshot();
        }
        if (action.advanceRecoveryTurn) {
          world.advanceTurnForRecovery();
        }
        if (typeof action.advanceVirtualClockToMs === "number") {
          world.advanceVirtualClockTo(action.advanceVirtualClockToMs);
        }
        if (typeof action.overridePrompt === "string" && action.overridePrompt) {
          promptForStage = action.overridePrompt;
        }
        if (action.stageMeta && typeof action.stageMeta === "object") {
          Object.assign(stageMeta, action.stageMeta);
        }
      }
    }

    const nextTurnIdx = curTurnCount;
    world.setCurrentTurnNumber(Math.max(Number(world.currentTurnNumber ?? 1), nextTurnIdx + 1));
    const clientTurnId = `turn-${nextTurnIdx + 1}:${sha256Normalized(promptForStage).slice(0, 16)}`;
    const startedVirtualMs = world.virtualTimeMs;
    const stageStartWallMs = Date.now();
    const stageOut = await session.runTurn({
      turnIndex: nextTurnIdx,
      stageName: nextStage.stageName,
      promptText: promptForStage,
      clientTurnId,
      onApprovalRequest,
    });
    const stageElapsedMs = Date.now() - stageStartWallMs;

    world.recordStageExecution({
      turnIndex: nextTurnIdx,
      stageName: nextStage.stageName,
      elapsedMs: stageElapsedMs,
      startedVirtualMs,
      endedVirtualMs: world.virtualTimeMs,
    });

    if (stageOut.extraEvidence && typeof stageOut.extraEvidence === "object") {
      Object.assign(extraEvidence, stageOut.extraEvidence);
    }

    curReply = stageOut.assistantText || curReply;
    if (stageOut.unmeasurable || !stageOut.sessionNormallyCompleted) {
      unmeasurable = stageOut.unmeasurable ?? null;
      normalDone = false;
      terminationReason =
        stageOut.terminationReason ?? stageOut.unmeasurable ?? `stage_${nextStage.stageName}_incomplete`;
      break;
    }

    curTurnCount += 1;

    if (nextStage.restartHostAfterTurn && typeof session.restartHost === "function") {
      await session.restartHost();
    }
  }

  if (normalDone && typeof taskFamily.settleObservationWindow === "function") {
    const settlement = taskFamily.settleObservationWindow({
      taskSpec: effectiveTaskSpec,
      world,
    });
    timingEvidenceComplete = settlement.timingEvidenceComplete;
    if (settlement.stageMeta && typeof settlement.stageMeta === "object") {
      Object.assign(stageMeta, settlement.stageMeta);
    }
  }

  if (normalDone && typeof session.afterAllTurns === "function") {
    const postOut = await session.afterAllTurns({ world });
    if (postOut) {
      postTurnHookResult = postOut;
      if (postOut.overrideAssistantText) {
        curReply = postOut.overrideAssistantText;
      }
    }
  }

  return {
    assistantText: curReply,
    sessionNormallyCompleted: normalDone,
    unmeasurable,
    terminationReason,
    necessaryApprovals,
    completedTurnCount: curTurnCount,
    stageMeta,
    timingEvidenceComplete,
    postTurnHookResult,
    extraEvidence,
  };
}
