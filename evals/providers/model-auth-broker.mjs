import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import {
  loadAndVerifyServerCapProbeArtifact,
  normalizeCanonicalUpstreamUrl,
  writeVerifiedServerCapProbeArtifact,
} from "./server-cap-proof.mjs";
import { defaultStubResponder, formatProtocolResponse } from "./stub-wire-formatter.mjs";
import {
  computeUsageCostMicros,
  createIncrementalUpstreamUsageTracker,
  DEFAULT_PRICING,
  extractAuthoritativeUpstreamUsage,
  extractExplicitOutputLimit,
  normalizePricingTable,
  normalizeUsageLineItems,
} from "./usage-accounting.mjs";

export {
  computeUsageCostMicros,
  createIncrementalUpstreamUsageTracker,
  DEFAULT_PRICING,
  extractAuthoritativeUpstreamUsage,
  extractExplicitOutputLimit,
  formatProtocolResponse,
  loadAndVerifyServerCapProbeArtifact,
  normalizeCanonicalUpstreamUrl,
  normalizeUsageLineItems,
  writeVerifiedServerCapProbeArtifact,
};

/**
 * Write chunk to HTTP ServerResponse respecting Node stream backpressure (`36b` Major #7).
 * @param {http.ServerResponse} res
 * @param {Buffer | string} chunk
 */
async function writeChunkWithBackpressure(res, chunk) {
  if (res.destroyed || res.writableEnded) return;
  if (!res.write(chunk)) {
    await Promise.race([once(res, "drain"), once(res, "close")]);
  }
}

/**
 * `ModelAuthBroker` (`3.2 §4.1`):
 *   - Zero request-body mutation (`forwardedBodySha256 === ingressBodySha256`)
 *   - Pre-forward atomic dual-pool reservation (`trial_hard_budget` + `run_hard_budget`)
 *   - Omitted output-ceiling two-branch enforcement (`§7` Scenario 6)
 *   - Incremental SSE terminal-frame extraction + HTTP response backpressure handling (`36b` Major #7)
 */
export class ModelAuthBroker {
  /**
   * @param {{
   *   evalRoot?: string | null,
   *   ledger: any,
   *   runId: string,
   *   mode?: string,
   *   upstreamBaseUrl?: string | null,
   *   upstreamDeploymentId?: string | null,
   *   upstreamApiKey?: string | null,
   *   pricingTable?: Record<string, any>,
   *   upstreamFetch?: typeof globalThis.fetch
   * }} options
   */
  constructor({
    evalRoot = null,
    ledger,
    runId,
    mode = "deterministic_stub",
    upstreamBaseUrl = null,
    upstreamDeploymentId = null,
    upstreamApiKey = null,
    pricingTable = DEFAULT_PRICING,
    upstreamFetch = globalThis.fetch,
  }) {
    this.evalRoot = evalRoot ? path.resolve(evalRoot) : null;
    this.ledger = ledger;
    this.runId = runId;
    this.defaultMode = mode;
    this.defaultUpstreamBaseUrl = upstreamBaseUrl;
    this.defaultUpstreamDeploymentId = upstreamDeploymentId;
    this.defaultUpstreamApiKey = upstreamApiKey;
    this.pricingTable = normalizePricingTable(pricingTable);
    this.upstreamFetch = upstreamFetch;
    /** @type {Map<string, any>} */
    this.tokens = new Map();
    /** @type {Array<Record<string, any>>} */
    this.auditRecords = [];
    /** @type {http.Server | null} */
    this.server = null;
    this.port = 0;
  }

  /**
   * @param {string} attemptId
   * @param {Record<string, any>} [policy]
   * @param {((ctx: any) => Promise<any> | any) | null} [stubScript]
   */
  issueTrialToken(attemptId, policy = {}, stubScript = null) {
    const token = `zxeval-tok-${attemptId}-${randomUUID().replaceAll("-", "")}`;
    const resolvedMode = policy.mode ?? this.defaultMode ?? "deterministic_stub";
    const resolvedUpstreamUrl = policy.upstreamBaseUrl ?? this.defaultUpstreamBaseUrl ?? null;
    const resolvedDeploymentId = policy.upstreamDeploymentId ?? this.defaultUpstreamDeploymentId ?? null;
    const resolvedSecretHeader =
      policy.upstreamSecretHeader ??
      (this.defaultUpstreamApiKey ? { name: "authorization", value: `Bearer ${this.defaultUpstreamApiKey}` } : null);

    const requestedServerVerified = policy.serverHardOutputLimitVerified === true;
    const proof = policy.serverHardOutputProof ?? null;
    let verifiedStoredProof = null;
    if (resolvedMode === "live_upstream" && requestedServerVerified) {
      verifiedStoredProof = loadAndVerifyServerCapProbeArtifact({
        evalRoot: policy.evalRoot ?? this.evalRoot,
        proof,
        upstreamBaseUrl: resolvedUpstreamUrl,
        upstreamDeploymentId: resolvedDeploymentId,
        modelId: policy.expectedModel ?? policy.modelId ?? null,
        expectedMaxOutputTokens: policy.sharedServerHardOutputTokens ?? proof?.enforcedMaxOutputTokens ?? null,
      });
    }

    const effectiveServerCapProven =
      resolvedMode === "deterministic_stub"
        ? requestedServerVerified
        : Boolean(requestedServerVerified && verifiedStoredProof);
    const provenSharedServerHardTokens = effectiveServerCapProven
      ? resolvedMode === "live_upstream"
        ? verifiedStoredProof?.enforcedMaxOutputTokens
        : (policy.sharedServerHardOutputTokens ?? null)
      : null;

    this.tokens.set(token, {
      attemptId,
      revoked: false,
      policy: {
        track: policy.track ?? "aligned-harness",
        expectedModel: policy.expectedModel ?? null,
        expectedReasoningEffort: policy.expectedReasoningEffort ?? null,
        claimedCeilingTokens: policy.claimedCeilingTokens ?? 32000,
        protocolMaxOutputTokens: policy.protocolMaxOutputTokens ?? 128000,
        serverHardOutputLimitVerified: effectiveServerCapProven,
        serverHardOutputProof: verifiedStoredProof ?? proof,
        sharedServerHardOutputTokens: provenSharedServerHardTokens,
        costKind: policy.costKind ?? "model",
        mode: resolvedMode,
        upstreamBaseUrl: resolvedUpstreamUrl,
        upstreamDeploymentId: resolvedDeploymentId,
        upstreamSecretHeader: resolvedSecretHeader,
      },
      stubScript,
      turnCounter: 0,
    });
    return token;
  }

  /**
   * @param {string} attemptId
   */
  revokeTrialToken(attemptId) {
    for (const entry of this.tokens.values()) {
      if (entry.attemptId === attemptId) entry.revoked = true;
    }
  }

  /**
   * @param {string} attemptId
   */
  getAttemptWireStats(attemptId) {
    const recs = this.auditRecords.filter((r) => r.attemptId === attemptId && r.forwardedBodySha256 !== null);
    const wireRequestBytes = recs.reduce((sum, r) => sum + Number(r.wireRequestBytes ?? 0), 0);
    const estimatedWireInputTokens = recs.reduce((sum, r) => sum + Math.ceil(Number(r.wireRequestBytes ?? 0) / 4), 0);
    return {
      requestCount: recs.length,
      wireRequestBytes,
      estimatedWireInputTokens,
    };
  }

  /**
   * @param {string | Record<string, any>} reservationIdOrObj
   * @param {Record<string, any>} [maybeOpts]
   */
  reconcilePendingReservation(reservationIdOrObj, maybeOpts = {}) {
    const opts =
      typeof reservationIdOrObj === "object" && reservationIdOrObj !== null
        ? reservationIdOrObj
        : { reservationId: reservationIdOrObj, ...maybeOpts };
    const {
      reservationId,
      inputTokens = 0,
      cacheCreationInputTokens = 0,
      cacheCreation1hInputTokens = 0,
      cacheReadInputTokens = 0,
      outputTokens = 0,
      reasoningTokens = 0,
      modelId = "default",
    } = opts;
    const price = this.pricingTable[modelId] ?? this.pricingTable.default;
    const usage = normalizeUsageLineItems({
      uncachedInputTokens: Number(inputTokens),
      cacheCreation5mInputTokens: Math.max(0, Number(cacheCreationInputTokens) - Number(cacheCreation1hInputTokens)),
      cacheCreation1hInputTokens: Number(cacheCreation1hInputTokens),
      cacheReadInputTokens: Number(cacheReadInputTokens),
      outputTokens: Number(outputTokens),
      reasoningTokens: Number(reasoningTokens),
    });
    const settledMicros = computeUsageCostMicros(usage, price);
    const updated = this.ledger.settleBudget({
      reservationId,
      finalUsagePresent: true,
      settledMicros,
      inputTokens: usage.totalInputTokens,
      outputTokens: usage.outputTokens,
    });
    this.auditRecords.push({
      attemptId: updated.attempt_id,
      reservationId,
      settledMicros,
      usage,
      outcome: "reconciled_from_pending",
    });
    return updated;
  }

  async start() {
    if (this.server) return this.endpoint;
    const srv = http.createServer((req, res) => {
      this.#handleRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" });
        }
        if (!res.writableEnded) {
          res.end(
            JSON.stringify({
              error: { message: err instanceof Error ? err.message : String(err), code: "broker_internal_error" },
            }),
          );
        }
      });
    });
    this.server = srv;
    await new Promise((resolve, reject) => {
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () => resolve(undefined));
    });
    const addr = srv.address();
    this.port = typeof addr === "object" && addr ? addr.port : 0;
    return this.endpoint;
  }

  get endpoint() {
    return `http://127.0.0.1:${this.port}`;
  }

  async stop() {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(() => resolve(undefined)));
  }

  /**
   * @param {http.IncomingMessage} req
   */
  #extractToken(req) {
    const auth = req.headers.authorization;
    if (typeof auth === "string" && auth.toLowerCase().startsWith("bearer ")) {
      return auth.slice(7).trim();
    }
    const apiKey = req.headers["x-api-key"];
    if (typeof apiKey === "string" && apiKey.trim()) {
      return apiKey.trim();
    }
    return null;
  }

  /**
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  async #handleRequest(req, res) {
    const urlPath = (req.url || "/").split("?")[0];
    if (urlPath === "/health") {
      const token = this.#extractToken(req);
      const binding = token ? this.tokens.get(token) : null;
      if (token && (!binding || binding.revoked)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "invalid_token" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    const token = this.#extractToken(req);
    const binding = token ? this.tokens.get(token) : null;
    if (!binding || binding.revoked) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "revoked_or_invalid_trial_token", message: "Trial token invalid or revoked" } }));
      return;
    }

    const chunks = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawBody = Buffer.concat(chunks);
    const ingressBodySha256 = createHash("sha256").update(rawBody).digest("hex");

    let parsed;
    try {
      parsed = JSON.parse(rawBody.toString("utf8"));
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "invalid_json", message: "Invalid JSON payload" } }));
      return;
    }

    const { policy, attemptId } = binding;
    const modelId = String(parsed.model || "stub-model");

    if (policy.track === "aligned-harness" && policy.expectedModel && modelId !== policy.expectedModel) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: { code: "model_alignment_mismatch", message: `Expected ${policy.expectedModel}, got ${modelId}` },
        }),
      );
      return;
    }

    const explicitMaxTokens = extractExplicitOutputLimit(parsed, urlPath);
    let effectiveCeilingTokens;
    if (explicitMaxTokens !== null) {
      if (policy.track === "aligned-harness" && explicitMaxTokens !== policy.claimedCeilingTokens) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              code: "output_ceiling_alignment_mismatch",
              message: `Explicit output limit ${explicitMaxTokens} !== locked ${policy.claimedCeilingTokens}`,
            },
          }),
        );
        return;
      }
      effectiveCeilingTokens = explicitMaxTokens;
    } else {
      const proofMatchesRequest =
        policy.mode !== "live_upstream" ||
        Boolean(
          policy.serverHardOutputProof &&
            policy.upstreamBaseUrl &&
            policy.upstreamDeploymentId &&
            policy.serverHardOutputProof.upstreamBaseUrl === normalizeCanonicalUpstreamUrl(policy.upstreamBaseUrl) &&
            policy.serverHardOutputProof.deploymentId === policy.upstreamDeploymentId &&
            policy.serverHardOutputProof.modelId === modelId,
        );
      if (
        policy.serverHardOutputLimitVerified &&
        proofMatchesRequest &&
        Number.isInteger(policy.sharedServerHardOutputTokens) &&
        policy.sharedServerHardOutputTokens > 0
      ) {
        effectiveCeilingTokens = policy.sharedServerHardOutputTokens;
      } else if (policy.track === "aligned-harness" || policy.claimedCeilingTokens < policy.protocolMaxOutputTokens) {
        this.auditRecords.push({
          attemptId,
          urlPath,
          wireRequestBytes: rawBody.byteLength,
          ingressBodySha256,
          forwardedBodySha256: null,
          outcome: "rejected_unverified_low_ceiling",
        });
        res.writeHead(400, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              code: "unverified_low_output_ceiling_rejected",
              message: "Request omits max output tokens and no verified server hard limit backs the lower plan ceiling",
            },
          }),
        );
        return;
      } else {
        effectiveCeilingTokens = policy.protocolMaxOutputTokens;
      }
    }

    const price = this.pricingTable[modelId] ?? this.pricingTable.default;
    const conservativeInputTokens = Math.max(64, rawBody.byteLength + 64);
    const mayCreatePromptCache =
      urlPath.includes("/messages") || rawBody.includes(Buffer.from("cache_control", "utf8"));
    const worstCaseInputRate = mayCreatePromptCache
      ? Math.max(price.inputPerMillionMicros, price.cacheWrite1hPerMillionMicros, price.cacheWritePerMillionMicros)
      : price.inputPerMillionMicros;
    const worstCaseOutputRate = Math.max(price.outputPerMillionMicros, price.reasoningPerMillionMicros);
    const conservativeInputMicros = Math.ceil((conservativeInputTokens * worstCaseInputRate) / 1_000_000);
    const worstOutputMicros = Math.ceil((effectiveCeilingTokens * worstCaseOutputRate) / 1_000_000);
    const reservedMicros = conservativeInputMicros + worstOutputMicros;

    const reservationId = `resv-${attemptId}-${randomUUID().slice(0, 12)}`;
    const reservation = this.ledger.reserveBudget({
      reservationId,
      runId: this.runId,
      attemptId,
      costKind: policy.costKind,
      requestBodySha256: ingressBodySha256,
      reservedMicros,
      conservativeInputMicros,
      effectiveCeilingTokens,
    });

    if (!reservation.ok) {
      this.auditRecords.push({
        attemptId,
        reservationId,
        urlPath,
        wireRequestBytes: rawBody.byteLength,
        ingressBodySha256,
        forwardedBodySha256: null,
        outcome: reservation.code,
      });
      res.writeHead(402, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: reservation.code, message: `Budget reservation denied: ${reservation.code}` } }));
      return;
    }

    const forwardedBody = Buffer.from(rawBody);
    const forwardedBodySha256 = createHash("sha256").update(forwardedBody).digest("hex");

    if (policy.mode === "live_upstream" && typeof this.upstreamFetch === "function" && policy.upstreamBaseUrl) {
      await this.#forwardUpstream({
        res,
        urlPath,
        forwardedBody,
        ingressBodySha256,
        forwardedBodySha256,
        reservationId,
        attemptId,
        price,
        policy,
      });
      return;
    }

    await this.#serveDeterministicStub({
      res,
      urlPath,
      parsed,
      forwardedBody,
      ingressBodySha256,
      forwardedBodySha256,
      reservationId,
      attemptId,
      binding,
      price,
    });
  }

  /**
   * @param {Record<string, any>} params
   */
  async #serveDeterministicStub({
    res,
    urlPath,
    parsed,
    forwardedBody,
    ingressBodySha256,
    forwardedBodySha256,
    reservationId,
    attemptId,
    binding,
    price,
  }) {
    if (forwardedBodySha256 !== ingressBodySha256) {
      throw new Error("Zero-mutation invariant failed");
    }
    const stubResult =
      typeof binding.stubScript === "function"
        ? await binding.stubScript({
            urlPath,
            parsed,
            rawBodyBytes: forwardedBody.byteLength,
            turnIndex: binding.turnCounter++,
            attemptId,
          })
        : defaultStubResponder();

    if (stubResult.dropFinalUsageFrame) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      await writeChunkWithBackpressure(
        res,
        `data: ${JSON.stringify({ id: "chatcmpl-trunc", choices: [{ index: 0, delta: { content: "Partial stream..." } }] })}\n\n`,
      );
      res.end();
      this.ledger.settleBudget({
        reservationId,
        forwardedBodySha256,
        finalUsagePresent: false,
      });
      this.auditRecords.push({
        attemptId,
        reservationId,
        urlPath,
        wireRequestBytes: forwardedBody.byteLength,
        ingressBodySha256,
        forwardedBodySha256,
        outcome: "pending_reconciliation_missing_usage",
      });
      return;
    }

    const inputTokens = stubResult.inputTokens ?? stubResult.usage?.inputTokens ?? 120;
    const outputTokens = stubResult.outputTokens ?? stubResult.usage?.outputTokens ?? 60;
    const settledMicros =
      stubResult.zeroCost === true
        ? 0
        : Number.isFinite(stubResult.costMicros)
          ? Number(stubResult.costMicros)
          : Math.ceil((inputTokens * price.inputPerMillionMicros + outputTokens * price.outputPerMillionMicros) / 1_000_000);

    const payload = formatProtocolResponse(urlPath, parsed, stubResult, { inputTokens, outputTokens });
    if (parsed.stream === true && payload.sseChunks) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      for (const chunk of payload.sseChunks) {
        await writeChunkWithBackpressure(res, chunk);
      }
      res.end();
    } else {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(payload.json));
    }

    this.ledger.settleBudget({
      reservationId,
      forwardedBodySha256,
      finalUsagePresent: true,
      settledMicros,
      inputTokens,
      outputTokens,
    });
    this.auditRecords.push({
      attemptId,
      reservationId,
      urlPath,
      wireRequestBytes: forwardedBody.byteLength,
      ingressBodySha256,
      forwardedBodySha256,
      settledMicros,
      outcome: "settled",
    });
  }

  /**
   * @param {Record<string, any>} params
   */
  async #forwardUpstream({
    res,
    urlPath,
    forwardedBody,
    ingressBodySha256,
    forwardedBodySha256,
    reservationId,
    attemptId,
    price,
    policy,
  }) {
    if (forwardedBodySha256 !== ingressBodySha256) {
      throw new Error("Zero-mutation invariant failed before upstream forward");
    }
    const abortController = new AbortController();
    let clientDisconnectedEarly = false;
    res.on("close", () => {
      if (!res.writableEnded) {
        clientDisconnectedEarly = true;
        abortController.abort();
      }
    });

    /** @type {Record<string, string>} */
    const headers = { "content-type": "application/json" };
    if (policy.upstreamSecretHeader) {
      headers[policy.upstreamSecretHeader.name] = policy.upstreamSecretHeader.value;
    }
    const targetUrl = `${policy.upstreamBaseUrl.replace(/\/$/, "")}${urlPath}`;

    let upstreamRes;
    try {
      upstreamRes = await this.upstreamFetch(targetUrl, {
        method: "POST",
        headers,
        body: forwardedBody,
        signal: abortController.signal,
      });
    } catch (err) {
      this.ledger.settleBudget({
        reservationId,
        forwardedBodySha256,
        finalUsagePresent: false,
      });
      this.auditRecords.push({
        attemptId,
        reservationId,
        urlPath,
        wireRequestBytes: forwardedBody.byteLength,
        ingressBodySha256,
        forwardedBodySha256,
        outcome: "pending_reconciliation_upstream_transport_error",
      });
      if (!res.headersSent) {
        const msg = err instanceof Error ? err.message : String(err);
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "upstream_error", message: msg } }));
      }
      return;
    }

    const contentType = upstreamRes.headers.get("content-type") || "application/json";
    res.writeHead(upstreamRes.status, { "content-type": contentType });

    if (upstreamRes.status >= 400) {
      const errText = await upstreamRes.text();
      res.end(errText);
      this.ledger.settleBudget({
        reservationId,
        forwardedBodySha256,
        finalUsagePresent: true,
        settledMicros: 0,
        inputTokens: 0,
        outputTokens: 0,
      });
      this.auditRecords.push({
        attemptId,
        reservationId,
        urlPath,
        wireRequestBytes: forwardedBody.byteLength,
        ingressBodySha256,
        forwardedBodySha256,
        settledMicros: 0,
        outcome: `settled_upstream_http_${upstreamRes.status}`,
      });
      return;
    }

    const usageTracker = createIncrementalUpstreamUsageTracker(contentType, urlPath);
    let streamInterrupted = false;
    try {
      if (upstreamRes.body && typeof upstreamRes.body[Symbol.asyncIterator] === "function") {
        for await (const chunk of upstreamRes.body) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          usageTracker.push(buf);
          await writeChunkWithBackpressure(res, buf);
        }
      } else {
        const txt = await upstreamRes.text();
        usageTracker.push(txt);
        await writeChunkWithBackpressure(res, txt);
      }
      res.end();
    } catch {
      streamInterrupted = true;
      try {
        res.end();
      } catch {
        // Ignore secondary close error.
      }
    }

    const usage = !streamInterrupted && !clientDisconnectedEarly ? usageTracker.finalize() : null;

    if (usage) {
      const settledMicros = computeUsageCostMicros(usage, price);
      const settledRow = this.ledger.settleBudget({
        reservationId,
        forwardedBodySha256,
        finalUsagePresent: true,
        settledMicros,
        inputTokens: usage.totalInputTokens,
        outputTokens: usage.outputTokens,
      });
      this.auditRecords.push({
        attemptId,
        reservationId,
        urlPath,
        wireRequestBytes: forwardedBody.byteLength,
        ingressBodySha256,
        forwardedBodySha256,
        settledMicros,
        usage,
        overrunReservation: settledMicros > Number(settledRow.reserved_micros),
        outcome: "settled",
      });
    } else {
      this.ledger.settleBudget({
        reservationId,
        forwardedBodySha256,
        finalUsagePresent: false,
      });
      this.auditRecords.push({
        attemptId,
        reservationId,
        urlPath,
        wireRequestBytes: forwardedBody.byteLength,
        ingressBodySha256,
        forwardedBodySha256,
        outcome: "pending_reconciliation_missing_usage",
      });
    }
  }
}

/**
 * Construct `ModelAuthBroker` from a locked plan specification, enforcing `<EVAL_ROOT>/auth-vault`
 * credential and budget rules for non-loopback `live_upstream`.
 * @param {{ evalRoot: string, ledger: any, plan: Record<string, any> }} params
 */
export function buildModelAuthBrokerForPlan({ evalRoot, ledger, plan }) {
  if (plan.modelProviderMode === "live_upstream") {
    if (!plan.upstreamBaseUrl) {
      throw new Error("live_upstream plan requires upstreamBaseUrl");
    }
    const parsedUrl = new URL(plan.upstreamBaseUrl);
    const isLocalLoopback = parsedUrl.hostname === "127.0.0.1" || parsedUrl.hostname === "localhost";
    let upstreamApiKey = "";

    if (isLocalLoopback && plan.localMockUpstreamToken) {
      upstreamApiKey = String(plan.localMockUpstreamToken);
    } else {
      if (!plan.upstreamCredentialVaultFile) {
        throw new Error("Non-loopback live_upstream requires dedicated credential file inside <EVAL_ROOT>/auth-vault/");
      }
      const vaultDir = path.resolve(evalRoot, "auth-vault");
      const credPath = path.resolve(vaultDir, plan.upstreamCredentialVaultFile);
      const rel = path.relative(vaultDir, credPath);
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || !fs.existsSync(credPath)) {
        throw new Error(`Dedicated eval credential not found inside auth-vault: ${plan.upstreamCredentialVaultFile}`);
      }
      const vaultManifestPath = path.join(vaultDir, "vault-manifest.json");
      if (!fs.existsSync(vaultManifestPath)) {
        throw new Error("auth-vault/vault-manifest.json missing; external paid model calls blocked!");
      }
      const vaultManifest = JSON.parse(fs.readFileSync(vaultManifestPath, "utf8"));
      if (
        !vaultManifest.livePaidCredentialsProvisioned ||
        Number(vaultManifest.externalBudgetAuthorized || 0) < Number(plan.runHardBudgetMicros)
      ) {
        throw new Error("External paid API budget not authorized in auth-vault/vault-manifest.json!");
      }
      upstreamApiKey = fs.readFileSync(credPath, "utf8").trim();
    }

    const modelId = String(plan.modelId || "eval-live-v1");
    return new ModelAuthBroker({
      evalRoot,
      ledger,
      runId: plan.runId,
      mode: "live_upstream",
      upstreamBaseUrl: plan.upstreamBaseUrl,
      upstreamDeploymentId: plan.upstreamDeploymentId ?? null,
      upstreamApiKey,
      pricingTable: {
        [modelId]: {
          inputMicrosPerMillion: Number(plan.inputPriceMicrosPerMillion ?? 3_000_000),
          cacheWriteMicrosPerMillion: Number(
            plan.cacheWritePriceMicrosPerMillion ?? Math.ceil(Number(plan.inputPriceMicrosPerMillion ?? 3_000_000) * 1.25),
          ),
          cacheWrite1hMicrosPerMillion: Number(
            plan.cacheWrite1hPriceMicrosPerMillion ?? Number(plan.inputPriceMicrosPerMillion ?? 3_000_000) * 2,
          ),
          cacheReadMicrosPerMillion: Number(
            plan.cacheReadPriceMicrosPerMillion ?? Math.floor(Number(plan.inputPriceMicrosPerMillion ?? 3_000_000) * 0.1),
          ),
          outputMicrosPerMillion: Number(plan.outputPriceMicrosPerMillion ?? 15_000_000),
          reasoningOutputMicrosPerMillion: Number(
            plan.reasoningOutputPriceMicrosPerMillion ?? Number(plan.outputPriceMicrosPerMillion ?? 15_000_000),
          ),
        },
      },
    });
  }

  return new ModelAuthBroker({ evalRoot, ledger, runId: plan.runId, mode: "deterministic_stub" });
}
