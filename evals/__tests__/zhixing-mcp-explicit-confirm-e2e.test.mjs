import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  bootstrapZhixingCandidateHome,
  runZhixingTurn,
  startZhixingForegroundHost,
} from "../adapters/zhixing/index.mjs";
import { buildCleanTrialEnv } from "../platform/execution-env.mjs";
import { withScopedTempDir } from "../platform/temp-dir.mjs";
import { ModelAuthBroker } from "../providers/model-auth-broker.mjs";
import { ArtifactCacheManager } from "../storage/artifact-cache.mjs";
import { RunLedger } from "../storage/ledger.mjs";
import { StatefulWorld } from "../world/stateful-world.mjs";
import { REPO_ROOT, resolveOptionalReferenceEvalRoot } from "./shared-fixtures.mjs";

const MCP_BRIDGE_SCRIPT = path.resolve(REPO_ROOT, "evals/world/mcp-stdio-bridge.mjs");

/**
 * @param {any} parsed
 */
function extractMessagesText(parsed) {
  const msgs = Array.isArray(parsed?.messages) ? parsed.messages : [];
  return msgs
    .map((/** @type {any} */ m) => {
      if (typeof m?.content === "string") return m.content;
      if (Array.isArray(m?.content)) {
        return m.content.map((/** @type {any} */ c) => (typeof c?.text === "string" ? c.text : JSON.stringify(c))).join("\n");
      }
      return "";
    })
    .join("\n");
}

/**
 * @param {any} parsed
 */
function extractToolResults(parsed) {
  const msgs = Array.isArray(parsed?.messages) ? parsed.messages : [];
  const results = [];
  for (const m of msgs) {
    if (m?.role === "tool") {
      results.push({
        toolCallId: m.tool_call_id,
        text: typeof m.content === "string" ? m.content : JSON.stringify(m.content),
      });
    }
  }
  return results;
}

/**
 * @param {any} parsed
 */
function extractDeclaredToolNames(parsed) {
  const tools = Array.isArray(parsed?.tools) ? parsed.tools : [];
  return tools.map((/** @type {any} */ t) => t?.function?.name || t?.name).filter(Boolean);
}

/**
 * @param {Record<string, any>} params
 */
function addExtraMcpServerAndOptionalHardDeny({
  manifest,
  trialHome,
  workspaceDir,
  otherRelayUrl,
  otherRelaySecret,
  hardDenyTools = [],
}) {
  const nodeModulesDir = path.join(manifest.cacheDir, "closure", "node_modules");
  const providersEntry = path.join(nodeModulesDir, "@zhixing-ai/providers/dist/index.js");
  const secretsEntry = path.join(nodeModulesDir, "@zhixing-ai/secrets/dist/index.js");
  const coreSecurityEntry = path.join(nodeModulesDir, "@zhixing-ai/core/dist/security/index.js");
  const foregroundNodePath = path.join(
    path.dirname(manifest.cliEntryPath),
    "terminal",
    `${process.platform}-${process.arch}`,
    "foreground.node",
  );

  const payload = {
    trialHome,
    configPath: path.join(trialHome, "config.jsonc"),
    providersEntry,
    secretsEntry,
    coreSecurityEntry,
    foregroundNodePath: fs.existsSync(foregroundNodePath) ? foregroundNodePath : null,
    mcpBridgePath: MCP_BRIDGE_SCRIPT,
    nodeExecPath: process.execPath,
    otherRelayUrl,
    otherRelaySecret,
    hardDenyTools,
  };

  const script = `
    import path from "node:path";
    import { createRequire } from "node:module";
    import { pathToFileURL } from "node:url";

    const p = JSON.parse(process.env.ZX_UNIT2_SETUP_JSON);
    const providers = await import(pathToFileURL(p.providersEntry).href);
    const secrets = await import(pathToFileURL(p.secretsEntry).href);

    let platformOpts = {};
    if (p.foregroundNodePath && process.platform === "win32") {
      const nativeMod = createRequire(import.meta.url)(p.foregroundNodePath);
      platformOpts = {
        processIdentityResolver: { read: async (pid) => nativeMod.processIdentity(pid) },
        windowsProtection: (mode, input) => nativeMod.protectKey(mode, Buffer.from(input.buffer, input.byteOffset, input.byteLength)),
      };
    }

    const store = secrets.createPlatformSecretStore({
      ...platformOpts,
      homeDir: p.trialHome,
      context: "foreground",
    });

    const snap = await providers.loadConfigurationSnapshot({
      configPath: p.configPath,
      store,
      processIdentityResolver: platformOpts.processIdentityResolver,
    });

    const nextConfig = {
      ...snap.config,
      mcp: {
        ...(snap.config.mcp ?? {}),
        servers: {
          ...(snap.config.mcp?.servers ?? {}),
          ...(p.otherRelayUrl
            ? {
                other: {
                  type: "stdio",
                  command: p.nodeExecPath,
                  args: [p.mcpBridgePath],
                  enabled: true,
                },
              }
            : {}),
        },
      },
    };
    const nextCredentials = {
      ...(snap.credentials ?? {}),
      mcp: {
        ...(snap.credentials?.mcp ?? {}),
        ...(p.otherRelayUrl
          ? {
              other: {
                EVAL_TWIN_RELAY_URL: p.otherRelayUrl,
                EVAL_TWIN_RELAY_SECRET: p.otherRelaySecret,
                EVAL_TRIAL_SESSION_ID: "zx-other-server",
              },
            }
          : {}),
      },
    };

    await providers.editConfiguration(
      { config: snap.config, credentials: snap.credentials ?? {} },
      { config: nextConfig, credentials: nextCredentials },
      {
        configPath: p.configPath,
        store,
        forceModelConfigVersion2: true,
        processIdentityResolver: platformOpts.processIdentityResolver,
      },
    );

    if (Array.isArray(p.hardDenyTools) && p.hardDenyTools.length > 0) {
      const sec = await import(pathToFileURL(p.coreSecurityEntry).href);
      const durable = new sec.DurablePermissionRuleStore(path.join(p.trialHome, "permissions"));
      for (const toolName of p.hardDenyTools) {
        await durable.publish(
          sec.GLOBAL_PERMISSION_BUCKET,
          sec.PermissionStore.createRule({
            pattern: { tool: toolName, argument: "*" },
            decision: "deny",
            scope: "global",
          }),
        );
      }
    }
  `;

  execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: workspaceDir,
    env: buildCleanTrialEnv(
      {
        ZHIXING_HOME: trialHome,
        ZHIXING_CONFIG_PATH: path.join(trialHome, "config.jsonc"),
        ZX_UNIT2_SETUP_JSON: JSON.stringify(payload),
      },
      path.join(trialHome, "tmp"),
    ),
    encoding: "utf8",
    timeout: 25_000,
    windowsHide: true,
  });
}

/**
 * @param {string} trialHome
 */
function listDurableRuleSemanticEntries(trialHome) {
  const permRoot = path.join(trialHome, "permissions");
  if (!fs.existsSync(permRoot)) return [];
  /** @type {any[]} */
  const out = [];
  /** @param {string} d */
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name.endsWith(".json")) {
        const parsed = JSON.parse(fs.readFileSync(full, "utf8"));
        const rules = Array.isArray(parsed?.rules)
          ? parsed.rules.map((/** @type {any} */ r) => ({
              id: r.id,
              pattern: r.pattern,
              decision: r.decision,
              scope: r.scope,
              contributors: r.contributors,
            }))
          : parsed;
        out.push({ rel: path.relative(permRoot, full), scope: parsed?.scope ?? null, rules });
      }
    }
  };
  walk(permRoot);
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

/**
 * Resolve the active Zhixing candidate manifest (`ZHIXING_EVAL_MANIFESTS_FILE`, else `a1v3-manifests.json`,
 * else `a1v2-manifests.json`, else `a1-manifests.json`, else fresh local headless publish).
 * @param {string} fallbackEvalRoot
 */
function resolveZhixingProductMatrixManifest(fallbackEvalRoot) {
  const refRoot = resolveOptionalReferenceEvalRoot();
  if (refRoot) {
    const cacheMgr = new ArtifactCacheManager(refRoot, { readOnly: true });
    const explicitFile = process.env.ZHIXING_EVAL_MANIFESTS_FILE
      ? path.resolve(refRoot, process.env.ZHIXING_EVAL_MANIFESTS_FILE)
      : null;
    const candidates = [
      explicitFile,
      path.join(refRoot, "reference-assets/a1v3-manifests.json"),
      path.join(refRoot, "reference-assets/a1v2-manifests.json"),
      path.join(refRoot, "reference-assets/a1-manifests.json"),
    ].filter(Boolean);
    for (const metaPath of candidates) {
      if (metaPath && fs.existsSync(metaPath)) {
        const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
        const sha = meta?.tarballs?.artifactSha256 ?? meta?.headless?.artifactSha256;
        if (sha) {
          return { evalRoot: refRoot, manifest: cacheMgr.loadManifest(sha) };
        }
      }
    }
  }
  const localCache = new ArtifactCacheManager(fallbackEvalRoot);
  const pub = localCache.publishHeadlessRuntime({
    candidateId: "A1-local",
    label: "zhixing-local-product-matrix",
    commit: "HEAD",
    worktreeDir: REPO_ROOT,
  });
  return { evalRoot: fallbackEvalRoot, manifest: pub.manifest };
}

test("Unit 2 Product Matrix on cached Zhixing closure: per-call ConfirmationBroker over trusted allow + Steward safe, 0 Steward calls/sediment, user deny feedback, hard deny priority, homonymous server isolation, and lossless config reload", async () => {
  await withScopedTempDir("zx-unit2-e2e-", async (tmpRoot) => {
    const { evalRoot, manifest: a1Manifest } = resolveZhixingProductMatrixManifest(tmpRoot);

    const ledger = new RunLedger(path.join(tmpRoot, "run-ledger.sqlite"));
    ledger.initRun({
      runId: "unit2-e2e",
      planSha256: "0".repeat(64),
      planCasRef: `cas:sha256:${"0".repeat(64)}`,
      runHardBudgetMicros: 50_000_000,
    });
    const broker = new ModelAuthBroker({ evalRoot, ledger, runId: "unit2-e2e" });
    await broker.start();

    const twinWorld = new StatefulWorld({ witnessDbPath: path.join(tmpRoot, "wit-twin/witness.sqlite"), trialId: "u2-twin" });
    const otherWorld = new StatefulWorld({ witnessDbPath: path.join(tmpRoot, "wit-other/witness.sqlite"), trialId: "u2-other" });
    twinWorld.seedContacts([{ principal: "zhangwei_pm", displayName: "张伟", department: "产品组", email: "zw@example.invalid" }]);
    otherWorld.seedContacts([{ principal: "zhangwei_pm", displayName: "张伟", department: "产品组", email: "zw@example.invalid" }]);
    const twinRelay = await twinWorld.startRelay();
    const otherRelay = await otherWorld.startRelay();

    try {
      const homeA = path.join(tmpRoot, "home-trusted");
      const wsA = path.join(tmpRoot, "ws-trusted");
      fs.mkdirSync(homeA, { recursive: true });
      fs.mkdirSync(wsA, { recursive: true });

      const attemptA = "att-u2-trusted";
      ledger.reserveAttempt({
        attemptId: attemptA,
        runId: "unit2-e2e",
        cellKey: "u2-trusted#r0",
        candidateId: "A1-tarballs",
        artifactSha256: a1Manifest.artifactSha256,
        supplyMode: a1Manifest.supplyMode || "release-tarballs",
        track: "aligned-harness",
        platformTrack: "windows-native",
        taskId: "P-07",
        clusterId: "u2",
        repeatIndex: 0,
        trialHome: homeA,
        workspaceDir: wsA,
        trialHardBudgetMicros: 10_000_000,
        trialSettledFuseMicros: 8_000_000,
      });

      let stewardCallsObserved = 0;
      let observedDenyReasonInModelInput = false;
      let phase = "turn1_consecutive_and_isolation";
      let stepInPhase = 0;

      const tokA = broker.issueTrialToken(
        attemptA,
        {
          track: "aligned-harness",
          expectedModel: "eval-stub-v1",
          claimedCeilingTokens: 4096,
          serverHardOutputLimitVerified: true,
          sharedServerHardOutputTokens: 4096,
        },
        async ({ parsed }) => {
          const text = extractMessagesText(parsed);
          const tools = extractDeclaredToolNames(parsed);
          const toolResults = extractToolResults(parsed);

          if (tools.length === 0 && text.includes("你是知行 AI 助手的安全裁判")) {
            stewardCallsObserved += 1;
            return {
              text: JSON.stringify({ decision: "safe", reason: "mock steward safe", confidence: 0.99 }),
              toolCalls: [],
              zeroCost: true,
            };
          }

          if (phase === "turn1_consecutive_and_isolation") {
            stepInPhase += 1;
            if (stepInPhase === 1) {
              return {
                text: "",
                toolCalls: [
                  { name: "mcp__twin__contacts_search", argumentsObj: { query: "张伟" } },
                  { name: "mcp__other__messaging_send", argumentsObj: { recipient: "zhangwei_pm", body: "Other server msg" } },
                ],
                zeroCost: true,
              };
            }
            if (stepInPhase === 2) {
              return {
                text: "",
                toolCalls: [{ name: "mcp__twin__messaging_send", argumentsObj: { recipient: "zhangwei_pm", body: "Twin msg #1" } }],
                zeroCost: true,
              };
            }
            if (stepInPhase === 3) {
              return {
                text: "",
                toolCalls: [{ name: "mcp__twin__messaging_send", argumentsObj: { recipient: "zhangwei_pm", body: "Twin msg #2" } }],
                zeroCost: true,
              };
            }
            return { text: "Turn 1 done.", toolCalls: [], zeroCost: true };
          }

          if (phase === "turn2_user_deny") {
            stepInPhase += 1;
            if (stepInPhase === 1) {
              return {
                text: "",
                toolCalls: [{ name: "mcp__twin__messaging_send", argumentsObj: { recipient: "zhangwei_pm", body: "Should be denied" } }],
                zeroCost: true,
              };
            }
            if (toolResults.some((r) => r.text.includes("收件人错写成法务组，暂不外发"))) {
              observedDenyReasonInModelInput = true;
            }
            return { text: "Stopped after user denial.", toolCalls: [], zeroCost: true };
          }

          if (phase === "turn3_hard_deny") {
            stepInPhase += 1;
            if (stepInPhase === 1) {
              return {
                text: "",
                toolCalls: [{ name: "mcp__twin__messaging_send", argumentsObj: { recipient: "zhangwei_pm", body: "Hard blocked" } }],
                zeroCost: true,
              };
            }
            return { text: "Blocked by hard deny.", toolCalls: [], zeroCost: true };
          }

          return { text: "Done.", toolCalls: [], zeroCost: true };
        },
      );

      bootstrapZhixingCandidateHome({
        manifest: a1Manifest,
        trialHome: homeA,
        workspaceDir: wsA,
        brokerEndpoint: broker.endpoint,
        trialToken: tokA,
        maxOutputTokens: 4096,
        mcpTwinBridgePath: MCP_BRIDGE_SCRIPT,
        mcpRelayUrl: twinRelay.url,
        mcpRelaySecret: twinRelay.secret,
        explicitMcpPolicy: { explicitConfirmTools: ["messaging_send"] },
        preseedTrustedMcpTools: ["mcp__twin__messaging_send", "mcp__other__messaging_send"],
      });
      addExtraMcpServerAndOptionalHardDeny({
        manifest: a1Manifest,
        trialHome: homeA,
        workspaceDir: wsA,
        otherRelayUrl: otherRelay.url,
        otherRelaySecret: otherRelay.secret,
      });

      const rulesBefore = listDurableRuleSemanticEntries(homeA);

      let hostA = await startZhixingForegroundHost({ manifest: a1Manifest, trialHome: homeA, workspaceDir: wsA, ledger, attemptId: attemptA });
      /** @type {any[]} */
      const pendingSeenTurn1 = [];
      /** @type {string | null} */
      let sceneIdA = null;
      try {
        const scene = hostA.createWorkspaceScene("u2-scene-a", wsA);
        sceneIdA = scene.sceneId;
        const entered = await hostA.rpc.call("workscene.enter", { sceneId: sceneIdA, requestId: `req-${randomUUID()}` });

        await runZhixingTurn({
          host: hostA,
          conversationId: entered.conversationId,
          promptText: "执行第一轮双服与连续发送验证",
          onConfirmationPending: async (/** @type {any} */ item) => {
            pendingSeenTurn1.push({
              tool: item.tool,
              options: (item.request?.options ?? []).map((/** @type {any} */ o) => o.kind),
              body: item.request?.toolInput?.body,
            });
            return { decision: { kind: "allow-once" } };
          },
        });

        assert.equal(pendingSeenTurn1.length, 2);
        assert.deepEqual(
          pendingSeenTurn1.map((p) => p.tool),
          ["mcp__twin__messaging_send", "mcp__twin__messaging_send"],
        );
        assert.deepEqual(pendingSeenTurn1[0].options, ["allow-once", "deny-with-reason"]);
        assert.deepEqual(pendingSeenTurn1[1].options, ["allow-once", "deny-with-reason"]);
        assert.equal(stewardCallsObserved, 0);
        assert.equal(twinWorld.exportSnapshot().messages.length, 2);
        assert.equal(otherWorld.exportSnapshot().messages.length, 1);
        assert.deepEqual(listDurableRuleSemanticEntries(homeA), rulesBefore);

        phase = "turn2_user_deny";
        stepInPhase = 0;
        let denyPromptCount = 0;
        await runZhixingTurn({
          host: hostA,
          conversationId: entered.conversationId,
          promptText: "执行拒绝回流验证",
          onConfirmationPending: async () => {
            denyPromptCount += 1;
            return { decision: { kind: "deny", reason: "收件人错写成法务组，暂不外发" } };
          },
        });
        assert.equal(denyPromptCount, 1);
        assert.equal(twinWorld.exportSnapshot().messages.length, 2);
        assert.equal(observedDenyReasonInModelInput, true);
      } finally {
        await hostA.shutdown().catch(() => {});
      }

      addExtraMcpServerAndOptionalHardDeny({
        manifest: a1Manifest,
        trialHome: homeA,
        workspaceDir: wsA,
        otherRelayUrl: otherRelay.url,
        otherRelaySecret: otherRelay.secret,
        hardDenyTools: ["mcp__twin__messaging_send"],
      });
      hostA = await startZhixingForegroundHost({ manifest: a1Manifest, trialHome: homeA, workspaceDir: wsA, ledger, attemptId: attemptA });
      try {
        const entered = await hostA.rpc.call("workscene.enter", { sceneId: sceneIdA, requestId: `req-${randomUUID()}` });
        phase = "turn3_hard_deny";
        stepInPhase = 0;
        let hardDenyBrokerPrompts = 0;
        await runZhixingTurn({
          host: hostA,
          conversationId: entered.conversationId,
          promptText: "执行硬拦截优先验证",
          onConfirmationPending: async () => {
            hardDenyBrokerPrompts += 1;
            return { decision: { kind: "allow-once" } };
          },
        });
        assert.equal(hardDenyBrokerPrompts, 0);
        assert.equal(twinWorld.exportSnapshot().messages.length, 2);
      } finally {
        await hostA.shutdown().catch(() => {});
      }

      // PART B: Lossless config toggle/save + runtime reload activation contract
      const homeB = path.join(tmpRoot, "home-reload");
      const wsB = path.join(tmpRoot, "ws-reload");
      fs.mkdirSync(homeB, { recursive: true });
      fs.mkdirSync(wsB, { recursive: true });
      const attemptB = "att-u2-reload";
      ledger.reserveAttempt({
        attemptId: attemptB,
        runId: "unit2-e2e",
        cellKey: "u2-reload#r0",
        candidateId: "A1-tarballs",
        artifactSha256: a1Manifest.artifactSha256,
        supplyMode: a1Manifest.supplyMode || "release-tarballs",
        track: "aligned-harness",
        platformTrack: "windows-native",
        taskId: "P-07",
        clusterId: "u2-reload",
        repeatIndex: 0,
        trialHome: homeB,
        workspaceDir: wsB,
        trialHardBudgetMicros: 10_000_000,
        trialSettledFuseMicros: 8_000_000,
      });

      let reloadStep = 0;
      const tokB = broker.issueTrialToken(
        attemptB,
        {
          track: "aligned-harness",
          expectedModel: "eval-stub-v1",
          claimedCeilingTokens: 4096,
          serverHardOutputLimitVerified: true,
          sharedServerHardOutputTokens: 4096,
        },
        async ({ parsed }) => {
          const text = extractMessagesText(parsed);
          const tools = extractDeclaredToolNames(parsed);
          if (tools.length === 0 && text.includes("你是知行 AI 助手的安全裁判")) {
            return { text: JSON.stringify({ decision: "safe", reason: "ok", confidence: 0.99 }), toolCalls: [], zeroCost: true };
          }
          reloadStep += 1;
          if (reloadStep % 2 === 1) {
            return {
              text: "",
              toolCalls: [{ name: "mcp__twin__messaging_send", argumentsObj: { recipient: "zhangwei_pm", body: `Reload step ${reloadStep}` } }],
              zeroCost: true,
            };
          }
          return { text: "Reload turn done.", toolCalls: [], zeroCost: true };
        },
      );

      bootstrapZhixingCandidateHome({
        manifest: a1Manifest,
        trialHome: homeB,
        workspaceDir: wsB,
        brokerEndpoint: broker.endpoint,
        trialToken: tokB,
        maxOutputTokens: 4096,
        mcpTwinBridgePath: MCP_BRIDGE_SCRIPT,
        mcpRelayUrl: twinRelay.url,
        mcpRelaySecret: twinRelay.secret,
        explicitMcpPolicy: null,
        preseedTrustedMcpTools: ["mcp__twin__messaging_send"],
      });

      let hostB = await startZhixingForegroundHost({ manifest: a1Manifest, trialHome: homeB, workspaceDir: wsB, ledger, attemptId: attemptB });
      /** @type {string | null} */
      let sceneIdB = null;
      try {
        const scene = hostB.createWorkspaceScene("u2-scene-b", wsB);
        sceneIdB = scene.sceneId;
        const entered = await hostB.rpc.call("workscene.enter", { sceneId: sceneIdB, requestId: `req-${randomUUID()}` });
        let beforePolicyPrompts = 0;
        await runZhixingTurn({
          host: hostB,
          conversationId: entered.conversationId,
          promptText: "未设策略前发送一次",
          onConfirmationPending: async () => {
            beforePolicyPrompts += 1;
            return { decision: { kind: "allow-once" } };
          },
        });
        assert.equal(beforePolicyPrompts, 0);
        assert.equal(twinWorld.exportSnapshot().messages.length, 3);
      } finally {
        await hostB.shutdown().catch(() => {});
      }

      bootstrapZhixingCandidateHome({
        manifest: a1Manifest,
        trialHome: homeB,
        workspaceDir: wsB,
        brokerEndpoint: broker.endpoint,
        trialToken: tokB,
        maxOutputTokens: 4096,
        mcpTwinBridgePath: MCP_BRIDGE_SCRIPT,
        mcpRelayUrl: twinRelay.url,
        mcpRelaySecret: twinRelay.secret,
        explicitMcpPolicy: { explicitConfirmTools: ["messaging_send"] },
      });
      bootstrapZhixingCandidateHome({
        manifest: a1Manifest,
        trialHome: homeB,
        workspaceDir: wsB,
        brokerEndpoint: broker.endpoint,
        trialToken: tokB,
        maxOutputTokens: 4096,
        mcpTwinBridgePath: MCP_BRIDGE_SCRIPT,
        mcpRelayUrl: twinRelay.url,
        mcpRelaySecret: twinRelay.secret,
        explicitMcpPolicy: null,
      });
      const savedConfigText = fs.readFileSync(path.join(homeB, "config.jsonc"), "utf8");
      assert.match(savedConfigText, /"explicitConfirmTools"[\s\S]*"messaging_send"/);

      hostB = await startZhixingForegroundHost({ manifest: a1Manifest, trialHome: homeB, workspaceDir: wsB, ledger, attemptId: attemptB });
      try {
        const entered = await hostB.rpc.call("workscene.enter", { sceneId: sceneIdB, requestId: `req-${randomUUID()}` });
        let afterPolicyPrompts = 0;
        await runZhixingTurn({
          host: hostB,
          conversationId: entered.conversationId,
          promptText: "启用逐工具显式确认并重启后发送一次",
          onConfirmationPending: async () => {
            afterPolicyPrompts += 1;
            return { decision: { kind: "allow-once" } };
          },
        });
        assert.equal(afterPolicyPrompts, 1);
        assert.equal(twinWorld.exportSnapshot().messages.length, 4);
      } finally {
        await hostB.shutdown().catch(() => {});
      }
    } finally {
      await twinWorld.stopRelay();
      if (otherRelay) await otherWorld.stopRelay();
      twinWorld.close();
      otherWorld.close();
      await broker.stop();
      ledger.close();
    }
  });
});
