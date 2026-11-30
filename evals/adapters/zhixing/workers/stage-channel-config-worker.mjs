import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Standalone statically-checked child worker for staging `messaging.<channelId>` + `extension-edits/<channelId>`
 * via the candidate's own `@zhixing-ai/providers` `editConfiguration`.
 */
async function main() {
  const raw = process.env.ZX_STAGE_CHAN_JSON;
  if (!raw) throw new Error("Missing ZX_STAGE_CHAN_JSON");
  const p = JSON.parse(raw);

  const providers = await import(pathToFileURL(p.providersEntry).href);
  const secrets = await import(pathToFileURL(p.secretsEntry).href);

  /** @type {Record<string, any>} */
  let platformOpts = {};
  if (p.foregroundNodePath && process.platform === "win32") {
    const nativeMod = createRequire(import.meta.url)(p.foregroundNodePath);
    platformOpts = {
      processIdentityResolver: { read: async (/** @type {number} */ pid) => nativeMod.processIdentity(pid) },
      windowsProtection: (/** @type {string} */ mode, /** @type {Uint8Array} */ input) =>
        nativeMod.protectKey(mode, Buffer.from(input.buffer, input.byteOffset, input.byteLength)),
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
    messaging: { ...(snap.config.messaging ?? {}), [p.channelId]: p.entry },
  };
  const nextCredentials = {
    ...snap.credentials,
    channels: { ...(snap.credentials.channels ?? {}), [p.channelId]: p.creds },
  };
  await providers.editConfiguration(
    { config: snap.config, credentials: snap.credentials },
    { config: nextConfig, credentials: nextCredentials },
    {
      configPath: p.configPath,
      store,
      forceModelConfigVersion2: true,
      processIdentityResolver: platformOpts.processIdentityResolver,
      prepare: async () => [
        {
          ref: { kind: "channel", bindingId: `extension-edits/${p.channelId}` },
          value: JSON.stringify({
            revision: randomUUID(),
            entry: p.entry,
            credentials: p.creds,
            intent: { enabled: true, expectedIntentRevision: 0 },
          }),
        },
      ],
    },
  );
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack || err.message : String(err)}\n`);
  process.exitCode = 1;
});
