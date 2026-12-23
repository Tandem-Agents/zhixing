import type { ProviderCredentialProjection, ZhixingCredentials } from "@zhixing-ai/providers/configuration";

/** Model checks in the editor need no channel, MCP or protected endpoint data. */
export function modelCheckCredentials({
  providers, modelSecrets, revokedModelSecretRefs, compromisedModelSecretTokens,
}: ZhixingCredentials): ProviderCredentialProjection {
  return { providers, modelSecrets, revokedModelSecretRefs, compromisedModelSecretTokens };
}

export {
  checkModel,
  connectionCredentialStatus,
  hasApiKey,
  isConnectionReady,
  type ConnectionCredentialStatus,
  type ModelIssue,
} from "../../runtime/model-configuration-check.js";
