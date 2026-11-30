import { createHash } from "node:crypto";
import fs from "node:fs";
import { pathToFileURL } from "node:url";

/**
 * Standalone statically-checked child worker for synthesizing `eval-channel-candidate.json`
 * from the candidate's own `@zhixing-ai/core` built-in channel extension SDK (`ZX-U01`).
 */
const ADAPTER_TAIL = `
serveChannelExtension((instanceId) => {
  let connected = false;
  let accountId = "";
  let endpointUrl = "";
  let apiToken = "";
  return {
    id: instanceId,
    capabilities: { chatTypes: ["dm", "group"], media: false, edit: false, streaming: false },
    bindingPolicy: { group: "per-group" },
    async connect(ctx) {
      accountId = String(ctx.config.credentials.accountId ?? "").trim();
      endpointUrl = String(ctx.config.credentials.endpointUrl ?? "").trim().replace(/\\/+$/, "");
      apiToken = String(ctx.config.credentials.apiToken ?? "").trim();
      ctx.registerHttpRoute("/channels/" + encodeURIComponent(instanceId) + "/webhook", async (req, res) => {
        const tok = Array.isArray(req.headers?.["x-eval-channel-token"]) ? req.headers["x-eval-channel-token"][0] : req.headers?.["x-eval-channel-token"];
        if (tok !== apiToken) {
          res.statusCode = 401;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
          return;
        }
        const chunks = [];
        for await (const c of req) chunks.push(typeof c === "string" ? Buffer.from(c) : c);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        try {
          await ctx.onMessage({
            channelId: instanceId,
            messageId: String(body.messageId),
            from: String(body.from),
            text: String(body.text),
            chatType: "dm",
          });
          res.statusCode = 200;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ ok: true }));
        } catch (err) {
          res.statusCode = 403;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ ok: false, error: String(err?.message || err) }));
        }
      });
      connected = true;
    },
    async disconnect() {
      connected = false;
    },
    health() {
      return connected ? "ready" : "unavailable";
    },
    async send(target, content, meta) {
      if (!connected) {
        return { success: false, retryable: true, attempted: false, error: "Not connected" };
      }
      let response;
      try {
        response = await fetch(endpointUrl + "/channel-outbound", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer " + apiToken,
            ...(meta?.idempotencyKey ? { "idempotency-key": meta.idempotencyKey } : {}),
          },
          body: JSON.stringify({ accountId, target, content, meta }),
        });
      } catch (err) {
        throw new Error("Outbound receipt lost mid-flight: " + String(err?.message || err));
      }
      if (!response.ok) {
        return { success: false, retryable: response.status >= 500, error: "HTTP " + response.status };
      }
      const receipt = await response.json();
      return { success: true, retryable: false, messageId: String(receipt.messageId || "msg-ok") };
    },
  };
});
`;

async function main() {
  const raw = process.env.ZX_CHANNEL_CAND_JSON;
  if (!raw) throw new Error("Missing ZX_CHANNEL_CAND_JSON");
  const cfg = JSON.parse(raw);

  const catalog = await import(pathToFileURL(cfg.skillsCatalogEntry).href);
  const builtin = catalog.getBuiltinSkill("外部能力接入");
  const sdkResource = builtin.resources.find((/** @type {any} */ r) => r.path === "kit/channel-sdk.mjs");
  if (!sdkResource) throw new Error("kit/channel-sdk.mjs missing from builtin skill");
  const sdkWithoutExport = String(sdkResource.content).replace(/export\s*\{\s*serveChannelExtension\s*\};?\s*$/u, "");

  const code = `${sdkWithoutExport}\n${ADAPTER_TAIL}`;
  const digest = createHash("sha256").update(code, "utf8").digest("hex");
  const candidate = {
    manifest: {
      id: "eval-channel",
      version: "0.1.0",
      digest,
      runtime: "node24",
      entry: "index.mjs",
      protocol: 1,
      type: "channel",
      contract: 1,
      declaration: {
        label: "Eval Managed Channel",
        description: "Deterministic managed channel extension for ZX-U01 DeliveryAuthority testing.",
        identityFields: ["accountId"],
        bindingPolicy: { group: "per-group" },
        requiredFields: [
          { id: "accountId", label: "Account ID", hint: "Account ID", example: "eval-acct-1", sensitive: false },
          { id: "endpointUrl", label: "Endpoint URL", hint: "Relay URL", example: "http://127.0.0.1:9999", sensitive: false },
          { id: "apiToken", label: "API Token", hint: "Token", example: "tok", sensitive: true },
        ],
        capabilities: { chatTypes: ["dm", "group"], media: false, edit: false, streaming: false },
      },
    },
    code,
    provenance: { url: "https://github.com/Tandem-Agents/zhixing", revision: "0.1.0", kind: "authored" },
    sources: { "index.mjs": code },
    build: "bundled inline with kit/channel-sdk.mjs",
  };
  fs.writeFileSync(cfg.outPath, JSON.stringify(candidate, null, 2), "utf8");
  process.stdout.write(JSON.stringify({ digest, candidatePath: cfg.candidateFilename }));
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack || err.message : String(err)}\n`);
  process.exitCode = 1;
});
