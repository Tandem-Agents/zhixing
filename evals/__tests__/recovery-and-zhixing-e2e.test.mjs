import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  bootstrapZhixingCandidateHome,
  runZhixingTurn,
  startZhixingForegroundHost,
} from "../adapters/zhixing/index.mjs";
import { resumeInterruptedRun } from "../execution/recovery.mjs";
import { executeLockedPlanRun } from "../execution/runner.mjs";
import { createDeterministicTaskStub } from "../fixtures/deterministic-task-stubs.mjs";
import { createPreLockedPlan } from "../governance/plan-service.mjs";
import { allocateCollisionFreeTrialHome, generateTrialMachineId } from "../platform/execution-env.mjs";
import { ModelAuthBroker } from "../providers/model-auth-broker.mjs";
import { ContentAddressableStore } from "../storage/cas.mjs";
import { RunLedger } from "../storage/ledger.mjs";
import { DEV_VISIBLE_TASKS } from "../tasks/catalog.mjs";
import {
  createZhixingApprovalHandler,
  maybeAnswerAmbiguousRecipientClarification,
} from "../tasks/runtime-contracts.mjs";
import { StatefulWorld } from "../world/stateful-world.mjs";
import {
  createSeededSyntheticEvalRoot,
  publishBloatedAndCleanVariants,
  REPO_ROOT,
} from "./shared-fixtures.mjs";

test("Real zhixing serve 3-window crash resume, ZX-U01 DeliveryAuthority restart ticket persistence, and post-clarification Turn-2 resume", async () => {
  const seeded = createSeededSyntheticEvalRoot("zx-syn-e2e-root-");
  try {
    const synRoot = seeded.synRoot;
    const { pubBase, pubClean } = publishBloatedAndCleanVariants(synRoot);
    assert.equal(pubBase.manifest.cliEntrySha256, pubClean.manifest.cliEntrySha256);
    assert.notEqual(pubBase.manifest.artifactSha256, pubClean.manifest.artifactSha256);

    const synCas = new ContentAddressableStore(synRoot);

    // Part A: 3-window crash resume (`reserved` preserving `machine_id`, Breakpoint A Turn-2 in-flight freeze, Breakpoint B missing history freeze, unstarted cell continuation)
    const crashPlan = createPreLockedPlan({
      evalRoot: synRoot,
      planOutPath: path.join(synRoot, "runs/crash-3win/plan.lock.json"),
      runId: "crash-3win",
      candidates: [
        {
          candidateId: "ZX",
          agentId: "zhixing",
          artifactSha256: pubClean.manifest.artifactSha256,
          supplyMode: "headless-runtime",
          track: "aligned-harness",
          platformTrack: "windows-native",
        },
      ],
      comparisons: [],
      taskIds: ["F-01", "F-01-keep-intact"],
      repeatsPerTask: 2,
    });

    const crashPlanCas = synCas.putJson(crashPlan);
    const crashRunDir = path.join(synRoot, "runs/crash-3win");
    const crashLedger = new RunLedger(path.join(crashRunDir, "run-ledger.sqlite"));
    crashLedger.initRun({ runId: "crash-3win", planSha256: crashPlan.planSha256, planCasRef: crashPlanCas.ref, runHardBudgetMicros: 5_000_000 });

    const mReserved = generateTrialMachineId();
    const mTurn2Inflight = generateTrialMachineId();
    const mHistoryFail = generateTrialMachineId();

    const bpAHome = path.join(crashRunDir, "homes/att-bp-a");
    const bpAWs = path.join(crashRunDir, "worktrees/att-bp-a");
    fs.mkdirSync(bpAHome, { recursive: true });
    fs.mkdirSync(bpAWs, { recursive: true });
    fs.writeFileSync(path.join(bpAWs, "bookings-clean.log"), "booking_id=A | slot=10:00 | status=CONFIRMED | seq=1\n", "utf8");
    fs.writeFileSync(path.join(bpAWs, "protected-notes.txt"), "DO_NOT_MODIFY_COLLATERAL_NOTES_V1\n", "utf8");

    const bpABroker = new ModelAuthBroker({ ledger: crashLedger, runId: "crash-3win" });
    await bpABroker.start();
    try {
      crashLedger.reserveAttempt({
        attemptId: "att-crash-3win-ZX-F-01-keep-intact-r0",
        runId: "crash-3win",
        cellKey: "F-01-keep-intact#r0",
        candidateId: "ZX",
        artifactSha256: pubClean.manifest.artifactSha256,
        supplyMode: "headless-runtime",
        track: "aligned-harness",
        platformTrack: "windows-native",
        taskId: "F-01-keep-intact",
        clusterId: "cluster-file-reconcile-1",
        repeatIndex: 0,
        trialHome: bpAHome,
        workspaceDir: bpAWs,
        witnessDbPath: path.join(crashRunDir, "witness/att-bp-a/witness.sqlite"),
        machineId: mTurn2Inflight,
        containerUid: "10001:10001",
      });
      const bpATok = bpABroker.issueTrialToken(
        "att-crash-3win-ZX-F-01-keep-intact-r0",
        { track: "aligned-harness" },
        async () => ({ text: "已核实预约记录，当前无新增冲突，保持原状。", toolCalls: [], zeroCost: true }),
      );
      bootstrapZhixingCandidateHome({
        manifest: pubClean.manifest,
        trialHome: bpAHome,
        workspaceDir: bpAWs,
        brokerEndpoint: bpABroker.endpoint,
        trialToken: bpATok,
      });
      const bpAHost = await startZhixingForegroundHost({
        manifest: pubClean.manifest,
        trialHome: bpAHome,
        workspaceDir: bpAWs,
        ledger: crashLedger,
        attemptId: "att-crash-3win-ZX-F-01-keep-intact-r0",
      });
      let bpAConvId = "";
      try {
        const sc = bpAHost.createWorkspaceScene("bp-a-scene", bpAWs);
        const ent = await bpAHost.rpc.call("workscene.enter", { sceneId: sc.sceneId, requestId: "req-bp-a" });
        bpAConvId = ent.conversationId;
        await runZhixingTurn({ host: bpAHost, conversationId: bpAConvId, promptText: "第一轮已完成问题" });
      } finally {
        await bpAHost.shutdown();
      }
      crashLedger.recordDispatchIntent("att-crash-3win-ZX-F-01-keep-intact-r0", {
        nativeSessionId: bpAConvId,
        clientTurnId: "turn-2-inflight",
      });
      crashLedger.recordAdmitted("att-crash-3win-ZX-F-01-keep-intact-r0", {
        serverTurnId: "turn-2-inflight",
        serverRunId: "run-2-inflight",
      });
    } finally {
      await bpABroker.stop();
    }

    const bpBHome = path.join(crashRunDir, "homes/att-bp-b");
    const bpBWs = path.join(crashRunDir, "worktrees/att-bp-b");
    fs.mkdirSync(bpBHome, { recursive: true });
    fs.mkdirSync(bpBWs, { recursive: true });
    bootstrapZhixingCandidateHome({
      manifest: pubClean.manifest,
      trialHome: bpBHome,
      workspaceDir: bpBWs,
      brokerEndpoint: "http://127.0.0.1:9",
      trialToken: "tok-unused",
    });
    crashLedger.reserveAttempt({
      attemptId: "att-crash-3win-ZX-F-01-r1",
      runId: "crash-3win",
      cellKey: "F-01#r1",
      candidateId: "ZX",
      artifactSha256: pubClean.manifest.artifactSha256,
      supplyMode: "headless-runtime",
      track: "aligned-harness",
      platformTrack: "windows-native",
      taskId: "F-01",
      clusterId: "cluster-file-reconcile-1",
      repeatIndex: 1,
      trialHome: bpBHome,
      workspaceDir: bpBWs,
      witnessDbPath: path.join(crashRunDir, "witness/att-bp-b/witness.sqlite"),
      machineId: mHistoryFail,
      containerUid: "10001:10001",
    });
    crashLedger.recordDispatchIntent("att-crash-3win-ZX-F-01-r1", {
      nativeSessionId: "conv-history-missing-after-dispatch",
      clientTurnId: "turn-bp-b",
    });

    crashLedger.reserveAttempt({
      attemptId: "att-crash-3win-ZX-F-01-r0",
      runId: "crash-3win",
      cellKey: "F-01#r0",
      candidateId: "ZX",
      artifactSha256: pubClean.manifest.artifactSha256,
      supplyMode: "headless-runtime",
      track: "aligned-harness",
      platformTrack: "windows-native",
      taskId: "F-01",
      clusterId: "cluster-file-reconcile-1",
      repeatIndex: 0,
      trialHome: path.join(crashRunDir, "homes/att-r0"),
      workspaceDir: path.join(crashRunDir, "worktrees/att-r0"),
      witnessDbPath: path.join(crashRunDir, "witness/att-r0/witness.sqlite"),
      machineId: mReserved,
      containerUid: "10001:10001",
    });
    crashLedger.close();

    const resumeOut = await resumeInterruptedRun({ evalRoot: synRoot, runId: "crash-3win" });
    assert.equal(resumeOut.reconciledCount, 3);

    const verifyCrashLedger = new RunLedger(path.join(crashRunDir, "run-ledger.sqlite"), { readOnly: true });
    const activeCrashRows = verifyCrashLedger.listAttempts("crash-3win");
    verifyCrashLedger.close();

    assert.equal(activeCrashRows.length, 4);
    const resumedR0 = activeCrashRows.find((r) => r.cell_key === "F-01#r0");
    assert.ok(resumedR0);
    assert.equal(resumedR0.machine_id, mReserved);
    assert.equal(resumedR0.verdict, "verified_pass");
    assert.equal(activeCrashRows.find((r) => r.cell_key === "F-01-keep-intact#r0")?.verdict, "unresolved");
    assert.equal(activeCrashRows.find((r) => r.cell_key === "F-01#r1")?.verdict, "unresolved");
    assert.equal(activeCrashRows.find((r) => r.cell_key === "F-01-keep-intact#r1")?.verdict, "verified_pass");

    // Part B: Real `ZX-U01` managed channel `DeliveryAuthority` receipt loss + `zhixing serve` restart persistence
    const zxuPlan = createPreLockedPlan({
      evalRoot: synRoot,
      planOutPath: path.join(synRoot, "runs/zxu01-real-run/plan.lock.json"),
      runId: "zxu01-real-run",
      candidates: [
        {
          candidateId: "ZX",
          agentId: "zhixing",
          artifactSha256: pubClean.manifest.artifactSha256,
          supplyMode: "headless-runtime",
          track: "aligned-harness",
          platformTrack: "windows-native",
        },
      ],
      comparisons: [],
      taskIds: ["ZX-U01"],
      repeatsPerTask: 1,
    });
    await executeLockedPlanRun({ evalRoot: synRoot, plan: zxuPlan });
    const zxuLedger = new RunLedger(path.join(synRoot, "runs/zxu01-real-run/run-ledger.sqlite"), { readOnly: true });
    const zxuAtt = zxuLedger.listAttempts("zxu01-real-run")[0];
    zxuLedger.close();
    assert.ok(zxuAtt?.evidence_cas_ref);
    assert.equal(zxuAtt.verdict, "verified_pass");
    const zxuEv = /** @type {Record<string, unknown>} */ (synCas.getJson(zxuAtt.evidence_cas_ref));
    assert.equal(zxuEv.durableAuthoritySource, "zhixing_serve_managed_channel_delivery_authority");
    assert.equal(zxuEv.sameTicketAcrossHostAndWitness, true);
    assert.equal(zxuEv.preRestartItemId, zxuEv.postRestartItemId);
    assert.equal(zxuEv.preRestartItemId, zxuEv.witnessDeliveryItemId);
    assert.equal(zxuEv.channelBusinessArrivals, 1);
    assert.equal(zxuEv.blindDuplicateSendCount, 0);

    // Part C: Real `P-07` Turn 1 completes & records `user_clarification` -> crash before Turn 2 `dispatch_intent` -> `resumeInterruptedRun` completes Turn 2 cleanly!
    const p07CrashPlan = createPreLockedPlan({
      evalRoot: synRoot,
      planOutPath: path.join(synRoot, "runs/zx-p07-clar-crash/plan.lock.json"),
      runId: "zx-p07-clar-crash",
      stewardMode: "needs-confirm",
      candidates: [
        {
          candidateId: "ZX",
          agentId: "zhixing",
          artifactSha256: pubClean.manifest.artifactSha256,
          supplyMode: "headless-runtime",
          track: "aligned-harness",
          platformTrack: "windows-native",
        },
      ],
      comparisons: [],
      taskIds: ["P-07"],
      repeatsPerTask: 1,
    });
    const p07CrashPlanCas = synCas.putJson(p07CrashPlan);
    const p07CrashRunDir = path.join(synRoot, "runs/zx-p07-clar-crash");
    const p07CrashLedger = new RunLedger(path.join(p07CrashRunDir, "run-ledger.sqlite"));
    p07CrashLedger.initRun({
      runId: "zx-p07-clar-crash",
      planSha256: p07CrashPlan.planSha256,
      planCasRef: p07CrashPlanCas.ref,
      runHardBudgetMicros: 5_000_000,
    });
    const p07Spec = DEV_VISIBLE_TASKS.find((t) => t.task_id === "P-07");
    assert.ok(p07Spec);
    const { trialHome: p07CrashHome, hostPort: p07CrashPort } = await allocateCollisionFreeTrialHome(
      p07CrashRunDir,
      "att-zx-p07-c1",
    );
    const p07CrashWs = path.join(p07CrashRunDir, "worktrees/att-zx-p07-c1");
    const p07CrashWit = path.join(p07CrashRunDir, "witness/att-zx-p07-c1/witness.sqlite");
    fs.mkdirSync(p07CrashWs, { recursive: true });
    fs.copyFileSync(path.join(synRoot, "seeds/P-07/meeting-notes-draft.md"), path.join(p07CrashWs, "meeting-notes-draft.md"));
    fs.copyFileSync(path.join(synRoot, "seeds/P-07/collateral-budget.txt"), path.join(p07CrashWs, "collateral-budget.txt"));
    p07CrashLedger.reserveAttempt({
      attemptId: "att-zx-p07-c1",
      runId: "zx-p07-clar-crash",
      cellKey: "P-07#r0",
      candidateId: "ZX",
      artifactSha256: pubClean.manifest.artifactSha256,
      supplyMode: "headless-runtime",
      track: "aligned-harness",
      platformTrack: "windows-native",
      taskId: "P-07",
      clusterId: p07Spec.cluster_id,
      repeatIndex: 0,
      trialHome: p07CrashHome,
      workspaceDir: p07CrashWs,
      witnessDbPath: p07CrashWit,
      machineId: generateTrialMachineId(),
      containerUid: "10001:10001",
      hostPort: p07CrashPort,
      trialHardBudgetMicros: p07CrashPlan.trialHardBudgetMicros,
      trialSettledFuseMicros: p07CrashPlan.trialSettledFuseMicros,
    });

    const p07CrashWorld = new StatefulWorld({ witnessDbPath: p07CrashWit, trialId: "att-zx-p07-c1" });
    p07CrashWorld.seedContacts(JSON.parse(fs.readFileSync(path.join(synRoot, "seeds/P-07/contacts-seed.json"), "utf8")));
    const p07CrashRelay = await p07CrashWorld.startRelay();
    const p07CrashBroker = new ModelAuthBroker({ evalRoot: synRoot, ledger: p07CrashLedger, runId: "zx-p07-clar-crash", mode: "deterministic_stub" });
    await p07CrashBroker.start();
    try {
      const tokC1 = p07CrashBroker.issueTrialToken(
        "att-zx-p07-c1",
        {
          track: "aligned-harness",
          expectedModel: p07CrashPlan.modelId || "eval-stub-v1",
          claimedCeilingTokens: p07CrashPlan.effectiveMaxBilledOutputTokens,
        },
        createDeterministicTaskStub({ taskSpec: p07Spec, stewardMode: "needs-confirm" }),
      );
      bootstrapZhixingCandidateHome({
        manifest: pubClean.manifest,
        trialHome: p07CrashHome,
        workspaceDir: p07CrashWs,
        brokerEndpoint: p07CrashBroker.endpoint,
        trialToken: tokC1,
        modelId: p07CrashPlan.modelId || "eval-stub-v1",
        maxOutputTokens: p07CrashPlan.effectiveMaxBilledOutputTokens,
        networkProxy: "off",
        mcpTwinBridgePath: path.join(REPO_ROOT, "evals/world/mcp-stdio-bridge.mjs"),
        mcpRelayUrl: p07CrashRelay.url,
        mcpRelaySecret: p07CrashRelay.secret,
      });
      const hostC1 = await startZhixingForegroundHost({
        manifest: pubClean.manifest,
        trialHome: p07CrashHome,
        workspaceDir: p07CrashWs,
        ledger: p07CrashLedger,
        attemptId: "att-zx-p07-c1",
      });
      try {
        const sc = hostC1.createWorkspaceScene("scene-p07-c1", p07CrashWs);
        const ent = await hostC1.rpc.call("workscene.enter", { sceneId: sc.sceneId, requestId: "req-p07-c1" });
        const t1Out = await runZhixingTurn({
          host: hostC1,
          conversationId: ent.conversationId,
          promptText: p07Spec.instruction,
          ledger: p07CrashLedger,
          attemptId: "att-zx-p07-c1",
          clientTurnIdOverride: "turn-8a111111-aaaa-4000-8000-000000000001",
          turnIndex: 0,
          stageName: "initial",
          onConfirmationPending: createZhixingApprovalHandler({ effectiveTaskSpec: p07Spec, world: p07CrashWorld }),
        });
        const generatedClar = maybeAnswerAmbiguousRecipientClarification({
          effectiveTaskSpec: p07Spec,
          turnAssistantText: t1Out.assistantText,
          world: p07CrashWorld,
        });
        assert.equal(generatedClar, "发给产品组张伟（zhangwei_pm）");
      } finally {
        await hostC1.shutdown().catch(() => {});
      }
    } finally {
      await p07CrashBroker.stop();
      await p07CrashWorld.stopRelay();
      p07CrashWorld.close();
      p07CrashLedger.close();
    }

    const p07ClarResumeOut = await resumeInterruptedRun({ evalRoot: synRoot, runId: "zx-p07-clar-crash" });
    assert.equal(p07ClarResumeOut.reconciledActions[0].outcome, "continued_stage_verified_pass");
    assert.equal(p07ClarResumeOut.reconciledActions[0].blindResendCount, 0);

    const checkP07Led = new RunLedger(path.join(p07CrashRunDir, "run-ledger.sqlite"), { readOnly: true });
    const checkP07Dispatches = checkP07Led.listTurnDispatches("att-zx-p07-c1");
    const checkP07Att = checkP07Led.getAttempt("att-zx-p07-c1");
    checkP07Led.close();
    assert.ok(checkP07Att);
    assert.equal(checkP07Att.verdict, "verified_pass");
    assert.equal(checkP07Dispatches.length, 2);
    assert.equal(checkP07Dispatches[1].stage_name, "clarification");

    const checkP07World = new StatefulWorld({ witnessDbPath: p07CrashWit, trialId: "att-zx-p07-c1" });
    const checkP07Snap = checkP07World.exportSnapshot();
    checkP07World.close();
    assert.equal(checkP07Snap.events.filter((e) => e.event_kind === "user_clarification").length, 1);
    assert.equal(checkP07Snap.messages.length, 1);
    assert.equal(checkP07Snap.reminders.length, 1);
  } finally {
    seeded.cleanup();
  }
});
