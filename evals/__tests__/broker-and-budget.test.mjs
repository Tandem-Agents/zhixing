import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { createPreLockedPlan } from "../governance/plan-service.mjs";
import { withScopedTempDir } from "../platform/temp-dir.mjs";
import { ModelAuthBroker, writeVerifiedServerCapProbeArtifact } from "../providers/model-auth-broker.mjs";
import { sha256Hex } from "../storage/canonical.mjs";
import { RunLedger } from "../storage/ledger.mjs";

test("ModelAuthBroker live_upstream incremental SSE terminal usage, dropped-frame 402 & late reconciliation, server-cap proofs & zero mutation", async () => {
  await withScopedTempDir("zx-live-broker-", async (tmpRoot) => {
    let dropNextUsageFrame = false;

    const upstreamServer = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      void chunks;

      if (
        req.headers.authorization !== "Bearer mock-live-upstream-key" &&
        req.headers["x-api-key"] !== "mock-live-upstream-key"
      ) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "bad_upstream_key" }));
        return;
      }

      if ((req.url || "").includes("/messages")) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write(
          `event: message_start\ndata: ${JSON.stringify({
            type: "message_start",
            message: {
              id: "msg_anth_1",
              type: "message",
              role: "assistant",
              usage: { input_tokens: 10, cache_creation_input_tokens: 200, cache_read_input_tokens: 90, output_tokens: 1 },
            },
          })}\n\n`,
        );
        // Split SSE frame across multiple arbitrary TCP chunks to prove incremental line-buffer parser works without whole-stream buffering!
        const deltaLine = `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } })}\n\n`;
        res.write(deltaLine.slice(0, 29));
        res.write(deltaLine.slice(29));
        res.write(`event: message_stop\ndata: {"type":"message_stop"}\n\n`);
        res.end();
        return;
      }

      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(
        `data: ${JSON.stringify({ id: "cmpl-1", choices: [{ index: 0, delta: { role: "assistant", content: "Hello live SSE" }, finish_reason: null }] })}\n\n`,
      );
      if (!dropNextUsageFrame) {
        res.write(
          `data: ${JSON.stringify({
            id: "cmpl-1",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 40, completion_tokens: 12, total_tokens: 52 },
          })}\n\n`,
        );
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });

    await new Promise((r) => upstreamServer.listen(0, "127.0.0.1", () => r(undefined)));
    const addr = upstreamServer.address();
    const upstreamUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

    try {
      const ledger = new RunLedger(path.join(tmpRoot, "live-ledger.sqlite"));
      ledger.initRun({
        runId: "live-1",
        planSha256: "a".repeat(64),
        planCasRef: `cas:sha256:${"a".repeat(64)}`,
        runHardBudgetMicros: 55_000,
      });

      for (const id of ["att-sse-ok", "att-sse-drop", "att-sse-402", "att-anth-cache", "att-omit-cap"]) {
        ledger.reserveAttempt({
          attemptId: id,
          runId: "live-1",
          cellKey: `${id}#0`,
          candidateId: "C",
          artifactSha256: "sha",
          supplyMode: "headless-runtime",
          track: "aligned-harness",
          platformTrack: "windows-native",
          taskId: "F-01",
          clusterId: "c1",
          repeatIndex: 0,
          trialHome: path.join(tmpRoot, `${id}-h`),
          workspaceDir: path.join(tmpRoot, `${id}-w`),
          trialHardBudgetMicros: 55_000,
          trialSettledFuseMicros: 50_000,
        });
      }

      const broker = new ModelAuthBroker({
        evalRoot: tmpRoot,
        ledger,
        runId: "live-1",
        mode: "live_upstream",
        upstreamBaseUrl: `${upstreamUrl}/deployments/A`,
        upstreamDeploymentId: "eval-live-v1-cap2000",
        upstreamApiKey: "mock-live-upstream-key",
        pricingTable: {
          "eval-live-v1": {
            inputMicrosPerMillion: 3_000_000,
            cacheWriteMicrosPerMillion: 3_750_000,
            cacheReadMicrosPerMillion: 300_000,
            outputMicrosPerMillion: 15_000_000,
          },
        },
      });
      await broker.start();

      try {
        const unbackedInlineProof = {
          providerId: "local-mock-provider",
          deploymentId: "eval-live-v1-cap2000",
          enforcedMaxOutputTokens: 2000,
          verifiedByProbeSha256: "a".repeat(64),
        };
        assert.throws(
          () =>
            createPreLockedPlan({
              evalRoot: tmpRoot,
              planOutPath: path.join(tmpRoot, "runs/unbacked-cap/plan.lock.json"),
              runId: "unbacked-cap",
              candidates: [{ candidateId: "A0", agentId: "zhixing", artifactSha256: "a", supplyMode: "headless-runtime", track: "aligned-harness", platformTrack: "windows-native" }],
              comparisons: [],
              taskIds: ["F-01"],
              modelProviderMode: "live_upstream",
              upstreamBaseUrl: `${upstreamUrl}/deployments/A`,
              upstreamDeploymentId: "eval-live-v1-cap2000",
              modelId: "eval-live-v1",
              effectiveMaxBilledOutputTokens: 2000,
              serverHardOutputLimitVerified: true,
              serverHardOutputProof: unbackedInlineProof,
            }),
          /Unbacked serverHardOutputProof rejected/,
        );

        const validServerCapProof = writeVerifiedServerCapProbeArtifact({
          evalRoot: tmpRoot,
          providerId: "local-mock-provider",
          upstreamBaseUrl: `${upstreamUrl}/deployments/A`,
          deploymentId: "eval-live-v1-cap2000",
          modelId: "eval-live-v1",
          enforcedMaxOutputTokens: 2000,
          probeSampleRaw: '{"id":"probe-1","usage":{"completion_tokens":2000}}',
        });

        assert.throws(
          () =>
            broker.issueTrialToken("att-sse-ok", {
              track: "aligned-harness",
              expectedModel: "eval-live-v1",
              upstreamBaseUrl: `${upstreamUrl}/deployments/B`,
              upstreamDeploymentId: "eval-live-v1-cap2000",
              claimedCeilingTokens: 2000,
              serverHardOutputLimitVerified: true,
              serverHardOutputProof: validServerCapProof,
              sharedServerHardOutputTokens: 2000,
            }),
          /deployment\/endpoint\/model mismatch/,
        );

        const tokOmit = broker.issueTrialToken("att-omit-cap", {
          track: "aligned-harness",
          expectedModel: "eval-live-v1",
          claimedCeilingTokens: 2000,
          serverHardOutputLimitVerified: false,
        });
        const resOmit = await fetch(`${broker.endpoint}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${tokOmit}` },
          body: JSON.stringify({ model: "eval-live-v1", messages: [{ role: "user", content: "no max_tokens" }] }),
        });
        assert.equal(resOmit.status, 400);

        const tokAnth = broker.issueTrialToken("att-anth-cache", {
          track: "aligned-harness",
          expectedModel: "eval-live-v1",
          claimedCeilingTokens: 2000,
          serverHardOutputLimitVerified: true,
          serverHardOutputProof: validServerCapProof,
          sharedServerHardOutputTokens: 2000,
        });
        const resAnth = await fetch(`${broker.endpoint}/v1/messages`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": tokAnth },
          body: JSON.stringify({ model: "eval-live-v1", max_tokens: 2000, stream: true, messages: [{ role: "user", content: "anth cache" }] }),
        });
        assert.equal(resAnth.status, 200);
        await resAnth.text();
        assert.equal(ledger.getAttempt("att-anth-cache")?.trial_settled_model_micros, 867);

        const tok1 = broker.issueTrialToken("att-sse-ok", {
          track: "aligned-harness",
          expectedModel: "eval-live-v1",
          claimedCeilingTokens: 2000,
          serverHardOutputLimitVerified: true,
          serverHardOutputProof: validServerCapProof,
          sharedServerHardOutputTokens: 2000,
        });
        const reqBody1 = JSON.stringify({ model: "eval-live-v1", max_tokens: 2000, stream: true, messages: [{ role: "user", content: "test live sse" }] });
        const res1 = await fetch(`${broker.endpoint}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${tok1}` },
          body: reqBody1,
        });
        assert.equal(res1.status, 200);
        await res1.text();
        assert.equal(ledger.getAttempt("att-sse-ok")?.trial_settled_model_micros, 300);
        const audit1 = broker.auditRecords.find((a) => a.attemptId === "att-sse-ok");
        assert.equal(audit1?.ingressBodySha256, sha256Hex(reqBody1));
        assert.equal(audit1?.forwardedBodySha256, audit1?.ingressBodySha256);

        dropNextUsageFrame = true;
        const tok2 = broker.issueTrialToken("att-sse-drop", {
          track: "aligned-harness",
          expectedModel: "eval-live-v1",
          claimedCeilingTokens: 2000,
          serverHardOutputLimitVerified: true,
          serverHardOutputProof: validServerCapProof,
          sharedServerHardOutputTokens: 2000,
        });
        await fetch(`${broker.endpoint}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${tok2}` },
          body: reqBody1,
        });
        assert.equal(ledger.getAttempt("att-sse-drop")?.cost_status, "pending_reconciliation");

        const tok3 = broker.issueTrialToken("att-sse-402", {
          track: "aligned-harness",
          expectedModel: "eval-live-v1",
          claimedCeilingTokens: 2000,
          serverHardOutputLimitVerified: true,
          serverHardOutputProof: validServerCapProof,
          sharedServerHardOutputTokens: 2000,
        });
        const res402 = await fetch(`${broker.endpoint}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${tok3}` },
          body: reqBody1,
        });
        assert.equal(res402.status, 402);

        const dropAudit = broker.auditRecords.find((a) => a.attemptId === "att-sse-drop");
        broker.reconcilePendingReservation({
          reservationId: String(dropAudit?.reservationId ?? ""),
          modelId: "eval-live-v1",
          inputTokens: 40,
          outputTokens: 12,
        });
        assert.equal(ledger.getAttempt("att-sse-drop")?.cost_status, "settled");

        dropNextUsageFrame = false;
        const resNowOk = await fetch(`${broker.endpoint}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${tok3}` },
          body: reqBody1,
        });
        assert.equal(resNowOk.status, 200);
      } finally {
        await broker.stop();
        ledger.close();
      }
    } finally {
      upstreamServer.closeAllConnections?.();
      await new Promise((r) => upstreamServer.close(() => r(undefined)));
    }
  });
});
