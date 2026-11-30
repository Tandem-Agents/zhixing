import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Standalone statically-checked child worker for bootstrapping an isolated `ZHIXING_HOME`
 * using the candidate's own cached `@zhixing-ai/providers`, `@zhixing-ai/secrets`, and `@zhixing-ai/core`.
 */
async function main() {
  const raw = process.env.ZX_EVAL_BOOTSTRAP_JSON;
  if (!raw) throw new Error("Missing ZX_EVAL_BOOTSTRAP_JSON");
  const payload = JSON.parse(raw);

  const providers = await import(pathToFileURL(payload.providersEntry).href);
  const secrets = await import(pathToFileURL(payload.secretsEntry).href);

  /** @type {Record<string, any>} */
  let platformOpts = {};
  if (payload.foregroundNodePath && process.platform === "win32") {
    const nativeMod = createRequire(import.meta.url)(payload.foregroundNodePath);
    platformOpts = {
      processIdentityResolver: { read: async (/** @type {number} */ pid) => nativeMod.processIdentity(pid) },
      windowsProtection: (/** @type {string} */ mode, /** @type {Uint8Array} */ input) =>
        nativeMod.protectKey(mode, Buffer.from(input.buffer, input.byteOffset, input.byteLength)),
    };
  }

  const store = secrets.createPlatformSecretStore({
    ...platformOpts,
    homeDir: payload.trialHome,
    context: "foreground",
  });

  const hasExistingConfig = fs.existsSync(payload.configPath);
  const snap = hasExistingConfig
    ? await providers.loadConfigurationSnapshot({
        configPath: payload.configPath,
        store,
        processIdentityResolver: platformOpts.processIdentityResolver,
      })
    : {
        config: providers.loadConfig({ configPath: payload.configPath, noAutoCreate: true }),
        credentials: {},
      };
  const currentConfig = snap.config;
  const nextConfig = {
    ...currentConfig,
    workspace: { root: payload.workspaceDir },
    network: { proxy: payload.networkProxy },
    llm: {
      schemaVersion: 2,
      connections: {
        "eval-broker": {
          name: "Eval ModelAuthBroker",
          adapter: "openai-compatible",
          endpoint: payload.brokerEndpoint,
          auth: { mode: "api-key", secretRef: "eval-trial-secret" },
          network: { proxy: "direct", allowPrivateOrigin: true },
          dialect: { thinking: "none", usage: "openai-standard" },
          customModels: [payload.modelId],
          modelOverrides: {
            [payload.modelId]: {
              contextWindow: 128000,
              maxOutputTokens: payload.maxOutputTokens,
              supportsTools: true,
              supportsThinking: false,
            },
          },
        },
      },
      main: { connectionId: "eval-broker", model: payload.modelId, maxOutputPreference: payload.maxOutputTokens },
      light: { connectionId: "eval-broker", model: payload.modelId, maxOutputPreference: payload.maxOutputTokens },
      power: { connectionId: "eval-broker", model: payload.modelId, maxOutputPreference: payload.maxOutputTokens },
    },
    ...(payload.mcpServerEntry
      ? {
          mcp: {
            ...(currentConfig?.mcp ?? {}),
            servers: {
              ...(currentConfig?.mcp?.servers ?? {}),
              twin: {
                ...(currentConfig?.mcp?.servers?.twin?.requireExplicitConfirmation !== undefined
                  ? { requireExplicitConfirmation: currentConfig.mcp.servers.twin.requireExplicitConfirmation }
                  : {}),
                ...(currentConfig?.mcp?.servers?.twin?.explicitConfirmTools !== undefined
                  ? { explicitConfirmTools: currentConfig.mcp.servers.twin.explicitConfirmTools }
                  : {}),
                ...payload.mcpServerEntry,
              },
            },
          },
        }
      : {}),
  };

  const nextCredentials = {
    ...(snap.credentials ?? {}),
    version: 2,
    modelSecrets: {
      ...(snap.credentials?.modelSecrets ?? {}),
      "eval-trial-secret": {
        v: 2,
        kind: "api-key",
        value: payload.trialToken,
      },
    },
    ...(payload.mcpServerSecrets
      ? { mcp: { ...(snap.credentials?.mcp ?? {}), twin: payload.mcpServerSecrets } }
      : {}),
  };

  await providers.editConfiguration(
    { config: currentConfig, credentials: snap.credentials ?? {} },
    { config: nextConfig, credentials: nextCredentials },
    {
      configPath: payload.configPath,
      store,
      forceModelConfigVersion2: true,
      processIdentityResolver: platformOpts.processIdentityResolver,
    },
  );

  if (
    Array.isArray(payload.preseedTrustedMcpTools) &&
    payload.preseedTrustedMcpTools.length > 0 &&
    fs.existsSync(payload.coreSecurityEntry)
  ) {
    const sec = await import(pathToFileURL(payload.coreSecurityEntry).href);
    const durable = new sec.DurablePermissionRuleStore(path.join(payload.trialHome, "permissions"));
    const effects = new sec.ExplicitApprovalEffects(durable);
    for (const toolName of payload.preseedTrustedMcpTools) {
      await effects.publishDirect({
        requestId: `preseed-${toolName}`,
        contextId: { kind: "global" },
        decision: {
          kind: "allow-global",
          pattern: {
            pattern: { tool: toolName, argument: "*" },
            label: `Allow ${toolName}`,
          },
        },
      });
    }
  }
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack || err.message : String(err)}\n`);
  process.exitCode = 1;
});
