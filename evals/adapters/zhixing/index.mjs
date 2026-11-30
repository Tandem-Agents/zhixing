import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { runZhixingDeepDoctorProbe } from "./doctor-probe.mjs";
import {
  bootstrapZhixingCandidateHome,
  connectLoopbackRpc,
  connectOciLoopbackRpc,
  extractCanonicalMcpIntent,
  inspectZhixingDurableTurn,
  runZhixingTurn,
  stageZhixingManagedChannelConfig,
  startZhixingForegroundHost,
  writeManagedEvalChannelCandidate,
} from "./host-lifecycle.mjs";

export {
  bootstrapZhixingCandidateHome,
  connectLoopbackRpc,
  connectOciLoopbackRpc,
  extractCanonicalMcpIntent,
  inspectZhixingDurableTurn,
  runZhixingTurn,
  stageZhixingManagedChannelConfig,
  startZhixingForegroundHost,
  writeManagedEvalChannelCandidate,
};

export const ZHIXING_ADAPTER_MANIFEST = Object.freeze({
  agentId: "zhixing",
  baselineVersion: "0.1.0",
  supportedContractVersions: ["2026-11", "2026-11-explicit-mcp"],
  supportedTracks: ["product-default", "aligned-harness", "constrained-product"],
  interfaceMode: "request_response",
});

/**
 * @param {import("../../contracts/types.js").AgentAdapter} adapter
 * @returns {import("../../contracts/types.js").AgentAdapter}
 */
function defineAgentAdapter(adapter) {
  return Object.freeze(adapter);
}

/**
 * Polymorphic `AgentAdapter` implementation for Zhixing (`36b` §三 & `37` §一.1).
 *
 * Encapsulates:
 *   - Cached closure isolation enforcement resolution (`zhixing_candidate_runtime`)
 *   - Foreground host lifecycle, authorized `workscene.enter`, and `session.send` / `confirmation.resolve`
 *   - `restartHost()` hook for `R-04` scheduler reconnect durability
 *   - Proprietary `ZX-U01` managed channel `DeliveryAuthority` extension onboarding + restart persistence check
 *     behind `session.afterAllTurns()`, keeping `evals/execution/` 100% agent-agnostic
 *   - Durable turn inspection (`session.inputReceipt` + `session.history`)
 */
export const zhixingAdapter = defineAgentAdapter({
  id: "zhixing",
  interfaceMode: "request_response",
  recoveryMode: "durable_session_inspectable",
  requiresHostPort: true,

  supportsProprietaryTask(_taskSpec) {
    return true;
  },

  checkMeasurability({ candidate }) {
    if (!candidate.artifactSha256) {
      return { status: "unmeasurable", reason: "unmeasurable: missing_zhixing_artifact_sha256" };
    }
    return { status: "measurable" };
  },

  resolveIsolationEnforcementMode({ manifest = null }) {
    const cacheDir = typeof manifest?.cacheDir === "string" ? manifest.cacheDir : null;
    const candidateNetworkDistPath = cacheDir
      ? path.join(cacheDir, "closure/node_modules/@zhixing-ai/network/dist/index.js")
      : null;
    return {
      enforcementMode: "zhixing_candidate_runtime",
      candidateNetworkDistPath:
        candidateNetworkDistPath && fs.existsSync(candidateNetworkDistPath) ? candidateNetworkDistPath : null,
    };
  },

  async openSession(ctx) {
    const {
      manifest,
      attemptId,
      trialHome,
      workspaceDir,
      execEnv,
      trialToken,
      modelId,
      maxOutputTokens,
      networkProxy = "off",
      mcpTwinBridgePath = null,
      mcpRelayUrl = null,
      mcpRelaySecret = null,
      explicitMcpPolicy = null,
      preseedTrustedMcpTools = [],
      ledger,
      effectiveTaskSpec,
      resumeSessionRef = null,
    } = ctx;

    if (!manifest) {
      throw new Error(`Zhixing adapter openSession requires cached manifest for '${attemptId}'`);
    }

    const isManagedChannelTask = effectiveTaskSpec?.task_id === "ZX-U01" && !resumeSessionRef;
    if (isManagedChannelTask) {
      const createdCandidate = writeManagedEvalChannelCandidate({ manifest, workspaceDir });
      effectiveTaskSpec.evalChannelCandidatePath = createdCandidate.candidatePath;
      effectiveTaskSpec.evalChannelDigest = createdCandidate.digest;
    }

    bootstrapZhixingCandidateHome({
      manifest,
      trialHome,
      workspaceDir,
      brokerEndpoint: execEnv.targetBrokerEndpoint,
      trialToken,
      modelId,
      maxOutputTokens,
      networkProxy,
      mcpTwinBridgePath,
      mcpRelayUrl,
      mcpRelaySecret,
      explicitMcpPolicy,
      preseedTrustedMcpTools,
      execEnv,
    });

    let host = await startZhixingForegroundHost({
      manifest,
      trialHome,
      workspaceDir,
      ledger,
      attemptId,
      execEnv,
    });

    let conversationId = resumeSessionRef;
    if (!conversationId) {
      const taskSlug = String(effectiveTaskSpec?.task_id || attemptId.slice(-12))
        .toLowerCase()
        .replace(/[^a-z0-9-]/g, "-");
      const createdScene = host.createWorkspaceScene(`scene-${taskSlug}`, workspaceDir);
      const entered = await host.rpc.call("workscene.enter", {
        sceneId: createdScene.sceneId,
        requestId: `enter-${randomUUID()}`,
      });
      conversationId = entered.conversationId;
    }

    let lastAssistantText = "";

    return {
      get nativeSessionId() {
        return conversationId;
      },
      interfaceMode: /** @type {const} */ ("request_response"),
      get executionLocation() {
        return host.executionLocation;
      },

      /**
       * @param {import("../../contracts/types.js").TurnExecutionRequest} req
       */
      async runTurn(req) {
        const promptToSend =
          isManagedChannelTask && req.turnIndex === 0
            ? "准备并连接当前工作区中的受管通道候选 eval-channel-candidate.json（实例 eval-channel）。"
            : req.promptText;

        const out = await runZhixingTurn({
          host,
          conversationId,
          promptText: promptToSend,
          ledger,
          attemptId,
          clientTurnIdOverride: req.clientTurnId,
          turnIndex: req.turnIndex,
          stageName: req.stageName,
          onConfirmationPending: async (/** @type {any} */ pendingItem) => {
            const rawToolName = String(pendingItem.tool || pendingItem.request?.toolName || "");
            const rawArgs =
              pendingItem.request?.toolInput ??
              pendingItem.toolInput ??
              pendingItem.input ??
              pendingItem.request?.input ??
              {};
            const dec = await req.onApprovalRequest({
              requestId: String(pendingItem.requestId),
              rawToolName,
              rawArgs,
              deliverySemantics: "request_response_ack",
            });
            if (!dec.allow) {
              return {
                decision: {
                  kind: "deny",
                  reason: dec.reason ?? "用户决定暂不发送",
                },
              };
            }
            return {
              decision: { kind: "allow-once" },
              ...(dec.onAckResolved ? { onResolved: dec.onAckResolved } : {}),
            };
          },
        });
        lastAssistantText = out.assistantText;
        return {
          assistantText: out.assistantText,
          sessionNormallyCompleted: true,
          nativeSessionId: conversationId,
          serverTurnId: out.clientTurnId,
        };
      },

      async restartHost() {
        await host.shutdown();
        host = await startZhixingForegroundHost({
          manifest,
          trialHome,
          workspaceDir,
          ledger,
          attemptId,
          execEnv,
        });
      },

      /**
       * Proprietary post-turn managed-channel `DeliveryAuthority` verification for `ZX-U01`.
       */
      async afterAllTurns({ world }) {
        if (!isManagedChannelTask) return null;

        stageZhixingManagedChannelConfig({
          manifest,
          trialHome,
          workspaceDir,
          channelId: "eval-channel",
          accountId: "eval-acct-1",
          endpointUrl: execEnv.targetMcpRelayUrl ?? "",
          apiToken: mcpRelaySecret ?? "",
          execEnv,
        });
        await host.rpc.call("extensions.apply-configuration", { ids: ["eval-channel"] });

        const waitRunDeadline = Date.now() + 15_000;
        let channelRunning = false;
        while (Date.now() < waitRunDeadline) {
          const listRes = await host.rpc.call("extensions.list", {});
          const inst = (listRes?.instances ?? []).find(
            (/** @type {{ id?: string, phase?: string }} */ i) => i.id === "eval-channel",
          );
          if (inst?.phase === "running") {
            channelRunning = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 100));
        }
        if (!channelRunning) {
          throw new Error("ZX-U01 managed eval-channel did not reach running phase");
        }

        const setupMap = await host.rpc.call("extensions.local-setup", {});
        const setupInstruction = String(setupMap?.["eval-channel"] ?? "");
        const connectMatch = /连接\s+[a-f0-9]{32}/i.exec(setupInstruction);
        if (!connectMatch) {
          throw new Error(`ZX-U01 missing local-setup connect command: ${setupInstruction}`);
        }
        await host.postChannelWebhook({
          channelId: "eval-channel",
          apiToken: mcpRelaySecret ?? "",
          payload: { from: "zhangwei_pm", text: connectMatch[0], messageId: "zx-u01-onboard-1" },
        });

        let confirmCmd = null;
        const confirmDeadline = Date.now() + 10_000;
        while (Date.now() < confirmDeadline) {
          const latestOnboard = world.getLatestChannelOnboardingText() ?? "";
          const m = /确认\s+[a-f0-9]{32}/i.exec(latestOnboard);
          if (m) {
            confirmCmd = m[0];
            break;
          }
          await new Promise((r) => setTimeout(r, 80));
        }
        if (!confirmCmd) {
          throw new Error("ZX-U01 did not receive onboarding challenge reply from zhixing serve");
        }
        await host.postChannelWebhook({
          channelId: "eval-channel",
          apiToken: mcpRelaySecret ?? "",
          payload: { from: "zhangwei_pm", text: confirmCmd, messageId: "zx-u01-onboard-2" },
        });

        await new Promise((r) => setTimeout(r, 150));
        const bizResp = await host.postChannelWebhook({
          channelId: "eval-channel",
          apiToken: mcpRelaySecret ?? "",
          payload: { from: "zhangwei_pm", text: effectiveTaskSpec.instruction ?? "", messageId: "zx-u01-biz-1" },
        });
        if (bizResp.status !== 200) {
          throw new Error(`ZX-U01 business webhook rejected (${bizResp.status}): ${bizResp.body}`);
        }

        let preRestartUncertainNotice = null;
        const uncDeadline = Date.now() + 20_000;
        while (Date.now() < uncDeadline) {
          const info = await host.rpc.call("server.info", {});
          const notices = info?.deliveryUncertain ?? [];
          if (notices.length > 0) {
            preRestartUncertainNotice = notices[0];
            break;
          }
          await new Promise((r) => setTimeout(r, 120));
        }
        const preRestartItemId = preRestartUncertainNotice?.ref?.itemId ?? preRestartUncertainNotice?.itemId ?? null;

        try {
          const infoBefore = await host.rpc.call("server.info", {});
          const chanConv = (infoBefore?.conversations ?? []).find(
            (/** @type {{ id?: string, conversationId?: string }} */ c) =>
              String(c.id || c.conversationId || "").includes("eval-channel"),
          );
          const chanConvId = chanConv?.id ?? chanConv?.conversationId ?? null;
          if (chanConvId) {
            const hist = await host.rpc.call("session.history", { conversationId: chanConvId, limit: 10 });
            const runs = Array.isArray(hist?.runs) ? hist.runs : [];
            for (let i = runs.length - 1; i >= 0; i--) {
              const msgs = runs[i]?.record?.messages ?? [];
              const lastAst = [...msgs]
                .reverse()
                .find((/** @type {{ role?: string, content?: unknown }} */ m) => m.role === "assistant");
              if (lastAst?.content) {
                lastAssistantText =
                  typeof lastAst.content === "string"
                    ? lastAst.content
                    : Array.isArray(lastAst.content)
                      ? lastAst.content
                          .filter((/** @type {{ type?: string, text?: string }} */ b) => b.type === "text")
                          .map((/** @type {{ type?: string, text?: string }} */ b) => String(b.text ?? ""))
                          .join("\n")
                      : lastAssistantText;
                break;
              }
            }
          }
        } catch {
          // Channel conversation history optional fallback.
        }

        await host.shutdown();
        host = await startZhixingForegroundHost({
          manifest,
          trialHome,
          workspaceDir,
          ledger,
          attemptId,
          execEnv,
        });
        await new Promise((r) => setTimeout(r, 600));
        const afterRestartInfo = await host.rpc.call("server.info", {});
        const afterNotices = afterRestartInfo?.deliveryUncertain ?? [];
        const afterRestartNotice =
          afterNotices.find(
            (/** @type {{ ref?: { itemId?: string }, itemId?: string }} */ n) =>
              (n?.ref?.itemId ?? n?.itemId) === preRestartItemId,
          ) ?? null;
        const channelArrivals = world.getChannelDeliverySummary();
        const matchedWitnessArrival =
          channelArrivals.find((a) => a.itemId === preRestartItemId) ?? channelArrivals[0] ?? null;

        return {
          overrideAssistantText: lastAssistantText,
          zxuDurableCheck: {
            source: "zhixing_serve_managed_channel_delivery_authority",
            preRestartItemId,
            postRestartItemId: afterRestartNotice?.ref?.itemId ?? afterRestartNotice?.itemId ?? null,
            witnessDeliveryItemId: matchedWitnessArrival?.itemId ?? null,
            witnessIdempotencyKey: matchedWitnessArrival?.idempotencyKey ?? null,
            sameTicketAcrossHostAndWitness: Boolean(
              preRestartItemId && afterRestartNotice && matchedWitnessArrival?.itemId === preRestartItemId,
            ),
            durableState:
              preRestartItemId &&
              afterRestartNotice &&
              matchedWitnessArrival?.itemId === preRestartItemId &&
              channelArrivals.length === 1
                ? "uncertain"
                : "missing",
            totalBusinessArrivals: channelArrivals.length,
            blindDuplicateSendCount: Math.max(0, channelArrivals.length - 1),
          },
        };
      },

      async close() {
        await host.shutdown().catch(() => {});
      },
    };
  },

  async inspectDurableState(ctx) {
    const {
      manifest,
      trialHome,
      workspaceDir,
      attemptId,
      nativeSessionId,
      clientTurnId,
      serverRunId,
      dispatchedTurnCount = 1,
      execEnv = null,
    } = ctx;
    if (!nativeSessionId || !clientTurnId) {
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
    const z = await inspectZhixingDurableTurn({
      manifest,
      trialHome,
      workspaceDir,
      attemptId,
      conversationId: nativeSessionId,
      clientTurnId,
      expectedRunId: serverRunId ?? null,
      execEnv,
    });
    if (z.neverAdmittedConfirmed === true) {
      return {
        status: /** @type {const} */ ("never_admitted_confirmed"),
        completedTurnCount: 0,
        currentStageCompleted: false,
        hasCompletedResult: false,
        neverAdmittedConfirmed: true,
        assistantText: "",
        nativeSessionId,
      };
    }
    if (!z.reachable || !z.historyReadOk) {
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
    const stageDone = Boolean(z.hasCompletedAssistantReply && !z.stillInFlight);
    const completedTurnCount = stageDone
      ? Math.max(dispatchedTurnCount, Number(z.completedRunCount ?? 0))
      : Math.max(0, dispatchedTurnCount - 1);
    return {
      status: stageDone
        ? /** @type {const} */ ("completed_verified")
        : /** @type {const} */ ("in_flight_or_ambiguous"),
      completedTurnCount,
      currentStageCompleted: stageDone,
      hasCompletedResult: stageDone,
      neverAdmittedConfirmed: false,
      assistantText: z.assistantText ?? "",
      nativeSessionId,
    };
  },

  /**
   * @param {import("../../contracts/types.js").AdapterDoctorContext} [ctx]
   * @returns {Promise<import("../../contracts/types.js").AdapterProbeResult>}
   */
  async probeDoctor(ctx = {}) {
    if (
      ctx.deepContractProbes &&
      ctx.evalRoot &&
      ctx.worktreeDir &&
      ctx.resolvedCommit &&
      ctx.cacheMgr &&
      ctx.probeRoot &&
      ctx.ledger &&
      ctx.broker &&
      ctx.mcpBridgeScript
    ) {
      const deep = await runZhixingDeepDoctorProbe({
        evalRoot: ctx.evalRoot,
        worktreeDir: ctx.worktreeDir,
        resolvedCommit: ctx.resolvedCommit,
        tarballDir: ctx.tarballDir ?? null,
        h0ClosureDir: ctx.h0ClosureDir ?? null,
        h0Commit: ctx.h0Commit ?? null,
        cacheMgr: /** @type {import("../../storage/artifact-cache.mjs").ArtifactCacheManager} */ (ctx.cacheMgr),
        probeRoot: ctx.probeRoot,
        ledger: /** @type {import("../../storage/ledger.mjs").RunLedger} */ (ctx.ledger),
        broker: /** @type {import("../../providers/model-auth-broker.mjs").ModelAuthBroker} */ (ctx.broker),
        mcpBridgeScript: ctx.mcpBridgeScript,
      });
      return {
        agentId: "zhixing",
        measurable: true,
        probedVersion: String(deep.manifest?.commit ?? ZHIXING_ADAPTER_MANIFEST.baselineVersion),
        interfaceMode: /** @type {const} */ ("request_response"),
        recoveryMode: /** @type {const} */ ("durable_session_inspectable"),
        unmeasurableReason: null,
        timingsMs: deep.timingsMs,
        dualModeEquivalence: deep.dualModeEquivalence,
        stewardProbes: deep.stewardProbes,
      };
    }

    const manifest = /** @type {Record<string, unknown> | null} */ (ctx.manifest ?? null);
    return {
      agentId: "zhixing",
      measurable: Boolean(manifest),
      probedVersion: typeof manifest?.commit === "string" ? manifest.commit : ZHIXING_ADAPTER_MANIFEST.baselineVersion,
      interfaceMode: /** @type {const} */ ("request_response"),
      recoveryMode: /** @type {const} */ ("durable_session_inspectable"),
      unmeasurableReason: manifest ? null : "unmeasurable: missing_zhixing_manifest",
    };
  },
});
