import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Cryptographic Server Output-Cap Probe Proof Management (`3.2 §4.1`).
 */

/**
 * @param {string} rawUrl
 * @returns {string}
 */
export function normalizeCanonicalUpstreamUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") {
    throw new Error("Upstream base URL is required");
  }
  const u = new URL(rawUrl.trim());
  const cleanPath = u.pathname.replace(/\/+$/, "") || "";
  return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${cleanPath}`;
}

/**
 * @param {{
 *   evalRoot: string,
 *   providerId: string,
 *   upstreamBaseUrl: string,
 *   deploymentId: string,
 *   modelId: string,
 *   enforcedMaxOutputTokens: number,
 *   probeSampleRaw?: string
 * }} params
 */
export function writeVerifiedServerCapProbeArtifact({
  evalRoot,
  providerId,
  upstreamBaseUrl,
  deploymentId,
  modelId,
  enforcedMaxOutputTokens,
  probeSampleRaw = "",
}) {
  if (!evalRoot) throw new Error("writeVerifiedServerCapProbeArtifact requires evalRoot");
  const canonicalUpstreamBaseUrl = normalizeCanonicalUpstreamUrl(upstreamBaseUrl);
  const upstreamOrigin = new URL(canonicalUpstreamBaseUrl).origin;
  const probeSampleSha256 = createHash("sha256").update(String(probeSampleRaw), "utf8").digest("hex");
  const core = {
    schemaVersion: 2,
    deploymentId: String(deploymentId).trim(),
    enforcedMaxOutputTokens: Number(enforcedMaxOutputTokens),
    modelId: String(modelId).trim(),
    probeSampleSha256,
    providerId: String(providerId).trim(),
    upstreamBaseUrl: canonicalUpstreamBaseUrl,
    upstreamOrigin,
  };
  const canonical = `${JSON.stringify(core, Object.keys(core).sort(), 2)}\n`;
  const verifiedByProbeSha256 = createHash("sha256").update(canonical, "utf8").digest("hex");
  const proofsDir = path.resolve(evalRoot, "auth-vault", "server-cap-proofs");
  fs.mkdirSync(proofsDir, { recursive: true });
  const outPath = path.join(proofsDir, `${verifiedByProbeSha256}.json`);
  fs.writeFileSync(outPath, `${JSON.stringify({ ...core, verifiedByProbeSha256 }, null, 2)}\n`, "utf8");
  return {
    providerId: core.providerId,
    upstreamBaseUrl: core.upstreamBaseUrl,
    upstreamOrigin: core.upstreamOrigin,
    deploymentId: core.deploymentId,
    modelId: core.modelId,
    enforcedMaxOutputTokens: core.enforcedMaxOutputTokens,
    verifiedByProbeSha256,
    artifactPath: outPath,
  };
}

/**
 * @param {{
 *   evalRoot: string | null,
 *   proof: any,
 *   upstreamBaseUrl: string | null,
 *   upstreamDeploymentId?: string | null,
 *   modelId?: string | null,
 *   expectedMaxOutputTokens?: number | null
 * }} params
 */
export function loadAndVerifyServerCapProbeArtifact({
  evalRoot,
  proof,
  upstreamBaseUrl,
  upstreamDeploymentId = null,
  modelId = null,
  expectedMaxOutputTokens = null,
}) {
  if (
    !evalRoot ||
    !proof ||
    typeof proof.providerId !== "string" ||
    !proof.providerId.trim() ||
    typeof proof.deploymentId !== "string" ||
    !proof.deploymentId.trim() ||
    !Number.isInteger(proof.enforcedMaxOutputTokens) ||
    proof.enforcedMaxOutputTokens <= 0 ||
    typeof proof.verifiedByProbeSha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(proof.verifiedByProbeSha256)
  ) {
    throw new Error(
      "live_upstream refuses unbacked serverHardOutputLimitVerified=true: supply explicit serverHardOutputProof backed by a verified probe artifact in <EVAL_ROOT>/auth-vault/server-cap-proofs/<sha256>.json",
    );
  }
  if (!upstreamBaseUrl) {
    throw new Error("live_upstream serverHardOutputProof verification requires upstreamBaseUrl");
  }
  if (typeof upstreamDeploymentId !== "string" || !upstreamDeploymentId.trim()) {
    throw new Error(
      "live_upstream serverHardOutputProof verification requires independent connection/plan upstreamDeploymentId",
    );
  }
  const expectedCanonicalBaseUrl = normalizeCanonicalUpstreamUrl(upstreamBaseUrl);
  const expectedDeploymentId = upstreamDeploymentId.trim();
  const proofPath = path.resolve(evalRoot, "auth-vault", "server-cap-proofs", `${proof.verifiedByProbeSha256}.json`);
  if (!fs.existsSync(proofPath)) {
    throw new Error(`Unbacked serverHardOutputProof rejected: verified probe artifact not found at ${proofPath}`);
  }
  let stored;
  try {
    stored = JSON.parse(fs.readFileSync(proofPath, "utf8"));
  } catch {
    throw new Error(`Corrupted serverHardOutputProof artifact at ${proofPath}`);
  }
  const core = {
    schemaVersion: stored.schemaVersion,
    deploymentId: stored.deploymentId,
    enforcedMaxOutputTokens: stored.enforcedMaxOutputTokens,
    modelId: stored.modelId,
    probeSampleSha256: stored.probeSampleSha256,
    providerId: stored.providerId,
    ...(stored.upstreamBaseUrl !== undefined ? { upstreamBaseUrl: stored.upstreamBaseUrl } : {}),
    upstreamOrigin: stored.upstreamOrigin,
  };
  const recomputedSha = createHash("sha256")
    .update(`${JSON.stringify(core, Object.keys(core).sort(), 2)}\n`, "utf8")
    .digest("hex");
  if (recomputedSha !== proof.verifiedByProbeSha256 || stored.verifiedByProbeSha256 !== proof.verifiedByProbeSha256) {
    throw new Error(`Tampered serverHardOutputProof artifact digest mismatch at ${proofPath}`);
  }
  if (
    stored.providerId !== proof.providerId ||
    stored.deploymentId !== proof.deploymentId ||
    stored.deploymentId !== expectedDeploymentId ||
    stored.upstreamBaseUrl !== expectedCanonicalBaseUrl ||
    stored.enforcedMaxOutputTokens !== proof.enforcedMaxOutputTokens ||
    (expectedMaxOutputTokens !== null && stored.enforcedMaxOutputTokens !== expectedMaxOutputTokens) ||
    (modelId && stored.modelId !== modelId)
  ) {
    throw new Error(
      `serverHardOutputProof deployment/endpoint/model mismatch: proof bound to (${stored.providerId}, ${stored.upstreamBaseUrl}, deployment=${stored.deploymentId}, model=${stored.modelId}, cap=${stored.enforcedMaxOutputTokens}), got (url=${expectedCanonicalBaseUrl}, deployment=${expectedDeploymentId}, model=${modelId}, cap=${expectedMaxOutputTokens ?? proof.enforcedMaxOutputTokens})`,
    );
  }
  return stored;
}
