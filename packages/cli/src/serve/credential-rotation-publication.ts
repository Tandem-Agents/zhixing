import type { ChannelStatus } from "@zhixing-ai/core/channels";
import { ModelResponse, type LLMProvider, type Message } from "@zhixing-ai/core";
import type { SecretRef } from "@zhixing-ai/core/contracts";
import { canonicalize, protocolDigest } from "@zhixing-ai/core/protocol";
import type { McpRuntimeServerStatus } from "../runtime/mcp-runtime-ports.js";
import {
  createProvider,
  isLLMConfigV2,
  isLegacyLLMConfigV1,
  resolveConnection,
  resolveProvider,
  type ProviderCredentialProjection,
} from "@zhixing-ai/providers";
import { CredentialExposureAuthority } from "./credential-exposure-authority.js";
import type { CredentialRotationSecretProjection } from "../runtime/runtime-secret-projections.js";
import type { RuntimeCredentialRotationConfigurationProjection } from "../runtime/runtime-configuration-projections.js";

type CredentialKind = "provider" | "channel" | "mcp";

interface CurrentCredentialBinding {
  readonly kind: CredentialKind;
  readonly id: string;
  readonly logicalBindingId: string;
  readonly bindingId: string;
  readonly service: string;
  readonly value: unknown;
}

export interface CredentialRotationPublicationOptions {
  readonly authority: CredentialExposureAuthority;
  readonly deviceId: string;
  readonly configuration: RuntimeCredentialRotationConfigurationProjection;
  readonly credentials: CredentialRotationSecretProjection;
  readonly credentialGeneration: string | null;
  readonly readCredentials: () => Promise<CredentialRotationSecretProjection>;
  readonly mcpStatuses: () => readonly McpRuntimeServerStatus[];
  readonly channelStatuses: () => readonly ChannelStatus[];
  readonly waitForChannels?: () => Promise<void>;
  /** Production provider probes must enter the shared authority control governor. */
  readonly governProvider?: (provider: LLMProvider) => LLMProvider;
  readonly probeProvider?: (input: {
    readonly providerId: string;
    readonly model: string;
    readonly configuration: RuntimeCredentialRotationConfigurationProjection;
    readonly credentials: ProviderCredentialProjection;
  }) => Promise<string>;
  readonly now?: () => string;
}

/**
 * Completes only the finite credential rotations already demanded by the
 * durable exposure projection. It neither rotates third-party credentials nor
 * creates a second readiness source.
 * 从待轮换索引起步，修订号按受影响绑定精确读聚合：读取随待轮换数，不扫描全部过往身份。
 */
export async function publishRequiredCredentialRotations(
  options: CredentialRotationPublicationOptions,
): Promise<void> {
  const bindings = currentCredentialBindings(options);
  if (bindings.length === 0) return;

  const compromised = await options.authority.compromisedRecords();
  if (compromised.length === 0) return;
  if (!options.credentialGeneration) {
    throw new Error("Credential rotation requires a committed SecretStore generation");
  }

  for (const old of compromised) {
    const matches = bindings.filter((binding) =>
      binding.service === old.service &&
      binding.logicalBindingId === logicalBindingId(old.bindingId));
    if (matches.length === 0) continue;
    if (matches.length !== 1) {
      throw new Error("Credential rotation binding is ambiguous");
    }
    const binding = matches[0]!;
    // 同一绑定、同一服务的全部记录与这条旧记录里最大的修订号，再加一
    const revision = Math.max(
      await options.authority.bindingRevision(binding.bindingId, binding.service),
      old.bindingRevision ?? 0,
    ) + 1;
    const requestId = protocolDigest("CredentialRotationRequest", 1, {
      credentialGeneration: options.credentialGeneration,
      deviceId: options.deviceId,
      oldDeviceId: old.deviceId,
      oldBindingId: old.bindingId,
      bindingId: binding.bindingId,
      service: binding.service,
      revision,
    });
    const readiness = readinessFor(binding, options);
    await options.authority.publishRotation({
      requestId,
      oldDeviceId: old.deviceId,
      oldBindingId: old.bindingId,
      ref: {
        kind: binding.kind,
        bindingId: binding.bindingId,
      } satisfies SecretRef,
      service: binding.service,
      bindingRevision: revision,
      verifyPrincipal: async () => ({
        verification: "service-verified",
        canonicalProviderPrincipal: await readiness.verify(),
      }),
      publishAndReadBack: async () => {
        const stored = await options.readCredentials();
        const exact = credentialValue(stored, binding);
        if (canonicalize(exact) !== canonicalize(binding.value)) {
          throw new Error("Credential rotation SecretStore read-back does not match the saved binding");
        }
      },
      readiness: readiness.assertCurrent,
      ...(old.tenant ? { tenant: old.tenant } : {}),
      ...(old.scopes ? { scopes: old.scopes } : {}),
      ...(old.rotationHint ? { rotationHint: old.rotationHint } : {}),
    });
  }
}

function currentCredentialBindings(
  options: CredentialRotationPublicationOptions,
): CurrentCredentialBinding[] {
  const bindings: CurrentCredentialBinding[] = [];
  const seenProviderIds = new Set<string>();
  const revoked = new Set(options.credentials.revokedModelSecretRefs ?? []);
  for (const [id, entry] of Object.entries(options.credentials.modelSecrets ?? {})) {
    if (revoked.has(id) || entry.value.trim().length === 0) continue;
    seenProviderIds.add(id);
    bindings.push(binding("provider", id, `provider-${id}`, entry, options.deviceId));
  }
  for (const [id, entry] of Object.entries(options.credentials.providers ?? {})) {
    if (seenProviderIds.has(id) || entry.apiKey.trim().length === 0) continue;
    bindings.push(binding("provider", id, `provider-${id}`, entry, options.deviceId));
  }
  for (const [id, entry] of Object.entries(options.credentials.mcp ?? {})) {
    if (!Object.values(entry).some((value) => value.trim().length > 0)) continue;
    bindings.push(binding("mcp", id, `mcp-${id}`, entry, options.deviceId));
  }
  for (const [id, entry] of Object.entries(options.credentials.channels ?? {})) {
    if (!options.configuration.messaging?.[id]) continue;
    if (!Object.values(entry).some((value) => value.trim().length > 0)) continue;
    bindings.push(binding("channel", id, `channel-${id}`, entry, options.deviceId));
  }
  return bindings.sort((left, right) =>
    `${left.service}/${left.bindingId}`.localeCompare(
      `${right.service}/${right.bindingId}`,
      "en-US",
    ));
}

function binding(
  kind: CredentialKind,
  id: string,
  service: string,
  value: unknown,
  deviceId: string,
): CurrentCredentialBinding {
  const logicalBindingId = `credential-${kind}-${id}`;
  return Object.freeze({
    kind,
    id,
    logicalBindingId,
    bindingId: `user-alias:${deviceId}:${logicalBindingId}`,
    service,
    value,
  });
}

function logicalBindingId(bindingId: string): string {
  const match = /^user-alias:[^:]+:(.+)$/u.exec(bindingId);
  return match?.[1] ?? bindingId;
}

function credentialValue(
  credentials: CredentialRotationSecretProjection,
  binding: CurrentCredentialBinding,
): unknown {
  switch (binding.kind) {
    case "provider":
      return credentials.modelSecrets?.[binding.id] ?? credentials.providers?.[binding.id];
    case "channel":
      return credentials.channels?.[binding.id];
    case "mcp":
      return credentials.mcp?.[binding.id];
  }
}

function readinessFor(
  binding: CurrentCredentialBinding,
  options: CredentialRotationPublicationOptions,
): { readonly verify: () => Promise<string>; readonly assertCurrent: () => Promise<void> } {
  switch (binding.kind) {
    case "provider": {
      const model = providerModel(options.configuration, binding.id);
      if (!model) throw new Error(`Credential rotation provider is not active: ${binding.id}`);
      let verified = false;
      return {
        verify: async () => {
          const providerCreds: ProviderCredentialProjection = {
            ...(options.credentials.providers ? { providers: options.credentials.providers } : {}),
            ...(options.credentials.modelSecrets ? { modelSecrets: options.credentials.modelSecrets } : {}),
            ...(options.credentials.revokedModelSecretRefs
              ? { revokedModelSecretRefs: options.credentials.revokedModelSecretRefs }
              : {}),
          };
          const principal = await (options.probeProvider ?? ((input) => {
            if (!options.governProvider) {
              throw new Error("Credential provider verification governor is not configured");
            }
            return probeProviderCredential(input, options.governProvider);
          }))({
            providerId: binding.id,
            model,
            configuration: options.configuration,
            credentials: providerCreds,
          });
          verified = true;
          return principal;
        },
        assertCurrent: async () => {
          if (
            !verified ||
            providerModel(options.configuration, binding.id) !== model
          ) {
            throw new Error("Credential rotation provider readiness changed");
          }
        },
      };
    }
    case "mcp": {
      const assertConnected = () => {
        const status = options.mcpStatuses().find((item) => item.serverId === binding.id);
        if (!status || status.status !== "connected") {
          throw new Error(`Credential rotation MCP service is not connected: ${binding.id}`);
        }
        return status;
      };
      return {
        verify: async () => {
          const status = assertConnected();
          return `mcp:${binding.id}:${status.transport}`;
        },
        assertCurrent: async () => { assertConnected(); },
      };
    }
    case "channel": {
      const adapterId = options.configuration.messaging?.[binding.id]?.type ??
        binding.id;
      const assertConnected = () => {
        const status = options.channelStatuses().find((item) => item.channelId === binding.id);
        if (!status || status.state !== "connected" || status.configurationIssue) {
          throw new Error(`Credential rotation channel is not connected: ${binding.id}`);
        }
      };
      return {
        verify: async () => {
          await options.waitForChannels?.();
          assertConnected();
          const entry = options.credentials.channels?.[binding.id] ?? {};
          return `channel:${binding.id}:${entry.appId ?? adapterId}`;
        },
        assertCurrent: async () => { assertConnected(); },
      };
    }
  }
}

function providerModel(
  configuration: RuntimeCredentialRotationConfigurationProjection,
  providerOrSecretId: string,
): string | undefined {
  const llm: unknown = configuration.llm;
  if (!llm) return undefined;
  if (isLLMConfigV2(llm)) {
    const matchingConnections = new Set(
      Object.entries(llm.connections)
        .filter(
          ([connectionId, conn]) =>
            connectionId === providerOrSecretId ||
            ((conn.auth.mode === "api-key" || conn.auth.mode === "header") &&
              conn.auth.secretRef === providerOrSecretId),
        )
        .map(([connectionId]) => connectionId),
    );
    for (const role of [llm.main, llm.light, llm.power]) {
      if (role && matchingConnections.has(role.connectionId)) return role.model;
    }
    return undefined;
  }
  if (!isLegacyLLMConfigV1(llm)) return undefined;
  for (const role of [llm.main, llm.light, llm.power]) {
    if (role?.provider === providerOrSecretId) return role.model;
  }
  return undefined;
}

async function probeProviderCredential(input: {
  readonly providerId: string;
  readonly model: string;
  readonly configuration: RuntimeCredentialRotationConfigurationProjection;
  readonly credentials: ProviderCredentialProjection;
}, governProvider: (provider: LLMProvider) => LLMProvider): Promise<string> {
  let targetId = input.providerId;
  let resolvedEndpoint: string;
  if (isLLMConfigV2(input.configuration.llm)) {
    const match = Object.entries(input.configuration.llm.connections).find(
      ([connId, conn]) =>
        connId === input.providerId ||
        ((conn.auth.mode === "api-key" || conn.auth.mode === "header") &&
          conn.auth.secretRef === input.providerId),
    );
    if (!match) {
      throw new Error(`Credential rotation v2 connection not found: ${input.providerId}`);
    }
    targetId = match[0];
    const resolved = resolveConnection(
      targetId,
      match[1],
      input.credentials,
      { networkProxy: input.configuration.network?.proxy },
    );
    resolvedEndpoint = resolved.baseUrl;
  } else {
    const resolved = resolveProvider(input.providerId, input.credentials);
    resolvedEndpoint = resolved.baseUrl;
  }
  const provider = governProvider(
    createProvider(input.configuration, input.credentials, targetId),
  );
  const abort = new AbortController();
  const timer = setTimeout(
    () => abort.abort(new Error("Credential provider verification timed out")),
    15_000,
  );
  try {
    const messages: Message[] = [{
      role: "user",
      content: [{ type: "text", text: "Reply with OK." }],
    }];
    const response = new ModelResponse();
    for await (const event of response.read(abortSignal => provider.chat({
      model: input.model,
      messages,
      maxTokens: 1,
      temperature: 0,
      includeStreamMetadata: true,
      abortSignal,
    }), abort.signal)) {
      if (event.type === "error") throw event.error;
    }
    // This one-token probe establishes a service response only. It never
    // adopts generated content as a decision, even when the reply hits the cap.
    abort.signal.throwIfAborted();
    if (!response.completeText && response.stopReason !== "max_tokens")
      throw new Error("Credential provider verification did not complete");
  } finally {
    clearTimeout(timer);
    await provider.close?.().catch(() => {});
  }
  return `provider:${targetId}:${resolvedEndpoint}`;
}
